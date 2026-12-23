import type { ComputerSize } from "@rakazo/contracts";
import type {
  AgentRunRequest,
  AgentRuntimeCapabilities,
  AgentRuntimeEvent,
} from "./agent-runtime.js";
import type { AutoReviewCapabilities, AutoReviewRequest, AutoReviewResult } from "./auto-review.js";
import type { BackgroundJob, BackgroundJobHandlers } from "./background-jobs.js";
import type {
  BillingByokCheckoutRequest,
  BillingByokPlan,
  BillingCheckoutRequest,
  BillingCreditCheckoutRequest,
  BillingCreditPurchase,
  BillingInvoiceRefund,
  BillingPlanPayment,
  BillingPrice,
  BillingSubscriptionSnapshot,
} from "./billing.js";
import type {
  CloudAgentCapabilities,
  CloudAgentHandle,
  CloudAgentLaunchRequest,
  CloudAgentReplyRequest,
  CloudAgentSnapshot,
} from "./cloud-agents.js";
import type {
  CommandRequest,
  ComputerActionRequest,
  ComputerActionResult,
  ComputerFileEntry,
  ComputerInput,
  ComputerObservation,
  ComputerRef,
  ConfigureBrowserEgress,
  ControlLeaseRef,
  DevSandboxProviderMethods,
  PortableFile,
  ProcessEvent,
  RemoteDiskCapabilities,
  RemoteDiskMount,
  SandboxCapabilities,
  SandboxDestroyOptions,
  SandboxStopOptions,
  SandboxStopResult,
  ScreenRequest,
  ScreenSession,
  SnapshotRef,
  StorageCap,
  StreamedPortableFile,
  TerminalRequest,
  UnreferencedMachine,
  WorkspaceDirectoryRequest,
  WorkspaceExportLimits,
} from "./computers.js";
import type { ConnectorCatalogItem, ConnectorProvider, ConnectorTool } from "./connectors.js";
import type {
  MemoryCapabilities,
  MemoryCommitRequest,
  MemoryEditContext,
  MemoryExportRequest,
  MemoryReadRequest,
  MemoryRemoveRequest,
  MemoryRevision,
  MemorySearchRequest,
  MemorySearchResult,
  MemorySnapshot,
  SemanticMemoryCapabilities,
  SemanticMemoryConversationRequest,
  SemanticMemoryForgetRequest,
  SemanticMemoryPurgeHistoryRequest,
  SemanticMemoryRecallRequest,
  SemanticMemoryReflectRequest,
  SemanticMemoryResponse,
  SemanticMemoryResult,
  SemanticMemorySaveRequest,
} from "./memory.js";
import type {
  MessagingInboundEvent,
  MessagingInboundMessage,
  MessagingPlatformDescriptor,
  MessagingSendRequest,
  MessagingSendResult,
} from "./messaging.js";
import type {
  IncomingCallNotification,
  NotificationMessage,
  TransactionalEmail,
} from "./notifications.js";
import type { ConnectedCalendarProvider } from "./personal-calendar.js";
import type {
  ArtifactPut,
  ArtifactStreamPut,
  SecretChangeListener,
  SecretContext,
  SecretPutOptions,
  SecretRecord,
} from "./stores.js";
import type { AdapterContext, AdapterDescriptor } from "./types.js";
import type {
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
  SpeechClip,
  VoiceCapabilities,
  VoiceInfo,
  VoiceListOptions,
  VoiceModelInfo,
  VoiceSynthesizeRequest,
  VoiceTranscribeRequest,
  VoiceUsage,
  VoiceVerifyResult,
} from "./voice.js";
import type {
  BrowserActRequest,
  BrowserActResult,
  BrowserCapabilities,
  BrowserNavigateRequest,
  BrowserNavigateResult,
  BrowserPurchaseCheckRequest,
  BrowserPurchaseCheckResult,
  BrowserSnapshotRequest,
  BrowserSnapshotResult,
  PageBrowserCommand,
  PageBrowserResult,
  WebFetchCapabilities,
  WebFetchRequest,
  WebFetchResult,
  WebSearchCapabilities,
  WebSearchHit,
  WebSearchRequest,
} from "./web.js";

