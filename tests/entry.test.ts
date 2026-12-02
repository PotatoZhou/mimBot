import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadAdapter } from '../agent.ts'

const aesKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

test('loadAdapter builds each platform from environment configuration', async () => {
  const values: Record<string, string> = {
    QQ_ACCESS_TOKEN: 'q',
    WECOM_CORP_ID: 'wc', WECOM_SECRET: 'ws', WECOM_AGENT_ID: '100', WECOM_CALLBACK_TOKEN: 'wt', WECOM_AES_KEY: aesKey,
    WECHAT_MP_APP_ID: 'mp', WECHAT_MP_SECRET: 'mps', WECHAT_MP_CALLBACK_TOKEN: 'mpt', WECHAT_MP_AES_KEY: aesKey,
    WECHAT_CS_CORP_ID: 'cs', WECHAT_CS_SECRET: 'css', WECHAT_CS_OPEN_KF_ID: 'kf', WECHAT_CS_CALLBACK_TOKEN: 'cst', WECHAT_CS_AES_KEY: aesKey,
  }
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  try {
    for (const platform of ['qq', 'wechat_mp', 'wechat_cs', 'wecom'] as const) {
      const adapter = await loadAdapter(platform)
      assert.equal(adapter.platform, platform)
      await adapter.stop()
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('loadAdapter reports missing credentials and unknown platforms', async () => {
  const old = process.env.QQ_ACCESS_TOKEN
  delete process.env.QQ_ACCESS_TOKEN
  try {
    await assert.rejects(loadAdapter('qq'), /QQ_ACCESS_TOKEN/)
    await assert.rejects(loadAdapter('not-a-platform' as any), /Unknown platform/)
  } finally {
    if (old !== undefined) process.env.QQ_ACCESS_TOKEN = old
  }
})

test('agent.ts --help runs without credentials', () => {
  const file = fileURLToPath(new URL('../agent.ts', import.meta.url))
  const output = execFileSync(process.execPath, ['--experimental-strip-types', file, '--help'], { encoding: 'utf8' })
  assert.match(output, /single-file IM agent/)
  assert.match(output, /PLATFORM/)
  assert.match(output, /QQ_ACCESS_TOKEN/)
  assert.match(output, /LLM_TIMEOUT_MS/)
  assert.match(output, /IMAGE_MODEL/)
  assert.match(output, /TTS_MODEL/)
  assert.match(output, /pull-model \[model\]/)
})

test('pull-model without a model argument fails fast on non-TTY input', () => {
  const file = fileURLToPath(new URL('../agent.ts', import.meta.url))
  let stderr = ''
  try {
    execFileSync(process.execPath, ['--experimental-strip-types', file, 'pull-model'], {
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    })
    assert.fail('expected non-zero exit')
  } catch (err: any) {
    stderr = err.stderr ?? ''
    assert.notEqual(err.status, 0)
  }
  assert.match(stderr, /pull-model needs an interactive terminal/)
})
