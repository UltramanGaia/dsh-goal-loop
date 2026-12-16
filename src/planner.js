/**
 * Isolated planning step for the next loop iteration.
 *
 * The planner never sees the conversation. It receives the mission, a compact
 * journal of past iterations, and the current workspace state, then returns one
 * strict JSON plan. A reply that cannot be validated is a failure, not a guess.
 *
 * @module dsh-goal-loop/planner
 */

import { exec } from 'node:child_process'
import { promisify } from 'node:util'

const execAsync = promisify(exec)

/** Wall-clock cap on one planning call. */
export const PLANNER_TIMEOUT_MS = 120_000

/** Largest workspace snapshot handed to the planner. */
export const MAX_SNAPSHOT_CHARS = 4_000

/** Largest acceptance output repeated per past iteration. */
const MAX_EVIDENCE_CHARS = 600

/** How many past iterations are summarized. */
const HISTORY_DEPTH = 5

/** Allowed planner actions. */
export const PLAN_ACTIONS = Object.freeze(['next', 'retry', 'done', 'give-up'])

const SYSTEM_PROMPT = [
  'You are the planning step of a supervising loop. A goal just ended; decide what the mission needs next.',
  'You do not execute work and you have no conversation history. Judge only from the supplied mission, iteration journal, and workspace snapshot.',
  '',
  'Rules:',
  '- Propose exactly one next objective, small enough to finish in one goal of a few rounds.',
  '- Prefer an objective whose result an executable command can verify, and give that command in acceptance.command.',
  '- The acceptance command must exit non-zero when the objective is not met. Never pipe it through tail, head, or grep in a way that lets the last pipeline stage hide a failure.',
  '- When the check is a test runner, pass an explicit file or no path: `node --test` (whole suite) or `node --test test/x.test.js`. Never `node --test test/` — the runner treats a bare directory as a module path and fails.',
  '- projectFacts describes the repository as it exists (package scripts, whether it has an executable entry, listed files, and maintainer notes). Do not propose work that contradicts them: if there is no executable entry, do not ask anyone to drive a CLI.',
  '- Use "retry" only when the same objective should be attempted again after a failed check; make it narrower.',
  '- Use "done" only when the mission is complete, and "give-up" when continuing would be wrong.',
  '- Never propose destructive or irreversible actions (publishing, deleting outside the workspace, pushing, spending money).',
  '',
  'Reply with only a JSON object, no prose and no code fence:',
  '{"action":"next|retry|done|give-up","objective":"one sentence","acceptance":{"kind":"command","command":"shell command"},"rationale":"one sentence"}',
  'Omit "objective" and "acceptance" for done and give-up. Use {"kind":"manual"} only when no command can decide it.',
].join('\n')

/**
 * Build the planner's exact input.
 * @param {{mission: string, iterations: object[], workspace: string}} input - loop facts.
 * @returns {{system: string, text: string}} model-visible prompt parts.
 */
export function buildPlannerPrompt({ mission, iterations, workspace, facts }) {
  const history = iterations.slice(-HISTORY_DEPTH).map(iteration => ({
    index: iteration.index,
    objective: iteration.objective,
    status: iteration.status,
    verification: iteration.verification ?? null,
    evidence: typeof iteration.evidence?.output === 'string'
      ? iteration.evidence.output.slice(-MAX_EVIDENCE_CHARS)
      : null,
  }))
  return {
    system: SYSTEM_PROMPT,
    text: JSON.stringify({
      mission,
      ...facts === undefined || facts === null ? {} : { projectFacts: facts },
      iterations: history,
      workspace,
    }, null, 2),
  }
}

/**
 * Extract one JSON object from a model reply.
 * @param {string} text - raw reply.
 * @returns {unknown} parsed value.
 * @throws {Error} when no JSON object is present or it cannot be parsed.
 */
export function extractJson(text) {
  if (typeof text !== 'string') throw new Error('planner reply is not text')
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first < 0 || last <= first) throw new Error('planner reply contains no JSON object')
  try {
    return JSON.parse(text.slice(first, last + 1))
  } catch {
    throw new Error('planner reply is not valid JSON')
  }
}

