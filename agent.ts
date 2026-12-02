import { lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, dirname, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
const LOG_LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

let logSink: (line: string) => void = line => console.log(line)

export function setLogSink(sink: (line: string) => void): void { logSink = sink }

export function log(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
  const configured = (process.env.LOG_LEVEL ?? 'info') as LogLevel
  const threshold = LOG_LEVELS[configured] ?? LOG_LEVELS.info
  if (LOG_LEVELS[level] < threshold) return
  if (process.env.LOG_FORMAT === 'json') {
    logSink(JSON.stringify({ ...fields, ts: new Date().toISOString(), level, msg: message }))
  } else {
    logSink(`[${new Date().toISOString()}] ${level.toUpperCase()} ${message}${fields ? ` ${JSON.stringify(fields)}` : ''}`)
  }
}

export function envInt(name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

export const PLATFORMS = ['qq', 'wechat_mp', 'wechat_cs', 'wecom'] as const

export type PlatformName = typeof PLATFORMS[number]
export type EventName = 'message.incoming' | 'message.outgoing' | 'tool.before' | 'tool.after'

export interface UnifiedMessage {
  platform: PlatformName
  chatId: string
  isGroup: boolean
  senderId: string
  senderName?: string
  text: string
  raw: unknown
  messageId: string
}

export interface MediaPayload {
  kind: 'image' | 'voice'
  data: Uint8Array
  mimeType: string
}

export function mediaBlob(data: Uint8Array, mimeType: string): Blob {
  const buffer = new ArrayBuffer(data.byteLength)
  new Uint8Array(buffer).set(data)
  return new Blob([buffer], { type: mimeType })
}

export interface IAdapter {
  readonly platform: PlatformName
  start(onMsg: (msg: UnifiedMessage) => Promise<void>): Promise<void>
  send(chatId: string, text: string, replyTo?: string): Promise<void>
  stop(): Promise<void>
  sendMedia?(chatId: string, media: MediaPayload, replyTo?: string): Promise<void>
}

export interface JSONSchema {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
}

export interface ToolContext {
  msg: UnifiedMessage
  adapter: IAdapter
}

export interface ToolDef {
  name: string
  description: string
  parameters: JSONSchema
  execute(args: any, ctx: ToolContext): Promise<string>
}

export interface PluginContext {
  bus: EventBus
  tools: ToolRegistry
  config: Record<string, unknown>
  log(message: string, fields?: Record<string, unknown>): void
  adapter?: IAdapter
}

export interface Plugin {
  name: string
  version: string
  description: string
  setup?(ctx: PluginContext): void | Promise<void>
  onReady?(): void | Promise<void>
  onShutdown?(): void | Promise<void>
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: ToolCall[]
  tool_call_id?: string
}

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface LLMResponse {
  content: string
  toolCalls: ToolCall[]
}

export interface LLMConfig {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number
  retries?: number
  retryBaseMs?: number
}

export interface AgentConfig extends LLMConfig {
  maxRounds?: number
  maxHistoryMessages?: number
}

export interface AgentRuntime {
  bus: EventBus
  tools: ToolRegistry
  plugins: PluginManager
  config: AgentConfig
  histories: Map<string, LLMMessage[]>
}

export class EventBus {
  private listeners = new Map<EventName, Array<(value: any) => any>>()

  on(name: EventName, fn: (value: any) => any): void {
    const list = this.listeners.get(name) ?? []
    list.push(fn)
    this.listeners.set(name, list)
  }

  async emit(name: EventName, value: any): Promise<any> {
    for (const fn of this.listeners.get(name) ?? []) {
      const next = await fn(value)
      if (next === false) return false
      if (next !== undefined) value = next
    }
    return value
  }
}

export class ToolRegistry {
  private tools = new Map<string, ToolDef>()
  private cache?: unknown[]

  register(tool: ToolDef): void {
    if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`)
    this.tools.set(tool.name, tool)
    this.cache = undefined
  }

  get(name: string): ToolDef {
    const tool = this.tools.get(name)
    if (!tool) throw new Error(`Unknown tool: ${name}`)
    return tool
  }

  toOpenAITools(): unknown[] {
    if (this.cache) return this.cache
    this.cache = [...this.tools.values()].map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }))
    return this.cache
  }
}

export class PluginManager {
  private plugins: Plugin[] = []

  register(plugin: Plugin): void {
    this.plugins.push(plugin)
  }

  async setupAll(ctx: PluginContext): Promise<void> {
    for (const plugin of this.plugins) await plugin.setup?.(ctx)
  }

  async readyAll(): Promise<void> {
    for (const plugin of this.plugins) await plugin.onReady?.()
  }

  async shutdownAll(): Promise<void> {
    for (const plugin of [...this.plugins].reverse()) await plugin.onShutdown?.()
  }
}

export async function* parseSSEStream(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, any>> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const cr = String.fromCharCode(13)
  const lf = String.fromCharCode(10)
  const separators = [cr + lf + cr + lf, lf + lf, cr + cr, cr + lf + lf, lf + cr + lf]
  let buf = ''
  const parse = (frame: string): Record<string, any> | undefined => {
    const data = frame.split(cr + lf).join(lf).split(cr).join(lf).split(lf)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join(lf)
    if (!data) return
    if (data === '[DONE]') return { done: true }
    return JSON.parse(data)
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      buf += decoder.decode(value, { stream: !done })
      let cut = -1
      let size = 0
      for (const sep of separators) {
        const index = buf.indexOf(sep)
        if (index >= 0 && (cut < 0 || index < cut)) {
          cut = index
          size = sep.length
        }
      }
      while (cut >= 0) {
        const frame = parse(buf.slice(0, cut))
        buf = buf.slice(cut + size)
        if (frame?.done) {
          try { await reader.cancel() } catch {  }
          return
        }
        if (frame) yield frame
        cut = -1
        size = 0
        for (const sep of separators) {
          const index = buf.indexOf(sep)
          if (index >= 0 && (cut < 0 || index < cut)) {
            cut = index
            size = sep.length
          }
        }
      }
      if (done) break
    }
    const last = parse(buf)
    if (last && !last.done) yield last
  } finally {
    reader.releaseLock()
  }
}

export class LLMRetriableError extends Error {}

export async function callLLM(history: LLMMessage[], tools: unknown[], config: LLMConfig): Promise<LLMResponse> {
  const base = config.baseUrl.replace(/\/$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  let resp: Response
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ model: config.model, messages: history, tools, stream: true }),
      signal: AbortSignal.timeout(config.timeoutMs ?? 120_000),
    })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw err
    throw new LLMRetriableError(`LLM network error: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!resp.ok) {
    const text = (await resp.text()).slice(0, 500)
    if (resp.status === 429 || resp.status >= 500) throw new LLMRetriableError(`LLM HTTP ${resp.status}: ${text}`)
    throw new Error(`LLM HTTP ${resp.status}: ${text}`)
  }

  let content = ''
  const calls = new Map<number, ToolCall>()
  const apply = (delta: any) => {
    if (typeof delta?.content === 'string') content += delta.content
    for (const [pos, part] of (delta?.tool_calls ?? []).entries()) {
      const index = part.index ?? pos
      const tc = calls.get(index) ?? { id: part.id ?? `call_${index}`, type: 'function', function: { name: '', arguments: '' } }
      if (part.id) tc.id = part.id
      if (part.function?.name && !tc.function.name) tc.function.name = part.function.name
      tc.function.arguments += part.function?.arguments ?? ''
      calls.set(index, tc)
    }
  }

  if (resp.headers.get('content-type')?.includes('text/event-stream')) {
    if (!resp.body) throw new Error('LLM returned an empty SSE body')
    for await (const frame of parseSSEStream(resp.body)) {
      if (frame?.error) throw new Error(`LLM stream error: ${JSON.stringify(frame.error).slice(0, 300)}`)
      apply(frame.choices?.[0]?.delta)
    }
  } else {
    const data: any = await resp.json()
    apply(data.choices?.[0]?.message)
  }
  return { content, toolCalls: [...calls].sort(([a], [b]) => a - b).map(([, tc]) => tc) }
}

export async function callLLMWithRetry(history: LLMMessage[], tools: unknown[], config: LLMConfig): Promise<LLMResponse> {
  const retries = config.retries ?? 3
  const baseMs = config.retryBaseMs ?? 1_000
  for (let attempt = 0; ; attempt++) {
    try {
      return await callLLM(history, tools, config)
    } catch (err) {
      if (attempt >= retries || !(err instanceof LLMRetriableError)) throw err
      const delay = baseMs * 2 ** attempt
      log('warn', 'LLM call failed, retrying with backoff', { attempt: attempt + 1, delayMs: delay, error: String((err as Error).message).slice(0, 200) })
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

const chatQueues = new WeakMap<AgentRuntime, Map<string, Promise<void>>>()

export async function handleMessage(msg: UnifiedMessage, adapter: IAdapter, runtime: AgentRuntime): Promise<void> {
  const key = `${msg.platform}:${msg.chatId}`
  let queues = chatQueues.get(runtime)
  if (!queues) {
    queues = new Map()
    chatQueues.set(runtime, queues)
  }
  const previous = queues.get(key) ?? Promise.resolve()
  const next = previous.then(
    () => handleMessageNow(msg, adapter, runtime),
    () => handleMessageNow(msg, adapter, runtime),
  )
  queues.set(key, next)
  try { await next } finally { if (queues.get(key) === next) queues.delete(key) }
}

async function handleMessageNow(msg: UnifiedMessage, adapter: IAdapter, runtime: AgentRuntime): Promise<void> {
  try {
    const next = await runtime.bus.emit('message.incoming', msg)
    if (next !== false) await agentLoop(next, adapter, runtime)
  } catch (err) {
    log('error', 'handleMessage failed', { chat: `${msg.platform}:${msg.chatId}`, error: String(err instanceof Error ? err.stack ?? err.message : err).slice(0, 500) })
    try { await adapter.send(msg.chatId, 'Internal error, please retry later.', msg.messageId) } catch {  }
  }
}

export async function agentLoop(msg: UnifiedMessage, adapter: IAdapter, runtime: AgentRuntime): Promise<void> {
  const key = `${msg.platform}:${msg.chatId}`
  let history = runtime.histories.get(key)
  if (!history) {
    history = [{ role: 'system', content: `You are an assistant running on ${msg.platform}. Keep replies concise for IM reading and do not use Markdown tables.` }]
    runtime.histories.set(key, history)
  }
  history.push({ role: 'user', content: msg.text })
  const maxRounds = runtime.config.maxRounds ?? 20
  const maxHistory = runtime.config.maxHistoryMessages ?? Number(process.env.MAX_HISTORY_MESSAGES ?? 40)
  let resp: LLMResponse | undefined
  for (let round = 0; round < maxRounds; round++) {
    trimHistory(history, maxHistory)
    resp = await callLLMWithRetry(history, runtime.tools.toOpenAITools(), runtime.config)
    history.push({ role: 'assistant', content: resp.content, tool_calls: resp.toolCalls })
    if (!resp.toolCalls.length) {
      const out = await runtime.bus.emit('message.outgoing', resp.content)
      if (out !== false && typeof out === 'string' && out) await adapter.send(msg.chatId, out, msg.messageId)
      return
    }
    const results = await Promise.all(resp.toolCalls.map(async call => {
      let out: string
      let before: unknown
      try { before = await runtime.bus.emit('tool.before', call) } catch (err) {
        log('error', 'tool.before listener failed; executing original call', { error: String(err instanceof Error ? err.message : err) })
        before = call
      }
      const tc = before === false ? call : ((before as ToolCall) ?? call)
      if (before === false) {
        out = 'Tool execution denied by plugin'
      } else {
        try {
          const args = JSON.parse(tc.function.arguments || '{}')
          out = await runtime.tools.get(tc.function.name).execute(args, { msg, adapter })
        } catch (err) {
          out = `Tool error: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      return { id: call.id, out }
    }))
    for (const { id, out: raw } of results) {
      let after: unknown
      try { after = await runtime.bus.emit('tool.after', raw) } catch (err) {
        log('error', 'tool.after listener failed; keeping original result', { error: String(err instanceof Error ? err.message : err) })
        after = raw
      }
      const out = after !== false && typeof after === 'string' ? after : raw
      history.push({ role: 'tool', tool_call_id: id, content: truncateToolResult(String(out)) })
    }
  }
  throw new Error(`Tool loop limit (${maxRounds}) reached`)
}

const MAX_TOOL_RESULT = 8_000

function truncateToolResult(out: string): string {
  if (out.length <= MAX_TOOL_RESULT) return out
  return out.slice(0, MAX_TOOL_RESULT) + `\n...[truncated ${out.length - MAX_TOOL_RESULT} chars]`
}

function groupEnd(history: LLMMessage[], start: number): number {
  const item = history[start]
  if (item.role === 'assistant' && item.tool_calls?.length) {
    let end = start + 1
    while (end < history.length && history[end].role === 'tool') end++
    return end
  }
  return start + 1
}

export function trimHistory(history: LLMMessage[], max: number): void {
  if (history.length <= max) return
  while (history.length > max) {
    const end = groupEnd(history, 1)
    if (end <= 1) break
    history.splice(1, end - 1)
  }
}

const STARTED_AT = Date.now()

export function startHealthzServer(platform: string, runtime: AgentRuntime): Promise<Server | undefined> {
  const port = envInt('HEALTHZ_PORT', 9090, 0, 65_535)
  if (!port) return Promise.resolve(undefined)
  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        status: 'ok', platform, uptimeMs: Date.now() - STARTED_AT, activeChats: runtime.histories.size,
      }))
      return
    }
    res.writeHead(404).end()
  })
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    server.once('error', onError)
    server.listen(port, process.env.HEALTHZ_HOST ?? '0.0.0.0', () => {
      server.off('error', onError)
      resolve(server)
    })
  })
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
}

export async function runShutdownSteps(steps: Array<() => Promise<void>>): Promise<number> {
  let failures = 0
  for (const step of steps) {
    try { await step() } catch (err) {
      failures++
      log('error', 'shutdown step failed', { error: String(err instanceof Error ? err.message : err) })
    }
  }
  return failures
}

export const web_search: ToolDef = {
  name: 'web_search',
  description: 'Search the public web and return DuckDuckGo Instant Answer text',
  parameters: {
    type: 'object', properties: { query: { type: 'string', description: 'Search query' } },
    required: ['query'], additionalProperties: false,
  },
  async execute(args) {
    if (typeof args.query !== 'string' || !args.query.trim()) return 'Error: query is required'
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(args.query)}&format=json&no_html=1&skip_disambig=1`
    const resp = await fetch(url, { signal: AbortSignal.timeout(10_000) })
    if (!resp.ok) return `Search HTTP ${resp.status}`
    const data: any = await resp.json()
    const lines: string[] = []
    if (data.AbstractText) lines.push(data.AbstractText, data.AbstractURL)
    for (const item of (data.RelatedTopics ?? []).filter((x: any) => x.FirstURL).slice(0, 5)) {
      lines.push(`${item.Text} ${item.FirstURL}`)
    }
    return lines.join('\n') || 'No results'
  },
}

const readRootCache = new Map<string, string>()

export const read_file: ToolDef = {
  name: 'read_file',
  description: 'Read a UTF-8 text file inside the READ_FILE_ROOTS allowlist',
  parameters: {
    type: 'object', properties: { path: { type: 'string', description: 'File path' } },
    required: ['path'], additionalProperties: false,
  },
  async execute(args) {
    if (typeof args.path !== 'string' || !args.path) return 'Error: path is required'
    const roots = envList('READ_FILE_ROOTS')
    if (!roots.length) return 'Error: READ_FILE_ROOTS is not configured; file access denied'
    const target = isAbsolute(args.path) ? resolve(args.path) : resolve(roots[0], args.path)
    try {
      const real = await realpath(target)
      let allowed = false
      for (const root of roots) {
        let realRoot = readRootCache.get(root)
        if (!realRoot) {
          realRoot = await realpath(resolve(root))
          readRootCache.set(root, realRoot)
        }
        if (isInside(realRoot, real)) {
          allowed = true
          break
        }
      }
      if (!allowed) return 'Error: path is outside the READ_FILE_ROOTS whitelist'
      const info = await stat(real)
      if (!info.isFile()) return 'Error: path is not a file'
      if (info.size > 200_000) return 'Error: file is too large (limit 200000 bytes)'
      return await readFile(real, 'utf8')
    } catch (err) {
      return `File error: ${err instanceof Error ? err.message : String(err)}`
    }
  },
}

const MAX_HTTP_BYTES = 500_000
const MAX_HTTP_REDIRECTS = 5

function isPrivateIp(ip: string): boolean {
  const value = ip.replace(/^\[|\]$/g, '').toLowerCase()
  if (value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80')) return true
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  const v4 = mapped ? mapped[1] : (isIP(value) === 4 ? value : undefined)
  if (!v4) return true
  const parts = v4.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

async function assertPublicHttpUrl(url: URL): Promise<string | undefined> {
  if (process.env.HTTP_GET_ALLOW_PRIVATE === '1') return undefined
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return 'Error: private hosts are not allowed'
  let addresses: Array<{ address: string }>
  try {
    addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true })
  } catch {
    return 'Error: host could not be resolved'
  }
  if (!addresses.length || addresses.some(item => isPrivateIp(item.address))) {
    return 'Error: private or unresolved hosts are not allowed'
  }
  return undefined
}

export const http_get: ToolDef = {
  name: 'http_get',
  description: 'Fetch an HTTP/HTTPS text response with a 10-second timeout and 500 KB limit',
  parameters: {
    type: 'object', properties: { url: { type: 'string', description: 'Full URL' } },
    required: ['url'], additionalProperties: false,
  },
  async execute(args) {
    let url: URL
    try { url = new URL(args.url) } catch { return 'Error: invalid URL' }
    for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop++) {
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Error: only http and https are allowed'
      const guard = await assertPublicHttpUrl(url)
      if (guard) return guard
      const resp = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'manual' })
      const location = resp.headers.get('location')
      if ([301, 302, 303, 307, 308].includes(resp.status) && location) {
        await resp.body?.cancel()
        if (hop === MAX_HTTP_REDIRECTS) return 'Error: too many redirects'
        try { url = new URL(location, url) } catch { return 'Error: invalid redirect URL' }
        continue
      }
      if (!resp.ok) return `HTTP ${resp.status}: ${(await resp.text()).slice(0, 500)}`
      if (Number(resp.headers.get('content-length')) > MAX_HTTP_BYTES) return 'Error: response is too large'
      if (!resp.body) return ''
      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let text = ''
      let size = 0
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          size += value.length
          if (size > MAX_HTTP_BYTES) {
            await reader.cancel()
            return 'Error: response is too large'
          }
          text += decoder.decode(value, { stream: true })
        }
        return text + decoder.decode()
      } finally {
        reader.releaseLock()
      }
    }
    return 'Error: too many redirects'
  },
}

export const send_to_chat: ToolDef = {
  name: 'send_to_chat',
  description: 'Proactively send a message to a chat through the current platform adapter',
  parameters: {
    type: 'object',
    properties: {
      chatId: { type: 'string', description: 'Target chat ID' },
      text: { type: 'string', description: 'Message content' },
    },
    required: ['chatId', 'text'], additionalProperties: false,
  },
  async execute(args, ctx) {
    if (!args.chatId || !args.text) return 'Error: chatId and text are required'
    await ctx.adapter.send(String(args.chatId), String(args.text))
    return `Message sent to ${args.chatId}`
  },
}

function envList(name: string): string[] {
  return (process.env[name] ?? '').split(process.platform === 'win32' ? ';' : ':').map(s => s.trim()).filter(Boolean)
}

function tokenizeCommand(line: string): string[] | undefined {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let started = false
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = undefined
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue }
    if (/\s/.test(ch)) {
      if (started) { tokens.push(current); current = ''; started = false }
      continue
    }
    current += ch
    started = true
  }
  if (quote) return undefined
  if (started) tokens.push(current)
  return tokens
}

const MAX_COMMAND_OUTPUT = 100_000

export const run_command: ToolDef = {
  name: 'run_command',
  description: 'Run an allowlisted command with arguments and return combined stdout/stderr',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string', description: 'Command line to run' } },
    required: ['command'], additionalProperties: false,
  },
  async execute(args) {
    if (typeof args.command !== 'string' || !args.command.trim()) return 'Error: command is required'
    const argv = tokenizeCommand(args.command)
    if (!argv?.length) return 'Error: invalid command'
    const allowlist = envList('COMMAND_ALLOWLIST').map(s => s.toLowerCase())
    const first = argv[0].toLowerCase()
    if (!allowlist.includes(first)) return `Error: command "${first}" is not in COMMAND_ALLOWLIST`
    const timeoutMs = envInt('COMMAND_TIMEOUT_MS', 60_000, 1)
    return await new Promise<string>(resolve => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (text: string) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(truncateToolResult(text))
      }
      const child = spawn(argv[0], argv.slice(1), {
        shell: false,
        cwd: process.env.COMMAND_CWD || undefined,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const killTree = () => {
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'])
          killer.on('error', () => {  })
        } else if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
        }
      }
      let out = ''
      const collect = (chunk: Buffer | string) => {
        out += chunk.toString()
        if (out.length > MAX_COMMAND_OUTPUT) {
          killTree()
          finish(`Error: command output exceeded ${MAX_COMMAND_OUTPUT} chars\n${out.slice(0, MAX_COMMAND_OUTPUT)}`)
        }
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      timer = setTimeout(() => {
        killTree()
        finish(`Error: command timed out after ${timeoutMs}ms\n${out}`)
      }, timeoutMs)
      child.on('error', err => finish(`Command error: ${err.message}`))
      child.on('close', code => finish(`exit ${code}\n${out}`))
    })
  },
}

export const write_file: ToolDef = {
  name: 'write_file',
  description: 'Write UTF-8 text to a file inside the WRITE_ROOTS allowlist (parent directory must already exist)',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Target file path' },
      content: { type: 'string', description: 'UTF-8 file content' },
    },
    required: ['path', 'content'], additionalProperties: false,
  },
  async execute(args) {
    if (typeof args.path !== 'string' || !args.path) return 'Error: path is required'
    if (typeof args.content !== 'string') return 'Error: content is required'
    if (Buffer.byteLength(args.content, 'utf8') > 1_000_000) return 'Error: content is too large (limit 1000000 bytes)'
    const roots = envList('WRITE_ROOTS')
    if (!roots.length) return 'Error: WRITE_ROOTS is not configured; file writes denied'
    const target = isAbsolute(args.path) ? resolve(args.path) : resolve(roots[0], args.path)
    try {
      const existing = await lstat(target).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return undefined
        throw err
      })
      if (existing?.isSymbolicLink()) return 'Error: symbolic link targets are not allowed'
      if (existing && !existing.isFile()) return 'Error: path is not a file'
      const realTarget = existing ? await realpath(target) : undefined
      const parent = await realpath(dirname(target))
      let allowed = false
      for (const root of roots) {
        let realRoot = readRootCache.get(root)
        if (!realRoot) {
          realRoot = await realpath(resolve(root))
          readRootCache.set(root, realRoot)
        }
        if (realTarget && !isInside(realRoot, realTarget)) continue
        if (isInside(realRoot, parent)) { allowed = true; break }
      }
      if (!allowed) return 'Error: path is outside the WRITE_ROOTS whitelist'
      const info = await stat(parent)
      if (!info.isDirectory()) return 'Error: parent path is not a directory'
      await writeFile(target, args.content, 'utf8')
      return `Wrote ${Buffer.byteLength(args.content, 'utf8')} bytes to ${target}`
    } catch (err) {
      return `Write error: ${err instanceof Error ? err.message : String(err)}`
    }
  },
}

