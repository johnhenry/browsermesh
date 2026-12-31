#!/usr/bin/env node
// Push the git tag and make the GitHub Release page of every public package at its current version, where one is missing.
//
// changesets/action can do this, but it makes all pages at once and tries each one once: a single error of GitHub's API ended the
// Release job after everything was on npm, without the page, and without the check of the registry that follows. This tries again,
// and running the job again makes what is still missing.
//
// staggered-publish.sh makes the tag here when it has published a version, and the job fetches the earlier ones. If a version has
// no tag but is on npm, its tag was lost on the way: the push failed in an earlier run. Then the commit comes from the provenance
// that npm keeps for the version. If that does not name the commit for certain, nothing is tagged: the job fails and says what to
// run by hand. A tag that exists is never moved. A version that is not on npm is only named.
//
// Needs GITHUB_TOKEN (contents: write) and GITHUB_REPOSITORY. `--dry-run` only says what is missing.
import { execFileSync } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
// GitHub refuses a body of more than 65536 characters.
const MAX_BODY = 60_000

/** The part of a changelog under `## <version>`, or null. */
export function changelogEntry(changelog, version) {
  const lines = changelog.split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${version}`)
  if (start < 0) return null
  const length = lines.slice(start + 1).findIndex((line) => /^## /.test(line))
  return lines.slice(start + 1, length < 0 ? undefined : start + 1 + length).join('\n').trim()
}

/** Whether the same request can work later. GitHub also answers 403 when there were too many requests, not always with a header that says so. */
const isPassing = (status, text) => status >= 500 || status === 429 || status === 408 || (status === 403 && !text.includes('Resource not accessible'))

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms) })

/** An error that another try cannot change. */
class Final extends Error {}

/** Call `run` until it does not throw. `err.after`: how many seconds to wait at least. */
async function withTries(what, run, { wait = sleep, tries = 6, log = console.log }) {
  for (let n = 1; ; n += 1) {
    try {
      return await run()
    } catch (err) {
      if (err instanceof Final) throw err
      if (n >= tries) throw Object.assign(new Error(`${what}: ${err.message} (${tries === 1 ? '1 try' : `${tries} tries`})`), { refused: err.refused })
      const ms = Math.min(Math.max((err.after ?? 0) * 1000, 2000 * 2 ** (n - 1)), 120_000)
      log(`${what}: ${err.message}; trying again in ${ms / 1000} s`)
      await wait(ms)
    }
  }
}

/**
 * One request, tried again after a passing error.
 * @returns {Promise<{ status: number, body: any }>} The first answer that is not a passing error.
 * @throws {Error} After the last try, with what the server said.
 */
export function request(url, { fetch = globalThis.fetch, wait, tries, log, ...init } = {}) {
  return withTries(`${init.method ?? 'GET'} ${url}`, async () => {
    let response, text
    try {
      response = await fetch(url, init)
      text = await response.text()
    } catch (err) {
      throw new Error(err.cause?.message ?? err.message)
    }
    if (isPassing(response.status, text)) {
      throw Object.assign(new Error(`HTTP ${response.status} ${text.slice(0, 200)}`), { after: Number(response.headers.get('retry-after')) || 0, refused: response.status === 403 })
    }
    let body = null
    try { body = JSON.parse(text) } catch { /* not JSON */ }
    return { status: response.status, body }
  }, { wait, tries, log })
}

/**
 * The commit that a version on npm was published from, by the provenance that npm keeps for it. npm has checked its signature when
 * the version was published; here it has to fit the package file, this repository, its Release workflow on main, and the version
 * in that commit.
 * @param {{ name: string, version: string, dir: string }} pkg
 * @param {{ repository: string, registry?: string, versionAt: (commit: string, dir: string) => string|null }} options
 *   `versionAt`: `name@version` of the package in a commit, or null if that commit is not in the history of this one.
 * @returns {Promise<{ published: boolean, commit?: string, problem?: string }>}
 */
export async function releasedFrom({ name, version, dir }, { repository, registry = 'https://registry.npmjs.org', versionAt, ...more }) {
  const id = `${name}@${version}`, path = name.replaceAll('/', '%2f')
  const get = async (url) => {
    const { status, body } = await request(`${registry}${url}`, more)
    if (status === 404) return null
    if (status !== 200 || !body) throw new Error(`npm answered HTTP ${status} for ${id}`)
    return body
  }
  const manifest = await get(`/${path}/${version}`)
  if (!manifest) return { published: false }
  const unknown = (problem) => ({ published: true, problem })

  const all = (await get(`/-/npm/v1/attestations/${path}@${version}`))?.attestations ?? []
  const provenances = all.filter((a) => a.predicateType === 'https://slsa.dev/provenance/v1')
  if (provenances.length !== 1) return unknown(`npm has ${provenances.length || 'no'} provenance for it`)
  try {
    const { subject, predicate } = JSON.parse(Buffer.from(provenances[0].bundle.dsseEnvelope.payload, 'base64').toString())
    const { externalParameters: { workflow }, resolvedDependencies } = predicate.buildDefinition
    const home = `https://github.com/${repository}`
    const digest = Buffer.from(manifest.dist.integrity.replace(/^sha512-/, ''), 'base64').toString('hex')
    if (subject.length !== 1 || subject[0].name !== `pkg:npm/${name.replaceAll('@', '%40')}@${version}` || subject[0].digest.sha512 !== digest) return unknown('its provenance is of another package file')
    if (workflow.repository !== home || workflow.path !== '.github/workflows/release.yml' || workflow.ref !== 'refs/heads/main') return unknown('it was not published by the Release workflow on main')
    const [source, ...others] = resolvedDependencies
    const commit = source.digest.gitCommit
    if (others.length || source.uri !== `git+${home}@refs/heads/main` || !/^[0-9a-f]{40}$/.test(commit)) return unknown('its provenance does not name one commit of main')
    if (manifest.gitHead && manifest.gitHead !== commit) return unknown(`its provenance names ${commit}, but its gitHead is ${manifest.gitHead}`)
    if (versionAt(commit, dir) !== id) return unknown(`${commit}, which its provenance names, is not a commit before this one with that version`)
    return { published: true, commit }
  } catch (err) {
    return unknown(`its provenance cannot be read (${err.message})`)
  }
}

