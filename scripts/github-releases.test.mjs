// The Release job makes one GitHub Release page per published package with scripts/github-releases.mjs. Here GitHub's API and npm are a
// function; git is the real one, with a folder in the place of GitHub.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changelogEntry, gitIn, makeReleases, releasedFrom, request } from './github-releases.mjs'

const CHANGELOG = '# Changelog\n\n## 1.1.0\n\n### Minor Changes\n\n- abc: New.\n\n  ## not a version\n\n## 1.0.0\n\n- First.\n'
const pkg = (name, version = '1.1.0') => ({ name, version, dir: `packages/${name.split('/').at(-1)}`, changelog: CHANGELOG })
const answer = (status, body = {}, headers = {}) => new Response(JSON.stringify(body), { status, headers })

const COMMIT = 'c'.repeat(40)

/** What npm has for a version that the Release workflow published from `commit`. */
function onNpm(name, version, commit, { statement = () => {}, manifest = {} } = {}) {
  const said = {
    subject: [{ name: `pkg:npm/${name.replaceAll('@', '%40')}@${version}`, digest: { sha512: 'abcd' } }],
    predicate: { buildDefinition: {
      externalParameters: { workflow: { ref: 'refs/heads/main', repository: 'https://github.com/o/r', path: '.github/workflows/release.yml' } },
      resolvedDependencies: [{ uri: 'git+https://github.com/o/r@refs/heads/main', digest: { gitCommit: commit } }],
    } },
  }
  statement(said)
  const payload = Buffer.from(JSON.stringify(said)).toString('base64')
  return {
    manifest: { gitHead: commit, dist: { integrity: `sha512-${Buffer.from('abcd', 'hex').toString('base64')}` }, ...manifest },
    attestations: [{ predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1' }, { predicateType: 'https://slsa.dev/provenance/v1', bundle: { dsseEnvelope: { payload } } }],
  }
}

/** A GitHub that has the pages in `pages`, and answers a POST with what `onPost` gives. `npm`: `onNpm()` by `name@version`. */
function github({ pages = [], tags = [], npm = {}, onPost = () => answer(201) } = {}) {
  const seen = { posts: [], pushed: [], waits: [], lines: [] }
  return {
    seen,
    api: 'https://api.test/repos/o/r', token: 't', repository: 'o/r',
    hasTag: (tag) => tags.includes(tag), commitOf: () => COMMIT, makeTag: () => assert.fail('no tag to make'), versionAt: () => null, pushTag: (tag) => { seen.pushed.push(tag) },
    wait: async (ms) => { seen.waits.push(ms) }, log: (line) => { seen.lines.push(line) },
    fetch: async (url, { method = 'GET', body, headers } = {}) => {
      if (url.startsWith('https://registry.npmjs.org/')) {
        assert.equal(headers?.authorization, undefined, 'npm does not get the token')
        const path = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length)), kept = path.startsWith('-/npm/v1/attestations/')
        const has = npm[kept ? path.slice('-/npm/v1/attestations/'.length) : path.replace(/\/([^/]+)$/, '@$1')]
        if (!has || (kept && !has.attestations)) return answer(404)
        return answer(200, kept ? { attestations: has.attestations } : has.manifest)
      }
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
    assert.deepEqual(result, { made: ['@a/two@1.1.0'], there: ['@a/one@1.1.0'], unpublished: ['@a/three@1.1.0'], failed: [] })
    assert.deepEqual(hub.seen.pushed, ['@a/two@1.1.0'])
    assert.deepEqual(hub.seen.posts, [{ tag_name: '@a/two@1.1.0', name: '@a/two@1.1.0', body: changelogEntry(CHANGELOG, '1.1.0'), prerelease: false }])
  })

  it('tries again after an error that passes', async () => {
    const answers = [() => answer(502), () => { throw new TypeError('fetch failed') }, () => answer(403, {}, { 'retry-after': '30' }), () => answer(403, { message: 'You have exceeded a secondary rate limit' }), () => answer(201)]
    const hub = github({ tags: ['a@1.1.0'], onPost: (n) => answers[n - 1]() })
    assert.deepEqual((await makeReleases([pkg('a')], hub)).made, ['a@1.1.0'])
    assert.deepEqual(hub.seen.waits, [2000, 4000, 30_000, 16_000])
  })

  it('once waiting has not helped against a 403, it waits no more, but still asks once for each of the others', async () => {
    const hub = github({ tags: ['a@1.1.0', 'b@1.1.0', 'c@1.1.0'], onPost: (n) => (n < 8 ? answer(403, { message: 'No' }, { 'retry-after': '3600' }) : answer(201)) })
    const { made, failed } = await makeReleases(['a', 'b', 'c'].map((name) => pkg(name)), hub)
    assert.deepEqual([made, failed.map(({ tag }) => tag)], [['c@1.1.0'], ['a@1.1.0', 'b@1.1.0']])
    assert.deepEqual(hub.seen.waits, Array(5).fill(120_000)) // 10 minutes at most
    assert.match(failed[1].problem, /HTTP 403 .*\(1 try\)/)
  })

  it('a page that an earlier try has made after all is no error', async () => {
    const hub = github({ tags: ['a@1.1.0'], onPost: (n) => (n === 1 ? answer(500) : answer(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] })) })
    assert.deepEqual((await makeReleases([pkg('a')], hub)).failed, [])
  })

  it('a page that cannot be made is named, and the others are made', async () => {
    const hub = github({ tags: ['a@1.1.0', 'b@1.1.0'], onPost: (n) => (n === 1 ? answer(403, { message: 'Resource not accessible' }) : answer(201)) })
    const result = await makeReleases([pkg('a'), pkg('b')], hub)
    assert.deepEqual([result.failed.map((f) => f.tag), result.made], [['a@1.1.0'], ['b@1.1.0']])
    assert.equal(result.failed[0].help.length, 2, 'the tag is there: only the page is left')
    assert.match(hub.seen.lines.join(), /a@1.1.0: HTTP 403 Resource not accessible/)
    assert.deepEqual(hub.seen.waits, [], 'missing rights do not pass')
  })

  it('knows the commit of a version on npm only when everything fits', async () => {
    const id = '@a/one@1.1.0'
    const find = (npm, versionAt = () => id) => releasedFrom(pkg('@a/one'), { ...github({ npm }), versionAt })
    assert.deepEqual(await find({ [id]: onNpm('@a/one', '1.1.0', COMMIT) }), { published: true, commit: COMMIT })
    assert.deepEqual(await find({}), { published: false })
    const not = async (why, options, versionAt, change = (x) => x) => {
      const found = await find({ [id]: change(onNpm('@a/one', '1.1.0', COMMIT, options)) }, versionAt)
      assert.equal(found.commit, undefined)
      assert.match(found.problem, why)
    }
    await not(/no provenance/, {}, undefined, ({ manifest }) => ({ manifest }))
    await not(/2 provenance/, {}, undefined, (x) => ({ ...x, attestations: [x.attestations[1], x.attestations[1]] }))
    await not(/another package file/, { statement: (s) => { s.subject[0].digest.sha512 = 'ffff' } })
    await not(/another package file/, { statement: (s) => { s.subject[0].name = 'pkg:npm/%40a/two@1.1.0' } })
    await not(/not published by the Release workflow/, { statement: (s) => { s.predicate.buildDefinition.externalParameters.workflow.repository = 'https://github.com/x/r' } })
    await not(/not published by the Release workflow/, { statement: (s) => { s.predicate.buildDefinition.externalParameters.workflow.ref = 'refs/heads/other' } })
    await not(/does not name one commit/, { statement: (s) => { s.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = 'main' } })
    await not(/but its gitHead is d/, { manifest: { gitHead: 'd'.repeat(40) } })
    await not(/not a commit before this one with that version/, {}, () => null)
    await not(/not a commit before this one with that version/, {}, () => '@a/one@1.0.0')
    await not(/cannot be read/, { statement: (s) => { delete s.predicate } })
  })

  it('a version on npm without a tag whose commit is not certain gets none; what to run by hand is said', async () => {
    const { manifest } = onNpm('@a/one', '1.1.0', COMMIT)
    const hub = github({ npm: { '@a/one@1.1.0': { manifest } } })
    const { failed } = await makeReleases([pkg('@a/one')], hub)
    assert.match(failed[0].problem, /on npm but has no git tag.*no provenance/)
    assert.deepEqual(failed[0].help, [
      'Find the commit it was published from. Then run, with that commit:',
      'git fetch origin', "git tag '@a/one@1.1.0' <commit>", "git push origin 'refs/tags/@a/one@1.1.0'",
      "gh release create '@a/one@1.1.0' --repo o/r --verify-tag --title '@a/one@1.1.0' --notes 'https://www.npmjs.com/package/@a/one/v/1.1.0'",
    ])
    assert.deepEqual([hub.seen.pushed, hub.seen.posts], [[], []])
  })

  describe('with a real git', () => {
    const TAG = '@a/one@1.1.0'
    /** A release commit with one commit after it, in a clone of `hub`, which refuses the first `refuse` pushes of a tag. */
    async function repository(t, refuse) {
      const dir = await mkdtemp(join(tmpdir(), 'releases-'))
      t.after(() => rm(dir, { recursive: true, force: true }))
      const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      const work = join(dir, 'work'), hub = join(dir, 'hub.git')
      run(dir, 'init', '-q', '--bare', '-b', 'main', hub)
      run(dir, 'init', '-q', '-b', 'main', work)
      run(work, 'remote', 'add', 'origin', hub)
      await mkdir(join(work, 'packages/one'), { recursive: true })
      const commit = async (version) => {
        await writeFile(join(work, 'packages/one/package.json'), JSON.stringify({ name: '@a/one', version }))
        run(work, 'add', '-A'); run(work, 'commit', '-q', '--allow-empty', '-m', version)
        return run(work, 'rev-parse', 'HEAD')
      }
      const before = await commit('1.0.0'), released = await commit('1.1.0')
      run(work, 'push', '-q', 'origin', 'main')
      const left = join(dir, 'left')
      await writeFile(left, String(refuse))
      await writeFile(join(hub, 'hooks/pre-receive'), `#!/bin/sh\nn=$(cat '${left}')\n[ "$n" -gt 0 ] || exit 0\necho $((n - 1)) > '${left}'\necho 'Internal Server Error' >&2\nexit 1\n`)
      await chmod(join(hub, 'hooks/pre-receive'), 0o755)
      return {
        before, released, commit, git: gitIn(work),
        tag: (at) => run(work, 'tag', TAG, at),
        onHub: () => run(work, 'ls-remote', 'origin', `refs/tags/${TAG}`).split('\t')[0],
        /** What a new run of the job has: a fresh clone. */
        again: () => { const next = join(dir, `next${Math.random()}`); run(dir, 'clone', '-q', hub, next); return gitIn(next) },
        push: (...args) => run(work, 'push', '-q', 'origin', ...args),
      }
    }

    it('a push that fails once is tried again', async (t) => {
      const repo = await repository(t, 1)
      repo.tag(repo.released)
      const hub = { ...github(), ...repo.git }
      assert.deepEqual((await makeReleases([pkg('@a/one')], hub)).made, [TAG])
      assert.equal(repo.onHub(), repo.released)
      assert.deepEqual(hub.seen.waits, [2000])
      assert.match(hub.seen.lines.join(), /git push of @a\/one@1.1.0: .*Internal Server Error.*trying again in 2 s/)
    })

    it('a push that fails in all tries is named, with the commands; the next run, also from a later commit, makes tag and page', async (t) => {
      const repo = await repository(t, 6)
      repo.tag(repo.released)
      const first = { ...github(), ...repo.git }
      const { failed, made } = await makeReleases([pkg('@a/one')], first)
      assert.deepEqual([made, first.seen.posts, repo.onHub()], [[], [], ''])
      assert.match(failed[0].problem, /Internal Server Error.*6 tries/)
      assert.equal(failed[0].help[0], 'Re-run the failed job to try again, or run by hand:')
      assert.equal(failed[0].help[2], `git tag '${TAG}' ${repo.released}`)

      await repo.commit('1.1.0')
      repo.push('main')
      const git = repo.again()
      assert.equal(git.hasTag(TAG), false)
      const second = { ...github({ npm: { [TAG]: onNpm('@a/one', '1.1.0', repo.released) } }), ...git }
      assert.deepEqual((await makeReleases([pkg('@a/one')], second)), { made: [TAG], there: [], unpublished: [], failed: [] })
      assert.equal(repo.onHub(), repo.released, 'the commit of the release, not the newest one')
      assert.equal(second.seen.posts[0].tag_name, TAG)
    })

    it('makes no tag at a commit that has another version, or that is not in the history', async (t) => {
      const repo = await repository(t, 0)
      for (const commit of [repo.before, COMMIT]) {
        const hub = { ...github({ npm: { [TAG]: onNpm('@a/one', '1.1.0', commit) } }), ...repo.git }
        const { failed } = await makeReleases([pkg('@a/one')], hub)
        assert.match(failed[0].problem, /not a commit before this one with that version/)
        assert.deepEqual([repo.git.hasTag(TAG), repo.onHub(), hub.seen.posts], [false, '', []])
      }
    })

    it('never moves a tag that is there', async (t) => {
      const repo = await repository(t, 0)
      repo.push(`${repo.before}:refs/tags/${TAG}`)
      repo.tag(repo.released)
      const hub = { ...github(), ...repo.git }
      const { failed } = await makeReleases([pkg('@a/one')], hub)
      assert.match(failed[0].problem, /already, at another commit/)
      assert.deepEqual(failed[0].help, ['Look at this by hand, nothing was changed:', `git ls-remote origin 'refs/tags/${TAG}'`])
      assert.deepEqual([repo.onHub(), hub.seen.waits, hub.seen.posts], [repo.before, [], []])
    })

    it('a dry run changes nothing', async (t) => {
      const repo = await repository(t, 0)
      const hub = { ...github({ npm: { [TAG]: onNpm('@a/one', '1.1.0', repo.released) } }), ...repo.git }
      assert.deepEqual((await makeReleases([pkg('@a/one')], { ...hub, dryRun: true })).made, [TAG])
      assert.deepEqual([repo.git.hasTag(TAG), repo.onHub(), hub.seen.posts], [false, '', []])
    })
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
