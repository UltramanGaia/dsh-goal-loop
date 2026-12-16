import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { appendJournal, journalFile, loopDir, readJournal } from '../src/state.js'
import { traceAll, traceLoop } from '../src/trace.js'
import { harness } from '../testkit/harness.js'

const START = '<!-- goal-loop:journal-contract:start -->'
const END = '<!-- goal-loop:journal-contract:end -->'
const TRACE_START = '<!-- goal-loop:trace-contract:start -->'
const TRACE_END = '<!-- goal-loop:trace-contract:end -->'

/**
 * Read the documented journal contract out of the README.
 * @returns {{contract: object, required: string[], optional: string[], region: string}} parsed documentation.
 */
function readDocumentedContract() {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const from = readme.indexOf(START)
  const to = readme.indexOf(END)
  assert.ok(from >= 0 && to > from, 'README must keep the journal contract markers')
  const region = readme.slice(from + START.length, to)

  const json = /```json\n([\s\S]*?)```/u.exec(region)
  assert.ok(json !== null, 'the journal section must contain a json contract block')
  const contract = JSON.parse(json[1])

  const rows = [...region.matchAll(/^\|\s*`([A-Za-z][A-Za-z0-9]*)`\s*\|/gmu)].map(match => match[1])
  return {
    contract,
    required: rows.slice(0, contract.fields.length),
    optional: rows.slice(contract.fields.length),
    region,
  }
}

/**
 * Produce one full cycle so the journal contains start/create/verify/stop.
 * @param {string} cwd - working directory.
 * @returns {Promise<object[]>} the written entries.
 */
async function runCycle(cwd) {
  const run = harness(cwd)
  run.command('start "docs" --iterations 2 --next "work" --accept "true"')
  run.goals.store.get(run.agent.id).phase = 'complete'
  run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
  await run.settle()
  run.command('stop')
  return readJournal(cwd).entries
}


/**
 * Read the documented replay contract out of the README.
 * @returns {object} the contract block.
 */
function readTraceContract() {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const from = readme.indexOf(TRACE_START)
  const to = readme.indexOf(TRACE_END)
  assert.ok(from >= 0 && to > from, 'README must keep the trace contract markers')
  const json = /```json\n([\s\S]*?)```/u.exec(readme.slice(from + TRACE_START.length, to))
  assert.ok(json !== null, 'the trace section must contain a json contract block')
  return JSON.parse(json[1])
}

/**
 * A scripted journal: one finished loop, one abandoned loop, one legacy group.
 * @returns {object[]} entries in file order.
 */
function scriptedEntries() {
  return [
    { at: 1, loopId: 'loop-done', kind: 'start', mission: 'finish', maxIterations: 0, until: 0, goalId: 'g1' },
    { at: 2, loopId: 'loop-done', kind: 'create', goalId: 'g1', objective: 'one', acceptance: { kind: 'command', command: 'true' } },
    { at: 3, loopId: 'loop-done', kind: 'verify', result: 'pass', evidence: { exitCode: 0 } },
    { at: 4, loopId: 'loop-done', kind: 'stop', reasonCode: 'human-stop' },
    { at: 5, loopId: 'loop-open', kind: 'start', mission: 'abandoned', maxIterations: 0, until: 0, goalId: 'g2' },
    { at: 6, loopId: 'loop-open', kind: 'create', goalId: 'g2', objective: 'two', acceptance: { kind: 'manual' } },
    { at: 7, kind: 'start', mission: 'legacy' },
  ]
}

test('the documented field tables and the json contract agree', () => {
  const { contract, required, optional } = readDocumentedContract()
  assert.deepEqual(required, contract.fields, 'the required-field table must match the contract')
  assert.deepEqual(optional, contract.optionalFields, 'the optional-field table must match the contract')
  assert.equal(new Set([...required, ...optional]).size, required.length + optional.length, 'no field is documented twice')
})

