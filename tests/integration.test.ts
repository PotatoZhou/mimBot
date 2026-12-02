import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createRuntime, handleMessage, type IAdapter, type LLMMessage, type UnifiedMessage } from '../agent.ts'

test('a real local flow runs incoming, LLM, http_get, and outgoing', async () => {
  const previousAllowPrivate = process.env.HTTP_GET_ALLOW_PRIVATE
  process.env.HTTP_GET_ALLOW_PRIVATE = '1' // the fixture server is local by design
  let toolRequested = false
  const toolServer = createServer((_req, res) => {
    toolRequested = true
    res.writeHead(200, { 'content-type': 'text/plain' }).end('tool payload')
  })
  await new Promise<void>(resolve => toolServer.listen(0, '127.0.0.1', resolve))
  const toolAddr = toolServer.address()
  assert.ok(toolAddr && typeof toolAddr !== 'string')

  const requests: LLMMessage[][] = []
  let turn = 0
  const llmServer = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body.messages)
    const response = turn++ === 0 ? {
      choices: [{ message: { content: null, tool_calls: [{
        id: 'call_http', type: 'function',
        function: { name: 'http_get', arguments: JSON.stringify({ url: `http://127.0.0.1:${toolAddr.port}` }) },
      }] } }],
    } : { choices: [{ message: { content: 'Tool flow complete' } }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response))
  })
  await new Promise<void>(resolve => llmServer.listen(0, '127.0.0.1', resolve))
  const llmAddr = llmServer.address()
  assert.ok(llmAddr && typeof llmAddr !== 'string')

  const sent: Array<[string, string, string?]> = []
  const adapter: IAdapter = {
    platform: 'qq', async start() {},
    async send(chatId, text, replyTo) { sent.push([chatId, text, replyTo]) },
    async stop() {},
  }
  const msg: UnifiedMessage = {
    platform: 'qq', chatId: 'chat', isGroup: false, senderId: 'user',
    text: 'Fetch the payload', raw: {}, messageId: 'message-1',
  }
  try {
    const runtime = createRuntime({ baseUrl: `http://127.0.0.1:${llmAddr.port}/v1`, apiKey: 'test', model: 'test' })
    await handleMessage(msg, adapter, runtime)
    assert.equal(toolRequested, true)
    assert.equal(requests.length, 2)
    assert.equal(requests[1].at(-1)?.role, 'tool')
    assert.equal(requests[1].at(-1)?.content, 'tool payload')
    assert.deepEqual(sent, [['chat', 'Tool flow complete', 'message-1']])
  } finally {
    if (previousAllowPrivate === undefined) delete process.env.HTTP_GET_ALLOW_PRIVATE
    else process.env.HTTP_GET_ALLOW_PRIVATE = previousAllowPrivate
    await new Promise<void>((resolve, reject) => llmServer.close(err => err ? reject(err) : resolve()))
    await new Promise<void>((resolve, reject) => toolServer.close(err => err ? reject(err) : resolve()))
  }
})
