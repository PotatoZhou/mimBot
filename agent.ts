import { lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { isAbsolute, dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'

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

export type PlatformName = string
export type EventName = 'message.incoming' | 'message.outgoing' | 'tool.before' | 'tool.after'

export interface IncomingMedia {
  kind: 'image' | 'voice'
  mimeType: string
  data?: Uint8Array
  url?: string
}

export interface UnifiedMessage {
  platform: PlatformName
  chatId: string
  isGroup: boolean
  senderId: string
  senderName?: string
  text: string
  raw: unknown
  messageId: string
  media?: IncomingMedia[]
}

export interface MediaPayload {
  kind: 'image' | 'voice'
  data: Uint8Array
  mimeType: string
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
  content: string | null | unknown[]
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

const MAX_INBOUND_MEDIA_BYTES = 20_000_000

async function mediaBytes(media: IncomingMedia): Promise<Uint8Array | undefined> {
  if (media.data) return media.data
  if (!media.url) return undefined
  try {
    const resp = await fetch(media.url, { signal: AbortSignal.timeout(envInt('MEDIA_DOWNLOAD_TIMEOUT_MS', 30_000, 1)) })
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
    if (Number(resp.headers.get('content-length') ?? 0) > MAX_INBOUND_MEDIA_BYTES) throw new Error('media too large')
    const bytes = new Uint8Array(await resp.arrayBuffer())
    if (bytes.byteLength > MAX_INBOUND_MEDIA_BYTES) throw new Error('media too large')
    return bytes
  } catch (err) {
    log('warn', 'inbound media download failed', { error: String(err instanceof Error ? err.message : err) })
    return undefined
  }
}

async function transcribeVoice(media: IncomingMedia, bytes: Uint8Array): Promise<string> {
  const baseUrl = (process.env.STT_BASE_URL ?? process.env.LLM_BASE_URL ?? '').replace(/\/$/, '')
  const apiKey = process.env.STT_API_KEY ?? process.env.LLM_API_KEY ?? ''
  if (!baseUrl || !apiKey) throw new Error('STT provider URL/key is not configured')
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  const form = new FormData()
  form.append('model', process.env.STT_MODEL!)
  form.append('file', new Blob([buffer], { type: media.mimeType }), media.mimeType.includes('mpeg') ? 'voice.mp3' : 'voice.wav')
  const resp = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(envInt('STT_TIMEOUT_MS', 120_000, 1)),
  })
  if (!resp.ok) throw new Error(`STT HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`)
  const data: any = await resp.json()
  return typeof data.text === 'string' ? data.text.trim() : ''
}

async function prepareInbound(msg: UnifiedMessage): Promise<{ text: string; images: unknown[]; vision: boolean }> {
  const texts = [msg.text]
  const images: unknown[] = []
  for (const media of msg.media ?? []) {
    const bytes = await mediaBytes(media)
    if (!bytes) continue
    if (media.kind === 'voice') {
      if (!process.env.STT_MODEL) {
        log('warn', 'inbound voice skipped: STT_MODEL is not configured')
        continue
      }
      try {
        const text = await transcribeVoice(media, bytes)
        if (text) texts.push(text)
      } catch (err) {
        log('warn', 'voice transcription failed', { error: String(err instanceof Error ? err.message : err) })
      }
    } else {
      if (!process.env.VISION_MODEL) {
        log('warn', 'inbound image skipped: VISION_MODEL is not configured')
        continue
      }
      images.push({
        type: 'image_url',
        image_url: { url: `data:${media.mimeType};base64,${Buffer.from(bytes).toString('base64')}` },
      })
    }
  }
  return { text: texts.filter(Boolean).join('\n'), images, vision: images.length > 0 }
}

interface MemoryEntry {
  user: string
  text: string
  at: number
}

const MEMORY_LIMIT = 1000
let memoryDb: DatabaseSync | undefined

function memoryEnabled(): boolean {
  return process.env.MEMORY_BACKEND !== 'none'
}

function memoryUser(msg: UnifiedMessage): string {
  return `${msg.platform}:${msg.senderId}`
}

function memoryFile(): string {
  return process.env.MEMORY_FILE ?? '.mimbot-memory.sqlite'
}

function memoryTopK(): number {
  return envInt('MEMORY_TOP_K', 5, 1, 50)
}

function openMemoryDb(): DatabaseSync | undefined {
  if (memoryDb) return memoryDb
  try {
    const db = new DatabaseSync(memoryFile())
    db.exec('CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)')
    memoryDb = db
    return db
  } catch (err) {
    log('warn', 'memory database unavailable', { error: String(err instanceof Error ? err.message : err) })
    return undefined
  }
}

export function closeMemoryDb(): void {
  memoryDb?.close()
  memoryDb = undefined
}

export interface MemoryCommandResult {
  entries: MemoryEntry[]
  printed: string[]
}

// Read-only view of the local memory store for the `memories` CLI command.
// Opens its own connection so it never disturbs a running agent, and always
// closes it before returning.
export function readMemories(sender?: string, limit = 20): MemoryCommandResult {
  const file = memoryFile()
  if (!existsSync(file)) return { entries: [], printed: [] }

  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get()
    if (!table) return { entries: [], printed: [] }

    const rows = db.prepare('SELECT user, text, at FROM memories ORDER BY at DESC').all() as unknown as MemoryEntry[]
    const matched = !sender ? rows : sender.includes(':')
      ? rows.filter(entry => entry.user === sender)
      : rows.filter(entry => entry.user.endsWith(`:${sender}`))
    const entries = matched.slice(0, Math.max(0, limit))
    const printed = entries.map(entry => `[${new Date(entry.at).toISOString()}] ${entry.user}: ${entry.text}`)
    return { entries, printed }
  } finally {
    db.close()
  }
}

