/**
 * cli.mjs — `meshctl`'s `main()`, the one function `bin/meshctl.mjs` calls
 * and `test/helpers.mjs`'s `runCli()` calls in-process.
 *
 * Every command group funnels through `main()` -> `dispatch()`:
 *   - `identity` and `vm` never touch the mesh (see `commands.mjs`'s and
 *     `vm-bridge.mjs`'s own doc comments for why).
 *   - `hosts`, `host describe`, `pods *`, `watch` all need a connected
 *     `MeshctlSession` (`connect.mjs`) first, built from `--loopback` or
 *     `--signaling`, and torn down in a `finally` whether the command
 *     succeeded or not.
 *
 * `main()` is the ENTIRE JSON-first output contract in one place: parse
 * argv (`args.mjs`), run the command, print exactly one `{ok, result}` or
 * `{ok: false, error}` document (`output.mjs`), return an exit code --
 * never `process.exit()` itself, so tests can call it in-process and read
 * `process.exitCode`-equivalent as a return value instead of forking.
 */

import {
  EXIT_CODE, UsageError, resolveFormat, formatDocument, okEnvelope, errorEnvelope, exitCodeForError, exitCodeForHosts,
  hostsError, createLogger,
} from './output.mjs'
import { parseCommand } from './args.mjs'
import { DEFAULT_IDENTITY_PATH, loadOrCreateIdentity } from './identity.mjs'
import { connect } from './connect.mjs'
import {
  cmdHosts, cmdHostDescribe, cmdPodsList, cmdPodsSpawn, cmdPodsStatus, cmdPodsSend, cmdPodsExec,
  cmdPodsSnapshot, cmdPodsRestore, cmdPodsDrain, cmdPodsSupervise, cmdPodsSupervised, cmdPodsCrash, cmdWatch,
} from './commands.mjs'
import { runVmCommand, VM_COMMANDS } from './vm-bridge.mjs'

/** `meshctl --help`'s JSON usage document. */
function usageDocument() {
  return {
    name: 'meshctl',
    description: 'External CLI for the browsermesh hosted-pods control surface (issue #185 item 5). '
      + 'meshctl is itself a pod: it boots its own mesh identity, joins the mesh, and issues the same '
      + 'pod-host:request envelopes the in-mesh client uses -- there is no separate admin API.',
    globalFlags: {
      '--loopback': 'connect via an in-process mesh with its own hosts (tests/examples/dev)',
      '--signaling <ws://...>': 'connect to a real mesh via this signaling server',
      '--relay <ws://...>': 'optional relay fallback transport, used with --signaling (opened, not yet used for pod-host traffic; it is not sealed -- see --wsh-relay)',
      '--wsh-relay <wss://...>': 'reach hosts through a pipe relay over a sealed, key-authenticated wsh link (repeatable); works alone (no WebRTC, no --signaling) or with --signaling, where the sealed link is tried first',
      '--identity <file>': `identity file path (default: ${DEFAULT_IDENTITY_PATH})`,
      '--realm-dir <dir>': 'realm store for the realm commands (default: ~/.config/browsermesh/realms/); one owner-only directory per realm id',
      '--passphrase-env <VAR>': 'realm commands that sign: the NAME of the environment variable holding the key passphrase (the passphrase is never taken from argv)',
      '--passphrase-file <path>': 'realm commands that sign: a file holding the key passphrase; it must be mode 0600 or the command refuses',
      '--host <ref>': 'a known host pubKey (repeatable); required for hosts/pods spawn auto in real mode',
      '--timeout <ms>': 'pod-host request timeout in ms (default: 10000)',
      '--json': 'force compact JSON output',
      '--pretty': 'force pretty-printed JSON output',
      '--quiet': 'suppress stderr diagnostics',
      '--help, -h': 'print this document and exit 0',
    },
    commands: [
      'identity',
      'hosts  (prints one entry per host, a failed host with its own error; exits 0 if at least one host answered, else the code every host failed with (3 if all refused, 6 if all timed out), else 1)',
      'host describe <host>',
      'pods list <host>',
      'pods spawn <host|auto> --name <n> --lane <l> --kind skill|module|rootfs|command --ref <r> '
        + '[--entry <e>] [--input <json>] [--limits <json>] [--caps a,b] [--env K=V...] '
        + '[--restart never|on-failure|always] [--spec <file.json>] '
        + '[auto only: --requester <pubKey> --min-boundary none|process|language|hardware]',
      'pods status <host> <name>',
      'pods send <host> <name> --payload <json> [--to <podId>]',
      'pods exec <host> <name> -- <argv...>',
      'pods snapshot <host> <name>',
      'pods restore <host> <name>',
      'pods drain <host> <name> [--cascade]',
      'pods supervise <host|auto> --name <n> --kind <k> --ref <r> [--restart never|on-failure|always] '
        + '[--max-restarts n] [--backoff ms] [--parent <name>] (same flags as pods spawn otherwise; '
        + 'auto with --requester <pubKey> / --min-boundary hands placement and every restart to the planner under that requester)',
      'pods supervised',
      'pods crash <host> <name> [--code n]  (dev-only, --loopback only)',
      'watch <host>  (also prints supervisor:* events for pods supervised on this session)',
      'vm spawn <name> --dry-run [--kernel <path>] [--rootfs <path>]',
      'vm exec <name> -- <argv...> --dry-run',
      'vm snapshot <name> --dry-run',
      'vm restore <name> --dry-run',
      'vm drain <name> --dry-run',
      'vm status',
      'realm create <name> [--mode open|invite] [--authority-less] [--ttl 7d] [--issuer-ttl 365d] [--rendezvous <json|file>] [--roles <json|file>]  (signs with a fresh root; sealed keys need a passphrase option unless --authority-less)',
      'realm issue <realm> --role <r> (--pod-id <id> | --public-key <key>) [--ttl 7d] [--out <file>]  (key-bound credential, signed by the issuer key, verified before it is printed)',
      'realm revoke <realm> --serial <n> | --epoch  (a new root-signed descriptor, serial+1; --epoch revokes every credential of the old epoch)',
      'realm rotate <realm>  (a new root, a rotation statement, a new descriptor)',
      'realm ledger <realm>',
      'realm join <descriptor-file|text> [--id <realm id>] [--credential <file>]  (verifies against the pinned id, stores it, makes a per-realm identity; never touches the network)',
      'realm ls',
      'realm inspect <realm>  (the stored descriptor and local profile; cannot list live peers)',
      'realm export <realm> [--descriptor | --credential <serial>] [--out <file>]  (never the root key)',
      'realm invite ...  (not implemented in v1: use realm issue)',
    ],
    exitCodes: EXIT_CODE,
    note: '`vm` talks to a LOCAL VmPodHost directly (no mesh connection); `realm` works on local files only (no mesh connection); `pods`/`hosts`/`watch` go over the mesh.',
  }
}

