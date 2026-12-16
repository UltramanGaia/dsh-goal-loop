import { assessAcceptance } from './acceptance.js'

/**
 * Wire payload for the Web status strip.
 *
 * Pure: it turns one durable loop record plus the current goal into the small
 * JSON the browser polls, so the shape can be tested without a server.
 *
 * @module dsh-goal-loop/status
 */

/** Version of the status payload. */
export const STATUS_VERSION = 1

/**
 * Build the status payload for one session.
 * @param {{state: object|null, goal: object|null, sessionId: string, now: number}} input - observation.
 * @returns {object} JSON-serializable status.
 */
export function buildStatus({ state, goal, sessionId, now }) {
  if (state === null || state === undefined) {
    return { version: STATUS_VERSION, active: false, reason: 'no-loop' }
  }
  if (state.sessionId !== sessionId) {
    return { version: STATUS_VERSION, active: false, reason: 'other-session' }
  }

  const iteration = state.iterations.length
  const current = state.iterations.at(-1)
  const remainingMs = state.lease.until > 0 ? Math.max(0, state.lease.until - now) : null

  return {
    version: STATUS_VERSION,
    active: true,
    loopId: state.loopId,
    mission: state.mission,
    status: state.status,
    iteration: {
      index: iteration,
      total: state.lease.maxIterations,
      current: current === undefined
        ? null
        : {
          index: current.index,
          objective: current.objective,
          acceptance: current.acceptance ?? null,
          acceptanceAssessment: assessAcceptance(current.acceptance ?? null),
          status: current.status,
          verification: current.verification ?? null,
        },
    },
    lease: {
      endsAt: state.lease.until,
      remainingMs,
      expired: state.lease.until > 0 && now >= state.lease.until,
    },
    goal: goal === null || goal === undefined
      ? null
      : {
        objective: goal.objective,
        phase: goal.phase,
        activation: goal.activation,
        roundsStarted: goal.roundsStarted,
        maxGoalRounds: goal.maxGoalRounds,
      },
    goto: state.escalation === null || state.escalation === undefined
      ? null
      : { reasonCode: state.escalation.reasonCode, question: state.escalation.question },
    stop: state.stop === null || state.stop === undefined
      ? null
      : { reasonCode: state.stop.reasonCode, message: state.stop.message },
    budget: state.budget,
    lastDecision: state.lastDecision ?? null,
  }
}

/**
 * One-line human summary used as the strip's accessible label.
 * @param {object} status - payload from {@link buildStatus}.
 * @returns {string} summary.
 */
export function summarize(status) {
  if (status.active !== true) return '目标循环未启用'
  const parts = [`目标循环 ${status.status}`]
  parts.push(status.iteration.total > 0
    ? `第 ${status.iteration.index}/${status.iteration.total} 轮`
    : `第 ${status.iteration.index} 轮 · ∞`)
  if (status.goal !== null) parts.push(`目标 ${status.goal.phase}`)
  if (status.goto !== null) parts.push(`需要你：${status.goto.reasonCode}`)
  else if (status.stop !== null) parts.push(status.stop.reasonCode)
  return parts.join(' · ')
}
