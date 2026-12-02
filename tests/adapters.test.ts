import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  BaseAdapter, WeComAdapter, WeChatCSAdapter, WeChatMPAdapter,
  decodeAESKey, decryptMessage, encryptMessage, parseXml, pkcs7Pad, pkcs7Unpad,
  sha1Signature, weComXmlToMessage, weChatXmlToMessage, xmlEscape,
  type AdapterConfig,
} from '../adapter.ts'
import type { UnifiedMessage } from '../agent.ts'
const key = Buffer.alloc(32, 7)
const aesKey = key.toString('base64').replace(/=+$/, '')

function signature(token: string, timestamp: string, nonce: string, encrypted: string): string {
  return createHash('sha1').update([token, timestamp, nonce, encrypted].sort().join('')).digest('hex')
}

function nowSeconds(): string { return String(Math.floor(Date.now() / 1000)) }

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(predicate(), label)
}

class ProbeAdapter extends BaseAdapter {
  readonly platform = 'wecom' as const
  tokenUrl = ''
  tokenParams: Record<string, string> = {}

  constructor(config: AdapterConfig, fetcher: typeof fetch = fetch) {
    super(config, fetcher)
  }

  protected async verifyUrl(): Promise<string> { return 'ok' }
  protected async parseMessage(): Promise<UnifiedMessage | undefined> { return undefined }
  protected async sendWithToken(): Promise<void> {}
  protected requireToken(): Promise<string> { return Promise.resolve('') }
  async requestToken(): Promise<string> {
    return this.getToken(this.tokenUrl, this.tokenParams)
  }
}

test('AES key decoding requires a 32-byte key', () => {
  assert.deepEqual(decodeAESKey(aesKey), key)
  assert.throws(() => decodeAESKey('short'), /43|32/)
})

test('PKCS#7 padding handles full and partial blocks', () => {
  assert.deepEqual(pkcs7Unpad(pkcs7Pad(Buffer.alloc(32))), Buffer.alloc(32))
  assert.deepEqual(pkcs7Unpad(pkcs7Pad(Buffer.from('hello'))), Buffer.from('hello'))
  assert.throws(() => pkcs7Unpad(Buffer.alloc(32)), /padding/)
})

test('WeChat message encryption round-trips UTF-8 and validates receiver', () => {
  const xml = '<xml><Content><![CDATA[hello]]></Content></xml>'
  const encrypted = encryptMessage(xml, 'corp', key)
  assert.equal(decryptMessage(encrypted, key, 'corp'), xml)
  assert.throws(() => decryptMessage(encrypted, key, 'other'), /receiver|receiveid/)
})

test('SHA-1 signatures sort all four values lexicographically', () => {
  const expected = createHash('sha1').update(['token', '123', 'nonce', 'cipher'].sort().join('')).digest('hex')
  assert.equal(sha1Signature('token', '123', 'nonce', 'cipher'), expected)
})

test('XML helpers escape text and parse CDATA plus numeric entities', () => {
  assert.equal(xmlEscape('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;')
  const xml = '<xml><Content><![CDATA[<hello> &]]> &#x77;orld</Content><MsgId>42</MsgId></xml>'
  assert.deepEqual(parseXml(xml), { Content: '<hello> & world', MsgId: '42' })
})

test('WeCom text messages normalize to the unified contract', () => {
  const xml = '<xml><ToUserName><![CDATA[corp]]></ToUserName><FromUserName><![CDATA[user1]]></FromUserName><CreateTime>1</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hello]]></Content><MsgId>m1</MsgId></xml>'
  assert.deepEqual(weComXmlToMessage(xml), {
    platform: 'wecom', chatId: 'user1', isGroup: false, senderId: 'user1',
    senderName: undefined, text: 'hello', raw: xml, messageId: 'm1',
  })
  assert.equal(weComXmlToMessage('<xml><MsgType>image</MsgType></xml>'), undefined)
})

test('WeChat Official Account text messages normalize sender and message ID', () => {
  const xml = '<xml><ToUserName><![CDATA[gh_1]]></ToUserName><FromUserName><![CDATA[open1]]></FromUserName><CreateTime>1</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hello]]></Content><MsgId>99</MsgId></xml>'
  assert.deepEqual(weChatXmlToMessage(xml, 'wechat_mp'), {
    platform: 'wechat_mp', chatId: 'open1', isGroup: false, senderId: 'open1',
    senderName: undefined, text: 'hello', raw: xml, messageId: '99',
  })
})

test('BaseAdapter caches access tokens until shortly before expiry', async () => {
  let calls = 0
  const fetcher: typeof fetch = async input => {
    calls++
    assert.match(String(input), /corpsecret=secret/)
    return new Response(JSON.stringify({ access_token: `token-${calls}`, expires_in: 7200 }), { status: 200 })
  }
  const adapter = new ProbeAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'corp' }, fetcher)
  adapter.tokenUrl = 'https://example.test/gettoken'
  adapter.tokenParams = { corpsecret: 'secret' }
  assert.equal(await adapter.requestToken(), 'token-1')
  assert.equal(await adapter.requestToken(), 'token-1')
  assert.equal(calls, 1)
})

