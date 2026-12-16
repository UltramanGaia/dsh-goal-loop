import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { journalFile, loopDir, readJournal } from '../src/state.js'
import { traceAll, traceLoop } from '../src/trace.js'
import { harness } from '../testkit/harness.js'

/**
 * Write raw journal lines for a workspace.
 * @param {string} cwd - working directory.
 * @param {object[]} entries - entries to persist.
 * @returns {void}
 */
function seed(cwd, entries) {
  mkdirSync(loopDir(cwd), { recursive: true })
  writeFileSync(journalFile(cwd), `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`)
}

test('a finished loop replays into one closed iteration and a closed trajectory', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-trace-'))
  try {
    const run = harness(cwd)
    run.command('start "trace mission" --iterations 2 --next "first job" --accept "true"')
    run.goals.store.get(run.agent.id).phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()
    run.command('stop')

    const loopId = run.state().loopId
    const trace = traceLoop(readJournal(cwd).entries, loopId)

    assert.equal(trace.loopId, loopId)
    assert.equal(trace.mission, 'trace mission')
    assert.equal(trace.complete, true)
    assert.equal(trace.endReason, 'human-stop')
    // The verify escalates for the next objective before the human stops the loop.
    assert.deepEqual(trace.timeline, ['start', 'create', 'verify', 'awaiting-objective', 'stop'])
    assert.equal(trace.iterations.length, 1)
    assert.deepEqual(trace.iterations[0], {
      index: 1,
      goalId: trace.iterations[0].goalId,
      objective: 'first job',
      acceptance: { kind: 'command', command: 'true' },
      verification: 'pass',
      evidence: trace.iterations[0].evidence,
      closed: true,
    })
    assert.ok(trace.iterations[0].goalId.startsWith('goal-'))
    assert.equal(trace.iterations[0].evidence.exitCode, 0)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a loop that never closed replays as unfinished', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-trace-'))
  try {
    seed(cwd, [
      { at: 1, loopId: 'loop-open', kind: 'start', mission: 'never finished', maxIterations: 0, until: 0, goalId: 'goal-a' },
      { at: 2, loopId: 'loop-open', kind: 'create', goalId: 'goal-a', objective: 'work', acceptance: { kind: 'manual' } },
    ])

    const trace = traceLoop(readJournal(cwd).entries, 'loop-open')
    assert.equal(trace.complete, false)
    assert.equal(trace.endReason, 'unfinished')
    assert.equal(trace.endedAt, null)
    assert.equal(trace.iterations.length, 1)
    assert.equal(trace.iterations[0].closed, false, 'an iteration with no verify is still open')
    assert.equal(trace.iterations[0].verification, null)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a closed loop whose last iteration never verified is complete but shows the open iteration', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-trace-'))
  try {
    seed(cwd, [
      { at: 1, loopId: 'loop-a', kind: 'start', mission: 'm' },
      { at: 2, loopId: 'loop-a', kind: 'create', goalId: 'g1', objective: 'one' },
      { at: 3, loopId: 'loop-a', kind: 'verify', result: 'pass' },
      { at: 4, loopId: 'loop-a', kind: 'create', goalId: 'g2', objective: 'two' },
      { at: 5, loopId: 'loop-a', kind: 'stop', reasonCode: 'human-stop' },
    ])

    const trace = traceLoop(readJournal(cwd).entries, 'loop-a')
    assert.equal(trace.complete, true)
    assert.deepEqual(trace.iterations.map(iteration => [iteration.objective, iteration.closed]), [['one', true], ['two', false]])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('two interleaved loops replay independently in file order', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-trace-'))
  try {
    seed(cwd, [
      { at: 1, loopId: 'loop-a', kind: 'start', mission: 'A' },
      { at: 2, loopId: 'loop-b', kind: 'start', mission: 'B' },
      { at: 3, loopId: 'loop-a', kind: 'create', goalId: 'ga', objective: 'a1' },
      { at: 4, loopId: 'loop-b', kind: 'create', goalId: 'gb', objective: 'b1' },
      { at: 5, loopId: 'loop-a', kind: 'verify', result: 'pass' },
      { at: 6, loopId: 'loop-b', kind: 'stop', reasonCode: 'human-stop' },
    ])

    const traces = traceAll(readJournal(cwd).entries)
    assert.deepEqual(traces.map(trace => trace.loopId), ['loop-a', 'loop-b'])

    const [first, second] = traces
    assert.deepEqual(first.timeline, ['start', 'create', 'verify'])
    assert.equal(first.complete, false)
    assert.deepEqual(second.timeline, ['start', 'create', 'stop'])
    assert.equal(second.complete, true)
    assert.equal(first.mission, 'A')
    assert.equal(second.mission, 'B')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a verify without a matching create leaves the trajectory honest', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-trace-'))
  try {
    seed(cwd, [
      { at: 1, loopId: 'loop-x', kind: 'start', mission: 'x' },
      { at: 2, loopId: 'loop-x', kind: 'verify', result: 'pass' },
      { at: 3, loopId: 'loop-x', kind: 'stop', reasonCode: 'human-stop' },
    ])

    const trace = traceLoop(readJournal(cwd).entries, 'loop-x')
    assert.deepEqual(trace.timeline, ['start', 'verify', 'stop'])
    assert.deepEqual(trace.iterations, [], 'an orphan verify must not invent an iteration')
    assert.equal(trace.complete, true)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('legacy lines without a loopId replay as their own group and never leak into a real loop', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-trace-'))
  try {
    seed(cwd, [
      { at: 1, kind: 'start', mission: 'old' },
      { at: 2, loopId: 'loop-a', kind: 'start', mission: 'new' },
      { at: 3, kind: 'stop', reasonCode: 'human-stop' },
    ])

    const traces = traceAll(readJournal(cwd).entries)
    assert.deepEqual(traces.map(trace => trace.loopId), [null, 'loop-a'])
    assert.equal(traces[0].mission, 'old')
    assert.equal(traces[0].complete, true)
    assert.equal(traces[1].mission, 'new')
    assert.equal(traces[1].complete, false, 'the real loop did not get the legacy stop')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
