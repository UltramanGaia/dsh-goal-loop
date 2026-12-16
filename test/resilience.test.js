import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { appendJournal, journalFile, readJournal } from '../src/state.js'
import { replayLoop, traceAll } from '../src/trace.js'
import { harness } from '../testkit/harness.js'

/**
 * Drive one real cycle so the journal contains entries a real loop wrote.
 * @param {string} cwd - working directory.
 * @returns {Promise<string>} the loop id.
 */
async function runCycle(cwd) {
  const run = harness(cwd)
  run.command('start "resilience mission" --iterations 2 --next "first job" --accept "true"')
  run.goals.store.get(run.agent.id).phase = 'complete'
  run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
  await run.settle()
  run.command('stop')
  return run.state().loopId
}

test('a corrupted journal still replays prior iterations and keeps the next record intact', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-resilience-'))
  try {
    const loopId = await runCycle(cwd)
    const clean = readJournal(cwd)
    assert.equal(clean.damaged, 0)
    const writtenKinds = clean.entries.map(entry => entry.kind)

    // A crash left a half-written record with no trailing newline.
    appendFileSync(journalFile(cwd), `{"loopId":"${loopId}","kind":"cre`)
    // A later real write must not be merged into that fragment.
    appendJournal(cwd, { loopId, kind: 'update', fields: ['mission'] })
    // History from before loopId existed, plus a line that is valid JSON but not a record.
    appendFileSync(journalFile(cwd), '{"kind":"start","mission":"legacy"}\n')
    appendFileSync(journalFile(cwd), '42\n')

    const journal = readJournal(cwd)
    assert.equal(journal.damaged, 2, 'the truncated line and the scalar count as damage')
    assert.deepEqual(
      journal.entries.map(entry => entry.kind),
      [...writtenKinds, 'update', 'start'],
      'every valid record survives in file order',
    )

    // Replay the real loop through the replay path, not through raw parsing.
    const trace = replayLoop(cwd, loopId)
    assert.equal(trace.complete, true)
    assert.equal(trace.endReason, 'human-stop')
    assert.deepEqual(trace.timeline, [...writtenKinds, 'update'], 'the record after the damage is not swallowed')
    assert.equal(trace.iterations.length, 1)
    assert.equal(trace.iterations[0].objective, 'first job')
    assert.equal(trace.iterations[0].closed, true)
    assert.equal(trace.iterations[0].verification, 'pass')

    // The legacy line groups on its own and never joins the real loop.
    const traces = traceAll(journal.entries)
    assert.deepEqual(traces.map(candidate => candidate.loopId), [loopId, null])
    assert.deepEqual(traces[1].timeline, ['start'])
    assert.equal(traces[1].mission, 'legacy')
    assert.equal(traces[1].complete, false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('an unparseable region repeated at the tail is counted once per line and never throws', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-resilience-'))
  try {
    const loopId = await runCycle(cwd)
    appendFileSync(journalFile(cwd), '{}\n{"loopId":\nnot json at all\n')
    appendFileSync(journalFile(cwd), '')
    appendJournal(cwd, { loopId, kind: 'resume', goalId: 'g' })

    const journal = readJournal(cwd)
    assert.equal(journal.damaged, 2, 'an empty object is a record; only the two broken lines count')
    assert.equal(journal.entries.at(-1).kind, 'resume')

    const trace = replayLoop(cwd, loopId)
    assert.equal(trace.complete, true)
    assert.ok(trace.timeline.includes('resume'), 'a record written after damage still reaches replay')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('replaying a workspace whose journal vanished reports an empty trajectory instead of throwing', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-resilience-'))
  try {
    assert.deepEqual(readJournal(cwd), { entries: [], damaged: 0 })
    const trace = replayLoop(cwd, 'loop-missing')
    assert.equal(trace.loopId, 'loop-missing')
    assert.equal(trace.complete, false)
    assert.equal(trace.endReason, 'unfinished')
    assert.deepEqual(trace.iterations, [])
    assert.deepEqual(trace.timeline, [])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
