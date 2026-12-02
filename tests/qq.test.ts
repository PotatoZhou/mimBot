import assert from 'node:assert/strict'
import { connect } from 'node:net'
import test from 'node:test'
import { OneBotAdapter, oneBotEventToMessage, oneBotSendFrame } from '../adapter.ts'
test('OneBot v11 normalizes array messages and removes CQ at segments', () => {
  const event = {
    post_type: 'message', message_type: 'group', group_id: 123, user_id: 456,
    nickname: 'Alice', message_id: 9,
    message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: ' hello' } }],
  }
  assert.deepEqual(oneBotEventToMessage(event), {
    platform: 'qq', chatId: '123', isGroup: true, senderId: '456',
    senderName: 'Alice', text: 'hello', raw: event, messageId: '9',
  })
  const cq = { ...event, message: '[CQ:at,qq=999] [CQ:text,text=hi]' }
  assert.equal(oneBotEventToMessage(cq)?.text, 'hi')
})

test('OneBot send frames select group/private actions and unique echoes', () => {
  const group = oneBotSendFrame('group', '123', 'hello')
  assert.equal(group.action, 'send_group_msg')
  assert.deepEqual(group.params, { group_id: 123, message: 'hello' })
  const privateFrame = oneBotSendFrame('private', '456', 'hi')
  assert.equal(privateFrame.action, 'send_private_msg')
  assert.deepEqual(privateFrame.params, { user_id: 456, message: 'hi' })
  assert.notEqual(group.echo, privateFrame.echo)
})

async function timeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout
  return Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 2000)
  })]).finally(() => clearTimeout(timer!))
}

function clientFrame(text: string, fin = true, opcode = 1): Buffer {
  const data = Buffer.from(text)
  const mask = Buffer.from([1, 2, 3, 4])
  const masked = Buffer.from(data)
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4]
  const first = (fin ? 0x80 : 0) | opcode
  const header = data.length < 126 ? Buffer.from([first, 0x80 | data.length]) : Buffer.alloc(4)
  if (data.length >= 126) { header[0] = first; header[1] = 0x80 | 126; header.writeUInt16BE(data.length, 2) }
  return Buffer.concat([header, mask, masked])
}

function serverFrame(buffer: Buffer): any {
  let length = buffer[1] & 0x7f
  let offset = 2
  if (length === 126) { length = buffer.readUInt16BE(2); offset = 4 }
  return JSON.parse(buffer.subarray(offset, offset + length).toString())
}

test('OneBotAdapter completes a real reverse WebSocket event and API echo exchange', async () => {
  const adapter = new OneBotAdapter({ host: '127.0.0.1', port: 0, accessToken: 'secret' })
  const messages: any[] = []
  let resolveMessage: () => void = () => {}
  const received = new Promise<void>(resolve => { resolveMessage = resolve })
  await adapter.start(async msg => { messages.push(msg); resolveMessage() })
  const socket = connect(adapter.address().port, '127.0.0.1')
  let buffer = Buffer.alloc(0)
  const collect = (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]) }
  socket.on('data', collect)
  try {
    const request = 'GET /onebot/v11/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer secret\r\n\r\n'
    socket.write(request)
    for (let i = 0; i < 50 && !buffer.includes(Buffer.from('101 Switching Protocols')); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.match(buffer.toString(), /101 Switching Protocols/)
    socket.off('data', collect)
    buffer = Buffer.alloc(0)
    const eventJson = JSON.stringify({
      post_type: 'message', message_type: 'group', group_id: 123, user_id: 456,
      message_id: 9, message: [{ type: 'text', data: { text: 'hello' } }],
    })
    const split = Math.floor(eventJson.length / 2)
    socket.write(clientFrame(eventJson.slice(0, split), false, 1))
    socket.write(clientFrame(eventJson.slice(split), true, 0))
    await timeout(received, 'incoming event')
    assert.equal(messages[0].text, 'hello')
    socket.write(clientFrame(JSON.stringify({
      post_type: 'message', message_type: 'group', group_id: 123, user_id: 456,
      message_id: 9, message: [{ type: 'text', data: { text: 'hello' } }],
    })))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(messages.length, 1)

    let resolveAction: (frame: any) => void = () => {}
    const action = new Promise<any>(resolve => { resolveAction = resolve })
    const listener = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length >= 2) {
        const frame = serverFrame(buffer)
        if (frame.action) { socket.off('data', listener); resolveAction(frame) }
      }
    }
    socket.on('data', listener)
    const sent = adapter.send('123', 'reply')
    const frame = await timeout(action, 'action frame')
    assert.equal(frame.action, 'send_group_msg')
    socket.write(clientFrame(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 10 }, echo: frame.echo })))
    await timeout(sent, 'action echo')
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
    socket.write(clientFrame('{bad'))
    await timeout(closed, 'invalid JSON closes only the protocol socket')
  } finally {
    socket.destroy()
    await adapter.stop()
  }
})

