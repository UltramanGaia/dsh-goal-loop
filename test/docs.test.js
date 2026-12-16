import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { appendJournal, journalFile, loopDir, readJournal } from '../src/state.js'
import { harness } from '../testkit/harness.js'

const START = '<!-- goal-loop:journal-contract:start -->'
const END = '<!-- goal-loop:journal-contract:end -->'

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