/**
 * @param {string} cmd
 * @param {import('./connect.mjs').MeshctlSession} session
 * @param {{positionals: string[], flags: object, rest: string[]}} parsed
 */
function dispatchPods(cmd, session, parsed) {
  switch (cmd) {
    case 'list': return cmdPodsList(session, parsed)
    case 'spawn': return cmdPodsSpawn(session, parsed)
    case 'status': return cmdPodsStatus(session, parsed)
    case 'send': return cmdPodsSend(session, parsed)
    case 'exec': return cmdPodsExec(session, parsed)
    case 'snapshot': return cmdPodsSnapshot(session, parsed)
    case 'restore': return cmdPodsRestore(session, parsed)
    case 'drain': return cmdPodsDrain(session, parsed)
    case 'supervise': return cmdPodsSupervise(session, parsed)
    case 'supervised': return cmdPodsSupervised(session)
    case 'crash': return cmdPodsCrash(session, parsed)
    default:
      throw new UsageError(`pods: unknown subcommand '${cmd}' `
        + '(expected one of list|spawn|status|send|exec|snapshot|restore|drain|supervise|supervised|crash)')
  }
}

/**
 * @param {import('./args.mjs').ParsedCommand} parsed
 * @param {object} ctx
 * @param {{write: Function}} ctx.stdout
 * @param {(msg: string) => void} ctx.log
 * @param {AbortSignal} [ctx.signal]
 * @param {Function} [ctx.WebSocketCtor]
 * @param {Record<string, string|undefined>} [ctx.env] - where `--passphrase-env` reads from (default `process.env`).
 * @returns {Promise<*>}
 */
