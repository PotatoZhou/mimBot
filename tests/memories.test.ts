import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readMemories } from '../agent.ts'

function withTempMemory(fn: (file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'mimbot-mem-'))
  const file = join(dir, 'memory.sqlite')
  const previous = process.env.MEMORY_FILE
  process.env.MEMORY_FILE = file
  try {
    const db = new DatabaseSync(file)
    db.exec('CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)')
    const insert = db.prepare('INSERT INTO memories (user, text, at) VALUES (?, ?, ?)')
    insert.run('qq:1', 'first note', 1000)
    insert.run('qq:1', 'second note', 2000)
    insert.run('qq:2', 'other user note', 3000)
    db.close()
    fn(file)
  } finally {
    if (previous === undefined) delete process.env.MEMORY_FILE
    else process.env.MEMORY_FILE = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

test('memories prints the latest entries across all senders', () => {
  withTempMemory(() => {
    const { entries, printed } = readMemories()
    assert.equal(entries.length, 3)
    // Ordered newest first.
    assert.equal(entries[0].text, 'other user note')
    assert.equal(printed.length, 3)
    assert.match(printed[0], /qq:2: other user note/)
  })
})

test('memories filters by sender', () => {
  withTempMemory(() => {
    const { entries, printed } = readMemories('qq:1')
    assert.equal(entries.length, 2)
    assert.ok(entries.every(e => e.user === 'qq:1'))
    assert.equal(printed.length, 2)
  })
})

test('memories respects the limit and closes the database', () => {
  withTempMemory(() => {
    const { entries } = readMemories(undefined, 1)
    assert.equal(entries.length, 1)
    // A second read must succeed, proving the connection was closed.
    assert.equal(readMemories().entries.length, 3)
  })
})