/**
 * Pure decision table for one goal-loop reconciliation pass.
 *
 * Input is plain data so the same observation always yields the same action,
 * and tests can drive every row without an Agent, a session, or a goal service.
 *
 * @module dsh-goal-loop/decide
 */

/** Stop thresholds that are not part of the human-granted lease. */
export const LIMITS = Object.freeze({
  /** Consecutive failed verifications before the loop stops asking for retries. */
  maxConsecutiveFailures: 2,
  /** Consecutive iterations without measurable progress before stopping. */
  maxConsecutiveNoProgress: 3,
})

/** Loop statuses that may still make progress. */
export const ACTIVE_STATUSES = Object.freeze(['running'])

/**
 * @typedef {object} LoopView
 * @property {string} status
 * @property {{until: number, maxIterations: number}} lease
 * @property {number} iterationsStarted
 * @property {number} consecutiveFailures
 * @property {number} consecutiveNoProgress
 * @property {boolean} pendingPlan
 */

/**
 * @typedef {object} GoalView
 * @property {string} id
 * @property {number} revision
 * @property {'active'|'paused'|'blocked'|'complete'} phase
 * @property {'armed'|'disarmed'} activation
 * @property {number} roundsStarted
 * @property {number} maxGoalRounds
 * @property {{code: string, message: string}|undefined} [blockedReason]
 */

/**
 * @typedef {object} DecisionInput
 * @property {number} now
 * @property {LoopView} loop
 * @property {GoalView|null} goal
 * @property {boolean} ownsGoal
 * @property {null|'max-tokens'|'aborted'|'completed'} lastTurnReason
 * @property {boolean} humanCompeting
 * @property {null|'pass'|'fail'|'manual'} verified
 */

/**
 * Decide the next action for one reconciliation pass.
 * @param {DecisionInput} input - plain observation of loop, goal, and last turn.
 * @returns {{kind: string, [field: string]: unknown}} the action to execute.
 */
export function decide(input) {
  const { now, loop, goal, ownsGoal, lastTurnReason, humanCompeting, verified } = input

  // Row 0: never compete with a human for the goal slot.
  if (humanCompeting) return { kind: 'noop', why: 'human input is queued' }

  // Rows 1..4: loop-level gates come before any goal reasoning.
  if (loop.status !== 'running') return { kind: 'noop', why: `loop is ${loop.status}` }
  if (loop.lease.until > 0 && now >= loop.lease.until) {
    return {
      kind: 'stop',
      status: 'expired',
      reasonCode: 'lease-timeout',
      message: 'The granted time window for this loop has ended.',
    }
  }
  if (loop.lease.maxIterations > 0 && loop.iterationsStarted >= loop.lease.maxIterations) {
    return {
      kind: 'stop',
      status: 'paused',
      reasonCode: 'iterations-exhausted',
      message: `The loop reached its limit of ${loop.lease.maxIterations} iterations.`,
    }
  }
  if (loop.consecutiveFailures >= LIMITS.maxConsecutiveFailures) {
    return {
      kind: 'stop',
      status: 'paused',
      reasonCode: 'repeated-failure',
      message: `${loop.consecutiveFailures} iterations in a row failed their acceptance check.`,
    }
  }
  if (loop.consecutiveNoProgress >= LIMITS.maxConsecutiveNoProgress) {
    return {
      kind: 'stop',
      status: 'paused',
      reasonCode: 'no-progress',
      message: `${loop.consecutiveNoProgress} iterations in a row produced no measurable progress.`,
    }
  }

  // Rows: no current goal. The slot is free only after the loop cleared one.
  if (goal === null) {
    if (loop.pendingPlan) return { kind: 'plan' }
    return {
      kind: 'escalate',
      reasonCode: 'orphaned-goal',
      question: 'The goal slot is empty and no iteration is waiting to be planned. What should happen next?',
    }
  }

  // A goal the loop did not create belongs to the human; observe and yield.
  if (!ownsGoal) return { kind: 'noop', why: 'current goal is not owned by this loop' }

  switch (goal.phase) {
    case 'active': {
      if (goal.activation === 'armed') return { kind: 'noop', why: 'goal round is running' }
      if (goal.roundsStarted >= goal.maxGoalRounds) {
        return {
          kind: 'escalate',
          reasonCode: 'round-limit',
          question: `Goal "${goal.id}" used all ${goal.maxGoalRounds} of its rounds without completing. Narrow the objective or grant a new one?`,
        }
      }
      if (lastTurnReason === 'max-tokens') {
        return {
          kind: 'escalate',
          reasonCode: 'context-saturated',
          question: 'The last turn ended because the context was full. Resuming would hit the same limit; compact the session or start a narrower goal?',
        }
      }
      return {
        kind: 'escalate',
        reasonCode: 'stalled',
        question: 'The goal is active but continuation is disarmed (host error, driver reload, or restart). Resume it?',
      }
    }
    case 'paused':
      return { kind: 'noop', why: 'goal is paused; honoring the human pause' }
    case 'blocked': {
      const code = goal.blockedReason?.code ?? 'unknown'
      if (code === 'round-limit') {
        if (verified === 'pass') return { kind: 'clearAndPlan' }
        return {
          kind: 'escalate',
          reasonCode: 'iteration-exhausted',
          question: 'The goal ran out of rounds and its work is not accepted. Narrow the objective or accept the current state?',
        }
      }
      return {
        kind: 'escalate',
        reasonCode: `blocked:${code}`,
        question: `The goal blocked with "${code}". The goal is left untouched so the failure stays visible; inspect it, then resume the loop.`,
      }
    }
    case 'complete': {
      if (verified === null) return { kind: 'verify' }
      if (verified === 'manual') {
        return {
          kind: 'escalate',
          reasonCode: 'needs-human-verdict',
          question: 'This goal has no executable acceptance check. Confirm the outcome, then hand in the next objective.',
        }
      }
      if (verified === 'pass') return { kind: 'plan' }
      if (loop.consecutiveFailures < LIMITS.maxConsecutiveFailures) {
        return { kind: 'plan', retry: true }
      }
      return {
        kind: 'escalate',
        reasonCode: 'acceptance-failed',
        question: 'The goal reported completion but its acceptance check keeps failing. The goal is left as-is; inspect the check or narrow the objective.',
      }
    }
    default:
      return { kind: 'escalate', reasonCode: 'unknown-phase', question: `Unrecognized goal phase "${String(goal.phase)}".` }
  }
}