const MAX_MEDIA_BYTES = 20_000_000

export const generate_image: ToolDef = {
  name: 'generate_image',
  description: 'Generate an image from a text prompt and send it to the current chat',
  parameters: {
    type: 'object',
    properties: { prompt: { type: 'string', description: 'Image description' } },
    required: ['prompt'], additionalProperties: false,
  },
  async execute(args, ctx) {
    if (typeof args.prompt !== 'string' || !args.prompt.trim()) return 'Error: prompt is required'
    const baseUrl = (process.env.IMAGE_BASE_URL ?? process.env.LLM_BASE_URL ?? '').replace(/\/$/, '')
    const apiKey = process.env.IMAGE_API_KEY ?? process.env.LLM_API_KEY ?? ''
    const model = process.env.IMAGE_MODEL
    if (!model) return 'Error: IMAGE_MODEL is not configured'
    if (!baseUrl || !apiKey) return 'Error: image provider URL/key is not configured'
    if (!ctx.adapter.sendMedia) return 'Error: current platform does not support sending images'
    const resp = await fetch(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, prompt: args.prompt, n: 1, response_format: 'b64_json' }),
      signal: AbortSignal.timeout(envInt('IMAGE_TIMEOUT_MS', 300_000, 1)),
    })
    if (!resp.ok) return `Image HTTP ${resp.status}: ${(await resp.text()).slice(0, 500)}`
    const data: any = await resp.json()
    const b64 = data?.data?.[0]?.b64_json
    if (!b64) return 'Error: provider returned no image data'
    if (typeof b64 !== 'string' || b64.length > MAX_MEDIA_BYTES * 2) return 'Error: generated image is too large'
    const bytes = Uint8Array.from(Buffer.from(b64, 'base64'))
    if (bytes.byteLength > MAX_MEDIA_BYTES) return 'Error: generated image is too large'
    await ctx.adapter.sendMedia(ctx.msg.chatId, { kind: 'image', data: bytes, mimeType: 'image/png' }, ctx.msg.messageId)
    return 'Image generated and sent'
  },
}