async function dispatch(parsed, ctx) {
  const { group, cmd, positionals, flags, rest } = parsed

  if (group === 'identity') {
    const identityPath = flags.identity || DEFAULT_IDENTITY_PATH
    const identity = await loadOrCreateIdentity({
      identityPath, label: typeof flags.label === 'string' ? flags.label : undefined,
    })
    return {
      podId: identity.podId, label: identity.label, identityPath: identity.identityPath, created: identity.created,
    }
  }

  if (group === 'realm') {
    // Local files and offline signing only; the realm package is loaded inside, so other groups never need it.
    const { runRealmCommand } = await import('./realm/index.mjs')
    return runRealmCommand({ cmd, positionals, flags, env: ctx.env })
  }

  if (group === 'vm') {
    if (!VM_COMMANDS.includes(cmd)) {
      throw new UsageError(`vm: unknown subcommand '${cmd}' (expected one of ${VM_COMMANDS.join('|')})`)
    }
    return runVmCommand({
      command: cmd,
      name: positionals[0],
      argv: rest,
      dryRun: flags['dry-run'] === true,
      kernel: typeof flags.kernel === 'string' ? flags.kernel : undefined,
      rootfs: typeof flags.rootfs === 'string' ? flags.rootfs : undefined,
      onLog: ctx.log,
    })
  }

  // Everything below needs a connected mesh session. A real invocation
  // (or a loopback one meant to stand alone) builds and tears down its own
  // via `connect()` -- `--loopback`'s hosts are an `InMemoryPodHostDriver`
  // that lives only as long as THIS process, so there is no way for a
  // second `meshctl` invocation to see a pod the first one spawned, and
  // that's by design (see `loopback.mjs`'s header). `ctx.session`, settable
  // only by `main()`'s own `io.session` (never by a CLI flag -- there is no
  // `--session`), lets `test/helpers.mjs` drive several commands against
  // ONE still-open loopback (or fake-real) session in-process, the way an
  // embedder holding `meshctl` open across several `main()` calls would --
  // the session is then the CALLER's to close, not this function's.
  let session = ctx.session
  let ownsSession = false
  if (!session) {
    const identityPath = flags.identity || DEFAULT_IDENTITY_PATH
    const cliIdentity = await loadOrCreateIdentity({
      identityPath, label: typeof flags.label === 'string' ? flags.label : undefined,
    })
    const timeoutMs = flags.timeout !== undefined ? Number(flags.timeout) : undefined
    session = await connect({
      flags, cliIdentity, timeoutMs, onLog: ctx.log, WebSocketCtor: ctx.WebSocketCtor,
    })
    ownsSession = true
  }

  try {
    if (group === 'hosts') return await cmdHosts(session, { flags })
    if (group === 'host') {
      if (cmd !== 'describe') throw new UsageError(`host: unknown subcommand '${cmd}' (expected 'describe')`)
      return await cmdHostDescribe(session, { positionals })
    }
    if (group === 'pods') return await dispatchPods(cmd, session, { positionals, flags, rest })
    if (group === 'watch') {
      return await cmdWatch(session, { positionals }, {
        writeLine: (line) => ctx.stdout.write(`${line}\n`),
        signal: ctx.signal,
      })
    }
    throw new UsageError(`unknown command '${group}${cmd ? ` ${cmd}` : ''}'`)
  } finally {
    if (ownsSession) await session.close()
  }
}

/**
 * @param {string[]} argv - `process.argv.slice(2)`-shaped.
 * @param {object} [io]
 * @param {{write: Function, isTTY?: boolean}} [io.stdout]
 * @param {{write: Function}} [io.stderr]
 * @param {AbortSignal} [io.signal] - Aborts `watch`; `bin/meshctl.mjs` wires SIGINT to this.
 * @param {Function} [io.WebSocketCtor] - Injectable `WebSocket`, for tests of the real-mesh path.
 * @param {Record<string, string|undefined>} [io.env] - Test-only: the environment `realm` reads passphrases from.
 * @param {import('./connect.mjs').MeshctlSession} [io.session] - Test-only: reuse an
 *   already-connected session instead of building (and closing) a fresh one -- see
 *   `dispatch()`'s own comment on why `--loopback` otherwise can't share pod state
 *   across separate `main()` calls. Never set by a CLI flag.
 * @returns {Promise<number>} An `EXIT_CODE` value.
 */
export async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout
  const stderr = io.stderr || process.stderr

  let parsed
  try {
    parsed = parseCommand(argv)
  } catch (err) {
    const format = resolveFormat({ stream: stdout })
    stderr.write(`${formatDocument(errorEnvelope(err), format)}\n`)
    return exitCodeForError(err.code)
  }

  const format = resolveFormat({ json: parsed.flags.json, pretty: parsed.flags.pretty, stream: stdout })

  if (parsed.help) {
    stdout.write(`${formatDocument(okEnvelope(usageDocument()), format)}\n`)
    return EXIT_CODE.OK
  }

  const log = createLogger({ quiet: parsed.flags.quiet, stream: stderr })

  // `createPodHostClient()`'s own per-request timeout timer is deliberately
  // UNREF'd ("never hold a Node process open for an in-flight request" --
  // its own doc comment, correct for a long-lived mesh node whose client
  // shouldn't itself keep the process alive). `meshctl` is the opposite
  // case: a short-lived CLI that is NOTHING BUT an in-flight request --
  // over `--loopback`'s in-memory transport there may be no other ref'd
  // handle at all, so without this, a request to an unresponsive host can
  // let the event loop go idle and exit before that unref'd timer ever
  // fires, silently dropping the `ETIMEDOUT` this command was supposed to
  // report. A trivial ref'd ticker for the lifetime of one dispatch is
  // cheap insurance against exactly that.
  const keepAlive = setInterval(() => {}, 60_000)
  try {
    const result = await dispatch(parsed, {
      stdout, log, signal: io.signal, WebSocketCtor: io.WebSocketCtor, session: io.session, env: io.env,
    })
    stdout.write(`${formatDocument(okEnvelope(result), format)}\n`)
    // `hosts` prints every host's entry, a failed one with its own `error`; the exit code still says whether ANYTHING worked.
    if (parsed.group !== 'hosts') return EXIT_CODE.OK
    // A failure says why on stderr, as for every other command.
    const failure = hostsError(result)
    if (failure) stderr.write(`${formatDocument(errorEnvelope(failure), format)}\n`)
    return exitCodeForHosts(result)
  } catch (err) {
    stderr.write(`${formatDocument(errorEnvelope(err), format)}\n`)
    return exitCodeForError(err && err.code)
  } finally {
    clearInterval(keepAlive)
  }
}