/** What this script needs of the git repository in `cwd`. */
export function gitIn(cwd) {
  const git = (...args) => {
    try {
      return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    } catch (err) {
      throw new Error((err.stderr || err.message).trim().split('\n').join(' | '))
    }
  }
  return {
    hasTag: (tag) => git('tag', '--list', tag) === tag,
    commitOf: (tag) => git('rev-parse', `refs/tags/${tag}^{commit}`),
    makeTag: (tag, commit) => { git('tag', tag, commit) },
    /** Without force, so a tag that is there is not moved. */
    pushTag: (tag) => {
      try {
        git('push', 'origin', `refs/tags/${tag}`)
      } catch (err) {
        const there = git('ls-remote', '--refs', 'origin', `refs/tags/${tag}`).split('\t')[0]
        if (!there) throw err
        // The push may have worked, although its answer said otherwise.
        if (there !== git('rev-parse', `refs/tags/${tag}`)) throw new Final(`GitHub has this tag already, at another commit (${there}). It was not moved`)
      }
    },
    versionAt: (commit, dir) => {
      try {
        git('merge-base', '--is-ancestor', commit, 'HEAD')
        const { name, version } = JSON.parse(git('show', `${commit}:${dir}/package.json`))
        return `${name}@${version}`
      } catch {
        return null
      }
    },
  }
}

/** What to do by hand for what is still missing, line by line. */
function byHand({ tag, name, version, commit, tagged }, repository, err) {
  if (err instanceof Final) return ['Look at this by hand, nothing was changed:', `git ls-remote origin 'refs/tags/${tag}'`]
  return [
    commit || tagged ? 'Re-run the failed job to try again, or run by hand:' : 'Find the commit it was published from. Then run, with that commit:',
    ...(tagged ? [] : [
      'git fetch origin',
      `git tag '${tag}' ${commit ?? '<commit>'}`,
      `git push origin 'refs/tags/${tag}'`,
    ]),
    `gh release create '${tag}' --repo ${repository} --verify-tag --title '${tag}' --notes 'https://www.npmjs.com/package/${name}/v/${version}'${version.includes('-') ? ' --prerelease' : ''}`,
  ]
}

