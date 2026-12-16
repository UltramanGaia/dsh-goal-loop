import assert from 'node:assert/strict'
import test from 'node:test'
import { assessAcceptance } from '../src/acceptance.js'

test('a plain command is not flagged', () => {
  assert.deepEqual(assessAcceptance({ kind: 'command', command: 'node --test test/docs.test.js' }), {
    masked: false,
    reasons: [],
  })
  assert.deepEqual(assessAcceptance({ kind: 'command', command: 'grep -q x README.md' }), {
    masked: false,
    reasons: [],
  })
})

test('a pipeline that absorbs the exit status is flagged', () => {
  const verdict = assessAcceptance({ kind: 'command', command: 'node --test test/ 2>&1 | tail -20' })
  assert.equal(verdict.masked, true)
  assert.equal(verdict.reasons.length, 1)

  for (const command of [
    'pnpm test | head -5',
    'node --test | grep -c pass',
    'make check | wc -l',
  ]) {
    assert.equal(assessAcceptance({ kind: 'command', command }).masked, true, command)
  }
})

test('a forced success is flagged', () => {
  assert.equal(assessAcceptance({ kind: 'command', command: 'pnpm test || true' }).masked, true)
  assert.equal(assessAcceptance({ kind: 'command', command: 'pnpm test; true' }).masked, true)
})

test('manual or absent acceptance is never flagged', () => {
  assert.deepEqual(assessAcceptance({ kind: 'manual' }), { masked: false, reasons: [] })
  assert.deepEqual(assessAcceptance(null), { masked: false, reasons: [] })
})

test('the status payload reports the verdict', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { harness } = await import('../testkit/harness.js')
  const { buildStatus } = await import('../src/status.js')

  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-accept-'))
  try {
    const run = harness(cwd)
    run.command('start "m" --iterations 2 --next "work" --accept "true"')
    const state = run.state()
    const payload = buildStatus({ state, goal: run.goals.get(run.agent), sessionId: 'session-1', now: Date.now() })
    assert.equal(payload.iteration.current.acceptanceAssessment.masked, false)

    const risky = { ...state }
    risky.iterations = [{ ...state.iterations[0], acceptance: { kind: 'command', command: 'node --test test/ 2>&1 | tail -20' } }]
    const warn = buildStatus({ state: risky, goal: run.goals.get(run.agent), sessionId: 'session-1', now: Date.now() })
    assert.equal(warn.iteration.current.acceptanceAssessment.masked, true)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