test('WeCom HTTP callback verifies URL, rejects bad signatures, and decrypts messages', async () => {
  const config = { token: 'token', encodingAESKey: aesKey, receiveId: 'corp', host: '127.0.0.1', port: 0, path: '/callback' }
  const adapter = new WeComAdapter(config)
  const received: UnifiedMessage[] = []
  await adapter.start(async msg => { received.push(msg) })
  const addr = (adapter as any).server.address()
  const base = `http://127.0.0.1:${addr.port}/callback`
  try {
    const ts = nowSeconds()
    const echo = encryptMessage('echo-value', 'corp', key)
    const sig = signature('token', ts, 'nonce', echo)
    const verified = await fetch(`${base}?msg_signature=${sig}&timestamp=${ts}&nonce=nonce&echostr=${encodeURIComponent(echo)}`)
    assert.equal(verified.status, 200)
    assert.equal(await verified.text(), 'echo-value')

    const rejected = await fetch(`${base}?msg_signature=bad&timestamp=${ts}&nonce=nonce&echostr=${encodeURIComponent(echo)}`)
    assert.equal(rejected.status, 403)

    const staleSig = signature('token', '1', 'stale-nonce', echo)
    const stale = await fetch(`${base}?msg_signature=${staleSig}&timestamp=1&nonce=stale-nonce&echostr=${encodeURIComponent(echo)}`)
    assert.equal(stale.status, 403)

    const inner = '<xml><ToUserName>corp</ToUserName><FromUserName>user1</FromUserName><CreateTime>1</CreateTime><MsgType>text</MsgType><Content>hello</Content><MsgId>m1</MsgId></xml>'
    const encrypted = encryptMessage(inner, 'corp', key)
    const postSig = signature('token', ts, 'nonce2', encrypted)
    const callback = `${base}?msg_signature=${postSig}&timestamp=${ts}&nonce=nonce2`
    const posted = await fetch(callback, {
      method: 'POST', headers: { 'content-type': 'application/xml' },
      body: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
    })
    assert.equal(posted.status, 200)
    assert.equal(await posted.text(), 'success')
    await waitFor(() => received.length === 1, 'callback should be processed asynchronously')
    assert.equal(received[0].text, 'hello')

    const replayed = await fetch(callback, {
      method: 'POST', headers: { 'content-type': 'application/xml' },
      body: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
    })
    assert.equal(replayed.status, 403)
  } finally {
    await adapter.stop()
  }
})

test('WeChat MP supports plain and AES callback verification modes', async () => {
  const config = { token: 'token', encodingAESKey: aesKey, receiveId: 'appid', host: '127.0.0.1', port: 0, path: '/callback' }
  const adapter = new WeChatMPAdapter(config)
  await adapter.start(async () => {})
  const addr = (adapter as any).server.address()
  const base = `http://127.0.0.1:${addr.port}/callback`
  try {
    const ts = nowSeconds()
    const plainSig = createHash('sha1').update(['token', ts, 'nonce'].sort().join('')).digest('hex')
    const plain = await fetch(`${base}?signature=${plainSig}&timestamp=${ts}&nonce=nonce&echostr=echo`)
    assert.equal(await plain.text(), 'echo')

    const echo = encryptMessage('secure-echo', 'appid', key)
    const sig = signature('token', ts, 'nonce2', echo)
    const secure = await fetch(`${base}?msg_signature=${sig}&timestamp=${ts}&nonce=nonce2&echostr=${encodeURIComponent(echo)}&encrypt_type=aes`)
    assert.equal(await secure.text(), 'secure-echo')
  } finally {
    await adapter.stop()
  }
})

