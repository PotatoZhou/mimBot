import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import test from 'node:test'
import { callLLM, parseSSEStream } from '../agent.ts'

function stream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

const encoder = new TextEncoder()

async function collect<T>(source: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of source) out.push(item)
  return out
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  return { server, url: `http://127.0.0.1:${addr.port}` }
}

test('SSE skips comments, stops at DONE, and frames CRLF blank lines', async () => {
  const text = ': heartbeat\r\n\r\ndata: {"n":1}\r\n\r\ndata: [DONE]\r\n\r\ndata: {"n":2}'
  const frames = await collect(parseSSEStream(stream([encoder.encode(text)])))
  assert.deepEqual(frames, [{ n: 1 }])
})

test('SSE retains partial frames and handles UTF-8 split across chunks', async () => {
  const bytes = encoder.encode('data: {"text":"h')
  const rest = encoder.encode('é"}\n\ndata: {"text":"done"}\n\n')
  const split = bytes.indexOf(0xc3) + 1
  const frames = await collect(parseSSEStream(stream([
    bytes.subarray(0, split), bytes.subarray(split), rest,
  ])))
  assert.deepEqual(frames, [{ text: 'hé' }, { text: 'done' }])
})

test('SSE joins multiline data and rejects invalid JSON', async () => {
  const frames = await collect(parseSSEStream(stream([encoder.encode('data: {"a":\ndata: 1}\n\n')])))
  assert.deepEqual(frames, [{ a: 1 }])
  await assert.rejects(
    collect(parseSSEStream(stream([encoder.encode('data: {bad}\n\n')]))),
    SyntaxError,
  )
})

test('LLM aggregates streamed content and tool arguments by index', async () => {
  let request: any
  const { server, url } = await serve(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    request = {
      path: req.url,
      auth: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const events = [
      { choices: [{ delta: { content: 'Hello' } }] },
      { choices: [{ delta: { content: ', world' } }] },
      { choices: [{ delta: { tool_calls: [
        { index: 1, id: 'call_b', type: 'function', function: { name: 'search', arguments: '{"q":' } },
        { index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":' } },
      ] } }] },
      { choices: [{ delta: { tool_calls: [
        { index: 0, function: { arguments: '"a.txt"}' } },
        { index: 1, function: { arguments: '"node"}' } },
      ] } }] },
    ]
    for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  try {
    const tools = [{ type: 'function', function: { name: 'search' } }]
    const result = await callLLM([{ role: 'user', content: 'Test' }], tools, {
      baseUrl: `${url}/v1`, apiKey: 'secret', model: 'test-model',
    })
    assert.equal(result.content, 'Hello, world')
    assert.deepEqual(result.toolCalls, [
      { id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } },
      { id: 'call_b', type: 'function', function: { name: 'search', arguments: '{"q":"node"}' } },
    ])
    assert.equal(request.path, '/v1/chat/completions')
    assert.equal(request.auth, 'Bearer secret')
    assert.equal(request.body.model, 'test-model')
    assert.equal(request.body.stream, true)
    assert.deepEqual(request.body.tools, tools)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  }
})

test('LLM accepts plain JSON and includes HTTP error bodies', async () => {
  let mode = 'json'
  const { server, url } = await serve(async (_req, res) => {
    if (mode === 'error') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"invalid key"}')
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'Plain response' } }] }))
    }
  })
  const config = { baseUrl: url, apiKey: 'x', model: 'm' }
  try {
    assert.deepEqual(await callLLM([], [], config), { content: 'Plain response', toolCalls: [] })
    mode = 'error'
    await assert.rejects(callLLM([], [], config), /401.*invalid key/s)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  }
})
