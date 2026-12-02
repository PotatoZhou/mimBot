import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { generate_image, generate_tts, http_get, read_file, run_command, send_to_chat, web_search, write_file, type IAdapter, type UnifiedMessage } from '../agent.ts'

const msg: UnifiedMessage = {
  platform: 'qq', chatId: 'chat', isGroup: false, senderId: 'u',
  text: 'test', raw: {}, messageId: 'm',
}
const ctx = { msg, adapter: { platform: 'qq', async start() {}, async send() {}, async stop() {} } as IAdapter }

test('web_search uses keyless DuckDuckGo and formats text results', async t => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    requests.push(String(input))
    return new Response(JSON.stringify({
      AbstractText: 'Node.js runtime',
      AbstractURL: 'https://example.test/node',
      RelatedTopics: [{ Text: 'Related topic', FirstURL: 'https://example.test/related' }],
    }), { status: 200 })
  })
  const out = await web_search.execute({ query: 'Node.js' }, ctx)
  assert.match(out, /Node.js runtime/)
  assert.match(out, /https:\/\/example.test\/node/)
  assert.match(out, /Related topic/)
  assert.match(requests[0], /api\.duckduckgo\.com/)
  assert.match(requests[0], /q=Node\.js/)
})

test('read_file denies access when no allowlist is configured', async () => {
  const out = await read_file.execute({ path: 'agent.ts' }, ctx)
  assert.match(out, /READ_FILE_ROOTS|allowlist/)
})

test('read_file allows only real paths inside the allowlist and blocks traversal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mimbot-'))
  const root = join(dir, 'root')
  await mkdir(root)
  await writeFile(join(root, 'ok.txt'), 'allowlisted content', 'utf8')
  await writeFile(join(dir, 'secret.txt'), 'secret', 'utf8')
  try {
    const old = process.env.READ_FILE_ROOTS
    process.env.READ_FILE_ROOTS = root
    try {
      assert.match(await read_file.execute({ path: 'ok.txt' }, ctx), /allowlisted content/)
      assert.match(await read_file.execute({ path: '../secret.txt' }, ctx), /outside|allowlist/)
      assert.match(await read_file.execute({ path: join(dir, 'secret.txt') }, ctx), /outside|allowlist/)
    } finally {
      if (old === undefined) delete process.env.READ_FILE_ROOTS
      else process.env.READ_FILE_ROOTS = old
    }
    assert.equal(await readFile(join(root, 'ok.txt'), 'utf8'), 'allowlisted content')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('read_file blocks symlink escapes from the allowlist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mimbot-link-'))
  const root = join(dir, 'root')
  const outside = join(dir, 'outside')
  await mkdir(root)
  await mkdir(outside)
  await writeFile(join(outside, 'secret.txt'), 'secret', 'utf8')
  const old = process.env.READ_FILE_ROOTS
  process.env.READ_FILE_ROOTS = root
  try {
    await symlink(outside, join(root, 'escape'), 'junction')
    assert.match(
      await read_file.execute({ path: 'escape/secret.txt' }, ctx),
      /outside|allowlist/,
    )
  } finally {
    if (old === undefined) delete process.env.READ_FILE_ROOTS
    else process.env.READ_FILE_ROOTS = old
    try { await rm(join(root, 'escape'), { force: true }) } catch {}
    await rm(dir, { recursive: true, force: true })
  }
})

test('http_get rejects non-HTTP protocols', async () => {
  assert.match(await http_get.execute({ url: 'file:///etc/passwd' }, ctx), /http/)
})

test('http_get returns text and caps response size', async () => {
  const restore = withEnv({ HTTP_GET_ALLOW_PRIVATE: '1' })
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('x'.repeat(600_000))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  try {
    const out = await http_get.execute({ url: `http://127.0.0.1:${addr.port}` }, ctx)
    assert.match(out, /too large|limit/)
    assert.ok(out.length < 600_000)
  } finally {
    restore()
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  }
})

