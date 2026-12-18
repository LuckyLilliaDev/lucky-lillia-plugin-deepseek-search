import { Context, Schema } from '@luckylillia-dev/plugin-sdk'

export const name = 'deepseek-search'
export const inject = ['http', 'tools'] as const

const DEFAULT_BASE_URL = 'https://api.deepseek.com'
const MAX_CONTENT_PER_ITEM = 2000

export interface Config {
  apiKey: string
  baseUrl: string
  count: number
  needContent: boolean
  timeout: number
  proxy: boolean
}

export const Config: Schema<Config> = Schema.object({
  apiKey: Schema.string().role('secret').default('').description('DeepSeek API Key'),
  baseUrl: Schema.string().role('link').default(DEFAULT_BASE_URL).description('DeepSeek API 基础地址（默认 https://api.deepseek.com）'),
  count: Schema.natural().min(1).max(50).default(5).description('默认返回搜索结果条数（1-50）'),
  needContent: Schema.boolean().default(false).description('默认是否拉取网页正文（关闭时仍返回 600-800 字模型摘要，更快更省上下文）'),
  timeout: Schema.natural().role('ms').min(3_000).max(120_000).default(30_000).description('单次搜索请求超时时间'),
  proxy: Schema.boolean().default(false).description('是否走内置代理插件（DeepSeek 国内直连一般无需开启）'),
})

// Minimal shape of harness's `ctx.tools` service, avoiding a hard package dependency.
interface HarnessToolContext {
  signal: AbortSignal
  progress(text: string): void
}

interface HarnessToolResult {
  content: string
  details?: unknown
  isError?: boolean
}

interface HarnessToolDefinition<A = any> {
  name: string
  description: string
  parameters: Schema<any, A>
  policy?: 'allow' | 'ask' | 'deny'
  readonly?: boolean
  timeout?: number
  execute(args: A, call: HarnessToolContext): Promise<HarnessToolResult>
}

interface HarnessToolsService {
  register<A>(tool: HarnessToolDefinition<A>): () => void
}

interface DeepSeekSearchItem {
  title?: string
  url?: string
  snippet?: string
  summary?: string
  content?: string
  site_name?: string | null
  date?: string | null
  rerank_score?: number
  authority?: number
}

const fail = (content: string): HarnessToolResult => ({ content, isError: true })

