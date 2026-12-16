/**
 * One-cycle driver for the end-to-end test.
 *
 * Runs in its own process: it imports the real plugin entry, the real command
 * handler, and the real state module, writes a real `.goal-loop/` under the
 * directory it is given, then exits. The parent test only reads what this
 * process left on disk, so nothing is shared through memory.
 *
 * Usage: node testkit/cycle-driver.js <cwd> <full|abandoned>
 */
import { harness } from './harness.js'

const [cwd, mode] = process.argv.slice(2)
if (cwd === undefined || mode === undefined) {
  throw new Error('usage: cycle-driver.js <cwd> <full|abandoned>')
}

const run = harness(cwd)

if (mode === 'full') {
  run.command('start "e2e mission" --iterations 2 --next "run one cycle" --accept "true"')
  const goal = run.goals.store.get(run.agent.id)
  if (goal === undefined) throw new Error('the start command opened no goal')
  goal.phase = 'complete'
  run.emit('goal/changed', { agent: run.agent, change: { operation: 'complete' } })
  await run.settle()
  run.command('stop')
} else if (mode === 'abandoned') {
  // No verification and no stop: the process simply ends mid-cycle.
  run.command('start "abandoned mission" --iterations 0 --next "never finished"')
} else {
  throw new Error(`unknown mode "${mode}"`)
}

const state = run.state()
if (state === null) throw new Error('the driver produced no loop record')
process.stdout.write(`${JSON.stringify({ loopId: state.loopId, status: state.status })}\n`)