export interface SandboxProvider extends DevSandboxProviderMethods {
  /** Providers tied to one external desktop reject references belonging to another connection. */
  ownsReference?(computer: Pick<ComputerRef, "kind" | "providerRef">): boolean;
  /** True when every running minute is billed, so the active-lifetime cap applies. */
  billsWhileRunning?(computer: Pick<ComputerRef, "kind">): boolean;
  /** Whether the provider running this computer keeps its disk when it stops. */
  keepsHome?(computer: ComputerRef): Promise<boolean>;
  describe(): AdapterDescriptor<SandboxCapabilities>;
  /** Workspace directory operations for hosts without the standard Unix command tools. */
  workspaceDirectories?(
    computer: ComputerRef,
    request: WorkspaceDirectoryRequest,
    context: AdapterContext,
  ): Promise<string[]>;
  /** Native command environment; omitted for providers with a fixed container environment. */
  environment?(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<{ platform: string; home: string; shell: string } | undefined>;
  /** Optional live browser on the same leased screen as observe/act. */
  pageBrowser?(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult>;
  /** Allocate or reconnect the computer, returning its reference before fallible setup. */
  provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
      /**
       * When the saved workspace a replacement would restore was read from the computer. A
       * provider that can only bring `providerRef` back from an older snapshot of its own
       * reports it gone unless the caller first marks it for a verified restore.
       */
      savedAt?: Date;
      /** The current disk is the only copy. Report its loss instead of creating a replacement. */
      resumeOnly?: boolean;
      /** Before starting an older, healthy disk as a restore base, fence it from use and saves. */
      beginWorkspaceRestore?: () => Promise<void>;
      /**
       * The size to start at. A computer already running keeps its size; without one, a stopped
       * computer resumes at its current size and a new one starts at the standard size. A size
       * the provider cannot move to throws `SandboxSizeUnavailableError`.
       */
      size?: ComputerSize;
      trial?: boolean;
      /**
       * The owner's IANA time zone (`Europe/Warsaw`) and app language (`pl`, `pt-BR`), for the
       * computer's clock and browser. Absent when unknown: the provider keeps its defaults.
       * Values are not validated here; a provider ignores one it cannot use.
       */
      timezone?: string;
      language?: string;
    },
    context: AdapterContext,
  ): Promise<ComputerRef>;
  /**
   * The kind provision() would return now, without starting anything. Only providers that
   * choose between kinds at provision time implement it. `homeKey` names the computer when the
   * choice can depend on whose it is.
   */
  provisionKind?(homeKey?: string): Promise<ComputerRef["kind"]>;
  /** Whether provision() would start this home on a provider account its owner connected. */
  ownConnection?(homeKey: string): Promise<boolean>;
  /** Whether the provider provision() would start this home on serves `pageBrowser`. */
  offersPageBrowser?(homeKey: string): Promise<boolean>;
  /**
   * Read-only probe that never starts or resumes anything. Resolves true only when the provider
   * reports this exact reference running, and false only when it reports it not running or gone;
   * throws when it cannot tell.
   */
  isRunning?(computer: ComputerRef, context: AdapterContext): Promise<boolean>;
  /**
   * Read-only probe: true only when the provider already holds this reference stopped with its
   * disk kept, so it resumes as it was without anything running now.
   */
  isStopped?(computer: ComputerRef, context: AdapterContext): Promise<boolean>;
  /** True only when this computer currently mounts the server's home directory. */
  hasMountedHome?(computer: ComputerRef, context: AdapterContext): Promise<boolean>;
  /** Undefined when this computer has no cap of its own. */
  storageCap?(computer: ComputerRef, context: AdapterContext): Promise<StorageCap | undefined>;
  /** Perform idempotent provider setup after the lifecycle has captured the reference. */
  prepare(computer: ComputerRef, context: AdapterContext): Promise<void>;
  execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent>;
  /** Cancel only this run’s native commands; other providers may use a sandbox-scoped fallback. */
  cancelRunWork?(
    computer: ComputerRef,
    computerId: string,
    runId: string,
    context: AdapterContext,
  ): Promise<void>;
  inspectBackgroundWork?(
    computer: ComputerRef,
    markerId: string,
    context: AdapterContext,
  ): Promise<"active" | "idle" | "unknown">;
  connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession>;
  /** Open a user shell bound to the current control lease; it closes when control is released. */
  connectTerminal?(
    computer: ComputerRef,
    request: TerminalRequest,
    context: AdapterContext,
  ): Promise<Pick<ScreenSession, "headers" | "tunnel"> & { url: string }>;
  setScreenControl?(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ): Promise<void>;
  sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void>;
  observe(computer: ComputerRef, context: AdapterContext): Promise<ComputerObservation>;
  act(
    computer: ComputerRef,
    request: ComputerActionRequest,
    context: AdapterContext,
  ): Promise<ComputerActionResult>;
  listFiles(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]>;
  /** Lists direct children of a stopped computer's folder without starting it. */
  listStoppedFiles?(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options?: { savedAt?: Date },
  ): Promise<ComputerFileEntry[] | undefined>;
  readFile(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array>;
  readStoppedFile?(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options: { maxBytes: number; savedAt?: Date },
  ): Promise<Uint8Array | undefined>;
  writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext): Promise<void>;
  /** Large files may come as streams. A provider that lists first refuses `limits` up front. */
  exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile | StreamedPortableFile>;
  importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void>;
  snapshot(computer: ComputerRef, context: AdapterContext): Promise<SnapshotRef>;
  keepAlive?(computer: ComputerRef): Promise<void>;
  /** Drop a single-screen graphical claim for this bot so another Team bot can use the display. */
  releaseScreen?(computer: ComputerRef, context: AdapterContext): Promise<void>;
  configureBrowserEgress?: ConfigureBrowserEgress;
  /**
   * Stop and keep the disk where possible. If the guest is unreadable, `discardUnsaved`
   * allows stopping even when saving fails, keeping the last good copy.
   */
  stop(
    computer: ComputerRef,
    context: AdapterContext,
    options?: SandboxStopOptions,
  ): Promise<SandboxStopResult>;
  /** Checks that the original provider connection can be resolved without starting the computer. */
  assertDestroyConnection?(computer: ComputerRef, signal: AbortSignal): Promise<void>;
  destroy(
    computer: ComputerRef,
    context: AdapterContext,
    options?: SandboxDestroyOptions,
  ): Promise<void>;
  /** Deletes an unreferenced machine by id. Resolves once the provider confirms it is absent. */
  deleteMachine?(machine: UnreferencedMachine, signal: AbortSignal): Promise<void>;
}

