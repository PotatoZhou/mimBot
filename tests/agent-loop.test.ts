import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import test from 'node:test'
import {
  agentLoop, createRuntime, handleMessage,
  type IAdapter, type LLMMessage, type UnifiedMessage,
} from '../agent.ts'

function message(chatId = 'chat', text = 'hello'): UnifiedMessage {
  return {
    platform: 'qq', chatId, isGroup: false, senderId: 'u1',
    senderName: 'User', text, raw: {}, messageId: 'm1',
  }
}

function adapter(sent: Array<[string, string, string?]> = []): IAdapter {
  return {
    platform: 'qq',
    async start() {},
    async send(chatId, text, replyTo) { sent.push([chatId, text, replyTo]) },
    async stop() {},
  }
}

function content(content: string): any {
  return { choices: [{ message: { content } }] }
}

function toolCall(id: string, name: string, args = '{}'): any {
  return { choices: [{ message: {
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
  } }] }
}

async function llmServer(responses: any[], requests: LLMMessage[][] = []): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body.messages)
    res.writeHead(200, { 'content-type': 'application/json' })
    const next = responses.length > 1 ? responses.shift() : responses[0]
    res.end(JSON.stringify(typeof next === 'function' ? next(body) : next))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  return { server, url: `http://127.0.0.1:${addr.port}` }
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
}

test('a plain reply passes outgoing rewrites and returns to the current chat', async () => {
  const { server, url } = await llmServer([content('  original reply  ')])
  const sent: Array<[string, string, string?]> = []
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.bus.on('message.outgoing', (text: string) => text.trim())
    runtime.bus.on('message.outgoing', (text: string) => `${text}!`)
    await handleMessage(message(), adapter(sent), runtime)
    assert.deepEqual(sent, [['chat', 'original reply!', 'm1']])
    assert.equal(runtime.histories.get('qq:chat')?.length, 3)
  } finally {
    await close(server)
  }
})

test('incoming can rewrite a message and false blocks LLM and sending', async () => {
  const { server, url } = await llmServer([content('ok')])
  const sent: Array<[string, string, string?]> = []
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.bus.on('message.incoming', (msg: UnifiedMessage) => ({ ...msg, text: msg.text.trim() }))
    await handleMessage(message('a', '  rewritten  '), adapter(sent), runtime)
    assert.equal(runtime.histories.get('qq:a')?.[1].content, 'rewritten')

    runtime.bus.on('message.incoming', () => false)
    await handleMessage(message('b'), adapter(sent), runtime)
    assert.equal(runtime.histories.has('qq:b'), false)
    assert.equal(sent.length, 1)
  } finally {
    await close(server)
  }
})

test('tool execution appends a tool message and continues the LLM loop', async () => {
  const requests: LLMMessage[][] = []
  const { server, url } = await llmServer([
    toolCall('c1', 'echo', '{"text":"tool result"}'),
    content('Done')
  ], requests)
  const sent: Array<[string, string, string?]> = []
  let ctxMsg: UnifiedMessage | undefined
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.tools.register({
      name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} },
      execute: async (args, ctx) => { ctxMsg = ctx.msg; return args.text },
    })
    const msg = message()
    await agentLoop(msg, adapter(sent), runtime)
    assert.equal(ctxMsg, msg)
    const toolMsg = requests[1].find(item => item.role === 'tool')
    assert.deepEqual(toolMsg, { role: 'tool', tool_call_id: 'c1', content: 'tool result' })
    assert.equal(requests[1].filter(item => item.role === 'system').length, 1)
    assert.deepEqual(sent, [['chat', 'Done', 'm1']])
  } finally {
    await close(server)
  }
})

test('tool.before false skips execution but still appends a valid tool result', async () => {
  const requests: LLMMessage[][] = []
  const { server, url } = await llmServer([toolCall('c1', 'echo'), content('Denied')], requests)
  const sent: Array<[string, string, string?]> = []
  let executed = false
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.tools.register({
      name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} },
      execute: async () => { executed = true; return 'should not run' },
    })
    runtime.bus.on('tool.before', () => false)
    await handleMessage(message(), adapter(sent), runtime)
    assert.equal(executed, false)
    assert.equal(requests[1].at(-1)?.role, 'tool')
    assert.equal(requests[1].at(-1)?.tool_call_id, 'c1')
    assert.match(String(requests[1].at(-1)?.content), /denied/i)
  } finally {
    await close(server)
  }
})

