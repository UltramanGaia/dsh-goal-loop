/**
 * Replay one loop's journal lines into an ordered trajectory.
 *
 * The journal is the only durable record of what a loop did, so replay has to be
 * possible from it alone: which iteration opened, what check ran, and whether the
 * loop ever closed. An entry set that stops mid-cycle is reported as unfinished
 * instead of being dressed up as a success.
 *
 * @module dsh-goal-loop/trace
 */

import { readJournal } from './state.js'

/** Entry kinds that close a loop. */
const CLOSING = new Set(['stop', 'done'])

/**
 * Replay entries belonging to one loop.
 * @param {object[]} entries - journal entries in file order.
 * @param {string|null} loopId - owner to replay; `null` selects legacy records.
 * @returns {object} the trajectory.
 */
export function traceLoop(entries, loopId) {
  // A caller may hand over raw lines that predate the loopId field; treat an
  // absent owner the same way the journal reader does.
  const owned = entries.filter(entry => (entry.loopId ?? null) === loopId)
  const trace = {
    loopId,
    mission: null,
    startedAt: null,
    endedAt: null,
    complete: false,
    endReason: null,
    timeline: [],
    iterations: [],
  }

  for (const entry of owned) {
    trace.timeline.push(entry.kind)

    switch (entry.kind) {
      case 'start': {
        if (trace.startedAt === null) trace.startedAt = entry.at ?? null
        if (typeof entry.mission === 'string') trace.mission = entry.mission
        break
      }
      case 'create': {
        trace.iterations.push({
          index: trace.iterations.length + 1,
          goalId: entry.goalId ?? null,
          objective: entry.objective ?? null,
          acceptance: entry.acceptance ?? null,
          verification: null,
          evidence: null,
          closed: false,
        })
        break
      }
      case 'verify': {
        // Attach to the newest iteration that opened but never closed; a verify
        // for a goal replayed earlier belongs to that iteration, not this one.
        const target = [...trace.iterations].reverse().find(iteration => !iteration.closed
          && (entry.goalId === undefined || iteration.goalId === entry.goalId))
        if (target !== undefined) {
          target.verification = entry.result ?? null
          target.evidence = entry.evidence ?? null
          target.closed = true
        }
        break
      }
      case 'stop': {
        trace.complete = true
        trace.endReason = entry.reasonCode ?? 'stopped'
        trace.endedAt = entry.at ?? null
        break
      }
      case 'done': {
        trace.complete = true
        trace.endReason = 'mission-done'
        trace.endedAt = entry.at ?? null
        break
      }
    }
  }

  if (!trace.complete) trace.endReason = 'unfinished'
  return trace
}

/**
 * Read the journal and replay one loop from it.
 * @param {string} cwd - working directory.
 * @param {string|null} loopId - owner to replay.
 * @returns {object} the trajectory.
 */
export function replayLoop(cwd, loopId) {
  return traceLoop(readJournal(cwd).entries, loopId)
}

/**
 * Replay every loop present in the journal, in first-appearance order.
 * @param {object[]} entries - journal entries in file order.
 * @returns {object[]} one trajectory per owner.
 */
export function traceAll(entries) {
  const owners = []
  for (const entry of entries) {
    const owner = entry.loopId ?? null
    if (!owners.includes(owner)) owners.push(owner)
  }
  return owners.map(owner => traceLoop(entries, owner))
}

export { CLOSING }
