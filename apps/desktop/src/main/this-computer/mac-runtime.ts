// What This computer runs on an Apple silicon Mac without Docker, fetched only when it is chosen:
// the Rakazo server bundle and, unless the person already runs one, the computer runtime. Every
// download is pinned by size and SHA-256 and checked before it is unpacked.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { bestEffort } from "@rakazo/logging";
import type { RunDocker } from "./docker-cli.js";

/** Darwin 25 is macOS 26, the first release whose virtualization the computer runtime supports. */
const MIN_DARWIN_MAJOR = 25;

export function nativeStackEligible(input: {
  platform: string;
  arch: string;
  release: string;
}): boolean {
  const major = Number.parseInt(input.release, 10);
  return input.platform === "darwin" && input.arch === "arm64" && major >= MIN_DARWIN_MAJOR;
}

export interface PinnedDownload {
  url: string;
  sha256: string;
  size: number;
}

export const CONTAINER_RUNTIME_VERSION = "1.7.1";
const CONTAINER_RUNTIME_DOWNLOAD: PinnedDownload = {
  url: `https://github.com/apple/container/releases/download/${CONTAINER_RUNTIME_VERSION}/container-${CONTAINER_RUNTIME_VERSION}-installer-signed.pkg`,
  sha256: "b6739caf3d47ca53a78f1a7edf32521420a75c7941838c3cefa75f30b80f5a97",
  size: 169_630_704,
};
const CONTAINER_RUNTIME_SIGNER =
  "Developer ID Installer: Apple Inc. - Containerization (UPBK2H6LZM)";
/** What the computers need; the experimental cluster and image build plugins are left out. */
const CONTAINER_RUNTIME_PLUGINS = [
  "container-runtime-linux",
  "container-network-vmnet",
  "container-core-images",
  "machine-apiserver",
];
const MIN_CONTAINER_RUNTIME = "1.7.0";
export const USER_CONTAINER_CLI = "/usr/local/bin/container";
const PRUNE_TIMEOUT_MS = 2 * 60_000;
const CONTAINER_API_LABEL = "com.apple.container.apiserver";

export interface ServerBundle {
  version: string;
  /** Release builds download and verify this; a development override names a local file. */
  download?: PinnedDownload;
  file?: string;
}

const SERVER_BUNDLE_FILE = "server-bundle.json";

/**
 * Release builds for Apple silicon name the server bundle in their resources; others have none.
 * An unpackaged build may point `override` at a locally built archive instead.
 */
export async function readServerBundle(input: {
  resourcesPath: string;
  packaged: boolean;
  override?: string;
}): Promise<ServerBundle | null> {
  const override = input.override?.trim();
  if (!input.packaged && override) {
    const info = await stat(override).catch(() => null);
    return info?.isFile()
      ? { version: `local-${info.size}-${Math.trunc(info.mtimeMs)}`, file: path.resolve(override) }
      : null;
  }
  const raw = await readFile(path.join(input.resourcesPath, SERVER_BUNDLE_FILE), "utf8").catch(
    () => null,
  );
  return raw === null ? null : parseServerBundle(raw);
}

function parseServerBundle(raw: string): ServerBundle | null {
  try {
    const { url, sha256, size, version } = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof url === "string" &&
      url.startsWith("https://") &&
      typeof sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(sha256) &&
      Number.isSafeInteger(size) &&
      typeof version === "string" &&
      /^[\w.-]+$/.test(version)
    ) {
      return { version, download: { url, sha256, size: size as number } };
    }
  } catch {
    // An unreadable descriptor means no bundle, like a build that has none.
  }
  return null;
}

/**
 * The descriptor the release of `version` publishes beside its bundle, found the way the current
 * bundle's address names its own release (`…/v<version>/<archive>`). Null when there is none.
 */