export interface ConnectionAuthProvider {
  describe(): AdapterDescriptor<{ oauth: boolean }>;
  begin(
    request: { provider: string; redirectUrl: string },
    context: AdapterContext,
  ): Promise<{
    authorizationUrl: string | null;
    state: string;
    requiresCompletion?: boolean;
    expiresAt?: string;
  }>;
  complete(
    request: { state: string; code?: string },
    context: AdapterContext,
  ): Promise<{ connectionRef: string }>;
  revoke(connectionRef: string, context: AdapterContext): Promise<void>;
}

/** A connector that also owns an end-user app catalog and connection lifecycle. */
export interface ManagedConnectorProvider
  extends ConnectorProvider,
    Omit<ConnectionAuthProvider, "describe"> {
  calendarProvider?: ConnectedCalendarProvider;
  catalog(context: AdapterContext, query?: string): Promise<ConnectorCatalogItem[]>;
  /** The actions one app offers, to show people what connecting it gives bots. */
  listAppTools?(context: AdapterContext, externalId: string): Promise<ConnectorTool[]>;
  listConnectedExternalIds(context: AdapterContext): Promise<string[]>;
  /** Whether a connected app needs reconnecting because its saved connection gives this run no tools. */
  needsReconnect?(context: AdapterContext, externalId: string): Promise<boolean>;
  /**
   * Connection refs the provider reports as signed in, which tell a finished sign-in from an
   * abandoned one. Undefined when the provider cannot say.
   */
  listConnectedRefs?(context: AdapterContext): Promise<string[] | undefined>;
  /** Connection refs the provider reports as dead until the user reconnects them. */
  listReconnectRefs?(context: AdapterContext): Promise<string[]>;
  connectionReady(context: AdapterContext, externalId: string): Promise<boolean>;
  warmDirectory?(): Promise<void>;
  /**
   * Map a begin() state or stored ref to the concrete remote account id, skipping excluded ids.
   * A connector without `cancelAuthorizationRequest` must reject here when the provider could
   * not be asked: connection cleanup removes an authorization through this lookup then, and
   * reads undefined as nothing left to remove.
   */
  resolveConnectedAccountId?(
    userId: string,
    slug: string,
    currentRef: string | null | undefined,
    excludeIds?: string[],
    spaceId?: string,
    organizationId?: string,
  ): Promise<string | undefined>;
  /** Maximum lifetime of hosted links issued before expiration was stored locally. */
  readonly legacySignInLifetimeMs?: number;
  /** Snapshot before giving out a sign-in link that cannot identify its own remote account. */
  listAccountsBeforeSignIn?(slug: string, context: AdapterContext): Promise<string[]>;
  /** Prepare one owner-scoped identity lookup for a batch of account references. */
  prepareAccountIdentityLookup?(
    slug: string,
    context: AdapterContext,
  ): Promise<(ref: string) => Promise<string | undefined>>;
  /** An upstream account identity verified using this exact authorization, when available. */
  connectedAccountIdentity?(
    slug: string,
    connectionRef: string,
    context: AdapterContext,
  ): Promise<string | undefined>;
  /** Invalidate an unfinished browser authorization by its request id. */
  cancelAuthorizationRequest?(requestId: string, context: AdapterContext): Promise<void>;
  /** Delete remote accounts for `slug` that no local row still references. */
  revokeUnreferencedAccounts?(
    slug: string,
    keepAccountIds: string[],
    context: AdapterContext,
  ): Promise<void>;
}