export function normalizeSearchUrl(baseUrl: string): string {
  const trimmed = (baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  if (/\/v1\/tools\/search$/i.test(trimmed)) return trimmed
  const root = trimmed.replace(/\/(?:v1|beta)$/i, '')
  return `${root}/v1/tools/search`
}

function normalizeConfig(raw?: Partial<Config>): Config {
  const defaults = Config()
  return {
    apiKey: typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : defaults.apiKey,
    baseUrl: typeof raw?.baseUrl === 'string' && raw.baseUrl.trim() ? raw.baseUrl.trim() : defaults.baseUrl,
    count: typeof raw?.count === 'number' && Number.isFinite(raw.count)
      ? Math.min(50, Math.max(1, Math.floor(raw.count)))
      : defaults.count,
    needContent: typeof raw?.needContent === 'boolean' ? raw.needContent : defaults.needContent,
    timeout: typeof raw?.timeout === 'number' && Number.isFinite(raw.timeout)
      ? Math.min(120_000, Math.max(3_000, Math.floor(raw.timeout)))
      : defaults.timeout,
    proxy: typeof raw?.proxy === 'boolean' ? raw.proxy : defaults.proxy,
  }
}

function formatSearchItem(item: DeepSeekSearchItem, index: number, needContent: boolean): string {
  const title = item.title?.trim() || '无标题'
  const url = item.url?.trim() || ''
  const metaParts: string[] = []
  if (item.site_name) metaParts.push(item.site_name)
  if (item.date) metaParts.push(item.date.slice(0, 10))
  if (typeof item.rerank_score === 'number' && Number.isFinite(item.rerank_score)) {
    metaParts.push(`相关度 ${item.rerank_score.toFixed(2)}`)
  }
  const lines = [`${index + 1}. ${title}`]
  if (url) lines.push(`URL: ${url}`)
  if (metaParts.length) lines.push(`元信息: ${metaParts.join(' | ')}`)

  const summary = (item.summary || item.snippet || '').trim()
  if (summary) lines.push(`摘要: ${summary}`)

  if (needContent && typeof item.content === 'string' && item.content.trim()) {
    const content = item.content.trim()
    const clipped = content.length > MAX_CONTENT_PER_ITEM
      ? `${content.slice(0, MAX_CONTENT_PER_ITEM)}…（正文已截断）`
      : content
    lines.push(`正文: ${clipped}`)
  }
  return lines.join('\n')
}

export function apply(ctx: Context, rawConfig?: Partial<Config>) {
  const state = { current: normalizeConfig(rawConfig) }
  ctx.on('internal/update', (next: Partial<Config>) => {
    state.current = normalizeConfig(next)
  })

  const tools = ctx.get('tools' as never) as HarnessToolsService | undefined
  if (!tools || typeof tools.register !== 'function') {
    ctx.logger('deepseek-search').warn('ctx.tools is unavailable; web_search tool was not registered')
    return
  }

  tools.register({
    name: 'web_search',
    description: '使用 DeepSeek 联网搜索引擎检索实时网页信息，返回排序后的标题、链接、摘要（及可选正文）。支持搜索语法：site:、-site:、引号精确匹配、lang:、after:YYYY-MM-DD、before:YYYY-MM-DD。',
    parameters: Schema.object({
      query: Schema.string().required().min(1).max(128).description('搜索关键词（1-128 字符，支持 site: / after: / lang: 等搜索语法）'),
      count: Schema.natural().min(1).max(50).description('返回结果条数（1-50，省略则使用插件默认配置）'),
      oriQuestion: Schema.string().min(1).max(128).description('可选：触发本次搜索的用户原始问题（1-128 字符，有助于提升检索理解）'),
      needContent: Schema.boolean().description('可选：是否同时返回网页正文（默认跟随插件设置，通常摘要已足够）'),
    }),
    readonly: true,
    policy: 'allow',
    timeout: 60_000,
    async execute({ query, count, oriQuestion, needContent }, { signal, progress }) {
      const cfg = state.current
      if (!cfg.apiKey) {
        return fail('未配置 DeepSeek API Key，请先在插件「DeepSeek 搜索工具」设置中填写 apiKey')
      }
      const q = query.trim()
      if (!q) return fail('搜索关键词不能为空')

      const limit = count ?? cfg.count
      const withContent = needContent ?? cfg.needContent
      const endpoint = normalizeSearchUrl(cfg.baseUrl)
      const body: Record<string, unknown> = {
        query: q.slice(0, 128),
        count: limit,
        need_content: withContent,
      }
      if (oriQuestion?.trim()) body.ori_question = oriQuestion.trim().slice(0, 128)

      progress(`搜索：${q}`)
      const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(cfg.timeout)])

      let response: Response
      try {
        response = await ctx.http.fetch(
          endpoint,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${cfg.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: combinedSignal,
          },
          cfg.proxy ? undefined : { proxyAgent: '' },
        )
      } catch (err) {
        return fail(`DeepSeek 搜索请求失败：${err instanceof Error ? err.message : String(err)}`)
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const detail = text.trim().slice(0, 300)
        if (response.status === 401 || response.status === 403) {
          return fail(`DeepSeek API Key 无效或无搜索权限（HTTP ${response.status}）${detail ? `：${detail}` : ''}`)
        }
        if (response.status === 402) {
          return fail(`DeepSeek 账号余额不足（HTTP 402）${detail ? `：${detail}` : ''}`)
        }
        if (response.status === 429) {
          return fail(`DeepSeek 搜索触发限流（HTTP 429），请稍后再试`)
        }
        return fail(`DeepSeek 搜索接口返回错误（HTTP ${response.status}）${detail ? `：${detail}` : ''}`)
      }

      let data: unknown
      try {
        data = await response.json()
      } catch (err) {
        return fail(`无法解析 DeepSeek 搜索返回内容：${err instanceof Error ? err.message : String(err)}`)
      }

      const rawList = Array.isArray(data)
        ? data
        : data && typeof data === 'object' && Array.isArray((data as { results?: unknown }).results)
          ? (data as { results: unknown[] }).results
          : data && typeof data === 'object' && Array.isArray((data as { data?: unknown }).data)
            ? (data as { data: unknown[] }).data
            : []

      const list = rawList.filter((item): item is DeepSeekSearchItem => !!item && typeof item === 'object')
      if (!list.length) {
        return { content: `没有搜到关于「${q}」的网页结果。` }
      }

      const formatted = list
        .slice(0, limit)
        .map((item, idx) => formatSearchItem(item, idx, withContent))
        .join('\n\n')
      return {
        content: `关于「${q}」的 DeepSeek 搜索结果（共 ${Math.min(list.length, limit)} 条）：\n\n${formatted}`,
      }
    },
  })
}