export async function fetchServerBundle(
  deps: Pick<RuntimeDeps, "fetch" | "signal">,
  current: ServerBundle,
  version: string,
): Promise<ServerBundle | null> {
  const url = current.download ? new URL(current.download.url) : null;
  const parts = url?.pathname.split("/") ?? [];
  if (url === null || parts.at(-2) !== `v${current.version}` || !/^[\w.-]+$/.test(version)) {
    return null;
  }
  url.pathname = [...parts.slice(0, -2), `v${version}`, SERVER_BUNDLE_FILE].join("/");
  const response = await deps.fetch(url.toString(), { signal: deps.signal });
  if (!response.ok) {
    throw new DownloadError(`${SERVER_BUNDLE_FILE} answered HTTP ${response.status}`);
  }
  const bundle = parseServerBundle(await response.text());
  return bundle?.version === version ? bundle : null;
}

/** Marks a fully unpacked runtime directory; one without it is removed and unpacked again. */
const COMPLETE_MARKER = ".complete";
const RUNTIME_TIMEOUT_MS = 10 * 60_000;
const CLI_TIMEOUT_MS = 30_000;
const SYSTEM_START_TIMEOUT_S = 120;

/** The download itself failed or did not match its pin; retrying (or the network) fixes it. */
export class DownloadError extends Error {}

/** A system the app did not start is running a version computers cannot use. */
export class RuntimeTooOldError extends Error {}

export type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

export interface RuntimeDeps {
  /** `<stack>/runtime`: one directory per pinned version, plus `downloads/` while fetching. */
  dir: string;
  run: RunDocker;
  fetch: Fetch;
  env: Record<string, string>;
  signal: AbortSignal;
  onBytes: (name: string, bytes: number, total: number) => void;
  onLine: (line: string) => void;
}

/**
 * Streams a pinned download to a private temporary file, hashing as it goes, and renames it into
 * place only when size and hash match. A failed or interrupted download leaves nothing behind.
 */
export async function downloadVerified(
  deps: Pick<RuntimeDeps, "fetch" | "signal" | "onBytes">,
  name: string,
  pinned: PinnedDownload,
  destination: string,
): Promise<void> {
  const partial = `${destination}.${randomUUID()}.partial`;
  deps.onBytes(name, 0, pinned.size);
  try {
    const response = await deps
      .fetch(pinned.url, { signal: deps.signal })
      .catch((error: unknown) => {
        throw new DownloadError(`Download of ${name} failed: ${(error as Error).message}`);
      });
    if (!response.ok || response.body === null) {
      throw new DownloadError(`Download of ${name} answered HTTP ${response.status}`);
    }
    const hash = createHash("sha256");
    let bytes = 0;
    const counted = Readable.fromWeb(response.body as never).map((chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > pinned.size) throw new DownloadError(`${name} is larger than expected`);
      hash.update(chunk);
      deps.onBytes(name, bytes, pinned.size);
      return chunk;
    });
    await pipeline(counted, createWriteStream(partial, { mode: 0o600 }), {
      signal: deps.signal,
    }).catch((error: unknown) => {
      if (error instanceof DownloadError || deps.signal.aborted) throw error;
      throw new DownloadError(`Download of ${name} failed: ${(error as Error).message}`);
    });
    if (bytes !== pinned.size || hash.digest("hex") !== pinned.sha256) {
      throw new DownloadError(`${name} does not match its pinned checksum`);
    }
    await rename(partial, destination);
  } finally {
    await rm(partial, { force: true });
  }
}

async function runChecked(deps: RuntimeDeps, binary: string, args: string[], timeoutMs: number) {
  const result = await deps.run(binary, args, {
    cwd: deps.dir,
    env: deps.env,
    timeoutMs,
    signal: deps.signal,
  });
  if (result.code !== 0) {
    const detail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-3).join("\n");
    throw new Error(
      `${path.basename(binary)} ${args.slice(0, 2).join(" ")} exited with code ${result.code}\n${detail}`,
    );
  }
  return result;
}

/**
 * Downloads (or reuses) one pinned version: fetch into `downloads/`, unpack into a scratch
 * directory, and rename that into `<dir>/<name>` only once it is complete.
 */
