/**
 * Durable loop state: one JSON snapshot plus an append-only journal, both kept
 * inside the session's working directory.
 *
 * The snapshot is written atomically (temp file + rename) and the journal is
 * fsynced before the caller mutates any goal, so a crash can never leave a goal
 * created without a record of why.
 *
 * @module dsh-goal-loop/state
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

/** Schema version of `state.json`. */
export const STATE_VERSION = 1

/** Directory name created inside the working directory. */
export const LOOP_DIR = '.goal-loop'

/** Every durable loop status. */
export const LOOP_STATUSES = Object.freeze(['idle', 'running', 'paused', 'escalated', 'done', 'expired'])

/** Raised when the snapshot on disk cannot be trusted. */
export class StateError extends Error {
  /** @param {string} message - what is wrong with the snapshot. */
  constructor(message) {
    super(message)
    this.name = 'StateError'
  }
}

/** @param {string} cwd - working directory. @returns {string} loop directory. */
export function loopDir(cwd) {
  return join(cwd, LOOP_DIR)
}

/** @param {string} cwd - working directory. @returns {string} snapshot path. */
export function stateFile(cwd) {
  return join(loopDir(cwd), 'state.json')
}

/** @param {string} cwd - working directory. @returns {string} journal path. */
export function journalFile(cwd) {
  return join(loopDir(cwd), 'journal.ndjson')
}

/**
 * Build a fresh loop record.
 * @param {{mission: string, sessionId: string, now: number, maxIterations: number, until: number}} options - lease inputs.
 * @returns {object} a versioned, idle-but-running loop record.
 */
export function newState({ mission, sessionId, now, maxIterations, until }) {
  return {
    version: STATE_VERSION,
    loopId: `loop-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    mission,
    sessionId,
    status: 'running',
    lease: { startedAt: now, until, maxIterations },
    budget: { consecutiveFailures: 0, consecutiveNoProgress: 0 },
    iterations: [],
    pendingPlan: false,
    escalation: null,
    lastDecision: null,
  }
}

/**
 * Read the snapshot for one working directory.
 * @param {string} cwd - working directory.
 * @returns {object|null} the validated record, or null when no loop file exists.
 * @throws {StateError} when the file exists but cannot be trusted.
 */
export function loadState(cwd) {
  const file = stateFile(cwd)
  if (!existsSync(file)) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new StateError(`cannot parse ${file}`)
  }
  validateState(parsed, file)
  return parsed
}

/**
 * Replace the snapshot atomically.
 * @param {string} cwd - working directory.
 * @param {object} state - record to persist.
 * @returns {void}
 */
export function saveState(cwd, state) {
  validateState(state, 'in-memory state')
  mkdirSync(loopDir(cwd), { recursive: true })
  const target = stateFile(cwd)
  const tmp = `${target}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(tmp, target)
}

/**
 * Delete the snapshot while keeping the journal as history.
 * @param {string} cwd - working directory.
 * @returns {void}
 */
export function removeState(cwd) {
  rmSync(stateFile(cwd), { force: true })
}

/**
 * Append one durable journal entry and flush it to disk.
 * @param {string} cwd - working directory.
 * @param {object} entry - entry to append; `at` defaults to now.
 * @returns {void}
 */
export function appendJournal(cwd, entry) {
  // Provenance is not optional: several loops share one journal file, so a line
  // without its owner could not be attributed by any later reader.
  if (typeof entry?.loopId !== 'string' || entry.loopId.length === 0) {
    throw new StateError('journal entries require a loopId')
  }
  mkdirSync(loopDir(cwd), { recursive: true })
  const line = `${JSON.stringify({ at: Date.now(), ...entry })}\n`
  const fd = openSync(journalFile(cwd), 'a')
  try {
    writeSync(fd, line)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Project a record into the plain shape the decision table consumes.
 * @param {object} state - durable record.
 * @returns {object} the loop view.
 */
export function toLoopView(state) {
  return {
    status: state.status,
    lease: state.lease,
    iterationsStarted: state.iterations.length,
    consecutiveFailures: state.budget.consecutiveFailures,
    consecutiveNoProgress: state.budget.consecutiveNoProgress,
    pendingPlan: state.pendingPlan === true,
  }
}

/**
 * Reject a record that would make the decision table read nonsense.
 * @param {unknown} state - candidate record.
 * @param {string} label - description used in the error message.
 * @returns {void}
 * @throws {StateError} when a required field is missing or out of range.
 */
export function validateState(state, label = 'state') {
  const fail = message => { throw new StateError(`${label}: ${message}`) }
  if (state === null || typeof state !== 'object') fail('not an object')
  const value = /** @type {Record<string, any>} */ (state)
  if (value.version !== STATE_VERSION) fail(`unsupported version ${String(value.version)}`)
  if (typeof value.loopId !== 'string' || value.loopId.length === 0) fail('missing loopId')
  if (typeof value.mission !== 'string' || value.mission.length === 0) fail('missing mission')
  if (typeof value.sessionId !== 'string') fail('missing sessionId')
  if (!LOOP_STATUSES.includes(value.status)) fail(`unknown status ${String(value.status)}`)
  const lease = value.lease
  if (lease === null || typeof lease !== 'object') fail('missing lease')
  if (!Number.isFinite(lease.until)) fail('lease.until must be a number')
  // 0 means "no iteration cap"; the failure and no-progress gates still apply.
  if (!Number.isInteger(lease.maxIterations) || lease.maxIterations < 0) fail('lease.maxIterations must be a non-negative integer')
  const budget = value.budget
  if (budget === null || typeof budget !== 'object') fail('missing budget')
  if (!Number.isInteger(budget.consecutiveFailures) || budget.consecutiveFailures < 0) fail('budget.consecutiveFailures must be a non-negative integer')
  if (!Number.isInteger(budget.consecutiveNoProgress) || budget.consecutiveNoProgress < 0) fail('budget.consecutiveNoProgress must be a non-negative integer')
  if (!Array.isArray(value.iterations)) fail('iterations must be an array')
  for (const iteration of value.iterations) {
    if (iteration === null || typeof iteration !== 'object') fail('iteration must be an object')
    if (!Number.isInteger(iteration.index) || iteration.index < 1) fail('iteration.index must be a positive integer')
    if (typeof iteration.objective !== 'string' || iteration.objective.length === 0) fail('iteration.objective must be non-empty')
    if (!['running', 'succeeded', 'failed', 'abandoned'].includes(iteration.status)) fail(`unknown iteration status ${String(iteration.status)}`)
    if (iteration.goalId !== null && typeof iteration.goalId !== 'string') fail('iteration.goalId must be a string or null')
    if (iteration.verification !== null && !['pass', 'fail', 'manual'].includes(iteration.verification)) fail('iteration.verification is invalid')
  }
}
