import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { appendJournal, journalFile, StateError } from '../src/state.js'
import { harness } from '../testkit/harness.js'

/**
 * Read one workspace's journal as parsed entries.
 * @param {string} cwd - working directory.
 * @returns {object[]} entries in append order.
 */
function readJournal(cwd) {
  return readFileSync(journalFile(cwd), 'utf8')
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line))
}

test('a journal entry without a loopId is refused', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    assert.throws(() => appendJournal(cwd, { kind: 'start' }), StateError)
    assert.throws(() => appendJournal(cwd, { loopId: '', kind: 'start' }), StateError)
    assert.throws(() => appendJournal(cwd, { loopId: 42, kind: 'start' }), StateError)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('entries written with a loopId keep it verbatim', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    appendJournal(cwd, { loopId: 'loop-a', kind: 'start' })
    appendJournal(cwd, { loopId: 'loop-b', kind: 'start' })
    const entries = readJournal(cwd)
    assert.deepEqual(entries.map(entry => entry.loopId), ['loop-a', 'loop-b'])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('start, create, verify, and stop all record the owning loop', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    const run = harness(cwd)
    run.command('start "mission" --iterations 2 --next "work" --accept "true"')
    run.goals.store.get(run.agent.id).phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()
    run.command('stop')

    const entries = readJournal(cwd)
    const loopId = run.state().loopId
    const kinds = new Set(entries.map(entry => entry.kind))
    for (const kind of ['start', 'create', 'verify', 'stop']) {
      assert.ok(kinds.has(kind), `journal is missing a ${kind} entry`)
    }
    for (const entry of entries) {
      assert.equal(entry.loopId, loopId, `${entry.kind} entry lost its loop identity`)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('two loops in one workspace stay separable by loopId', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    const run = harness(cwd)
    run.command('start "first mission" --iterations 2 --next "one" --accept "true"')
    const firstLoop = run.state().loopId
    run.command('stop')

    run.command('start "second mission" --iterations 2 --next "two" --accept "true"')
    const secondLoop = run.state().loopId
    assert.notEqual(firstLoop, secondLoop)

    const entries = readJournal(cwd)
    const first = entries.filter(entry => entry.loopId === firstLoop)
    const second = entries.filter(entry => entry.loopId === secondLoop)
    assert.ok(first.length > 0)
    assert.ok(second.length > 0)
    assert.equal(first.length + second.length, entries.length, 'every line belongs to exactly one loop')
    assert.equal(first[0].mission, 'first mission')
    assert.equal(second[0].mission, 'second mission')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
