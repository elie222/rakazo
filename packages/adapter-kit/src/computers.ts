import type {
  ComputerBrowser,
  ComputerSize,
  DevSandboxSize,
  LocalComputerResources,
  SandboxKind,
} from "@rakazo/contracts";
import type { AdapterContext } from "./types.js";

export interface BrowserEgressRoute {
  relay: string;
  ticket: string;
  hosts: readonly string[];
}

/** Installs the run's browser-only route on an image that supports it. */
export type ConfigureBrowserEgress = (
  computer: ComputerRef,
  route: BrowserEgressRoute,
  context: AdapterContext,
) => Promise<boolean>;

/**
 * A provider machine no stored computer points at: one a start created and has not stored, or a
 * snapshot build's. `provider` is the computer kind it would be stored under, and `machineId`
 * the reference it would be stored as. `homeKey` names the computer it was created for.
 */
export interface UnreferencedMachine {
  provider: string;
  machineId: string;
  homeKey?: string;
}

/** A guest already asleep before teardown finished keeps its pending input cleanup. */
// biome-ignore lint/suspicious/noConfusingVoidType: providers that complete teardown return Promise<void>.
export type SandboxStopResult = void | "paused";

export type SandboxStopOptions = {
  discardUnsaved?: boolean;
  /** The workspace was not saved: a provider that removes stopped computers keeps this one. */
  keepUnsaved?: boolean;
};

export type SandboxDestroyOptions = {
  discardUnsaved?: boolean;
  /** Keep the computer's reference if the provider refuses removal. */
  requireRemoval?: boolean;
};

/**
 * Where a provider records machines that can be deleted later if no stored computer claims them.
 * Supplied when providers are built. A provider built without it only deletes and logs.
 */
export interface UnreferencedMachineRecords {
  /** Records the machine, or moves its record: it is deleted at `deleteAt` unless a computer stores it first. */
  record(machine: UnreferencedMachine, deleteAt: Date): Promise<void>;
  /** Drops the record of a machine that is gone. */
  clear(machine: UnreferencedMachine): Promise<void>;
}

export interface PortableFile {
  path: string;
  content: Uint8Array;
  executable?: boolean;
}

/**
 * A workspace file too large to hold in memory. Read `body` to the end before asking the export
 * for its next file.
 */
export interface StreamedPortableFile {
  size?: number;
  path: string;
  body: AsyncIterable<Uint8Array>;
  executable?: boolean;
}

/** Bounds a workspace export may enforce up front, before copying anything. */
export interface WorkspaceExportLimits {
  maxBytes: number;
  maxFiles: number;
}

/** Validated memory and CPU sizing for a computer provider that declares `localResources`. */
export type LocalComputerSizing = Pick<LocalComputerResources, "memoryGb" | "cpus">;

/**
 * The owner's IANA time zone (`Europe/Warsaw`) and app language (`pl`, `pt-BR`), for the
 * computer's clock and browser. Absent when unknown: the provider keeps its defaults.
 * Values are not validated here; a provider ignores one it cannot use.
 */
export interface ComputerLocale {
  timezone?: string;
  language?: string;
}

/** Optional local VM sizing and the hooks to run before a VM takes memory. */
export interface LocalVmProvisionOptions {
  localResources?: LocalComputerSizing;
  /** Await after confirming prior VMs are inactive, before creating a VM. Skip on reuse. */
  beforeLocalVmCreate?: () => Promise<void>;
  /** Await before starting a stopped VM again, which keeps the memory it was created with. */
  beforeLocalVmRestart?: (memoryGb: number | undefined) => Promise<void>;
}

/** Storage counted against a cap the provider enforces and `df` in the computer does not show. */
export interface StorageCap {
  usedBytes: bigint;
  limitBytes: bigint;
}

export interface ComputerRef {
  id: string;
  botId: string;
  kind: SandboxKind;
  providerRef: string;
  /** True when the provider created an empty replacement rather than reconnecting existing state. */
  fresh?: boolean;
  /** True when this call started a stopped computer. Providers that cannot tell leave it unset. */
  started?: boolean;
  /** Size the provider confirmed for this running machine. */
  size?: ComputerSize;
  /** Memory a machine that already existed was created with, when its provider can tell. */
  memoryGb?: number;
  /**
   * Size to start the machine at when a call finds it stopped and wakes it. A running machine
   * keeps the size it has, and without one a woken machine keeps it too.
   */
  startSize?: ComputerSize;
  /** True when the owning organization is on a free trial (providers may pick a smaller tier). */
  trial?: boolean;
  /** Runs on a provider account its owner connected, which pays for it instead of the deployment. */
  ownConnection?: boolean;
}

export type WorkspaceDirectoryRequest =
  | { action: "ensure"; paths: string[] }
  | { action: "list" }
  | { action: "remove"; parent: ".browser-profiles" | "bots"; names: string[] };

