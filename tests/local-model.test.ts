import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as localModel from '../agent.ts'
test('detectOllama reports the platform install hint when missing', async () => {
  const detection = await localModel.detectOllama()
  if (!detection.ok) {
    assert.ok(detection.installHint.length > 0)
    assert.match(detection.installHint, /ollama|Ollama/)
  } else {
    assert.ok(detection.version!.length > 0)
  }
})

test('listLocalModels parses /api/tags', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    models: [{ name: 'qwen2.5:1.5b' }, { name: 'llama3.2:3b' }],
  }), { status: 200 }))
  const models = await localModel.listLocalModels('http://fixture.test')
  assert.deepEqual(models, ['qwen2.5:1.5b', 'llama3.2:3b'])
})

test('verifyEndpoint checks the OpenAI-compatible /v1 endpoint', async t => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url === 'http://fixture.test/v1/models') return new Response('[]', { status: 200 })
    throw new Error('connection refused')
  })
  assert.equal(await localModel.verifyEndpoint('http://fixture.test/v1'), true)
  assert.equal(await localModel.verifyEndpoint('http://down.test/v1'), false)
})

test('updateEnvFile merges into .env and sets process.env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mimbot-env-'))
  const envPath = join(dir, '.env')
  try {
    await localModel.updateEnvFile({ LLM_BASE_URL: 'http://localhost:11434/v1', PLATFORM: 'qq' }, envPath)
    await localModel.updateEnvFile({ LLM_MODEL: 'qwen2.5:1.5b' }, envPath)
    const text = await readFile(envPath, 'utf8')
    const lines = text.split('\n').filter(Boolean)
    assert.ok(lines.includes('LLM_BASE_URL=http://localhost:11434/v1'))
    assert.ok(lines.includes('LLM_MODEL=qwen2.5:1.5b'))
    assert.ok(lines.includes('PLATFORM=qq'))
    assert.equal(process.env.LLM_MODEL, 'qwen2.5:1.5b')
    assert.equal(lines.filter(line => line.startsWith('LLM_BASE_URL=')).length, 1)
  } finally {
    delete process.env.LLM_MODEL
    await rm(dir, { recursive: true, force: true })
  }
})

test('configureLocalModel prints install guidance without Ollama', async t => {
  const detection = await localModel.detectOllama()
  if (detection.ok) return t.skip('Ollama is installed on this host')
  const printed: string[] = []
  const outcome = await localModel.configureLocalModel({
    print: text => printed.push(text),
    ask: async () => { throw new Error('should not ask') },
  })
  assert.equal(outcome, 'no-ollama')
  assert.match(printed.join('\n'), /not installed|Install it/)
})

test('configureLocalModel with a preset model skips the question', async t => {
  const detection = await localModel.detectOllama()
  if (!detection.ok) return t.skip('Ollama is not installed on this host')
  const models = await localModel.listLocalModels().catch((): string[] => [])
  if (!models.includes('qwen2.5:1.5b')) return t.skip('preset model is not installed locally')
  const dir = await mkdtemp(join(tmpdir(), 'mimbot-preset-'))
  const envPath = join(dir, '.env')
  const oldModel = process.env.LLM_MODEL
  const oldBase = process.env.LLM_BASE_URL
  const oldKey = process.env.LLM_API_KEY
  const printed: string[] = []
  try {
    const outcome = await localModel.configureLocalModel({
      print: text => printed.push(text),
      ask: async () => { throw new Error('preset model must not ask') },
    }, 'qwen2.5:1.5b', envPath)
    assert.equal(outcome, 'configured')
    assert.equal(process.env.LLM_MODEL, 'qwen2.5:1.5b')
    assert.equal(process.env.LLM_BASE_URL, localModel.OLLAMA_OPENAI_BASE)
    assert.match(await readFile(envPath, 'utf8'), /LLM_MODEL=qwen2\.5:1\.5b/)
    assert.match(printed.join('\n'), /Local model ready/)
  } finally {
    if (oldModel === undefined) delete process.env.LLM_MODEL
    else process.env.LLM_MODEL = oldModel
    if (oldBase === undefined) delete process.env.LLM_BASE_URL
    else process.env.LLM_BASE_URL = oldBase
    if (oldKey === undefined) delete process.env.LLM_API_KEY
    else process.env.LLM_API_KEY = oldKey
    await rm(dir, { recursive: true, force: true })
  }
})

test('pullModel rejects model names that could reach a shell', async () => {
  await assert.rejects(localModel.pullModel('qwen&calc'), /Invalid model name/)
  await assert.rejects(localModel.pullModel('qwen;calc'), /Invalid model name/)
})

test('installHintFor covers the supported platforms', () => {
  assert.match(localModel.installHintFor('win32'), /winget/)
  assert.match(localModel.installHintFor('darwin'), /brew/)
  assert.match(localModel.installHintFor('linux'), /ollama\.com/)
})

test('configureLocalModel closes console-style IO when finished', async () => {
  let closed = 0
  const io: localModel.SimpleIo = {
    print: () => {},
    ask: async () => { throw new Error('should not ask') },
    close: () => { closed++ },
  }
  const outcome = await localModel.configureLocalModel(io, 'invalid&name', join(tmpdir(), 'mimbot-never-written.env'))
  assert.ok(outcome === 'aborted' || outcome === 'no-ollama')
  assert.equal(closed, 1)
})

test('recommended models cover the tool-calling requirement', () => {
  assert.ok(localModel.RECOMMENDED_MODELS.length >= 2)
  for (const model of localModel.RECOMMENDED_MODELS) {
    assert.match(model, /^(qwen2\.5|llama3\.2):/)
  }
})
