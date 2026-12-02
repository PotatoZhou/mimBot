import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EventBus, KeywordReplyPlugin, RateLimitPlugin, ToolAuditPlugin, ToolRegistry,
  type IAdapter, type PluginContext, type UnifiedMessage,
} from '../agent.ts'

function msg(chatId = 'chat'): UnifiedMessage {
  return { platform: 'qq', chatId, isGroup: false, senderId: 'u', text: 'hello', raw: {}, messageId: 'm' }
}

function context(adapter?: IAdapter, logs: string[] = []): PluginContext {
  return { bus: new EventBus(), tools: new ToolRegistry(), config: {}, adapter, log: line => logs.push(line) }
}

test('RateLimitPlugin allows five messages in 60 seconds and blocks the sixth', async () => {
  let now = 0
  const plugin = new RateLimitPlugin(() => now)
  const ctx = context()
  await plugin.setup(ctx)
  for (let i = 0; i < 5; i++) assert.notEqual(await ctx.bus.emit('message.incoming', msg()), false)
  assert.equal(await ctx.bus.emit('message.incoming', msg()), false)
  assert.notEqual(await ctx.bus.emit('message.incoming', msg('other')), false)
  now = 60_001
  assert.notEqual(await ctx.bus.emit('message.incoming', msg()), false)
})

test('KeywordReplyPlugin replies directly and swallows matching messages', async () => {
  const sent: Array<[string, string, string?]> = []
  const adapter: IAdapter = {
    platform: 'qq', async start() {},
    async send(chatId, text, replyTo) { sent.push([chatId, text, replyTo]) },
    async stop() {},
  }
  const plugin = new KeywordReplyPlugin({ '/ping': 'pong' })
  const ctx = context(adapter)
  await plugin.setup(ctx)
  assert.equal(await ctx.bus.emit('message.incoming', { ...msg(), text: '/ping' }), false)
  assert.deepEqual(sent, [['chat', 'pong', 'm']])
  const missed = msg()
  assert.equal(await ctx.bus.emit('message.incoming', missed), missed)
})

test('ToolAuditPlugin records tool names, argument keys, duration, and result length', async () => {
  const logs: string[] = []
  const plugin = new ToolAuditPlugin()
  const ctx = context(undefined, logs)
  await plugin.setup(ctx)
  const tc = { id: 'c1', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a"}' } }
  await ctx.bus.emit('tool.before', tc)
  await ctx.bus.emit('tool.after', 'abcd')
  const output = logs.join('\n')
  assert.match(output, /read_file/)
  assert.match(output, /args=\{path\}/)
  assert.doesNotMatch(output, /"a"/) // argument values must not reach the log
  assert.match(output, /ms/)
  assert.match(output, /4/)
})

test('ToolAuditPlugin does not leak pending entries for denied tool calls', async () => {
  const logs: string[] = []
  const plugin = new ToolAuditPlugin()
  const ctx = context(undefined, logs)
  await plugin.setup(ctx)
  const tc = { id: 'c1', type: 'function' as const, function: { name: 'danger', arguments: '{}' } }
  await ctx.bus.emit('tool.before', tc)
  await ctx.bus.emit('tool.after', 'Tool execution denied by plugin')
  await ctx.bus.emit('tool.before', tc)
  await ctx.bus.emit('tool.after', 'ok')
  const output = logs.join('\n')
  assert.match(output, /danger/)
  assert.equal((plugin as any).pending.length, 0)
})

test('RateLimitPlugin drops idle chats so the hits map does not grow forever', async () => {
  let now = 0
  const plugin = new RateLimitPlugin(() => now)
  const ctx = context()
  await plugin.setup(ctx)
  await ctx.bus.emit('message.incoming', msg('chatA'))
  now = 60_001
  await ctx.bus.emit('message.incoming', msg('chatB'))
  assert.deepEqual([...(plugin as any).hits.keys()], ['qq:chatB'])
})