export interface CommandRequest {
  argv: string[];
  cwd?: string;
  /** Run outside the workspace mount (for mount/unmount maintenance) so provider wrappers do not hold it busy. */
  outsideWorkspace?: boolean;
  env?: Record<string, string>;
  /** Remove these variables after all environment overlays, including inherited values. */
  unsetEnv?: string[];
  pty?: boolean;
  /** Maximum wall-clock runtime before the command and its descendants are terminated. */
  timeoutMs?: number;
}

export type ProcessEvent =
  | { type: "stdout"; data: string }
  | { type: "stderr"; data: string }
  | { type: "exit"; code: number; stdoutTruncated?: boolean };

export interface ScreenRequest {
  view: "stream" | "snapshot";
  /** Request a separately authorized control stream instead of the read-only viewer. */
  interactive?: boolean;
  /** Fences an interactive stream so an older lease cannot revoke its replacement. */
  controlToken?: string;
}

export interface TerminalRequest {
  /** The active screen control token; a terminal exists only while the user holds control. */
  controlToken: string;
  /** Workspace-relative starting directory. */
  cwd?: string;
}

export interface ScreenSession {
  /** Provider credentials for the server proxy only; never return these to clients. */
  headers?: Record<string, string>;
  /**
   * A `wss:` URL carrying one raw TCP connection to the screen's port, for a provider that
   * publishes no address for it. The proxy speaks to `url` through it; `headers` authenticate it.
   */
  tunnel?: string;
  url: string | null;
  /**
   * Set when the URL signs in with a code that works once and ends the session an earlier code
   * opened. `screen` names what the URL shows apart from that code: two sessions with the same
   * value show the same screen.
   */
  singleUseSignIn?: { screen: string };
  mimeType: string;
  close(): Promise<void>;
}

export type ComputerInput =
  | { kind: "key"; key: string; modifiers?: string[] }
  | {
      kind: "pointer";
      x: number;
      y: number;
      button?: "left" | "right";
      type: "move" | "down" | "up" | "click";
    }
  | { kind: "clipboard"; text: string };

export type ComputerAction =
  | ComputerInput
  /** With x and y, the wheel turns there, so it scrolls what is under that point. */
  | {
      kind: "scroll";
      direction: "up" | "down" | "left" | "right";
      amount?: number;
      x?: number;
      y?: number;
    }
  | { kind: "wait"; ms: number }
  | { kind: "open"; path: string }
  | { kind: "launch"; application: string; uri?: string }
  | { kind: "focus"; application: string; uri?: string };

export interface ComputerObservation {
  frameId: string;
  capturedAt: string;
  mimeType: "image/png" | "image/jpeg";
  image: Uint8Array;
  width: number;
  height: number;
  cursor?: { x: number; y: number };
  activeWindow?: { id: string; title?: string };
}

export interface ComputerActionRequest {
  actions: ComputerAction[];
  observe?: boolean;
  settleMs?: number;
}

export interface ComputerActionResult {
  completed: number;
  observation?: ComputerObservation;
}

export interface ComputerFileEntry {
  path: string;
  kind: "file" | "dir";
  size: number;
  executable?: boolean;
}

export interface ControlLeaseRef {
  leaseId: string;
  holder: "user" | "bot";
  fence: number;
}

export interface SnapshotRef {
  id: string;
  createdAt: string;
}

/**
 * What every computer of one kind can do. A provider declares these once and they never vary by
 * configuration, so shared code can read them from a stored kind without a provider instance.
 */
export interface SandboxKindCapabilities {
  /** Extra browsers this provider can install at computer startup. */
  browsers?: readonly { id: ComputerBrowser; name: string; experimental?: boolean }[];
  /** The Linux browser helper can read guest VM memory from /proc/meminfo. */
  browserVmMemory?: boolean;
  /** Enabled guest services start on cold resume from a provider disk. */
  systemdOnResume?: boolean;
  /** A person can open a shell on the computer. */
  terminal: boolean;
  /** The computer can be replaced by one on the current image, keeping its files. */
  inPlaceUpdate: boolean;
  /**
   * Stopping the computer without saving, then starting it again on its kept disk, clears the
   * guest's running state. False where stopping suspends the guest and starting resumes that
   * same session with its memory, or where the computer is the person's own machine.
   */
  forceRestart: boolean;
  /** Commands run in the host's own shell rather than bash on Linux. */
  nativeShell: boolean;
  /** The computer is the user's own machine, which costs nothing and owns its own lifetime. */
  runsOnUserMachine: boolean;
  screen: { width: number; height: number };
  /** Export streams declare exact lengths and import accepts a packed home. */
  streamedWorkspaceArchive?: boolean;
  /** Whether the computer works in the server's home directory itself rather than a copy. */
  serverHomeMount: "always" | "optional" | "never";
  /** Only the server writes a Team Computer's stored home, so the server may edit it directly. */
  serverOwnsStoredTeamHome: boolean;
  /** The computer works in a copy on a host that outlives it; the stored home only backs it up. */
  storedHomeIsBackup: boolean;
  /**
   * A stored `providerRef` always names the original disk with its latest files: a new machine
   * gets a new one, and the provider never brings back an older disk under it.
   */
  refNamesLatestDisk?: boolean;
  /** The provider can read the disk of a stopped sandbox without starting it. */
  readStoppedFiles?: boolean;
  /** Largest file one transfer can carry, when the provider's transport is tighter than the server's limit. */
  maxFileBytes?: number;
  /** The provider confirms machine size for size-based allowance accounting. */
  sizedUsage?: boolean;
  /** On the desktop app's own server, the person may give bots the host machine instead. */
  offersHostComputer?: boolean;
  /** Whether a remote home disk (e.g. Archil) can be FUSE-mounted inside the sandbox. */
  remoteDiskMount?: "in-guest" | "none";
  /** No sandbox host backs this kind, so every computer operation fails closed. */
  unavailable?: boolean;
  /** The provider supports ephemeral dev sandboxes and reusable snapshot templates. */
  devSandboxes?: boolean;
  /** The provider accepts validated per-computer memory and CPU sizing at provision. */
  localResources?: boolean;
}

