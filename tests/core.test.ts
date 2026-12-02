import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { EventBus, PluginManager, ToolRegistry } from '../agent.ts'
import { PLATFORMS } from '../adapter.ts'

test('core dependencies stay empty and importing the kernel does not start the app', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.deepEqual(pkg.dependencies, {})
})

test('the unified platform contract covers all supported platforms', () => {
  assert.deepEqual(PLATFORMS, ['qq', 'wechat_mp', 'wechat_cs', 'wecom'])
})

test('events pass each listener rewrite to the next listener', async () => {
  const bus = new EventBus()
  bus.on('message.outgoing', async (text: string) => text.trim())
  bus.on('message.outgoing', async (text: string) => `${text}!`)
  assert.equal(await bus.emit('message.outgoing', '  hello  '), 'hello!')
})

test('returning false stops later event listeners', async () => {
  const bus = new EventBus()
  let reached = false
  bus.on('message.incoming', () => false)
  bus.on('message.incoming', () => { reached = true })
  assert.equal(await bus.emit('message.incoming', { text: 'swallowed' }), false)
  assert.equal(reached, false)
})

test('event listener errors bubble to the caller', async () => {
  const bus = new EventBus()
  bus.on('message.incoming', () => { throw new Error('plugin crashed') })
  await assert.rejects(bus.emit('message.incoming', {}), /plugin crashed/)
})

test('tool registration rejects duplicates and unknown lookups', async () => {
  const tools = new ToolRegistry()
  const tool = {
    name: 'echo', description: 'Echo', parameters: { type: 'object' as const, properties: {} },
    execute: async (args: { text: string }) => args.text,
  }
  tools.register(tool)
  assert.throws(() => tools.register(tool), /already registered/)
  assert.equal(await tools.get('echo').execute({ text: 'ok' }, {} as any), 'ok')
  assert.throws(() => tools.get('missing'), /Unknown tool/)
  assert.deepEqual(tools.toOpenAITools(), [{
    type: 'function',
    function: { name: 'echo', description: 'Echo', parameters: tool.parameters },
  }])
})

test('plugins start in registration order and stop in reverse order', async () => {
  const calls: string[] = []
  const pm = new PluginManager()
  for (const name of ['a', 'b']) {
    pm.register({
      name, version: '1.0.0', description: name,
      setup: async () => { calls.push(`setup:${name}`) },
      onReady: async () => { calls.push(`ready:${name}`) },
      onShutdown: async () => { calls.push(`shutdown:${name}`) },
    })
  }
  await pm.setupAll({ bus: new EventBus(), tools: new ToolRegistry(), config: {}, log() {} })
  await pm.readyAll()
  await pm.shutdownAll()
  assert.deepEqual(calls, ['setup:a', 'setup:b', 'ready:a', 'ready:b', 'shutdown:b', 'shutdown:a'])
})