export const generate_tts: ToolDef = {
  name: 'generate_tts',
  description: 'Convert text to speech and send it to the current chat as a voice/audio message',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string', description: 'Text to speak' } },
    required: ['text'], additionalProperties: false,
  },
  async execute(args, ctx) {
    if (typeof args.text !== 'string' || !args.text.trim()) return 'Error: text is required'
    const baseUrl = (process.env.TTS_BASE_URL ?? process.env.LLM_BASE_URL ?? '').replace(/\/$/, '')
    const apiKey = process.env.TTS_API_KEY ?? process.env.LLM_API_KEY ?? ''
    const model = process.env.TTS_MODEL
    if (!model) return 'Error: TTS_MODEL is not configured'
    if (!baseUrl || !apiKey) return 'Error: TTS provider URL/key is not configured'
    if (!ctx.adapter.sendMedia) return 'Error: current platform does not support sending voice'
    const resp = await fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, input: args.text, voice: process.env.TTS_VOICE ?? 'alloy', response_format: 'mp3' }),
      signal: AbortSignal.timeout(envInt('TTS_TIMEOUT_MS', 180_000, 1)),
    })
    if (!resp.ok) return `TTS HTTP ${resp.status}: ${(await resp.text()).slice(0, 500)}`
    const bytes = new Uint8Array(await resp.arrayBuffer())
    if (!bytes.length) return 'Error: provider returned empty audio'
    if (bytes.byteLength > MAX_MEDIA_BYTES) return 'Error: generated audio is too large'
    await ctx.adapter.sendMedia(ctx.msg.chatId, { kind: 'voice', data: bytes, mimeType: 'audio/mpeg' }, ctx.msg.messageId)
    return 'Voice message generated and sent'
  },
}

