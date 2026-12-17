/**
 * Minimal browser-shaped harness for the plain-JS client half.
 *
 * It loads `client.js` the way the page does (`window.__ModuleLoader__.load`),
 * runs the plugin's `apply()` against a mock context, and renders every
 * registered component through a recording `h`. That catches the two mistakes a
 * plain client plugin cannot otherwise see: a component that throws while
 * rendering, and an element passed where React expects a type (React #130).
 */
import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'

/** React-shaped stand-ins: only what the plugin actually calls. */
export function makeReact() {
  const state = []
  let cursor = 0
  const React = {
    createElement(type, props, ...children) {
      return { $$el: true, type, props: props ?? {}, children }
    },
    useState(initial) {
      const index = cursor++
      if (state[index] === undefined) state[index] = { value: initial }
      const slot = state[index]
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useEffect() {},
    useMemo(factory) { return factory() },
    __reset() { state.length = 0; cursor = 0 },
    __advance() { cursor = 0 },
  }
  return React
}

/**
 * Load the client module and run its apply().
 * @param {object} options - services the mock context should expose.
 * @returns {{registrations: object[], errors: Error[], render: Function}} harness result.
 */
export function loadClient({ services = {}, react } = {}) {
  const registrations = []
  const errors = []
  const React = react ?? makeReact()
  let registration
  const window = { __ModuleLoader__: { load: value => { registration = value } } }
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // The module registers itself against a browser global.
  new Function('window', 'require', source)(window, specifier => {
    if (specifier === 'react') return React
    throw new Error(`unexpected require("${specifier}")`)
  })
  if (registration === undefined) throw new Error('client.js registered no module factory')
  if (registration.id !== 'dsh-goal-loop') throw new Error(`unexpected module id "${registration.id}"`)

  const moduleExports = registration.factory(specifier => {
    if (specifier === 'react') return React
    throw new Error(`unexpected require("${specifier}")`)
  })

  const ctx = {
    get: name => services[name],
    inject(dependencies, callback) {
      const missing = dependencies.filter(name => services[name] === undefined)
      if (missing.length > 0) return () => {}
      const scope = { ...ctx, ...Object.fromEntries(dependencies.map(name => [name, services[name]])) }
      try {
        const dispose = callback(scope)
        if (typeof dispose !== 'function') errors.push(new Error(`inject(${dependencies.join(',')}) returned no disposer`))
        return typeof dispose === 'function' ? dispose : () => {}
      } catch (error) {
        errors.push(error)
        return () => {}
      }
    },
    effect(callback) {
      try {
        const dispose = callback()
        return typeof dispose === 'function' ? dispose : () => {}
      } catch (error) {
        errors.push(error)
        throw error
      }
    },
    slots: {
      inject(name, factory) {
        try {
          const dispose = factory()
          if (typeof dispose !== 'function') errors.push(new Error(`inject(${name}) returned no disposer`))
        } catch (error) {
          errors.push(error)
        }
      },
      register(catalog, component) {
        registrations.push({ name: catalog.name, key: catalog.key, id: catalog.id, component })
        return () => {}
      },
    },
  }

  moduleExports.apply(ctx)

  /** Render one registration with the given props. */
  function render(index, props = {}) {
    React.__reset()
    React.__advance()
    const { component } = registrations[index]
    const element = component(props)
    assertElementTree(element, React)
    return element
  }

  return { registrations, errors, render, React }
}

/**
 * Walk a recorded element tree and reject anything React would refuse.
 * @param {unknown} node - element, array, or primitive.
 * @param {object} React - the recording React.
 * @returns {void}
 */
export function assertElementTree(node, React) {
  if (node === null || node === undefined || node === false || node === true) return
  if (Array.isArray(node)) {
    for (const child of node) assertElementTree(child, React)
    return
  }
  if (typeof node === 'string' || typeof node === 'number') return
  if (typeof node !== 'object') throw new TypeError(`render produced ${typeof node}`)
  if (node.$$el !== true) {
    throw new TypeError(`render produced a bare object instead of an element: ${inspect(node, { depth: 2 })}`)
  }
  if (typeof node.type !== 'string' && typeof node.type !== 'function') {
    throw new TypeError(`element type is ${typeof node.type}; React requires a string or component (error #130)`)
  }
  for (const child of node.children) assertElementTree(child, React)
}
