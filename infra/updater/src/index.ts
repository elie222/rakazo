import { randomUUID } from "node:crypto";
import { access, lstat, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type { ServerUpdateRun } from "@rakazo/contracts";
import type { ComposeUpdateStep, UpdateRequest } from "@rakazo/core";
import {
  chooseUpdateStrategy,
  commitImageTag,
  composeUpArgv,
  composeUpdatePlan,
  DEFAULT_UPDATE_REMOTE,
  forkImageTag,
  gitIndexContentDiffArgv,
  gitStatusArgv,
  gitUntrackedFilesArgv,
  gitWorktreeContentDiffArgv,
  IMAGE_TAG_ENV,
  imageRef,
  isGitCommit,
  isValidImageTag,
  normalizeUpdateBranch,
  OFFICIAL_REPO_URL,
  OFFICIAL_SERVER_IMAGE,
  PREVIOUS_IMAGE_TAG_ENV,
  parseGitNameOnly,
  parseGitStatusPorcelain,
  parseLsRemoteReleases,
  repoIdentity,
  resolveTrackedDirtyPaths,
  rollbackTarget,
  selectLatestRelease,
  upsertEnvAssignments,
  validateUpdateRequest,
} from "@rakazo/core";
import { hasValidBearerToken } from "@rakazo/core/node/secrets-guard";
import type { Logger } from "@rakazo/logging";
import { bestEffort, SERVICE_NAMES } from "@rakazo/logging";
import { createRootLogger } from "@rakazo/logging/axiom";
import { requestLogging } from "@rakazo/logging/hono";
import type { Context } from "hono";
import { Hono } from "hono";
import type { CommandResult, UpdaterCommandRunner } from "./host-command.js";
import { commandEnvironment, runHostCommand } from "./host-command.js";
import type { ComputerTagChange } from "./runtime-state.js";
import {
  COMPUTER_TAG_ENV,
  cacheComputerImage,
  cacheRuntimeBaseline,
  DEPLOYED_MIGRATIONS_ENV,
  PREVIOUS_COMPUTER_TAG_ENV,
  pruneUpdateImages,
  readDeployedMigrations,
  readManualComputer,
  readRollbackComputer,
  readScheduledComputer,
  readScheduledRuntime,
} from "./runtime-state.js";
import { applyStableUpdate, startUpdateSchedule } from "./schedule.js";

export { applyStableUpdate } from "./schedule.js";
export { type CommandResult, commandEnvironment, runHostCommand, type UpdaterCommandRunner };

import type { UpdaterConfig } from "./updater-logic.js";
import {
  missingSecretAssignments,
  readTagState,
  refusedRecord,
  resolveUpdaterConfig,
  scheduledImageEnvironment,
  UpdateRefused,
  upToDateRecord,
} from "./updater-logic.js";

const STEP_TIMEOUT_MS: Record<string, number> = {
  remote: 30_000,
  fetch: 180_000,
  checkout: 60_000,
  merge: 60_000,
  pull: 600_000,
  // A recreate can build, wait up to the worker's 50-minute stop_grace_period for its running
  // jobs, and then wait for the new services to become healthy.
  recreate: 5_400_000,
  recover: 5_400_000,
};
const DEFAULT_TIMEOUT_MS = 120_000;

export function createUpdaterApp(
  config: UpdaterConfig,
  options: { run?: UpdaterCommandRunner; logger?: Logger } = {},
) {
  const app = new Hono();
  app.use("*", requestLogging(options.logger));
  const run = options.run ?? runHostCommand;
  const composeTarget = {
    composeFiles: config.composeFiles,
    envFiles: [config.envFile],
    projectName: config.projectName,
    services: config.updateServices,
  };
  let running = false;
  let activeRun: Promise<unknown> | null = null;
  let planInFlight: Promise<unknown> | null = null;
  /** Survives API recreate so Settings can confirm apply after the proxy drops. */
  let lastRun: ServerUpdateRun | null = null;

  app.get("/health", (c) => c.json({ ok: true, service: "updater", image: config.image }));

  app.use("*", async (c, next) => {
    if (c.req.path === "/health") {
      await next();
      return;
    }
    if (!hasValidBearerToken(c.req.header("authorization"), config.token)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });

  app.get("/state", async (c) => {
    try {
      const tags = readTagState(await readEnvFile());
      const checkout = await readCheckout();
      return c.json({
        deployDir: config.deployDir,
        composeFiles: config.composeFiles,
        image: config.image,
        imageRef: imageRef(config.image, tags.currentTag),
        running,
        lastRun,
        capabilities: { mainChannel: true, asyncApply: true },
        autoUpdateIntervalHours: config.autoUpdateIntervalMs / 3_600_000,
        autoUpdateDisabledReason: config.autoUpdateDisabledReason,
        ...tags,
        checkout,
      });
    } catch (error) {
      return refusal(c, error);
    }
  });

  app.post("/plan", async (c) => {
    try {
      if (planInFlight !== null) throw new UpdateRefused("A plan is already running.");
      const request = parseRequest(await body(c.req.raw));
      const work = (async () => {
        const envContents = await readEnvFile();
        const tags = readTagState(envContents);
        const decision = chooseUpdateStrategy(request);
        const checkout = await readCheckout();
        if (decision.strategy === "build") {
          const targetCommit = await resolveRemoteHead(request);
          return {
            strategy: decision.strategy,
            reason: decision.reason,
            currentTag: tags.currentTag,
            previousTag: tags.previousTag,
            targetTag: null as string | null,
            targetCommit,
            upToDate: upToDateForBuild(tags.currentTag, checkout.commit, targetCommit),
            checkout,
          };
        }
        if (request.channel === "main") {
          const commit = await resolvePublishedBuild(request);
          const imageTag = commitImageTag(commit);
          const computer = await readManualComputer(config, envContents, imageTag, run);
          return {
            strategy: decision.strategy,
            reason: `${decision.reason} Latest ${request.branch} build: ${commit.slice(0, 7)}.`,
            currentTag: tags.currentTag,
            previousTag: tags.previousTag,
            targetTag: imageTag,
            targetCommit: commit,
            upToDate: imageTag === tags.currentTag && (computer?.current ?? true),
            checkout,
          };
        }
        const target = await resolveRelease(request.repoUrl);
        return {
          strategy: decision.strategy,
          reason: `${decision.reason} Latest stable release: ${target.releaseTag}.`,
          currentTag: tags.currentTag,
          previousTag: tags.previousTag,
          targetTag: target.imageTag,
          targetCommit: target.commit,
          upToDate: target.imageTag === tags.currentTag,
          checkout,
        };
      })().finally(() => {
        planInFlight = null;
      });
      planInFlight = work;
      return c.json(await work);
    } catch (error) {
      return refusal(c, error);
    }
  });

  app.post("/apply", async (c) => {
    try {
      const request = parseRequest(await body(c.req.raw));
      if (c.req.query("async") === "1") {
        if (running) throw new UpdateRefused("An update is already running.");
        running = true;
        const startedAt = new Date().toISOString();
        const job = apply(request)
          .catch((error) => {
            const record = refusedRecord(request, startedAt, error);
            options.logger?.error("background update failed", { error: record.error });
            rememberRun(record);
          })
          .finally(() => {
            running = false;
            if (activeRun === job) activeRun = null;
          });
        activeRun = job;
        return c.json({ started: true }, 202);
      }
      return c.json(await withRunLock(() => apply(request)));
    } catch (error) {
      return refusal(c, error);
    }
  });

  app.post("/rollback", async (c) => {
    try {
      return c.json(await withRunLock(rollback));
    } catch (error) {
      return refusal(c, error);
    }
  });

  return Object.assign(app, {
    waitForActiveRun: async () => {
      await activeRun;
    },
    // In-process entry point: scheduled work cannot weaken its safeguards or choose a fork.
    applyScheduledUpdate: () =>
      withRunLock(async () => {
        const request = {
          repoUrl: OFFICIAL_REPO_URL,
          branch: "main",
          official: true,
          channel: "stable",
        } as const;
        const startedAt = new Date().toISOString();
        try {
          if (config.autoUpdateDisabledReason)
            throw new UpdateRefused(config.autoUpdateDisabledReason);
          if (config.image !== OFFICIAL_SERVER_IMAGE) {
            throw new UpdateRefused("Scheduled updates require the official stable release image.");
          }
          return await apply(request, true);
        } catch (error) {
          // No one is watching a scheduled run, so /admin reads its failure from lastRun.
          rememberRun(refusedRecord(request, startedAt, error));
          throw error;
        }
      }),
  });

  async function body(request: Request): Promise<unknown> {
    try {
      return await request.json();
    } catch {
      return {};
    }
  }

  /** The sidecar is its own trust boundary: it re-validates rather than trusting the API's checks. */
  function parseRequest(input: unknown) {
    const source = (input ?? {}) as { repoUrl?: unknown; branch?: unknown; channel?: unknown };
    const result = validateUpdateRequest(source);
    if ("error" in result) throw new UpdateRefused(result.error);
    return result.request;
  }

  function refusal(c: Context, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, error instanceof UpdateRefused ? 400 : 500);
  }

  async function withRunLock<T>(work: () => Promise<T>): Promise<T> {
    if (running) throw new UpdateRefused("An update is already running.");
    running = true;
    try {
      return await work();
    } finally {
      running = false;
    }
  }

  async function readEnvFile() {
    try {
      return await readFile(config.envFile, "utf8");
    } catch (error) {
      throw new UpdateRefused(
        `Could not read the deployment environment file at ${config.envFile}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function writeEnvAssignments(assignments: Record<string, string>) {
    const [current, metadata] = await Promise.all([readEnvFile(), lstat(config.envFile)]);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new UpdateRefused("The deployment environment must be a regular, non-symlink file.");
    }
    const contents = upsertEnvAssignments(current, assignments);
    const temporary = `${config.envFile}.rakazo-update-${randomUUID()}`;
    let temporaryFile: Awaited<ReturnType<typeof open>> | null = null;
    try {
      temporaryFile = await open(temporary, "wx", 0o600);
      await temporaryFile.writeFile(contents, { encoding: "utf8" });
      const currentUid = process.getuid?.();
      const currentGid = process.getgid?.();
      if (metadata.uid !== currentUid || metadata.gid !== currentGid) {
        await temporaryFile.chown(metadata.uid, metadata.gid);
      }
      await temporaryFile.sync();
      await temporaryFile.close();
      temporaryFile = null;
      await rename(temporary, config.envFile);
    } catch (error) {
      await temporaryFile?.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  function git(args: string[], stepId = "read") {
    return run("git", args, {
      cwd: config.deployDir,
      timeoutMs: STEP_TIMEOUT_MS[stepId] ?? DEFAULT_TIMEOUT_MS,
    });
  }

  async function hasCheckout() {
    try {
      await access(path.posix.join(config.deployDir, ".git"));
      return true;
    } catch {
      return false;
    }
  }

  async function readCheckout() {
    if (!(await hasCheckout())) {
      return {
        present: false,
        commit: null,
        branch: null,
        remoteUrl: null,
        dirty: false,
        dirtyPaths: [] as string[],
      };
    }
    const [head, branch, remote, status, untracked] = await Promise.all([
      git(["rev-parse", "HEAD"]),
      git(["rev-parse", "--abbrev-ref", "HEAD"]),
      git(["remote", "get-url", DEFAULT_UPDATE_REMOTE]),
      git(gitStatusArgv()),
      git(gitUntrackedFilesArgv()),
    ]);
    const porcelain = parseGitStatusPorcelain(status.ok ? status.stdout : "");
    let contentChanged: string[] = [];
    let contentDiffOk = true;
    if (status.ok && !porcelain.clean) {
      const [worktree, index] = await Promise.all([
        git(gitWorktreeContentDiffArgv()),
        git(gitIndexContentDiffArgv()),
      ]);
      contentDiffOk = worktree.ok && index.ok;
      contentChanged = [
        ...parseGitNameOnly(worktree.ok ? worktree.stdout : ""),
        ...parseGitNameOnly(index.ok ? index.stdout : ""),
      ];
    }
    const tracked = resolveTrackedDirtyPaths({
      porcelainChanged: porcelain.changed,
      contentChanged,
      contentDiffOk,
      untrackedPaths: parseGitNameOnly(untracked.ok ? untracked.stdout : ""),
    });
    const stateReadable = status.ok && untracked.ok;
    return {
      present: true,
      commit: head.ok ? head.stdout.trim() : null,
      branch: branch.ok ? branch.stdout.trim() : null,
      remoteUrl: remote.ok ? remote.stdout.trim() : null,
      dirty: stateReadable ? tracked.dirty : true,
      dirtyPaths: stateReadable
        ? tracked.dirtyPaths
        : ["(the updater could not verify the checkout state)"],
    };
  }

  /** `ls-remote` reads the tag list without cloning, so it works for the pull path with no checkout. */
  async function resolveRelease(repoUrl: string) {
    const listed = await run("git", ["ls-remote", "--tags", "--", repoUrl], {
      cwd: config.deployDir,
      timeoutMs: STEP_TIMEOUT_MS.fetch ?? DEFAULT_TIMEOUT_MS,
    });
    if (!listed.ok) {
      throw new UpdateRefused(`Could not read releases from ${repoUrl}: ${listed.output}`);
    }
    const releases = parseLsRemoteReleases(listed.stdout);
    const release = selectLatestRelease(releases);
    if (release === null) {
      throw new UpdateRefused(
        `${repoUrl} has no published release tags, so there is no image to pull.`,
      );
    }
    return {
      releases,
      releaseTag: release.tag,
      commit: release.commit,
      imageTag: commitImageTag(release.commit),
    };
  }

  /** Main images publish on a separate cadence. Pin the snapshot instead of pulling a moving tag. */
  async function resolvePublishedBuild(request: UpdateRequest) {
    if (request.branch !== "main") return resolveRemoteHead(request);
    const inspected = await run(
      "docker",
      [
        "buildx",
        "imagetools",
        "inspect",
        imageRef(config.image, "edge"),
        "--format",
        '{{range .Image}}{{or (index .Config.Labels "org.opencontainers.image.revision") "missing"}}{{println}}{{end}}',
      ],
      { cwd: config.deployDir, timeoutMs: STEP_TIMEOUT_MS.remote ?? DEFAULT_TIMEOUT_MS },
    );
    const revisions = new Set(inspected.stdout.trim().split(/\s+/));
    const [commit] = revisions;
    if (!inspected.ok || revisions.size !== 1 || !commit || !isGitCommit(commit)) {
      throw new UpdateRefused(
        "Could not verify the published main snapshot. Check the edge image in the registry.",
      );
    }
    return commit.toLowerCase();
  }

  /** The branch head on the remote, read without fetching, so a plan does not mutate the checkout. */
  async function resolveRemoteHead(request: { repoUrl: string; branch: string }) {
    const ref = `refs/heads/${request.branch}`;
    const listed = await run("git", ["ls-remote", "--heads", "--", request.repoUrl, ref], {
      cwd: config.deployDir,
      timeoutMs: STEP_TIMEOUT_MS.fetch ?? DEFAULT_TIMEOUT_MS,
    });
    if (!listed.ok) {
      throw new UpdateRefused(`Could not read ${request.branch} from ${request.repoUrl}.`);
    }
    // ls-remote matches a pattern against the tail of each ref, so `main` also lists `feature/main`.
    const line = listed.stdout.split("\n").find((entry) => entry.trim().split(/\s+/)[1] === ref);
    const commit = line?.trim().split(/\s+/)[0] ?? "";
    if (!isGitCommit(commit)) {
      throw new UpdateRefused(`${request.repoUrl} has no branch called ${request.branch}.`);
    }
    return commit;
  }

  /** A fork is current only when its checkout is on the remote head *and* that build is deployed. */
  function upToDateForBuild(
    currentTag: string,
    commit: string | null,
    targetCommit: string | null,
  ) {
    if (commit === null || targetCommit === null || commit !== targetCommit) return false;
    return currentTag === forkImageTag(commit);
  }

  async function apply(request: UpdateRequest, scheduled = false) {
    const decision = chooseUpdateStrategy(request);
    const envContents = await readEnvFile();
    const imageEnvironment = scheduled ? scheduledImageEnvironment(config, envContents) : undefined;
    const tags = readTagState(envContents);
    const checkout = await readCheckout();
    let recoveryAllowed = true;
    let fromCommit = checkout.commit;
    let computerTags: ComputerTagChange | undefined;
    let computerCurrent = true;
    let runningImages: string[] | undefined;

    if (decision.strategy === "build") {
      if (!checkout.present) {
        throw new UpdateRefused(
          "Building a fork needs the deployment's git checkout, and RAKAZO_DEPLOY_DIR has no .git directory. Clone the fork to the deployment directory, or switch back to the official repository to use published images.",
        );
      }
      if (checkout.remoteUrl === null) {
        throw new UpdateRefused(
          `Building a fork needs the deployment checkout to have an ${DEFAULT_UPDATE_REMOTE} remote. Add it or clone the fork again before updating.`,
        );
      }
      if (checkout.dirty) {
        throw new UpdateRefused(
          "The deployment checkout has changed or untracked source files, or its state could not be verified. Commit, stash, clean, or fix it before updating.",
        );
      }
      if (checkout.commit === null || !isGitCommit(checkout.commit)) {
        throw new UpdateRefused(
          "The deployment checkout's current commit could not be verified. Fix it before updating.",
        );
      }
    }

    let targetTag: string | null = null;
    let targetCommit: string | null = null;
    let releaseTag: string | null = null;
    if (decision.strategy === "pull") {
      if (!scheduled && request.channel === "main") {
        const commit = await resolvePublishedBuild(request);
        const imageTag = commitImageTag(commit);
        const computer = await readManualComputer(config, envContents, imageTag, run);
        computerTags = computer?.tags;
        computerCurrent = computer?.current ?? true;
        recoveryAllowed = computer?.uniform ?? true;
        targetTag = imageTag;
        targetCommit = commit;
        releaseTag = null;
      } else {
        const target = await resolveRelease(request.repoUrl);
        if (scheduled) {
          const runtime = await readScheduledRuntime(config, target.releases, run);
          const computer = await readScheduledComputer(
            config,
            runtime,
            envContents,
            target.imageTag,
            run,
          );
          await cacheRuntimeBaseline(config, runtime, run);
          recoveryAllowed =
            runtime.uniform &&
            runtime.baseline.tag !== target.imageTag &&
            (computer?.uniform ?? true);
          computerTags = computer?.tags;
          runningImages = [...new Set(runtime.services.map((service) => service.imageId))];
          const current =
            runtime.uniform &&
            runtime.services.every((service) => service.commit === target.commit);
          if (current && (computer?.current ?? true)) {
            const pins: Record<string, string> = {};
            if (tags.currentTag !== target.imageTag) pins[IMAGE_TAG_ENV] = target.imageTag;
            if (computer && computer.envTag !== target.imageTag)
              pins[COMPUTER_TAG_ENV] = target.imageTag;
            if (Object.keys(pins).length > 0) await writeEnvAssignments(pins);
            return rememberRun(upToDateRecord(request, target.imageTag, "pull", target.commit));
          }
          // Recovery pins must describe the observed runtime rather than a stale environment file.
          tags.currentTag = runtime.baseline.tag;
          fromCommit = runtime.baseline.commit;
        } else {
          const computer = await readManualComputer(config, envContents, target.imageTag, run);
          computerTags = computer?.tags;
          computerCurrent = computer?.current ?? true;
          recoveryAllowed = computer?.uniform ?? true;
        }
        targetTag = target.imageTag;
        targetCommit = target.commit;
        releaseTag = target.releaseTag;
      }
      if (!scheduled && targetTag === tags.currentTag && computerCurrent) {
        return rememberRun(upToDateRecord(request, targetTag, "pull", targetCommit));
      }
    } else {
      const remoteHead = await resolveRemoteHead(request);
      if (upToDateForBuild(tags.currentTag, checkout.commit, remoteHead)) {
        return rememberRun(upToDateRecord(request, tags.currentTag, "build", checkout.commit));
      }
    }

    const steps =
      decision.strategy === "pull"
        ? composeUpdatePlan({ strategy: "pull", target: composeTarget })
        : composeUpdatePlan({
            strategy: "build",
            target: composeTarget,
            repoUrl: request.repoUrl,
            branch: request.branch,
            repointRemote:
              checkout.remoteUrl === null ||
              repoIdentity(checkout.remoteUrl) !== repoIdentity(request.repoUrl),
          });

    return rememberRun(
      await execute({
        request,
        recoveryAllowed,
        runningImages,
        imageEnvironment,
        computerTags,
        strategy: decision.strategy,
        fromTag: tags.currentTag,
        originalPreviousTag: tags.previousTag,
        toTag: targetTag,
        fromCommit,
        fromBranch: checkout.branch,
        toCommit: targetCommit,
        restoreRemoteUrl:
          decision.strategy === "build" &&
          checkout.remoteUrl !== null &&
          repoIdentity(checkout.remoteUrl) !== repoIdentity(request.repoUrl)
            ? checkout.remoteUrl
            : null,
        steps,
        restartAdvice:
          decision.strategy === "pull"
            ? `The updater deployed ${releaseTag ?? targetTag} from its full source-commit image tag and recreated the API, worker, and web containers. Migrations ran inside the new API container before it became healthy.`
            : "The updater built the fork and recreated the API, worker, and web containers. Migrations ran inside the new API container before it started serving.",
      }),
    );
  }

  async function rollback(): Promise<ServerUpdateRun> {
    const env = await readEnvFile();
    const tags = readTagState(env);
    const computerTags = await readRollbackComputer(config, env, run);
    const decision = rollbackTarget(tags);
    if ("error" in decision) throw new UpdateRefused(decision.error);
    const checkout = await readCheckout();
    // Never re-pull a rollback tag: registry tags can move. Reuse the exact image cached when it ran.
    const steps = composeUpdatePlan({ strategy: "pull", target: composeTarget }).filter(
      (step) => step.id !== "pull",
    );
    return rememberRun(
      await execute({
        request: { repoUrl: "", branch: "" },
        recoveryAllowed: computerTags?.sourceAvailable !== false,
        computerTags,
        strategy: "pull",
        fromTag: tags.currentTag,
        originalPreviousTag: tags.previousTag,
        toTag: decision.tag,
        fromCommit: checkout.commit,
        fromBranch: checkout.branch,
        toCommit: null,
        restoreRemoteUrl: null,
        steps,
        restartAdvice: `Rolled back to ${decision.tag}. Database migrations are not reversed: if the newer version added a migration, roll forward again or restore a database backup.`,
      }),
    );
  }

  function rememberRun(record: ServerUpdateRun): ServerUpdateRun {
    lastRun = record;
    return record;
  }

  /**
   * Pins the tag, runs the plan, and un-pins it again if the run failed, so a failed update never
   * leaves the deployment's `.env` pointing at an image the host does not have.
   */
  async function execute(input: {
    request: { repoUrl: string; branch: string; channel?: UpdateRequest["channel"] };
    strategy: "pull" | "build";
    recoveryAllowed?: boolean;
    imageEnvironment?: Record<string, string>;
    /** Images of the running application containers, when the caller has verified them. */
    runningImages?: readonly string[];
    computerTags?: ComputerTagChange;
    fromTag: string;
    originalPreviousTag: string | null;
    toTag: string | null;
    fromCommit: string | null;
    fromBranch: string | null;
    toCommit: string | null;
    restoreRemoteUrl: string | null;
    steps: ComposeUpdateStep[];
    restartAdvice: string;
  }): Promise<ServerUpdateRun> {
    const preserveComputerHistory =
      input.computerTags?.sourceAvailable === false ||
      (input.computerTags?.fromTag === input.computerTags?.toTag && input.fromTag === input.toTag);
    let cachedComputerTag = input.computerTags?.fromTag ?? "";
    if (input.computerTags && !preserveComputerHistory) {
      cachedComputerTag = await cacheComputerImage(
        config,
        upsertEnvAssignments(await readEnvFile(), input.imageEnvironment ?? {}),
        input.computerTags.fromTag,
        run,
      );
    }
    const record: ServerUpdateRun = {
      startedAt: new Date().toISOString(),
      finishedAt: null,
      ok: false,
      fromCommit: input.fromCommit,
      toCommit: input.toCommit,
      fromTag: input.fromTag,
      toTag: input.toTag,
      strategy: input.strategy,
      repoUrl: input.request.repoUrl,
      branch: input.request.branch,
      restart: "not-required",
      restartAdvice: input.restartAdvice,
      error: null,
      steps: [],
    };
    const revertAssignments = {
      [IMAGE_TAG_ENV]: input.fromTag,
      [PREVIOUS_IMAGE_TAG_ENV]: input.originalPreviousTag ?? input.fromTag,
      ...(input.computerTags
        ? {
            [COMPUTER_TAG_ENV]: input.computerTags.restoreTag ?? input.computerTags.fromTag,
            [PREVIOUS_COMPUTER_TAG_ENV]: input.computerTags.previousTag ?? "",
          }
        : {}),
    };
    // A failed Git command can still change files. Restore once before Compose recovery, or in
    // finally for failures that never reached Compose.
    let checkoutNeedsRestore = false;
    async function restoreCheckout() {
      if (!checkoutNeedsRestore) return true;
      checkoutNeedsRestore = false;
      if (input.fromCommit === null || !isGitCommit(input.fromCommit)) return false;
      return runStep(
        record,
        {
          id: "restore-checkout",
          label: "Restore the previous checkout",
          command: "git",
          args: restoreCheckoutArgv(input.fromBranch, input.fromCommit),
        },
        undefined,
        false,
      );
    }
    try {
      const gitSteps = input.steps.filter((step) => step.command === "git");
      const composeSteps = input.steps.filter((step) => step.command !== "git");

      for (const step of gitSteps) {
        if (step.id === "checkout" || step.id === "merge") checkoutNeedsRestore = true;
        if (!(await runStep(record, step))) return record;
      }

      // The build path only knows its tag after the fast-forward, because the tag is the commit.
      let toTag = input.toTag;
      if (input.strategy === "build") {
        const head = await git(["rev-parse", "HEAD"]);
        const commit = head.ok ? head.stdout.trim() : "";
        if (!isGitCommit(commit)) {
          record.error = "Could not read the commit to build.";
          return record;
        }
        record.toCommit = commit;
        toTag = forkImageTag(commit);
        record.toTag = toTag;
      }
      if (toTag === null) {
        record.error = "Could not resolve a target image tag.";
        return record;
      }

      try {
        await writeEnvAssignments({
          ...missingSecretAssignments(await readEnvFile()),
          [IMAGE_TAG_ENV]: toTag,
          [PREVIOUS_IMAGE_TAG_ENV]:
            input.fromTag === toTag || input.computerTags?.sourceAvailable === false
              ? (input.originalPreviousTag ?? input.fromTag)
              : input.fromTag,
          ...(input.computerTags
            ? {
                [COMPUTER_TAG_ENV]: input.computerTags.toTag,
                [PREVIOUS_COMPUTER_TAG_ENV]: preserveComputerHistory
                  ? (input.computerTags.previousTag ?? "")
                  : cachedComputerTag,
              }
            : {}),
        });
      } catch {
        record.error = "Could not persist the target image tag in the deployment environment.";
        record.restartAdvice = `${record.error} Nothing was recreated.`;
        return record;
      }
      const composeEnv: Record<string, string> = {
        ...input.imageEnvironment,
        [IMAGE_TAG_ENV]: toTag,
        ...(input.computerTags ? { [COMPUTER_TAG_ENV]: input.computerTags.toTag } : {}),
      };
      if (record.toCommit !== null) composeEnv.GIT_SHA = record.toCommit;
      // Without the list, a retry after a failed or rolled-back update could apply a deferred drop
      // a release still running needs.
      const deployedMigrations = await readDeployedMigrations(
        config,
        input.runningImages ??
          (isValidImageTag(input.fromTag) ? [imageRef(config.image, input.fromTag)] : []),
        run,
      );
      if (deployedMigrations === undefined) {
        options.logger?.warn("could not list the running release's migrations", {
          "updater.from_tag": input.fromTag,
        });
      } else {
        composeEnv[DEPLOYED_MIGRATIONS_ENV] = deployedMigrations;
      }

      for (const step of composeSteps) {
        if (!(await runStep(record, step, composeEnv))) {
          const missingMainImage =
            step.id === "pull" &&
            input.request.channel === "main" &&
            /manifest unknown|failed to resolve reference "[^"\n]+": (?:\S+: )?not found\b/i.test(
              record.steps.at(-1)?.output ?? "",
            );
          const primaryError = missingMainImage
            ? "An image for the selected main build is unavailable. It may still be publishing."
            : (record.error ?? `${step.label} failed.`);
          // The failed revision may have changed Compose or files it references. The old image
          // must be recreated from the old checkout, using the same configured Compose target.
          const checkoutRestored = await restoreCheckout();
          const envRestored = await writeEnvAssignments(revertAssignments).then(
            () => true,
            () => false,
          );
          if (step.id === "recreate" && input.recoveryAllowed === false) {
            record.restart = "manual";
            record.restartAdvice = `${primaryError} Reconciliation failed without a distinct, uniform previous release to restore. The failed target was not retried as recovery. Manual intervention is required${envRestored ? "" : "; environment pins also need repair"}.`;
          } else if (step.id === "recreate") {
            const previous = composeUpArgv(composeTarget);
            const recovered =
              checkoutRestored &&
              (await runStep(
                record,
                {
                  id: "recover",
                  label: `Restore the previously running ${input.fromTag} image`,
                  command: previous.command,
                  args: previous.args,
                },
                {
                  ...input.imageEnvironment,
                  [IMAGE_TAG_ENV]: input.fromTag,
                  ...(input.computerTags ? { [COMPUTER_TAG_ENV]: cachedComputerTag } : {}),
                },
                false,
              ));
            record.restart = recovered ? "not-required" : "manual";
            record.restartAdvice = recovered
              ? `${primaryError} The updater restored the previously running ${input.fromTag} image${envRestored ? " and its environment pin" : ", but could not restore the environment pin"}. Read the failed step output before retrying.`
              : `${primaryError} Automatic recovery to ${input.fromTag} ${checkoutRestored ? "also failed" : "was skipped because the previous checkout could not be restored"}${envRestored ? "" : ", and the environment pin could not be restored"}. The runtime may contain a mix of versions; use the recorded commands to recover it manually.`;
          } else {
            const nextStep =
              missingMainImage && envRestored
                ? "Try again in a few minutes."
                : "Read the failed step output before retrying.";
            record.restartAdvice = `${primaryError} No service was recreated${envRestored ? ", and the prior environment pin was restored" : ", but the prior environment pin could not be restored"}. ${nextStep}`;
          }
          record.error = primaryError;
          return record;
        }
      }
      record.ok = true;
      record.restart = "recreated";
      await bestEffort(
        "prune obsolete update images",
        readEnvFile().then((env) =>
          pruneUpdateImages(config, upsertEnvAssignments(env, input.imageEnvironment ?? {}), run),
        ),
      );
      return record;
    } finally {
      if (!record.ok && checkoutNeedsRestore && !(await restoreCheckout())) {
        record.restartAdvice = `${record.restartAdvice} The previous checkout also could not be restored; fix it before retrying.`;
      }
      if (!record.ok && input.restoreRemoteUrl !== null) {
        const restored = await runStep(
          record,
          {
            id: "restore-remote",
            label: `Restore the previous ${DEFAULT_UPDATE_REMOTE} remote`,
            command: "git",
            args: ["remote", "set-url", DEFAULT_UPDATE_REMOTE, input.restoreRemoteUrl],
          },
          undefined,
          false,
        );
        if (!restored) {
          record.restartAdvice = `${record.restartAdvice} The previous Git remote also could not be restored; fix it before retrying.`;
        }
      }
      record.finishedAt = new Date().toISOString();
    }
  }

  async function runStep(
    record: ServerUpdateRun,
    step: ComposeUpdateStep,
    env?: Record<string, string>,
    setError = true,
  ) {
    const result = await run(step.command, step.args, {
      cwd: config.deployDir,
      timeoutMs: STEP_TIMEOUT_MS[step.id] ?? DEFAULT_TIMEOUT_MS,
      env: step.command === "docker" ? { COMPOSE_PROJECT_NAME: config.projectName, ...env } : env,
    });
    record.steps.push({
      id: step.id,
      label: step.label,
      ok: result.ok,
      exitCode: result.exitCode,
      output: result.output,
    });
    if (!result.ok && setError) record.error = `${step.label} failed.`;
    return result.ok;
  }
}

async function startUpdater() {
  const logger = await createRootLogger(SERVICE_NAMES.updater);
  const config = resolveUpdaterConfig(process.env);
  const app = createUpdaterApp(config, { logger });
  if (config.autoUpdateDisabledReason) logger.warn(config.autoUpdateDisabledReason);
  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, () => {
    logger.info("updater listening", {
      "http.host": config.host,
      "http.port": config.port,
      "updater.deploy_dir": config.deployDir,
    });
  });
  const stopSchedule = startUpdateSchedule(
    config.autoUpdateIntervalMs,
    async () => {
      await applyStableUpdate(app);
      logger.info("scheduled stable update check completed");
    },
    (error) => logger.error("scheduled stable update failed", { error }),
  );
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await stopSchedule();
    await app.waitForActiveRun();
    await closeListeningServer(server);
    await logger.flush({ timeoutMs: 2_000 });
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  return server;
}

function closeListeningServer(server: {
  close(callback?: (err?: Error) => void): void;
  closeIdleConnections?: () => void;
}): Promise<void> {
  server.closeIdleConnections?.();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Put the worktree back on the pre-update branch and commit. `checkout -B` restores a named
 * branch; detached checkouts must use `--detach` so recovery cannot attach to the update target
 * branch and move that tip to the old commit.
 */
export function restoreCheckoutArgv(fromBranch: string | null, fromCommit: string): string[] {
  if (!isGitCommit(fromCommit)) throw new Error("Checkout restore needs a resolved commit.");
  if (fromBranch !== null && fromBranch !== "HEAD") {
    const branch = normalizeUpdateBranch(fromBranch);
    if (!("error" in branch)) return ["checkout", "-B", branch.branch, fromCommit];
  }
  return ["checkout", "--detach", fromCommit];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  // A rejected startup keeps Node's default: the error is printed and the process exits.
  void startUpdater();
}
