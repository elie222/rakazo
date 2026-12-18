import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import type {
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
  NotificationProvider,
} from "@rakazo/adapter-kit";
import {
  createArtifactStore,
  createRunExecutor,
  InMemoryJobQueue,
  returnHelperOutcome,
  SpaceMemoryProviderResolver,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  readAccountExport,
  readHistory,
  runAsSystem,
  runAsTenant,
  searchHistory,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

function createTempRepo(parentDir: string, name: string) {
  const repoPath = path.join(parentDir, name);
  mkdirSync(path.join(repoPath, "src"), { recursive: true });
  writeFileSync(
    path.join(repoPath, "package.json"),
    JSON.stringify({
      name,
      scripts: { test: "node --test src/math.test.mjs" },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/math.mjs"),
    "export function double(value) {\n  return value * 2;\n}\n",
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/math.test.mjs"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { double } from "./math.mjs";\ntest("doubles", () => assert.equal(double(3), 6));\n',
    "utf8",
  );
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Privacy Test",
    GIT_AUTHOR_EMAIL: "privacy@example.test",
    GIT_COMMITTER_NAME: "Privacy Test",
    GIT_COMMITTER_EMAIL: "privacy@example.test",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath, env: gitEnv });
  execFileSync("git", ["add", "."], { cwd: repoPath, env: gitEnv });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoPath, env: gitEnv });
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  }).trim();
  return { repoPath, head };
}