async function installVersion(
  deps: RuntimeDeps,
  name: string,
  source: PinnedDownload | { file: string },
  unpack: (archive: string, into: string) => Promise<void>,
): Promise<string> {
  const target = path.join(deps.dir, name);
  // The marker holds the hash it was unpacked from, so a bundle fetched ahead of an update is
  // used only when the updated app's own pin matches it. Older builds left it empty.
  const pin = "sha256" in source ? source.sha256 : "";
  const marker = await readFile(path.join(target, COMPLETE_MARKER), "utf8").catch(() => null);
  if (marker === "" || marker === pin) return target;
  await mkdir(path.join(deps.dir, "downloads"), { recursive: true, mode: 0o700 });
  const scratch = path.join(deps.dir, `.${name}.${randomUUID()}`);
  let archive: string;
  let downloaded = false;
  if ("file" in source) {
    archive = source.file;
  } else {
    archive = path.join(
      deps.dir,
      "downloads",
      `${randomUUID()}-${path.basename(new URL(source.url).pathname)}`,
    );
    deps.onLine(`Downloading ${name}`);
    await downloadVerified(deps, name, source, archive);
    downloaded = true;
  }
  try {
    await mkdir(scratch, { mode: 0o700 });
    deps.onLine(`Unpacking ${name}`);
    await unpack(archive, scratch);
    await writeFile(path.join(scratch, COMPLETE_MARKER), pin);
    await rm(target, { recursive: true, force: true });
    await rename(scratch, target);
    return target;
  } finally {
    await rm(scratch, { recursive: true, force: true });
    if (downloaded) await rm(archive, { force: true });
  }
}

export interface ServerManifest {
  version: string;
  entrypoints: Record<"api" | "worker" | "web" | "migrate", string>;
}

/** Returns the unpacked `rakazo-server/` directory and its manifest. */
export async function installServerBundle(
  deps: RuntimeDeps,
  bundle: ServerBundle,
): Promise<{ dir: string; manifest: ServerManifest }> {
  const source = bundle.download ?? (bundle.file ? { file: bundle.file } : null);
  if (source === null) throw new Error("No server bundle is configured");
  const root = await installVersion(deps, `server-${bundle.version}`, source, (archive, into) =>
    runChecked(deps, "/usr/bin/tar", ["-xJf", archive, "-C", into], RUNTIME_TIMEOUT_MS).then(
      () => undefined,
    ),
  );
  const dir = path.join(root, "rakazo-server");
  const manifest = JSON.parse(
    await readFile(path.join(dir, "manifest.json"), "utf8"),
  ) as ServerManifest;
  for (const entry of ["api", "worker", "web", "migrate"] as const) {
    const file = manifest.entrypoints?.[entry];
    const resolved = typeof file === "string" ? path.resolve(dir, file) : "";
    if (!resolved.startsWith(`${dir}${path.sep}`)) {
      throw new DownloadError(`The server bundle names no ${entry} entrypoint inside itself`);
    }
  }
  return { dir, manifest };
}

/** Checks the installer's Developer ID signature and notarization before anything is unpacked. */
export function verifyRuntimeSignature(output: string): boolean {
  const lines = output.split("\n").map((line) => line.trim());
  return (
    lines.includes("Status: signed by a developer certificate issued by Apple for distribution") &&
    lines.includes("Notarization: trusted by the Apple notary service") &&
    lines.some((line) => line === `1. ${CONTAINER_RUNTIME_SIGNER}`)
  );
}