test('every documented field is written, and no written field is undocumented', async () => {
  const { contract } = readDocumentedContract()
  const allowed = new Set([...contract.fields, ...contract.optionalFields])
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-docs-'))
  try {
    const entries = await runCycle(cwd)
    assert.ok(entries.length > 0, 'the cycle must produce entries')

    const observed = new Set()
    for (const entry of entries) {
      for (const key of Object.keys(entry)) {
        observed.add(key)
        assert.ok(allowed.has(key), `journal writes "${key}", which the README does not document`)
      }
      for (const field of contract.fields) {
        assert.ok(field in entry, `entry "${entry.kind}" is missing the required field "${field}"`)
      }
    }
    for (const field of contract.fields) {
      assert.ok(observed.has(field), `the README documents "${field}" but no entry ever writes it`)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('every kind the cycle produces is one the README lists', async () => {
  const { contract } = readDocumentedContract()
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-docs-'))
  try {
    const entries = await runCycle(cwd)
    const kinds = new Set(entries.map(entry => entry.kind))
    for (const kind of ['start', 'create', 'verify', 'stop']) assert.ok(kinds.has(kind), `cycle is missing "${kind}"`)
    for (const kind of kinds) assert.ok(contract.kinds.includes(kind), `journal writes kind "${kind}", undocumented`)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the documented failure behaviour is the behaviour the reader has', () => {
  const { contract } = readDocumentedContract()
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-docs-'))
  try {
    mkdirSync(loopDir(cwd), { recursive: true })
    writeFileSync(journalFile(cwd), [
      '{"loopId":"loop-a","kind":"start"}',
      '{broken',
      '{"kind":"start","mission":"legacy"}',
      '{"loopId":"loop-b","kind":"verify"}',
    ].join('\n'))

    const journal = readJournal(cwd)

    if (contract.damagedLines === 'skip-and-count') {
      assert.equal(journal.damaged, 1, 'one broken line must be skipped and counted')
      assert.deepEqual(journal.entries.map(entry => entry.kind), ['start', 'start', 'verify'])
    }

    if ('legacyLoopId' in contract) {
      assert.equal(journal.entries[1].loopId, contract.legacyLoopId, 'legacy attribution must match the document')
      assert.equal(journal.entries[1].mission, 'legacy', 'a legacy record keeps its content')
    }

    if (contract.order === 'file-order') {
      assert.deepEqual(journal.entries.map(entry => entry.loopId), ['loop-a', null, 'loop-b'])
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the documented append repair keeps a truncated tail from eating the next record', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-docs-'))
  try {
    appendJournal(cwd, { loopId: 'loop-a', kind: 'start' })
    writeFileSync(journalFile(cwd), `${readFileSync(journalFile(cwd), 'utf8')}{"loopId":"loop-a","kind":"cre`)
    appendJournal(cwd, { loopId: 'loop-a', kind: 'verify' })

    const journal = readJournal(cwd)
    assert.equal(journal.damaged, 1)
    assert.deepEqual(journal.entries.map(entry => entry.kind), ['start', 'verify'])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the documented trace shape is the shape traceLoop returns', () => {
  const contract = readTraceContract()
  const [finished] = traceAll(scriptedEntries())
  assert.deepEqual(Object.keys(finished).sort(), [...contract.traceFields].sort())
  for (const iteration of finished.iterations) {
    assert.deepEqual(Object.keys(iteration).sort(), [...contract.iterationFields].sort())
  }
})

test('the documented unfinished rule is the rule the replay applies', () => {
  const contract = readTraceContract()
  const traces = traceAll(scriptedEntries())
  const abandoned = traces.find(trace => trace.loopId === 'loop-open')
  assert.equal(abandoned.complete, false)
  assert.equal(abandoned.endReason, contract.unfinishedEndReason)
  assert.equal(abandoned.iterations[0].closed, false)

  const finished = traces.find(trace => trace.loopId === 'loop-done')
  assert.equal(finished.complete, true)
})

test('every documented closing kind really closes a loop', () => {
  const contract = readTraceContract()
  for (const kind of contract.closingKinds) {
    const entries = [
      { at: 1, loopId: `loop-${kind}`, kind: 'start', mission: kind },
      { at: 2, loopId: `loop-${kind}`, kind: 'create', goalId: 'g', objective: 'x' },
      { at: 3, loopId: `loop-${kind}`, kind },
    ]
    const trace = traceLoop(entries, `loop-${kind}`)
    assert.equal(trace.complete, true, `"${kind}" must be a closing kind`)
    assert.notEqual(trace.endReason, contract.unfinishedEndReason)
  }
})

test('legacy lines form their documented own group and never join a loop', () => {
  const contract = readTraceContract()
  const traces = traceAll(scriptedEntries())
  const legacy = traces.find(trace => trace.loopId === contract.legacyLoopId)
  assert.ok(legacy !== undefined, 'legacy lines must form their own group')
  assert.equal(legacy.mission, 'legacy')
  assert.equal(legacy.complete, false)

  for (const trace of traces.filter(candidate => candidate.loopId !== contract.legacyLoopId)) {
    assert.ok(!trace.timeline.includes('legacy'), 'a real loop must not absorb legacy lines')
    assert.notEqual(trace.mission, 'legacy')
  }
})