test('OneBotAdapter replies on the endpoint that delivered each chat', async () => {
  const adapter = new OneBotAdapter({ host: '127.0.0.1', port: 0, accessToken: 'secret' })
  const messages: any[] = []
  let notify: () => void = () => {}
  const bothMessages = new Promise<void>(resolve => { notify = resolve })
  await adapter.start(async msg => {
    messages.push(msg)
    if (messages.length === 2) notify()
  })
  const sockets: any[] = []
  try {
    const connectBot = async (): Promise<{ socket: any; frames: any[] }> => {
      const socket = connect(adapter.address().port, '127.0.0.1')
      sockets.push(socket)
      let buffer = Buffer.alloc(0)
      const handshake = (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]) }
      socket.on('data', handshake)
      socket.write('GET /onebot/v11/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer secret\r\n\r\n')
      for (let i = 0; i < 50 && !buffer.includes(Buffer.from('101 Switching Protocols')); i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.match(buffer.toString(), /101 Switching Protocols/)
      socket.off('data', handshake)
      const frames: any[] = []
      let rest = Buffer.alloc(0)
      socket.on('data', chunk => {
        rest = Buffer.concat([rest, chunk])
        while (rest.length >= 2) {
          let length = rest[1] & 0x7f
          let offset = 2
          if (length === 126) { if (rest.length < 4) break; length = rest.readUInt16BE(2); offset = 4 }
          if (rest.length < offset + length) break
          frames.push(JSON.parse(rest.subarray(offset, offset + length).toString()))
          rest = rest.subarray(offset + length)
        }
      })
      return { socket, frames }
    }
    const first = await connectBot()
    const second = await connectBot()
    first.socket.write(clientFrame(JSON.stringify({
      post_type: 'message', message_type: 'group', group_id: 123, user_id: 456,
      message_id: 1, message: [{ type: 'text', data: { text: 'from first' } }],
    })))
    second.socket.write(clientFrame(JSON.stringify({
      post_type: 'message', message_type: 'private', user_id: 789,
      message_id: 2, message: [{ type: 'text', data: { text: 'from second' } }],
    })))
    await timeout(bothMessages, 'events from both endpoints')
    const sendFirst = adapter.send('123', 'reply first')
    const sendSecond = adapter.send('789', 'reply second')
    for (let i = 0; i < 100 && (!first.frames.some(f => f.action) || !second.frames.some(f => f.action)); i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const actionFirst = first.frames.find(f => f.action)!
    const actionSecond = second.frames.find(f => f.action)!
    assert.equal(actionFirst.action, 'send_group_msg')
    assert.equal(actionFirst.params.group_id, 123)
    assert.equal(actionSecond.action, 'send_private_msg')
    assert.equal(actionSecond.params.user_id, 789)
    first.socket.write(clientFrame(JSON.stringify({ retcode: 0, echo: actionFirst.echo })))
    second.socket.write(clientFrame(JSON.stringify({ retcode: 0, echo: actionSecond.echo })))
    await timeout(Promise.all([sendFirst, sendSecond]), 'action echoes')
  } finally {
    for (const socket of sockets) socket.destroy()
    await adapter.stop()
  }
})

test('OneBotAdapter rejects tokens of unexpected length without throwing', async () => {
  const adapter = new OneBotAdapter({ host: '127.0.0.1', port: 0, accessToken: 'secret' })
  await adapter.start(async () => {})
  const socket = connect(adapter.address().port, '127.0.0.1')
  let response = ''
  socket.on('data', chunk => { response += chunk.toString() })
  try {
    socket.write('GET /onebot/v11/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer a-much-longer-wrong-token\r\n\r\n')
    for (let i = 0; i < 50 && !response.includes('401'); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.match(response, /401 Unauthorized/)
    assert.doesNotMatch(response, /101 Switching Protocols/)
  } finally {
    socket.destroy()
    await adapter.stop()
  }
})

test('OneBotAdapter validates configuration and exposes lifecycle methods', async () => {
  assert.throws(() => new OneBotAdapter({ host: '127.0.0.1', port: 0 }), /accessToken|token/i)
  const adapter = new OneBotAdapter({ host: '127.0.0.1', port: 0, accessToken: 'secret' })
  assert.equal(adapter.platform, 'qq')
  await adapter.stop()
})

test('OneBot events keep image and record segments as inbound media', () => {
  const event = {
    post_type: 'message', message_type: 'group', group_id: 123, user_id: 456, message_id: 9,
    message: '[CQ:image,file=base64://AQID] [CQ:text,text=look]',
  }
  const msg = oneBotEventToMessage(event)
  assert.equal(msg?.text, 'look')
  assert.equal(msg?.media?.[0].kind, 'image')
  assert.deepEqual([...(msg?.media?.[0].data ?? [])], [1, 2, 3])
  const record = oneBotEventToMessage({
    ...event,
    message: [{ type: 'record', data: { url: 'https://example.test/voice.amr' } }],
  })
  assert.equal(record?.text, '')
  assert.equal(record?.media?.[0].kind, 'voice')
  assert.equal(record?.media?.[0].url, 'https://example.test/voice.amr')
})

test('OneBotAdapter sends images and records as CQ segments', async () => {
  const adapter = new OneBotAdapter({ host: '127.0.0.1', port: 0, accessToken: 'secret' }) as any
  const writes: string[] = []
  const socket = { write: (frame: Buffer) => writes.push(frame.toString()) }
  adapter.chatSockets.set('123', socket)
  adapter.routes.set(socket, new Map([['123', 'group']]))
  const sending = adapter.sendMedia('123', { kind: 'image', data: new Uint8Array([1, 2, 3]), mimeType: 'image/png' })
  await new Promise(resolve => setTimeout(resolve, 5))
  const frame = JSON.parse(writes[0].slice(2))
  assert.equal(frame.action, 'send_group_msg')
  assert.match(frame.params.message, /^\[CQ:image,file=base64:\/\/AQID\]$/)
  adapter.pending.get(frame.echo).resolve({})
  await sending
})