/**
 * Validate one planner reply into a usable plan.
 * @param {string} text - raw model reply.
 * @returns {{action: string, objective?: string, acceptance?: object, rationale?: string}} plan.
 * @throws {Error} when the reply violates the plan contract.
 */
export function parsePlan(text) {
  const value = extractJson(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('plan must be a JSON object')
  const action = value.action
  if (!PLAN_ACTIONS.includes(action)) throw new Error(`plan action must be one of ${PLAN_ACTIONS.join(', ')}`)

  const plan = { action }
  if (typeof value.rationale === 'string' && value.rationale.trim().length > 0) plan.rationale = value.rationale.trim()

  if (action === 'next' || action === 'retry') {
    if (typeof value.objective !== 'string' || value.objective.trim().length === 0) {
      throw new Error('plan objective must be a non-empty string')
    }
    plan.objective = value.objective.trim()
    plan.acceptance = normalizeAcceptance(value.acceptance)
  }
  return plan
}

/**
 * Normalize a planner acceptance into the recorded shape.
 * @param {unknown} acceptance - candidate.
 * @returns {{kind: 'manual'}|{kind: 'command', command: string}} acceptance.
 * @throws {Error} when the candidate is neither omitted, manual, nor a command.
 */
export function normalizeAcceptance(acceptance) {
  if (acceptance === undefined || acceptance === null) return { kind: 'manual' }
  if (typeof acceptance !== 'object') throw new Error('plan acceptance must be an object')
  if (acceptance.kind === 'manual') return { kind: 'manual' }
  if (acceptance.kind !== 'command') throw new Error('plan acceptance kind must be "command" or "manual"')
  if (typeof acceptance.command !== 'string' || acceptance.command.trim().length === 0) {
    throw new Error('plan acceptance command must be a non-empty string')
  }
  return { kind: 'command', command: acceptance.command.trim() }
}

/**
 * Read a bounded, useful picture of the working directory.
 * @param {string} cwd - working directory.
 * @returns {Promise<string>} snapshot text.
 */
export async function workspaceSnapshot(cwd) {
  try {
    const { stdout } = await execAsync('git status --short && git log --oneline -5', {
      cwd,
      timeout: 15_000,
      maxBuffer: 1 << 20,
    })
    return stdout.slice(0, MAX_SNAPSHOT_CHARS)
  } catch (error) {
    return `(workspace snapshot unavailable: ${error instanceof Error ? error.message : String(error)})`
  }
}

/**
 * Wrap the composed model route in a planner.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {{available: boolean, plan: Function}} planner.
 */
export function createPlanner(ctx) {
  /**
   * Current default model route, if the profile exposes one.
   * @returns {{provider: string, model: string}|null} route.
   */
  function route() {
    try {
      const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
      if (selection !== undefined && selection !== null
        && typeof selection.provider === 'string' && typeof selection.model === 'string') {
        return { provider: selection.provider, model: selection.model }
      }
    } catch {
      // A missing or failing selection service simply disables planning.
    }
    return null
  }

  return {
    get available() {
      return route() !== null && ctx.get?.('llm') !== undefined
    },

    /**
     * Ask for one plan.
     * @param {{mission: string, iterations: object[], workspace: string}} input - loop facts.
     * @param {AbortSignal} [signal] - caller cancellation.
     * @returns {Promise<object>} validated plan.
     */
    async plan(input, signal) {
      const selected = route()
      if (selected === null) throw new Error('no default model route is available')
      const llm = ctx.get?.('llm')
      if (llm === undefined) throw new Error('the llm service is not composed')

      const timeout = AbortSignal.timeout(PLANNER_TIMEOUT_MS)
      const callSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      // The output cap must belong to the prepared config: the service rejects
      // a stream whose call config differs from the one it resolved.
      const prepared = await llm.prepareCall({ ...selected, maxTokens: 1_200 }, callSignal)
      const { system, text } = buildPlannerPrompt(input)

      let reply = ''
      const stream = prepared.stream({
        ...prepared.config,
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        system,
        signal: callSignal,
      })
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') reply += chunk.text
      }
      return parsePlan(reply)
    },
  }
}
