/**
 * The one place where this package looks up an optional peer from synchronous code (a constructor, an `extends`
 * clause, a service's `attach()`), where `await import()` is not possible.
 *
 * - In a browser the peer has to be handed over first: `import '@johnhenry/browsermesh-apps/peers/netway'` (or
 *   `/peers/discovery`), an ordinary static import that works with an import map and with every bundler.
 *   `createMeshNode()` hands over discovery itself, as it has awaited it anyway.
 * - In Node nothing is needed: the peer is found with a synchronous `require()`, which gives the same module
 *   instance as an `import`.
 *
 * Importing this file never touches a peer or a Node builtin, so the package root imports without either (#183, #550).
 */
import { createLazyRequire } from './lazy-node-require.mjs'

const PREFIX = '@johnhenry/browsermesh-'
const provided = new Map()

/**
 * @param {'netway'|'discovery'} name
 * @param {object} module - the peer's exports, or those of them that this package uses
 */
export function provideOptionalPeer(name, module) {
  provided.set(name, module)
}

/**
 * @param {'netway'|'discovery'} name
 * @param {string} usedBy - what needs it, for the error
 * @returns {any} the peer's exports
 */
export function optionalPeer(name, usedBy) {
  const module = provided.get(name)
  if (module) return module
  if (typeof process === 'undefined' || !process.getBuiltinModule) {
    throw new Error(`${usedBy} needs ${PREFIX}${name}. In a browser, import it first: import '@johnhenry/browsermesh-apps/peers/${name}'`)
  }
  return createLazyRequire(import.meta.url)(PREFIX + name)
}