export function createRuntime(config: AgentConfig): AgentRuntime {
  const tools = new ToolRegistry()
  tools.register(web_search)
  tools.register(read_file)
  tools.register(http_get)
  tools.register(send_to_chat)
  if (process.env.IMAGE_MODEL) tools.register(generate_image)
  if (process.env.TTS_MODEL) tools.register(generate_tts)
  if (process.env.COMMAND_ALLOWLIST) tools.register(run_command)
  if (process.env.WRITE_ROOTS) tools.register(write_file)
  return {
    bus: new EventBus(), tools, plugins: new PluginManager(), config,
    histories: new Map(),
  }
}

export class RateLimitPlugin implements Plugin {
  name = 'rate-limit'
  version = '1.0.0'
  description = 'Allows five messages per chat in a 60-second window'
  private hits = new Map<string, number[]>()
  private now: () => number

  constructor(now: () => number = Date.now) { this.now = now }

  setup(ctx: PluginContext): void {
    ctx.bus.on('message.incoming', (msg: UnifiedMessage) => {
      const key = `${msg.platform}:${msg.chatId}`
      const time = this.now()
      const recent = (this.hits.get(key) ?? []).filter(t => time - t < 60_000)
      if (recent.length >= 5) return false
      recent.push(time)
      this.hits.set(key, recent)
      for (const [k, v] of this.hits) {
        if (v.every(t => time - t >= 60_000)) this.hits.delete(k)
      }
    })
  }
}

export class KeywordReplyPlugin implements Plugin {
  name = 'keyword-reply'
  version = '1.0.0'
  description = 'Answers fixed keywords without calling the LLM'

  private replies: Record<string, string>

  constructor(replies: Record<string, string>) { this.replies = replies }

  setup(ctx: PluginContext): void {
    ctx.bus.on('message.incoming', async (msg: UnifiedMessage) => {
      const reply = this.replies[msg.text.trim()]
      if (reply === undefined) return
      if (!ctx.adapter) throw new Error('KeywordReplyPlugin requires an adapter')
      await ctx.adapter.send(msg.chatId, reply, msg.messageId)
      return false
    })
  }
}

export class ToolAuditPlugin implements Plugin {
  name = 'tool-audit'
  version = '1.0.0'
  description = 'Logs tool names, argument keys, elapsed time, and result length'
  private pending: Array<{ name: string; start: number }> = []

  setup(ctx: PluginContext): void {
    ctx.bus.on('tool.before', (tc: ToolCall) => {
      let keys = '<invalid json>'
      try { keys = Object.keys(JSON.parse(tc.function.arguments || '{}')).join(',') } catch {  }
      ctx.log(`tool.before ${tc.function.name} args={${keys}} bytes=${Buffer.byteLength(tc.function.arguments)}`)
      this.pending.push({ name: tc.function.name, start: Date.now() })
    })
    ctx.bus.on('tool.after', (result: string) => {
      const item = this.pending.pop()
      if (!item) return
      ctx.log(`tool.after ${item.name} ${Date.now() - item.start}ms resultLength=${result.length}`)
    })
  }
}

export interface OneBotAdapterConfig {
  host?: string
  port?: number
  path?: string
  accessToken?: string
}

function cqUnescape(value: string): string {
  return value.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&')
}

function cqText(message: string): string {
  return message.replace(/\[CQ:([^,\]]+)(?:,([^\]]*))?\]/g, (_all, type: string, params = '') => {
    if (type !== 'text') return ''
    const match = params.match(/(?:^|,)text=([\s\S]*)$/)
    return match ? cqUnescape(match[1]) : ''
  }).trim()
}

export function oneBotEventToMessage(event: any): UnifiedMessage | undefined {
  if (event?.post_type !== 'message' || !['private', 'group'].includes(event.message_type)) return
  const text = Array.isArray(event.message)
    ? event.message.filter((part: any) => part.type === 'text').map((part: any) => part.data?.text ?? '').join('').trim()
    : cqText(String(event.message ?? ''))
  if (!text) return
  const isGroup = event.message_type === 'group'
  return {
    platform: 'qq', chatId: String(isGroup ? event.group_id : event.user_id), isGroup,
    senderId: String(event.user_id), senderName: event.nickname ?? event.sender?.nickname,
    text, raw: event, messageId: String(event.message_id),
  }
}

let echo = 0
export function oneBotSendFrame(type: 'group' | 'private', chatId: string, text: string): Record<string, unknown> {
  const id = /^\d+$/.test(chatId) ? Number(chatId) : chatId
  return {
    action: type === 'group' ? 'send_group_msg' : 'send_private_msg',
    params: type === 'group' ? { group_id: id, message: text } : { user_id: id, message: text },
    echo: `mini-${Date.now()}-${++echo}`,
  }
}

function encodeFrame(payload: string, opcode = 1): Buffer {
  const data = Buffer.from(payload, 'utf8')
  let header: Buffer
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length])
  } else if (data.length <= 65_535) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(data.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(data.length), 2)
  }
  return Buffer.concat([header, data])
}

function decodeFrames(buffer: Buffer): { frames: Array<{ opcode: number; payload: Buffer; fin: boolean }>; rest: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer; fin: boolean }> = []
  let rest = buffer
  while (rest.length >= 2) {
    const fin = Boolean(rest[0] & 0x80)
    const opcode = rest[0] & 0x0f
    const masked = Boolean(rest[1] & 0x80)
    let length = rest[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (rest.length < 4) break
      length = rest.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (rest.length < 10) break
      const big = rest.readBigUInt64BE(2)
      if (big > 1_000_000n) throw new Error('OneBot frame too large')
      length = Number(big)
      offset = 10
    }
    if (length > 1_000_000) throw new Error('OneBot frame too large')
    const maskOffset = offset
    offset += masked ? 4 : 0
    if (rest.length < offset + length) break
    const payload = Buffer.from(rest.subarray(offset, offset + length))
    if (masked) {
      const mask = rest.subarray(maskOffset, maskOffset + 4)
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
    }
    frames.push({ opcode, payload, fin })
    rest = rest.subarray(offset + length)
  }
  return { frames, rest }
}