/** Returns the `container` CLI of our own copy of the computer runtime. */
export async function installContainerRuntime(
  deps: RuntimeDeps,
  pinned = CONTAINER_RUNTIME_DOWNLOAD,
): Promise<string> {
  const root = await installVersion(
    deps,
    `container-${CONTAINER_RUNTIME_VERSION}`,
    pinned,
    async (pkg, into) => {
      const signature = await deps.run("/usr/sbin/pkgutil", ["--check-signature", pkg], {
        cwd: deps.dir,
        env: deps.env,
        timeoutMs: CLI_TIMEOUT_MS,
        signal: deps.signal,
      });
      if (signature.code !== 0 || !verifyRuntimeSignature(signature.stdout)) {
        throw new DownloadError("The computer runtime installer is not signed by its publisher");
      }
      const expanded = path.join(into, "expanded");
      await runChecked(
        deps,
        "/usr/sbin/pkgutil",
        ["--expand-full", pkg, expanded],
        RUNTIME_TIMEOUT_MS,
      );
      const payload = path.join(expanded, "Payload");
      for (const binary of ["container", "container-apiserver"]) {
        await mkdir(path.join(into, "bin"), { recursive: true });
        await rename(path.join(payload, "bin", binary), path.join(into, "bin", binary));
      }
      const plugins = path.join("libexec", "container", "plugins");
      await mkdir(path.join(into, plugins), { recursive: true });
      for (const plugin of CONTAINER_RUNTIME_PLUGINS) {
        await rename(path.join(payload, plugins, plugin), path.join(into, plugins, plugin));
      }
      await rm(expanded, { recursive: true, force: true });
    },
  );
  return path.join(root, "bin", "container");
}

/**
 * Numeric comparison of dotted versions; anything unparsable counts as too old, and so does a
 * prerelease (`1.7.0-rc.1`) of the minimum itself.
 */
