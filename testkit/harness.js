import assert from 'node:assert/strict'
import { apply } from '../src/index.js'
import { loadState } from '../src/state.js'

/**
 * Minimal goal service that mirrors the durable rules the loop relies on.
 * @returns {object} fake goals service.
 */
function fakeGoals() {
  const store = new Map()
  let nextId = 1
  return {
    store,
    get(agent) {
      const goal = store.get(agent.id)
      return goal === undefined ? undefined : { ...goal }
    },
    create(agent, request) {
      const current = store.get(agent.id)
      if (current !== undefined && current.phase !== 'complete') {
        throw new Error(`goal "${current.id}" already exists with phase "${current.phase}"`)
      }
      const goal = {
        id: `goal-${nextId++}`,
        revision: 1,
        objective: request.objective,
        phase: 'active',
        activation: 'armed',
        roundsStarted: 0,
        maxGoalRounds: request.maxGoalRounds ?? 256,
      }
      store.set(agent.id, goal)
      return { ...goal }
    },
    resume(agent, ref) {
      const goal = store.get(agent.id)
      assert.equal(goal.id, ref.id)
      goal.phase = 'active'
      goal.activation = 'armed'
      goal.revision += 1
      return { ...goal }
    },
    clear(agent) {
      store.delete(agent.id)
    },
    disarm(agent) {
      const goal = store.get(agent.id)
      if (goal !== undefined) goal.activation = 'disarmed'
    },
  }
}

/**
 * Build a minimal Cordis-like context around one agent.
 * @param {string} cwd - working directory.
 * @returns {object} composed fake context and helpers.
 */
function harness(cwd, sessionId = 'session-1', services = {}) {
  const agent = {
    // In DSH an Agent id is its SessionId; the fake keeps the same invariant.
    id: sessionId,
    status: 'idle',
    session: { header: { id: sessionId, cwd } },
    inbox: { nextTurn: [], nextStep: [] },
  }
  const listeners = new Map()
  const commands = new Map()
  const routes = new Map()
  const goals = fakeGoals()
  const allServices = {
    ...services,
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }
  const ctx = {
    logger: { warn() {} },
    agents: {
      get: id => (id === agent.id ? agent : undefined),
      list: () => [agent],
    },
    goals,
    commands: {
      register(definition) {
        commands.set(definition.name, definition.handler)
        return () => commands.delete(definition.name)
      },
    },
    get(name) {
      return allServices[name]
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(listener)
    },
    effect(factory) {
      const cleanup = factory()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
  }
  apply(ctx)
  return {
    ctx,
    agent,
    goals,
    command: input => commands.get('goal-loop')({ agent, rawInput: input }),
    route: path => routes.get(path),
    /** Drive one HTTP request through the registered route. */
    request: async (method, path, body) => {
      const pathname = path.split('?')[0]
      const route = routes.get(pathname)
      assert.ok(route, `route ${pathname} is not registered`)
      const payload = body === undefined ? '' : JSON.stringify(body)
      const request = {
        method,
        url: path,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        async *[Symbol.asyncIterator]() {
          if (payload.length > 0) yield Buffer.from(payload)
        },
      }
      let statusCode = 0
      let text = ''
      const response = {
        set statusCode(value) { statusCode = value },
        get statusCode() { return statusCode },
        setHeader() {},
        end(chunk) { text = String(chunk ?? '') },
      }
      await route.handler(request, response)
      return { statusCode, json: text.length === 0 ? null : JSON.parse(text) }
    },
    emit: (event, payload) => {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
    /** Let queued reconciliation, acceptance, and planning settle. */
    settle: async () => {
      for (let index = 0; index < 40; index += 1) await new Promise(resolve => { setTimeout(resolve, 20) })
    },
    state: () => loadState(cwd),
  }
}

/**
 * A model route whose only call returns one fixed reply.
 * @param {string} reply - assistant text.
 * @returns {object} fake llm service.
 */
function fakeLlm(reply) {
  return {
    prepareCall: async route => {
      const config = { ...route }
      return {
        config,
        // Mirror the real service: dispatch must not change the resolved config.
        stream: options => (async function* stream() {
          for (const key of Object.keys(config)) {
            if (options[key] !== config[key]) throw new Error(`prepared call config changed: ${key}`)
          }
          yield { type: 'text-delta', text: reply }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    },
  }
}

export { fakeGoals, harness, fakeLlm }
