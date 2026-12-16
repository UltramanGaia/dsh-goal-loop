/**
 * goal-loop host plugin: observes the goals of one live agent, and across goal
 * boundaries verifies the outcome, records it, and hands in the next objective.
 *
 * It never schedules a round (that belongs to `dsh-goal-round-driver`) and never
 * mutates the phase of an unfinished goal. Its only authority comes from a human
 * `/goal-loop start`, persisted as a bounded lease.
 *
 * @module dsh-goal-loop
 */

import { exec } from 'node:child_process'
import { promisify } from 'node:util'
import { decide, LIMITS } from './decide.js'
import { readFacts } from './facts.js'
import { createPlanner, workspaceSnapshot } from './planner.js'
import { appendJournal, loadState, newState, removeState, saveState, toLoopView } from './state.js'
import { buildStatus } from './status.js'
import { nextLoopForm, registerGoalLoopCommand, resumeLoop, startLoopForm, stopLoop } from './command.js'

export const name = 'goal-loop'
export const inject = ['agents', 'goals', 'commands']

/** Wall-clock cap on one acceptance command. */
const ACCEPTANCE_TIMEOUT_MS = 10 * 60 * 1000

/** Bytes of acceptance output retained as evidence. */
const ACCEPTANCE_TAIL_CHARS = 8 * 1024

const execAsync = promisify(exec)

/**
 * Trim command output into bounded evidence.
 * @param {string} text - combined output.
 * @returns {string} the tail, or an empty string.
 */
function tail(text) {
  const value = typeof text === 'string' ? text : ''
  return value.length > ACCEPTANCE_TAIL_CHARS ? value.slice(-ACCEPTANCE_TAIL_CHARS) : value
}

/**
 * Install the loop controller.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {void}
 */
