import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readMemories } from '../agent.ts'

function withTempMemory(fn: (file: string) => void, seed = true): void {
  const dir = mkdtempSync(join(tmpdir(), 'mimbot-mem-'))
  const file = join(dir, 'memory.sqlite')
  const previous = process.env.MEMORY_FILE
  process.env.MEMORY_FILE = file
  try {
    if (seed) {
      const db = new DatabaseSync(file)
      db.exec('CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)')
      const insert = db.prepare('INSERT INTO memories (user, text, at) VALUES (?, ?, ?)')
      insert.run('qq:1', 'first note', 1000)
      insert.run('qq:1', 'second note', 2000)
      insert.run('qq:2', 'other user note', 3000)
      insert.run('wecom:qq:1', 'same sender id on another platform', 4000)
      db.close()
    }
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
    assert.equal(entries.length, 4)
    assert.equal(entries[0].text, 'same sender id on another platform')
    assert.equal(printed.length, 4)
    assert.match(printed[0], /wecom:qq:1: same sender id on another platform/)
  })
})

test('memories filters by full platform:senderId key', () => {
  withTempMemory(() => {
    const { entries, printed } = readMemories('qq:1')
    assert.equal(entries.length, 2)
    assert.ok(entries.every(entry => entry.user === 'qq:1'))
    assert.equal(printed.length, 2)
  })
})

test('memories filters by sender id without matching other prefixes', () => {
  withTempMemory(() => {
    const { entries } = readMemories('1')
    assert.equal(entries.length, 3)
    assert.ok(entries.every(entry => entry.user.endsWith(':1')))
    assert.ok(entries.every(entry => entry.user !== 'qq:2'))
  })
})

test('memories does not treat sender as a SQL LIKE pattern', () => {
  withTempMemory(() => {
    assert.deepEqual(readMemories('%').entries, [])
    assert.deepEqual(readMemories('_').entries, [])
  })
})

test('memories respects the limit and closes the database', () => {
  withTempMemory(() => {
    const { entries } = readMemories(undefined, 1)
    assert.equal(entries.length, 1)
    assert.equal(readMemories().entries.length, 4)
  })
})

test('memories returns no entries without creating a missing database file', () => {
  withTempMemory(file => {
    assert.equal(existsSync(file), false)
    assert.deepEqual(readMemories(), { entries: [], printed: [] })
    assert.equal(existsSync(file), false)
  }, false)
})

test('memories returns no entries when the table is missing', () => {
  withTempMemory(file => {
    const db = new DatabaseSync(file)
    db.close()
    assert.deepEqual(readMemories(), { entries: [], printed: [] })
  }, false)
})