test('unknown tools and invalid JSON become tool errors without breaking the loop', async () => {
  const requests: LLMMessage[][] = []
  const { server, url } = await llmServer([
    { choices: [{ message: { content: null, tool_calls: [
      { id: 'a', type: 'function', function: { name: 'missing', arguments: '{}' } },
      { id: 'b', type: 'function', function: { name: 'echo', arguments: '{bad' } },
    ] } }] },
    content('Errors handled')
  ], requests)
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.tools.register({
      name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} },
      execute: async () => 'unreachable',
    })
    await handleMessage(message(), adapter(), runtime)
    const results = requests[1].filter(item => item.role === 'tool')
    assert.deepEqual(results.map(item => item.tool_call_id), ['a', 'b'])
    assert.match(String(results[0].content), /Unknown tool/)
    assert.match(String(results[1].content), /JSON|Arguments|params/)
  } finally {
    await close(server)
  }
})

test('the tool loop stops at the default limit of 20 rounds and keeps history valid', async () => {
  let calls = 0
  const { server, url } = await llmServer([() => { calls++; return toolCall(`loop-${calls}`, 'echo') }])
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.tools.register({
      name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} },
      execute: async () => 'again',
    })
    await assert.rejects(agentLoop(message(), adapter(), runtime), /20/)
    assert.equal(calls, 20)
    const history = runtime.histories.get('qq:chat') ?? []
    const pending = new Set<string>()
    for (const item of history) {
      if (item.role === 'assistant') for (const tc of item.tool_calls ?? []) pending.add(tc.id)
      if (item.role === 'tool') pending.delete(item.tool_call_id!)
    }
    assert.equal(pending.size, 0)
    const results = history.filter(item => item.role === 'tool')
    assert.equal(new Set(results.map(item => item.tool_call_id)).size, results.length)
    assert.equal(history.at(-1)?.content, 'again')
  } finally {
    await close(server)
  }
})

test('handleMessage swallows agentLoop failures and tells the user instead of crashing', async () => {
  const { server, url } = await llmServer([() => toolCall('loop', 'echo')])
  const sent: Array<[string, string, string?]> = []
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.tools.register({
      name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} },
      execute: async () => 'again',
    })
    await handleMessage(message(), adapter(sent), runtime) // must not throw
    assert.match(sent[0]?.[1] ?? '', /Internal error/)
    const history = runtime.histories.get('qq:chat') ?? []
    const pending = new Set<string>()
    for (const item of history) {
      if (item.role === 'assistant') for (const tc of item.tool_calls ?? []) pending.add(tc.id)
      if (item.role === 'tool') pending.delete(item.tool_call_id!)
    }
    assert.equal(pending.size, 0)
  } finally {
    await close(server)
  }
})

test('independent tool calls run in parallel but keep their original history order', async () => {
  const requests: LLMMessage[][] = []
  const { server, url } = await llmServer([
    { choices: [{ message: { content: null, tool_calls: [
      { id: 'slow', type: 'function', function: { name: 'slow', arguments: '{}' } },
      { id: 'fast', type: 'function', function: { name: 'fast', arguments: '{}' } },
    ] } }] },
    content('Parallel done')
  ], requests)
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.tools.register({
      name: 'slow', description: 'Slow', parameters: { type: 'object', properties: {} },
      execute: async () => { await new Promise(resolve => setTimeout(resolve, 80)); return 'slow-result' },
    })
    runtime.tools.register({
      name: 'fast', description: 'Fast', parameters: { type: 'object', properties: {} },
      execute: async () => 'fast-result',
    })
    await handleMessage(message(), adapter(), runtime)
    const results = requests[1].filter(item => item.role === 'tool')
    assert.deepEqual(results.map(item => item.tool_call_id), ['slow', 'fast'])
    assert.equal(results[0].content, 'slow-result')
    assert.equal(results[1].content, 'fast-result')
  } finally {
    await close(server)
  }
})

test('oversized tool results are truncated before entering history', async () => {
  const requests: LLMMessage[][] = []
  const { server, url } = await llmServer([toolCall('big', 'bigout'), content('ok')], requests)
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.tools.register({
      name: 'bigout', description: 'Big', parameters: { type: 'object', properties: {} },
      execute: async () => 'x'.repeat(20_000),
    })
    await handleMessage(message(), adapter(), runtime)
    const toolMsg = requests[1].find(item => item.role === 'tool')
    assert.ok(String(toolMsg?.content).length < 10_000)
    assert.match(String(toolMsg?.content), /truncated \d+ chars/)
  } finally {
    await close(server)
  }
})