/** Provider auto-sleep / archival timeout for idle dev sandboxes (15 minutes). */
export const DEV_SANDBOX_IDLE_TTL_SECONDS = 15 * 60;

/** Explicit provider account binding for a dev sandbox or template. */
export interface DevSandboxConnection {
  kind: SandboxKind;
  ownConnection: boolean;
  /** User whose connected provider account owns this resource; null for deployment credentials. */
  connectionUserId: string | null;
}

export interface DevSandboxRef extends DevSandboxConnection {
  id: string;
  providerRef: string;
  size: DevSandboxSize;
}

export interface DevSandboxCreateRequest {
  botId: string;
  userId: string;
  /** Explicit user id for an own-connection sandbox, or null for deployment credentials. */
  connectionUserId: string | null;
  templateRef?: string;
  size: DevSandboxSize;
  /** Auto-sleep / archival timeout in seconds. */
  ttlSeconds: number;
}

export interface DevSandboxCommandRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /** Auto-sleep / archival timeout in seconds when waking a sleeping sandbox. */
  ttlSeconds?: number;
}

export interface DevSandboxTemplateTarget extends DevSandboxConnection {
  templateRef: string;
}

/** Optional ephemeral dev-sandbox and template lifecycle methods on SandboxProvider. */
export interface DevSandboxProviderMethods {
  /** Resolves the active dev-sandbox provider connection for `userId`, or null when unsupported. */
  resolveDevSandboxConnection?(userId: string): Promise<DevSandboxConnection | null>;
  /** Allocates a fresh ephemeral dev sandbox (blank or from a saved template). */
  createDevSandbox?(
    request: DevSandboxCreateRequest,
    context: AdapterContext,
  ): Promise<Omit<DevSandboxRef, "id">>;
  /** Runs one shell command in an ephemeral dev sandbox, waking it if asleep. */
  execDevSandbox?(
    sandbox: DevSandboxRef,
    request: DevSandboxCommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent>;
  /** Deletes an ephemeral dev sandbox; succeeds when it is already gone. */
  deleteDevSandbox?(sandbox: DevSandboxRef, signal: AbortSignal): Promise<void>;
  /** Freezes an ephemeral dev sandbox into a named provider snapshot and waits until ready. */
  saveDevTemplate?(
    sandbox: DevSandboxRef,
    templateRef: string,
    context: AdapterContext,
  ): Promise<void>;
  /** Deletes a named provider snapshot; succeeds when it is already gone. */
  deleteDevTemplate?(template: DevSandboxTemplateTarget, signal: AbortSignal): Promise<void>;
}

export interface RemoteDiskCapabilities {
  /** Reads files directly from the disk without waking a stopped computer. */
  readStoppedFiles: boolean;
  /** Mounts into compatible Linux sandboxes across different compute providers. */
  crossProviderMount: boolean;
}

/** Per-session mount instructions and disk-scoped credentials for mounting a remote home disk. */
export interface RemoteDiskMount {
  diskId: string;
  /** Opaque handle used to revoke this mount session's credential on stop or replace. */
  tokenId: string;
  /** Secret mount credentials passed via command env, never in argv or script text. */
  env: Record<string, string>;
  /** Idempotent Linux shell script that mounts the disk at `$1` (caller runs from `/`). */
  mountScript: string;
  /** Idempotent Linux shell script that flushes and unmounts `$1` (caller runs from `/`). */
  unmountScript: string;
}

export interface SandboxCapabilities {
  graphical: boolean;
  pty: boolean;
  snapshots: boolean;
  takeover: boolean;
  persistentHome: boolean;
  /** Distinct graphical screens for concurrent Team bots on one computer. */
  multiScreen?: boolean;
  /** The provider's configured memory and CPU defaults for local computers, when valid. */
  localSizing?: LocalComputerSizing;
}