test('http_get blocks loopback and link-local targets by default', async () => {
  const restore = withEnv({ HTTP_GET_ALLOW_PRIVATE: undefined })
  try {
    assert.match(await http_get.execute({ url: 'http://127.0.0.1:9/' }, ctx), /private/)
    assert.match(await http_get.execute({ url: 'http://169.254.169.254/latest/meta-data/' }, ctx), /private/)
    assert.match(await http_get.execute({ url: 'http://localhost:9/' }, ctx), /private/)
  } finally {
    restore()
  }
})

test('send_to_chat sends proactively through the current adapter', async () => {
  const sent: Array<[string, string, string?]> = []
  const custom: IAdapter = {
    platform: 'qq', async start() {},
    async send(chatId, text, replyTo) { sent.push([chatId, text, replyTo]) },
    async stop() {},
  }
  const out = await send_to_chat.execute({ chatId: 'target', text: 'Proactive message' }, { msg, adapter: custom })
  assert.deepEqual(sent, [['target', 'Proactive message', undefined]])
  assert.match(out, /sent|Message sent/)
})

function withEnv(vars: Record<string, string | undefined>): () => void {
  const old: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  return () => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('generate_image sends the decoded image through adapter.sendMedia', async t => {
  const restore = withEnv({ IMAGE_MODEL: 'img-model', IMAGE_BASE_URL: 'http://fixture.test/v1', IMAGE_API_KEY: 'k' })
  const media: Array<{ chatId: string; kind: string; mimeType: string; bytes: number }> = []
  const mediaAdapter: IAdapter = {
    platform: 'qq', async start() {}, async send() {}, async stop() {},
    async sendMedia(chatId, payload) {
      media.push({ chatId, kind: payload.kind, mimeType: payload.mimeType, bytes: payload.data.length })
    },
  }
  const requests: Array<{ url: string; body: any }> = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('PNGDATA').toString('base64') }] }), { status: 200 })
  })
  try {
    const out = await generate_image.execute({ prompt: 'a cat' }, { msg, adapter: mediaAdapter })
    assert.match(out, /Image generated and sent/)
    assert.equal(media[0]?.chatId, 'chat')
    assert.equal(media[0]?.kind, 'image')
    assert.equal(media[0]?.mimeType, 'image/png')
    assert.equal(media[0]?.bytes, Buffer.from('PNGDATA').length)
    assert.match(requests[0].url, /\/images\/generations/)
    assert.equal(requests[0].body.model, 'img-model')
    assert.equal(requests[0].body.prompt, 'a cat')
  } finally {
    restore()
  }
})

test('generate_image stays honest when unconfigured or media is unsupported', async () => {
  const restore = withEnv({ IMAGE_MODEL: undefined })
  try {
    assert.match(await generate_image.execute({ prompt: 'x' }, ctx), /IMAGE_MODEL/)
  } finally {
    restore()
  }
  const restore2 = withEnv({ IMAGE_MODEL: 'm', IMAGE_BASE_URL: 'http://fixture.test/v1', IMAGE_API_KEY: 'k' })
  try {
    assert.match(await generate_image.execute({ prompt: 'x' }, ctx), /does not support sending images/)
  } finally {
    restore2()
  }
})

test('generate_tts sends the audio bytes through adapter.sendMedia', async t => {

  const restore = withEnv({ TTS_MODEL: 'tts-model', TTS_BASE_URL: 'http://fixture.test/v1', TTS_VOICE: 'nova', TTS_API_KEY: 'k' })
  const media: Array<{ chatId: string; kind: string; mimeType: string; bytes: number }> = []
  const mediaAdapter: IAdapter = {
    platform: 'qq', async start() {}, async send() {}, async stop() {},
    async sendMedia(chatId, payload) {
      media.push({ chatId, kind: payload.kind, mimeType: payload.mimeType, bytes: payload.data.length })
    },
  }
  const requests: Array<{ url: string; body: any }> = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
    return new Response(Buffer.from('MP3BYTES'), { status: 200 })
  })
  try {
    const out = await generate_tts.execute({ text: 'hello there' }, { msg, adapter: mediaAdapter })
    assert.match(out, /Voice message generated and sent/)
    assert.equal(media[0]?.kind, 'voice')
    assert.equal(media[0]?.mimeType, 'audio/mpeg')
    assert.equal(media[0]?.bytes, 8)
    assert.match(requests[0].url, /\/audio\/speech/)
    assert.equal(requests[0].body.model, 'tts-model')
    assert.equal(requests[0].body.voice, 'nova')
    assert.equal(requests[0].body.response_format, 'mp3')
  } finally {
    restore()
  }
})

