#!/usr/bin/env node
// Push the git tag and make the GitHub Release page of every public package at its current version, where one is missing.
//
// changesets/action can do this, but it makes all pages at once and tries each one once: a single error of GitHub's API ended the
// Release job after everything was on npm, without the page, and without the check of the registry that follows. This tries again,
// and running the job again makes what is still missing.
//
// A page is only made for a tag that exists here. staggered-publish.sh makes the tag when it has published a version, and the job
// fetches the earlier ones. A version without a tag was not published by this workflow: it is named, and nothing is made for it.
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

/** Whether the same request can work later. */
const isPassing = (status, headers) => status >= 500 || status === 429 || status === 408 ||
  (status === 403 && (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0'))

/**
 * One request to GitHub, tried again after a passing error.
 * @returns {Promise<{ status: number, body: any }>} The first answer that is not a passing error.
 * @throws {Error} After the last try, with what GitHub said.
 */
export async function request(url, { fetch = globalThis.fetch, wait = (ms) => new Promise((r) => { setTimeout(r, ms) }), tries = 6, log = console.log, ...init } = {}) {
  for (let n = 1; ; n += 1) {
    let problem, after = 0
    try {
      const response = await fetch(url, init)
      const text = await response.text()
      if (!isPassing(response.status, response.headers)) {
        let body = null
        try { body = JSON.parse(text) } catch { /* not JSON */ }
        return { status: response.status, body }
      }
      problem = `HTTP ${response.status} ${text.slice(0, 200)}`
      after = Number(response.headers.get('retry-after')) || 0
    } catch (err) {
      problem = err.cause?.message ?? err.message
    }
    const what = `${init.method ?? 'GET'} ${url}: ${problem}`
    if (n === tries) throw new Error(`${what} (${tries} tries)`)
    const ms = Math.min(Math.max(after * 1000, 2000 * 2 ** (n - 1)), 120_000)
    log(`${what}; trying again in ${ms / 1000} s`)
    await wait(ms)
  }
}

/**
 * @param {{ name: string, version: string, changelog: string|null }[]} packages
 * @param {{ api: string, token: string, hasTag: (tag: string) => boolean, pushTag: (tag: string) => void, dryRun?: boolean, log?: (line: string) => void }} options
 * @returns {Promise<{ made: string[], there: string[], untagged: string[], failed: string[] }>}
 */
export async function makeReleases(packages, { api, token, hasTag, pushTag, dryRun = false, log = console.log, ...more }) {
  const result = { made: [], there: [], untagged: [], failed: [] }
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) }
  const ask = (path, init) => request(`${api}${path}`, { headers, log, ...more, ...init })
  for (const { name, version, changelog } of packages) {
    const tag = `${name}@${version}`
    try {
      const { status, body } = await ask(`/releases/tags/${encodeURIComponent(tag)}`)
      if (status === 200) { result.there.push(tag); continue }
      if (status !== 404) throw new Error(`HTTP ${status} ${body?.message ?? ''}`)
      if (!hasTag(tag)) { result.untagged.push(tag); continue }
      if (dryRun) { result.made.push(tag); continue }
      pushTag(tag)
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
      result.failed.push(tag) // the others still get theirs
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
    if (!isPrivate) out.push({ name, version, changelog: await readFile(join(dir, 'CHANGELOG.md'), 'utf8').catch(() => null) })
  }
  return out
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository = 'johnhenry/browsermesh', GITHUB_API_URL: base = 'https://api.github.com' } = process.env
  const dryRun = process.argv.includes('--dry-run')
  if (!token && !dryRun) throw new Error('GITHUB_TOKEN is not set')
  const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
  const { made, there, untagged, failed } = await makeReleases(await publicPackages(), {
    api: `${base}/repos/${repository}`, token, dryRun,
    hasTag: (tag) => git('tag', '--list', tag) === tag,
    pushTag: (tag) => git('push', 'origin', `refs/tags/${tag}`),
  })
  console.log(`${there.length} release pages are there already`)
  for (const tag of made) console.log(`${dryRun ? 'Missing' : 'Made'}: ${tag}`)
  for (const tag of untagged) console.log(`::warning title=No release page::${tag} has no git tag, so no release page was made`)
  for (const tag of failed) console.log(`::error title=No release page::${tag}. The package itself may be on npm. Run this job again to make the page.`)
  if (failed.length) process.exitCode = 1
}
