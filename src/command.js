/**
 * Human-facing `/goal-loop` command: the only place a loop is authorized,
 * advanced, inspected, or stopped.
 *
 * @module dsh-goal-loop/command
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { appendJournal, newState, readJournal } from './state.js'

const USAGE = [
  'Usage:',
  '  /goal-loop start "<mission>" [--next "<first objective>"] [--until 2h|none] [--iterations 8|0] [--accept "<command>"]',
  '  (--until defaults to none and --iterations to 0: both uncapped)',
  '  /goal-loop next "<objective>" [--accept "<command>"] [--rounds 24]',
  '  /goal-loop plan [--json] | status | journal [n] | resume | stop',
].join('\n')

const DEFAULT_MAX_ITERATIONS = 0
const DEFAULT_LEASE = 'none'

/**
 * Register the command against a composed command adapter.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{cwdOf: Function, readLoop: Function, writeLoop: Function, requestTick: Function}} control - controller seam.
 * @returns {() => void} the unregister disposer.
 */
export function registerGoalLoopCommand(ctx, control) {
  return ctx.commands.register({
    definitionId: 'dsh-goal-loop',
    name: 'goal-loop',
    description: 'Supervise a series of goals: verify each outcome, then hand in the next objective',
    input: { hint: '[start "<mission>"|next "<objective>"|plan|status|journal [n]|resume|stop]' },
    handler: invocation => handle(ctx, control, invocation),
  })
}

/**
 * Split command input into tokens, honoring single and double quotes.
 * @param {string} input - raw input after the command name.
 * @returns {string[]} tokens.
 */
