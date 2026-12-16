import assert from 'node:assert/strict'
import test from 'node:test'
import { decide, LIMITS } from '../src/decide.js'

/**
 * Build one observation with sane defaults.
 * @param {object} overrides - fields to replace.
 * @returns {object} decision input.
 */
function observation(overrides = {}) {
  const loop = {
    status: 'running',
    lease: { until: 0, maxIterations: 8 },
    iterationsStarted: 1,
    consecutiveFailures: 0,
    consecutiveNoProgress: 0,
    pendingPlan: false,
    ...overrides.loop,
  }
  return {
    now: 1_000,
    loop,
    goal: null,
    ownsGoal: false,
    lastTurnReason: null,
    humanCompeting: false,
    verified: null,
    ...overrides,
    loop,
  }
}

/**
 * Build one goal observation.
 * @param {object} overrides - fields to replace.
 * @returns {object} decision input.
 */
function withGoal(overrides = {}) {
  const goal = {
    id: 'goal-1',
    revision: 1,
    phase: 'active',
    activation: 'armed',
    roundsStarted: 1,
    maxGoalRounds: 256,
    ...overrides.goal,
  }
  return observation({ goal, ownsGoal: true, ...overrides, goal, loop: { iterationsStarted: 1, ...overrides.loop } })
}

test('never competes with queued human input', () => {
  assert.equal(decide(observation({ humanCompeting: true })).kind, 'noop')
  assert.equal(decide(withGoal({ humanCompeting: true })).kind, 'noop')
})

test('does nothing unless the loop is running', () => {
  for (const status of ['idle', 'paused', 'escalated', 'done', 'expired']) {
    assert.equal(decide(observation({ loop: { status } })).kind, 'noop')
  }
})

test('stops when the lease expires', () => {
  const action = decide(observation({ now: 5_000, loop: { lease: { until: 5_000, maxIterations: 8 } } }))
  assert.deepEqual({ kind: action.kind, status: action.status, reasonCode: action.reasonCode }, {
    kind: 'stop',
    status: 'expired',
    reasonCode: 'lease-timeout',
  })
})

test('stops when iterations are exhausted', () => {
  const action = decide(observation({ loop: { iterationsStarted: 8, lease: { until: 0, maxIterations: 8 } } }))
  assert.equal(action.kind, 'stop')
  assert.equal(action.reasonCode, 'iterations-exhausted')
})

test('stops on repeated failure and on no progress', () => {
  assert.equal(
    decide(observation({ loop: { consecutiveFailures: LIMITS.maxConsecutiveFailures } })).reasonCode,
    'repeated-failure',
  )
  assert.equal(
    decide(observation({ loop: { consecutiveNoProgress: LIMITS.maxConsecutiveNoProgress } })).reasonCode,
    'no-progress',
  )
})

test('an empty slot either plans or asks for a human', () => {
  assert.equal(decide(observation({ loop: { pendingPlan: true } })).kind, 'plan')
  assert.equal(decide(observation()).reasonCode, 'orphaned-goal')
})

test('yields to a goal it did not create', () => {
  const action = decide(withGoal({ ownsGoal: false }))
  assert.equal(action.kind, 'noop')
})

test('keeps running while the goal is armed', () => {
  assert.equal(decide(withGoal()).kind, 'noop')
})

test('escalates a disarmed goal by cause', () => {
  const roundLimit = decide(withGoal({ goal: { activation: 'disarmed', roundsStarted: 256, maxGoalRounds: 256 } }))
  assert.equal(roundLimit.reasonCode, 'round-limit')

  const saturated = decide(withGoal({ goal: { activation: 'disarmed' }, lastTurnReason: 'max-tokens' }))
  assert.equal(saturated.reasonCode, 'context-saturated')

  const stalled = decide(withGoal({ goal: { activation: 'disarmed' } }))
  assert.equal(stalled.reasonCode, 'stalled')
})

test('honors a human pause', () => {
  assert.equal(decide(withGoal({ goal: { phase: 'paused' } })).kind, 'noop')
})

test('clears only a round-limit blocker, and only after acceptance', () => {
  const accepted = decide(withGoal({ goal: { phase: 'blocked', blockedReason: { code: 'round-limit', message: 'x' } }, verified: 'pass' }))
  assert.equal(accepted.kind, 'clearAndPlan')

  const unresolved = decide(withGoal({ goal: { phase: 'blocked', blockedReason: { code: 'round-limit', message: 'x' } } }))
  assert.equal(unresolved.reasonCode, 'iteration-exhausted')

  const provider = decide(withGoal({ goal: { phase: 'blocked', blockedReason: { code: 'queue-failed', message: 'x' } } }))
  assert.equal(provider.reasonCode, 'blocked:queue-failed')
  assert.equal(provider.kind, 'escalate')
})

test('walks a completed goal through verification', () => {
  assert.equal(decide(withGoal({ goal: { phase: 'complete' } })).kind, 'verify')
  assert.equal(decide(withGoal({ goal: { phase: 'complete' }, verified: 'manual' })).reasonCode, 'needs-human-verdict')
  assert.equal(decide(withGoal({ goal: { phase: 'complete' }, verified: 'pass' })).kind, 'plan')
  assert.deepEqual(
    decide(withGoal({ goal: { phase: 'complete' }, verified: 'fail' })),
    { kind: 'plan', retry: true },
  )
  assert.equal(
    decide(withGoal({ goal: { phase: 'complete' }, verified: 'fail', loop: { consecutiveFailures: LIMITS.maxConsecutiveFailures } })).kind,
    'stop',
  )
})

test('reports an unknown phase instead of guessing', () => {
  assert.equal(decide(withGoal({ goal: { phase: 'bogus' } })).reasonCode, 'unknown-phase')
})

test('is deterministic for identical observations', () => {
  const input = withGoal({ goal: { phase: 'complete' }, verified: 'pass' })
  assert.deepEqual(decide(input), decide(structuredClone(input)))
})

test('an uncapped lease never stops on iteration count', () => {
  const action = decide(observation({
    loop: { iterationsStarted: 500, lease: { until: 0, maxIterations: 0 } },
  }))
  assert.notEqual(action.kind, 'stop')
})
