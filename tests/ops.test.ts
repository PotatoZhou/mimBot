import assert from 'node:assert/strict'
import test from 'node:test'
import { envInt, log, runShutdownSteps, setLogSink, startHealthzServer, closeServer, trimHistory, type AgentRuntime } from '../agent.ts'

function runtime(): AgentRuntime {
  return {
    bus: { emit: async () => undefined } as any,
    tools: {} as any,
    plugins: {} as any,
    config: { baseUrl: '', apiKey: '', model: '' },
    histories: new Map(),
  }
}

test('log filters by LOG_LEVEL and emits single-line JSON under LOG_FORMAT=json', () => {
  const lines: string[] = []
  const oldSink = () => {}
  setLogSink(line => lines.push(line))
  try {
    process.env.LOG_LEVEL = 'warn'
    log('debug', 'hidden')
    log('error', 'visible', { code: 1 })
    assert.equal(lines.length, 1)
    assert.match(lines[0], /ERROR visible/)

    process.env.LOG_FORMAT = 'json'
    log('warn', 'structured', { key: 'v', level: 'error', msg: 'injected' })
    const parsed = JSON.parse(lines[1])
    assert.equal(parsed.level, 'warn')
    assert.equal(parsed.msg, 'structured')
    assert.equal(parsed.key, 'v')
  } finally {
    delete process.env.LOG_LEVEL
    delete process.env.LOG_FORMAT
    setLogSink(oldSink)
  }
})

test('healthz server answers /healthz and 404s other paths', async () => {
  process.env.HEALTHZ_PORT = '18923'
  const rt = runtime()
  rt.histories.set('qq:a', [])
  rt.histories.set('qq:b', [])
  const server = await startHealthzServer('qq', rt)
  assert.ok(server)
  try {
    const resp = await fetch('http://127.0.0.1:18923/healthz')
    assert.equal(resp.status, 200)
    const data: any = await resp.json()
    assert.equal(data.status, 'ok')
    assert.equal(data.platform, 'qq')
    assert.equal(data.activeChats, 2)
    const missing = await fetch('http://127.0.0.1:18923/nope')
    assert.equal(missing.status, 404)
  } finally {
    await closeServer(server!)
    delete process.env.HEALTHZ_PORT
  }
})

test('healthz server is disabled when HEALTHZ_PORT=0', async () => {
  process.env.HEALTHZ_PORT = '0'
  try {
    const server = await startHealthzServer('qq', runtime())
    assert.equal(server, undefined)
  } finally {
    delete process.env.HEALTHZ_PORT
  }
})

test('runShutdownSteps runs steps in order and keeps going after failures', async () => {
  const order: string[] = []
  await runShutdownSteps([
    async () => { order.push('a') },
    async () => { throw new Error('boom') },
    async () => { order.push('c') },
  ])
  assert.deepEqual(order, ['a', 'c'])
})

test('trimHistory keeps the system prompt and never splits tool pairing', () => {
  const history: any[] = [{ role: 'system', content: 'sys' }]
  for (let i = 0; i < 12; i++) {
    history.push({ role: 'user', content: `u${i}` })
    history.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 't', arguments: '{}' } }] })
    history.push({ role: 'tool', tool_call_id: `c${i}`, content: `r${i}` })
  }
  trimHistory(history, 7)
  assert.equal(history[0].role, 'system')
  assert.ok(history.length <= 7)
  const pending = new Set<string>()
  for (const item of history) {
    if (item.role === 'assistant') for (const tc of item.tool_calls ?? []) pending.add(tc.id)
    if (item.role === 'tool') pending.delete(item.tool_call_id)
  }
  assert.equal(pending.size, 0)
})

test('numeric environment values are validated before use', () => {
  const previous = process.env.LLM_RETRIES
  try {
    process.env.LLM_RETRIES = 'abc'
    assert.throws(() => envInt('LLM_RETRIES', 3, 0, 20), /must be an integer/)
    process.env.LLM_RETRIES = '-1'
    assert.throws(() => envInt('LLM_RETRIES', 3, 0, 20), /must be an integer/)
    process.env.LLM_RETRIES = '2'
    assert.equal(envInt('LLM_RETRIES', 3, 0, 20), 2)
  } finally {
    if (previous === undefined) delete process.env.LLM_RETRIES
    else process.env.LLM_RETRIES = previous
  }
})

test('runShutdownSteps reports failed steps through its return value', async () => {
  const failures = await runShutdownSteps([async () => {}, async () => { throw new Error('boom') }])
  assert.equal(failures, 1)
})