async function localMemory(): Promise<MemoryEntry[]> {
  const db = openMemoryDb()
  if (!db) return []
  try {
    return db.prepare('SELECT user, text, at FROM memories ORDER BY at DESC LIMIT ?').all(MEMORY_LIMIT) as unknown as MemoryEntry[]
  } catch (err) {
    log('warn', 'memory read failed', { error: String(err instanceof Error ? err.message : err) })
    return []
  }
}

function recallLocal(user: string, query: string, topK: number, entries: MemoryEntry[]): string[] {
  const mine = entries.filter(entry => entry.user === user)
  const words = new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 2))
  const ranked = mine.map(entry => {
    const text = entry.text.toLowerCase()
    let score = 0
    for (const word of words) if (text.includes(word)) score++
    return { entry, score }
  }).filter(item => item.score > 0)
  ranked.sort((a, b) => b.score - a.score || b.entry.at - a.entry.at)
  const picked = ranked.length ? ranked.slice(0, topK).map(item => item.entry) : mine.slice(-topK)
  return picked.map(entry => entry.text)
}

interface MemosConfig {
  base: string
  key?: string
  cube?: string
  cloud: boolean
}

function memosConfig(): MemosConfig | undefined {
  const key = process.env.MEMOS_API_KEY
  if (!key && !process.env.MEMOS_BASE_URL && process.env.MEMORY_BACKEND !== 'memos') return undefined
  const fallback = key ? 'https://memos.memtensor.cn/api/openmem/v1' : 'http://localhost:8000/product'
  return {
    base: (process.env.MEMOS_BASE_URL ?? fallback).replace(/\/$/, ''),
    key, cube: process.env.MEMOS_CUBE_ID, cloud: Boolean(key),
  }
}

function memosHeaders(config: MemosConfig): Record<string, string> {
  return { 'content-type': 'application/json', ...(config.key ? { authorization: `Token ${config.key}` } : {}) }
}

function extractTexts(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value.trim())
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) extractTexts(item, out)
    return out
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (['memory', 'memories', 'content', 'text', 'value', 'fact'].includes(key)) extractTexts(item, out)
      else if (item && typeof item === 'object') extractTexts(item, out)
    }
  }
  return out
}

async function memosSearch(config: MemosConfig, user: string, query: string): Promise<string[]> {
  const body = config.cloud
    ? { query, user_id: user }
    : { query, user_id: user, ...(config.cube ? { readable_cube_ids: [config.cube] } : {}) }
  const resp = await fetch(`${config.base}/${config.cloud ? 'search/memory' : 'search'}`, {
    method: 'POST', headers: memosHeaders(config), body: JSON.stringify(body),
    signal: AbortSignal.timeout(envInt('MEMOS_TIMEOUT_MS', 30_000, 1)),
  })
  if (!resp.ok) throw new Error(`MemOS search HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`)
  return extractTexts(await resp.json()).slice(0, memoryTopK())
}

