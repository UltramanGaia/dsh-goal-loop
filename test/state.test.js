import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  appendJournal,
  journalFile,
  loadState,
  newState,
  saveState,
  STATE_VERSION,
  StateError,
  stateFile,
  toLoopView,
} from '../src/state.js'

/**
 * Create an isolated working directory.
 * @returns {string} directory path.
 */
function workspace() {
  return mkdtempSync(join(tmpdir(), 'goal-loop-test-'))
}

/**
 * Build a valid record.
 * @returns {object} record.
 */
function record() {
  return newState({ mission: 'ship it', sessionId: 'session-1', now: 1000, maxIterations: 4, until: 2000 })
}

test('a fresh record is valid and idle-free', () => {
  const state = record()
  assert.equal(state.version, STATE_VERSION)
  assert.equal(state.status, 'running')
  assert.deepEqual(state.iterations, [])
  assert.equal(toLoopView(state).iterationsStarted, 0)
})

test('round-trips through disk', () => {
  const cwd = workspace()
  try {
    const state = record()
    saveState(cwd, state)
    assert.deepEqual(loadState(cwd), state)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('returns null when no loop file exists', () => {
  const cwd = workspace()
  try {
    assert.equal(loadState(cwd), null)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('rejects an unparsable snapshot', () => {
  const cwd = workspace()
  try {
    saveState(cwd, record())
    writeFileSync(stateFile(cwd), '{not json')
    assert.throws(() => loadState(cwd), StateError)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('rejects unsupported versions and malformed records', () => {
  const cwd = workspace()
  try {
    saveState(cwd, record())
    const broken = JSON.parse(readFileSync(stateFile(cwd), 'utf8'))
    broken.version = 99
    writeFileSync(stateFile(cwd), JSON.stringify(broken))
    assert.throws(() => loadState(cwd), /unsupported version/)

    const badBudget = record()
    badBudget.budget.consecutiveFailures = -1
    assert.throws(() => saveState(cwd, badBudget), /consecutiveFailures/)

    const badIteration = record()
    badIteration.iterations.push({ index: 1, goalId: null, objective: 'x', status: 'weird', verification: null })
    assert.throws(() => saveState(cwd, badIteration), /iteration status/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('journal entries are append-only, durable, and ordered', () => {
  const cwd = workspace()
  try {
    appendJournal(cwd, { loopId: 'loop-1', kind: 'start', mission: 'm' })
    appendJournal(cwd, { loopId: 'loop-1', kind: 'create', goalId: 'g1' })
    const lines = readFileSync(journalFile(cwd), 'utf8').trim().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[0]).kind, 'start')
    assert.equal(JSON.parse(lines[1]).goalId, 'g1')
    assert.ok(Number.isFinite(JSON.parse(lines[1]).at))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('an uncapped iteration budget is a valid record', () => {
  const state = newState({ mission: 'forever', sessionId: 's', now: 1, maxIterations: 0, until: 0 })
  assert.equal(state.lease.maxIterations, 0)
  const cwd = workspace()
  try {
    saveState(cwd, state)
    assert.equal(loadState(cwd).lease.maxIterations, 0)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
