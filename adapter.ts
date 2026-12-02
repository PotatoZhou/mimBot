import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { IAdapter, IncomingMedia, MediaPayload, PlatformName, UnifiedMessage } from './agent.ts'

export const PLATFORMS = ['qq', 'wechat_mp', 'wechat_cs', 'wecom'] as const

export function mediaBlob(data: Uint8Array, mimeType: string): Blob {
  const buffer = new ArrayBuffer(data.byteLength)
  new Uint8Array(buffer).set(data)
  return new Blob([buffer], { type: mimeType })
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

function mediaFromPart(type: string, params: Record<string, string>): IncomingMedia | undefined {
  if (type !== 'image' && type !== 'record') return undefined
  const mimeType = type === 'image' ? 'image/jpeg' : 'audio/amr'
  const url = params.url && /^https?:\/\//.test(params.url) ? params.url : undefined
  let data: Uint8Array | undefined
  if (params.file?.startsWith('base64://')) data = Uint8Array.from(Buffer.from(params.file.slice(9), 'base64'))
  if (!url && !data) return undefined
  return { kind: type === 'image' ? 'image' : 'voice', mimeType, ...(url ? { url } : {}), ...(data ? { data } : {}) }
}

function cqParts(message: string): Array<{ type: string; data: Record<string, string> }> {
  const parts: Array<{ type: string; data: Record<string, string> }> = []
  for (const match of message.matchAll(/\[CQ:([^,\]]+)(?:,([^\]]*))?\]/g)) {
    const data: Record<string, string> = {}
    for (const pair of (match[2] ?? '').split(',')) {
      const index = pair.indexOf('=')
      if (index > 0) data[pair.slice(0, index)] = pair.slice(index + 1)
    }
    parts.push({ type: match[1], data })
  }
  return parts
}