export class OneBotAdapter implements IAdapter {
  readonly platform = 'qq' as const
  private config: Required<Pick<OneBotAdapterConfig, 'host' | 'port' | 'path' | 'accessToken'>>
  private server?: Server
  private sockets = new Set<Duplex>()
  private buffers = new Map<Duplex, Buffer>()
  private fragments = new Map<Duplex, { chunks: Buffer[]; size: number }>()
  private seen = new Set<string>()
  private routes = new Map<Duplex, Map<string, 'group' | 'private'>>()
  private chatSockets = new Map<string, Duplex>()
  private pending = new Map<string, { resolve: (value: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>()
  private onMsg?: (msg: UnifiedMessage) => Promise<void>

  constructor(config: OneBotAdapterConfig) {
    if (!config.accessToken) throw new Error('OneBot accessToken is required')
    this.config = {
      host: config.host ?? '127.0.0.1', port: config.port ?? 8080,
      path: config.path ?? '/onebot/v11/ws', accessToken: config.accessToken,
    }
  }

  private tokenMatches(value?: string): boolean {
    if (!value) return false
    const actual = Buffer.from(value)
    const expected = Buffer.from(this.config.accessToken)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }

  private authorized(req: IncomingMessage): boolean {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const header = req.headers.authorization
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined
    return this.tokenMatches(bearer) || this.tokenMatches(url.searchParams.get('access_token') ?? undefined)
  }

  private async handleMessage(payload: string, socket: Duplex): Promise<void> {
    const data = JSON.parse(payload)
    if (data.echo && this.pending.has(data.echo)) {
      const item = this.pending.get(data.echo)!
      this.pending.delete(data.echo)
      clearTimeout(item.timer)
      if (data.retcode === 0) item.resolve(data.data)
      else item.reject(new Error(`OneBot action failed: ${data.message ?? data.retcode}`))
      return
    }
    const msg = oneBotEventToMessage(data)
    if (!msg) return
    const eventKey = `${msg.chatId}:${msg.messageId}`
    if (this.seen.has(eventKey)) return
    this.seen.add(eventKey)
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!)
    let routes = this.routes.get(socket)
    if (!routes) {
      routes = new Map<string, 'group' | 'private'>()
      this.routes.set(socket, routes)
    }
    routes.set(msg.chatId, msg.isGroup ? 'group' : 'private')
    this.chatSockets.set(msg.chatId, socket)
    await this.onMsg?.(msg)
  }

  private attach(socket: Duplex): void {
    this.sockets.add(socket)
    this.buffers.set(socket, Buffer.alloc(0))
    socket.on('data', chunk => {
      const buffer = Buffer.concat([this.buffers.get(socket) ?? Buffer.alloc(0), chunk])
      try {
        const { frames, rest } = decodeFrames(buffer)
        this.buffers.set(socket, rest)
        for (const frame of frames) {
          if (frame.opcode === 8) {
            socket.end(encodeFrame('', 8))
            continue
          }
          if (frame.opcode === 9) {
            socket.write(encodeFrame(frame.payload.toString('utf8'), 10))
            continue
          }
          const dispatch = (payload: Buffer) => {
            void this.handleMessage(payload.toString('utf8'), socket).catch(err => {
              socket.destroy(err instanceof Error ? err : new Error(String(err)))
            })
          }
          if (frame.opcode === 1) {
            if (frame.fin) dispatch(frame.payload)
            else this.fragments.set(socket, { chunks: [frame.payload], size: frame.payload.length })
          } else if (frame.opcode === 0) {
            const fragment = this.fragments.get(socket)
            if (!fragment) throw new Error('Unexpected OneBot continuation frame')
            fragment.chunks.push(frame.payload)
            fragment.size += frame.payload.length
            if (fragment.size > 1_000_000) throw new Error('OneBot message too large')
            if (frame.fin) {
              this.fragments.delete(socket)
              dispatch(Buffer.concat(fragment.chunks))
            }
          }
        }
      } catch (err) {
        socket.destroy(err instanceof Error ? err : new Error(String(err)))
      }
    })
    socket.on('close', () => {
      for (const chatId of this.routes.get(socket)?.keys() ?? []) {
        if (this.chatSockets.get(chatId) === socket) this.chatSockets.delete(chatId)
      }
      this.routes.delete(socket)
      this.sockets.delete(socket)
      this.buffers.delete(socket)
      this.fragments.delete(socket)
    })
    socket.on('error', () => {})
  }

  async start(onMsg: (msg: UnifiedMessage) => Promise<void>): Promise<void> {
    if (this.server) return
    this.onMsg = onMsg
    this.server = createServer((_req, res) => res.writeHead(200).end('OneBot v11 reverse WebSocket'))
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== this.config.path || !this.authorized(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const key = req.headers['sec-websocket-key']
      if (!key) {
        socket.destroy()
        return
      }
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
      socket.write(head)
      this.attach(socket)
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.config.port, this.config.host, resolve)
    })
  }

  async send(chatId: string, text: string): Promise<void> {
    const socket = this.chatSockets.get(chatId) ?? (this.sockets.values().next().value as Duplex | undefined)
    if (!socket) throw new Error('No OneBot protocol endpoint connected')
    const frame = oneBotSendFrame(this.routes.get(socket)?.get(chatId) ?? 'private', chatId, text)
    const echo = frame.echo as string
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo)
        reject(new Error('OneBot action timed out'))
      }, 10_000)
      this.pending.set(echo, { resolve, reject, timer })
      socket.write(encodeFrame(JSON.stringify(frame)))
    })
  }

  address(): { port: number } {
    const addr = this.server?.address()
    if (!addr || typeof addr === 'string') throw new Error('OneBot adapter is not started')
    return { port: addr.port }
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    this.routes.clear()
    this.chatSockets.clear()
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(new Error('OneBot adapter stopped'))
    }
    this.pending.clear()
    const server = this.server
    this.server = undefined
    if (server) await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  }
}

export interface AdapterConfig {
  token: string
  encodingAESKey: string
  receiveId: string
  secret?: string
  agentId?: number
  openKfId?: string
  host?: string
  port?: number
  path?: string
}

class CallbackError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const MAX_DEDUP_ENTRIES = 1000
const CALLBACK_WINDOW_SECONDS = 300
const MAX_CONNECT_FAILURES = 5

