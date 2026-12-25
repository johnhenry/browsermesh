// wsh's contract for an HTTP request that somebody else makes for you (spec/fetch-form.md in @johnhenry/wsh, with
// spec/fetch-form.vectors.json), run against this package's fetch form as the host class `name-or-ipv4`. The rules were lifted
// from here, so the two are meant to be the same; where they are not, KNOWN below says so and the test fails if that stops being true.
//
// URLs and headers are judged by the functions the provider calls. Methods and redirects are asked of a real provider over a
// real link, with an `exchange` that answers what the vector says instead of making a request.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createStreamLayer } from '@johnhenry/browsermesh-apps/protocol-stream'
import { EgressError, EGRESS_SCOPES, REFUSAL_CODES, END_REASONS } from '../src/index.mjs'
import { KNOWN_METHODS, REQUEST_HEADERS, RESPONSE_HEADERS, checkHeaderPairs, parseTarget, requestHeaders, responseHeaders } from '../src/http-policy.mjs'
import { rig, rawChannel } from './helpers/mesh.mjs'
import { wshVectors } from './helpers/wsh-vectors.mjs'

const HOST_CLASS = 'name-or-ipv4'
const vectors = wshVectors('fetch-form')

/** Where this package and the contract differ, by the name of the refusal or of the redirect vector, and why. */
const KNOWN = new Map([
  ['credentials-not-allowed', 'http-fetch only, as the contract says: here an `authorization` header is the consumer\'s own and is sent to the origin it named.'],
  ['none allowed', '`limits.maxRedirects` is 1 to 20: a consumer that wants no redirect followed says `redirect: \'manual\'`, and 0 is refused when the provider is made.'],
])

const cleanups = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

/** What `fn` returns, or `{ refused: code }` for this package's own refusals; anything else it throws is a failure. */
async function judge(fn) {
  try { return await fn() } catch (e) {
    if (e instanceof EgressError) return { refused: e.code }
    throw e
  }
}

const GRANTS = ['plain.test', 'other.test'].map((host) => EGRESS_SCOPES.httpAnyPort(host))
const answer = (status, headers = []) => ({ status, statusText: '', headers, body: [] })

it('the vectors are of the version this was written for, know this host class, and are not empty', () => {
  assert.equal(vectors.version, 1)
  assert.ok(HOST_CLASS in vectors.classes)
  for (const [list, least] of [['target', 30], ['method', 20], ['requestHeaders', 15], ['responseHeaders', 5], ['redirect', 40]]) assert.ok(vectors[list].length >= least, `${list}: ${vectors[list].length}`)
})

describe('the lists', () => {
  it('request headers, response headers and methods are the contract\'s', () => {
    assert.deepEqual([...REQUEST_HEADERS].sort(), [...vectors.lists.requestHeaders].sort())
    assert.deepEqual([...RESPONSE_HEADERS].sort(), [...vectors.lists.responseHeaders].sort())
    assert.deepEqual([...KNOWN_METHODS].sort(), [...vectors.lists.methods].sort())
  })

  it('every refusal and every end reason of the contract is a code of this package, but for the known ones', () => {
    const missing = Object.keys(vectors.lists.refusals).filter((code) => !(code in REFUSAL_CODES))
    assert.deepEqual(missing, ['credentials-not-allowed'])
    assert.ok(missing.every((code) => KNOWN.has(code)))
    assert.deepEqual(vectors.lists.endReasons.filter((reason) => !(reason in END_REASONS)), [])
  })
})

describe('the URL', () => {
  for (const { url, why, expect } of vectors.target) {
    it(`${JSON.stringify(url.slice(0, 80))}${why ? ` (${why})` : ''}`, async () => {
      const got = await judge(() => { const { href, host, kind, port, secure } = parseTarget(url); return { href, host, kind, port, secure } })
      assert.deepEqual(got, expect[HOST_CLASS])
    })
  }
})

describe('the headers', () => {
  for (const { name, in: given, out, refused, keepAuthorization } of vectors.requestHeaders) {
    it(`sent on: ${name}`, async () => {
      const got = await judge(() => requestHeaders(checkHeaderPairs(given), { keepAuthorization }))
      assert.deepEqual(got, refused ? { refused } : out)
    })
  }
  for (const { name, in: given, out } of vectors.responseHeaders) {
    it(`handed back: ${name}`, () => assert.deepEqual(responseHeaders(given), out))
  }
})

describe('the method, asked of a provider', () => {
  for (const { method, allowed, body, expect } of vectors.method) {
    it(`${JSON.stringify(method)}${body ? ' with a body' : ''} where ${allowed.join(', ')} are allowed: ${expect}`, async () => {
      const { pods } = await rig(cleanups, { grants: GRANTS, link: false, egress: { fetchMethods: allowed, exchange: async () => answer(200) } })
      const channel = await rawChannel(pods)
      createStreamLayer(channel, {}).onStream((reader) => { reader.read().catch(() => {}) })
      const got = await channel.request('fetch', { cid: 1, url: 'http://plain.test/', method, headers: [], body, redirect: 'follow', hops: 0 })
      assert.equal(got.ok ? 'ok' : got.code, expect)
    })
  }

  it('CONNECT and TRACE cannot be allowed', async () => {
    for (const method of ['CONNECT', 'TRACE']) await assert.rejects(rig(cleanups, { link: false, egress: { fetchMethods: ['GET', method] } }), TypeError)
  })
})

describe('one step of a redirect, asked of a provider', () => {
  for (const { name, given, expect } of vectors.redirect) {
    it(name, async () => {
      if (KNOWN.has(name)) {
        assert.equal(given.maxRedirects, 0)
        await assert.rejects(rig(cleanups, { link: false, egress: { limits: { maxRedirects: 0 } } }), TypeError)
        return
      }
      const requests = []
      // The hops already followed come first and lead to `from`; then the answer of the vector; then a plain end.
      const exchange = async ({ url, method, headers, body }) => {
        requests.push({ url, method, headers: Object.fromEntries(headers), body: body !== null })
        const hop = requests.length - 1
        if (hop < given.followed) return answer(302, [['location', given.from]])
        if (hop === given.followed) return answer(given.status, given.location === undefined ? [] : [['location', given.location]])
        return answer(200)
      }
      const { link } = await rig(cleanups, { grants: GRANTS, egress: { exchange, fetchMethods: KNOWN_METHODS, limits: { maxRedirects: given.maxRedirects } } })
      const got = await judge(async () => {
        const res = await link.fetch(given.followed ? given.first : given.from, {
          method: given.method, redirect: given.redirect, headers: { authorization: 'Bearer t', 'content-type': 'text/x' }, ...(given.body ? { body: 'abc' } : {}),
        })
        if (requests.length === given.followed + 1) { assert.equal(res.status, given.status); return { respond: true } }
        const next = requests.at(-1)
        return { follow: { url: next.url, method: next.method, body: next.body, dropContentHeaders: !('content-type' in next.headers), keepAuthorization: 'authorization' in next.headers } }
      })
      assert.deepEqual(got, expect)
      assert.equal(requests[given.followed].url, given.from)
      assert.equal(requests.length, given.followed + (expect.follow ? 2 : 1), 'a refused or final answer asks for nothing more')
    })
  }
})
