// Type definitions for @johnhenry/browsermesh-pod

import type { PodIdentity } from "@johnhenry/browsermesh-primitives";

// ── Pod kind & capability detection ─────────────────────────────────────────

export type PodKind =
  | "service-worker"
  | "shared-worker"
  | "worker"
  | "worklet"
  | "server"
  | "iframe"
  | "spawned"
  | "window";

export declare function detectPodKind(g?: object): PodKind;

export interface PodCapabilities {
  messaging: {
    postMessage: boolean;
    messageChannel: boolean;
    broadcastChannel: boolean;
    sharedWorker: boolean;
    serviceWorker: boolean;
  };
  network: {
    fetch: boolean;
    webSocket: boolean;
    webTransport: boolean;
    webRTC: boolean;
  };
  storage: {
    indexedDB: boolean;
    cacheAPI: boolean;
    opfs: boolean;
  };
  compute: {
    wasm: boolean;
    sharedArrayBuffer: boolean;
    offscreenCanvas: boolean;
  };
}

export declare function detectCapabilities(g?: object): PodCapabilities;

// ── Wire protocol messages ───────────────────────────────────────────────────

export declare const POD_HELLO: "pod:hello";
export declare const POD_HELLO_ACK: "pod:hello-ack";
export declare const POD_GOODBYE: "pod:goodbye";
export declare const POD_MESSAGE: "pod:message";
export declare const POD_RPC_REQUEST: "pod:rpc-request";
export declare const POD_RPC_RESPONSE: "pod:rpc-response";

export interface PodHelloMessage {
  type: typeof POD_HELLO;
  podId: string;
  kind: string;
  capabilities: PodCapabilities | null;
  ts: number;
}

export interface PodHelloAckMessage {
  type: typeof POD_HELLO_ACK;
  podId: string;
  kind: string;
  targetPodId: string;
  ts: number;
}

export interface PodGoodbyeMessage {
  type: typeof POD_GOODBYE;
  podId: string;
  ts: number;
}

export interface PodMessage {
  type: typeof POD_MESSAGE;
  from: string;
  to: string;
  payload: unknown;
  ts: number;
}

export interface PodRpcRequestMessage {
  type: typeof POD_RPC_REQUEST;
  from: string;
  to: string;
  method: string;
  params: unknown;
  requestId: string;
  ts: number;
}

export interface PodRpcResponseMessage {
  type: typeof POD_RPC_RESPONSE;
  from: string;
  to: string;
  requestId: string;
  result: unknown;
  error: string | null;
  ts: number;
}

export declare function createHello(opts: {
  podId: string;
  kind: string;
  capabilities?: PodCapabilities | null;
}): PodHelloMessage;

export declare function createHelloAck(opts: {
  podId: string;
  kind: string;
  targetPodId: string;
}): PodHelloAckMessage;

export declare function createGoodbye(opts: { podId: string }): PodGoodbyeMessage;

export declare function createMessage(opts: {
  from: string;
  to: string;
  payload?: unknown;
}): PodMessage;

export declare function createRpcRequest(opts: {
  from: string;
  to: string;
  method: string;
  params?: unknown;
  requestId: string;
}): PodRpcRequestMessage;

export declare function createRpcResponse(opts: {
  from: string;
  to: string;
  requestId: string;
  result?: unknown;
  error?: string;
}): PodRpcResponseMessage;

// ── Transport adapters ───────────────────────────────────────────────────────

export interface TransportAdapter {
  readonly ready: boolean;
  /**
   * 'same-origin' when only scripts of this origin/process can put messages on the transport
   * (unsigned messages are accepted by default); anything else, or absent, means signatures
   * are required by default.
   */
  readonly trust?: 'same-origin' | 'untrusted';
  /** `meta.peerId`: set by a transport whose link authenticated the peer's identity. */
  onMessage(handler: (msg: any, meta?: { peerId?: string }) => void): void;
  open(): Promise<void>;
  send(msg: any): void;
  close(): Promise<void>;
}