test('history is isolated by platform and chat', async () => {
  const requests: LLMMessage[][] = []
  const { server, url } = await llmServer([content('ok')], requests)
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    await handleMessage({ ...message('same', 'first'), platform: 'wecom' }, adapter(), runtime)
    await handleMessage({ ...message('same', 'second'), platform: 'qq' }, adapter(), runtime)
    assert.equal(runtime.histories.get('wecom:same')?.[1].content, 'first')
    assert.equal(runtime.histories.get('qq:same')?.[1].content, 'second')
    assert.equal(requests[0].length, 2)
    assert.equal(requests[1].length, 2)
  } finally {
    await close(server)
  }
})

test('LLM calls retry with backoff on HTTP 5xx and succeed later', async () => {
  let calls = 0
  const server = createServer((_req, res) => {
    calls++
    if (calls <= 2) {
      res.writeHead(500).end('boom')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(content('Recovered')))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const sent: Array<[string, string, string?]> = []
  try {
    const runtime = createRuntime({ baseUrl: `http://127.0.0.1:${addr.port}`, apiKey: 'x', model: 'm', retries: 2, retryBaseMs: 1 })
    await handleMessage(message(), adapter(sent), runtime)
    assert.equal(calls, 3)
    assert.deepEqual(sent, [['chat', 'Recovered', 'm1']])
  } finally {
    await close(server)
  }
})

test('LLM 4xx errors surface immediately without retrying', async () => {
  let calls = 0
  const server = createServer((_req, res) => {
    calls++
    res.writeHead(400).end('bad request')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  try {
    const runtime = createRuntime({ baseUrl: `http://127.0.0.1:${addr.port}`, apiKey: 'x', model: 'm', retries: 3, retryBaseMs: 1 })
    await assert.rejects(agentLoop(message(), adapter(), runtime), /HTTP 400/)
    assert.equal(calls, 1)
  } finally {
    await close(server)
  }
})

test('history is capped by maxHistoryMessages while keeping the system prompt', async () => {
  const { server, url } = await llmServer([content('ok')])
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm', maxHistoryMessages: 6 })
    for (let i = 0; i < 4; i++) await handleMessage(message('cap', `msg ${i}`), adapter(), runtime)
    const history = runtime.histories.get('qq:cap') ?? []
    assert.equal(history[0].role, 'system')
    assert.ok(history.length <= 7) // cap + at most one trailing exchange
    assert.ok(history.length > 3)
  } finally {
    await close(server)
  }
})

test('a plugin replacing a tool call keeps the provider tool_call_id', async () => {
  const requests: LLMMessage[][] = []
  const { server, url } = await llmServer([toolCall('original', 'echo'), content('Done')], requests)
  try {
    const runtime = createRuntime({ baseUrl: url, apiKey: 'x', model: 'm' })
    runtime.tools.register({
      name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} },
      execute: async () => 'ok',
    })
    runtime.bus.on('tool.before', (tc: any) => ({ ...tc, id: 'replaced' }))
    await handleMessage(message(), adapter(), runtime)
    assert.equal(requests[1].find(item => item.role === 'tool')?.tool_call_id, 'original')
  } finally {
    await close(server)
  }
})

test('concurrent messages for one chat are serialized instead of interleaving history', async () => {
  let calls = 0
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {  }
    calls++
    await new Promise(resolve => setTimeout(resolve, 20))
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(content(`reply-${calls}`)))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  try {
    const runtime = createRuntime({ baseUrl: `http://127.0.0.1:${addr.port}`, apiKey: 'x', model: 'm' })
    await Promise.all([
      handleMessage(message('serial', 'first'), adapter(), runtime),
      handleMessage(message('serial', 'second'), adapter(), runtime),
    ])
    const history = runtime.histories.get('qq:serial') ?? []
    assert.deepEqual(history.map(item => item.role), ['system', 'user', 'assistant', 'user', 'assistant'])
    assert.deepEqual(history.filter(item => item.role === 'user').map(item => item.content), ['first', 'second'])
  } finally {
    await close(server)
  }
})