export function oneBotEventToMessage(event: any): UnifiedMessage | undefined {
  if (event?.post_type !== 'message' || !['private', 'group'].includes(event.message_type)) return
  const parts: Array<{ type: string; data: Record<string, string> }> = Array.isArray(event.message)
    ? event.message.map((part: any) => ({ type: String(part?.type ?? ''), data: (part?.data ?? {}) as Record<string, string> }))
    : cqParts(String(event.message ?? ''))
  const text = parts.filter(part => part.type === 'text').map(part => String(part.data.text ?? '')).join('').trim()
  const media = parts.map(part => mediaFromPart(part.type, part.data)).filter((item): item is IncomingMedia => Boolean(item))
  if (!text && !media.length) return
  const isGroup = event.message_type === 'group'
  return {
    platform: 'qq', chatId: String(isGroup ? event.group_id : event.user_id), isGroup,
    senderId: String(event.user_id), senderName: event.nickname ?? event.sender?.nickname,
    text, raw: event, messageId: String(event.message_id), ...(media.length ? { media } : {}),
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

  private sendMessage(chatId: string, message: string): Promise<void> {
    const socket = this.chatSockets.get(chatId) ?? (this.sockets.values().next().value as Duplex | undefined)
    if (!socket) throw new Error('No OneBot protocol endpoint connected')
    const frame = oneBotSendFrame(this.routes.get(socket)?.get(chatId) ?? 'private', chatId, message)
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

  async send(chatId: string, text: string): Promise<void> {
    await this.sendMessage(chatId, text)
  }

  async sendMedia(chatId: string, media: MediaPayload, _replyTo?: string): Promise<void> {
    if (!media.data?.byteLength) throw new Error('OneBot media has no data')
    const base64 = Buffer.from(media.data).toString('base64')
    const segment = media.kind === 'image'
      ? `[CQ:image,file=base64://${base64}]`
      : `[CQ:record,file=base64://${base64}]`
    await this.sendMessage(chatId, segment)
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

export function xmlVoiceUrl(data: Record<string, string>, domain: string, path: string, token: string): string | undefined {
  if (data.MsgType !== 'voice' || !data.MediaId) return undefined
  return `${domain}${path}?access_token=${encodeURIComponent(token)}&media_id=${encodeURIComponent(data.MediaId)}`
}

function xmlMedia(data: Record<string, string>, voiceUrl?: string): IncomingMedia[] {
  const media: IncomingMedia[] = []
  if (data.MsgType === 'image' && data.PicUrl) media.push({ kind: 'image', mimeType: 'image/jpeg', url: data.PicUrl })
  if (data.MsgType === 'voice' && voiceUrl) media.push({ kind: 'voice', mimeType: 'audio/amr', url: voiceUrl })
  return media
}

export function weComXmlToMessage(xml: string, voiceUrl?: string): UnifiedMessage | undefined {
  const data = parseXml(xml)
  const media = xmlMedia(data, voiceUrl)
  if (!data.Content && !media.length) return
  return {
    platform: 'wecom', chatId: data.FromUserName, isGroup: false,
    senderId: data.FromUserName, senderName: undefined, text: data.Content ?? '',
    raw: xml, messageId: data.MsgId ?? `${data.CreateTime}:${data.FromUserName}`, ...(media.length ? { media } : {}),
  }
}

export function weChatXmlToMessage(xml: string, platform: 'wechat_mp' | 'wechat_cs', voiceUrl?: string): UnifiedMessage | undefined {
  const data = parseXml(xml)
  const media = xmlMedia(data, voiceUrl)
  if (!data.Content && !media.length) return
  return {
    platform, chatId: data.FromUserName, isGroup: false,
    senderId: data.FromUserName, senderName: undefined, text: data.Content ?? '',
    raw: xml, messageId: data.MsgId ?? `${data.CreateTime}:${data.FromUserName}`, ...(media.length ? { media } : {}),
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
    const extension = media.mimeType.includes('png') ? 'png' : media.mimeType.includes('mpeg') ? 'mp3' : 'bin'
    const filename = msgtype === 'image' ? `image.${extension}` : `voice.${extension}`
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
    const plain = this.decrypt(encrypted)
    const data = parseXml(plain)
    const voiceUrl = data.MsgType === 'voice'
      ? xmlVoiceUrl(data, 'https://qyapi.weixin.qq.com', '/cgi-bin/media/get', await this.requireToken())
      : undefined
    return weComXmlToMessage(plain, voiceUrl)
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
  protected voiceRequiresAmr = true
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
    const data = parseXml(plain)
    const voiceUrl = data.MsgType === 'voice'
      ? xmlVoiceUrl(data, 'https://api.weixin.qq.com', '/cgi-bin/media/get', await this.requireToken())
      : undefined
    return weChatXmlToMessage(plain, 'wechat_mp', voiceUrl)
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
    if (event.MsgType === 'text' || event.MsgType === 'image' || event.MsgType === 'voice') {
      const voiceUrl = event.MsgType === 'voice'
        ? xmlVoiceUrl(event, 'https://qyapi.weixin.qq.com', '/cgi-bin/kf/media/get', await this.requireToken())
        : undefined
      const msg = weChatXmlToMessage(plain, 'wechat_cs', voiceUrl)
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
        if (item.origin !== 3) continue
        const media: IncomingMedia[] = []
        if (item.msgtype === 'image') {
          const url = item.pic_url ?? (item.media_id
            ? `https://qyapi.weixin.qq.com/cgi-bin/kf/media/get?access_token=${encodeURIComponent(token)}&media_id=${encodeURIComponent(item.media_id)}`
            : undefined)
          if (url) media.push({ kind: 'image', mimeType: 'image/jpeg', url })
        }
        if (item.msgtype === 'voice' && item.media_id) {
          media.push({
            kind: 'voice', mimeType: 'audio/amr',
            url: `https://qyapi.weixin.qq.com/cgi-bin/kf/media/get?access_token=${encodeURIComponent(token)}&media_id=${encodeURIComponent(item.media_id)}`,
          })
        }
        if (item.msgtype !== 'text' && !media.length) continue
        messages.push({
          platform: 'wechat_cs', chatId: item.external_userid, isGroup: false,
          senderId: item.external_userid, senderName: undefined, text: item.text?.content ?? '',
          raw: item, messageId: item.msgid, ...(media.length ? { media } : {}),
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


function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}`)
  return value
}

function webhookConfig(platform: string, env: NodeJS.ProcessEnv, token: string, aesKey: string, receiveId: string) {
  return {
    token, encodingAESKey: aesKey, receiveId,
    host: env.WEBHOOK_HOST ?? '0.0.0.0',
    port: envInt(env, 'WEBHOOK_PORT', 3000, 1, 65_535),
    path: env.WEBHOOK_PATH ?? `/callback/${platform}`,
  }
}

export default function createAdapter(platform: string, env: NodeJS.ProcessEnv = process.env): IAdapter {
  switch (platform) {
    case 'qq':
      return new OneBotAdapter({
        host: env.QQ_WS_HOST ?? '127.0.0.1',
        port: envInt(env, 'QQ_WS_PORT', 8080, 1, 65_535),
        path: env.QQ_WS_PATH ?? '/onebot/v11/ws',
        accessToken: required(env, 'QQ_ACCESS_TOKEN'),
      })
    case 'wecom':
      return new WeComAdapter({
        ...webhookConfig(platform, env, required(env, 'WECOM_CALLBACK_TOKEN'), required(env, 'WECOM_AES_KEY'), required(env, 'WECOM_CORP_ID')),
        secret: required(env, 'WECOM_SECRET'), agentId: envInt(env, 'WECOM_AGENT_ID', 0, 1),
      })
    case 'wechat_mp':
      return new WeChatMPAdapter({
        ...webhookConfig(platform, env, required(env, 'WECHAT_MP_CALLBACK_TOKEN'), required(env, 'WECHAT_MP_AES_KEY'), required(env, 'WECHAT_MP_APP_ID')),
        secret: required(env, 'WECHAT_MP_SECRET'),
      })
    case 'wechat_cs':
      return new WeChatCSAdapter({
        ...webhookConfig(platform, env, required(env, 'WECHAT_CS_CALLBACK_TOKEN'), required(env, 'WECHAT_CS_AES_KEY'), required(env, 'WECHAT_CS_CORP_ID')),
        secret: required(env, 'WECHAT_CS_SECRET'), openKfId: required(env, 'WECHAT_CS_OPEN_KF_ID'),
      })
    default:
      throw new Error(`Unknown platform: ${platform}`)
  }
}
