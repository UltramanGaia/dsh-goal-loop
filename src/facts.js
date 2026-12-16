/**
 * Durable project facts handed to the planner.
 *
 * The planner sees the mission, the iteration journal, and the working tree
 * status. That is not enough to know structural facts such as "this package has
 * no executable entry point" or "the test runner rejects a directory argument",
 * so it has invented objectives that could not be satisfied. The facts below are
 * cheap to collect and impossible to infer from a diff.
 *
 * @module dsh-goal-loop/facts
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Largest facts document handed to the planner. */
export const MAX_FACTS_CHARS = 2_000

/** Repository file whose contents the maintainer controls. */
export const FACTS_FILE = 'PROJECT-FACTS.md'

/** Top-level entries that never help a plan. */
const IGNORED_ENTRIES = new Set(['node_modules', '.git'])

/**
 * Collect the facts a planner cannot infer from the workspace diff.
 * @param {string} cwd - working directory.
 * @returns {object} plain JSON facts.
 */
export function readFacts(cwd) {
  const facts = {}

  const manifest = join(cwd, 'package.json')
  if (existsSync(manifest)) {
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
      facts.package = {
        name: typeof pkg.name === 'string' ? pkg.name : null,
        scripts: pkg.scripts !== null && typeof pkg.scripts === 'object' ? pkg.scripts : {},
        hasBin: pkg.bin !== undefined,
      }
    } catch {
      facts.package = { unreadable: true }
    }
  }

  try {
    facts.topLevel = readdirSync(cwd)
      .filter(entry => !entry.startsWith('.') && !IGNORED_ENTRIES.has(entry))
      .sort()
      .slice(0, 40)
  } catch {
    facts.topLevel = []
  }

  const notes = join(cwd, FACTS_FILE)
  if (existsSync(notes)) {
    try {
      const text = readFileSync(notes, 'utf8')
      facts.notes = text.length > MAX_FACTS_CHARS ? `${text.slice(0, MAX_FACTS_CHARS)}…` : text
    } catch {
      facts.notes = '(unreadable)'
    }
  }

  return facts
}