export function versionAtLeast(version: string | undefined, minimum: string): boolean {
  const match = version ? /^(\d+)\.(\d+)(?:\.(\d+))?(-)?/.exec(version) : null;
  if (!match) return false;
  const have = match.slice(1, 4).map((part) => Number(part ?? 0));
  const want = minimum.split(".").map(Number);
  for (let index = 0; index < want.length; index += 1) {
    const difference = (have[index] ?? 0) - (want[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return match[4] === undefined;
}

export interface ContainerRuntime {
  cli: string;
  /** True when the app started (and so may stop) this system from its own copy. */
  ours: boolean;
}

export interface ResolveRuntimeDeps extends RuntimeDeps {
  uid: number;
  exists: (file: string) => boolean;
  /** Where the app's own system keeps its images, VMs and logs. */
  appRoot: string;
  logRoot: string;
  /** Our copy holds the database's volume, so it is never handed over to the person's install. */
  keepOurs?: boolean;
}

interface RunningSystem {
  cli: string;
  installRoot: string;
  appRoot: string;
  version: string | undefined;
}

async function runningSystem(
  deps: ResolveRuntimeDeps,
  ourCli: string,
  strict = false,
): Promise<RunningSystem | null> {
  const launchd = await deps.run(
    "/bin/launchctl",
    ["print", `gui/${deps.uid}/${CONTAINER_API_LABEL}`],
    { cwd: deps.dir, env: deps.env, timeoutMs: CLI_TIMEOUT_MS, signal: deps.signal },
  );
  const registeredRoot =
    launchd.code === 0
      ? /CONTAINER_INSTALL_ROOT => (.+)$/m.exec(launchd.stdout)?.[1]?.trim()
      : undefined;
  const candidates = [
    USER_CONTAINER_CLI,
    ...(registeredRoot ? [path.join(registeredRoot, "bin", "container")] : []),
    ourCli,
  ].filter((cli, index, all) => all.indexOf(cli) === index && deps.exists(cli));
  for (const cli of candidates) {
    const status = await deps.run(cli, ["system", "status", "--format", "json"], {
      cwd: deps.dir,
      env: deps.env,
      timeoutMs: CLI_TIMEOUT_MS,
      signal: deps.signal,
    });
    if (strict && status.code !== 0) {
      throw new Error("The computer runtime could not report its state.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(status.stdout);
    } catch {
      if (strict) throw new Error("The computer runtime reported an unreadable state.");
      continue;
    }
    const record =
      parsed !== null && typeof parsed === "object"
        ? (parsed as {
            status?: unknown;
            server?: { version?: unknown };
            paths?: { installRoot?: unknown; appRoot?: unknown };
          })
        : null;
    if (strict && typeof record?.status !== "string") {
      throw new Error("The computer runtime reported an unreadable state.");
    }
    // Every client asks the same launchd service, so the first answer is the answer.
    if (record?.status !== "running") return null;
    const installRoot = record.paths?.installRoot;
    const appRoot = record.paths?.appRoot;
    const version = record.server?.version;
    if (
      strict &&
      (typeof installRoot !== "string" ||
        typeof appRoot !== "string" ||
        !path.isAbsolute(installRoot) ||
        !path.isAbsolute(appRoot) ||
        typeof version !== "string")
    ) {
      throw new Error("The computer runtime reported an invalid state.");
    }
    const ownCli =
      typeof installRoot === "string" ? path.join(installRoot, "bin", "container") : "";
    return {
      cli: ownCli && deps.exists(ownCli) ? ownCli : cli,
      installRoot: typeof installRoot === "string" ? installRoot : "",
      appRoot: typeof appRoot === "string" ? appRoot : "",
      version: typeof version === "string" ? version : undefined,
    };
  }
  if (strict)
    throw new Error("Rakazo's own computer runtime is not running, so it cannot be restarted.");
  return null;
}

async function cliVersion(deps: ResolveRuntimeDeps, cli: string): Promise<string | undefined> {
  if (!deps.exists(cli)) return undefined;
  const result = await deps.run(cli, ["--version"], {
    cwd: deps.dir,
    env: deps.env,
    timeoutMs: CLI_TIMEOUT_MS,
    signal: deps.signal,
  });
  return result.code === 0 ? /version (\d+\.\d+\.\d+\S*)/.exec(result.stdout)?.[1] : undefined;
}

/** The runtime reports its root resolved (`/private/var/…`), which a plain path may not be. */
async function isInside(dir: string, file: string): Promise<boolean> {
  const inside = (root: string, target: string) =>
    target === root || target.startsWith(`${root}${path.sep}`);
  const real = (value: string) => realpath(value).catch(() => path.resolve(value));
  return inside(path.resolve(dir), path.resolve(file)) || inside(await real(dir), await real(file));
}

/** Inspects one container in the runtime for whether it runs and its published host port. */
export async function inspectRuntimeContainer(
  deps: Pick<ResolveRuntimeDeps, "dir" | "run" | "env" | "signal">,
  cli: string,
  name: string,
  containerPort: number,
): Promise<{ running: boolean; port: number | undefined } | null> {
  const result = await deps.run(cli, ["inspect", name], {
    cwd: deps.dir,
    env: deps.env,
    timeoutMs: CLI_TIMEOUT_MS,
    signal: deps.signal,
  });
  if (result.code !== 0) {
    if (/not found/i.test(result.stderr)) return null;
    throw new Error(`container inspect exited with code ${result.code}: ${result.stderr.trim()}`);
  }
  const [record] = JSON.parse(result.stdout || "[]") as {
    configuration?: { publishedPorts?: { containerPort?: number; hostPort?: number }[] };
    status?: { state?: string };
  }[];
  if (!record) return null;
  return {
    running: record.status?.state === "running",
    port: record.configuration?.publishedPorts?.find(
      (entry) => entry.containerPort === containerPort,
    )?.hostPort,
  };
}

/** Our own runtime copy may be an older pinned version still running; keep its directory. */
export async function runtimeRootNames(dir: string, cli: string): Promise<string[]> {
  const root = path.dirname(path.dirname(cli));
  return (await isInside(dir, root)) ? [path.basename(root)] : [];
}

/**
 * `system start` installs the default kernel, but a system that is already running is not started
 * again, so one left without a kernel (a start cut short, or an install that never had one) would
 * fail every `container create` until it is installed.
 */
async function ensureDefaultKernel(deps: ResolveRuntimeDeps, system: RunningSystem) {
  if (system.appRoot === "") return;
  if (deps.exists(path.join(system.appRoot, "kernels", "default.kernel-arm64"))) return;
  deps.onLine("Installing the computer kernel");
  await runChecked(
    deps,
    system.cli,
    ["system", "kernel", "set", "--recommended", "--force"],
    RUNTIME_TIMEOUT_MS,
  );
}

/**
 * Only one computer runtime can run per macOS session. Use the one already running, else the
 * person's own install, else our copy (downloaded on first use). A system we started gives way to
 * the person's own install once they have one, unless it holds the database (`keepOurs`), and an
 * outdated one is replaced; a system we did not start is never stopped, and one too old to use
 * fails the start instead.
 */
export async function resolveContainerRuntime(
  deps: ResolveRuntimeDeps,
  install: () => Promise<string> = () => installContainerRuntime(deps),
): Promise<ContainerRuntime> {
  const ourCli = path.join(deps.dir, `container-${CONTAINER_RUNTIME_VERSION}`, "bin", "container");
  const running = await runningSystem(deps, ourCli);
  let userUsablePromise: Promise<boolean> | undefined;
  const isUserUsable = () => {
    if (deps.keepOurs) return Promise.resolve(false);
    userUsablePromise ??= cliVersion(deps, USER_CONTAINER_CLI).then((version) =>
      versionAtLeast(version, MIN_CONTAINER_RUNTIME),
    );
    return userUsablePromise;
  };
  if (running) {
    const ours = running.installRoot !== "" && (await isInside(deps.dir, running.installRoot));
    const current = versionAtLeast(running.version, MIN_CONTAINER_RUNTIME);
    if (!ours && !current)
      throw new RuntimeTooOldError(
        `The running computer runtime is ${running.version ?? "of an unknown version"}; computers need ${MIN_CONTAINER_RUNTIME} or newer`,
      );
    if (current && (!ours || deps.keepOurs || !(await isUserUsable()))) {
      await ensureDefaultKernel(deps, running);
      return { cli: running.cli, ours };
    }
    // Probe the installed CLI before stopping an outdated runtime so a slow CLI does not add downtime.
    if (!current && !deps.keepOurs) await isUserUsable();
    deps.onLine(
      current
        ? "Handing computers over to the installed runtime"
        : "Replacing an outdated computer runtime",
    );
    await runChecked(deps, running.cli, ["system", "stop"], RUNTIME_TIMEOUT_MS);
  }
  const start = [
    "system",
    "start",
    "--enable-kernel-install",
    "--timeout",
    String(SYSTEM_START_TIMEOUT_S),
  ];
  if (!deps.keepOurs && (await isUserUsable())) {
    deps.onLine("Starting the computer runtime");
    await runChecked(deps, USER_CONTAINER_CLI, start, RUNTIME_TIMEOUT_MS);
    return { cli: USER_CONTAINER_CLI, ours: false };
  }
  const cli = await install();
  deps.onLine("Starting the computer runtime");
  await runChecked(
    deps,
    cli,
    [
      ...start,
      "--install-root",
      path.dirname(path.dirname(cli)),
      "--app-root",
      deps.appRoot,
      "--log-root",
      deps.logRoot,
    ],
    RUNTIME_TIMEOUT_MS,
  );
  return { cli, ours: true };
}

async function canonicalPath(file: string): Promise<string> {
  return realpath(file).catch(() => path.resolve(file));
}

interface OwnedRuntimeTarget {
  cli: string;
  installRoot: string;
  appRoot: string;
}

/** Resolves the running system afresh and requires it to be our copy using our VM folder. */
async function resolveOwnedRuntime(deps: ResolveRuntimeDeps): Promise<OwnedRuntimeTarget> {
  const ourCli = path.join(deps.dir, `container-${CONTAINER_RUNTIME_VERSION}`, "bin", "container");
  const running = await runningSystem(deps, ourCli, true);
  if (running === null) {
    throw new Error("Rakazo's own computer runtime is not running, so it cannot be restarted.");
  }
  const runtimeDir = await canonicalPath(deps.dir);
  const installRoot = await canonicalPath(running.installRoot);
  if (!installRoot.startsWith(`${runtimeDir}${path.sep}`)) {
    throw new Error("The running computer runtime is not Rakazo's own, so Rakazo left it alone.");
  }
  const appRoot = await canonicalPath(running.appRoot);
  if (appRoot !== (await canonicalPath(deps.appRoot))) {
    throw new Error(
      "The running computer runtime is not using Rakazo's own computer data, so Rakazo left it alone.",
    );
  }
  const cli = path.join(installRoot, "bin", "container");
  if (!deps.exists(cli)) {
    throw new Error("Rakazo could not find the command of its own computer runtime.");
  }
  return { cli, installRoot, appRoot };
}

interface RuntimeContainerRecord {
  id: string;
  state: string;
  labels: Record<string, string>;
}

const BOT_LABEL = "rakazo.bot-id";
const unreadableContainers = () =>
  new Error("Rakazo could not read the containers in its computer runtime.");

async function listRuntimeContainers(
  deps: ResolveRuntimeDeps,
  cli: string,
): Promise<RuntimeContainerRecord[]> {
  const result = await deps.run(cli, ["ls", "--all", "--format", "json"], {
    cwd: deps.dir,
    env: deps.env,
    timeoutMs: CLI_TIMEOUT_MS,
    signal: deps.signal,
  });
  if (result.code !== 0) throw unreadableContainers();
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw unreadableContainers();
  }
  if (!Array.isArray(parsed)) throw unreadableContainers();
  const seen = new Set<string>();
  return parsed.map((entry) => {
    const record =
      entry !== null && typeof entry === "object"
        ? (entry as {
            configuration?: { id?: unknown; labels?: unknown };
            status?: { state?: unknown };
          })
        : null;
    const id = record?.configuration?.id;
    const state = record?.status?.state;
    const labels = record?.configuration?.labels;
    if (
      typeof id !== "string" ||
      id === "" ||
      typeof state !== "string" ||
      state === "" ||
      (labels !== undefined &&
        labels !== null &&
        (typeof labels !== "object" ||
          Array.isArray(labels) ||
          Object.values(labels).some((value) => typeof value !== "string")))
    ) {
      throw unreadableContainers();
    }
    if (seen.has(id)) throw unreadableContainers();
    seen.add(id);
    return {
      id,
      state,
      labels: labels === undefined || labels === null ? {} : (labels as Record<string, string>),
    };
  });
}

/** Only the app's own runtime may be stopped, and only with its own database VM left stopped. */
async function assertRuntimeRestartable(
  deps: ResolveRuntimeDeps,
  databaseContainer: string,
  readyToStop: boolean,
): Promise<OwnedRuntimeTarget> {
  const target = await resolveOwnedRuntime(deps);
  const containers = await listRuntimeContainers(deps, target.cli);
  let database: RuntimeContainerRecord | undefined;
  for (const container of containers) {
    if (container.id === databaseContainer) {
      if (container.labels[BOT_LABEL] !== undefined) {
        throw new Error("Rakazo's database container is not owned by this stack.");
      }
      if (container.state !== "running" && container.state !== "stopped") {
        throw new Error("Rakazo could not confirm the state of its database container.");
      }
      database = container;
      continue;
    }
    if (container.labels[BOT_LABEL] !== undefined) {
      throw new Error(
        container.state === "running"
          ? "Stop your active computers before restarting the local runtime."
          : "Remove the other computer containers from Rakazo's runtime before restarting the local runtime.",
      );
    }
    throw new Error(
      container.state === "running"
        ? "Other containers are running in Rakazo's computer runtime. Stop them before restarting the local runtime."
        : "Rakazo's computer runtime contains other containers. Remove them before restarting the local runtime.",
    );
  }
  if (database === undefined) {
    throw new Error("Rakazo could not find its database container before restarting the runtime.");
  }
  if (readyToStop && database.state !== "stopped") {
    throw new Error(
      "Rakazo's database container is still running, so Rakazo left its runtime running.",
    );
  }
  return target;
}

async function stopOwnedRuntime(deps: ResolveRuntimeDeps, target: OwnedRuntimeTarget) {
  const result = await deps.run(target.cli, ["system", "stop"], {
    cwd: deps.dir,
    env: deps.env,
    timeoutMs: RUNTIME_TIMEOUT_MS,
    signal: deps.signal,
  });
  if (result.code !== 0) {
    const detail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-3).join(" ");
    throw new Error(
      `Rakazo could not stop its computer runtime${detail ? `: ${detail}` : ` (exit ${result.code})`}.`,
    );
  }
  if ((await runningSystem(deps, target.cli, true)) !== null) {
    throw new Error("Rakazo's computer runtime did not stop.");
  }
}

/**
 * Stops the app's services, stops the app-owned VM runtime, and starts both again through the
 * stack's own lifecycle. Refusals before stopping anything leave the running stack untouched;
 * any failure after shutdown always tries to bring the app's services back.
 */
export async function restartOwnedRuntime(input: {
  deps: ResolveRuntimeDeps;
  databaseContainer: string;
  ownsDatabase: () => Promise<boolean>;
  stopStack: () => Promise<unknown>;
  startStack: () => Promise<{ phase: string; message?: string | null }>;
}): Promise<void> {
  const failedToStart = (state: { phase: string; message?: string | null }) =>
    state.phase === "ready" ? null : (state.message ?? "Rakazo services did not start.");
  const startAndReport = async () => {
    try {
      return failedToStart(await input.startStack());
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const cancelled = () => input.deps.signal.aborted;
  if (cancelled()) return;
  try {
    // Preflight before any downtime, so an external runtime or live guest is refused while up.
    await assertRuntimeRestartable(input.deps, input.databaseContainer, false);
    if (cancelled()) return;
    if (!(await input.ownsDatabase())) {
      throw new Error("Restart local runtime requires Rakazo's own computer runtime.");
    }
  } catch (error) {
    if (cancelled()) return;
    throw error;
  }
  if (cancelled()) return;
  try {
    await input.stopStack();
    if (cancelled()) return;
    // Revalidate immediately before stopping the runtime, now that our services are down.
    const target = await assertRuntimeRestartable(input.deps, input.databaseContainer, true);
    if (cancelled()) return;
    await stopOwnedRuntime(input.deps, target);
  } catch (error) {
    if (cancelled()) return;
    const reason = error instanceof Error ? error.message : String(error);
    const restoreFailure = await startAndReport();
    if (cancelled()) return;
    throw new Error(
      restoreFailure === null
        ? `${reason} Rakazo restarted its local services.`
        : `${reason} Rakazo could not restart its local services: ${restoreFailure}`,
    );
  }
  if (cancelled()) return;
  const failure = await startAndReport();
  if (cancelled()) return;
  if (failure !== null) throw new Error(failure);
}

/** Removes unpacked versions nothing uses any more, and leftovers of interrupted unpacks. */
export async function pruneRuntimes(dir: string, keep: string[]): Promise<void> {
  const kept = new Set(keep.map((entry) => path.basename(entry)));
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    if (!kept.has(entry)) await rm(path.join(dir, entry), { recursive: true, force: true });
  }
}

/**
 * Deletes the computer images earlier releases pulled. The runtime can be the person's own, so only
 * release tags of the same repository go, and never one a computer was created from.
 */
export async function pruneComputerImages(deps: RuntimeDeps, cli: string, current: string) {
  const list = async (...args: string[]) => {
    const { stdout } = await runChecked(deps, cli, [...args, "--format", "json"], CLI_TIMEOUT_MS);
    return JSON.parse(stdout || "[]") as {
      configuration?: { name?: string; image?: { reference?: string } };
    }[];
  };
  const prune = async () => {
    const inUse = (await list("ls", "--all")).map((entry) => entry.configuration?.image?.reference);
    const images = (await list("image", "ls")).map((entry) => entry.configuration?.name ?? "");
    const repository = current.slice(0, current.lastIndexOf(":") + 1);
    const old = images.filter(
      (name) =>
        name !== current &&
        name.startsWith(repository) &&
        /^v\d+\.\d+\.\d+$/.test(name.slice(repository.length)) &&
        !inUse.includes(name),
    );
    if (old.length > 0) await runChecked(deps, cli, ["image", "rm", ...old], PRUNE_TIMEOUT_MS);
  };
  await bestEffort("delete old computer images", prune(), deps.signal);
}