export declare class BroadcastChannelTransport implements TransportAdapter {
  constructor(channelName: string, BCConstructor?: new (name: string) => any);
  get ready(): boolean;
  onMessage(handler: (msg: any) => void): void;
  open(): Promise<void>;
  send(msg: any): void;
  close(): Promise<void>;
}

export declare class EventEmitterTransport implements TransportAdapter {
  constructor(bus?: Set<(msg: any, sender: EventEmitterTransport) => void>);
  static createBus(): Set<(msg: any, sender: EventEmitterTransport) => void>;
  get ready(): boolean;
  get bus(): Set<(msg: any, sender: EventEmitterTransport) => void>;
  onMessage(handler: (msg: any) => void): void;
  open(): Promise<void>;
  send(msg: any): void;
  close(): Promise<void>;
}

export declare class NullTransport implements TransportAdapter {
  get ready(): boolean;
  onMessage(handler: (msg: any) => void): void;
  open(): Promise<void>;
  send(msg: any): void;
  close(): Promise<void>;
}

export interface WebSocketTransportReconnectOptions {
  baseMs?: number;
  maxMs?: number;
  maxAttempts?: number;
}

export interface WebSocketTransportOptions {
  url: string;
  podId: string;
  WebSocket?: new (url: string) => any;
  protocol?: "relay" | "signaling";
  signalingUrl?: string;
  peersFromSignaling?: boolean;
  reconnect?: WebSocketTransportReconnectOptions;
  onLog?: (msg: string) => void;
  /** A PodIdentity (or `{ podId, rawPublicKey(), sign(bytes) }`): answers a signalling server's protocol 2 challenge. `identity.podId` must equal `podId`. */
  identity?: { podId: string; rawPublicKey(): Promise<Uint8Array>; sign(data: Uint8Array): Promise<Uint8Array> };
  /** `auto` (default): protocol 2 when offered, else the open flow. `required`: never fall back. `off`: never sign. */
  authentication?: "auto" | "required" | "off";
  /** The server origin to sign when it differs from the URL's. */
  origin?: string;
  /** With an identity in `auto` mode: ms to wait for the challenge before registering the open way (default 2000). */
  challengeWaitMs?: number;
}

export declare const SIGNALING_PROTOCOL: 2;

/** A signalling registration the server refused, or one that could not be completed. */
export declare class SignalingAuthError extends Error {
  constructor(code: string, message: string);
  /** The server's code (`protocol-unsupported`, `bad-nonce`, `challenge-expired`, `bad-pod-id`, `bad-key`, `bad-signature`, `pod-id-mismatch`) or `no-challenge`, `auth-required`, `sign-failed`. */
  code: string;
}

/** The server requires protocol 2 and there is no identity to sign with. */
export declare class SignalingAuthRequiredError extends SignalingAuthError {
  constructor(message?: string);
}

export declare class WebSocketTransport implements TransportAdapter {
  constructor(opts: WebSocketTransportOptions);
  get ready(): boolean;
  /** Pod ids the signalling server itself stamped verified: a hint with the server's word, not broadcast recipients. */
  get serverVerifiedPeers(): Set<string>;
  /** What the signalling server said on registration; null before, and for the relay dialect. */
  get registration(): { mode: string; verified: boolean } | null;
  /** Why the server does not let this pod in on the primary connection, else null. `final`: the transport has stopped trying (until `open()`). */
  get refusal(): (Error & { code: 'REGISTRATION_REFUSED'; final: boolean }) | null;
  /** Pod ids the server named (hints of whom to greet) plus the confirmed ones. */
  get knownPeers(): Set<string>;
  /** Pod ids whose signed hello or ack verified: the recipients of broadcasts. */
  get verifiedPeers(): Set<string>;
  confirmPeer(podId: string): void;
  forgetPeer(podId: string): void;
  /** Each time the signalling server says that a pod has registered, also one that is known. Returns the unsubscribe function. */
  onPeerRegistered(handler: (podId: string) => void): () => void;
  /** Each time the server says that a pod is not there: it left, or a message for it could not be delivered. Returns the unsubscribe function. */
  onPeerAbsent(handler: (podId: string) => void): () => void;
  onMessage(handler: (msg: any) => void): void;
  open(): Promise<void>;
  /** For one peer (`msg.to`): false if the message did not leave, because the transport is not registered now. */
  send(msg: any): boolean | undefined;
  close(): Promise<void>;
}