function tokenize(input) {
  const tokens = []
  let current = ''
  let quote = null
  let started = false
  for (const character of input) {
    if (quote !== null) {
      if (character === quote) quote = null
      else current += character
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      started = true
      continue
    }
    if (/\s/u.test(character)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += character
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

/**
 * Separate positional words from `--flag value` pairs.
 * @param {string[]} tokens - tokenized input.
 * @returns {{positional: string[], flags: Record<string, string>}} parsed parts.
 */
function parseTokens(tokens) {
  const positional = []
  const flags = {}
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.startsWith('--') && token.length > 2) {
      const name = token.slice(2).toLowerCase()
      const next = tokens[index + 1]
      if (next === undefined || next.startsWith('--')) {
        flags[name] = ''
      } else {
        flags[name] = next
        index += 1
      }
      continue
    }
    positional.push(token)
  }
  return { positional, flags }
}

/**
 * Parse `2h`, `90m`, `1h30m`, `45s`.
 * @param {string} text - duration text.
 * @returns {number|null} milliseconds, or null when unparsable.
 */
function parseDuration(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return null
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/u.exec(text.trim().toLowerCase())
  if (match === null) return null
  const [, hours, minutes, seconds] = match
  if (hours === undefined && minutes === undefined && seconds === undefined) return null
  return (Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000
}

/**
 * Normalize one acceptance option into a recorded acceptance.
 * @param {string|undefined} command - value of `--accept`.
 * @returns {{kind: 'manual'}|{kind: 'command', command: string}} acceptance.
 */
function acceptanceOf(command) {
  if (typeof command === 'string' && command.trim().length > 0) return { kind: 'command', command: command.trim() }
  return { kind: 'manual' }
}

/**
 * Read the current goal without throwing.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} agent - live agent.
 * @returns {object|null} goal view.
 */
function currentGoal(ctx, agent) {
  try {
    return ctx.goals.get(agent) ?? null
  } catch {
    return null
  }
}

/**
 * Handle one `/goal-loop` invocation.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} control - controller seam.
 * @param {{agent: object, rawInput: string}} invocation - command invocation.
 * @returns {{kind: string, text: string}} command result.
 */
function handle(ctx, control, invocation) {
  const { positional, flags } = parseTokens(tokenize(invocation.rawInput ?? ''))
  const verb = (positional[0] ?? 'status').toLowerCase()
  const agent = invocation.agent
  const cwd = control.cwdOf(agent)
  const state = control.readLoop(cwd)
  const args = positional.slice(1)
  const ownedBySession = state === null || state.sessionId === control.sessionIdOf(agent)
  const foreign = 'This loop belongs to another session in this working directory. Start a new loop here with /goal-loop start.'

  try {
    switch (verb) {
      case 'status':
        return { kind: 'success', text: renderStatus(ctx, state, agent, cwd, ownedBySession) }

      case 'plan':
        return previewPlan(control, { agent, cwd, flags, state })

      case 'journal': {
        const count = Number.parseInt(args[0] ?? '10', 10)
        return { kind: 'success', text: renderJournal(cwd, Number.isFinite(count) ? count : 10) }
      }

      case 'start':
        return start(ctx, control, { agent, cwd, args, flags, state })

      case 'next':
        if (!ownedBySession) return { kind: 'error', text: foreign }
        return next(ctx, control, { agent, cwd, args, flags, state })

      case 'stop':
        return stopLoop(ctx, control, agent, cwd)

      case 'resume':
        return resumeLoop(ctx, control, agent, cwd)

      default:
        return { kind: 'error', text: `Unknown subcommand "${verb}".\n${USAGE}` }
    }
  } catch (error) {
    return { kind: 'error', text: `goal-loop failed: ${messageOf(error)}` }
  }
}

/**
 * Ask the planner once and render its answer without touching the goal slot.
 * @param {object} control - controller seam.
 * @param {{agent: object, cwd: string, flags: Record<string,string>, state: object|null}} parts - invocation parts.
 * @returns {Promise<{kind: string, text: string}>} command result.
 */
async function previewPlan(control, { agent, cwd, flags, state }) {
  if (state === null) return { kind: 'error', text: 'No loop is recorded here. Start one with /goal-loop start "<mission>".' }
  let plan
  try {
    plan = await control.planPreview(agent, cwd)
  } catch (error) {
    return { kind: 'error', text: `Planning failed: ${messageOf(error)}` }
  }
  if ('json' in flags) return { kind: 'success', text: JSON.stringify(plan, null, 2) }
  const lines = [`next action: ${plan.action}`]
  if (plan.objective !== undefined) lines.push(`objective: ${plan.objective}`)
  if (plan.acceptance !== undefined) {
    lines.push(`acceptance: ${plan.acceptance.kind === 'command' ? plan.acceptance.command : plan.acceptance.kind}`)
  }
  if (plan.rationale !== undefined) lines.push(`why: ${plan.rationale}`)
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * Authorize a new loop and adopt whatever goal already occupies the slot.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} control - controller seam.
 * @param {object} args - invocation parts.
 * @returns {{kind: string, text: string}} command result.
 */
function start(ctx, control, { agent, cwd, args, flags, state }) {
  if (state !== null && state.status === 'running') {
    const owner = state.sessionId === control.sessionIdOf(agent) ? 'this session' : `session ${state.sessionId}`
    return {
      kind: 'error',
      text: `A loop is already running for ${owner}. Stop it there, or delete .goal-loop/state.json in this working directory to abandon it.`,
    }
  }
  const mission = args.join(' ').trim()
  if (mission.length === 0) return { kind: 'error', text: `Starting a loop needs a mission.\n${USAGE}` }

  const untilText = String(flags.until ?? DEFAULT_LEASE).trim().toLowerCase()
  const unlimitedTime = untilText === 'none' || untilText === 'off' || untilText === '0'
  const untilMs = unlimitedTime ? 0 : parseDuration(untilText)
  if (untilMs === null) {
    return { kind: 'error', text: `Cannot parse --until "${flags.until}". Use 90m, 2h, or none.` }
  }
  const maxIterations = flags.iterations === undefined ? DEFAULT_MAX_ITERATIONS : Number.parseInt(flags.iterations, 10)
  if (!Number.isInteger(maxIterations) || maxIterations < 0) {
    return { kind: 'error', text: '--iterations must be 0 (no cap) or a positive integer.' }
  }

  const now = Date.now()
  const nextState = newState({
    mission,
    sessionId: control.sessionIdOf(agent),
    now,
    maxIterations,
    until: unlimitedTime ? 0 : now + untilMs,
  })
  const acceptance = acceptanceOf(flags.accept)
  const goal = currentGoal(ctx, agent)
  const explicitObjective = typeof flags.next === 'string' && flags.next.trim().length > 0
  let opened = goal

  // With a planner available, phase one is the planner's call: the mission says
  // where to go, it decides what the first step is.
  if (!explicitObjective && (goal === null || goal.phase === 'complete')
    && typeof control.plannerAvailable === 'function' && control.plannerAvailable()) {
    nextState.pendingPlan = true
    nextState.status = 'running'
    appendJournal(cwd, {
      loopId: nextState.loopId,
      kind: 'start',
      mission,
      maxIterations,
      until: nextState.lease.until,
      goalId: null,
    })
    control.writeLoop(cwd, nextState)
    control.requestTick(agent)
    return {
      kind: 'success',
      text: `Loop authorized for ${Math.round(untilMs / 60000)} min. The planner is choosing the first phase objective.`,
    }
  }

  if (goal !== null && goal.phase !== 'complete') {
    nextState.iterations.push({
      index: 1,
      goalId: goal.id,
      objective: goal.objective,
      acceptance,
      status: 'running',
      verification: null,
      evidence: null,
      startedAt: now,
    })
  } else {
    // Starting a loop always opens a first goal, so the command has a visible
    // effect instead of parking the loop until a second command arrives.
    const objective = (flags.next ?? '').trim().length > 0 ? flags.next.trim() : mission
    opened = ctx.goals.create(agent, { objective })
    nextState.iterations.push({
      index: 1,
      goalId: opened.id,
      objective,
      acceptance,
      status: 'running',
      verification: null,
      evidence: null,
      startedAt: now,
    })
  }
  nextState.pendingPlan = false
  nextState.status = 'running'

  appendJournal(cwd, { loopId: nextState.loopId, kind: 'start', mission, maxIterations, until: nextState.lease.until, goalId: opened?.id ?? null })
  if (goal === null || goal.phase === 'complete') {
    // The goal opened by this command gets its own record, so every goal in the
    // journal has a `create` line whether it came from start, next, or the planner.
    appendJournal(cwd, { loopId: nextState.loopId, kind: 'create', goalId: opened.id, objective: opened.objective, acceptance })
  }
  control.writeLoop(cwd, nextState)
  control.requestTick(agent)

  return {
    kind: 'success',
    text: [
      unlimitedTime
        ? `Loop authorized with no time limit, ${maxIterations === 0 ? 'no iteration cap' : `up to ${maxIterations} iterations`}.`
        : `Loop authorized for ${Math.round(untilMs / 60000)} min, ${maxIterations === 0 ? 'no iteration cap' : `up to ${maxIterations} iterations`}.`,
      goal !== null && goal.phase !== 'complete'
        ? `Adopted the running goal "${opened.id}" as iteration 1.`
        : `Iteration 1 started as goal "${opened.id}": ${opened.objective}`,
      'Goal rounds start on their own. When this goal ends, the loop verifies it and waits for /goal-loop next.',
    ].join('\n'),
  }
}

/**
 * Hand in the next objective as a fresh goal.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} control - controller seam.
 * @param {object} args - invocation parts.
 * @returns {{kind: string, text: string}} command result.
 */
function next(ctx, control, { agent, cwd, args, flags, state }) {
  if (state === null) return { kind: 'error', text: 'No loop is recorded here. Start one with /goal-loop start "<mission>".' }
  if (agent.status !== 'idle') return { kind: 'error', text: 'The agent is busy. Hand in the next objective once it is idle.' }
  const objective = args.join(' ').trim()
  if (objective.length === 0) return { kind: 'error', text: `Handing in an objective needs text.\n${USAGE}` }
  if (state.lease.maxIterations > 0 && state.iterations.length >= state.lease.maxIterations) {
    return { kind: 'error', text: `This loop already started ${state.iterations.length} iterations of its ${state.lease.maxIterations}-iteration lease. Start a new loop.` }
  }

  const goal = currentGoal(ctx, agent)
  if (goal !== null && goal.phase !== 'complete') {
    return {
      kind: 'error',
      text: `A goal is already ${goal.phase} ("${goal.id}"). The loop leaves unfinished goals untouched; clear it with /goal clear first, or wait for it to finish.`,
    }
  }

  const rounds = flags.rounds === undefined ? undefined : Number.parseInt(flags.rounds, 10)
  if (rounds !== undefined && (!Number.isInteger(rounds) || rounds <= 0)) {
    return { kind: 'error', text: '--rounds must be a positive integer.' }
  }

  // Handing in an objective accepts the previous iteration, so close it as succeeded.
  const previous = state.iterations.at(-1)
  if (previous !== undefined && previous.status === 'running') {
    previous.status = 'succeeded'
    previous.endedAt = Date.now()
    previous.verification = previous.verification ?? 'manual'
  }

  const created = ctx.goals.create(agent, rounds === undefined ? { objective } : { objective, maxGoalRounds: rounds })
  state.iterations.push({
    index: state.iterations.length + 1,
    goalId: created.id,
    objective,
    acceptance: acceptanceOf(flags.accept),
    status: 'running',
    verification: null,
    evidence: null,
    startedAt: Date.now(),
  })
  state.status = 'running'
  state.pendingPlan = false
  state.escalation = null
  state.stop = null
  appendJournal(cwd, { loopId: state.loopId, kind: 'create', goalId: created.id, objective, acceptance: state.iterations.at(-1).acceptance })
  control.writeLoop(cwd, state)
  control.requestTick(agent)

  return {
    kind: 'success',
    text: `Iteration ${state.iterations.length} started as goal "${created.id}".`,
  }
}

/**
 * Render the loop's current state.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object|null} state - loop record.
 * @param {object} agent - live agent.
 * @param {string} cwd - working directory.
 * @returns {string} status text.
 */
function renderStatus(ctx, state, agent, cwd, ownedBySession) {
  if (state === null) {
    return `No loop is recorded in ${cwd}.\nStart one with /goal-loop start "<mission>".`
  }
  const goal = currentGoal(ctx, agent)
  const lines = [
    `Loop ${state.loopId} — ${state.status}`,
    `mission: ${state.mission}`,
  ]
  if (!ownedBySession) lines.push(`note: this loop belongs to session ${state.sessionId}, so it will not act here.`)
  if (state.escalation !== null && state.escalation !== undefined) {
    lines.push(`NEEDS YOU [${state.escalation.reasonCode}]: ${state.escalation.question}`)
    if (state.escalation.reasonCode === 'awaiting-next-objective' || state.escalation.reasonCode === 'needs-human-verdict') {
      lines.push('  next: /goal-loop next "<objective>" [--accept "<command>"]')
    } else {
      lines.push('  next: fix the cause, then /goal-loop resume')
    }
  }
  if (state.stop !== null && state.stop !== undefined) lines.push(`stopped: ${state.stop.reasonCode} — ${state.stop.message}`)
  lines.push(
    `iteration: ${state.iterations.length}/${state.lease.maxIterations}   lease ends: ${state.lease.until === 0 ? 'never' : new Date(state.lease.until).toLocaleString()}`,
    `goal: ${goal === null ? 'none' : `${goal.phase}/${goal.activation} rounds ${goal.roundsStarted}/${goal.maxGoalRounds}`}`,
  )
  const last = state.iterations.at(-1)
  if (last !== undefined) lines.push(`last iteration: #${last.index} ${last.status}${last.verification === null ? '' : ` (${last.verification})`}`)
  lines.push(
    `budget: failures ${state.budget.consecutiveFailures}, no-progress ${state.budget.consecutiveNoProgress}`,
    `last decision: ${state.lastDecision === null ? 'none' : `${state.lastDecision.kind}${state.lastDecision.detail === null ? '' : ` (${state.lastDecision.detail})`}`}`,
  )
  return lines.join('\n')
}

/**
 * Render the newest journal entries, reporting skipped damage instead of hiding it.
 * @param {string} cwd - working directory.
 * @param {number} count - how many entries to show.
 * @returns {string} journal text.
 */
function renderJournal(cwd, count) {
  let journal
  try {
    journal = readJournal(cwd)
  } catch (error) {
    return `Cannot read the journal: ${messageOf(error)}`
  }
  const { entries, damaged } = journal
  if (entries.length === 0 && damaged === 0) return 'No journal entries yet.'

  const slice = entries.slice(-Math.max(1, Math.min(count, 100)))
  const lines = slice.map(entry => {
    const { at, kind, loopId, ...rest } = entry
    const detail = Object.entries(rest)
      .map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
      .join(' ')
    const owner = loopId === null ? 'legacy' : String(loopId).slice(-6)
    const time = typeof at === 'number' ? new Date(at).toLocaleTimeString() : '?'
    return `${time}  ${String(kind ?? '?').padEnd(18)} [${owner}] ${detail}`
  })
  if (damaged > 0) lines.push(`（另有 ${damaged} 行无法解析，已跳过）`)
  return lines.join('\n')
}

/**
 * Extract a readable message from an unexpected thrown value.
 * @param {unknown} error - thrown value.
 * @returns {string} message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Stop one loop without touching the current goal's durable phase.
 * Shared by `/goal-loop stop` and the Web status strip's stop button.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} control - controller seam.
 * @param {object} agent - live agent.
 * @param {string} cwd - working directory.
 * @returns {{kind: string, text: string}} command result.
 */
export function stopLoop(ctx, control, agent, cwd) {
  const state = control.readLoop(cwd)
  if (state === null) return { kind: 'error', text: 'No loop is recorded here.' }
  if (state.sessionId !== control.sessionIdOf(agent)) {
    return { kind: 'error', text: 'This loop belongs to another session in this working directory.' }
  }
  state.status = 'paused'
  state.stop = { reasonCode: 'human-stop', message: 'Stopped from the status strip or command line.', at: Date.now() }
  state.escalation = null
  try {
    ctx.goals.disarm(agent)
  } catch {
    // A missing live goal needs no disarm.
  }
  appendJournal(cwd, { loopId: state.loopId, kind: 'stop', reasonCode: 'human-stop' })
  control.writeLoop(cwd, state)
  return {
    kind: 'success',
    text: 'Loop stopped. The current goal keeps its durable phase, but no round will start until /goal-loop resume.',
  }
}

/**
 * Resume one loop and rearm its goal.
 * Shared by `/goal-loop resume` and the Web status strip's resume button.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} control - controller seam.
 * @param {object} agent - live agent.
 * @param {string} cwd - working directory.
 * @returns {{kind: string, text: string}} command result.
 */
export function resumeLoop(ctx, control, agent, cwd) {
  const state = control.readLoop(cwd)
  if (state === null) return { kind: 'error', text: 'No loop is recorded here. Start one with /goal-loop start "<mission>".' }
  if (state.sessionId !== control.sessionIdOf(agent)) {
    return { kind: 'error', text: 'This loop belongs to another session in this working directory.' }
  }
  if (state.status === 'running') return { kind: 'success', text: 'The loop is already running.' }
  if (state.lease.until > 0 && Date.now() >= state.lease.until) {
    return { kind: 'error', text: 'The lease for this loop expired. Start a new loop with /goal-loop start.' }
  }
  const goal = currentGoal(ctx, agent)
  if (goal !== null && goal.phase !== 'complete') {
    try {
      ctx.goals.resume(agent, { id: goal.id, revision: goal.revision })
    } catch (error) {
      return { kind: 'error', text: `Cannot resume the current goal: ${messageOf(error)}` }
    }
  }
  state.status = 'running'
  state.escalation = null
  state.stop = null
  appendJournal(cwd, { loopId: state.loopId, kind: 'resume', goalId: goal?.id ?? null })
  control.writeLoop(cwd, state)
  control.requestTick(agent)
  return {
    kind: 'success',
    text: `Loop resumed (iteration ${state.iterations.length}${state.lease.maxIterations === 0 ? '' : `/${state.lease.maxIterations}`}).`,
  }
}


/**
 * Guess the repository's own test command, so a one-field start still verifies.
 *
 * The default is deliberately conservative: a declared `test` script wins, then a
 * `test/` directory with Node's runner, and otherwise the check stays manual —
 * the loop must never invent an acceptance that cannot fail.
 *
 * @param {string} cwd - working directory.
 * @returns {{kind: 'manual'}|{kind: 'command', command: string}} acceptance.
 */
export function detectAcceptance(cwd) {
  try {
    const manifest = join(cwd, 'package.json')
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
      if (pkg.scripts !== null && typeof pkg.scripts === 'object'
        && typeof pkg.scripts.test === 'string' && pkg.scripts.test.trim().length > 0) {
        return { kind: 'command', command: 'npm test' }
      }
    }
  } catch {
    // An unreadable manifest simply falls through to the next guess.
  }
  if (existsSync(join(cwd, 'test'))) return { kind: 'command', command: 'node --test' }
  return { kind: 'manual' }
}

/**
 * Start a loop from structured fields instead of command text.
 * Shared with the Web start form so both surfaces apply the same rules.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} control - controller seam.
 * @param {object} agent - live agent.
 * @param {string} cwd - working directory.
 * @param {{mission: string, objective?: string, acceptance?: string, minutes?: number, iterations?: number}} form - validated form values.
 * @returns {{kind: string, text: string}} result.
 */
export function startLoopForm(ctx, control, agent, cwd, form) {
  const minutes = Math.round(Number(form.minutes))
  const iterations = Math.round(Number(form.iterations))
  const flags = {
    until: Number.isFinite(minutes) && minutes <= 0 ? 'none' : `${Math.min(600, Math.max(1, minutes || 60))}m`,
    iterations: String(Number.isFinite(iterations) && iterations <= 0 ? 0 : Math.min(1000, Math.max(1, iterations || 6))),
  }
  if (typeof form.objective === 'string' && form.objective.trim().length > 0) flags.next = form.objective.trim()
  const typed = typeof form.acceptance === 'string' ? form.acceptance.trim() : ''
  const acceptance = typed.length > 0
    ? { kind: 'command', command: typed }
    : form.autoAcceptance === false ? { kind: 'manual' } : detectAcceptance(cwd)
  if (acceptance.kind === 'command') flags.accept = acceptance.command
  return start(ctx, control, {
    agent,
    cwd,
    args: [String(form.mission ?? '').trim()],
    flags,
    state: control.readLoop(cwd),
  })
}

/**
 * Hand in the next objective from structured fields instead of command text.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} control - controller seam.
 * @param {object} agent - live agent.
 * @param {string} cwd - working directory.
 * @param {{objective: string, acceptance?: string}} form - validated form values.
 * @returns {{kind: string, text: string}} result.
 */
export function nextLoopForm(ctx, control, agent, cwd, form) {
  const flags = {}
  if (typeof form.acceptance === 'string' && form.acceptance.trim().length > 0) flags.accept = form.acceptance.trim()
  return next(ctx, control, {
    agent,
    cwd,
    args: [String(form.objective ?? '').trim()],
    flags,
    state: control.readLoop(cwd),
  })
}