test('WeCom send uses cached token and the application message API', async () => {
  const calls: Array<{ url: string; body?: any }> = []
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    return new Response(JSON.stringify(calls.length === 1
      ? { access_token: 'token', expires_in: 7200 }
      : { errcode: 0 }), { status: 200 })
  }
  const adapter = new WeComAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'corp', secret: 'secret', agentId: 100 }, fetcher)
  await adapter.send('user1', 'hello')
  assert.match(calls[0].url, /qyapi\.weixin\.qq\.com\/cgi-bin\/gettoken/)
  assert.match(calls[1].url, /message\/send\?access_token=token/)
  assert.deepEqual(calls[1].body, {
    touser: 'user1', agentid: 100, msgtype: 'text', text: { content: 'hello' },
  })
})

test('WeChat CS drains every sync page before advancing the cursor', async () => {
  let page = 0
  const fetcher: typeof fetch = async input => {
    if (String(input).includes('/gettoken')) return new Response(JSON.stringify({ access_token: 'token', expires_in: 7200 }))
    page++
    const items = page === 1 ? [
      { msgid: 'm1', origin: 3, msgtype: 'text', external_userid: 'u1', text: { content: 'one' } },
      { msgid: 'm2', origin: 3, msgtype: 'text', external_userid: 'u2', text: { content: 'two' } },
    ] : [{ msgid: 'm3', origin: 3, msgtype: 'text', external_userid: 'u3', text: { content: 'three' } }]
    return new Response(JSON.stringify({ errcode: 0, msg_list: items, has_more: page === 1 ? 1 : 0, next_cursor: `cursor-${page}` }))
  }
  const adapter = new WeChatCSAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'corp', secret: 'secret' }, fetcher)
  const eventXml = '<xml><MsgType>event</MsgType><Event>kf_msg_or_event</Event><Token>event-token</Token><OpenKfId>kf1</OpenKfId></xml>'
  const encrypted = encryptMessage(eventXml, 'corp', key)
  const ts = nowSeconds()
  const query = new URLSearchParams({ msg_signature: signature('t', ts, 'nonce', encrypted), timestamp: ts, nonce: 'nonce' })
  const messages = await (adapter as any).parseMessages(`<xml><Encrypt>${encrypted}</Encrypt></xml>`, query)
  assert.deepEqual(messages.map((msg: UnifiedMessage) => msg.text), ['one', 'two', 'three'])
  assert.equal(page, 2)
  assert.equal((adapter as any).nextCursor(), 'cursor-2')
})

test('WeChat CS syncs callback events into text messages and sends through kf API', async () => {
  const calls: Array<{ url: string; body?: any }> = []
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    if (String(input).includes('/gettoken')) {
      return new Response(JSON.stringify({ access_token: 'token', expires_in: 7200 }), { status: 200 })
    }
    if (String(input).includes('/kf/sync_msg')) {
      return new Response(JSON.stringify({ errcode: 0, msg_list: [{
        msgid: 'm1', open_kfid: 'kf1', external_userid: 'customer1', send_time: 1,
        origin: 3, msgtype: 'text', text: { content: 'hello' },
      }] }), { status: 200 })
    }
    return new Response(JSON.stringify({ errcode: 0, msgid: 'sent1' }), { status: 200 })
  }
  const adapter = new WeChatCSAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'corp', secret: 'secret', openKfId: 'kf1' }, fetcher)
  const eventXml = '<xml><MsgType>event</MsgType><Event>kf_msg_or_event</Event><Token>event-token</Token><OpenKfId>kf1</OpenKfId></xml>'
  const encrypted = encryptMessage(eventXml, 'corp', key)
  const ts = nowSeconds()
  const query = new URLSearchParams({ msg_signature: signature('t', ts, 'nonce', encrypted), timestamp: ts, nonce: 'nonce' })
  const messages = await (adapter as any).parseMessage(`<xml><Encrypt>${encrypted}</Encrypt></xml>`, query)
  assert.equal(messages.text, 'hello')
  assert.equal(messages.chatId, 'customer1')
  const syncCall = calls.find(call => call.url.includes('/kf/sync_msg'))
  assert.ok(syncCall)
  assert.deepEqual(syncCall.body, { token: 'event-token', open_kfid: 'kf1', limit: 1000 })

  await adapter.send('customer1', 'reply')
  assert.match(calls.at(-1)!.url, /kf\/send_msg\?access_token=token/)
  assert.deepEqual(calls.at(-1)!.body, {
    touser: 'customer1', open_kfid: 'kf1', msgtype: 'text', text: { content: 'reply' },
  })
})

const IMAGE_BYTES = new Uint8Array([1, 2, 3, 4])
const AUDIO_BYTES = new Uint8Array([9, 8, 7])

