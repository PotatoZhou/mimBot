import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { closeMemoryDb, createRuntime, handleMessage, type IAdapter, type UnifiedMessage } from '../agent.ts'

function message(media?: UnifiedMessage['media'], text = ''): UnifiedMessage {
  return {
    platform: 'qq', chatId: 'chat', isGroup: false, senderId: 'u1',
    text, raw: {}, messageId: 'm1', ...(media ? { media } : {}),
  }
}

function adapter(sent: string[] = []): IAdapter {
  return {
    platform: 'qq',
    async start() {},
    async send(_chatId, text) { sent.push(text) },
    async stop() {},
  }
}

async function listen(handler: (req: any, res: any) => void): Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  return { server, url: `http://127.0.0.1:${addr.port}` }
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
}

function saveEnv(names: string[]): Map<string, string | undefined> {
  return new Map(names.map(name => [name, process.env[name]]))
}

function restoreEnv(saved: Map<string, string | undefined>): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

const envNames = [
  'LLM_BASE_URL', 'LLM_API_KEY', 'STT_MODEL', 'STT_BASE_URL', 'STT_API_KEY',
  'VISION_MODEL', 'MEMORY_BACKEND', 'MEMORY_FILE', 'MEMORY_TOP_K',
  'MEMOS_BASE_URL', 'MEMOS_API_KEY', 'MEMOS_CUBE_ID',
]

test('inbound voice is transcribed and sent to the model as text', async () => {
  const saved = saveEnv(envNames)
  const requests: any[] = []
  let sttCalls = 0
  const { server, url } = await listen(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    if (req.url === '/audio/transcriptions') {
      sttCalls++
      assert.match(body, /model/)
      assert.match(body, /voice\.wav/)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'voice words' }))
      return
    }
    requests.push(JSON.parse(body))
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  })
  process.env.LLM_BASE_URL = url
  process.env.LLM_API_KEY = 'x'
  process.env.STT_MODEL = 'whisper-1'
  process.env.MEMORY_BACKEND = 'none'
  delete process.env.VISION_MODEL
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    const sent: string[] = []
    await handleMessage(message([{ kind: 'voice', mimeType: 'audio/wav', data: new Uint8Array([1, 2, 3]) }]), adapter(sent), runtime)
    assert.equal(sttCalls, 1)
    assert.deepEqual(requests[0].messages.at(-1), { role: 'user', content: 'voice words' })
    assert.deepEqual(sent, ['ok'])
  } finally {
    await close(server)
    restoreEnv(saved)
  }
})

test('inbound image is attached as a data URL and uses VISION_MODEL', async () => {
  const saved = saveEnv(envNames)
  const requests: any[] = []
  const { server, url } = await listen(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'a cat' } }] }))
  })
  process.env.LLM_BASE_URL = url
  process.env.LLM_API_KEY = 'x'
  process.env.VISION_MODEL = 'vision-1'
  process.env.MEMORY_BACKEND = 'none'
  delete process.env.STT_MODEL
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    await handleMessage(message([{ kind: 'image', mimeType: 'image/png', data: new Uint8Array([137, 80, 78, 71]) }], 'what is this'), adapter(), runtime)
    assert.equal(requests[0].model, 'vision-1')
    const content = requests[0].messages.at(-1).content
    assert.equal(content[0].text, 'what is this')
    assert.match(content[1].image_url.url, /^data:image\/png;base64,/)
  } finally {
    await close(server)
    restoreEnv(saved)
  }
})

test('local memory recalls a previous turn for the same sender', async () => {
  const saved = saveEnv(envNames)
  const dir = await mkdtemp(join(tmpdir(), 'mimbot-memory-'))
  const file = join(dir, 'memory.sqlite')
  const replies = ['first reply', 'second reply']
  const requests: any[] = []
  const { server, url } = await listen(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: replies.shift() ?? 'ok' } }] }))
  })
  process.env.LLM_BASE_URL = url
  process.env.LLM_API_KEY = 'x'
  process.env.MEMORY_BACKEND = 'local'
  process.env.MEMORY_FILE = file
  delete process.env.STT_MODEL
  delete process.env.VISION_MODEL
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    await handleMessage(message(undefined, 'hello'), adapter(), runtime)
    await handleMessage(message(undefined, 'hello again'), adapter(), runtime)
    assert.equal(requests[1].messages[1].role, 'system')
    assert.match(requests[1].messages[1].content, /hello/)
    const db = new DatabaseSync(file)
    const rows = db.prepare('SELECT user, text FROM memories ORDER BY id').all()
    db.close()
    assert.equal(rows.length, 4)
    assert.equal(rows[0].user, 'qq:u1')
  } finally {
    await close(server)
    restoreEnv(saved)
    closeMemoryDb()
    await rm(dir, { recursive: true, force: true })
  }
})

test('MemOS search and add use the self-hosted REST endpoints', async () => {
  const saved = saveEnv(envNames)
  const calls: Array<{ path: string; body: any }> = []
  const { server, url } = await listen(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    if (req.url === '/product/search' || req.url === '/product/add') calls.push({ path: req.url, body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.url === '/product/search'
      ? { data: { memories: [] } }
      : req.url === '/chat/completions'
        ? { choices: [{ message: { content: 'ok' } }] }
        : {}))
  })
  process.env.LLM_BASE_URL = url
  process.env.LLM_API_KEY = 'x'
  process.env.MEMORY_BACKEND = 'memos'
  process.env.MEMOS_BASE_URL = `${url}/product`
  process.env.MEMOS_CUBE_ID = 'cube-1'
  delete process.env.MEMOS_API_KEY
  delete process.env.STT_MODEL
  delete process.env.VISION_MODEL
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    await handleMessage(message(undefined, 'remember this'), adapter(), runtime)
    assert.deepEqual(calls.map(call => call.path), ['/product/search', '/product/add'])
    assert.equal(calls[0].body.user_id, 'qq:u1')
    assert.deepEqual(calls[1].body.writable_cube_ids, ['cube-1'])
    assert.deepEqual(calls[1].body.messages, [
      { role: 'user', content: 'remember this' },
      { role: 'assistant', content: 'ok' },
    ])
  } finally {
    await close(server)
    restoreEnv(saved)
  }
})