test('run_command requires COMMAND_ALLOWLIST and rejects non-allowlisted commands', async () => {
  const restore = withEnv({ COMMAND_ALLOWLIST: undefined })
  try {
    assert.match(await run_command.execute({ command: 'node -v' }, ctx), /COMMAND_ALLOWLIST/)
  } finally {
    restore()
  }
  const restore2 = withEnv({ COMMAND_ALLOWLIST: 'echo' })
  try {
    assert.match(await run_command.execute({ command: 'node -v' }, ctx), /not in COMMAND_ALLOWLIST/)
  } finally {
    restore2()
  }
})

test('run_command executes allowlisted commands with timeout and truncation', async () => {
  const restore = withEnv({ COMMAND_ALLOWLIST: 'node', COMMAND_TIMEOUT_MS: '15000' })
  try {
    const out = await run_command.execute({ command: 'node -e "process.stdout.write(\'hi-from-node\')"' }, ctx)
    assert.match(out, /hi-from-node/)
    assert.match(out, /exit 0/)
  } finally {
    restore()
  }
  const restore2 = withEnv({ COMMAND_ALLOWLIST: 'node', COMMAND_TIMEOUT_MS: '300' })
  try {
    const timedOut = await run_command.execute({ command: 'node -e "setTimeout(() => {}, 30000)"' }, ctx)
    assert.match(timedOut, /timed out/)
  } finally {
    restore2()
  }
})

test('run_command never interprets shell metacharacters', async () => {
  const restore = withEnv({ COMMAND_ALLOWLIST: 'node' })
  try {
    const out = await run_command.execute({ command: 'node ; echo INJECTED' }, ctx)
    assert.doesNotMatch(out, /INJECTED/)
    const chained = await run_command.execute({ command: 'node && echo INJECTED' }, ctx)
    assert.doesNotMatch(chained, /INJECTED/)
  } finally {
    restore()
  }
})

test('write_file writes inside WRITE_ROOTS and rejects traversal and unconfigured roots', async () => {
  const restore = withEnv({ WRITE_ROOTS: undefined })
  try {
    assert.match(await write_file.execute({ path: 'a.txt', content: 'x' }, ctx), /WRITE_ROOTS/)
  } finally {
    restore()
  }
  const dir = await mkdtemp(join(tmpdir(), 'mimbot-write-'))
  const root = join(dir, 'root')
  await mkdir(root)
  const restore2 = withEnv({ WRITE_ROOTS: root })
  try {
    const out = await write_file.execute({ path: 'ok.txt', content: 'file data' }, ctx)
    assert.match(out, /Wrote/)
    assert.equal(await readFile(join(root, 'ok.txt'), 'utf8'), 'file data')
    assert.match(await write_file.execute({ path: '../escape.txt', content: 'x' }, ctx), /outside|WRITE_ROOTS/)
    assert.match(await write_file.execute({ path: 'missing-dir/new.txt', content: 'x' }, ctx), /Write error/)
    assert.match(await write_file.execute({ path: 'big.txt', content: 'y'.repeat(1_100_000) }, ctx), /too large/)
  } finally {
    restore2()
    await rm(dir, { recursive: true, force: true })
  }
})

test('write_file refuses symbolic link targets inside the allowlist', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mimbot-write-link-'))
  const root = join(dir, 'root')
  const outside = join(dir, 'outside.txt')
  await mkdir(root)
  await writeFile(outside, 'original', 'utf8')
  try {
    await symlink(outside, join(root, 'link.txt'), 'file')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('creating file symlinks requires elevated privileges on this host')
      return
    }
    throw err
  }
  const restore = withEnv({ WRITE_ROOTS: root })
  try {
    assert.match(await write_file.execute({ path: 'link.txt', content: 'overwritten' }, ctx), /symbolic link/)
    assert.equal(await readFile(outside, 'utf8'), 'original')
  } finally {
    restore()
    await rm(dir, { recursive: true, force: true })
  }
})
