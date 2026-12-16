import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { appendJournal, journalFile, loopDir, readJournal, StateError } from '../src/state.js'
import { harness } from '../testkit/harness.js'

/**
 * Read one workspace's journal as parsed entries.
 * @param {string} cwd - working directory.
 * @returns {object[]} entries in append order.
 */
function seed(cwd, ...lines) {
  mkdirSync(loopDir(cwd), { recursive: true })
  writeFileSync(journalFile(cwd), `${lines.join('\n')}\n`)
}

function readAll(cwd) {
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
    const entries = readAll(cwd)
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

    const entries = readAll(cwd)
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

    const entries = readAll(cwd)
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

test('a missing or empty journal reads as empty, not as an error', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    assert.deepEqual(readJournal(cwd), { entries: [], damaged: 0 })
    seed(cwd)
    assert.deepEqual(readJournal(cwd), { entries: [], damaged: 0 })
    seed(cwd, '', ' ', '')
    assert.deepEqual(readJournal(cwd), { entries: [], damaged: 0 }, 'blank lines are not damage')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('damaged lines are skipped and counted without hiding the rest', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    seed(cwd,
      '{"loopId":"loop-a","kind":"start"}',
      '{"loopId":"loop-a","kind":"create"',
      '42',
      'null',
      '[]',
      '',
      '{"loopId":"loop-b","kind":"verify"}')
    const journal = readJournal(cwd)
    assert.equal(journal.damaged, 4)
    assert.deepEqual(journal.entries.map(entry => entry.kind), ['start', 'verify'])
    assert.deepEqual(journal.entries.map(entry => entry.loopId), ['loop-a', 'loop-b'])
    assert.equal(journal.entries.length + journal.damaged, 6, 'every non-blank line is accounted for')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('legacy records without a loopId are kept and marked unattributed', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    seed(cwd,
      '{"kind":"start","mission":"old"}',
      '{"loopId":"","kind":"create"}',
      '{"loopId":"loop-new","kind":"verify"}')

    const journal = readJournal(cwd)
    assert.equal(journal.damaged, 0, 'a record from before loopId existed is not damage')
    assert.deepEqual(journal.entries.map(entry => entry.loopId), [null, null, 'loop-new'])
    assert.equal(journal.entries[0].mission, 'old')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('interleaved loops read back in write order', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    const writes = [
      { loopId: 'loop-a', kind: 'start' },
      { loopId: 'loop-b', kind: 'start' },
      { loopId: 'loop-a', kind: 'create' },
      { loopId: 'loop-b', kind: 'verify' },
      { loopId: 'loop-a', kind: 'verify' },
    ]
    for (const entry of writes) appendJournal(cwd, entry)

    const journal = readJournal(cwd)
    assert.deepEqual(
      journal.entries.map(entry => `${entry.loopId}:${entry.kind}`),
      ['loop-a:start', 'loop-b:start', 'loop-a:create', 'loop-b:verify', 'loop-a:verify'],
    )
    assert.deepEqual(
      journal.entries.filter(entry => entry.loopId === 'loop-a').map(entry => entry.kind),
      ['start', 'create', 'verify'],
    )
    assert.deepEqual(
      journal.entries.filter(entry => entry.loopId === 'loop-b').map(entry => entry.kind),
      ['start', 'verify'],
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a truncated tail line cannot break a later append', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    appendJournal(cwd, { loopId: 'loop-a', kind: 'start' })
    appendFileSync(journalFile(cwd), '{"loopId":"loop-a","kind":"crea')
    appendJournal(cwd, { loopId: 'loop-a', kind: 'verify' })

    const journal = readJournal(cwd)
    assert.equal(journal.damaged, 1)
    assert.deepEqual(journal.entries.map(entry => entry.kind), ['start', 'verify'])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the journal command reports damage instead of crashing', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-journal-'))
  try {
    const run = harness(cwd)
    run.command('start "mission" --iterations 2 --next "work" --accept "true"')
    appendFileSync(journalFile(cwd), '{not json\n')

    const output = await run.command('journal 20')
    assert.equal(output.kind, 'success')
    assert.match(output.text, /已跳过/)
    assert.match(output.text, /start/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