function safeEqual(actual: string, expected: string): boolean {
  const left = Buffer.from(actual)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function redactSecrets(value: string): string {
  return value
    .replace(/([?&][^=&#\s]+=)[^&#\s]*/g, '$1***')
    .replace(/\b(token|ticket|access_token|secret|password|api[_-]?key)=([^\s&"']+)/gi, '$1=***')
    .replace(/(Bearer\s+)\S+/gi, '$1***')
}

export function decodeAESKey(value: string): Buffer {
  if (!/^[A-Za-z0-9+/]{43}$/.test(value)) throw new Error('EncodingAESKey must contain 43 Base64 characters')
  const key = Buffer.from(`${value}=`, 'base64')
  if (key.length !== 32) throw new Error('EncodingAESKey must decode to 32 bytes')
  return key
}

export function pkcs7Pad(data: Buffer, blockSize = 32): Buffer {
  const pad = blockSize - data.length % blockSize
  return Buffer.concat([data, Buffer.alloc(pad, pad)])
}

export function pkcs7Unpad(data: Buffer, blockSize = 32): Buffer {
  const pad = data.at(-1)
  if (!pad || pad > blockSize || pad > data.length) throw new Error('Invalid PKCS#7 padding')
  for (let i = data.length - pad; i < data.length; i++) {
    if (data[i] !== pad) throw new Error('Invalid PKCS#7 padding')
  }
  return data.subarray(0, data.length - pad)
}

export function sha1Signature(token: string, timestamp: string, nonce: string, encrypted: string): string {
  return createHash('sha1').update([token, timestamp, nonce, encrypted].sort().join('')).digest('hex')
}

function plainSignature(token: string, timestamp: string, nonce: string): string {
  return createHash('sha1').update([token, timestamp, nonce].sort().join('')).digest('hex')
}

export function encryptMessage(message: string, receiveId: string, key: Buffer): string {
  const text = Buffer.from(message, 'utf8')
  const receiver = Buffer.from(receiveId, 'utf8')
  const prefix = Buffer.alloc(20)
  randomBytes(16).copy(prefix)
  prefix.writeUInt32BE(text.length, 16)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  return Buffer.concat([cipher.update(pkcs7Pad(Buffer.concat([prefix, text, receiver]))), cipher.final()]).toString('base64')
}

export function decryptMessage(encrypted: string, key: Buffer, receiveId: string): string {
  const cipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  const plain = pkcs7Unpad(Buffer.concat([cipher.update(Buffer.from(encrypted, 'base64')), cipher.final()]))
  if (plain.length < 20) throw new Error('Invalid encrypted message')
  const length = plain.readUInt32BE(16)
  if (length > plain.length - 20) throw new Error('Invalid encrypted message length')
  const receiver = plain.subarray(20 + length)
  const expected = Buffer.from(receiveId, 'utf8')
  if (receiver.length !== expected.length || !timingSafeEqual(receiver, expected)) {
    throw new Error('Encrypted message receiveid mismatch')
  }
  return plain.subarray(20, 20 + length).toString('utf8')
}

function decodeXml(value: string): string {
  return value.replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

export function parseXml(xml: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of xml.matchAll(/<([A-Za-z0-9_]+)>((?:<!\[CDATA\[[\s\S]*?\]\]>|[^<])*)<\/\1>/g)) {
    const raw = match[2].trim()
    out[match[1]] = raw.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g)
      .map(part => part.startsWith('<![CDATA[') ? part.slice(9, -3) : decodeXml(part)).join('')
  }
  return out
}

export function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

export function weComXmlToMessage(xml: string): UnifiedMessage | undefined {
  const data = parseXml(xml)
  if (data.MsgType !== 'text' || !data.Content) return
  return {
    platform: 'wecom', chatId: data.FromUserName, isGroup: false,
    senderId: data.FromUserName, senderName: undefined, text: data.Content,
    raw: xml, messageId: data.MsgId ?? `${data.CreateTime}:${data.FromUserName}`,
  }
}

export function weChatXmlToMessage(xml: string, platform: 'wechat_mp' | 'wechat_cs'): UnifiedMessage | undefined {
  const data = parseXml(xml)
  if (data.MsgType !== 'text' || !data.Content) return
  return {
    platform, chatId: data.FromUserName, isGroup: false,
    senderId: data.FromUserName, senderName: undefined, text: data.Content,
    raw: xml, messageId: data.MsgId ?? `${data.CreateTime}:${data.FromUserName}`,
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1_000_000) throw new CallbackError(413, 'Callback body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export abstract class BaseAdapter implements IAdapter {
  abstract readonly platform: PlatformName
  protected server?: Server
  private key: Buffer
  private tokenValue = ''
  private tokenExpires = 0
  private tokenRequest?: Promise<string>
  private cursor = ''
  private processed = new Set<string>()
  private seenNonces = new Set<string>()
  private pending = new Set<Promise<void>>()
  protected config: AdapterConfig
  protected fetcher: typeof fetch

  constructor(config: AdapterConfig, fetcher: typeof fetch = fetch) {
    this.config = config
    this.fetcher = fetcher
    this.key = decodeAESKey(config.encodingAESKey)
  }

  protected getToken(url: string, params: Record<string, string>): Promise<string> {
    if (this.tokenValue && Date.now() < this.tokenExpires) return Promise.resolve(this.tokenValue)
    if (this.tokenRequest) return this.tokenRequest
    this.tokenRequest = (async () => {
      const query = new URLSearchParams(params)
      const resp = await this.fetcher(`${url}?${query}`)
      const data: any = await resp.json()
      if (!resp.ok || data.errcode || !data.access_token) {
        throw new Error(`Token request failed: ${data.errmsg ?? resp.status}`)
      }
      this.tokenValue = data.access_token
      this.tokenExpires = Date.now() + Math.max(60, data.expires_in - 60) * 1000
      return this.tokenValue
    })()
    return this.tokenRequest.finally(() => { this.tokenRequest = undefined })
  }

  protected async postJson(url: string, body: unknown, token: string): Promise<any> {
    const resp = await this.fetcher(`${url}?access_token=${encodeURIComponent(token)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const data: any = await resp.json()
    if (!resp.ok || data.errcode) throw new Error(`API request failed: ${data.errmsg ?? resp.status}`)
    return data
  }

  private checkReplay(query: URLSearchParams): void {
    const timestamp = query.get('timestamp') ?? ''
    const seconds = Number(timestamp)
    if (!timestamp || !Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > CALLBACK_WINDOW_SECONDS) {
      throw new CallbackError(403, 'Stale callback timestamp')
    }
    const nonce = query.get('nonce') ?? ''
    if (!nonce) throw new CallbackError(403, 'Missing callback nonce')
    const key = `${timestamp}:${nonce}`
    if (this.seenNonces.has(key)) throw new CallbackError(403, 'Replayed callback nonce')
    this.seenNonces.add(key)
    if (this.seenNonces.size > MAX_DEDUP_ENTRIES) this.seenNonces.delete(this.seenNonces.values().next().value!)
  }

  protected verify(query: URLSearchParams, encrypted: string): void {
    const timestamp = query.get('timestamp') ?? ''
    const nonce = query.get('nonce') ?? ''
    const actual = query.get('msg_signature') ?? ''
    if (!actual || !safeEqual(actual, sha1Signature(this.config.token, timestamp, nonce, encrypted))) {
      throw new CallbackError(403, 'Invalid callback signature')
    }
    this.checkReplay(query)
  }

  protected verifyPlain(query: URLSearchParams): void {
    const timestamp = query.get('timestamp') ?? ''
    const nonce = query.get('nonce') ?? ''
    const actual = query.get('signature') ?? ''
    if (!actual || !safeEqual(actual, plainSignature(this.config.token, timestamp, nonce))) {
      throw new CallbackError(403, 'Invalid callback signature')
    }
    this.checkReplay(query)
  }

  protected decrypt(encrypted: string): string {
    return decryptMessage(encrypted, this.key, this.config.receiveId)
  }

  protected abstract verifyUrl(query: URLSearchParams): Promise<string>
  protected abstract parseMessage(xml: string, query: URLSearchParams): Promise<UnifiedMessage | undefined>
  protected parseMessages?(xml: string, query: URLSearchParams): Promise<UnifiedMessage[]>
  protected abstract sendWithToken(chatId: string, text: string, token: string): Promise<void>

  async start(onMsg: (msg: UnifiedMessage) => Promise<void>): Promise<void> {
    if (this.server) return
    const path = this.config.path ?? '/callback'
    this.server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== path) {
        res.writeHead(404).end()
        return
      }
      try {
        if (req.method === 'GET') {
          const echo = await this.verifyUrl(url.searchParams)
          res.writeHead(200, { 'content-type': 'text/plain' }).end(echo)
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405).end()
          return
        }
        const xml = await readBody(req)
        const messages = this.parseMessages
          ? await this.parseMessages(xml, url.searchParams)
          : [await this.parseMessage(xml, url.searchParams)].filter((msg): msg is UnifiedMessage => Boolean(msg))
        res.writeHead(200, { 'content-type': 'text/plain' }).end('success')
        const task = this.dispatchMessages(messages, onMsg)
        this.pending.add(task)
        void task.finally(() => this.pending.delete(task)).catch(() => {})
      } catch (err) {
        const status = err instanceof CallbackError ? err.status : 400
        res.writeHead(status, { 'content-type': 'text/plain' }).end(err instanceof Error ? err.message : 'Callback failed')
      }
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.config.port ?? 3000, this.config.host ?? '0.0.0.0', resolve)
    })
  }

  private async dispatchMessages(messages: UnifiedMessage[], onMsg: (msg: UnifiedMessage) => Promise<void>): Promise<void> {
    for (const msg of messages) {
      const key = `${msg.platform}:${msg.messageId}`
      if (this.processed.has(key)) continue
      this.processed.add(key)
      if (this.processed.size > MAX_DEDUP_ENTRIES) this.processed.delete(this.processed.values().next().value!)
      try {
        await onMsg(msg)
      } catch (err) {
        console.error('[BaseAdapter] callback handler failed', err)
      }
    }
  }

  async send(chatId: string, text: string): Promise<void> {
    const token = await this.requireToken()
    await this.sendWithToken(chatId, text, token)
  }

  protected abstract requireToken(): Promise<string>

  protected voiceRequiresAmr = false
  protected mediaUploadUrl(_type: string): string | undefined { return undefined }
  protected mediaSendUrl(): string | undefined { return undefined }
  protected mediaSendBody(_chatId: string, _msgtype: string, _mediaId: string): unknown { return undefined }

  protected async uploadMedia(url: string, type: string, data: Uint8Array, filename: string, token: string): Promise<string> {
    const form = new FormData()
    form.append('media', mediaBlob(data, 'application/octet-stream'), filename)
    const resp = await this.fetcher(`${url}?access_token=${encodeURIComponent(token)}&type=${type}`, {
      method: 'POST', body: form,
    })
    const result: any = await resp.json()
    if (!resp.ok || result.errcode) throw new Error(`Media upload failed: ${result.errmsg ?? resp.status}`)
    return result.media_id
  }

  async sendMedia(chatId: string, media: MediaPayload, _replyTo?: string): Promise<void> {
    const token = await this.requireToken()
    const msgtype = media.kind === 'voice' && this.voiceRequiresAmr ? 'file' : media.kind
    const upload = this.mediaUploadUrl(msgtype)
    const sendUrl = this.mediaSendUrl()
    if (!upload || !sendUrl) throw new Error('Media is not supported on this adapter')
    const filename = msgtype === 'image' ? 'image.png' : 'voice.mp3'
    const mediaId = await this.uploadMedia(upload, msgtype, media.data, filename, token)
    await this.postJson(sendUrl, this.mediaSendBody(chatId, msgtype, mediaId), token)
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = undefined
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
    await Promise.allSettled([...this.pending])
  }

  protected nextCursor(): string { return this.cursor }
  protected setCursor(value: string): void { this.cursor = value }
}

export class WeComAdapter extends BaseAdapter {
  readonly platform = 'wecom' as const
  protected voiceRequiresAmr = true

  protected mediaUploadUrl(_type: string): string {
    return 'https://qyapi.weixin.qq.com/cgi-bin/media/upload'
  }

  protected mediaSendUrl(): string {
    return 'https://qyapi.weixin.qq.com/cgi-bin/message/send'
  }

  protected mediaSendBody(chatId: string, msgtype: string, mediaId: string): unknown {
    return { touser: chatId, agentid: this.config.agentId, msgtype, [msgtype]: { media_id: mediaId } }
  }

  protected async verifyUrl(query: URLSearchParams): Promise<string> {
    const echo = query.get('echostr') ?? ''
    this.verify(query, echo)
    return this.decrypt(echo)
  }

  protected async parseMessage(xml: string, query: URLSearchParams): Promise<UnifiedMessage | undefined> {
    const encrypted = parseXml(xml).Encrypt
    if (!encrypted) throw new CallbackError(400, 'Missing Encrypt field')
    this.verify(query, encrypted)
    return weComXmlToMessage(this.decrypt(encrypted))
  }

  protected requireToken(): Promise<string> {
    if (!this.config.secret) return Promise.reject(new Error('WECOM_SECRET is required'))
    return this.getToken('https://qyapi.weixin.qq.com/cgi-bin/gettoken', {
      corpid: this.config.receiveId, corpsecret: this.config.secret,
    })
  }

  protected async sendWithToken(chatId: string, text: string, token: string): Promise<void> {
    if (!this.config.agentId) throw new Error('WECOM_AGENT_ID is required')
    await this.postJson('https://qyapi.weixin.qq.com/cgi-bin/message/send', {
      touser: chatId, agentid: this.config.agentId, msgtype: 'text', text: { content: text },
    }, token)
  }
}

export class WeChatMPAdapter extends BaseAdapter {
  readonly platform = 'wechat_mp' as const
  protected mediaUploadUrl(type: string): string {
    return 'https://api.weixin.qq.com/cgi-bin/media/upload'
  }

  protected mediaSendUrl(): string {
    return 'https://api.weixin.qq.com/cgi-bin/message/custom/send'
  }

  protected mediaSendBody(chatId: string, msgtype: string, mediaId: string): unknown {
    return { touser: chatId, msgtype, [msgtype]: { media_id: mediaId } }
  }

  protected async verifyUrl(query: URLSearchParams): Promise<string> {
    const echo = query.get('echostr') ?? ''
    if (query.get('encrypt_type') === 'aes' || query.has('msg_signature')) {
      this.verify(query, echo)
      return this.decrypt(echo)
    }
    this.verifyPlain(query)
    return echo
  }

  protected async parseMessage(xml: string, query: URLSearchParams): Promise<UnifiedMessage | undefined> {
    const encrypted = parseXml(xml).Encrypt
    let plain = xml
    if (encrypted) {
      this.verify(query, encrypted)
      plain = this.decrypt(encrypted)
    } else {
      this.verifyPlain(query)
    }
    return weChatXmlToMessage(plain, 'wechat_mp')
  }

  protected requireToken(): Promise<string> {
    if (!this.config.secret) return Promise.reject(new Error('WECHAT_MP_SECRET is required'))
    return this.getToken('https://api.weixin.qq.com/cgi-bin/token', {
      grant_type: 'client_credential', appid: this.config.receiveId, secret: this.config.secret,
    })
  }

  protected async sendWithToken(chatId: string, text: string, token: string): Promise<void> {
    await this.postJson('https://api.weixin.qq.com/cgi-bin/message/custom/send', {
      touser: chatId, msgtype: 'text', text: { content: text },
    }, token)
  }
}
export class WeChatCSAdapter extends BaseAdapter {
  readonly platform = 'wechat_cs' as const

  protected async verifyUrl(query: URLSearchParams): Promise<string> {
    const echo = query.get('echostr') ?? ''
    this.verify(query, echo)
    return this.decrypt(echo)
  }

  protected async parseMessage(xml: string, query: URLSearchParams): Promise<UnifiedMessage | undefined> {
    return (await this.parseMessages(xml, query))[0]
  }

  protected async parseMessages(xml: string, query: URLSearchParams): Promise<UnifiedMessage[]> {
    const encrypted = parseXml(xml).Encrypt
    if (!encrypted) throw new CallbackError(400, 'Missing Encrypt field')
    this.verify(query, encrypted)
    const plain = this.decrypt(encrypted)
    const event = parseXml(plain)
    if (event.MsgType === 'text') {
      const msg = weChatXmlToMessage(plain, 'wechat_cs')
      return msg ? [msg] : []
    }
    if (event.Event !== 'kf_msg_or_event') return []

    const token = await this.requireToken()
    const messages: UnifiedMessage[] = []
    let cursor = this.nextCursor()
    for (let page = 0; page < 100; page++) {
      const data = await this.postJson('https://qyapi.weixin.qq.com/cgi-bin/kf/sync_msg', {
        ...(cursor ? { cursor } : {}), token: event.Token, open_kfid: event.OpenKfId, limit: 1000,
      }, token)
      for (const item of data.msg_list ?? []) {
        if (item.origin !== 3 || item.msgtype !== 'text') continue
        messages.push({
          platform: 'wechat_cs', chatId: item.external_userid, isGroup: false,
          senderId: item.external_userid, senderName: undefined, text: item.text.content,
          raw: item, messageId: item.msgid,
        })
      }
      cursor = data.next_cursor ?? ''
      this.setCursor(cursor)
      if (!data.has_more) return messages
    }
    console.error(`[WeChatCS] sync exceeded 100 pages; returning ${messages.length} messages and cursor ${cursor}`)
    return messages
  }

  protected requireToken(): Promise<string> {
    if (!this.config.secret) return Promise.reject(new Error('WECHAT_CS_SECRET is required'))
    return this.getToken('https://qyapi.weixin.qq.com/cgi-bin/gettoken', {
      corpid: this.config.receiveId, corpsecret: this.config.secret,
    })
  }

  protected async sendWithToken(chatId: string, text: string, token: string): Promise<void> {
    if (!this.config.openKfId) throw new Error('WECHAT_CS_OPEN_KF_ID is required')
    await this.postJson('https://qyapi.weixin.qq.com/cgi-bin/kf/send_msg', {
      touser: chatId, open_kfid: this.config.openKfId, msgtype: 'text', text: { content: text },
    }, token)
  }

  protected voiceRequiresAmr = true

  protected mediaUploadUrl(_type: string): string {
    return 'https://qyapi.weixin.qq.com/cgi-bin/kf/media/upload'
  }

  protected mediaSendUrl(): string {
    return 'https://qyapi.weixin.qq.com/cgi-bin/kf/send_msg'
  }

  protected mediaSendBody(chatId: string, msgtype: string, mediaId: string): unknown {
    return { touser: chatId, open_kfid: this.config.openKfId, msgtype, [msgtype]: { media_id: mediaId } }
  }
}

export const OLLAMA_BASE = 'http://127.0.0.1:11434'
export const OLLAMA_OPENAI_BASE = 'http://127.0.0.1:11434/v1'

export const RECOMMENDED_MODELS = ['qwen2.5:1.5b', 'qwen2.5:3b', 'llama3.2:3b', 'llama3.2:1b']

export interface OllamaDetection {
  ok: boolean
  version?: string
  installHint: string
}

export function installHintFor(platform: string = process.platform): string {
  if (platform === 'win32') return 'winget install Ollama.Ollama'
  if (platform === 'darwin') return 'brew install ollama'
  return 'curl -fsSL https://ollama.com/install.sh | sh'
}

export async function detectOllama(): Promise<OllamaDetection> {
  const installHint = installHintFor()
  try {
    const version = await new Promise<string>((resolve, reject) => {
      const child = spawn('ollama', ['--version'])
      let text = ''
      child.stdout?.on('data', d => { text += d.toString() })
      child.on('error', reject)
      child.on('close', code => code === 0 ? resolve(text.trim().split(/\r?\n/)[0]) : reject(new Error(`exit ${code}`)))
    })
    return { ok: true, version, installHint }
  } catch {
    return { ok: false, installHint }
  }
}

export async function listLocalModels(baseUrl: string = OLLAMA_BASE): Promise<string[]> {
  const resp = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(5_000) })
  if (!resp.ok) throw new Error(`Ollama /api/tags HTTP ${resp.status}`)
  const data: any = await resp.json()
  return (data.models ?? []).map((m: any) => String(m.name))
}

export async function pullModel(model: string, onProgress?: (line: string) => void): Promise<void> {
  if (!/^[\w][\w.:/-]*$/.test(model)) throw new Error(`Invalid model name: ${model}`)
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ollama', ['pull', model], { shell: false })
    const pipe = (stream: NodeJS.ReadableStream | null) => {
      const decoder = new StringDecoder('utf8')
      let buffer = ''
      stream?.on('data', (chunk: Buffer) => {
        buffer += decoder.write(chunk)
        const lines = buffer.split(/\r?\n|\r/)
        buffer = lines.pop() ?? ''
        for (const line of lines.filter(Boolean)) onProgress?.(line.trim())
      })
      stream?.on('end', () => {
        buffer += decoder.end()
        if (buffer.trim()) onProgress?.(buffer.trim())
      })
    }
    pipe(child.stdout)
    pipe(child.stderr)
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`ollama pull exited with ${code}`)))
  })
}

export async function verifyEndpoint(baseUrl: string = OLLAMA_OPENAI_BASE): Promise<boolean> {
  try {
    const resp = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(5_000) })
    return resp.ok
  } catch {
    return false
  }
}

export async function updateEnvFile(updates: Record<string, string>, envPath = '.env'): Promise<void> {
  let text = ''
  try { text = await readFile(envPath, 'utf8') } catch {  }
  const lines = text.split(/\r?\n/).filter(line => line.length > 0)
  for (const [key, value] of Object.entries(updates)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid env key: ${key}`)
    const index = lines.findIndex(line => line.startsWith(`${key}=`))
    if (index >= 0) lines[index] = `${key}=${value}`
    else lines.push(`${key}=${value}`)
  }
  await writeFile(envPath, lines.join('\n') + '\n', 'utf8')
  for (const [key, value] of Object.entries(updates)) process.env[key] = value
}

export interface SimpleIo {
  print(text: string): void
  ask(question: string): Promise<string>
  close?(): void
}

export function consoleIo(): SimpleIo {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return {
    print: text => console.log(text),
    ask: question => new Promise(resolve => rl.question(question, answer => resolve(answer))),
    close: () => rl.close(),
  }
}

export type SetupOutcome = 'configured' | 'no-ollama' | 'aborted'

export async function configureLocalModel(io: SimpleIo = consoleIo(), presetModel?: string, envPath = '.env'): Promise<SetupOutcome> {
  try {
    return await runLocalSetup(io, presetModel, envPath)
  } finally {
    io.close?.()
  }
}

async function runLocalSetup(io: SimpleIo, presetModel?: string, envPath = '.env'): Promise<SetupOutcome> {
  const detection = await detectOllama()
  if (!detection.ok) {
    io.print('Ollama is not installed. Install it with:')
    io.print(`  ${detection.installHint}`)
    io.print('Then run this command again.')
    return 'no-ollama'
  }
  io.print(`Ollama detected: ${detection.version}`)
  let model: string
  if (presetModel) {
    model = presetModel
  } else {
    const choice = await io.ask(`Model to download (recommended: ${RECOMMENDED_MODELS.join(', ')}): `)
    model = choice.trim() || RECOMMENDED_MODELS[0]
  }
  io.print(`Pulling ${model} ...`)
  try {
    await pullModel(model, line => io.print(line))
  } catch (err) {
    io.print(`Pull failed: ${err instanceof Error ? err.message : err}`)
    return 'aborted'
  }
  await updateEnvFile({ LLM_BASE_URL: OLLAMA_OPENAI_BASE, LLM_MODEL: model, LLM_API_KEY: 'ollama' }, envPath)
  const ok = await verifyEndpoint()
  if (ok) {
    io.print(`Local model ready: ${model} at ${OLLAMA_OPENAI_BASE}`)
    return 'configured'
  }
  io.print('Warning: endpoint did not verify. Make sure `ollama serve` is running, then start the agent again.')
  return 'aborted'
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

function webhookConfig(platform: PlatformName, token: string, aesKey: string, receiveId: string) {
  return {
    token, encodingAESKey: aesKey, receiveId,
    host: process.env.WEBHOOK_HOST ?? '0.0.0.0',
    port: envInt('WEBHOOK_PORT', 3000, 1, 65_535),
    path: process.env.WEBHOOK_PATH ?? `/callback/${platform}`,
  }
}

export async function loadAdapter(platform: PlatformName): Promise<IAdapter> {
  switch (platform) {
    case 'qq':
      return new OneBotAdapter({
        host: process.env.QQ_WS_HOST ?? '127.0.0.1',
        port: envInt('QQ_WS_PORT', 8080, 1, 65_535),
        path: process.env.QQ_WS_PATH ?? '/onebot/v11/ws',
        accessToken: required('QQ_ACCESS_TOKEN'),
      })
    case 'wecom':
      return new WeComAdapter({
        ...webhookConfig(platform, required('WECOM_CALLBACK_TOKEN'), required('WECOM_AES_KEY'), required('WECOM_CORP_ID')),
        secret: required('WECOM_SECRET'), agentId: envInt('WECOM_AGENT_ID', 0, 1),
      })
    case 'wechat_mp':
      return new WeChatMPAdapter({
        ...webhookConfig(platform, required('WECHAT_MP_CALLBACK_TOKEN'), required('WECHAT_MP_AES_KEY'), required('WECHAT_MP_APP_ID')),
        secret: required('WECHAT_MP_SECRET'),
      })
    case 'wechat_cs':
      return new WeChatCSAdapter({
        ...webhookConfig(platform, required('WECHAT_CS_CALLBACK_TOKEN'), required('WECHAT_CS_AES_KEY'), required('WECHAT_CS_CORP_ID')),
        secret: required('WECHAT_CS_SECRET'), openKfId: required('WECHAT_CS_OPEN_KF_ID'),
      })
    default:
      throw new Error(`Unknown platform: ${platform}`)
  }
}

const HELP = `mimbot — single-file IM agent for QQ, WeChat and WeCom

Usage: node --experimental-strip-types agent.ts [command]

Commands:
  (none)               start the agent
  pull-model [model]   configure a local Ollama model
  --help, -h           show this help

Environment:
  PLATFORM           qq (default), wechat_mp, wechat_cs, wecom
  QQ_ACCESS_TOKEN    OneBot v11 reverse WebSocket access token
  QQ_WS_HOST, QQ_WS_PORT, QQ_WS_PATH
  WECOM_CALLBACK_TOKEN, WECOM_AES_KEY, WECOM_CORP_ID, WECOM_SECRET, WECOM_AGENT_ID
  WECHAT_MP_CALLBACK_TOKEN, WECHAT_MP_AES_KEY, WECHAT_MP_APP_ID, WECHAT_MP_SECRET
  WECHAT_CS_CALLBACK_TOKEN, WECHAT_CS_AES_KEY, WECHAT_CS_CORP_ID, WECHAT_CS_SECRET, WECHAT_CS_OPEN_KF_ID
  WEBHOOK_HOST, WEBHOOK_PORT, WEBHOOK_PATH
  LLM_BASE_URL       OpenAI-compatible base URL
  LLM_API_KEY        Provider API key
  LLM_MODEL          Model name
  LLM_TIMEOUT_MS     Request timeout in ms
  LLM_RETRIES        Retries
  IMAGE_MODEL, TTS_MODEL
  LOG_LEVEL, LOG_FORMAT, HEALTHZ_PORT, HEALTHZ_HOST
  READ_FILE_ROOTS, WRITE_ROOTS, COMMAND_ALLOWLIST, COMMAND_TIMEOUT_MS
  HTTP_GET_ALLOW_PRIVATE
`

function loadDotEnv(): void {
  try {
    process.loadEnvFile('.env')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log('warn', 'could not load .env', { error: String(err instanceof Error ? err.message : err) })
    }
  }
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP)
    return
  }
  loadDotEnv()
  if (args[0] === 'pull-model') {
    const preset = args[1]
    if (!preset && !process.stdin.isTTY) {
      throw new Error('pull-model needs an interactive terminal, or pass a model: node agent.ts pull-model qwen2.5:1.5b')
    }
    const outcome = await configureLocalModel(undefined, preset)
    process.exitCode = outcome === 'configured' ? 0 : 1
    return
  }
  let apiKey = process.env.LLM_API_KEY
  if (!apiKey) {
    if (!process.stdin.isTTY) {
      throw new Error('LLM_API_KEY is required. Run `node agent.ts pull-model` in an interactive terminal to set up a local model, or configure LLM_API_KEY.')
    }
    const outcome = await configureLocalModel()
    if (outcome !== 'configured') throw new Error('Local model setup did not complete; set LLM_API_KEY or rerun `node agent.ts pull-model`.')
    apiKey = process.env.LLM_API_KEY
  }
  const platform = (process.env.PLATFORM ?? 'qq') as PlatformName
  const runtime = createRuntime({
    baseUrl: process.env.LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    apiKey: apiKey!,
    model: process.env.LLM_MODEL ?? 'deepseek-chat',
    timeoutMs: envInt('LLM_TIMEOUT_MS', 120_000, 1),
    retries: envInt('LLM_RETRIES', 3, 0, 20),
  })
  const adapter = await loadAdapter(platform)
  runtime.plugins.register(new RateLimitPlugin())
  runtime.plugins.register(new KeywordReplyPlugin({ '/ping': 'pong', hello: 'Hello! How can I help?' }))
  runtime.plugins.register(new ToolAuditPlugin())
  await runtime.plugins.setupAll({ bus: runtime.bus, tools: runtime.tools, config: {}, adapter, log: (message, fields) => log('info', message, fields) })
  const healthz = await startHealthzServer(platform, runtime)
  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    log('info', 'shutting down', { signal })
    const failures = await runShutdownSteps([
      ...(healthz ? [() => closeServer(healthz)] : []),
      () => adapter.stop(),
      () => runtime.plugins.shutdownAll(),
    ])
    process.exit(failures ? 1 : 0)
  }
  process.on('SIGINT', () => { void shutdown('SIGINT') })
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })
  try {
    await adapter.start(msg => handleMessage(msg, adapter, runtime))
    await runtime.plugins.readyAll()
  } catch (err) {
    if (healthz) await closeServer(healthz).catch(() => {})
    throw err
  }
  log('info', 'mimbot running', { platform, healthz: healthz ? String(healthz.address()) : 'disabled' })
  await (adapter as any).wait?.()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