// ── Discovery adapters ────────────────────────────────────────────────────────

export interface PeerFoundInfo {
  podId: string;
  kind?: string;
  sid?: string | null;
  authenticated?: boolean;
}

export interface PeerLostInfo {
  podId: string;
  sid?: string | null;
  authenticated?: boolean;
}

export interface DiscoveryAdapter {
  onPeerDiscovered(handler: (info: PeerFoundInfo) => void): void;
  onPeerLost(handler: (info: PeerLostInfo) => void): void;
  onMessage(handler: (msg: any) => void): void;
  start(): Promise<void>;
  stop(opts?: { silent?: boolean }): Promise<void>;
}

export declare class TransportDiscovery implements DiscoveryAdapter {
  constructor(opts: {
    transport: TransportAdapter;
    localPodId: string;
    localKind: string;
    capabilities?: PodCapabilities | null;
    timeout?: number;
    /** A `MessageSigner`: hello, ack and goodbye are signed with it. */
    signer?: { sign(msg: any): Promise<any> } | null;
    guard?: unknown;
    /** Admit unsigned discovery messages from older peers (default true for a bare adapter; `Pod` passes its own policy). */
    allowUnsigned?: boolean;
  });
  onPeerDiscovered(handler: (info: PeerFoundInfo) => void): void;
  onPeerLost(handler: (info: PeerLostInfo) => void): void;
  onDropped(handler: (info: { reason: string; type: string }) => void): void;
  onMessage(handler: (msg: any) => void): void;
  start(): Promise<void>;
  stop(opts?: { silent?: boolean }): Promise<void>;
}

export declare class NullDiscovery implements DiscoveryAdapter {
  onPeerDiscovered(handler: (info: PeerFoundInfo) => void): void;
  onPeerLost(handler: (info: PeerLostInfo) => void): void;
  onMessage(handler: (msg: any) => void): void;
  start(): Promise<void>;
  stop(opts?: { silent?: boolean }): Promise<void>;
}

// ── Pod ────────────────────────────────────────────────────────────────────

export type PodState = "idle" | "booting" | "ready" | "shutdown";
export type PodRole = "autonomous" | "child" | "peer" | "controlled" | "hybrid";

export interface PeerInfo {
  podId: string;
  kind?: string;
  role?: string;
  lastSeen: number;
  /** The session id the peer's signed hello named (null when it was not signed). */
  sid?: string | null;
  /** True when the peer proved its key (a verified signature, or a link that authenticates the peer); false for an unsigned hello admitted from an older peer. */
  authenticated?: boolean;
}

export interface PodBootOptions {
  identity?: PodIdentity | { podId: string };
  transport?: TransportAdapter;
  discovery?: DiscoveryAdapter;
  discoveryChannel?: string;
  handshakeTimeout?: number;
  discoveryTimeout?: number;
  globalThis?: typeof globalThis;
  /** Sign outgoing messages with the pod key (default true). `send()` then settles after signing. */
  sign?: boolean;
  /**
   * Accept unsigned pod:message / pod:rpc-response from older peers. Default: true for a
   * transport whose `trust` is 'same-origin' and for window messages, false otherwise.
   * Unsigned pod:rpc-request is never accepted.
   */
  allowUnsigned?: boolean;
  /** Overrides the transport's `trust`. */
  trust?: 'same-origin' | 'untrusted';
  /**
   * Which windows may post to this pod (`message` events). Default: none. A message is accepted only if it
   * matches every constraint given: `event.source` is one of `sources` (or the embedding parent / opener
   * with `parent: true`), and `event.origin` is one of `origins` (exact origins; `'null'` only if listed).
   */
  window?: {
    sources?: object[];
    parent?: boolean;
    origins?: string[];
    /** `targetOrigin` of the hello posted to the parent. Default: the sole entry of `origins`, else `'*'`. */
    targetOrigin?: string;
  };
  replay?: { maxSenders?: number; maxSessionsPerSender?: number };
}

