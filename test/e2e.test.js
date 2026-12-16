import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { journalFile, readJournal, stateFile } from '../src/state.js'
import { replayLoop, traceAll } from '../src/trace.js'

const DRIVER = new URL('../testkit/cycle-driver.js', import.meta.url).pathname

/**
 * Run one cycle in a separate process.
 * @param {string} cwd - workspace the driver writes into.
 * @param {'full'|'abandoned'} mode - which cycle to drive.
 * @returns {{loopId: string, status: string}} the driver's report.
 */
function drive(cwd, mode) {
  const stdout = execFileSync(process.execPath, [DRIVER, cwd, mode], {
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const report = JSON.parse(stdout.trim().split('\n').at(-1))
  assert.equal(typeof report.loopId, 'string')
  return report
}

test('a full cycle and an abandoned cycle replay from the files a separate process left behind', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-e2e-'))
  try {
    const finished = drive(cwd, 'full')
    const abandoned = drive(cwd, 'abandoned')
    assert.notEqual(finished.loopId, abandoned.loopId, 'each process must own its own loop')

    // Everything below reads only what those two processes wrote.
    assert.ok(existsSync(stateFile(cwd)), 'the driver must leave a durable record')
    assert.ok(existsSync(journalFile(cwd)), 'the driver must leave a journal')

    const journal = readJournal(cwd)
    assert.equal(journal.damaged, 0, 'a real cycle must not produce damaged lines')
    assert.ok(journal.entries.length > 0)
    for (const entry of journal.entries) {
      assert.ok(typeof entry.loopId === 'string' && entry.loopId.length > 0, `entry ${entry.kind} lost its loopId`)
    }

    const complete = replayLoop(cwd, finished.loopId)
    assert.equal(complete.mission, 'e2e mission')
    assert.equal(complete.complete, true)
    assert.equal(complete.endReason, 'human-stop')
    assert.deepEqual(complete.timeline, ['start', 'create', 'verify', 'awaiting-objective', 'stop'])
    assert.equal(complete.iterations.length, 1)
    assert.equal(complete.iterations[0].objective, 'run one cycle')
    assert.equal(complete.iterations[0].verification, 'pass')
    assert.equal(complete.iterations[0].closed, true)
    assert.equal(complete.iterations[0].evidence.exitCode, 0)

    const unfinished = replayLoop(cwd, abandoned.loopId)
    assert.equal(unfinished.mission, 'abandoned mission')
    assert.equal(unfinished.complete, false)
    assert.equal(unfinished.endReason, 'unfinished')
    assert.equal(unfinished.endedAt, null)
    assert.equal(unfinished.iterations.length, 1)
    assert.equal(unfinished.iterations[0].closed, false)
    assert.equal(unfinished.iterations[0].verification, null)

    // First-appearance order, and each trajectory owns exactly its own lines.
    const traces = traceAll(journal.entries)
    assert.deepEqual(traces.map(trace => trace.loopId), [finished.loopId, abandoned.loopId])
    assert.equal(
      traces.reduce((total, trace) => total + trace.timeline.length, 0),
      journal.entries.length,
      'no journal line may be dropped or replayed twice',
    )
    assert.deepEqual(traces[0].timeline.filter(kind => kind === 'start'), ['start'])
    assert.deepEqual(traces[1].timeline, ['start', 'create'], 'the abandoned process stopped mid-cycle')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
