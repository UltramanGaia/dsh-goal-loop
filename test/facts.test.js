import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FACTS_FILE, MAX_FACTS_CHARS, readFacts } from '../src/facts.js'
import { buildPlannerPrompt } from '../src/planner.js'

/**
 * Create an isolated workspace.
 * @returns {string} directory.
 */
function workspace() {
  return mkdtempSync(join(tmpdir(), 'goal-loop-facts-'))
}

test('a workspace with no manifest still yields usable facts', () => {
  const cwd = workspace()
  try {
    mkdirSync(join(cwd, 'src'))
    writeFileSync(join(cwd, 'README.md'), '# x')
    const facts = readFacts(cwd)
    assert.equal(facts.package, undefined)
    assert.deepEqual(facts.topLevel, ['README.md', 'src'])
    assert.equal(facts.notes, undefined)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the manifest contributes scripts and whether a binary exists', () => {
  const cwd = workspace()
  try {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: { test: 'node --test' },
      bin: { demo: './bin.js' },
    }))
    const facts = readFacts(cwd)
    assert.deepEqual(facts.package, { name: 'demo', scripts: { test: 'node --test' }, hasBin: true })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('hidden entries and node_modules stay out of the file list', () => {
  const cwd = workspace()
  try {
    for (const entry of ['.git', 'node_modules', 'src', 'test']) mkdirSync(join(cwd, entry))
    assert.deepEqual(readFacts(cwd).topLevel, ['src', 'test'])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('maintainer notes are included and bounded', () => {
  const cwd = workspace()
  try {
    writeFileSync(join(cwd, FACTS_FILE), 'x'.repeat(MAX_FACTS_CHARS + 500))
    const facts = readFacts(cwd)
    assert.equal(facts.notes.length, MAX_FACTS_CHARS + 1)
    assert.ok(facts.notes.endsWith('…'))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('an unreadable manifest degrades instead of throwing', () => {
  const cwd = workspace()
  try {
    writeFileSync(join(cwd, 'package.json'), '{ not json')
    assert.deepEqual(readFacts(cwd).package, { unreadable: true })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the planner prompt carries the facts', () => {
  const facts = { package: { name: 'demo', scripts: {}, hasBin: false }, topLevel: ['src'], notes: 'no CLI' }
  const prompt = buildPlannerPrompt({ mission: 'm', iterations: [], workspace: 'clean', facts })
  const payload = JSON.parse(prompt.text)
  assert.deepEqual(payload.projectFacts, facts)
  assert.match(prompt.system, /projectFacts/)

  const without = buildPlannerPrompt({ mission: 'm', iterations: [], workspace: 'clean' })
  assert.ok(!('projectFacts' in JSON.parse(without.text)))
})