export interface PodShutdownOptions {
  silent?: boolean;
}

export interface PodJSON {
  podId: string | null;
  kind: PodKind | null;
  role: PodRole;
  state: PodState;
  capabilities: PodCapabilities | null;
  peerCount: number;
  peers: string[];
}

export declare class Pod {
  constructor();

  get podId(): string | null;
  get identity(): PodIdentity | null;
  get capabilities(): PodCapabilities | null;
  get kind(): PodKind | null;
  get role(): PodRole;
  get state(): PodState;
  get peers(): Map<string, PeerInfo>;
  get transport(): BroadcastChannelTransport | EventEmitterTransport | WebSocketTransport | NullTransport | null;

  boot(opts?: PodBootOptions): Promise<void>;
  shutdown(opts?: PodShutdownOptions): Promise<void>;
  /** Messages refused so far, by reason. */
  get dropped(): Record<'unsigned' | 'unsigned-rpc' | 'malformed' | 'sender-mismatch' | 'bad-signature' | 'replay' | 'window-source', number>;
  send(targetPodId: string, payload: unknown): Promise<void>;
  broadcast(payload: unknown): Promise<void>;
  on(event: string, cb: (data: any) => void): void;
  off(event: string, cb: (data: any) => void): void;
  toJSON(): PodJSON;

  protected _onInstallListeners(g: object): void;
  protected _onReady(): void;
  protected _onMessage(msg: any): void;
  protected _emit(event: string, data: any): void;
}

export interface InjectedPodOptions {
  extensionBridge?: { postMessage: (msg: any) => void } | null;
}

export interface PageContext {
  url: string;
  title: string;
  origin: string;
  favicon: string;
}

export interface StructuredPageData {
  title: string;
  url: string;
  meta: Record<string, string>;
  headings: Array<{ tag: string; text: string }>;
}

export declare class InjectedPod extends Pod {
  constructor(opts?: InjectedPodOptions);
  get pageContext(): PageContext | null;
  extractText(): string;
  extractStructured(): StructuredPageData | Record<string, never>;
  showOverlay(): void;
  hideOverlay(): void;
  emit(event: string, data: any): void;
  shutdown(opts?: PodShutdownOptions): Promise<void>;
}

// ── Runtime entrypoints ───────────────────────────────────────────────────────

export interface RuntimeOptions {
  context?: typeof globalThis;
  identity?: PodIdentity;
  discoveryTimeout?: number;
  handshakeTimeout?: number;
  [key: string]: unknown;
}

export declare function installPodRuntime(opts?: RuntimeOptions): Promise<Pod>;
export declare const createRuntime: typeof installPodRuntime;
export declare function createClient(opts?: RuntimeOptions): Promise<Pod>;
export declare function createServer(opts?: RuntimeOptions): Promise<Pod>;

// ── Pod host protocol (issue #185 control surface) ───────────────────────────

export type PodHostVerb =
  | "spawn" | "status" | "send" | "exec"
  | "snapshot" | "restore" | "drain" | "list";

export declare const POD_HOST_VERB: Readonly<{
  SPAWN: "spawn"; STATUS: "status"; SEND: "send"; EXEC: "exec";
  SNAPSHOT: "snapshot"; RESTORE: "restore"; DRAIN: "drain"; LIST: "list";
}>;
export declare const POD_HOST_VERBS: readonly PodHostVerb[];

export type PodLane = "isolate" | "microvm" | "node" | "browser";

export declare const POD_LANE: Readonly<{
  ISOLATE: "isolate"; MICROVM: "microvm"; NODE: "node"; BROWSER: "browser";
}>;
export declare const POD_LANES: readonly PodLane[];
export declare const POD_LANE_VERBS: Readonly<Record<PodLane, readonly PodHostVerb[]>>;
export declare function laneSupports(lane: string, verb: string): boolean;

export type PodLifecycleState =
  | "cold" | "booting" | "registered" | "serving"
  | "paused" | "snapshotted" | "restoring" | "draining" | "gone";