async function memosAdd(config: MemosConfig, user: string, conversation: string, userText: string, reply: string): Promise<void> {
  const messages = [{ role: 'user', content: userText }, { role: 'assistant', content: reply }]
  const body = config.cloud
    ? { user_id: user, conversation_id: conversation, messages }
    : { user_id: user, messages, async_mode: 'sync', ...(config.cube ? { writable_cube_ids: [config.cube] } : {}) }
  const resp = await fetch(`${config.base}/${config.cloud ? 'add/message' : 'add'}`, {
    method: 'POST', headers: memosHeaders(config), body: JSON.stringify(body),
    signal: AbortSignal.timeout(envInt('MEMOS_TIMEOUT_MS', 30_000, 1)),
  })
  if (!resp.ok) throw new Error(`MemOS add HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`)
}

async function recallMemory(msg: UnifiedMessage): Promise<string[]> {
  if (!memoryEnabled()) return []
  try {
    const config = memosConfig()
    if (config) return await memosSearch(config, memoryUser(msg), msg.text)
    const entries = await localMemory()
    return recallLocal(memoryUser(msg), msg.text, memoryTopK(), entries)
  } catch (err) {
    log('warn', 'memory recall failed', { error: String(err instanceof Error ? err.message : err) })
    return []
  }
}

async function recordMemory(msg: UnifiedMessage, reply: string): Promise<void> {
  if (!memoryEnabled()) return
  const user = memoryUser(msg)
  const conversation = `${msg.platform}:${msg.chatId}`
  try {
    const config = memosConfig()
    if (config) {
      await memosAdd(config, user, conversation, msg.text, reply)
      return
    }
    const db = openMemoryDb()
    if (!db) return
    const insert = db.prepare('INSERT INTO memories (user, text, at) VALUES (?, ?, ?)')
    insert.run(user, msg.text, Date.now())
    insert.run(user, reply, Date.now())
    db.exec(`DELETE FROM memories WHERE id NOT IN (SELECT id FROM memories ORDER BY id DESC LIMIT ${MEMORY_LIMIT})`)
  } catch (err) {
    log('warn', 'memory write failed', { error: String(err instanceof Error ? err.message : err) })
  }
}

