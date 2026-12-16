import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPlannerPrompt,
  extractJson,
  MAX_SNAPSHOT_CHARS,
  normalizeAcceptance,
  parsePlan,
  workspaceSnapshot,
} from '../src/planner.js'

test('builds a history-free, bounded planner prompt', () => {
  const iterations = Array.from({ length: 8 }, (_, index) => ({
    index: index + 1,
    objective: `objective ${index + 1}`,
    status: 'succeeded',
    verification: 'pass',
    evidence: { output: 'x'.repeat(5_000) },
  }))
  const prompt = buildPlannerPrompt({ mission: 'ship it', iterations, workspace: 'M src/a.js' })
  const payload = JSON.parse(prompt.text)
  assert.equal(payload.mission, 'ship it')
  assert.equal(payload.workspace, 'M src/a.js')
  assert.equal(payload.iterations.length, 5, 'only the newest five iterations are kept')
  assert.equal(payload.iterations.at(-1).objective, 'objective 8')
  assert.equal(payload.iterations.at(-1).evidence.length, 600)
  assert.match(prompt.system, /JSON/)
})

test('extracts JSON from prose or a fenced block', () => {
  assert.deepEqual(extractJson('sure: {"action":"done"}'), { action: 'done' })
  assert.deepEqual(extractJson('```json\n{"action":"done"}\n```'), { action: 'done' })
  assert.throws(() => extractJson('no json here'), /no JSON object/)
  assert.throws(() => extractJson('{broken'), /no JSON object/)
})

test('accepts only a well-formed plan', () => {
  const plan = parsePlan(JSON.stringify({
    action: 'next',
    objective: '  fix the build  ',
    acceptance: { kind: 'command', command: ' pnpm build ' },
    rationale: ' the build is red ',
    extra: 'ignored',
  }))
  assert.deepEqual(plan, {
    action: 'next',
    objective: 'fix the build',
    acceptance: { kind: 'command', command: 'pnpm build' },
    rationale: 'the build is red',
  })

  assert.deepEqual(parsePlan('{"action":"done"}'), { action: 'done' })
  assert.throws(() => parsePlan('{"action":"explode"}'), /plan action must be one of/)
  assert.throws(() => parsePlan('{"action":"next"}'), /objective must be a non-empty string/)
  assert.throws(() => parsePlan('{"action":"next","objective":"x","acceptance":{"kind":"magic"}}'), /acceptance kind/)
  assert.throws(() => parsePlan('[]'), /JSON object/)
})

test('normalizes acceptance kinds', () => {
  assert.deepEqual(normalizeAcceptance(undefined), { kind: 'manual' })
  assert.deepEqual(normalizeAcceptance({ kind: 'manual' }), { kind: 'manual' })
  assert.deepEqual(normalizeAcceptance({ kind: 'command', command: 'true' }), { kind: 'command', command: 'true' })
  assert.throws(() => normalizeAcceptance({ kind: 'command' }), /command must be a non-empty string/)
})

test('workspace snapshots fail soft outside a repository', async () => {
  const snapshot = await workspaceSnapshot('/definitely/not/a/repository')
  assert.ok(snapshot.length > 0)
  assert.ok(snapshot.length <= MAX_SNAPSHOT_CHARS)
})