function tokenResponse(): Response {
  return new Response(JSON.stringify({ access_token: 'token', expires_in: 7200 }), { status: 200 })
}

test('WeCom sendMedia uploads an image and sends it to the agent user', async () => {
  const calls: Array<{ url: string; body?: any }> = []
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    if (String(input).includes('/gettoken')) return tokenResponse()
    if (String(input).includes('/media/upload')) return new Response(JSON.stringify({ media_id: 'MID' }), { status: 200 })
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 })
  }
  const adapter = new WeComAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'corp', secret: 's', agentId: 100 }, fetcher)
  await adapter.sendMedia('user1', { kind: 'image', data: IMAGE_BYTES, mimeType: 'image/png' })
  assert.match(calls[1].url, /media\/upload\?access_token=token&type=image/)
  assert.deepEqual(calls[2].body, { touser: 'user1', agentid: 100, msgtype: 'image', image: { media_id: 'MID' } })
})

test('WeCom voice degrades to a file message because AMR cannot be transcoded', async () => {
  const calls: Array<{ url: string; body?: any }> = []
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    if (String(input).includes('/gettoken')) return tokenResponse()
    if (String(input).includes('/media/upload')) return new Response(JSON.stringify({ media_id: 'MID' }), { status: 200 })
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 })
  }
  const adapter = new WeComAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'corp', secret: 's', agentId: 100 }, fetcher)
  await adapter.sendMedia('user1', { kind: 'voice', data: AUDIO_BYTES, mimeType: 'audio/mpeg' })
  assert.match(calls[1].url, /type=file/)
  assert.deepEqual(calls[2].body, { touser: 'user1', agentid: 100, msgtype: 'file', file: { media_id: 'MID' } })
})

test('WeChat MP voice degrades to a file message', async () => {
  const calls: Array<{ url: string; body?: any }> = []
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    if (String(input).includes('/cgi-bin/token')) return tokenResponse()
    if (String(input).includes('/cgi-bin/media/upload')) return new Response(JSON.stringify({ media_id: 'MID' }), { status: 200 })
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 })
  }
  const adapter = new WeChatMPAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'appid', secret: 's' }, fetcher)
  await adapter.sendMedia('open1', { kind: 'voice', data: AUDIO_BYTES, mimeType: 'audio/mpeg' })
  assert.match(calls[1].url, /media\/upload\?access_token=token&type=file/)
  assert.deepEqual(calls[2].body, { touser: 'open1', msgtype: 'file', file: { media_id: 'MID' } })
})

test('WeChat CS voice degrades to a file message on the kf API', async () => {
  const calls: Array<{ url: string; body?: any }> = []
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    if (String(input).includes('/gettoken')) return tokenResponse()
    if (String(input).includes('/kf/media/upload')) return new Response(JSON.stringify({ media_id: 'MID' }), { status: 200 })
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 })
  }
  const adapter = new WeChatCSAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'corp', secret: 's', openKfId: 'kf1' }, fetcher)
  await adapter.sendMedia('customer1', { kind: 'voice', data: AUDIO_BYTES, mimeType: 'audio/mpeg' })
  assert.match(calls[1].url, /kf\/media\/upload\?access_token=token&type=file/)
  assert.deepEqual(calls[2].body, { touser: 'customer1', open_kfid: 'kf1', msgtype: 'file', file: { media_id: 'MID' } })
})