export declare const POD_LIFECYCLE: Readonly<{
  COLD: "cold"; BOOTING: "booting"; REGISTERED: "registered"; SERVING: "serving";
  PAUSED: "paused"; SNAPSHOTTED: "snapshotted"; RESTORING: "restoring";
  DRAINING: "draining"; GONE: "gone";
}>;
export declare const POD_LIFECYCLE_STATES: readonly PodLifecycleState[];
export declare const POD_LIFECYCLE_TRANSITIONS: Readonly<
  Record<PodLifecycleState, readonly PodLifecycleState[]>
>;
export declare function canTransition(from: string, to: string): boolean;

export type PodHostErrorCode =
  | "EACCES" | "ENOENT" | "EEXIST" | "EINVAL"
  | "ENOTSUP" | "ELANE" | "ETIMEDOUT" | "EBUSY";

export declare const POD_HOST_ERROR: Readonly<Record<PodHostErrorCode, PodHostErrorCode>>;

export declare class PodHostDriverError extends Error {
  constructor(code: PodHostErrorCode | string, message: string, details?: object | null);
  code: string;
  details: object | null;
  toJSON(): { code: string; message: string };
  static from(err: unknown): PodHostDriverError;
}

export declare function createUnsupportedDriverMethod(
  verb: string,
  lane?: string,
  opts?: { code?: string; message?: string },
): () => Promise<never>;

export interface PodSpecRun {
  kind: "skill" | "module" | "rootfs" | "command";
  ref: string;
  entry?: string;
  input?: unknown;
}

export interface PodSpecLimits {
  vcpus?: number;
  memMib?: number;
  timeoutMs?: number;
  netRateLimiter?: Record<string, unknown>;
  blockRateLimiter?: Record<string, unknown>;
}

export interface PodSpecRestart {
  policy: "never" | "on-failure" | "always";
  maxRestarts?: number;
  backoffMs?: number;
}

export interface PodSpecLinks {
  parent?: string;
  hostedBy?: string;
  detachOnParentExit?: boolean;
}

export interface PodSpec {
  name: string;
  lane?: PodLane;
  run: PodSpecRun;
  limits?: PodSpecLimits;
  caps?: string[];
  env?: Record<string, string>;
  budget?: { credits: number; currency?: string };
  restart?: Partial<PodSpecRestart>;
  labels?: Record<string, string>;
  links?: PodSpecLinks;
}

