import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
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

test('a loop runs one goal, verifies it, and asks for the next objective', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)

    const started = run.command('start "clean up the build warnings" --iterations 4 --until 1h --next "first pass" --accept "true"')
    assert.equal(started.kind, 'success')
    assert.equal(run.state().status, 'running')
    assert.equal(run.state().iterations.length, 1)

    const first = run.goals.store.get(run.agent.id)
    assert.equal(first.objective, 'first pass')

    // The model declares completion; the loop must verify before planning.
    first.phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()

    const afterVerify = run.state()
    assert.equal(afterVerify.iterations[0].verification, 'pass')
    assert.equal(afterVerify.iterations[0].status, 'succeeded')
    assert.equal(afterVerify.status, 'escalated')
    assert.equal(afterVerify.escalation.reasonCode, 'awaiting-next-objective')

    const second = run.command('next "second pass"')
    assert.equal(second.kind, 'success')
    assert.equal(run.state().iterations.length, 2)
    assert.notEqual(run.goals.store.get(run.agent.id).id, first.id)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a disarmed goal is escalated, never silently retried', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "m" --iterations 4 --next "only pass"')
    const goal = run.goals.store.get(run.agent.id)
    goal.activation = 'disarmed'
    run.emit('agent/status', { agent: run.agent, status: 'idle' })
    await run.settle()

    assert.equal(run.state().status, 'escalated')
    assert.equal(run.state().escalation.reasonCode, 'stalled')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('stop disarms the goal and leaves its durable phase alone', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "m" --iterations 4 --next "work"')
    const stopped = run.command('stop')
    assert.equal(stopped.kind, 'success')

    const goal = run.goals.store.get(run.agent.id)
    assert.equal(goal.phase, 'active')
    assert.equal(goal.activation, 'disarmed')
    assert.equal(run.state().status, 'paused')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a loop found running after a restart pauses instead of resuming', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const first = harness(cwd)
    first.command('start "m" --iterations 4 --next "work"')
    assert.equal(first.state().status, 'running')

    // A fresh composition over the same workspace is what a restart looks like.
    const restarted = harness(cwd)
    const state = restarted.state()
    assert.equal(state.status, 'paused')
    assert.equal(state.escalation.reasonCode, 'restart')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the loop refuses to replace an unfinished goal', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "m" --iterations 4 --next "work"')
    const blocked = run.command('next "another"')
    assert.equal(blocked.kind, 'error')
    assert.match(blocked.text, /already active/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a loop owned by another session is observed but never acted on', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const owner = harness(cwd, 'session-a')
    owner.command('start "m" --iterations 4 --next "work"')
    assert.equal(owner.state().status, 'running')

    const other = harness(cwd, 'session-b')
    assert.equal(other.state().status, 'running', 'the foreign loop must not be paused or taken over')
    assert.match(other.command('status').text, /belongs to session session-a/)
    assert.equal(other.command('next "hijack"').kind, 'error')
    assert.equal(other.state().iterations.length, 1)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('starting without an explicit first objective uses the mission', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    const started = run.command('start "finish the migration" --iterations 2')
    assert.equal(started.kind, 'success')
    assert.equal(run.goals.store.get(run.agent.id).objective, 'finish the migration')
    assert.match(started.text, /Iteration 1 started/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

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

test('an accepted iteration is planned forward automatically when a route exists', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const plan = {
      action: 'next',
      objective: 'second phase',
      acceptance: { kind: 'command', command: 'true' },
      rationale: 'the first phase left the next step obvious',
    }
    const run = harness(cwd, 'session-1', {
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
      llm: fakeLlm(JSON.stringify(plan)),
    })

    run.command('start "mission" --iterations 4 --next "first phase" --accept "true"')
    const first = run.goals.store.get(run.agent.id)
    first.phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()

    const state = run.state()
    assert.equal(state.status, 'running', 'the loop keeps going without a human hand-off')
    assert.equal(state.iterations.length, 2)
    assert.equal(state.iterations[0].verification, 'pass')
    assert.equal(state.iterations[1].objective, 'second phase')
    assert.equal(run.goals.store.get(run.agent.id).objective, 'second phase')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('an invalid plan stops the loop instead of guessing', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd, 'session-1', {
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
      llm: fakeLlm('I think you should keep going, no JSON here'),
    })

    run.command('start "mission" --iterations 4 --next "first phase" --accept "true"')
    run.goals.store.get(run.agent.id).phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()

    const state = run.state()
    assert.equal(state.status, 'escalated')
    assert.equal(state.escalation.reasonCode, 'planner-failed')
    assert.equal(state.iterations.length, 1)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a planner that reports done closes the loop', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd, 'session-1', {
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
      llm: fakeLlm('{"action":"done","rationale":"mission finished"}'),
    })

    run.command('start "mission" --iterations 4 --next "last phase" --accept "true"')
    run.goals.store.get(run.agent.id).phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()

    const state = run.state()
    assert.equal(state.status, 'done')
    assert.equal(state.stop.reasonCode, 'mission-done')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the plan preview reports the next action without opening a goal', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd, 'session-1', {
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
      llm: fakeLlm('{"action":"next","objective":"polish the docs","acceptance":{"kind":"manual"},"rationale":"docs lag"}'),
    })
    run.command('start "mission" --iterations 4 --next "first phase"')
    const preview = await run.command('plan')
    assert.equal(preview.kind, 'success')
    assert.match(preview.text, /polish the docs/)
    assert.equal(run.state().iterations.length, 1, 'a preview must not open a goal')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('two failed acceptance checks stop the loop before opening a third goal', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd, 'session-1', {
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
      llm: fakeLlm('{"action":"retry","objective":"try again","acceptance":{"kind":"command","command":"false"}}'),
    })

    run.command('start "mission" --iterations 6 --next "first attempt" --accept "false"')

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const goal = run.goals.store.get(run.agent.id)
      goal.phase = 'complete'
      run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
      await run.settle()
    }

    const state = run.state()
    assert.equal(state.status, 'paused')
    assert.equal(state.stop.reasonCode, 'repeated-failure')
    assert.equal(state.iterations.length, 2, 'the budget gate must be re-applied before planning again')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the iteration lease is enforced when a completion would exceed it', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd, 'session-1', {
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
      llm: fakeLlm('{"action":"next","objective":"more work","acceptance":{"kind":"command","command":"true"}}'),
    })

    run.command('start "mission" --iterations 1 --next "only iteration" --accept "true"')
    run.goals.store.get(run.agent.id).phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()

    const state = run.state()
    assert.equal(state.status, 'paused')
    assert.equal(state.stop.reasonCode, 'iterations-exhausted')
    assert.equal(state.iterations.length, 1)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the status route reads, stops, and resumes through the same records', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "mission" --iterations 4 --next "work"')

    const read = await run.request('GET', '/goal-loop/status?session=session-1')
    assert.equal(read.statusCode, 200)
    assert.equal(read.json.active, true)
    assert.equal(read.json.status, 'running')
    assert.equal(read.json.iteration.index, 1)

    const stopped = await run.request('POST', '/goal-loop/status', { session: 'session-1', action: 'stop' })
    assert.equal(stopped.statusCode, 200)
    assert.equal(stopped.json.ok, true)
    assert.equal(run.state().status, 'paused')
    assert.equal(run.goals.store.get(run.agent.id).activation, 'disarmed')

    const resumed = await run.request('POST', '/goal-loop/status', { session: 'session-1', action: 'resume' })
    assert.equal(resumed.statusCode, 200)
    assert.equal(run.state().status, 'running')

    const rejected = await run.request('POST', '/goal-loop/status', { session: 'session-1', action: 'explode' })
    assert.equal(rejected.statusCode, 409)
    assert.equal(rejected.json.ok, false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a finished loop can be cleared, a running one cannot', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "mission" --iterations 2 --next "work"')

    const refused = await run.request('POST', '/goal-loop/status', { session: 'session-1', action: 'clear' })
    assert.equal(refused.statusCode, 409)
    assert.ok(run.state() !== null)

    run.command('stop')
    const cleared = await run.request('POST', '/goal-loop/status', { session: 'session-1', action: 'clear' })
    assert.equal(cleared.statusCode, 200)
    assert.equal(cleared.json.ok, true)
    assert.equal(run.state(), null, 'the snapshot is gone and only the journal remains')

    const after = await run.request('GET', '/goal-loop/status?session=session-1')
    assert.equal(after.json.active, false)
    assert.equal(after.json.reason, 'no-loop')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the start form opens a loop without any command text', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    const started = await run.request('POST', '/goal-loop/status', {
      session: 'session-1',
      action: 'start',
      mission: '补一份示例文档',
      objective: '写 EXAMPLES.md',
      acceptance: 'true',
      minutes: 45,
      iterations: 3,
    })
    assert.equal(started.statusCode, 200)
    assert.equal(started.json.ok, true)

    const state = run.state()
    assert.equal(state.status, 'running')
    assert.equal(state.lease.maxIterations, 3)
    assert.equal(state.iterations[0].objective, '写 EXAMPLES.md')
    assert.deepEqual(state.iterations[0].acceptance, { kind: 'command', command: 'true' })
    assert.ok(state.lease.until - state.lease.startedAt === 45 * 60 * 1000)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the form rejects a start while a loop is already running', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "first" --iterations 2 --next "work"')
    const again = await run.request('POST', '/goal-loop/status', {
      session: 'session-1',
      action: 'start',
      mission: 'second',
    })
    assert.equal(again.statusCode, 409)
    assert.equal(again.json.ok, false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the next form hands in an objective with its own acceptance', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "mission" --iterations 4 --next "first" --accept "true"')
    run.goals.store.get(run.agent.id).phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()

    const next = await run.request('POST', '/goal-loop/status', {
      session: 'session-1',
      action: 'next',
      objective: 'second phase',
      acceptance: 'true',
    })
    assert.equal(next.statusCode, 200)
    assert.equal(next.json.ok, true)
    assert.equal(run.state().iterations.length, 2)
    assert.equal(run.goals.store.get(run.agent.id).objective, 'second phase')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the form can start a loop with no time limit and no iteration cap', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd, 'session-1', {
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
      llm: fakeLlm('{"action":"next","objective":"keep going","acceptance":{"kind":"command","command":"true"}}'),
    })

    const started = await run.request('POST', '/goal-loop/status', {
      session: 'session-1',
      action: 'start',
      mission: 'produce a long changelog',
      objective: 'first entry',
      acceptance: 'true',
      minutes: 0,
      iterations: 0,
    })
    assert.equal(started.json.ok, true)
    assert.equal(run.state().lease.until, 0)
    assert.equal(run.state().lease.maxIterations, 0)

    // Completion must keep planning instead of stopping at an iteration cap.
    run.goals.store.get(run.agent.id).phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()

    const state = run.state()
    assert.equal(state.status, 'running')
    assert.equal(state.iterations.length, 2)
    assert.equal(run.goals.store.get(run.agent.id).objective, 'keep going')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('starting with no flags is uncapped in both dimensions', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    const started = run.command('start "run until done"')
    assert.equal(started.kind, 'success')
    assert.match(started.text, /no time limit/)
    const state = run.state()
    assert.equal(state.lease.until, 0)
    assert.equal(state.lease.maxIterations, 0)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a running loop can be edited without stopping it', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "old mission" --iterations 4 --next "work" --accept "false"')

    const before = Date.now()
    const edited = await run.request('POST', '/goal-loop/status', {
      session: 'session-1',
      action: 'update',
      mission: 'new mission',
      acceptance: 'true',
      minutes: 30,
      iterations: 0,
    })
    assert.equal(edited.statusCode, 200)
    assert.equal(edited.json.ok, true)

    const state = run.state()
    assert.equal(state.mission, 'new mission')
    assert.deepEqual(state.iterations[0].acceptance, { kind: 'command', command: 'true' })
    assert.equal(state.lease.maxIterations, 0)
    assert.ok(state.lease.until >= before + 29 * 60 * 1000)

    // The new check is the one used when the goal completes.
    run.goals.store.get(run.agent.id).phase = 'complete'
    run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
    await run.settle()
    assert.equal(run.state().iterations[0].verification, 'pass')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('an empty edit is refused instead of silently doing nothing', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-loop-int-'))
  try {
    const run = harness(cwd)
    run.command('start "mission" --iterations 2 --next "work"')
    const refused = await run.request('POST', '/goal-loop/status', { session: 'session-1', action: 'update' })
    assert.equal(refused.statusCode, 409)
    assert.match(refused.json.text, /Nothing to change/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