/**
 * @param {{ name: string, version: string, dir: string, changelog: string|null }[]} packages
 * @param {{ api: string, token: string, repository: string, hasTag: (tag: string) => boolean, commitOf: (tag: string) => string, makeTag: (tag: string, commit: string) => void, pushTag: (tag: string) => void, versionAt: (commit: string, dir: string) => string|null, dryRun?: boolean, log?: (line: string) => void }} options
 * @returns {Promise<{ made: string[], there: string[], unpublished: string[], failed: { tag: string, problem: string, help: string[] }[] }>}
 */
export async function makeReleases(packages, { api, token, repository, hasTag, commitOf, makeTag, pushTag, versionAt, dryRun = false, log = console.log, ...options }) {
  const more = { ...options }
  const result = { made: [], there: [], unpublished: [], failed: [] }
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) }
  const ask = (path, init) => request(`${api}${path}`, { headers, log, ...more, ...init })
  for (const pkg of packages) {
    const { name, version, changelog } = pkg
    const tag = `${name}@${version}`
    const state = { tag, name, version, commit: null, tagged: false }
    try {
      if (hasTag(tag)) state.commit = commitOf(tag)
      const { status, body } = await ask(`/releases/tags/${encodeURIComponent(tag)}`)
      if (status === 200) { result.there.push(tag); continue }
      if (status !== 404) throw new Error(`HTTP ${status} ${body?.message ?? ''}`)
      if (!state.commit) {
        const { published, commit, problem } = await releasedFrom(pkg, { repository, versionAt, log, ...more })
        if (!published) { result.unpublished.push(tag); continue }
        if (!commit) throw new Error(`it is on npm but has no git tag, and the commit it was published from is not known for certain: ${problem}`)
        state.commit = commit
        log(`${tag} is on npm but has no git tag. Its provenance names ${commit}`)
        if (!dryRun) makeTag(tag, commit)
      }
      if (dryRun) { result.made.push(tag); continue }
      await withTries(`git push of ${tag}`, () => pushTag(tag), { log, ...more })
      state.tagged = true
      const entry = changelog === null ? null : changelogEntry(changelog, version)
      const text = entry || `https://www.npmjs.com/package/${name}/v/${version}`
      const made = await ask('/releases', {
        method: 'POST',
        body: JSON.stringify({ tag_name: tag, name: tag, body: text.slice(0, MAX_BODY), prerelease: version.includes('-') }),
      })
      // A try before this one may have worked, although its answer said otherwise.
      const isThere = made.status === 422 && made.body?.errors?.some((e) => e.code === 'already_exists')
      if (made.status !== 201 && !isThere) throw new Error(`HTTP ${made.status} ${made.body?.message ?? ''} ${JSON.stringify(made.body?.errors ?? '')}`)
      result.made.push(tag)
    } catch (err) {
      log(`${tag}: ${err.message}`)
      if (err.refused) more.tries = 1 // waiting did not help, and there are many packages
      result.failed.push({ tag, problem: err.message, help: byHand(state, repository, err) }) // the others still get theirs
    }
  }
  return result
}

async function publicPackages() {
  const out = []
  for (const entry of await readdir(join(ROOT, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(ROOT, 'packages', entry.name)
    const { name, version, private: isPrivate } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    if (!isPrivate) out.push({ name, version, dir: `packages/${entry.name}`, changelog: await readFile(join(dir, 'CHANGELOG.md'), 'utf8').catch(() => null) })
  }
  return out
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository = 'johnhenry/browsermesh', GITHUB_API_URL: base = 'https://api.github.com' } = process.env
  const dryRun = process.argv.includes('--dry-run')
  if (!token && !dryRun) throw new Error('GITHUB_TOKEN is not set')
  const { made, there, unpublished, failed } = await makeReleases(await publicPackages(), {
    api: `${base}/repos/${repository}`, token, repository, dryRun, ...gitIn(ROOT),
  })
  console.log(`${there.length} release pages are there already`)
  for (const tag of made) console.log(`${dryRun ? 'Missing' : 'Made'}: ${tag}`)
  for (const tag of unpublished) console.log(`::warning title=Not on npm::${tag} has no git tag and is not on npm, so no release page was made`)
  for (const { tag, problem, help } of failed) {
    console.log(`::error title=No release page::${[`${tag}: ${problem}`, ...help].join('\n').replaceAll('%', '%25').replaceAll('\n', '%0A')}`)
  }
  if (failed.length) process.exitCode = 1
}
