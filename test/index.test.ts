import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'

interface RegisteredTool {
  name: string
  description: string
  parameters: any
  policy?: string
  readonly?: boolean
  execute: (args: any, ctx: { signal: AbortSignal; progress: (text: string) => void }) => Promise<{ content: string; isError?: boolean }>
}

let app: TestApp
let registered: RegisteredTool[]

beforeEach(async () => {
  app = await createTestApp()
  registered = []
  const hostTools = app.ctx.get('tools' as any) as { register(tool: RegisteredTool): () => void } | undefined
  if (hostTools) {
    const orig = hostTools.register.bind(hostTools)
    vi.spyOn(hostTools, 'register').mockImplementation((tool: RegisteredTool) => {
      registered.push(tool)
      const dispose = orig(tool)
      return () => {
        const idx = registered.indexOf(tool)
        if (idx >= 0) registered.splice(idx, 1)
        dispose()
      }
    })
  } else {
    app.ctx.provide('tools' as any, {
      register(tool: RegisteredTool) {
        registered.push(tool)
        return () => {
          const idx = registered.indexOf(tool)
          if (idx >= 0) registered.splice(idx, 1)
        }
      },
    })
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  return app.dispose()
})

it('normalizes DeepSeek search endpoints cleanly', () => {
  expect(plugin.normalizeSearchUrl('https://api.deepseek.com')).toBe('https://api.deepseek.com/v1/tools/search')
  expect(plugin.normalizeSearchUrl('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com/v1/tools/search')
  expect(plugin.normalizeSearchUrl('https://api.deepseek.com/beta/')).toBe('https://api.deepseek.com/v1/tools/search')
  expect(plugin.normalizeSearchUrl('https://api.deepseek.com/v1/tools/search')).toBe('https://api.deepseek.com/v1/tools/search')
})

it('registers only the read-only web_search tool and no chat commands', async () => {
  await app.ctx.plugin(plugin, { apiKey: 'sk-test' })
  expect(registered).toHaveLength(1)
  expect(registered[0].name).toBe('web_search')
  expect(registered[0].readonly).toBe(true)
  expect(registered[0].policy).toBe('allow')

  // No chat command registered
  const bot = app.bot()
  expect(await bot.receive('/search hello')).toEqual([])
})

it('returns an error result when apiKey is missing', async () => {
  await app.ctx.plugin(plugin, { apiKey: '' })
  const res = await registered[0].execute(
    { query: 'Node.js' },
    { signal: new AbortController().signal, progress: () => {} },
  )
  expect(res.isError).toBe(true)
  expect(res.content).toContain('未配置 DeepSeek API Key')
})

it('calls DeepSeek Search API and formats summary, metadata, and optional content', async () => {
  const seenCalls: Array<{ url: string; method?: string; headers: Headers; body: string; proxyAgent?: string }> = []
  app.ctx.on('http/fetch', async (url, init, httpCfg) => {
    seenCalls.push({
      url: url.href,
      method: init.method,
      headers: new Headers(init.headers as HeadersInit),
      body: String(init.body ?? ''),
      proxyAgent: httpCfg.proxyAgent,
    })
    return new Response(JSON.stringify({
      results: [
        {
          title: 'DeepSeek Search API Docs',
          url: 'https://api-docs.deepseek.com/guides/search',
          site_name: 'DeepSeek Docs',
          date: '2026-10-17T00:00:00+00:00',
          rerank_score: 2.65,
          snippet: 'short snippet',
          summary: 'DeepSeek Search API returns structured web search results for LLM agents.',
          content: 'Full markdown content of the documentation page.',
        },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  })

  await app.ctx.plugin(plugin, { apiKey: 'sk-live', count: 5, needContent: false, proxy: false })
  const progress = vi.fn()
  const res = await registered[0].execute(
    { query: 'DeepSeek search API', count: 3, oriQuestion: 'DeepSeek 怎么搜索', needContent: true },
    { signal: new AbortController().signal, progress },
  )

  expect(res.isError).toBeFalsy()
  expect(progress).toHaveBeenCalledWith('搜索：DeepSeek search API')
  expect(seenCalls).toHaveLength(1)
  const [call] = seenCalls
  expect(call.url).toBe('https://api.deepseek.com/v1/tools/search')
  expect(call.method).toBe('POST')
  expect(call.headers.get('authorization')).toBe('Bearer sk-live')
  expect(JSON.parse(call.body)).toEqual({
    query: 'DeepSeek search API',
    count: 3,
    need_content: true,
    ori_question: 'DeepSeek 怎么搜索',
  })
  expect(call.proxyAgent).toBe('')

  expect(res.content).toContain('1. DeepSeek Search API Docs')
  expect(res.content).toContain('https://api-docs.deepseek.com/guides/search')
  expect(res.content).toContain('DeepSeek Docs | 2026-10-17 | 相关度 2.65')
  expect(res.content).toContain('DeepSeek Search API returns structured web search results')
  expect(res.content).toContain('Full markdown content')
})

it('reports auth and HTTP errors clearly', async () => {
  app.ctx.on('http/fetch', async () => new Response('invalid key', { status: 401 }))
  await app.ctx.plugin(plugin, { apiKey: 'sk-bad' })
  const res = await registered[0].execute(
    { query: 'test' },
    { signal: new AbortController().signal, progress: () => {} },
  )
  expect(res.isError).toBe(true)
  expect(res.content).toContain('HTTP 401')
})