test('BaseAdapter acknowledges callbacks before slow handlers and deduplicates redelivery', async () => {
  const config = { token: 'token', encodingAESKey: aesKey, receiveId: 'corp', host: '127.0.0.1', port: 0, path: '/callback' }
  const adapter = new WeComAdapter(config)
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const handled: string[] = []
  let completed = 0
  await adapter.start(async msg => { handled.push(msg.messageId); await gate; completed++ })
  const addr = (adapter as any).server.address()
  const base = `http://127.0.0.1:${addr.port}/callback`
  const inner = '<xml><ToUserName>corp</ToUserName><FromUserName>user1</FromUserName><CreateTime>1</CreateTime><MsgType>text</MsgType><Content>hello</Content><MsgId>slow-1</MsgId></xml>'
  try {
    const encrypted = encryptMessage(inner, 'corp', key)
    const ts = nowSeconds()
    const post = async (nonce: string): Promise<Response> => fetch(
      `${base}?msg_signature=${signature('token', ts, nonce, encrypted)}&timestamp=${ts}&nonce=${nonce}`,
      { method: 'POST', body: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>` },
    )
    const started = Date.now()
    const first = await post('slow-1')
    assert.equal(await first.text(), 'success')
    assert.ok(Date.now() - started < 500, 'callback response must not wait for the LLM handler')
    assert.equal(completed, 0)
    const duplicate = await post('slow-2')
    assert.equal(await duplicate.text(), 'success')
    release()
    await waitFor(() => handled.length === 1, 'duplicate callback should be skipped')
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(handled, ['slow-1'])
  } finally {
    release()
    await adapter.stop()
  }
})

test('BaseAdapter handler failures are logged and do not become unhandled rejections', async () => {
  const config = { token: 'token', encodingAESKey: aesKey, receiveId: 'corp', host: '127.0.0.1', port: 0, path: '/callback' }
  const adapter = new WeComAdapter(config)
  const handled: string[] = []
  await adapter.start(async msg => {
    handled.push(msg.messageId)
    if (msg.messageId === 'fail-1') throw new Error('handler exploded')
  })
  const addr = (adapter as any).server.address()
  const base = `http://127.0.0.1:${addr.port}/callback`
  const originalError = console.error
  console.error = () => {}
  try {
    const post = async (id: string): Promise<void> => {
      const inner = `<xml><ToUserName>corp</ToUserName><FromUserName>user1</FromUserName><CreateTime>1</CreateTime><MsgType>text</MsgType><Content>hi</Content><MsgId>${id}</MsgId></xml>`
      const encrypted = encryptMessage(inner, 'corp', key)
      const ts = nowSeconds()
      const nonce = `nonce-${id}`
      const resp = await fetch(`${base}?msg_signature=${signature('token', ts, nonce, encrypted)}&timestamp=${ts}&nonce=${nonce}`, {
        method: 'POST', body: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
      })
      assert.equal(resp.status, 200)
    }
    await post('fail-1')
    await waitFor(() => handled.length === 1, 'failing handler should still be invoked')
    await post('ok-2')
    await waitFor(() => handled.length === 2, 'later callback should still be processed')
  } finally {
    console.error = originalError
    await adapter.stop()
  }
})

test('WeChat CS keeps collected messages and advances the cursor at the 100-page limit', async () => {
  let page = 0
  const fetcher: typeof fetch = async input => {
    if (String(input).includes('/gettoken')) return tokenResponse()
    page++
    return new Response(JSON.stringify({
      errcode: 0,
      msg_list: [{ msgid: `m${page}`, origin: 3, msgtype: 'text', external_userid: 'u1', text: { content: `p${page}` } }],
      has_more: 1, next_cursor: `cursor-${page}`,
    }))
  }
  const adapter = new WeChatCSAdapter({ token: 't', encodingAESKey: aesKey, receiveId: 'corp', secret: 'secret' }, fetcher)
  const eventXml = '<xml><MsgType>event</MsgType><Event>kf_msg_or_event</Event><Token>event-token</Token><OpenKfId>kf1</OpenKfId></xml>'
  const encrypted = encryptMessage(eventXml, 'corp', key)
  const ts = nowSeconds()
  const query = new URLSearchParams({ msg_signature: signature('t', ts, 'nonce', encrypted), timestamp: ts, nonce: 'nonce' })
  const originalError = console.error
  console.error = () => {}
  try {
    const messages = await (adapter as any).parseMessages(`<xml><Encrypt>${encrypted}</Encrypt></xml>`, query)
    assert.equal(page, 100)
    assert.equal(messages.length, 100)
    assert.equal(messages[99].text, 'p100')
    assert.equal((adapter as any).nextCursor(), 'cursor-100')
  } finally {
    console.error = originalError
  }
})

test('WeCom callbacks keep image and voice media', () => {
  const image = weComXmlToMessage('<xml><MsgType>image</MsgType><FromUserName>u1</FromUserName><PicUrl>https://example.test/p.png</PicUrl></xml>')
  assert.equal(image?.text, '')
  assert.equal(image?.media?.[0].kind, 'image')
  assert.equal(image?.media?.[0].url, 'https://example.test/p.png')
  const voice = weComXmlToMessage(
    '<xml><MsgType>voice</MsgType><FromUserName>u1</FromUserName><MediaId>MID</MediaId></xml>',
    'https://qyapi.weixin.qq.com/cgi-bin/media/get?media_id=MID',
  )
  assert.equal(voice?.media?.[0].kind, 'voice')
  assert.match(voice?.media?.[0].url ?? '', /media_id=MID/)
})