export interface NormalizedPodSpec extends PodSpec {
  lane: PodLane;
  restart: PodSpecRestart;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

export declare function validatePodSpec(spec: unknown): ValidationResult<NormalizedPodSpec>;
export declare function validateVerbRequest(
  verb: string,
  payload?: unknown,
): ValidationResult<Record<string, unknown>>;

export declare const POD_HOST_REQUEST: "pod-host:request";
export declare const POD_HOST_RESPONSE: "pod-host:response";
export declare const POD_HOST_EVENT: "pod-host:event";
export declare const POD_HOST_EVENT_KIND: Readonly<{
  LIFECYCLE: "lifecycle"; LOG: "log"; EXIT: "exit";
}>;

export interface PodHostExitEventData {
  name: string;
  code?: number;
  reason?: "drained" | "crashed" | "host-lost" | "evicted";
  restartable: boolean;
}

export interface PodHostRequestEnvelope {
  type: "pod-host:request";
  requestId: string;
  verb: string;
  payload: Record<string, unknown>;
  ts: number;
}

export interface PodHostResponseEnvelope {
  type: "pod-host:response";
  requestId: string;
  ok: boolean;
  result: unknown;
  error: { code: string; message: string } | null;
  ts: number;
}

export interface PodHostEventEnvelope {
  type: "pod-host:event";
  kind: string;
  data: Record<string, unknown>;
  ts: number;
}

export declare function createHostRequest(
  verb: string,
  payload?: Record<string, unknown>,
  opts?: { requestId?: string },
): PodHostRequestEnvelope;

export declare function createHostResponse(
  requestId: string,
  opts: { ok: boolean; result?: unknown; error?: { code: string; message: string } },
): PodHostResponseEnvelope;

export declare function createHostEvent(
  kind: string,
  data?: Record<string, unknown>,
): PodHostEventEnvelope;

export interface PodHostStatus {
  name: string;
  lane: string;
  state: PodLifecycleState;
  createdAt: number;
  updatedAt: number;
  spec?: NormalizedPodSpec;
  podId?: string | null;
  inbox?: number;
  execs?: number;
  /** True for a pod that is asleep (state `cold`) on a hibernating host. */
  sleeping?: boolean;
  /** True while a sleeping pod is being woken (state `booting`). */
  waking?: boolean;
  sleptAt?: number;
  wakes?: number;
}

export interface PodExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface PodHostDriver {
  lane: string;
  capabilities(): { verbs: string[] };
  spawn(spec: PodSpec, options?: { wake?: { discoveryWindowMs?: number; podId?: string | null } }): Promise<PodHostStatus>;
  status(name: string): Promise<PodHostStatus>;
  send(name: string, msg: { to?: string; payload: unknown }): Promise<object>;
  exec(name: string, argv: string[], opts?: { timeoutMs?: number }): Promise<PodExecResult>;
  snapshot(name: string): Promise<PodHostStatus>;
  restore(name: string): Promise<PodHostStatus>;
  drain(name: string, opts?: { cascade?: boolean }): Promise<PodHostStatus>;
  list(): Promise<PodHostStatus[]>;
  onEvent?(fn: (event: PodHostEventEnvelope) => void): () => void;
}

export declare const HIBERNATION_DEFAULTS: Readonly<{
  idleMs: number; wakeTimeoutMs: number; discoveryWindowMs: number; maxQueuedPerPod: number; maxConcurrentWakes: number;
}>;
export declare const HIBERNATION_REASON: Readonly<{ SLEPT: 'slept'; WAKING: 'waking'; WOKE: 'woke'; WAKE_FAILED: 'wake-failed' }>;
export declare const WAKE_FAILURE: Readonly<{
  TIMEOUT: 'wake-timeout'; FAILED: 'wake-failed'; QUEUE_FULL: 'wake-queue-full'; CAPACITY: 'wake-capacity';
  REFUSED: 'wake-refused'; IDENTITY: 'identity-changed';
}>;
export interface HibernationStore {
  get(name: string): Promise<object | null>;
  put(name: string, record: object): Promise<void>;
  delete(name: string): Promise<void>;
  list(): Promise<object[]>;
}
export declare class MemoryHibernationStore implements HibernationStore {
  get(name: string): Promise<object | null>;
  put(name: string, record: object): Promise<void>;
  delete(name: string): Promise<void>;
  list(): Promise<object[]>;
}
export interface HibernatingDriver extends PodHostDriver {
  deliver(to: string, msg: { to?: string; payload: unknown }): Promise<object>;
  resolve(podId: string): Promise<string | null>;
  sweep(): Promise<{ slept: string[]; failed: Array<{ name: string; code: string; message: string }> }>;
  sleep(name: string): Promise<PodHostStatus>;
  start(): void;
  dispose(): void;
  stats(): { sleeps: number; wakes: number; wakeFailures: number; lastWakeMs: number | null };
  attachPlacement(placement: { admitWake?: Function; onSleep?: Function; onWakeFailed?: Function }): void;
}
export declare function createHibernatingDriver(inner: PodHostDriver, opts?: {
  store?: HibernationStore; idleMs?: number; wakeTimeoutMs?: number; discoveryWindowMs?: number;
  maxQueuedPerPod?: number; maxConcurrentWakes?: number; sweepIntervalMs?: number;
  eligible?: (spec: object) => boolean;
  admitWake?: (info: { name: string; spec: object }) => Promise<void> | void;
  onSleep?: (info: { name: string; spec: object }) => void;
  onWakeFailed?: (info: { name: string; spec: object }) => void;
  now?: () => number; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (timer: unknown) => void;
}): HibernatingDriver;

export declare class InMemoryPodHostDriver implements PodHostDriver {
  constructor(opts?: {
    lane?: PodLane;
    verbs?: string[];
    exec?: (argv: string[], ctx: { name: string; timeoutMs?: number }) => Promise<PodExecResult>;
  });
  get lane(): string;
  capabilities(): { verbs: string[] };
  onEvent(fn: (event: PodHostEventEnvelope) => void): () => void;
  spawn(spec: PodSpec): Promise<PodHostStatus>;
  status(name: string): Promise<PodHostStatus>;
  send(name: string, msg: { to?: string; payload: unknown }): Promise<{ delivered: boolean; inbox: number }>;
  exec(name: string, argv: string[], opts?: { timeoutMs?: number }): Promise<PodExecResult>;
  snapshot(name: string): Promise<PodHostStatus>;
  restore(name: string): Promise<PodHostStatus>;
  drain(name: string, opts?: { cascade?: boolean }): Promise<PodHostStatus>;
  /** TEST-ONLY: force a live pod straight to `gone` with `reason: 'crashed'`. */
  crash(name: string, opts?: { code?: number }): Promise<PodHostStatus>;
  list(): Promise<PodHostStatus[]>;
}

// ── Browser lane: in-page driver ─────────────────────────────────────────

export declare const DEFAULT_DISCOVERY_CHANNEL: string;
export declare const BROWSER_HOST_READY: "browser-host:ready";

export declare function readPodName(g: object): string | null;

export declare function bootHostedPod(opts?: {
  globalThis?: object;
  channel?: string;
  name?: string;
  handshakeTimeout?: number;
  discoveryTimeout?: number;
  PodClass?: typeof Pod;
}): Promise<{ pod: Pod; name: string | null }>;

export declare function createInPageDriver(opts: {
  globalThis?: object;
  podUrl: string;
  channel?: string;
  spawnKind?: "iframe" | "window" | "worker";
  timeoutMs?: number;
  childHandshakeTimeoutMs?: number;
  childDiscoveryTimeoutMs?: number;
  BCConstructor?: new (name: string) => unknown;
  driverId?: string;
}): PodHostDriver & { close(): void };

// ── Pod runtimes (the adapter between a lane driver and what runs a module) ──

export type RuntimeBoundary = "none" | "process" | "language" | "hardware";

export declare const RUNTIME_BOUNDARY: Readonly<{
  NONE: "none";
  PROCESS: "process";
  LANGUAGE: "language";
  HARDWARE: "hardware";
}>;

/** Environment variable names a requester may not set (they change how code is loaded or limited). */
export declare const FORBIDDEN_ENV_NAME: RegExp;

export interface PodRuntimeStartOptions {
  name: string;
  /** Absolute path on the host, from the host's own catalog. */
  modulePath: string;
  readPaths: string[];
  env: Record<string, string>;
  input: unknown;
  limits: { memMib?: number };
  onLog(line: string): void;
  /** Fires once if the pod stops on its own; not for a `terminate()`. */
  onExit(info: { code: number | null; reason: "oom" | "timeout" | "crashed" | "exited" }): void;
}

export interface PodRuntimeHandle {
  request(payload: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
  terminate(): Promise<void>;
}

/**
 * What a lane driver needs from whatever runs a module. `worker_threads`
 * (`boundary: "none"`) and a permission-model child process
 * (`boundary: "process"`) are in `@johnhenry/browsermesh-pod/node-runtimes`;
 * a runtime claiming `lane: "isolate"` must have boundary "language" or "hardware".
 */
export interface PodRuntime {
  kind: string;
  lane: PodLane;
  boundary: RuntimeBoundary;
  start(opts: PodRuntimeStartOptions): Promise<PodRuntimeHandle>;
}

export declare function createRuntimeLaneDriver(opts: {
  runtime: PodRuntime;
  /** Module names a podspec's `run.ref` may name, to absolute paths on this host. */
  modules?: Record<string, string | { path: string; readPaths?: string[] }>;
  maxPods?: number;
  maxMemMib?: number;
  defaultMemMib?: number;
  sendTimeoutMs?: number;
}): PodHostDriver & { runtime: PodRuntime };
