import assert from 'node:assert/strict'
import test from 'node:test'
import { buildStatus, STATUS_VERSION, summarize } from '../src/status.js'
import { newState } from '../src/state.js'

/**
 * A loop with one completed and one running iteration.
 * @returns {object} loop record.
 */
function loop() {
  const state = newState({ mission: 'ship it', sessionId: 'session-1', now: 1000, maxIterations: 3, until: 601000 })
  state.iterations.push(
    { index: 1, goalId: 'g1', objective: 'first', acceptance: { kind: 'command', command: 'true' }, status: 'succeeded', verification: 'pass', evidence: null, startedAt: 1000, endedAt: 2000 },
    { index: 2, goalId: 'g2', objective: 'second', acceptance: { kind: 'manual' }, status: 'running', verification: null, evidence: null, startedAt: 3000 },
  )
  state.lastDecision = { at: 3000, kind: 'create', detail: 'planner' }
  return state
}

test('an absent loop reports inactive', () => {
  const status = buildStatus({ state: null, goal: null, sessionId: 'session-1', now: 0 })
  assert.deepEqual(status, { version: STATUS_VERSION, active: false, reason: 'no-loop' })
})

test('another session never reads this loop', () => {
  const status = buildStatus({ state: loop(), goal: null, sessionId: 'session-2', now: 0 })
  assert.equal(status.active, false)
  assert.equal(status.reason, 'other-session')
})

test('projects iteration, lease, and goal state', () => {
  const goal = { id: 'g2', objective: 'second', phase: 'active', activation: 'armed', roundsStarted: 4, maxGoalRounds: 256 }
  const status = buildStatus({ state: loop(), goal, sessionId: 'session-1', now: 60_000 })

  assert.equal(status.active, true)
  assert.equal(status.status, 'running')
  assert.deepEqual(status.iteration, {
    index: 2,
    total: 3,
    current: {
      index: 2,
      objective: 'second',
      acceptance: { kind: 'manual' },
      acceptanceAssessment: { masked: false, reasons: [] },
      status: 'running',
      verification: null,
    },
  })
  assert.equal(status.lease.remainingMs, 541_000)
  assert.equal(status.lease.expired, false)
  assert.deepEqual(status.goal, {
    objective: 'second',
    phase: 'active',
    activation: 'armed',
    roundsStarted: 4,
    maxGoalRounds: 256,
  })
  assert.equal(status.goto, null)
})

test('expiry is derived from the lease, not from status alone', () => {
  const status = buildStatus({ state: loop(), goal: null, sessionId: 'session-1', now: 602_000 })
  assert.equal(status.lease.expired, true)
  assert.equal(status.lease.remainingMs, 0)
})

test('surfaces a human-facing escalation', () => {
  const state = loop()
  state.status = 'escalated'
  state.escalation = { reasonCode: 'acceptance-failed', question: 'narrow it', at: 1 }
  const status = buildStatus({ state, goal: null, sessionId: 'session-1', now: 0 })
  assert.deepEqual(status.goto, { reasonCode: 'acceptance-failed', question: 'narrow it' })
  assert.equal(summarize(status), '目标循环 escalated · 第 2/3 轮 · 需要你：acceptance-failed')
})

test('summary names the stop reason once the loop is closed', () => {
  const state = loop()
  state.status = 'paused'
  state.stop = { reasonCode: 'repeated-failure', message: 'two failures', at: 1 }
  const status = buildStatus({ state, goal: null, sessionId: 'session-1', now: 0 })
  assert.equal(summarize(status), '目标循环 paused · 第 2/3 轮 · repeated-failure')
})