export function apply(ctx) {
  /** @type {Map<string, object|null>} cwd -> cached loop record */
  const loops = new Map()
  /** @type {Map<object, {requested: boolean, run: Promise<void>|undefined, stopping: boolean, lastTurnReason: string|null}>} */
  const runtimes = new Map()
  /** Lazily composed planner; `available` tracks the live model route. */
  let planner

  /**
   * The composed planner, created once per plugin lifetime.
   * @returns {{available: boolean, plan: Function}} planner.
   */
  function plannerFor() {
    if (planner === undefined) planner = createPlanner(ctx)
    return planner
  }

  /**
   * Working directory owned by one agent's session.
   * @param {object} agent - live agent.
   * @returns {string} absolute directory.
   */
  function cwdOf(agent) {
    const workingDirectory = ctx.get?.('workingDirectory')
    if (workingDirectory !== undefined) {
      try {
        const directory = workingDirectory.get(agent.session)
        if (typeof directory === 'string' && directory.length > 0) return directory
      } catch {
        // Fall back to the durable session header below.
      }
    }
    const cwd = agent?.session?.header?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
  }

  /**
   * Read the cached loop record, loading it once from disk.
   * @param {string} cwd - working directory.
   * @returns {object|null} the record.
   */
  function readLoop(cwd) {
    if (loops.has(cwd)) return loops.get(cwd) ?? null
    let loaded = null
    try {
      loaded = loadState(cwd)
    } catch (error) {
      ctx.logger.warn(`goal-loop: cannot load ${cwd}/.goal-loop/state.json: ${render(error)}`)
    }
    loops.set(cwd, loaded)
    return loaded
  }

  /**
   * Replace the cached record and persist it.
   * @param {string} cwd - working directory.
   * @param {object} state - record.
   * @returns {void}
   */
  function writeLoop(cwd, state) {
    loops.set(cwd, state)
    try {
      if (state === null) removeState(cwd)
      else saveState(cwd, state)
    } catch (error) {
      ctx.logger.warn(`goal-loop: cannot save loop state: ${render(error)}`)
    }
  }

  /**
   * Durable identity of the session that owns this agent.
   * @param {object} agent - live agent.
   * @returns {string} session id, or `unknown` before a header exists.
   */
  function sessionIdOf(agent) {
    const id = agent?.session?.header?.id
    return typeof id === 'string' && id.length > 0 ? id : 'unknown'
  }

  /**
   * Whether a loop record may act on this agent.
   * @param {object|null} state - loop record.
   * @param {object} agent - live agent.
   * @returns {boolean} true when the record belongs to this session.
   */
  function ownedBy(state, agent) {
    return state !== null && state.sessionId === sessionIdOf(agent)
  }

  /**
   * Per-agent ephemeral bookkeeping.
   * @param {object} agent - live agent.
   * @returns {object} runtime record.
   */
  function runtimeFor(agent) {
    let rt = runtimes.get(agent)
    if (rt === undefined) {
      rt = { requested: false, run: undefined, stopping: false, lastTurnReason: null }
      runtimes.set(agent, rt)
    }
    return rt
  }

  /**
   * Whether a human is currently steering this agent.
   * @param {object} agent - live agent.
   * @returns {boolean} true when queued work is not ours.
   */
  function humanCompeting(agent) {
    const inbox = agent?.inbox
    if (inbox === undefined || inbox === null) return false
    return (inbox.nextTurn?.length ?? 0) > 0 || (inbox.nextStep?.length ?? 0) > 0
  }

  /**
   * Request one serialized reconciliation pass.
   * @param {object} agent - live agent.
   * @returns {void}
   */
  function requestTick(agent) {
    const rt = runtimeFor(agent)
    if (rt.stopping) return
    rt.requested = true
    if (rt.run !== undefined) return
    const run = (async () => {
      while (rt.requested && !rt.stopping) {
        rt.requested = false
        try {
          await reconcile(agent)
        } catch (error) {
          ctx.logger.warn(`goal-loop: reconciliation failed for agent "${agent.id}": ${render(error)}`)
        }
      }
    })()
    rt.run = run
    const retire = () => {
      rt.run = undefined
      if (rt.requested && !rt.stopping) requestTick(agent)
    }
    run.then(retire, retire)
  }

  /**
   * One idempotent pass: observe, decide, execute.
   * @param {object} agent - live agent.
   * @returns {Promise<void>} after the action settled.
   */
  async function reconcile(agent) {
    if (ctx.agents.get(agent.id) !== agent) return
    if (agent.status !== 'idle') return
    const cwd = cwdOf(agent)
    const state = readLoop(cwd)
    if (state === null || state.status !== 'running' || !ownedBy(state, agent)) return

    let goal = null
    try {
      goal = ctx.goals.get(agent) ?? null
    } catch (error) {
      ctx.logger.warn(`goal-loop: cannot read the current goal: ${render(error)}`)
      return
    }

    const rt = runtimeFor(agent)
    const lastIteration = state.iterations.at(-1)
    const action = decide({
      now: Date.now(),
      loop: toLoopView(state),
      goal,
      ownsGoal: goal !== null && state.iterations.some(iteration => iteration.goalId === goal.id),
      lastTurnReason: rt.lastTurnReason,
      humanCompeting: humanCompeting(agent),
      verified: lastIteration?.verification ?? null,
    })
    rt.lastTurnReason = null
    state.lastDecision = { at: Date.now(), kind: action.kind, detail: action.reasonCode ?? action.why ?? action.status ?? null }
    await execute(agent, state, goal, action)
  }

  /**
   * Execute one decided action.
   * @param {object} agent - live agent.
   * @param {object} state - loop record.
   * @param {object|null} goal - observation used for the decision.
   * @param {object} action - decision result.
   * @returns {Promise<void>} after side effects and the journal append settled.
   */
  async function execute(agent, state, goal, action) {
    const cwd = cwdOf(agent)

    switch (action.kind) {
      case 'noop':
        return

      case 'stop':
        stopWithReason(state, cwd, action.status, action.reasonCode, action.message)
        return

      case 'escalate': {
        state.status = 'escalated'
        state.escalation = { reasonCode: action.reasonCode, question: action.question, at: Date.now() }
        appendJournal(cwd, { loopId: state.loopId, kind: 'escalate', reasonCode: action.reasonCode, question: action.question })
        writeLoop(cwd, state)
        return
      }

      case 'verify': {
        const iteration = state.iterations.at(-1)
        if (iteration === undefined) {
          state.status = 'escalated'
          state.escalation = { reasonCode: 'no-iteration', question: 'A goal completed with no recorded iteration.', at: Date.now() }
          writeLoop(cwd, state)
          return
        }
        const outcome = await runAcceptance(iteration.acceptance, cwd)
        iteration.verification = outcome.result
        iteration.evidence = outcome.evidence
        appendJournal(cwd, { loopId: state.loopId, kind: 'verify', iteration: iteration.index, result: outcome.result, evidence: outcome.evidence })
        writeLoop(cwd, state)
        requestTick(agent)
        return
      }

      case 'plan': {
        const retry = action.retry === true
        closeOpenIteration(state, retry)
        await planNext(agent, state, cwd, retry)
        return
      }

      case 'resume': {
        if (goal === null) return
        try {
          ctx.goals.resume(agent, { id: goal.id, revision: goal.revision })
          appendJournal(cwd, { loopId: state.loopId, kind: 'resume', goalId: goal.id })
        } catch (error) {
          ctx.logger.warn(`goal-loop: cannot resume goal "${goal.id}": ${render(error)}`)
        }
        return
      }

      case 'clearAndPlan': {
        if (goal === null) return
        try {
          ctx.goals.clear(agent, { id: goal.id, revision: goal.revision })
          appendJournal(cwd, { loopId: state.loopId, kind: 'clear', goalId: goal.id })
        } catch (error) {
          ctx.logger.warn(`goal-loop: cannot clear goal "${goal.id}": ${render(error)}`)
        }
        state.pendingPlan = true
        writeLoop(cwd, state)
        requestTick(agent)
        return
      }

      default:
        return
    }
  }

  /**
   * Stop the loop with a durable reason.
   * @param {object} state - loop record.
   * @param {string} cwd - working directory.
   * @param {'paused'|'expired'|'done'} status - durable status.
   * @param {string} reasonCode - stable reason code.
   * @param {string} message - human-readable explanation.
   * @returns {void}
   */
  function stopWithReason(state, cwd, status, reasonCode, message) {
    state.status = status
    state.stop = { reasonCode, message, at: Date.now() }
    state.escalation = null
    state.pendingPlan = false
    appendJournal(cwd, { loopId: state.loopId, kind: 'stop', reasonCode, message })
    writeLoop(cwd, state)
  }

  /**
   * Ask the isolated planner for the next objective and open it.
   * Falls back to asking the human when planning is unavailable or invalid.
   * @param {object} agent - live agent.
   * @param {object} state - loop record.
   * @param {string} cwd - working directory.
   * @param {boolean} retry - whether the previous attempt failed its check.
   * @returns {Promise<void>} after the next goal was opened or the human was asked.
   */
  async function planNext(agent, state, cwd, retry) {
    // The failure counters advanced while this iteration was closed, so the
    // budget gate from `decide()` has to be re-applied before opening another.
    if (state.budget.consecutiveFailures >= LIMITS.maxConsecutiveFailures) {
      stopWithReason(state, cwd, 'paused', 'repeated-failure',
        `${state.budget.consecutiveFailures} iterations in a row failed their acceptance check.`)
      return
    }
    if (state.budget.consecutiveNoProgress >= LIMITS.maxConsecutiveNoProgress) {
      stopWithReason(state, cwd, 'paused', 'no-progress',
        `${state.budget.consecutiveNoProgress} iterations in a row produced no measurable progress.`)
      return
    }
    if (state.lease.maxIterations > 0 && state.iterations.length >= state.lease.maxIterations) {
      stopWithReason(state, cwd, 'paused', 'iterations-exhausted',
        `The loop reached its limit of ${state.lease.maxIterations} iterations.`)
      return
    }

    const planner = plannerFor()
    if (!planner.available) {
      askForObjective(state, cwd, retry, false)
      return
    }

    let plan
    try {
      plan = await planner.plan({
        mission: state.mission,
        iterations: state.iterations,
        workspace: await workspaceSnapshot(cwd),
        facts: readFacts(cwd),
      })
    } catch (error) {
      state.status = 'escalated'
      state.pendingPlan = true
      state.escalation = {
        reasonCode: 'planner-failed',
        question: `The planner could not produce a valid plan (${render(error)}). Hand in the next objective, or resume after fixing the model route.`,
        at: Date.now(),
      }
      appendJournal(cwd, { loopId: state.loopId, kind: 'escalate', reasonCode: 'planner-failed', detail: render(error) })
      writeLoop(cwd, state)
      return
    }

    if (plan.action === 'done') {
      state.status = 'done'
      state.pendingPlan = false
      state.escalation = null
      state.stop = { reasonCode: 'mission-done', message: plan.rationale ?? 'The planner judged the mission complete.', at: Date.now() }
      appendJournal(cwd, { loopId: state.loopId, kind: 'done', rationale: plan.rationale ?? null })
      writeLoop(cwd, state)
      return
    }

    if (plan.action === 'give-up') {
      state.status = 'escalated'
      state.pendingPlan = true
      state.escalation = {
        reasonCode: 'planner-gave-up',
        question: plan.rationale ?? 'The planner recommended stopping. Continue with a new objective, or close the loop.',
        at: Date.now(),
      }
      appendJournal(cwd, { loopId: state.loopId, kind: 'escalate', reasonCode: 'planner-gave-up', rationale: plan.rationale ?? null })
      writeLoop(cwd, state)
      return
    }

    let created
    try {
      created = ctx.goals.create(agent, { objective: plan.objective })
    } catch (error) {
      state.status = 'escalated'
      state.pendingPlan = true
      state.escalation = {
        reasonCode: 'create-rejected',
        question: `The planned goal could not be created (${render(error)}). Inspect the goal slot, then hand in an objective.`,
        at: Date.now(),
      }
      appendJournal(cwd, { loopId: state.loopId, kind: 'escalate', reasonCode: 'create-rejected', detail: render(error) })
      writeLoop(cwd, state)
      return
    }

    const acceptance = plan.acceptance ?? { kind: 'manual' }
    state.iterations.push({
      index: state.iterations.length + 1,
      goalId: created.id,
      objective: plan.objective,
      acceptance,
      status: 'running',
      verification: null,
      evidence: null,
      startedAt: Date.now(),
    })
    state.status = 'running'
    state.pendingPlan = false
    state.escalation = null
    state.stop = null
    appendJournal(cwd, {
      loopId: state.loopId,
      kind: 'create',
      source: 'planner',
      goalId: created.id,
      objective: plan.objective,
      acceptance,
      rationale: plan.rationale ?? null,
    })
    writeLoop(cwd, state)
    requestTick(agent)
  }

  /**
   * Park the loop until a human hands in the next objective.
   * @param {object} state - loop record.
   * @param {string} cwd - working directory.
   * @param {boolean} retry - whether the previous attempt failed.
   * @param {boolean} plannerAvailable - whether planning was possible at all.
   * @returns {void}
   */
  function askForObjective(state, cwd, retry, plannerAvailable) {
    state.pendingPlan = true
    state.status = 'escalated'
    state.escalation = retry
      ? {
        reasonCode: 'acceptance-failed',
        question: 'The acceptance check failed. Hand in a narrower objective, or accept the current state.',
        at: Date.now(),
      }
      : {
        reasonCode: 'awaiting-next-objective',
        question: plannerAvailable
          ? 'The iteration is accepted. Hand in the next objective.'
          : 'The iteration is accepted, and no planner route is available. Hand in the next objective.',
        at: Date.now(),
      }
    appendJournal(cwd, { loopId: state.loopId, kind: 'awaiting-objective', retry, planner: plannerAvailable })
    writeLoop(cwd, state)
  }

  /**
   * Close the newest iteration and fold its outcome into the budget.
   * @param {object} state - loop record.
   * @param {boolean} failed - whether this attempt counts as a failure.
   * @returns {void}
   */
  function closeOpenIteration(state, failed) {
    const iteration = state.iterations.at(-1)
    if (iteration === undefined) return
    if (iteration.status === 'running') {
      iteration.status = failed ? 'failed' : 'succeeded'
      iteration.endedAt = Date.now()
    }
    const previous = state.iterations.at(-2)
    const stalled = previous !== undefined
      && previous.objective === iteration.objective
      && JSON.stringify(previous.evidence ?? null) === JSON.stringify(iteration.evidence ?? null)
    state.budget.consecutiveFailures = failed ? state.budget.consecutiveFailures + 1 : 0
    state.budget.consecutiveNoProgress = stalled ? state.budget.consecutiveNoProgress + 1 : 0
  }

  /**
   * Run one iteration's acceptance check.
   * @param {object|undefined} acceptance - recorded acceptance.
   * @param {string} cwd - working directory.
   * @returns {Promise<{result: 'pass'|'fail'|'manual', evidence: object|null}>} outcome.
   */
  async function runAcceptance(acceptance, cwd) {
    if (acceptance === undefined || acceptance === null || acceptance.kind !== 'command') {
      return { result: 'manual', evidence: null }
    }
    try {
      const { stdout, stderr } = await execAsync(acceptance.command, {
        cwd,
        timeout: ACCEPTANCE_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      })
      return {
        result: 'pass',
        evidence: { exitCode: 0, command: acceptance.command, output: tail(`${stdout}${stderr}`) },
      }
    } catch (error) {
      const failure = /** @type {{code?: unknown, stdout?: string, stderr?: string, killed?: boolean}} */ (error)
      return {
        result: 'fail',
        evidence: {
          exitCode: typeof failure.code === 'number' ? failure.code : null,
          timedOut: failure.killed === true,
          command: acceptance.command,
          output: tail(`${failure.stdout ?? ''}${failure.stderr ?? ''}`),
        },
      }
    }
  }

  /**
   * Pause a loop that was running when the process or plugin restarted.
   * @param {object} agent - live agent.
   * @returns {void}
   */
  function pauseOnLoad(agent) {
    const cwd = cwdOf(agent)
    const state = readLoop(cwd)
    if (state === null || state.status !== 'running' || !ownedBy(state, agent)) return
    state.status = 'paused'
    state.escalation = {
      reasonCode: 'restart',
      question: 'The harness restarted while this loop was running. Continue with /goal-loop resume, or hand in the next objective with /goal-loop next.',
      at: Date.now(),
    }
    appendJournal(cwd, { loopId: state.loopId, kind: 'escalate', reasonCode: 'restart' })
    writeLoop(cwd, state)
  }

  // --- wiring -------------------------------------------------------------

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') requestTick(agent)
  })

  ctx.on('goal/changed', ({ agent }) => {
    requestTick(agent)
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined || agent.session !== session) return
    runtimeFor(agent).lastTurnReason = event.data.reason.kind
  })

  ctx.on('agent/disposed', ({ agent }) => {
    runtimes.delete(agent)
  })

  ctx.effect(() => {
    for (const agent of ctx.agents.list()) {
      try {
        pauseOnLoad(agent)
      } catch (error) {
        ctx.logger.warn(`goal-loop: restart reconciliation failed: ${render(error)}`)
      }
    }
    return () => {
      for (const rt of runtimes.values()) rt.stopping = true
    }
  })

  const control = {
    cwdOf,
    sessionIdOf,
    readLoop,
    writeLoop,
    requestTick,
    plannerAvailable: () => plannerFor().available,
    /** Ask the planner once without touching the goal slot. */
    planPreview: async (agent, cwd) => {
      const state = readLoop(cwd)
      if (state === null) throw new Error('no loop is recorded here')
      const planner = plannerFor()
      if (!planner.available) throw new Error('no default model route is available for planning')
      return planner.plan({
        mission: state.mission,
        iterations: state.iterations,
        workspace: await workspaceSnapshot(cwd),
        facts: readFacts(cwd),
      })
    },
  }

  /**
   * Edit the loop's own knobs while it runs: mission, the open iteration's
   * acceptance check, and the lease. The goal's own objective is edited through
   * the goal surface, which owns that field.
   * @param {string} cwd - working directory.
   * @param {object|null} state - current record.
   * @param {object} agent - live agent.
   * @param {object} control - controller seam.
   * @param {object} body - request fields.
   * @returns {{kind: string, text: string}} result.
   */
  function updateLoop(cwd, state, agent, control, body) {
    if (state === null) return { kind: 'error', text: 'No loop is recorded here.' }
    if (state.sessionId !== control.sessionIdOf(agent)) {
      return { kind: 'error', text: 'This loop belongs to another session in this working directory.' }
    }
    if (state.status === 'done') return { kind: 'error', text: 'This loop already finished.' }

    const changed = []
    if (typeof body.mission === 'string') {
      const mission = body.mission.trim()
      if (mission.length === 0) return { kind: 'error', text: 'The mission cannot be empty.' }
      state.mission = mission
      changed.push('mission')
    }
    if (typeof body.acceptance === 'string') {
      const iteration = state.iterations.at(-1)
      if (iteration === undefined || iteration.status !== 'running') {
        return { kind: 'error', text: 'No running iteration has an acceptance check to edit.' }
      }
      const command = body.acceptance.trim()
      iteration.acceptance = command.length === 0 ? { kind: 'manual' } : { kind: 'command', command }
      changed.push('acceptance')
    }
    if (body.minutes !== undefined) {
      const minutes = Math.round(Number(body.minutes))
      if (!Number.isFinite(minutes) || minutes < 0) return { kind: 'error', text: 'minutes must be 0 or a positive number.' }
      state.lease.until = minutes === 0 ? 0 : Date.now() + Math.min(600, minutes) * 60_000
      changed.push('lease')
    }
    if (body.iterations !== undefined) {
      const iterations = Math.round(Number(body.iterations))
      if (!Number.isInteger(iterations) || iterations < 0) {
        return { kind: 'error', text: 'iterations must be 0 or a positive integer.' }
      }
      state.lease.maxIterations = iterations
      changed.push('iterations')
    }
    if (changed.length === 0) return { kind: 'error', text: 'Nothing to change.' }

    appendJournal(cwd, { loopId: state.loopId, kind: 'update', fields: changed })
    control.writeLoop(cwd, state)
    control.requestTick(agent)
    return { kind: 'success', text: `Updated ${changed.join(', ')}.` }
  }

  /**
   * Forget one finished loop record so its card disappears.
   * @param {string} cwd - working directory.
   * @param {object|null} state - current record.
   * @param {object} agent - live agent.
   * @param {object} control - controller seam.
   * @returns {{kind: string, text: string}} result.
   */
  function clearLoop(cwd, state, agent, control) {
    if (state === null) return { kind: 'success', text: 'No loop is recorded here.' }
    if (state.sessionId !== control.sessionIdOf(agent)) {
      return { kind: 'error', text: 'This loop belongs to another session in this working directory.' }
    }
    if (state.status === 'running') {
      return { kind: 'error', text: 'Stop the loop before clearing its record.' }
    }
    control.writeLoop(cwd, null)
    return { kind: 'success', text: 'Loop record cleared; the journal keeps its history.' }
  }

  /**
   * Answer one status-strip request: GET reads the loop, POST stops or resumes it.
   * @param {import('node:http').IncomingMessage} request - HTTP request.
   * @param {import('node:http').ServerResponse} response - HTTP response.
   * @returns {Promise<void>} after the response settled.
   */
  async function serveStatus(request, response) {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const send = (statusCode, payload) => {
      response.statusCode = statusCode
      response.setHeader('content-type', 'application/json; charset=utf-8')
      response.setHeader('cache-control', 'no-store')
      response.end(JSON.stringify(payload))
    }

    if (request.method === 'POST') {
      const contentType = String(request.headers['content-type'] ?? '')
      if (!contentType.startsWith('application/json')) {
        send(415, { ok: false, error: 'expected application/json' })
        return
      }
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > 8 * 1024) {
          send(413, { ok: false, error: 'body too large' })
          return
        }
        chunks.push(chunk)
      }
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        send(400, { ok: false, error: 'invalid JSON' })
        return
      }
      const agent = ctx.agents.get(String(body.session ?? ''))
      if (agent === undefined) {
        send(404, { ok: false, error: 'no live session' })
        return
      }
      const cwd = cwdOf(agent)
      const state = readLoop(cwd)
      const result = body.action === 'resume'
        ? resumeLoop(ctx, control, agent, cwd)
        : body.action === 'stop'
          ? stopLoop(ctx, control, agent, cwd)
          : body.action === 'clear'
            ? clearLoop(cwd, state, agent, control)
            : body.action === 'update'
              ? updateLoop(cwd, state, agent, control, body)
              : body.action === 'start'
                ? startLoopForm(ctx, control, agent, cwd, body)
              : body.action === 'next'
                ? nextLoopForm(ctx, control, agent, cwd, body)
                : { kind: 'error', text: `unknown action "${String(body.action)}"` }
      send(result.kind === 'success' ? 200 : 409, { ok: result.kind === 'success', text: result.text })
      return
    }

    const sessionId = url.searchParams.get('session') ?? ''
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      send(200, { version: 1, active: false, reason: 'no-session' })
      return
    }
    let goal = null
    try {
      goal = ctx.goals.get(agent) ?? null
    } catch {
      goal = null
    }
    send(200, buildStatus({
      state: readLoop(cwdOf(agent)),
      goal,
      sessionId,
      now: Date.now(),
    }))
  }

  // Authenticated JSON surface for the Web status strip. The Web server's default
  // auth rule applies, so the browser's existing session cookie is required.
  const webServer = ctx.get?.('webServer')
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/goal-loop/status',
      handler: serveStatus,
    }))
  }

  // Model-facing entry point: after a plan-mode conversation the model states
  // the mission itself. Authority mirrors the goal tools — a direct human turn
  // on a top-level agent — so the loop cannot be started by the model alone.
  const tools = ctx.get?.('tools')
  if (tools !== undefined) {
    ctx.effect(() => tools.register({
      name: 'start_goal_loop',
      description: [
        'Start a supervising loop on a mission agreed with the user in conversation.',
        'Use it only when the user has clearly asked for a long-running series of steps.',
        'The loop proposes each phase objective itself and verifies it with an executable check.',
      ].join(' '),
      parameters: {
        mission: {
          type: 'string',
          required: true,
          description: 'The overall goal in one sentence, phrased as an outcome.',
        },
        max_iterations: {
          type: 'integer',
          description: 'Optional phase cap; omit for no cap.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          // Value schemas reject `required` on scalar properties; the executor
          // always returns all three, so the shape is enforced by construction.
          properties: {
            loopId: { type: 'string' },
            mission: { type: 'string' },
            status: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: (args, exec) => {
        const agent = exec?.agent
        if (agent === undefined || ctx.agents.get(agent.id) !== agent
          || agent.status !== 'running' || ctx.agents.currentInitiator() !== agent
          || agent.session?.header?.origin === 'subagent') {
          throw new Error('start_goal_loop requires the exact live calling agent inside its active driver')
        }
        const boundary = ctx.agents.turnBoundaryOf(agent.session)
        if (boundary.openTurnStartSeq === null) throw new Error('start_goal_loop requires an open model turn')
        const events = agent.session.snapshotEvents()
        let human = false
        for (let seq = boundary.openTurnStartSeq + 1; seq < events.length; seq += 1) {
          const event = events[seq]
          if (event?.type === 'user/message' && event.data.source.kind === 'user') {
            human = true
            break
          }
        }
        if (!human) throw new Error('start_goal_loop requires a direct human turn on a top-level agent')

        const cwd = cwdOf(agent)
        const existing = readLoop(cwd)
        if (existing !== null && existing.status === 'running') {
          throw new Error('a loop is already running in this working directory')
        }
        const mission = String(args?.mission ?? '').trim()
        if (mission.length === 0) throw new Error('mission must be a non-empty string')
        const maxIterations = Number.isInteger(args?.max_iterations) && args.max_iterations > 0
          ? args.max_iterations
          : 0

        const state = newState({
          mission,
          sessionId: sessionIdOf(agent),
          now: Date.now(),
          maxIterations,
          until: 0,
        })
        state.pendingPlan = true
        appendJournal(cwd, { loopId: state.loopId, kind: 'start', mission, maxIterations, until: 0, goalId: null })
        writeLoop(cwd, state)
        requestTick(agent)
        return Promise.resolve({ loopId: state.loopId, mission, status: 'running' })
      },
    }))
  }

  ctx.effect(() => registerGoalLoopCommand(ctx, control))
}

/**
 * Render an unexpected thrown value.
 * @param {unknown} value - thrown value.
 * @returns {string} message.
 */
function render(value) {
  return value instanceof Error ? value.message : String(value)
}