export async function agentLoop(msg: UnifiedMessage, adapter: IAdapter, runtime: AgentRuntime): Promise<void> {
  const key = `${msg.platform}:${msg.chatId}`
  let history = runtime.histories.get(key)
  if (!history) {
    history = [{ role: 'system', content: `You are an assistant running on ${msg.platform}. Keep replies concise for IM reading and do not use Markdown tables.` }]
    runtime.histories.set(key, history)
  }
  const prepared = await prepareInbound(msg)
  const memories = await recallMemory(msg)
  if (memories.length) {
    history.splice(1, 0, { role: 'system', content: `Relevant memories:\n${memories.map(item => `- ${item}`).join('\n')}` })
  }
  history.push({
    role: 'user',
    content: prepared.images.length ? [{ type: 'text', text: prepared.text }, ...prepared.images] : prepared.text,
  })
  const maxRounds = runtime.config.maxRounds ?? 20
  const maxHistory = runtime.config.maxHistoryMessages ?? Number(process.env.MAX_HISTORY_MESSAGES ?? 40)
  let resp: LLMResponse | undefined
  for (let round = 0; round < maxRounds; round++) {
    trimHistory(history, maxHistory)
    resp = await callLLMWithRetry(history, runtime.tools.toOpenAITools(), prepared.vision && process.env.VISION_MODEL
      ? { ...runtime.config, model: process.env.VISION_MODEL }
      : runtime.config)
    history.push({ role: 'assistant', content: resp.content, tool_calls: resp.toolCalls })
    if (!resp.toolCalls.length) {
      const out = await runtime.bus.emit('message.outgoing', resp.content)
      if (out !== false && typeof out === 'string' && out) {
        await adapter.send(msg.chatId, out, msg.messageId)
        await recordMemory(msg, out)
      }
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


export async function loadAdapter(platform: string, env: NodeJS.ProcessEnv = process.env): Promise<IAdapter> {
  const file = env.ADAPTER_FILE ? resolve(env.ADAPTER_FILE) : resolve(dirname(fileURLToPath(import.meta.url)), 'adapter.ts')
  let mod: Record<string, unknown>
  try {
    mod = await import(pathToFileURL(file).href)
  } catch (err) {
    throw new Error(`Cannot load adapter file ${file}: ${err instanceof Error ? err.message : err}`)
  }
  if (typeof mod.default !== 'function') throw new Error(`Adapter file must default export a factory: ${file}`)
  const create = mod.default as (platform: string, env: NodeJS.ProcessEnv) => IAdapter | Promise<IAdapter>
  const created = await create(platform, env)
  if (!created || typeof created.start !== 'function' || typeof created.send !== 'function' || typeof created.stop !== 'function') {
    throw new Error(`Adapter factory must return an IAdapter: ${file}`)
  }
  return created
}

const HELP = `mimbot — single-file IM agent with external adapters

Usage: node --experimental-strip-types agent.ts

Commands:
  memories [sender]   Print the latest 20 memories. Sender can be a full
                      platform:senderId key or a sender id. Read-only; does
                      not start the agent.

Environment:
  PLATFORM           qq (default), wechat_mp, wechat_cs, wecom, or any name your adapter handles
  ADAPTER_FILE       TS/JS file default exporting (platform, env) => IAdapter
                     defaults to adapter.ts next to agent.ts
  QQ_ACCESS_TOKEN    OneBot v11 access token for PLATFORM=qq
  WECOM_*, WECHAT_MP_*, WECHAT_CS_*  see readme.md
  LLM_BASE_URL       OpenAI-compatible base URL (default https://api.deepseek.com/v1)
  LLM_API_KEY        Provider API key, required
  LLM_MODEL          Model name (default deepseek-chat)
  LLM_TIMEOUT_MS     Request timeout in ms (default 120000)
  LLM_RETRIES        Retries (default 3)
  STT_MODEL          Enables inbound voice transcription; STT_BASE_URL/STT_API_KEY optional
  STT_TIMEOUT_MS     Transcription timeout in ms (default 120000)
  VISION_MODEL       Model used for turns with inbound images
  MEMORY_BACKEND     local (default), memos, or none
  MEMORY_FILE        Local memory SQLite file (default .mimbot-memory.sqlite)
  MEMORY_TOP_K       Recalled memories (default 5)
  MEMOS_BASE_URL     MemOS base URL; enables MemOS when set
  MEMOS_API_KEY      MemOS Cloud key; without it the self-hosted API is used
  MEMOS_CUBE_ID      Self-hosted memory cube id
  MEMOS_TIMEOUT_MS   MemOS timeout in ms (default 30000)
  LOG_LEVEL          debug | info | warn | error (default info)
  LOG_FORMAT         json for single-line JSON logs (default human readable)
  MAX_HISTORY_MESSAGES  Per-chat history cap (default 40)
  HEALTHZ_PORT       Health endpoint port (default 9090; 0 disables)
  HEALTHZ_HOST       Health endpoint bind address (default 0.0.0.0)
  IMAGE_MODEL        Model that enables the generate_image tool
  TTS_MODEL          Model that enables the generate_tts tool
  READ_FILE_ROOTS    read_file allowlist, separated by the OS path delimiter
  WRITE_ROOTS        Enables write_file inside these roots
  COMMAND_ALLOWLIST  Enables run_command for the listed command names
  HTTP_GET_ALLOW_PRIVATE  set to 1 to allow private http_get targets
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
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP)
    return
  }
  loadDotEnv()
  const command = process.argv[2]
  if (command === 'memories') {
    const sender = process.argv[3]
    const { printed } = readMemories(sender)
    if (!printed.length) console.log('No memories found.')
    else for (const line of printed) console.log(line)
    return
  }
  if (!process.env.LLM_API_KEY) throw new Error('LLM_API_KEY is required')
  const platform = process.env.PLATFORM ?? 'qq'
  const runtime = createRuntime({
    baseUrl: process.env.LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    apiKey: process.env.LLM_API_KEY,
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
      async () => closeMemoryDb(),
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
