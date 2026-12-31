// The Release job makes one GitHub Release page per published package with scripts/github-releases.mjs. Here GitHub is a function.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { changelogEntry, makeReleases, request } from './github-releases.mjs'

const CHANGELOG = '# Changelog\n\n## 1.1.0\n\n### Minor Changes\n\n- abc: New.\n\n  ## not a version\n\n## 1.0.0\n\n- First.\n'
const pkg = (name, version = '1.1.0') => ({ name, version, changelog: CHANGELOG })
const answer = (status, body = {}, headers = {}) => new Response(JSON.stringify(body), { status, headers })

/** A GitHub that has the pages in `pages`, and answers a POST with what `onPost` gives. */
function github({ pages = [], tags = [], onPost = () => answer(201) } = {}) {
  const seen = { posts: [], pushed: [], waits: [], lines: [] }
  return {
    seen,
    api: 'https://api.test/repos/o/r', token: 't',
    hasTag: (tag) => tags.includes(tag), pushTag: (tag) => { seen.pushed.push(tag) },
    wait: async (ms) => { seen.waits.push(ms) }, log: (line) => { seen.lines.push(line) },
    fetch: async (url, { method = 'GET', body } = {}) => {
      if (method === 'GET') return answer(pages.includes(decodeURIComponent(url.split('/tags/')[1])) ? 200 : 404)
      seen.posts.push(JSON.parse(body))
      return onPost(seen.posts.length)
    },
  }
}

describe('scripts/github-releases.mjs', () => {
  it('takes the part of the changelog that is of the version', () => {
    assert.equal(changelogEntry(CHANGELOG, '1.1.0'), '### Minor Changes\n\n- abc: New.\n\n  ## not a version')
    assert.equal(changelogEntry(CHANGELOG, '1.0.0'), '- First.')
    assert.equal(changelogEntry(CHANGELOG, '1.0'), null)
  })

  it('makes only the pages that are missing, and none for a version that was not published', async () => {
    const hub = github({ pages: ['@a/one@1.1.0'], tags: ['@a/one@1.1.0', '@a/two@1.1.0'] })
    const result = await makeReleases([pkg('@a/one'), pkg('@a/two'), pkg('@a/three')], hub)
    assert.deepEqual(result, { made: ['@a/two@1.1.0'], there: ['@a/one@1.1.0'], untagged: ['@a/three@1.1.0'], failed: [] })
    assert.deepEqual(hub.seen.pushed, ['@a/two@1.1.0'])
    assert.deepEqual(hub.seen.posts, [{ tag_name: '@a/two@1.1.0', name: '@a/two@1.1.0', body: changelogEntry(CHANGELOG, '1.1.0'), prerelease: false }])
  })

  it('tries again after an error that passes', async () => {
    const answers = [() => answer(502), () => { throw new TypeError('fetch failed') }, () => answer(403, {}, { 'retry-after': '30' }), () => answer(201)]
    const hub = github({ tags: ['a@1.1.0'], onPost: (n) => answers[n - 1]() })
    assert.deepEqual((await makeReleases([pkg('a')], hub)).made, ['a@1.1.0'])
    assert.deepEqual(hub.seen.waits, [2000, 4000, 30_000])
  })

  it('a page that an earlier try has made after all is no error', async () => {
    const hub = github({ tags: ['a@1.1.0'], onPost: (n) => (n === 1 ? answer(500) : answer(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] })) })
    assert.deepEqual((await makeReleases([pkg('a')], hub)).failed, [])
  })

  it('a page that cannot be made is named, and the others are made', async () => {
    const hub = github({ tags: ['a@1.1.0', 'b@1.1.0'], onPost: (n) => (n === 1 ? answer(403, { message: 'Resource not accessible' }) : answer(201)) })
    const result = await makeReleases([pkg('a'), pkg('b')], hub)
    assert.deepEqual([result.failed, result.made], [['a@1.1.0'], ['b@1.1.0']])
    assert.match(hub.seen.lines.join(), /a@1.1.0: HTTP 403 Resource not accessible/)
    assert.deepEqual(hub.seen.waits, [], 'missing rights do not pass')
  })

  it('gives up after some tries and says what GitHub answered', async () => {
    await assert.rejects(request('https://api.test/x', { fetch: async () => answer(503, { message: 'busy' }), wait: async () => {}, tries: 3, log: () => {} }), /HTTP 503 .*busy.*3 tries/)
  })

  it('the Release workflow leaves the pages to this script, and checks the registry even if a page fails', async () => {
    const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
    assert.match(workflow, /createGithubReleases: false/)
    assert.match(workflow, /if: \$\{\{ !cancelled\(\) && steps\.changesets\.outputs\.hasChangesets == 'false' \}\}\n\s+run: node scripts\/github-releases\.mjs/)
    assert.match(workflow, /if: \$\{\{ !cancelled\(\) && steps\.changesets\.outputs\.published == 'true' \}\}\n\s+uses: johnhenry\/workflows\/\.github\/actions\/verify-published/)
  })
})
