import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import {
  applyApprovedTaskEdit,
  createArtifactStore,
  createRunExecutor,
  createWorkspaceCheckRecoveryHandler,
  GraphileJobPublisher,
  InMemoryJobQueue,
  returnHelperOutcome,
  runDevTaskCheck,
  SpaceMemoryProviderResolver,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER, pollUntil } from "@rakazo/core";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  readHistory,
  runAsSystem,
  runAsTenant,
  searchHistory,
  withLease,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const LOCAL_CHECK_IMAGE = "rakazo/computer:local";

function hasLocalDockerImage(image: string): boolean {
  try {
    execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
      stdio: "ignore",
      timeout: 5_000,
    });
    return true;
  } catch (cause) {
    if (process.env.REQUIRE_WORKSPACE_CHECK_DOCKER === "1") {
      throw new Error(`Required local Docker image ${image} is unavailable`, { cause });
    }
    return false;
  }
}

const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Workspace Test",
  GIT_AUTHOR_EMAIL: "workspace@example.test",
  GIT_COMMITTER_NAME: "Workspace Test",
  GIT_COMMITTER_EMAIL: "workspace@example.test",
};

function createTempRepo(parentDir: string, name: string) {
  const repoPath = path.join(parentDir, name);
  mkdirSync(path.join(repoPath, "src"), { recursive: true });
  writeFileSync(path.join(repoPath, ".gitignore"), "dist/\n*.log\n", "utf8");
  writeFileSync(
    path.join(repoPath, "package.json"),
    JSON.stringify({
      name,
      scripts: {
        test: "node --test src/formatter.test.mjs",
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/formatter.mjs"),
    `export function formatSize(bytes) {\n  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;\n  return \`\${bytes} B\`;\n}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/formatter.test.mjs"),
    `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { formatSize } from "./formatter.mjs";\ntest("formats bytes", () => {\n  assert.equal(formatSize(512), "512 B");\n});\n`,
    "utf8",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath, env: gitEnv });
  execFileSync("git", ["add", "."], { cwd: repoPath, env: gitEnv });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoPath, env: gitEnv });
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  return { repoPath, head };
}

describePostgres(
  "Hybrid development workspace end-to-end isolation and lifecycle (PostgreSQL)",
  () => {
    const rootTmp = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-workspace-pg-"));
    const rootsDir = path.join(rootTmp, "roots");
    const stateDir = path.join(rootTmp, "state");
    const dataDir = path.join(rootTmp, "data");
    mkdirSync(rootsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    const events = createThreadEvents(db.prisma);
    const jobs = new InMemoryJobQueue();
    const artifacts = createArtifactStore(dataDir, db.prisma, {});
    const memory = new MarkdownMemoryStore(db.prisma);
    const secretStore = {
      load: async () => "test-offline-openai-key",
      put: async () => ({ ref: "fixture" }),
      delete: async () => undefined,
      isRemote: () => false,
      redact: (value: string) => value,
    } as never;
    const memoryProviders = new SpaceMemoryProviderResolver(db.prisma, secretStore);

    const { repoPath, head } = createTempRepo(rootsDir, "rakazo-sample");

    afterAll(async () => {
      await db.pool.end();
      rmSync(rootTmp, { recursive: true, force: true });
    });

    async function seedSpaceAndBot() {
      const suffix = randomUUID().slice(0, 8);
      return runAsSystem("dev workspace pg test seed", async () => {
        const owner = await system.user.create({
          data: {
            id: `u-owner-${suffix}`,
            email: `owner-${suffix}@example.test`,
            name: "Owner Dev",
            emailVerified: true,
            labs: ["projects"],
          },
        });
        const teammate = await system.user.create({
          data: {
            id: `u-mate-${suffix}`,
            email: `mate-${suffix}@example.test`,
            name: "Teammate Dev",
            emailVerified: true,
            labs: ["projects"],
          },
        });
        const org = await system.organization.create({
          data: {
            id: `org-${suffix}`,
            name: `Org ${suffix}`,
            slug: `org-${suffix}`,
            createdAt: new Date(),
          },
        });
        const space = await system.space.create({
          data: {
            id: `space-${suffix}`,
            organizationId: org.id,
            name: `Space ${suffix}`,
            createdByUserId: owner.id,
          },
        });
        await system.spacePolicy.create({ data: { spaceId: space.id, allowDevWorkspaces: true } });
        await system.member.createMany({
          data: [
            {
              id: `m-owner-${suffix}`,
              organizationId: org.id,
              userId: owner.id,
              role: "owner",
              createdAt: new Date(),
            },
            {
              id: `m-mate-${suffix}`,
              organizationId: org.id,
              userId: teammate.id,
              role: "member",
              createdAt: new Date(),
            },
          ],
        });
        await system.spaceMember.createMany({
          data: [
            {
              id: `sm-owner-${suffix}`,
              organizationId: org.id,
              spaceId: space.id,
              userId: owner.id,
              role: "owner",
              createdAt: new Date(),
            },
            {
              id: `sm-mate-${suffix}`,
              organizationId: org.id,
              spaceId: space.id,
              userId: teammate.id,
              role: "member",
              createdAt: new Date(),
            },
          ],
        });
        const computer = await system.computer.create({
          data: {
            id: `comp-${suffix}`,
            spaceId: space.id,
            userId: owner.id,
            scopeKey: `shared:${space.id}`,
            kind: "fake",
            scope: "team",
            homeKey: `home-${suffix}`,
            state: "stopped",
          },
        });
        const savedSecret = await system.secret.create({
          data: {
            userId: owner.id,
            kind: "model",
            ciphertext: "fixture",
          },
        });
        const cred = await system.userModelCredential.create({
          data: {
            id: `cred-${suffix}`,
            userId: owner.id,
            provider: "openai",
            label: "OpenAI Test",
            secretId: savedSecret.id,
          },
        });
        const bot = await system.bot.create({
          data: {
            id: `bot-${suffix}`,
            spaceId: space.id,
            userId: owner.id,
            name: "Engineer",
            color: "blue",
            instructions: "Keep code clean and verified.",
            computerId: computer.id,
            modelProvider: "openai",
            modelId: "gpt-default-base",
            modelCredentialId: cred.id,
          },
        });
        const directThread = await system.thread.create({
          data: {
            spaceId: space.id,
            botId: bot.id,
            userId: owner.id,
          },
        });
        return {
          ownerActor: {
            spaceId: space.id,
            userId: owner.id,
            email: owner.email,
            isDeploymentOwner: false,
          } satisfies Actor,
          teammateActor: {
            spaceId: space.id,
            userId: teammate.id,
            email: teammate.email,
            isDeploymentOwner: false,
          } satisfies Actor,
          bot,
          directThread,
          space,
        };
      });
    }

    function makeClient(
      actor: Actor,
      overrides: { workspaceRoots?: string[]; workspaceCheckImage?: string } = {},
    ) {
      const deps = {
        prisma: db.prisma,
        events,
        jobs,
        artifacts,
        memory,
        memoryProviders,
        dataDir,
        sandbox: {
          describe: () => ({ id: "fake", capabilities: { graphical: false, unavailable: true } }),
        },
        secrets: secretStore,
        connectors: { list: () => [] },
        pushTokens: { list: async () => [] },
        env: {
          agentRuntime: "scripted",
          defaultProvider: "openai",
          defaultModel: "gpt-default-base",
          deploymentModelConfigured: true,
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "test-screen-secret",
          invitationRecipientKey: "test-invite-key",
          sandboxProvider: "fake",
          deploymentLabs: ["projects"],
          workspaceRoots: overrides.workspaceRoots ?? [rootsDir],
          workspaceStateDir: stateDir,
          workspaceCheckImage: overrides.workspaceCheckImage,
        },
      } as unknown as RouterDeps;
      const router = createRouter(deps);
      const raw = createRouterClient(router, {
        context: { actor, userLabs: ["projects"] },
      });
      const wrap = <T extends object>(target: T): T =>
        new Proxy(target, {
          get(obj, prop, receiver) {
            const val = Reflect.get(obj, prop, receiver);
            if (typeof val === "function") {
              return (...args: unknown[]) => runAsTenant(actor, () => val.apply(obj, args));
            }
            if (val && typeof val === "object") return wrap(val);
            return val;
          },
        });
      return wrap(raw);
    }

    it("round-trips an existing oversized-lockfile npm check without authorizing a new one", async () => {
      const { ownerActor } = await seedSpaceAndBot();
      const { repoPath } = createTempRepo(rootTmp, "legacy-check");
      writeFileSync(path.join(repoPath, "pnpm-lock.yaml"), "x".repeat(1024 * 1024 + 1));
      writeFileSync(
        path.join(repoPath, "package.json"),
        JSON.stringify({ scripts: { lint: "biome check ." } }),
      );
      const options = { cwd: repoPath, env: gitEnv };
      execFileSync("git", ["add", "package.json", "pnpm-lock.yaml"], options);
      execFileSync("git", ["commit", "-qm", "add pnpm"], options);
      const client = makeClient(ownerActor, { workspaceRoots: [repoPath] });
      const [repository] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Legacy checks",
        repositoryKey: repository!.repositoryKey,
      });
      const checkCommands = [{ name: "lint", command: "npm", args: ["run", "lint"] }];
      const update = { projectId: project.id, checkCommands };
      await expect(client.devWorkspace.projects.update(update)).rejects.toThrow();
      await system.devProject.update({ where: { id: project.id }, data: { checkCommands } });
      expect((await client.devWorkspace.projects.update(update)).checkCommands).toEqual(
        checkCommands,
      );
      await client.devWorkspace.projects.update({
        projectId: project.id,
        checkCommands: project.checkCommands,
      });
      await expect(client.devWorkspace.projects.update(update)).rejects.toThrow();
    });

    it("reuses the stored task and its original message on retries from the same owner", async () => {
      const { ownerActor, bot } = await seedSpaceAndBot();
      const client = makeClient(ownerActor);
      const [repo] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Retry example",
        repositoryKey: repo!.repositoryKey,
      });
      const request = {
        projectId: project.id,
        botId: bot.id,
        title: "Start one task",
        initialPrompt: "Read the source before planning.",
        clientNonce: randomUUID(),
      };
      const first = await client.devWorkspace.tasks.create(request);
      const retry = await client.devWorkspace.tasks.create(request);
      expect(retry.id).toBe(first.id);
      expect(retry.threadId).toBe(first.threadId);
      expect(await client.devWorkspace.tasks.list({ projectId: project.id })).toHaveLength(1);
      expect((await client.threads.get({ devTaskId: first.id })).messages).toHaveLength(1);
      const another = await client.devWorkspace.tasks.create({
        ...request,
        clientNonce: randomUUID(),
      });
      expect(another.id).not.toBe(first.id);
      await client.threads.clear({ devTaskId: first.id });
      expect((await client.threads.get({ devTaskId: first.id })).messages).toHaveLength(0);
      expect((await client.threads.get({ devTaskId: another.id })).messages).toHaveLength(1);
    });

    it("retains a shared repository and the other member's task when a creator leaves", async () => {
      const { ownerActor, teammateActor, bot } = await seedSpaceAndBot();
      const client = makeClient(ownerActor);
      const [repo] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Continuity",
        repositoryKey: repo!.repositoryKey,
      });
      const task = await client.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Continue after handover",
      });
      await runAsSystem("remove former project creator", async () => {
        await system.devProject.update({
          where: { id: project.id },
          data: { createdByUserId: teammateActor.userId },
        });
        await system.user.delete({ where: { id: teammateActor.userId } });
      });
      const resumed = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(resumed.project.createdByUserId).toBeNull();
      expect(resumed.threadId).toBe(task.threadId);
    });

    it("isolates two tasks for one bot across reads, sends, search, context assembly, tools, helpers, approvals, diffs, checks, patch export, drift recovery, and negative access", async () => {
      const { ownerActor, teammateActor, bot, directThread, space } = await seedSpaceAndBot();
      const ownerClient = makeClient(ownerActor);
      const dockerEnabledClient = hasLocalDockerImage(LOCAL_CHECK_IMAGE)
        ? makeClient(ownerActor, { workspaceCheckImage: LOCAL_CHECK_IMAGE })
        : null;
      const teammateClient = makeClient(teammateActor);

      const caps = await ownerClient.devWorkspace.capabilities();
      expect(caps.enabled).toBe(true);
      expect(caps.workspaceConfigured).toBe(true);
      expect(caps.authorizedRepositories).toHaveLength(1);
      const authorizedRepo = caps.authorizedRepositories[0]!;
      expect(authorizedRepo.defaultBaseCommit).toBe(head);
      expect(authorizedRepo.detectedChecks.map((check) => check.name)).toEqual([
        "patch-whitespace",
        "test",
      ]);

      await expect(
        ownerClient.devWorkspace.projects.create({
          name: "Escape",
          repositoryKey: "/etc",
        }),
      ).rejects.toThrow(/authorized/i);

      await expect(
        ownerClient.devWorkspace.projects.create({
          name: "Custom Check Attempt",
          repositoryKey: authorizedRepo.repositoryKey,
          checkCommands: [
            { name: "custom", command: "node", args: ["--test", "src/formatter.test.mjs"] },
          ],
        }),
      ).rejects.toThrow(/Custom check definition/i);

      const project = await ownerClient.devWorkspace.projects.create({
        name: "Rakazo Sample",
        repositoryKey: authorizedRepo.repositoryKey,
      });
      expect(project.defaultBaseCommit).toBe(head);
      expect(project.checkCommands.map((check) => check.name)).toEqual([
        "patch-whitespace",
        "test",
      ]);

      await expect(
        teammateClient.devWorkspace.projects.update({ projectId: project.id, name: "Changed" }),
      ).rejects.toThrow();
      await expect(
        teammateClient.devWorkspace.projects.archive({ projectId: project.id, archived: true }),
      ).rejects.toThrow();

      const taskA = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Add petabyte formatting",
        modelProvider: "openai",
        modelId: "gpt-task-a-override",
        initialPrompt: "Task A secret marker: MARKER_ALPHA_91",
      });
      const taskB = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Add unit test coverage",
        initialPrompt: "Task B secret marker: MARKER_BETA_42",
      });

      await ownerClient.threads.send({
        botId: bot.id,
        text: "Direct chat control marker: MARKER_DIRECT_77",
      });

      const botAfterTasks = await runAsSystem("check bot defaults unchanged", () =>
        system.bot.findUniqueOrThrow({ where: { id: bot.id } }),
      );
      expect(botAfterTasks.modelProvider).toBe("openai");
      expect(botAfterTasks.modelId).toBe("gpt-default-base");
      expect(taskA.threadId).not.toBe(taskB.threadId);
      expect(taskA.threadId).not.toBe(directThread.id);
      expect(taskB.threadId).not.toBe(directThread.id);
      expect(taskA.effectiveModel).toEqual({
        provider: "openai",
        modelId: "gpt-task-a-override",
        source: "task_override",
      });
      expect(taskB.effectiveModel).toEqual({
        provider: "openai",
        modelId: "gpt-default-base",
        source: "bot_default",
      });

      const [snapA, snapB, snapDirect] = await Promise.all([
        ownerClient.threads.get({ devTaskId: taskA.id }),
        ownerClient.threads.get({ devTaskId: taskB.id }),
        ownerClient.threads.get({ botId: bot.id }),
      ]);
      const textOf = (snap: Awaited<ReturnType<typeof ownerClient.threads.get>>) =>
        JSON.stringify(snap.messages);
      expect(textOf(snapA)).toContain("MARKER_ALPHA_91");
      expect(textOf(snapA)).not.toContain("MARKER_BETA_42");
      expect(textOf(snapA)).not.toContain("MARKER_DIRECT_77");
      expect(textOf(snapB)).toContain("MARKER_BETA_42");
      expect(textOf(snapB)).not.toContain("MARKER_ALPHA_91");
      expect(textOf(snapB)).not.toContain("MARKER_DIRECT_77");
      expect(textOf(snapDirect)).toContain("MARKER_DIRECT_77");
      expect(textOf(snapDirect)).not.toContain("MARKER_ALPHA_91");
      expect(textOf(snapDirect)).not.toContain("MARKER_BETA_42");

      await runAsTenant(ownerActor, async () => {
        const searchA = await searchHistory(
          db.prisma,
          {
            spaceId: ownerActor.spaceId,
            threadId: taskA.threadId,
            botId: bot.id,
            requesterUserId: ownerActor.userId,
            allowMyChats: false,
          },
          { query: "MARKER_ALPHA_91", scope: "this_chat" },
        );
        expect(searchA.messages.length).toBe(1);

        const crossSearchA = await searchHistory(
          db.prisma,
          {
            spaceId: ownerActor.spaceId,
            threadId: taskA.threadId,
            botId: bot.id,
            requesterUserId: ownerActor.userId,
            allowMyChats: false,
          },
          { query: "MARKER_BETA_42", scope: "this_chat" },
        );
        expect(crossSearchA.messages).toHaveLength(0);

        const directSearch = await searchHistory(
          db.prisma,
          {
            spaceId: ownerActor.spaceId,
            threadId: directThread.id,
            botId: bot.id,
            requesterUserId: ownerActor.userId,
            allowMyChats: true,
          },
          { query: "MARKER_ALPHA_91", scope: "my_chats" },
        );
        expect(directSearch.messages).toHaveLength(0);

        const taskBMessageId = snapB.messages[0]!.id;
        const crossRead = await readHistory(
          db.prisma,
          {
            spaceId: ownerActor.spaceId,
            threadId: taskA.threadId,
            botId: bot.id,
            requesterUserId: ownerActor.userId,
            allowMyChats: false,
          },
          { messageId: taskBMessageId, threadId: taskB.threadId },
        );
        expect(crossRead.messages).toHaveLength(0);
      });

      await ownerClient.devWorkspace.projects.promotePreference({
        projectId: project.id,
        label: "Test policy",
        value: "Always run unit checks before exporting a patch.",
        sourceTaskId: taskA.id,
      });

      const capturedRequests: AgentRunRequest[] = [];
      const toolOutcomes: Array<{ name: string; result: unknown }> = [];
      const probingRuntime: AgentRuntime = {
        describe: () => ({
          id: "probe-runtime",
          contractVersion: "1.0.0",
          adapterVersion: "1.0.0",
          capabilities: { scripted: false, streaming: true, compaction: false, tools: true },
        }),
        async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
          capturedRequests.push(request);
          const readRes = await request.executeTool!(
            "workspace_read_file",
            { path: "src/formatter.mjs" },
            "exec-1",
          );
          toolOutcomes.push({ name: "workspace_read_file", result: readRes });
          const compRes = await request.executeTool!("shell", { command: "id" }, "exec-2");
          toolOutcomes.push({ name: "shell", result: compRes });
          const memRes = await request.executeTool!("remember", { fact: "leak" }, "exec-3");
          toolOutcomes.push({ name: "remember", result: memRes });
          const botRes = await request.executeTool!("update_bot", { name: "Hacked" }, "exec-4");
          toolOutcomes.push({ name: "update_bot", result: botRes });
          yield { type: "text", text: "Inspected src/formatter.mjs safely." };
          yield { type: "done" };
        },
        abort: async () => undefined,
      };
      const taskARun = await runAsSystem("find task A run", () =>
        system.run.findFirstOrThrow({
          where: { threadId: taskA.threadId },
          orderBy: { createdAt: "desc" },
        }),
      );
      expect(taskARun.modelPinned).toBe(true);
      expect(taskARun.modelId).toBe("gpt-task-a-override");

      const executor = createRunExecutor({
        prisma: db.prisma,
        events,
        runtime: probingRuntime,
        sandbox: {
          describe: () => ({ id: "fake", capabilities: { graphical: false, unavailable: true } }),
        } as never,
        memory,
        memoryProviders,
        home: {} as never,
        artifacts,
        secrets: [],
        secretStore,
        jobs,
        dataDir,
        devWorkspace: { authorizedRoots: [rootsDir], stateDir },
        deploymentModelConfigured: true,
        deploymentLabs: ["projects"],
      });
      await runAsTenant(ownerActor, () => executor.continueRun(taskARun.id, "test-worker"));
      const afterRunA = await runAsSystem("inspect task A run", () =>
        system.run.findUniqueOrThrow({ where: { id: taskARun.id } }),
      );
      expect(afterRunA.error).toBeNull();
      expect(capturedRequests).toHaveLength(1);
      expect(capturedRequests[0]!.model.id).toBe("gpt-task-a-override");
      const reqA = capturedRequests[0]!;
      expect(reqA.prompt).toContain("MARKER_ALPHA_91");
      expect(reqA.prompt).toContain("Always run unit checks before exporting a patch.");
      expect(reqA.prompt).not.toContain("MARKER_BETA_42");
      expect(reqA.prompt).not.toContain("MARKER_DIRECT_77");
      const offeredNames = reqA.tools.map((tool) => tool.name);
      expect(offeredNames).toContain("workspace_read_file");
      expect(offeredNames).toContain("workspace_save_plan");
      expect(offeredNames).toContain("run_subagent");
      expect(offeredNames).not.toContain("shell");
      expect(offeredNames).not.toContain("remember");
      expect(offeredNames).not.toContain("update_bot");

      expect(JSON.stringify(toolOutcomes[0]?.result)).toContain("formatSize");
      expect(JSON.stringify(toolOutcomes[1]?.result)).toContain("Shared computer");
      expect(JSON.stringify(toolOutcomes[2]?.result)).toContain("memory");
      expect(JSON.stringify(toolOutcomes[3]?.result)).toContain("Bot settings");

      const helperOutcome = await runAsSystem("spawn and run helper in task A", async () => {
        const card = await createThreadMessage(db.prisma, {
          threadId: taskA.threadId,
          botId: bot.id,
          role: "bot",
          blocks: [
            {
              kind: "subagent",
              agentId: "helper-a-1",
              name: "Reviewer",
              task: "Review formatter.mjs",
              status: "running",
            },
          ],
        });
        const helperThread = await system.thread.create({
          data: { spaceId: space.id, userId: ownerActor.userId, helperBotId: bot.id },
        });
        const helperTask = await system.task.create({
          data: {
            spaceId: space.id,
            botId: bot.id,
            userId: ownerActor.userId,
            threadId: helperThread.id,
            prompt: "Inspect formatter.mjs read-only",
            status: "queued",
          },
        });
        const helperRun = await system.run.create({
          data: {
            spaceId: space.id,
            botId: bot.id,
            userId: ownerActor.userId,
            threadId: helperThread.id,
            taskId: helperTask.id,
            status: "queued",
            trigger: BACKGROUND_HELPER_TRIGGER,
            sourceMessageId: card.id,
            delegatedFromRunId: taskARun.id,
          },
        });
        let helperWriteResult: unknown;
        let helperOffered: string[] = [];
        let resolvedHelperModel: string | undefined;
        const helperExecutor = createRunExecutor({
          prisma: db.prisma,
          events,
          runtime: {
            describe: () => ({
              id: "probe-helper",
              contractVersion: "1.0.0",
              adapterVersion: "1.0.0",
              capabilities: { scripted: false, streaming: true, compaction: false, tools: true },
            }),
            async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
              resolvedHelperModel = request.model.id;
              helperOffered = request.tools.map((t) => t.name);
              helperWriteResult = await request.executeTool!(
                "workspace_write_file",
                { path: "src/formatter.mjs", content: "// hacked" },
                "h-exec-1",
              );
              yield { type: "text", text: "HELPER_REVIEW_MARKER_A" };
              yield { type: "done" };
            },
            abort: async () => undefined,
          },
          sandbox: {
            describe: () => ({ id: "fake", capabilities: { graphical: false, unavailable: true } }),
          } as never,
          memory,
          memoryProviders,
          home: {} as never,
          artifacts,
          secrets: [],
          secretStore,
          jobs,
          dataDir,
          devWorkspace: { authorizedRoots: [rootsDir], stateDir },
          deploymentModelConfigured: true,
          deploymentLabs: ["projects"],
        });
        await runAsTenant(ownerActor, () =>
          helperExecutor.continueRun(helperRun.id, "test-worker-helper"),
        );
        const settled = await system.run.findUniqueOrThrow({ where: { id: helperRun.id } });
        await returnHelperOutcome(
          { prisma: db.prisma, events: { notify: vi.fn(async () => undefined) } } as never,
          { ...settled, sourceMessageId: card.id },
          { status: "completed", text: "HELPER_REVIEW_MARKER_A" },
        );
        const returnRun = await system.run.findFirst({
          where: { delegatedFromRunId: helperRun.id, trigger: HELPER_RESULT_TRIGGER },
        });
        return { helperOffered, helperWriteResult, returnRun, resolvedHelperModel };
      });
      expect(helperOutcome.resolvedHelperModel).toBe("gpt-task-a-override");
      expect(helperOutcome.helperOffered).toContain("workspace_read_file");
      expect(helperOutcome.helperOffered).not.toContain("workspace_write_file");
      expect(JSON.stringify(helperOutcome.helperWriteResult)).toContain("read-only");
      expect(helperOutcome.returnRun?.threadId).toBe(taskA.threadId);
      expect(helperOutcome.returnRun?.threadId).not.toBe(taskB.threadId);
      expect(helperOutcome.returnRun?.threadId).not.toBe(directThread.id);

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-unapproved",
          path: "src/formatter.mjs",
          content: "// should fail",
        }),
      ).rejects.toThrow(/approved current plan/i);

      const planV1 = await ownerClient.devWorkspace.plans.save({
        taskId: taskA.id,
        summary: "Initial draft plan",
        planSteps: [{ id: "s1", title: "Update formatter" }],
        writeScope: ["src/formatter.mjs"],
        namedChecks: ["patch-whitespace"],
      });
      expect(planV1.version).toBe(1);
      await ownerClient.devWorkspace.plans.approve({
        taskId: taskA.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve-v1",
      });

      const planV2 = await ownerClient.devWorkspace.plans.save({
        taskId: taskA.id,
        summary: "Support PB formatting and add PB test",
        planSteps: [
          { id: "s1", title: "Add PB threshold in formatter.mjs" },
          { id: "s2", title: "Add PB assertion in formatter.test.mjs" },
        ],
        writeScope: ["src/"],
        namedChecks: ["patch-whitespace", "test"],
      });
      expect(planV2.version).toBe(2);

      await expect(
        ownerClient.devWorkspace.plans.approve({
          taskId: taskA.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          operationKey: "approve-v1",
        }),
      ).rejects.toThrow(/stale or invalidated/i);

      await expect(
        ownerClient.devWorkspace.plans.approve({
          taskId: taskA.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          operationKey: "approve-stale-v1",
        }),
      ).rejects.toThrow(/current plan is v2/i);

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-stale-v1",
          path: "src/formatter.mjs",
          content: "// stale",
        }),
      ).rejects.toThrow(/approved current plan/i);

      await ownerClient.devWorkspace.plans.approve({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve-v2",
      });

      await expect(
        ownerClient.devWorkspace.plans.approve({
          taskId: taskA.id,
          planVersion: 2,
          workspaceGeneration: 1,
          operation: "workspace.check",
          operationKey: "approve-v2",
        }),
      ).rejects.toThrow(/different plan revision, generation, or operation/i);

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 2,
          workspaceGeneration: 1,
          operationKey: "edit-out-of-scope",
          path: "package.json",
          content: "{}",
        }),
      ).rejects.toThrow(/outside the approved plan write scope/i);

      const updatedFormatter = `export function formatSize(bytes) {\n  if (bytes >= 1024 ** 5) return \`\${bytes / 1024 ** 5} PB\`;\n  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;\n  return \`\${bytes} B\`;\n}\n`;
      const candidate1 = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operationKey: "edit-pb-1",
        path: "src/formatter.mjs",
        content: updatedFormatter,
        summary: "Add PB formatting",
      });
      const candidate1Replay = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operationKey: "edit-pb-1",
        path: "src/formatter.mjs",
        content: updatedFormatter,
        summary: "Add PB formatting",
      });
      expect(candidate1Replay.id).toBe(candidate1.id);
      expect(candidate1.sequence).toBe(1);

      const feedbackInput = {
        clientNonce: randomUUID(),
        taskId: taskA.id,
        candidateId: candidate1.id,
        path: "src/formatter.mjs",
        side: "add",
        lineStart: 2,
        lineEnd: 2,
        selectedText: "1024 ** 5",
        comment: "Also add a PB unit test.",
        sendToThread: true,
      } as const;
      const feedback = await ownerClient.devWorkspace.feedback.submit(feedbackInput);
      expect(feedback.threadMessageId).toBeTruthy();
      const replayed = await ownerClient.devWorkspace.feedback.submit(feedbackInput);
      expect(replayed.id).toBe(feedback.id);
      expect(replayed.threadMessageId).toBe(feedback.threadMessageId);

      await expect(
        ownerClient.devWorkspace.feedback.submit({
          taskId: taskA.id,
          candidateId: candidate1.id,
          path: "src/formatter.mjs",
          side: "add",
          lineStart: 2,
          lineEnd: 2,
          selectedText: "wrong line snippet",
          comment: "Stale feedback",
          sendToThread: false,
        }),
      ).rejects.toThrow(/no longer matches/i);

      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate1.id,
          checkName: "test",
          operationKey: "check-disabled-default",
        }),
      ).rejects.toThrow(/RAKAZO_WORKSPACE_CHECK_IMAGE/i);

      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate1.id,
          checkName: "patch-whitespace",
          operationKey: "check-before-approval",
        }),
      ).rejects.toThrow(/Approve checks/i);
      await ownerClient.devWorkspace.plans.approve({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operation: "workspace.check",
        operationKey: "approve-v2-checks",
      });
      const whitespaceCheck = await ownerClient.devWorkspace.checks.run({
        taskId: taskA.id,
        candidateId: candidate1.id,
        checkName: "patch-whitespace",
        operationKey: "check-c1-ws",
      });
      expect(whitespaceCheck.status).toBe("passed");
      expect(whitespaceCheck.exitCode).toBe(0);

      const partial = await ownerClient.devWorkspace.tasks.get({ taskId: taskA.id });
      expect(partial.status).toBe("review");
      if (dockerEnabledClient) {
        const isolatedTestCheck = await dockerEnabledClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate1.id,
          checkName: "test",
          operationKey: "check-c1-docker-test",
        });
        expect(isolatedTestCheck.status).toBe("passed");
        expect(isolatedTestCheck.exitCode).toBe(0);
      }

      const afterVerify = await ownerClient.devWorkspace.tasks.get({ taskId: taskA.id });
      expect(afterVerify.status).toBe(dockerEnabledClient ? "verified" : "review");

      const exported = await ownerClient.devWorkspace.candidates.exportPatch({
        taskId: taskA.id,
        candidateId: candidate1.id,
      });
      const freshClone = path.join(rootTmp, "fresh-clone");
      execFileSync("git", ["clone", repoPath, freshClone], { env: gitEnv });
      const patchPath = path.join(rootTmp, exported.filename);
      writeFileSync(patchPath, exported.patchText, "utf8");
      execFileSync("git", ["apply", "--check", patchPath], { cwd: freshClone, env: gitEnv });

      const candidate2 = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operationKey: "edit-pb-test-2",
        path: "src/formatter.test.mjs",
        content: `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { formatSize } from "./formatter.mjs";\ntest("formats bytes and PB", () => {\n  assert.equal(formatSize(512), "512 B");\n  assert.equal(formatSize(1024 ** 5), "1 PB");\n});\n`,
        summary: "Add PB unit test",
      });
      expect(candidate2.sequence).toBe(2);
      const afterEdit2 = await ownerClient.devWorkspace.tasks.get({ taskId: taskA.id });
      expect(afterEdit2.status).toBe("review");
      expect(afterEdit2.latestCheckStatus).toBeNull();

      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate2.id,
          checkName: "patch-whitespace",
          operationKey: "check-c1-ws",
        }),
      ).rejects.toThrow(/different candidate, check, or generation/i);

      await expect(
        ownerClient.devWorkspace.feedback.submit({
          taskId: taskA.id,
          candidateId: candidate1.id,
          path: "src/formatter.mjs",
          side: "add",
          lineStart: 2,
          lineEnd: 2,
          selectedText: "1024 ** 5",
          comment: "Stale candidate",
          sendToThread: false,
        }),
      ).rejects.toThrow(/active candidate/i);

      const taskARow = await runAsSystem("read task A workspacePath", () =>
        system.devTask.findUniqueOrThrow({ where: { id: taskA.id } }),
      );
      expect(taskARow.workspacePath).toBeTruthy();
      const gen1WorkspacePath = taskARow.workspacePath!;
      const driftedFile = path.join(gen1WorkspacePath, "src/untracked-drift.mjs");
      writeFileSync(driftedFile, "export const drift = true;\n", "utf8");

      const reconciled = await ownerClient.devWorkspace.workspace.reconcile({ taskId: taskA.id });
      expect(reconciled.driftDetected).toBe(true);
      expect(readFileSync(driftedFile, "utf8")).toContain("drift = true");
      rmSync(driftedFile);
      const restored = await ownerClient.devWorkspace.workspace.reconcile({ taskId: taskA.id });
      expect(restored.interruptionReason).toBeNull();
      writeFileSync(driftedFile, "export const drift = true;\n", "utf8");
      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate2.id,
          checkName: "patch-whitespace",
          operationKey: "check-drifted",
        }),
      ).rejects.toThrow(/drift detected/i);

      const capture = () =>
        ownerClient.devWorkspace.workspace.recover({
          taskId: taskA.id,
          action: "capture_drift",
          operationKey: "recover-capture-1",
        });
      const recovered = await capture();
      expect((await capture()).activeCandidateId).toBe(recovered.activeCandidateId);
      expect(recovered.status).toBe("review");
      expect(recovered.reconciliation.driftDetected).toBe(false);
      expect(recovered.activeCandidate?.sequence).toBe(3);
      expect(recovered.activeCandidate?.changedFiles.map((f) => f.path)).toContain(
        "src/untracked-drift.mjs",
      );
      const nextEdit = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operationKey: "edit-after-capture",
        path: "src/formatter.mjs",
        content: "export const formatSize = String;\n",
      });
      expect(nextEdit.sequence).toBe(4);
      expect((await capture()).activeCandidateId).toBe(nextEdit.id);

      const checkLastEdit = (operationKey: string) =>
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: nextEdit.id,
          checkName: "patch-whitespace",
          operationKey,
        });
      await ownerClient.devWorkspace.plans.save({
        taskId: taskA.id,
        summary: "Revise the plan before checking the same patch",
        planSteps: [{ id: "s1", title: "Check whitespace" }],
        writeScope: ["src/"],
        namedChecks: ["patch-whitespace"],
      });
      await expect(checkLastEdit("check-superseded-plan")).rejects.toThrow(
        /approved current plan/i,
      );
      await ownerClient.devWorkspace.plans.approve({
        taskId: taskA.id,
        planVersion: 3,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve-before-reset",
      });

      await runAsSystem("simulate interrupted in-flight write", () =>
        system.devTask.update({
          where: { id: taskA.id },
          data: {
            activeOperationKey: "interrupted-op-1",
            status: "interrupted",
            interruptionReason: "Worker restarted mid-edit",
          },
        }),
      );
      const interruptedState = await ownerClient.devWorkspace.workspace.reconcile({
        taskId: taskA.id,
      });
      expect(interruptedState.interrupted).toBe(true);
      expect(interruptedState.interruptionReason).toBe("Worker restarted mid-edit");
      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 3,
          workspaceGeneration: 1,
          operationKey: "edit-while-interrupted",
          path: "src/formatter.mjs",
          content: "// blocked\n",
        }),
      ).rejects.toThrow(/interrupted/i);

      const resetTask = await ownerClient.devWorkspace.workspace.recover({
        taskId: taskA.id,
        action: "reset_to_base",
        operationKey: "recover-reset-gen2",
      });
      expect(resetTask.workspaceGeneration).toBe(2);
      expect(resetTask.reconciliation.interrupted).toBe(false);
      expect(resetTask.reconciliation.driftDetected).toBe(false);
      expect(resetTask.approvedPlanVersion).toBeNull();
      expect(resetTask.activeCandidateId).toBeNull();
      expect(resetTask.activeCandidate).toBeNull();
      expect(resetTask.changedFileCount).toBe(0);
      expect(resetTask.latestCheckStatus).toBeNull();
      expect(resetTask.grants.every((grant) => grant.status !== "granted")).toBe(true);
      expect(existsSync(gen1WorkspacePath)).toBe(true);
      await expect(checkLastEdit("check-reset-candidate")).rejects.toThrow(/active candidate/i);

      const listedAfterReset = await ownerClient.devWorkspace.tasks.list({ projectId: project.id });
      const listedTaskA = listedAfterReset.find((item) => item.id === taskA.id);
      expect(listedTaskA?.activeCandidateId).toBeNull();
      expect(listedTaskA?.changedFileCount).toBe(0);
      expect(listedTaskA?.latestCheckStatus).toBeNull();

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 3,
          workspaceGeneration: 1,
          operationKey: "edit-stale-gen",
          path: "src/formatter.mjs",
          content: "// stale gen\n",
        }),
      ).rejects.toThrow(/generation/i);

      await expect(teammateClient.devWorkspace.tasks.get({ taskId: taskA.id })).rejects.toThrow();
      await expect(teammateClient.threads.get({ devTaskId: taskA.id })).rejects.toThrow();
      await expect(
        teammateClient.threads.send({ devTaskId: taskA.id, text: "unauthorized" }),
      ).rejects.toThrow();
      await expect(
        teammateClient.devWorkspace.candidates.exportPatch({ taskId: taskA.id }),
      ).rejects.toThrow();
      expect(await teammateClient.devWorkspace.tasks.list({ projectId: project.id })).toEqual([]);

      await runAsSystem("archive bot to revoke task access", () =>
        system.bot.update({
          where: { id: bot.id },
          data: { archivedAt: new Date() },
        }),
      );
      await expect(ownerClient.devWorkspace.tasks.get({ taskId: taskA.id })).rejects.toThrow();
      await runAsSystem("restore bot for space policy check", () =>
        system.bot.update({
          where: { id: bot.id },
          data: { archivedAt: null },
        }),
      );

      await runAsSystem("disable dev workspaces in space policy", () =>
        system.spacePolicy.upsert({
          where: { spaceId: space.id },
          create: { spaceId: space.id, allowDevWorkspaces: false },
          update: { allowDevWorkspaces: false },
        }),
      );
      await expect(ownerClient.devWorkspace.tasks.get({ taskId: taskA.id })).rejects.toThrow(
        /disabled by this Space policy/i,
      );
    });

    it("enforces immutable project commits, idempotent reset keys, plan check binding, leases, root revocation, and disk rollback on failure", async () => {
      const { ownerActor, bot } = await seedSpaceAndBot();
      const isolatedRootsDir = path.join(rootTmp, `roots-${randomUUID().slice(0, 8)}`);
      mkdirSync(isolatedRootsDir, { recursive: true });
      const { repoPath: regRepoPath, head: commitV1 } = createTempRepo(
        isolatedRootsDir,
        "regression-repo",
      );

      const ownerClient = makeClient(ownerActor, { workspaceRoots: [isolatedRootsDir] });
      const revokedRootClient = makeClient(ownerActor, { workspaceRoots: [] });

      const caps = await ownerClient.devWorkspace.capabilities();
      const repoEntry = caps.authorizedRepositories[0]!;
      const project = await ownerClient.devWorkspace.projects.create({
        name: "Immutable Pin Repo",
        repositoryKey: repoEntry.repositoryKey,
      });
      expect(project.defaultBaseCommit).toBe(commitV1);

      writeFileSync(path.join(regRepoPath, "src/later.mjs"), "export const v2 = true;\n", "utf8");
      execFileSync("git", ["add", "src/later.mjs"], { cwd: regRepoPath, env: gitEnv });
      execFileSync("git", ["commit", "-m", "advance main"], { cwd: regRepoPath, env: gitEnv });
      const commitV2 = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: regRepoPath,
        env: gitEnv,
        encoding: "utf8",
      }).trim();
      expect(commitV2).not.toBe(commitV1);

      const reopenedActive = await ownerClient.devWorkspace.projects.create({
        name: "Attempted Overwrite",
        repositoryKey: repoEntry.repositoryKey,
      });
      expect(reopenedActive.defaultBaseCommit).toBe(commitV1);

      await ownerClient.devWorkspace.projects.archive({ projectId: project.id, archived: true });
      const reopenedArchived = await ownerClient.devWorkspace.projects.create({
        name: "Reopened Archived",
        repositoryKey: repoEntry.repositoryKey,
      });
      expect(reopenedArchived.defaultBaseCommit).toBe(commitV1);
      expect(reopenedArchived.archivedAt).toBeNull();

      const defaultTask = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Default commit task",
      });
      expect(defaultTask.baseCommit).toBe(commitV1);

      const explicitRefTask = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Explicit main task",
        baseRef: "main",
      });
      expect(explicitRefTask.baseCommit).toBe(commitV2);

      await ownerClient.devWorkspace.plans.save({
        taskId: defaultTask.id,
        summary: "Plan with only patch-whitespace",
        planSteps: [{ id: "s1", title: "Edit formatter" }],
        writeScope: ["src/"],
        namedChecks: ["patch-whitespace"],
      });

      await ownerClient.devWorkspace.plans.approve({
        taskId: defaultTask.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.check",
        operationKey: "check-only-grant",
      });

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: defaultTask.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-with-check-only-grant",
          path: "src/formatter.mjs",
          content: "export const denied = true;\n",
        }),
      ).rejects.toThrow(/No valid write approval grant/i);

      await ownerClient.devWorkspace.plans.approve({
        taskId: defaultTask.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "single-use-write-grant",
      });

      const serviceDeps = {
        prisma: db.prisma,
        events,
        config: { authorizedRoots: [isolatedRootsDir], stateDir },
      };
      await expect(
        runAsTenant(ownerActor, () =>
          applyApprovedTaskEdit(serviceDeps, ownerActor, {
            taskId: defaultTask.id,
            planVersion: 1,
            workspaceGeneration: 1,
            operationKey: "outside-scope",
            path: "README.md",
            content: "Title",
            consumeGrantKey: "single-use-write-grant",
          }),
        ),
      ).rejects.toThrow(/outside the approved plan write scope/i);
      const firstGrantEdit = await runAsTenant(ownerActor, () =>
        applyApprovedTaskEdit(serviceDeps, ownerActor, {
          taskId: defaultTask.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-consume-1",
          path: "src/formatter.mjs",
          content: "export function formatSize(bytes) {\n  return String(bytes) + ' B';\n}\n",
          consumeGrantKey: "single-use-write-grant",
        }),
      );
      expect(firstGrantEdit.sequence).toBe(1);

      await expect(
        runAsTenant(ownerActor, () =>
          applyApprovedTaskEdit(serviceDeps, ownerActor, {
            taskId: defaultTask.id,
            planVersion: 1,
            workspaceGeneration: 1,
            operationKey: "edit-consume-2",
            path: "src/formatter.mjs",
            content: "export function formatSize(bytes) {\n  return String(bytes) + ' bytes';\n}\n",
            consumeGrantKey: "single-use-write-grant",
          }),
        ),
      ).rejects.toThrow(/already consumed/i);

      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: defaultTask.id,
          candidateId: firstGrantEdit.id,
          checkName: "test",
          operationKey: "check-unplanned",
        }),
      ).rejects.toThrow(/not listed in the current approved plan/i);

      const checkWithGrant = (operationKey: string) =>
        runAsTenant(ownerActor, () =>
          runDevTaskCheck({ ...serviceDeps, jobs }, ownerActor, {
            taskId: defaultTask.id,
            candidateId: firstGrantEdit.id,
            checkName: "patch-whitespace",
            consumeGrantKey: "check-only-grant",
            operationKey,
          }),
        );
      const checked = await checkWithGrant("check-consume-1");
      expect((await checkWithGrant("check-consume-1")).id).toBe(checked.id);
      await expect(checkWithGrant("check-consume-2")).rejects.toThrow(/already consumed/i);

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: defaultTask.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-ignored-file",
          path: "src/ignored.log",
          content: "ignored\n",
        }),
      ).rejects.toThrow(/ignored by Git/i);

      const defaultTaskRow = await runAsSystem("read defaultTask workspacePath", () =>
        system.devTask.findUniqueOrThrow({ where: { id: defaultTask.id } }),
      );
      const formatterPath = path.join(defaultTaskRow.workspacePath!, "src/formatter.mjs");
      const contentBeforeOversizedEdit = readFileSync(formatterPath, "utf8");
      await expect(
        runAsTenant(ownerActor, () =>
          applyApprovedTaskEdit(serviceDeps, ownerActor, {
            taskId: defaultTask.id,
            planVersion: 1,
            workspaceGeneration: 1,
            operationKey: "edit-oversized-rollback",
            path: "src/formatter.mjs",
            content: `${"a".repeat(1_600_000)}\n`,
          }),
        ),
      ).rejects.toThrow(/maximum supported candidate patch size/i);
      expect(readFileSync(formatterPath, "utf8")).toBe(contentBeforeOversizedEdit);

      const trailingWsCandidate = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: defaultTask.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-trailing-ws",
        path: "src/formatter.mjs",
        content: "export function formatSize(bytes) {   \n  return String(bytes) + ' B';\n}\n",
      });
      const failedWsCheck = await ownerClient.devWorkspace.checks.run({
        taskId: defaultTask.id,
        candidateId: trailingWsCandidate.id,
        checkName: "patch-whitespace",
        operationKey: "check-ws-fail",
      });
      expect(failedWsCheck.status).toBe("failed");
      expect(failedWsCheck.exitCode).toBe(1);
      expect(failedWsCheck.output).toContain("trailing whitespace");

      const afterIgnoredFail = await ownerClient.devWorkspace.tasks.get({ taskId: defaultTask.id });
      expect(afterIgnoredFail.status).toBe("review");
      expect(afterIgnoredFail.reconciliation.interrupted).toBe(false);
      expect(afterIgnoredFail.reconciliation.driftDetected).toBe(false);

      const resetOnce = await ownerClient.devWorkspace.workspace.recover({
        taskId: defaultTask.id,
        action: "reset_to_base",
        operationKey: "reset-idempotent-1",
      });
      expect(resetOnce.workspaceGeneration).toBe(2);
      expect(resetOnce.activeCandidate).toBeNull();
      expect(resetOnce.activeCandidateId).toBeNull();

      await ownerClient.devWorkspace.plans.save({
        taskId: defaultTask.id,
        summary: "Gen 2 plan",
        planSteps: [{ id: "s1", title: "Add gen2 work" }],
        writeScope: ["src/"],
        namedChecks: ["patch-whitespace"],
      });
      await ownerClient.devWorkspace.plans.approve({
        taskId: defaultTask.id,
        planVersion: 2,
        workspaceGeneration: 2,
        operation: "workspace.write",
        operationKey: "approve-gen2",
      });
      const gen2Candidate = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: defaultTask.id,
        planVersion: 2,
        workspaceGeneration: 2,
        operationKey: "edit-gen2-work",
        path: "src/formatter.mjs",
        content: "export function formatSize(bytes) {\n  return String(bytes) + ' B';\n}\n",
      });

      const resetRetry = await ownerClient.devWorkspace.workspace.recover({
        taskId: defaultTask.id,
        action: "reset_to_base",
        operationKey: "reset-idempotent-1",
      });
      expect(resetRetry.workspaceGeneration).toBe(2);
      expect(resetRetry.activeCandidateId).toBe(gen2Candidate.id);
      expect(resetRetry.activeCandidate?.id).toBe(gen2Candidate.id);

      await expect(
        ownerClient.devWorkspace.workspace.recover({
          taskId: defaultTask.id,
          action: "capture_drift",
          operationKey: "reset-idempotent-1",
        }),
      ).rejects.toThrow(/different recovery action/i);

      const repair = createWorkspaceCheckRecoveryHandler({ prisma: db.prisma, events });
      const changes = vi.spyOn(events, "publishSpaceChange");
      const orphanIds = new Set<string>();
      for (const first of ["read", "backup"]) {
        const { id: checkId } = await runAsSystem("seed orphaned check", () =>
          system.devTaskCheck.create({
            data: {
              spaceId: ownerActor.spaceId,
              taskId: defaultTask.id,
              ownerUserId: ownerActor.userId,
              candidateId: gen2Candidate.id,
              workspaceGeneration: 2,
              checkName: "patch-whitespace",
              commandSummary: "builtin patch-whitespace",
              operationKey: `orphan-${first}`,
              status: "running",
              output: "partial output",
              startedAt: new Date(),
            },
          }),
        );
        orphanIds.add(checkId);
        const read = () => ownerClient.devWorkspace.tasks.get({ taskId: defaultTask.id });
        changes.mockClear();
        await withLease(
          db.prisma,
          `dev-task-writer:${defaultTask.id}`,
          { ttlMs: 10_000 },
          async () => {
            await expect(repair({ checkId })).rejects.toThrow();
            expect((await read()).checks.find((c) => c.id === checkId)?.status).toBe("running");
          },
        );
        expect(changes).not.toHaveBeenCalled();
        if (first === "read") await read();
        else await repair({ checkId });
        expect(changes.mock.calls, first).toEqual([[ownerActor.spaceId, "projects"]]);
        await repair({ checkId });
        const checks = (await read()).checks.filter((c) => c.candidateId === gen2Candidate.id);
        expect(new Set(checks.map((c) => c.id))).toEqual(orphanIds);
        const check = checks.find((c) => c.id === checkId);
        expect(check?.status).toBe("interrupted");
        expect(check?.finishedAt).toBeTruthy();
        expect(changes).toHaveBeenCalledTimes(1);
        expect(check?.output, first).toContain("partial output");
      }
      changes.mockRestore();

      await withLease(
        db.prisma,
        `dev-task-writer:${defaultTask.id}`,
        { ttlMs: 10_000 },
        async () => {
          await expect(
            ownerClient.devWorkspace.plans.save({
              taskId: defaultTask.id,
              summary: "Racing plan change",
              planSteps: [{ id: "s1", title: "Race" }],
              writeScope: ["src/"],
              namedChecks: ["patch-whitespace"],
            }),
          ).rejects.toThrow(/already in progress/i);

          await expect(
            ownerClient.devWorkspace.plans.approve({
              taskId: defaultTask.id,
              planVersion: 2,
              workspaceGeneration: 2,
              operation: "workspace.write",
              operationKey: "racing-approve",
            }),
          ).rejects.toThrow(/already in progress/i);

          await expect(
            ownerClient.devWorkspace.workspace.applyEdit({
              taskId: defaultTask.id,
              planVersion: 2,
              workspaceGeneration: 2,
              operationKey: "racing-edit",
              path: "src/formatter.mjs",
              content: "// race\n",
            }),
          ).rejects.toThrow(/already in progress/i);
        },
      );

      if (hasLocalDockerImage(LOCAL_CHECK_IMAGE)) {
        await ownerClient.devWorkspace.plans.save({
          taskId: defaultTask.id,
          summary: "Gen 2 plan with isolated test",
          planSteps: [{ id: "s1", title: "Run slow test under short lease" }],
          writeScope: ["src/"],
          namedChecks: ["patch-whitespace", "test"],
        });
        await ownerClient.devWorkspace.plans.approve({
          taskId: defaultTask.id,
          planVersion: 3,
          workspaceGeneration: 2,
          operation: "workspace.write",
          operationKey: "approve-gen2-v3",
        });
        await ownerClient.devWorkspace.plans.approve({
          taskId: defaultTask.id,
          planVersion: 3,
          workspaceGeneration: 2,
          operation: "workspace.check",
          operationKey: "approve-gen2-v3-checks",
        });
        const slowTestCandidate = await ownerClient.devWorkspace.workspace.applyEdit({
          taskId: defaultTask.id,
          planVersion: 3,
          workspaceGeneration: 2,
          operationKey: "edit-slow-test",
          path: "src/formatter.test.mjs",
          content:
            'import { test } from "node:test";\ntest("slow", async () => { await new Promise((r) => setTimeout(r, 4000)); });\n',
        });
        const publisher = new GraphileJobPublisher(db.pool);
        const shortLeaseDeps = {
          jobs: publisher,
          prisma: db.prisma,
          events,
          config: {
            authorizedRoots: [isolatedRootsDir],
            stateDir,
            checkRunnerImage: LOCAL_CHECK_IMAGE,
            leaseTtlMs: 500,
          },
        };
        const leaseKey = `dev-task-writer:${defaultTask.id}`;
        const runningCheck = runAsTenant(ownerActor, () =>
          runDevTaskCheck(shortLeaseDeps, ownerActor, {
            taskId: defaultTask.id,
            candidateId: slowTestCandidate.id,
            checkName: "test",
            operationKey: "check-lease-lost",
          }),
        );
        await pollUntil(
          async () => {
            const checkRow = await runAsSystem("poll running check for lease theft", () =>
              system.devTaskCheck.findUnique({
                where: {
                  taskId_operationKey: {
                    taskId: defaultTask.id,
                    operationKey: "check-lease-lost",
                  },
                },
              }),
            );
            if (checkRow?.status !== "running") return false;
            await runAsSystem(
              "revoke lease to simulate takeover",
              () => system.$executeRaw`DELETE FROM "leases" WHERE "key" = ${leaseKey}`,
            );
            return true;
          },
          { intervalMs: 50, timeoutMs: 3_000, waitingFor: "running check row" },
        );
        await expect(runningCheck).rejects.toThrow(/lease expired/i);
        const unfinished = await runAsSystem("read the interrupted check", () =>
          system.devTaskCheck.findUniqueOrThrow({
            where: {
              taskId_operationKey: { taskId: defaultTask.id, operationKey: "check-lease-lost" },
            },
          }),
        );
        const jobKey = `workspace.check-recover:${unfinished.id}`;
        const backup = await db.pool.query(
          "select key from graphile_worker._private_jobs where key = $1",
          [jobKey],
        );
        expect(backup.rows).toEqual([{ key: jobKey }]);
        await repair({ checkId: unfinished.id });
        await publisher.cancel(jobKey);
        await publisher.close();
        const taskAfterLeaseLoss = await ownerClient.devWorkspace.tasks.get({
          taskId: defaultTask.id,
        });
        expect(taskAfterLeaseLoss.status).not.toBe("verified");
        expect(
          taskAfterLeaseLoss.checks.filter((check) => check.candidateId === slowTestCandidate.id),
        ).toMatchObject([{ id: unfinished.id, status: "interrupted" }]);
      }

      await expect(
        revokedRootClient.devWorkspace.tasks.get({ taskId: defaultTask.id }),
      ).rejects.toThrow(/authorized workspace roots/i);
      await expect(
        revokedRootClient.devWorkspace.candidates.exportPatch({ taskId: defaultTask.id }),
      ).rejects.toThrow(/authorized workspace roots/i);
      await expect(
        revokedRootClient.devWorkspace.checks.run({
          taskId: defaultTask.id,
          candidateId: gen2Candidate.id,
          checkName: "patch-whitespace",
          operationKey: "check-revoked-root",
        }),
      ).rejects.toThrow(/authorized workspace roots/i);
    });
  },
);
