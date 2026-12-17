import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClient } from '../testkit/client-harness.js'

/**
 * Services the client half may ask for.
 * @returns {object} mock services.
 */
function services() {
  return {
    sidebarRight: { openTabIn() {} },
    sidebarRightTabs: { register: () => () => {} },
    sessions: { binding: () => undefined },
  }
}

test('the browser half loads and registers every surface without throwing', () => {
  const client = loadClient({ services: services() })
  assert.deepEqual(client.errors, [])
  const names = client.registrations.map(entry => entry.name).sort()
  assert.deepEqual(names, [
    'conversation.input.dock',
    'conversation.input.left',
    'sidebar.right.pane.tab',
    'sidebar.right.pane.tab.title',
  ])
})

test('every registered component renders an element tree React would accept', () => {
  const client = loadClient({ services: services() })
  for (let index = 0; index < client.registrations.length; index += 1) {
    const { name } = client.registrations[index]
    assert.doesNotThrow(() => client.render(index, { sessionId: 'session-1' }), `${name} crashed while rendering`)
  }
})

test('the register call is skipped when the right Sidebar is absent', () => {
  const client = loadClient({ services: { sessions: services().sessions } })
  assert.deepEqual(client.errors, [])
  const names = client.registrations.map(entry => entry.name).sort()
  assert.deepEqual(names, ['conversation.input.dock', 'conversation.input.left'])
})

test('the tab services are taken from an inject scope, not the service directory', () => {
  // Reflect-provided services are absent from ctx.get; only an inject scope exposes them.
  const visible = { sessions: services().sessions }
  const client = loadClient({
    services: {
      ...visible,
      get: undefined,
      sidebarRightTabs: services().sidebarRightTabs,
      sidebarRight: services().sidebarRight,
    },
  })
  assert.deepEqual(client.errors, [])
  assert.ok(client.registrations.some(entry => entry.key === 'dsh-goal-loop'), 'the tab body must register')
})