export interface MemoryStore {
  /** Read the two shared prompt scopes together. Private member documents stay separate. */
  readSharedContext?(
    botId: string,
    context: AdapterContext,
  ): Promise<{ bot: MemorySnapshot; user: MemorySnapshot }>;
  describe(): AdapterDescriptor<MemoryCapabilities>;
  read(request: MemoryReadRequest, context: AdapterContext): Promise<MemorySnapshot>;
  search(request: MemorySearchRequest, context: AdapterContext): Promise<MemorySearchResult[]>;
  commit(request: MemoryCommitRequest, context: MemoryEditContext): Promise<MemoryRevision>;
  /** Delete one document and its history; `removed` is false when nothing matched. */
  remove(request: MemoryRemoveRequest, context: MemoryEditContext): Promise<{ removed: boolean }>;
  exportMarkdown(
    request: MemoryExportRequest,
    context: AdapterContext,
  ): AsyncIterable<PortableFile>;
  importMarkdown(
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<MemoryRevision>;
}

/** Optional semantic memory. Durable Markdown memory remains owned by MemoryStore. */
export interface SemanticMemoryProvider {
  readonly indexNotes?: boolean;
  /** Required by retainConversation: an opaque version that changes with endpoint or credentials. */
  readonly connectionIdentity?: string;
  describe(): AdapterDescriptor<SemanticMemoryCapabilities>;
  recall(
    request: SemanticMemoryRecallRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<SemanticMemoryResult[]>>;
  save(
    request: SemanticMemorySaveRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse>;
  purgeHistory(
    request: SemanticMemoryPurgeHistoryRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse>;
  /** Optional durable forget. Providers without a forget verb omit this. */
  forget?(
    request: SemanticMemoryForgetRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ id: string; expired: boolean; reason: string | null }>>;
  /**
   * Optional: learn from one finished turn of a bot's conversation. Resolves once the turn is
   * submitted. `pending` is an opaque token while the provider is still storing it: poll
   * `retainedConversationSettled` with it until settled, so a purgeHistory after that removes the
   * turn. A provider that can return `pending` must implement `retainedConversationSettled`.
   */
  retainConversation?(
    request: SemanticMemoryConversationRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ pending?: string }>>;
  /** Optional: whether a turn `retainConversation` answered with `pending` is stored now. */
  retainedConversationSettled?(
    pending: string,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ settled: boolean }>>;
  /** Optional: answer a question by reasoning over the bot's memory. */
  reflect?(
    request: SemanticMemoryReflectRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<string>>;
}

export interface AgentRuntime {
  describe(): AdapterDescriptor<AgentRuntimeCapabilities>;
  run(
    request: AgentRunRequest,
    context?: Partial<AdapterContext>,
  ): AsyncIterable<AgentRuntimeEvent>;
  abort(runId: string): Promise<void>;
}

/** An open database transaction a job can be written in, so the job exists only if it commits. */
export interface JobTransaction {
  $executeRawUnsafe(query: string, ...values: unknown[]): PromiseLike<unknown>;
}

/** A queue can offer to bring just this pending job forward until replaced or started. */
export type OnJobScheduled = (advance: (at: Date) => Promise<void>) => void;

export interface JobPublisher {
  enqueue(job: BackgroundJob, onScheduled?: OnJobScheduled): Promise<void>;
  /** Adds the job, or replaces the one with its key, as part of the caller's transaction. */
  enqueueIn(tx: JobTransaction, job: BackgroundJob): Promise<void>;
  /** `enqueueIn` for many jobs in one statement; a key given twice keeps its last job. */
  enqueueManyIn(tx: JobTransaction, jobs: readonly BackgroundJob[]): Promise<void>;
  /** Removes the keyed job as part of the caller's transaction. */
  cancelIn(tx: JobTransaction, key: string): Promise<void>;
  cancel(key: string): Promise<void>;
  close(): Promise<void>;
}

/** A named queue's jobs ahead of one, as `JobQueueOrder.pendingUntil` reads them. */
export interface QueuedAhead {
  /** When the last of them is due; null when there are none. */
  until: Date | null;
  /** Whether the job keyed `exceptKey` is recorded at all; false without a key. */
  own: boolean;
}

/**
 * Order between the jobs of a named queue beyond running them one at a time, for work that must
 * not overtake jobs already queued. A job whose payload has `follower: true` is due late only so
 * it runs after the jobs ahead of it in its queue.
 */
export interface JobQueueOrder {
  /**
   * When the last unfinished job of a named queue is due; null when the queue has none. With
   * `exceptKey`, only the jobs queued ahead of that job count, all of them while it is not queued,
   * and the answer also says whether it is.
   */
  pendingUntil(queueName: string, exceptKey?: string): Promise<QueuedAhead>;
  /**
   * In the caller's transaction, serializes queue-order mutations for `queueName` until commit.
   * Acquire before writing or cancelling jobs that precede `releaseFollowersIn`, so concurrent
   * settlement and follower hand-off cannot miss each other's uncommitted rows or deadlock on them.
   */
  lockQueueIn(tx: JobTransaction, queueName: string): Promise<void>;
  /**
   * In the caller's transaction, makes the followers at the head of a named queue due now, a
   * millisecond apart in their order, up to the first job that is not one or is running. The job
   * keyed `exceptKey`, the one settling, is left out. Takes the same reentrant queue-order lock as
   * `lockQueueIn`, so a transaction that only releases followers still serializes with locked
   * mutations on `queueName`.
   */
  releaseFollowersIn(tx: JobTransaction, queueName: string, exceptKey?: string): Promise<void>;
}

export interface JobWorkerHost {
  start(handlers: BackgroundJobHandlers): Promise<void>;
  stop(): Promise<void>;
  /**
   * When one of the host's job runners stopped taking jobs, while it has not come back. Unset
   * while every runner takes jobs; a host with no runner that can stop leaves it out.
   */
  jobsDownSince?(): number | undefined;
}

export interface HomeExportOptions {
  directory?: string;
  skipHidden?: boolean;
  /** Omit files larger than this many bytes, including files that grow while being read. */
  maxFileBytes?: number;
  onOversizedFile?: (sizeAtLeast: number) => void;
}

export interface AgentHomeStore {
  describe(): AdapterDescriptor<{ revisions: boolean }>;
  /** The most one computer save copies; unset means the default of 5 GiB and a million files. */
  readonly saveLimits?: WorkspaceExportLimits;
  checkout(botId: string, dest: string, context: AdapterContext): Promise<string>;
  commit(botId: string, src: string, context: AdapterContext): Promise<string>;
  restore(botId: string, revision: string, dest: string, context: AdapterContext): Promise<void>;
  /**
   * Paths are relative to `directory`; a missing or linked directory exports nothing.
   * `skipHidden` leaves out hidden entries at the top of the directory, also behind links.
   */
  exportHome(
    botId: string,
    context: AdapterContext,
    options?: HomeExportOptions,
  ): AsyncIterable<PortableFile>;
  /** Throws `SandboxFileTooLargeError` for a file over `maxBytes`. */
  readFile(
    botId: string,
    path: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<string>;
  writeFile(botId: string, path: string, content: string, context: AdapterContext): Promise<void>;
  list(
    botId: string,
    path: string,
    context: AdapterContext,
  ): Promise<Array<{ path: string; kind: "file" | "dir"; size: number }>>;
}

/**
 * Provider-neutral durable remote disk for bot computer homes (e.g. Archil).
 * Compatible Linux sandboxes mount the disk directly at their workspace root so files persist
 * across stops, recoveries and provider switches without copying tar archives; non-FUSE
 * providers and stopped-computer file reads access the same disk through its direct file API.
 */
export interface RemoteDiskProvider {
  describe(): AdapterDescriptor<RemoteDiskCapabilities>;
  createDisk(
    request: { homeKey: string; uid?: number; gid?: number },
    context: AdapterContext,
  ): Promise<{ diskId: string }>;
  issueMount(
    diskId: string,
    request: { sessionId: string },
    context: AdapterContext,
  ): Promise<RemoteDiskMount>;
  /** Stateless Linux shell script that exits 0 when the guest supports mounting this provider. */
  preflightScript(): string;
  /** Stateless Linux shell script that exits 0 when `$1` is mounted by this provider, 1 otherwise. */
  checkMountedScript(): string;
  /** Stateless Linux shell script that flushes and unmounts `$1` (usable from any process). */
  unmountScript(): string;
  revokeMount(diskId: string, tokenId: string, context: AdapterContext): Promise<void>;
  deleteDisk(diskId: string, context: AdapterContext): Promise<void>;
  listFiles(
    diskId: string,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]>;
  /** Lists every file path recursively under `prefix` without downloading file contents. */
  listAllFilePaths(diskId: string, prefix: string, context: AdapterContext): Promise<string[]>;
  /** Throws `SandboxFileTooLargeError` when the file exceeds `options.maxBytes`. */
  readFile(
    diskId: string,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array>;
  writeFile(diskId: string, file: PortableFile, context: AdapterContext): Promise<void>;
  deleteFiles(diskId: string, paths: readonly string[], context: AdapterContext): Promise<void>;
  exportFiles(
    diskId: string,
    context: AdapterContext,
    options?: HomeExportOptions,
  ): AsyncIterable<PortableFile>;
  /** Lists disks created by Rakazo so the worker reconciler can sweep orphaned disks. */
  listOwnedDiskIds?(context: AdapterContext): AsyncIterable<{ diskId: string; createdAt?: Date }>;
}

export interface ListedObject {
  key: string;
  lastModified: Date;
  /** Physical object length when provided by the listing. */
  size?: number;
}

/**
 * A bucket of opaque objects on an S3-compatible service (or a test fake). Only the API and
 * worker hold one; sandboxes never receive its credentials or object URLs.
 */
export interface ObjectStorage {
  /** Writes the whole stream as one object, replacing any object with that key. */
  put(key: string, body: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<void>;
  /** Throws when the object does not exist. */
  get(key: string, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  list(prefix: string, signal?: AbortSignal): AsyncIterable<ListedObject>;
  /** Missing keys are not an error. */
  delete(keys: readonly string[], signal?: AbortSignal): Promise<void>;
}

/** Identifies the data key being wrapped; implementations bind it into the wrap. */
export interface KeyWrapContext {
  spaceId: string;
  version: number;
}

export interface WrappedDataKey {
  masterKeyId: string;
  wrappedKey: string;
}

/** Wraps Space data keys without exposing the provider's master keys. */
export interface KeyProvider {
  /** Total deadline including retries when wrapping a new Space key remotely. */
  readonly wrapTimeoutMs?: number;
  describe(): AdapterDescriptor<{ rotate: boolean }>;
  /** Master key that new wraps use. Older ids stay valid for unwrap. */
  activeKeyId(): string;
  wrap(dataKey: Uint8Array, context: KeyWrapContext): Promise<WrappedDataKey>;
  unwrap(wrapped: WrappedDataKey, context: KeyWrapContext): Promise<Uint8Array>;
}

export interface ArtifactStore {
  describe(): AdapterDescriptor<{ stream: boolean }>;
  put(artifact: ArtifactPut, context: AdapterContext): Promise<{ id: string; hash: string }>;
  /** Store bytes from an async stream without buffering the full artifact in memory. */
  putStream(
    artifact: ArtifactStreamPut,
    context: AdapterContext,
  ): Promise<{ id: string; hash: string }>;
  get(id: string, context: AdapterContext): Promise<Uint8Array>;
  /** Stream decrypted plaintext bytes without buffering the full artifact in memory. */
  getStream(id: string, context: AdapterContext): AsyncIterable<Uint8Array>;
  /** Read the complete original within the plaintext byte limit, or reject. */
  getBounded?(id: string, context: AdapterContext, maxBytes: number): Promise<Uint8Array>;
  remove(id: string, context: AdapterContext): Promise<void>;
}

export interface SecretStore {
  describe(): AdapterDescriptor<{ rotate: boolean; degraded?: boolean }>;
  put(
    plaintext: string,
    context: AdapterContext,
    options?: SecretPutOptions,
  ): Promise<SecretRecord>;
  load(ref: string, context: SecretContext): Promise<string>;
  /** Inline encrypted refs have no remote resource; removal is owned by persistence. */
  delete(ref: string, context: SecretContext): Promise<void>;
  /** Whether the ref names a remote resource, which stays until `delete` removes it. */
  isRemote(ref: string): boolean;
  redact(value: string): string;
  onChange(listener: SecretChangeListener): () => void;
  start(): Promise<void>;
  close(): Promise<void>;
}

export interface RealtimeFanout {
  describe(): AdapterDescriptor<{ distributed: boolean; push: boolean }>;
  publish(topic: string, payload: string): Promise<void>;
  subscribe(topic: string, onMessage: (payload: string) => void): Promise<() => Promise<void>>;
  /** Ordered, content-free change signals since a known checkpoint. Missing history requires a full refresh. */
  changeCursor?(): string | undefined;
  changesSince?(cursor: string): { topic: string; payload: string }[] | undefined;
  watchConnection?(listener: (connected: boolean) => void): () => void;
  close(): Promise<void>;
}

export interface NotificationProvider {
  describe(): AdapterDescriptor<{ push: boolean; email: boolean }>;
  send(message: NotificationMessage, context: AdapterContext): Promise<void>;
  incomingCall?(userId: string, call: IncomingCallNotification): Promise<void>;
}

/** Outbound account and security email. Product code owns content; adapters own delivery. */
export interface TransactionalEmailProvider {
  describe(): AdapterDescriptor<{ transactional: boolean }>;
  send(message: TransactionalEmail): Promise<void>;
  /** Wait for accepted in-flight deliveries before a graceful shutdown completes. */
  drain?(): Promise<void>;
}

/**
 * Seat-based subscription billing. Product code owns access rules; adapters own the
 * vendor API. Sync is pull-based: webhooks only say which customer changed.
 */
export interface BillingProvider {
  /** Optional prepaid model usage capabilities; product code owns the balance ledger. */
  createCreditCheckout?(input: BillingCreditCheckoutRequest): Promise<{ id: string; url: string }>;
  listCreditPurchases?(customerId: string): Promise<BillingCreditPurchase[]>;
  /**
   * Paid own-key plan invoices created since `since`, the payments a referring partner earns on.
   * Credits never count.
   */
  listPlanPayments?(customerId: string, since: Date): Promise<BillingPlanPayment[]>;
  /**
   * Inspects or refunds the card payment for a customer-owned paid invoice, named by its number
   * or id; without one, the newest paid invoice. Refunds `amountMinor`, or the whole charge.
   */
  refundInvoice?(
    customerId: string,
    invoice: string | undefined,
    confirm: boolean,
    amountMinor?: number,
  ): Promise<BillingInvoiceRefund | null>;
  setMonthlyCredits?(customerId: string, amountCents: number): Promise<void>;
  /** Flat monthly own-key plan: access without credits. */
  createByokCheckout?(input: BillingByokCheckoutRequest): Promise<{ id: string; url: string }>;
  /** Ends the customer's running trial now and bills the first period; a no-op without one. */
  endTrial?(customerId: string): Promise<void>;
  /**
   * Moves the customer's own-key subscription `subscriptionId` from plan `from` to plan `to`,
   * billing the prorated difference now: a change of interval restarts the period today, crediting
   * its unused part. A failed payment leaves the plan unchanged. Returns false without charging
   * when that subscription is no longer an active or trialing `from` plan, is set to cancel, or
   * monthly credits have started. With `resume` it instead takes only a trial that is set to
   * cancel, and keeps it: the trial runs on and `to` is billed when it ends.
   */
  changeByokPlan?(
    customerId: string,
    subscriptionId: string,
    change: { from: BillingByokPlan; to: BillingByokPlan; resume?: boolean },
  ): Promise<boolean>;
  /** Ends every live own-key plan at its period end. */
  endByokPlans?(customerId: string): Promise<void>;
  /**
   * Credits the customer's account; future invoices draw it down before charging. Idempotent per
   * `referenceId`, so a retry after an unknown outcome never credits twice.
   */
  grantBalanceCredit?(customerId: string, amountCents: number, referenceId: string): Promise<void>;
  describe(): AdapterDescriptor<{ trials: boolean; portal: boolean; modelCredits?: boolean }>;
  getPrice(): Promise<BillingPrice>;
  createCustomer(input: { email: string; organizationId: string }): Promise<{ customerId: string }>;
  createCheckout(input: BillingCheckoutRequest): Promise<{ id: string; url: string }>;
  /** Expires every open checkout session of the customer; resolves once none can be paid. */
  expireOpenCheckouts(customerId: string): Promise<void>;
  /** Expires checkout session `id` so it cannot be paid; a no-op once it is no longer open. */
  expireCheckout(id: string): Promise<void>;
  createPortal(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  /** Current subscription for the customer, preferring one that grants access. */
  getCustomerSubscription(customerId: string): Promise<BillingSubscriptionSnapshot | null>;
  /** The earliest positive paid invoice, for providers whose snapshot may show a later charge. */
  firstPaymentAt?(subscriptionId: string): Promise<Date | null>;
  /** Check the caller’s lease before each seat write, including retries after a lookup. */
  updateSeats(customerId: string, seats: number, beforeWrite?: () => Promise<void>): Promise<void>;
  cancelCustomerSubscriptions(customerId: string): Promise<void>;
  /**
   * Verifies the signature. `null` means the request is not authentic. An event about a payment
   * rather than a customer, such as a dispute, names the payment for `customerForPayment`.
   */
  parseWebhook(
    rawBody: string,
    headers: Headers,
  ): { customerId: string } | { paymentId: string } | "ignored" | null;
  /** The customer a payment named by `parseWebhook` belongs to, or null when it has none. */
  customerForPayment(paymentId: string): Promise<string | null>;
}

export interface VoiceProvider {
  describe(): AdapterDescriptor<VoiceCapabilities>;
  verify(apiKey: string, context: AdapterContext): Promise<VoiceVerifyResult>;
  /**
   * Filter by language, speech model or live call model when the provider supports it.
   * `confirmedOnly` excludes suggested voices when the server cannot list its own.
   */
  listVoices(
    apiKey: string,
    context: AdapterContext,
    options?: VoiceListOptions,
  ): Promise<VoiceInfo[]>;
  /** The speech models the account can pick from, for providers that list them. */
  listModels?(apiKey: string, context: AdapterContext): Promise<VoiceModelInfo[]>;
  /** Look up one voice by id, for providers where users paste voice ids not in the listing. */
  lookupVoice?(apiKey: string, voiceId: string, context: AdapterContext): Promise<VoiceInfo>;
  synthesize(request: VoiceSynthesizeRequest, context: AdapterContext): Promise<SpeechClip>;
  transcribe?(
    request: VoiceTranscribeRequest,
    context: AdapterContext,
  ): Promise<{ text: string; usage?: VoiceUsage; providerRequestId?: string }>;
  /** Opens a live speech-to-speech session, for providers whose capabilities set `realtime`. */
  openRealtimeSession?(
    request: RealtimeVoiceSessionRequest,
    context: AdapterContext,
  ): Promise<RealtimeVoiceSession>;
}

/**
 * Deployment-wide external chat surface: one bot presence across messaging
 * platforms (iMessage/SMS, Slack, WhatsApp, …). Conversations are addressed
 * by opaque provider-prefixed thread ids ("sendblue:…", "slack:C1:…"), so
 * orchestration never sees platform wire formats. Webhook verification and
 * payload translation live behind handleWebhook, per platform.
 */
export interface MessagingSurface {
  describe(): AdapterDescriptor<{ providers: string[] }>;
  /** Enabled platforms and what each supports. */
  platforms(): MessagingPlatformDescriptor[];
  /** Refresh enabled platforms on demand when deployment connections change at runtime. */
  resolvePlatforms?(): Promise<MessagingPlatformDescriptor[]>;
  /** Look up one provider's descriptor (including while paused). */
  describePlatform?(
    provider: string,
  ): Promise<MessagingPlatformDescriptor | undefined> | MessagingPlatformDescriptor | undefined;
  /** Resolve public linking destinations on demand. */
  resolveAddresses?(signal?: AbortSignal): Promise<Record<string, string>>;
  /** Send-time eligibility check for a direct message target. Absent or true allows the send. */
  canSendDirect?(
    provider: string,
    target: { address: string; lastInboundAt: Date | null },
  ): Promise<boolean> | boolean;
  /** Verify and process one platform webhook request; returns null when unhandled. */
  handleWebhook(provider: string, request: Request): Promise<Response> | null;
  /** Verify and process one webhook for `/api/v1/messaging/webhook/:provider/:installationId`. */
  handleInstallationWebhook?(
    provider: string,
    installationId: string,
    request: Request,
  ): Promise<Response> | null;
  /** Register the single downstream consumer of inbound events. */
  onInbound(sink: (event: MessagingInboundEvent) => Promise<void>): void;
  sendToThread(
    request: MessagingSendRequest,
    context: AdapterContext,
  ): Promise<MessagingSendResult>;
  /** Resolve (or create) the 1:1 thread for a provider address. */
  openDirectThread(provider: string, address: string, context: AdapterContext): Promise<string>;
  /**
   * Best-effort receipt for inbound message `handle`. Never gates delivery;
   * no-ops on platforms without a receipt.
   */
  acknowledge(threadId: string, handle: string, context: AdapterContext): Promise<void>;
  /**
   * Up to `limit` messages posted in a thread before the `before` handle,
   * oldest first, normalized like inbound events. Absent when no platform can.
   */
  fetchThreadHistory?(
    threadId: string,
    options: { before: string; limit: number },
    context: AdapterContext,
  ): Promise<MessagingInboundMessage[]>;
  /** A link that opens message `handle`, or null when the platform cannot find one. */
  getMessageLink?(
    threadId: string,
    handle: string,
    context: AdapterContext,
  ): Promise<string | null>;
  /** Delete message `handle` this bot posted; false when the platform cannot delete. */
  deleteMessage?(threadId: string, handle: string, context: AdapterContext): Promise<boolean>;
  /**
   * Start eagerly. Adapters that pull updates themselves (Telegram polling when no public
   * webhook URL is reachable) otherwise never start until a webhook or send touches them.
   */
  initialize?(): Promise<void>;
  /**
   * Stop pulling inbound updates so a replacement process can claim them, while sends keep
   * working. No-op for surfaces that only receive webhooks.
   */
  stopReceiving?(): Promise<void>;
  /**
   * Release long-lived inbound resources (Telegram getUpdates polling) so a
   * replacement process can claim them. No-op when the surface never started.
   */
  shutdown?(): Promise<void>;
}

/**
 * Provider-neutral web search. Builtin `web_search` routes here so backends
 * (keyless HTTP, model-native search, future paid APIs) can be swapped without
 * changing tool names or the executor.
 */
export interface WebSearchProvider {
  describe(): AdapterDescriptor<WebSearchCapabilities>;
  search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]>;
}

/**
 * Provider-neutral page fetch. Builtin `web_fetch` routes here. Read-only:
 * no JS execution, no headless browser.
 */
export interface WebFetchProvider {
  describe(): AdapterDescriptor<WebFetchCapabilities>;
  fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult>;
}

/** Convenience when one adapter owns both search and fetch. */
export interface WebProvider extends WebSearchProvider, WebFetchProvider {
  describe(): AdapterDescriptor<WebSearchCapabilities & WebFetchCapabilities>;
}

/**
 * Provider-neutral page browser on the bot computer, not a hosted browser product. Prefer it
 * for web pages; use computer_act when the page tool cannot operate or the task needs the desktop.
 */
export interface BrowserProvider {
  describe(): AdapterDescriptor<BrowserCapabilities>;
  navigate(
    computer: ComputerRef,
    request: BrowserNavigateRequest,
    context: AdapterContext,
  ): Promise<BrowserNavigateResult>;
  snapshot(
    computer: ComputerRef,
    request: BrowserSnapshotRequest,
    context: AdapterContext,
  ): Promise<BrowserSnapshotResult>;
  act(
    computer: ComputerRef,
    request: BrowserActRequest,
    context: AdapterContext,
  ): Promise<BrowserActResult>;
  /**
   * Whether these clicks, or a click or key on the screen, would complete a purchase, without acting.
   * A browser that cannot tell, such as an older computer image, answers none. A check that started
   * and could not read the page throws, and the press is refused.
   */
  purchaseCheck?(
    computer: ComputerRef,
    request: BrowserPurchaseCheckRequest,
    context: AdapterContext,
  ): Promise<BrowserPurchaseCheckResult>;
}

/**
 * Provider-neutral remote cloud coding agents (clone a repo on a vendor VM,
 * open a PR). Not the bot computer — shell/sandbox stays separate. Core runs
 * with none configured; tools are injected only when a provider is present.
 */
export interface CloudAgentProvider {
  describe(): AdapterDescriptor<CloudAgentCapabilities>;
  launch(request: CloudAgentLaunchRequest, context: AdapterContext): Promise<CloudAgentHandle>;
  get(id: string, context: AdapterContext, runId?: string): Promise<CloudAgentSnapshot>;
  reply(
    id: string,
    request: CloudAgentReplyRequest,
    context: AdapterContext,
  ): Promise<CloudAgentHandle>;
  cancel(id: string, context: AdapterContext, runId?: string): Promise<CloudAgentSnapshot>;
}

/**
 * Provider-neutral "is this tool call safe to auto-allow?" check. Swap vendors
 * without changing approval UX (pass → run, ask → card).
 * Core runs with none configured and falls back to the LLM adapter.
 */
export interface AutoReviewProvider {
  describe(): AdapterDescriptor<AutoReviewCapabilities>;
  review(request: AutoReviewRequest, context: AdapterContext): Promise<AutoReviewResult>;
}