describePostgres(
  "dev task owner-scoped privacy, RLS, tools, skills, and helpers (PostgreSQL)",
  () => {
    const rootTmp = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-task-privacy-pg-"));
    const rootsDir = path.join(rootTmp, "roots");
    const stateDir = path.join(rootTmp, "state");
    const dataDir = path.join(rootTmp, "data");
    mkdirSync(rootsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const ownerDb = createDb(migrationUrl!);
    const appDb = createDb(runtimeUrl!, { poolMax: 4 });
    const system = asSystem(ownerDb.prisma);
    const db = appDb.prisma;
    const events = createThreadEvents(db);
    const jobs = new InMemoryJobQueue();
    const artifacts = createArtifactStore(dataDir, db, {});
    const memory = new MarkdownMemoryStore(db);
    const secretStore = {
      load: async () => "test-offline-openai-key",
      put: async () => ({ ref: "fixture" }),
      delete: async () => undefined,
      isRemote: () => false,
      redact: (value: string) => value,
    } as never;
    const memoryProviders = new SpaceMemoryProviderResolver(db, secretStore);

    createTempRepo(rootsDir, "privacy-repo");

    const createdSpaceIds: string[] = [];
    const createdUserIds: string[] = [];
    const createdOrgIds: string[] = [];

    afterAll(async () => {
      await system.space.deleteMany({ where: { id: { in: createdSpaceIds } } });
      await system.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await system.organization.deleteMany({ where: { id: { in: createdOrgIds } } });
      await ownerDb.prisma.$disconnect();
      await ownerDb.pool.end();
      await appDb.prisma.$disconnect();
      await appDb.pool.end();
      rmSync(rootTmp, { recursive: true, force: true });
    });

    async function seedFixture(options: { conversationMode?: "shared" | "private" } = {}) {
      const suffix = randomUUID().slice(0, 8);
      const owner = await system.user.create({
        data: {
          id: `u-owner-${suffix}`,
          email: `owner-${suffix}@example.test`,
          name: "Alice Owner",
          emailVerified: true,
          labs: ["projects"],
        },
      });
      const teammate = await system.user.create({
        data: {
          id: `u-mate-${suffix}`,
          email: `mate-${suffix}@example.test`,
          name: "Bob Teammate",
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
      createdOrgIds.push(org.id);
      createdSpaceIds.push(space.id);
      createdUserIds.push(owner.id, teammate.id);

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
      let ownerCredId = "";
      for (const user of [owner, teammate]) {
        const savedSecret = await system.secret.create({
          data: { userId: user.id, kind: "model", ciphertext: "fixture" },
        });
        const cred = await system.userModelCredential.create({
          data: {
            userId: user.id,
            provider: "openai",
            label: `OpenAI ${user.id}`,
            secretId: savedSecret.id,
          },
        });
        if (user.id === owner.id) ownerCredId = cred.id;
      }
      const bot = await system.bot.create({
        data: {
          id: `bot-${suffix}`,
          spaceId: space.id,
          userId: owner.id,
          name: "DevBot",
          description: "Engineering assistant",
          instructions: "Follow workspace conventions.",
          color: "#000",
          computerId: computer.id,
          notifyOnFinish: true,
          conversationMode: options.conversationMode ?? "shared",
          modelProvider: "openai",
          modelId: "gpt-5.4",
          modelCredentialId: ownerCredId,
        },
      });
      const directThread = await system.thread.create({
        data: { spaceId: space.id, userId: owner.id, botId: bot.id },
      });

      const ownerActor: Actor = {
        spaceId: space.id,
        userId: owner.id,
        email: owner.email,
        isDeploymentOwner: false,
      };
      const teammateActor: Actor = {
        spaceId: space.id,
        userId: teammate.id,
        email: teammate.email,
        isDeploymentOwner: false,
      };

      const router = createRouter({
        prisma: db,
        events,
        boardEvents: { follow: async function* () {}, notify: async () => undefined } as never,
        ticketChanges: { notify: async () => undefined } as never,
        auth: {
          api: {
            getSession: async () => ({
              user: { id: owner.id, email: owner.email, name: owner.name },
            }),
          },
        } as never,
        jobs,
        sandbox: {
          describe: () => ({ id: "fake", capabilities: { graphical: false, unavailable: true } }),
        } as never,
        memory,
        memoryProviders,
        home: {} as never,
        secrets: secretStore,
        oauthLogins: {} as never,
        connectors: { discoverTools: async () => [], execute: async () => ({}) } as never,
        artifacts,
        pushTokens: {
          listForUser: async () => [],
          register: async () => undefined,
          remove: async () => undefined,
        } as never,
        dataDir,
        env: {
          workspaceRoots: [rootsDir],
          workspaceStateDir: stateDir,
          agentRuntime: "scripted",
          defaultProvider: "openai",
          defaultModel: "gpt-5.4",
          deploymentModelConfigured: true,
          deploymentLabs: ["projects"],
          webOrigin: "http://localhost:5173",
          screenProxySecret: "test-screen-secret",
          invitationRecipientKey: "test-invite-key",
          sandboxProvider: "fake",
        },
      } as RouterDeps);

      const clientFor = (actor: Actor) => {
        const raw = createRouterClient(router, {
          context: {
            actor,
            userLabs: ["projects"],
            stillAuthorized: async () => true,
          },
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
      };

      return {
        suffix,
        owner,
        teammate,
        org,
        space,
        bot,
        directThread,
        ownerActor,
        teammateActor,
        ownerClient: clientFor(ownerActor),
        teammateClient: clientFor(teammateActor),
      };
    }

    it("enforces threads_member_pair_chk and PostgreSQL RLS privacy for dev tasks, helpers, exports, and thread RPCs", async () => {
      const fixture = await seedFixture({ conversationMode: "private" });
      const {
        space,
        bot,
        owner,
        teammate,
        ownerActor,
        teammateActor,
        ownerClient,
        teammateClient,
      } = fixture;

      // 1. Constraint enforcement: devTaskBotId requires memberUserId; shared botId forbids memberUserId.
      await expect(
        system.thread.create({
          data: { spaceId: space.id, userId: owner.id, devTaskBotId: bot.id },
        }),
      ).rejects.toThrow(/threads_member_pair_chk/);
      await expect(
        system.thread.create({
          data: {
            spaceId: space.id,
            userId: owner.id,
            botId: bot.id,
            memberUserId: owner.id,
          },
        }),
      ).rejects.toThrow(/threads_member_pair_chk|threads_botId_key/);

      // 2. Create project and task; task thread gets devTaskBotId and memberUserId = owner.id.
      const caps = await ownerClient.devWorkspace.capabilities();
      const repositoryKey = caps.authorizedRepositories[0]!.repositoryKey;
      const project = await ownerClient.devWorkspace.projects.create({
        name: "Privacy Repo",
        repositoryKey,
      });
      const task = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Owner Private Task",
      });
      const taskThread = await system.thread.findUniqueOrThrow({ where: { id: task.threadId } });
      expect(taskThread.devTaskBotId).toBe(bot.id);
      expect(taskThread.memberUserId).toBe(owner.id);

      // Owner sends a message into the task thread and also opens their ordinary private bot chat.
      await ownerClient.threads.send({
        devTaskId: task.id,
        text: "SECRET_TASK_BODY_101",
        clientNonce: `send-task-${fixture.suffix}`,
      });
      const ordinaryPrivateChat = await ownerClient.threads.get({ botId: bot.id });
      expect(ordinaryPrivateChat.threadId).not.toBe(task.threadId);
      await ownerClient.threads.send({
        botId: bot.id,
        text: "ORDINARY_PRIVATE_CHAT_202",
        clientNonce: `send-ordinary-${fixture.suffix}`,
      });

      // 3. Direct SQL under runtime DB login enforces RLS: owner sees task thread/messages/events, teammate sees 0.
      const countsFor = (userId: string) =>
        runAsTenant({ spaceId: space.id, userId }, () =>
          db.$transaction(async (tx) => {
            const [row] = await tx.$queryRaw<Array<Record<string, number>>>`
            SELECT
              (SELECT count(*)::int FROM threads WHERE id = ${task.threadId}) AS threads,
              (SELECT count(*)::int FROM messages WHERE "threadId" = ${task.threadId}) AS messages,
              (SELECT count(*)::int FROM events WHERE "threadId" = ${task.threadId}) AS events`;
            return row;
          }),
        );
      await expect(countsFor(owner.id)).resolves.toMatchObject({ threads: 1 });
      const ownerCounts = await countsFor(owner.id);
      expect(ownerCounts!.messages).toBeGreaterThanOrEqual(1);
      expect(ownerCounts!.events).toBeGreaterThanOrEqual(1);
      await expect(countsFor(teammate.id)).resolves.toEqual({ threads: 0, messages: 0, events: 0 });

      // 4. Teammate is rejected on every thread RPC for the owner's dev task.
      await expect(teammateClient.threads.get({ devTaskId: task.id })).rejects.toThrow();
      await expect(teammateClient.threads.head({ devTaskId: task.id })).rejects.toThrow();
      await expect(teammateClient.threads.messages({ devTaskId: task.id })).rejects.toThrow();
      await expect(
        teammateClient.threads.send({ devTaskId: task.id, text: "intrude" }),
      ).rejects.toThrow();
      await expect(
        teammateClient.threads.followUp({ devTaskId: task.id, text: "intrude" }),
      ).rejects.toThrow();
      await expect(teammateClient.threads.clear({ devTaskId: task.id })).rejects.toThrow();
      await expect(teammateClient.threads.exportMarkdown({ devTaskId: task.id })).rejects.toThrow();
      await expect(
        (async () => {
          const stream = await teammateClient.threads.subscribe({ devTaskId: task.id, cursor: -1 });
          for await (const _item of stream) break;
        })(),
      ).rejects.toThrow();

      // 5. Account exports exclude the dev task thread while preserving ordinary chats.
      const exportedThreadIds = async (userId: string) => {
        const ids: string[] = [];
        const source = await readAccountExport(system, userId);
        for await (const exportedSpace of source.spaces) {
          if (exportedSpace.id !== space.id) continue;
          for await (const record of exportedSpace.records()) {
            if (record.type === "thread") ids.push(record.id);
          }
        }
        return ids;
      };
      const ownerExported = await exportedThreadIds(owner.id);
      expect(ownerExported).toContain(ordinaryPrivateChat.threadId);
      expect(ownerExported).not.toContain(task.threadId);

      const teammateExported = await exportedThreadIds(teammate.id);
      expect(teammateExported).not.toContain(task.threadId);

      // 6. Task history retrieval stays strictly task-specific and never bleeds into ordinary my_chats search.
      const taskHits = await runAsTenant(ownerActor, () =>
        searchHistory(
          db,
          {
            spaceId: space.id,
            threadId: task.threadId,
            botId: bot.id,
            requesterUserId: owner.id,
            privateMemberUserId: owner.id,
            allowMyChats: false,
          },
          { query: "SECRET_TASK_BODY_101" },
        ),
      );
      expect(taskHits.messages.length).toBe(1);
      const taskRead = await runAsTenant(ownerActor, () =>
        readHistory(
          db,
          {
            spaceId: space.id,
            threadId: task.threadId,
            botId: bot.id,
            requesterUserId: owner.id,
            privateMemberUserId: owner.id,
            allowMyChats: false,
          },
          { messageId: taskHits.messages[0]!.messageId },
        ),
      );
      expect(taskRead.messages.length).toBe(1);

      const ordinaryMyChatsHits = await runAsTenant(ownerActor, () =>
        searchHistory(
          db,
          {
            spaceId: space.id,
            threadId: ordinaryPrivateChat.threadId,
            botId: bot.id,
            requesterUserId: owner.id,
            privateMemberUserId: owner.id,
            allowMyChats: true,
          },
          { query: "SECRET_TASK_BODY_101", scope: "my_chats" },
        ),
      );
      expect(ordinaryMyChatsHits.messages).toEqual([]);

      // Teammate searching history against the task thread sees nothing.
      const teammateHits = await runAsTenant(teammateActor, () =>
        searchHistory(
          db,
          {
            spaceId: space.id,
            threadId: task.threadId,
            botId: bot.id,
            requesterUserId: teammate.id,
            privateMemberUserId: teammate.id,
            allowMyChats: false,
          },
          { query: "SECRET_TASK_BODY_101" },
        ),
      );
      expect(teammateHits.messages).toEqual([]);

      // 7. threads.clear clears only the task thread and leaves ordinary private chat intact.
      await ownerClient.threads.clear({ devTaskId: task.id });
      const clearedTask = await ownerClient.threads.get({ devTaskId: task.id });
      expect(clearedTask.messages).toEqual([]);
      const ordinaryAfterClear = await ownerClient.threads.get({ botId: bot.id });
      expect(
        ordinaryAfterClear.messages.some((message) =>
          JSON.stringify(message.blocks).includes("ORDINARY_PRIVATE_CHAT_202"),
        ),
      ).toBe(true);
    });

    it("executes approved workspace tools through gateToolCall, includes user-edited plan steps and bot skills, routes helpers privately, and suppresses ordinary chat alerts", async () => {
      const fixture = await seedFixture({ conversationMode: "private" });
      const { space, bot, owner, teammate, ownerActor, ownerClient } = fixture;

      // Set approval mode to "never" so any accidental connector classification on workspace_* tools fails immediately.
      await system.userActionAutoReviewPreference.create({
        data: { userId: owner.id, enabled: false, skipApprovals: true },
      });

      // Seed bot taught skills (shared + owner's private + teammate's private) and owner's agent skill.
      await system.taughtSkill.createMany({
        data: [
          {
            spaceId: space.id,
            botId: bot.id,
            userId: owner.id,
            memberUserId: null,
            name: "Shared Release Skill",
            goal: "Verify release checklist",
            status: "saved",
            playbook: { whenToUse: "When preparing releases", steps: ["Run checks"] },
          },
          {
            spaceId: space.id,
            botId: bot.id,
            userId: owner.id,
            memberUserId: owner.id,
            name: "Owner Private Debug Skill",
            goal: "Owner private debugging recipe",
            status: "saved",
            playbook: { whenToUse: "When debugging math functions", steps: ["Inspect math.mjs"] },
          },
          {
            spaceId: space.id,
            botId: bot.id,
            userId: teammate.id,
            memberUserId: teammate.id,
            name: "Teammate Secret Skill",
            goal: "Teammate private recipe",
            status: "saved",
            playbook: { whenToUse: "Never leak to Alice", steps: ["Private"] },
          },
        ],
      });
      await system.agentSkill.create({
        data: {
          spaceId: space.id,
          userId: owner.id,
          name: "RepoStyleSkill",
          description: "Repository coding style",
          content:
            "---\nname: RepoStyleSkill\ndescription: Repository coding style\n---\nUse pure ESM exports.",
          source: "user",
        },
      });

      const caps = await ownerClient.devWorkspace.capabilities();
      const repositoryKey = caps.authorizedRepositories[0]!.repositoryKey;
      const project = await ownerClient.devWorkspace.projects.create({
        name: "Privacy Repo",
        repositoryKey,
      });
      const task = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Add triple helper",
        modelProvider: "openai",
        modelId: "gpt-task-pin",
      });

      const publishChatAlert = vi.fn(async () => undefined);
      const sendPush = vi.fn(async () => undefined);
      const trackedEvents = { ...events, publishChatAlert };
      const capturedRequests: AgentRunRequest[] = [];
      const toolResults: Array<{ name: string; result: unknown }> = [];
      let phase: "plan" | "helper" | "edit" = "plan";

      const runtime: AgentRuntime = {
        describe: () => ({
          id: "fake-native",
          contractVersion: "1.0.0",
          adapterVersion: "1.0.0",
          capabilities: { scripted: false, streaming: false, compaction: false, tools: true },
        }),
        async *run(request: AgentRunRequest): AsyncGenerator<AgentRuntimeEvent> {
          capturedRequests.push(request);
          if (phase === "plan") {
            for (const call of [
              { name: "workspace_list_files", args: {}, id: "c-list" },
              { name: "workspace_read_file", args: { path: "src/math.mjs" }, id: "c-read" },
              { name: "workspace_status", args: {}, id: "c-status" },
              { name: "skill_read", args: { name: "RepoStyleSkill" }, id: "c-skill" },
              {
                name: "workspace_save_plan",
                args: {
                  summary: "Add triple helper",
                  steps: [{ id: "step-1", title: "Add triple export" }],
                  write_scope: ["src/math.mjs"],
                  named_checks: ["test"],
                },
                id: "c-plan",
              },
              {
                name: "run_subagent",
                args: {
                  name: "CodeReviewer",
                  task: "Inspect src/math.mjs",
                  instructions: "Read src/math.mjs and summarize",
                },
                id: "c-helper",
              },
              { name: "shell", args: { command: "id" }, id: "c-shell" },
            ]) {
              const result = await request.executeTool!(call.name, call.args, call.id);
              toolResults.push({ name: call.name, result });
            }
            yield { type: "text", text: "Plan drafted and helper started." };
            yield { type: "done" };
            return;
          }
          if (phase === "helper") {
            for (const call of [
              { name: "workspace_read_file", args: { path: "src/math.mjs" }, id: "h-read" },
              {
                name: "workspace_write_file",
                args: { path: "src/math.mjs", content: "// helper write" },
                id: "h-write",
              },
            ]) {
              const result = await request.executeTool!(call.name, call.args, call.id);
              toolResults.push({ name: `helper:${call.name}`, result });
            }
            yield { type: "text", text: "Helper reviewed math.mjs safely." };
            yield { type: "done" };
            return;
          }
          for (const call of [
            {
              name: "workspace_write_file",
              args: {
                path: "src/math.mjs",
                content:
                  "export function double(value) {\n  return value * 2;\n}\nexport function triple(value) {\n  return value * 3;\n}\n",
                summary: "Add triple export",
              },
              id: "e-write",
            },
            {
              name: "workspace_write_file",
              args: { path: "package.json", content: "{}" },
              id: "e-oob",
            },
          ]) {
            const result = await request.executeTool!(call.name, call.args, call.id);
            toolResults.push({ name: `edit:${call.name}:${call.id}`, result });
          }
          yield { type: "text", text: "Applied approved edit." };
          yield { type: "done" };
        },
        abort: async () => undefined,
      };

      const executor = createRunExecutor({
        prisma: db,
        events: trackedEvents,
        notifications: { send: sendPush } as unknown as NotificationProvider,
        runtime,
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

      // Phase 1: Plan, read workspace, read skill, spawn real helper via run_subagent.
      const sent1 = await ownerClient.threads.send({
        devTaskId: task.id,
        text: "Inspect math.mjs and draft a plan",
        clientNonce: `plan-${fixture.suffix}`,
      });
      await runAsTenant(ownerActor, () => executor.continueRun(sent1.runId, "worker-1"));

      const run1After = await system.run.findUniqueOrThrow({ where: { id: sent1.runId } });
      expect(run1After.status).toBe("completed");
      expect(run1After.error).toBeNull();

      // Verify skills reached instructions safely (owner private + shared + agent skill; never teammate private).
      const planReq = capturedRequests[0]!;
      expect(planReq.instructions).toContain("Shared Release Skill");
      expect(planReq.instructions).toContain("Owner Private Debug Skill");
      expect(planReq.instructions).toContain("RepoStyleSkill");
      expect(planReq.instructions).not.toContain("Teammate Secret Skill");
      // Dev task instructions do not advertise disabled ordinary-chat tools or private-chat framing.
      expect(planReq.instructions).not.toContain("save them with remember");
      expect(planReq.instructions).not.toContain("update_bot reads and changes");
      expect(planReq.prompt).not.toContain("only you and this bot");

      // Verify workspace read/status/save_plan and skill_read all succeeded through gateToolCall.
      const byName = (name: string) => toolResults.find((entry) => entry.name === name)?.result;
      expect(byName("workspace_list_files")).toMatchObject({
        files: expect.arrayContaining(["src/math.mjs"]),
      });
      expect(JSON.stringify(byName("workspace_read_file"))).toContain("function double");
      expect(byName("workspace_status")).toMatchObject({ taskId: task.id });
      expect(byName("skill_read")).toMatchObject({
        name: "RepoStyleSkill",
        content: expect.stringContaining("Use pure ESM exports."),
      });
      expect(byName("workspace_save_plan")).toMatchObject({
        ok: true,
        planVersion: 1,
        note: "Plan saved as draft. Wait for the user to approve this plan revision before editing files.",
      });
      expect(byName("run_subagent")).toMatchObject({ ok: true, name: "CodeReviewer" });
      expect(JSON.stringify(byName("shell"))).toContain("Shared computer");

      // No chat alerts or push notifications emitted to ordinary bot chat UI!
      expect(publishChatAlert).not.toHaveBeenCalled();
      expect(sendPush).not.toHaveBeenCalled();

      // Phase 2: Real helper inherited memberUserId, is invisible to teammate under RLS, runs read-only, and returns pinned wake.
      const helperRun = await system.run.findFirstOrThrow({
        where: {
          delegatedFromRunId: sent1.runId,
          trigger: BACKGROUND_HELPER_TRIGGER,
        },
        include: { thread: true },
      });
      expect(helperRun.thread.helperBotId).toBe(bot.id);
      expect(helperRun.thread.memberUserId).toBe(owner.id);

      const teammateSeesHelper = await runAsTenant({ spaceId: space.id, userId: teammate.id }, () =>
        db.thread.count({ where: { id: helperRun.threadId } }),
      );
      expect(teammateSeesHelper).toBe(0);

      phase = "helper";
      await runAsTenant(ownerActor, () => executor.continueRun(helperRun.id, "worker-1"));
      const helperAfter = await system.run.findUniqueOrThrow({ where: { id: helperRun.id } });
      expect(helperAfter.status).toBe("completed");
      expect(JSON.stringify(byName("helper:workspace_read_file"))).toContain("function double");
      expect(JSON.stringify(byName("helper:workspace_write_file"))).toContain("read-only");

      // Helper return queued a helper_result wake on the dev task thread with the task's pinned model.
      const wakeRun = await system.run.findFirstOrThrow({
        where: {
          threadId: task.threadId,
          trigger: HELPER_RESULT_TRIGGER,
          delegatedFromRunId: helperRun.id,
        },
      });
      expect(wakeRun.modelPinned).toBe(true);
      expect(wakeRun.modelProvider).toBe("openai");
      expect(wakeRun.modelId).toBe("gpt-task-pin");
      // Cancel wake run so our next explicit user turn starts cleanly.
      await system.run.update({ where: { id: wakeRun.id }, data: { status: "cancelled" } });

      // Helper thread stays excluded from account exports for both owner and teammate.
      for (const userId of [owner.id, teammate.id]) {
        const exportedIds: string[] = [];
        const source = await readAccountExport(system, userId);
        for await (const exportedSpace of source.spaces) {
          if (exportedSpace.id !== space.id) continue;
          for await (const record of exportedSpace.records()) {
            if (record.type === "thread") exportedIds.push(record.id);
          }
        }
        expect(exportedIds).not.toContain(helperRun.threadId);
      }

      // Phase 3: User edits plan steps and approves plan; next turn sees user-edited steps and edits workspace cleanly.
      const revised = await ownerClient.devWorkspace.plans.save({
        taskId: task.id,
        summary: "Add triple helper per user review",
        planSteps: [
          {
            id: "u1",
            title: "Export triple(value)",
            detail: "Return value * 3 without touching double",
          },
          { id: "u2", title: "Keep math.mjs pure ESM" },
        ],
        writeScope: ["src/math.mjs"],
        namedChecks: ["test"],
      });
      await ownerClient.devWorkspace.plans.approve({
        taskId: task.id,
        planVersion: revised.version,
        workspaceGeneration: task.workspaceGeneration,
        operation: "workspace.write",
        operationKey: `approve-${fixture.suffix}`,
      });

      phase = "edit";
      const sent2 = await ownerClient.threads.send({
        devTaskId: task.id,
        text: "Apply the approved plan",
        clientNonce: `edit-${fixture.suffix}`,
      });
      await runAsTenant(ownerActor, () => executor.continueRun(sent2.runId, "worker-1"));

      const run2After = await system.run.findUniqueOrThrow({ where: { id: sent2.runId } });
      expect(run2After.status).toBe("completed");
      expect(run2After.error).toBeNull();

      const editReq = capturedRequests.at(-1)!;
      expect(editReq.prompt).toContain(
        "Current plan v2 (approved, revised by user): Add triple helper per user review",
      );
      expect(editReq.prompt).toContain(
        "1. Export triple(value): Return value * 3 without touching double",
      );
      expect(editReq.prompt).toContain("2. Keep math.mjs pure ESM");

      expect(byName("edit:workspace_write_file:e-write")).toMatchObject({ ok: true });
      expect(JSON.stringify(byName("edit:workspace_write_file:e-oob"))).toContain("write scope");

      // Still zero chat alerts or push notifications sent to ordinary bot chat UI!
      expect(publishChatAlert).not.toHaveBeenCalled();
      expect(sendPush).not.toHaveBeenCalled();
    });

    it("enforces membership, owner, bot access, and policy revocation on subscribe, dispatch, and native execution", async () => {
      const fixture = await seedFixture({ conversationMode: "shared" });
      const { space, bot, teammate, teammateActor, ownerClient, teammateClient } = fixture;

      const caps = await ownerClient.devWorkspace.capabilities();
      const repositoryKey = caps.authorizedRepositories[0]!.repositoryKey;
      const project = await ownerClient.devWorkspace.projects.create({
        name: "Policy Repo",
        repositoryKey,
      });
      // Teammate owns a task using the shared bot.
      const mateTask = await teammateClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Teammate Task",
        modelProvider: "openai",
        modelId: "gpt-task-pin",
      });

      // followUp pins the task model override.
      await teammateClient.threads.followUp({
        devTaskId: mateTask.id,
        text: "Follow up on teammate task",
        clientNonce: `followup-${fixture.suffix}`,
      });
      const followUpRun = await system.run.findFirstOrThrow({
        where: { threadId: mateTask.threadId, trigger: "follow_up" },
      });
      expect(followUpRun.modelPinned).toBe(true);
      expect(followUpRun.modelProvider).toBe("openai");
      expect(followUpRun.modelId).toBe("gpt-task-pin");

      // Grant an approved plan so we can verify revocation invalidates pending grants at execution.
      const plan = await teammateClient.devWorkspace.plans.save({
        taskId: mateTask.id,
        summary: "Edit math",
        planSteps: [{ id: "s1", title: "Edit math.mjs" }],
        writeScope: ["src/math.mjs"],
        namedChecks: [],
      });
      await teammateClient.devWorkspace.plans.approve({
        taskId: mateTask.id,
        planVersion: plan.version,
        workspaceGeneration: mateTask.workspaceGeneration,
        operation: "workspace.write",
        operationKey: `grant-revoke-${fixture.suffix}`,
      });

      // Revoke teammate's access to the bot by restricting bot to selected members (excluding teammate).
      await system.bot.update({
        where: { id: bot.id },
        data: { access: "selected" },
      });

      // Dispatch (send & followUp) now fails for teammate.
      await expect(
        teammateClient.threads.send({
          devTaskId: mateTask.id,
          text: "After bot restriction",
          clientNonce: `post-restrict-${fixture.suffix}`,
        }),
      ).rejects.toThrow();
      await expect(
        teammateClient.threads.followUp({
          devTaskId: mateTask.id,
          text: "After bot restriction",
          clientNonce: `post-restrict-fu-${fixture.suffix}`,
        }),
      ).rejects.toThrow();

      // Native execution of the already-queued followUpRun fails closed and invalidates granted devPlanGrant rows.
      const executor = createRunExecutor({
        prisma: db,
        events,
        runtime: {
          describe: () => ({
            id: "fake-native",
            contractVersion: "1.0.0",
            adapterVersion: "1.0.0",
            capabilities: { scripted: false, streaming: false, compaction: false, tools: true },
          }),
          run(): AsyncIterable<AgentRuntimeEvent> {
            throw new Error("runtime must not be called for revoked task");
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
      await runAsTenant(teammateActor, () => executor.continueRun(followUpRun.id, "worker-revoke"));

      const failedRun = await system.run.findUniqueOrThrow({ where: { id: followUpRun.id } });
      expect(failedRun.status).toBe("failed");
      const grantsAfter = await system.devPlanGrant.findMany({ where: { taskId: mateTask.id } });
      expect(grantsAfter.length).toBeGreaterThan(0);
      expect(grantsAfter.every((grant) => grant.status === "invalidated")).toBe(true);

      // Restore bot access, then verify disabling allowDevWorkspaces blocks thread access and helper wake runs.
      await system.bot.update({ where: { id: bot.id }, data: { access: "space" } });
      await system.spacePolicy.upsert({
        where: { spaceId: space.id },
        create: { spaceId: space.id, allowDevWorkspaces: false },
        update: { allowDevWorkspaces: false },
      });
      await expect(teammateClient.threads.get({ devTaskId: mateTask.id })).rejects.toThrow();
      await expect(
        teammateClient.threads.send({
          devTaskId: mateTask.id,
          text: "After policy disable",
          clientNonce: `post-policy-${fixture.suffix}`,
        }),
      ).rejects.toThrow();

      // A helper finishing after policy revocation does not queue a helper_result wake run.
      const revokedCard = await runAsSystem("seed revoked helper card", () =>
        createThreadMessage(system, {
          threadId: mateTask.threadId,
          botId: bot.id,
          role: "bot",
          blocks: [
            {
              kind: "subagent",
              agentId: "helper-revoked",
              name: "RevokedReviewer",
              task: "Inspect math",
              status: "running",
            },
          ],
        }),
      );
      const revokedHelperThread = await system.thread.create({
        data: {
          spaceId: space.id,
          userId: teammate.id,
          helperBotId: bot.id,
          memberUserId: teammate.id,
        },
      });
      const revokedHelperTask = await system.task.create({
        data: {
          spaceId: space.id,
          botId: bot.id,
          userId: teammate.id,
          threadId: revokedHelperThread.id,
          prompt: "Inspect math",
          status: "completed",
        },
      });
      const revokedHelperRun = await system.run.create({
        data: {
          spaceId: space.id,
          botId: bot.id,
          userId: teammate.id,
          threadId: revokedHelperThread.id,
          taskId: revokedHelperTask.id,
          status: "completed",
          trigger: BACKGROUND_HELPER_TRIGGER,
          sourceMessageId: revokedCard.id,
          delegatedFromRunId: followUpRun.id,
        },
      });
      await runAsTenant(teammateActor, () =>
        returnHelperOutcome(
          { prisma: db, events: { notify: vi.fn(async () => undefined) } } as never,
          revokedHelperRun,
          { status: "completed", text: "Should not wake revoked task" },
        ),
      );
      const revokedWakeCount = await system.run.count({
        where: { delegatedFromRunId: revokedHelperRun.id, trigger: HELPER_RESULT_TRIGGER },
      });
      expect(revokedWakeCount).toBe(0);

      // Re-enable space policy, then verify removing space membership revokes subscription authorization too.
      await system.spacePolicy.update({
        where: { spaceId: space.id },
        data: { allowDevWorkspaces: true },
      });
      await system.spaceMember.delete({
        where: { spaceId_userId: { spaceId: space.id, userId: teammate.id } },
      });
      await expect(
        (async () => {
          const stream = await teammateClient.threads.subscribe({
            devTaskId: mateTask.id,
            cursor: -1,
          });
          for await (const _item of stream) break;
        })(),
      ).rejects.toThrow();
    });
  },
);
