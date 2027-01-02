import { randomUUID } from "node:crypto";
import type { AppContract, RpcOutput, Space } from "@rakazo/contracts";
import { USER_DEVICE_PATH } from "@rakazo/contracts";
import { planComputerStart } from "@rakazo/db";
import { expect, it } from "vitest";
import { asSystem } from "../system-db.js";
import type { Actor, App, AppHandles, Bot } from "./authorization-harness.js";
import {
  botInput,
  describeAuthorization,
  expectDenied,
  phoneSession,
  raw,
  routineInput,
  signup,
  useAuthorizationHarness,
} from "./authorization-harness.js";

type RpcPath<T, Prefix extends string = ""> = T extends { "~orpc": unknown }
  ? Prefix
  : T extends object
    ? {
        [Key in keyof T & string]: RpcPath<T[Key], Prefix extends "" ? Key : `${Prefix}/${Key}`>;
      }[keyof T & string]
    : never;
type ProtectedRpcPath = Exclude<RpcPath<AppContract>, "health">;

describeAuthorization("API authorization and resource isolation", () => {
  let handles: AppHandles;
  let db: AppHandles["prisma"];
  let app: App;
  const { stamp, rpc, loadPushToken } = useAuthorizationHarness((ready) => {
    ({ handles, app, db } = ready);
  });

  it("only offers supported browsers and applies the Space choice to existing computers", async () => {
    const cookie = await signup(app, `browser-choice-${stamp}@rakazo.test`, "Owner");
    const owner = await rpc<Actor>(app, cookie, "me");
    const bot = await rpc<Bot>(app, cookie, "bots/create", botInput("Browser"), owner.spaceId);
    const { computerId } = await db.bot.findUniqueOrThrow({ where: { id: bot.id } });
    const read = () => rpc(app, cookie, "spaceSettings/browser", {}, owner.spaceId);
    const choose = (browser: string | null) =>
      rpc(app, cookie, "spaceSettings/setBrowser", { browser }, owner.spaceId);
    expect(await read()).toBeNull();
    await expect(choose("camouwolf")).rejects.toThrow("400");
    const original = handles.sandbox.provisionKind;
    try {
      handles.sandbox.provisionKind = async (key) => (key ? "wuying" : "docker");
      expect(await read()).toMatchObject({ current: null });
      await choose("camouwolf");
      await choose(null);
      const { homeKey } = await db.computer.findUniqueOrThrow({ where: { id: computerId! } });
      handles.sandbox.provisionKind = async (key) => (key === homeKey ? "boat" : "fake");
      await choose("camouwolf");
      expect(await read()).toMatchObject({ current: "camouwolf" });
      expect((await planComputerStart(db, computerId!)).browser).toBe("camouwolf");
      handles.sandbox.provisionKind = async () => "fake";
      expect(await read()).toMatchObject({ current: "camouwolf", choices: [{ id: "camouwolf" }] });
      await choose(null);
      expect(await read()).toBeNull();
      expect((await planComputerStart(db, computerId!)).browser).toBeUndefined();
    } finally {
      handles.sandbox.provisionKind = original;
    }
  });

  it("hides a bot's browser routing setting when its paired computer is revoked", async () => {
    const cookie = await signup(app, `browser-egress-${stamp}@rakazo.test`, "Owner");
    const owner = await rpc<Actor>(app, cookie, "me");
    const bot = await rpc<Bot>(app, cookie, "bots/create", botInput("Browser"), owner.spaceId);
    const device = await db.userDevice.create({
      data: {
        userId: owner.userId,
        name: "Test computer",
        platform: "darwin",
        tokenHash: randomUUID(),
      },
    });
    const setting = { deviceId: device.id, hosts: ["www.example.com"] };
    await db.bot.update({
      where: { id: bot.id },
      data: {
        browserEgress: {
          ...setting,
          revision: randomUUID(),
          consent: { expectedRevision: null, nonce: randomUUID() },
        },
      },
    });
    const browserRouting = () =>
      rpc<RpcOutput<"bots/browserEgress">>(
        app,
        cookie,
        "bots/browserEgress",
        { botId: bot.id },
        owner.spaceId,
      );
    expect((await browserRouting()).setting).toEqual(setting);

    const revoked = await app.request(`${USER_DEVICE_PATH}/${device.id}`, {
      method: "DELETE",
      headers: { cookie, origin: "http://127.0.0.1:5173" },
    });
    expect(revoked.status).toBe(204);
    expect((await browserRouting()).setting).toBeNull();
  });

  it("settles a routine run, its task and its attempt when stopped", async () => {
    const cookie = await signup(app, `routine-stop-${stamp}@rakazo.test`, "Owner");
    const actor = await rpc<Actor>(app, cookie, "me");
    const bot = await rpc<Bot>(app, cookie, "bots/create", botInput("Research"), actor.spaceId);
    const routine = await rpc<{ id: string }>(
      app,
      cookie,
      "routines/create",
      routineInput(bot.id),
      actor.spaceId,
    );
    const thread = await db.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    const target = {
      spaceId: actor.spaceId,
      botId: bot.id,
      threadId: thread.id,
      userId: actor.userId,
    };
    const task = {
      id: crypto.randomUUID(),
      ...target,
      status: "running",
      prompt: "Prepare the report.",
    };
    const run = await db.run.create({
      data: {
        ...target,
        taskId: task.id,
        prompt: task.prompt,
        routineId: routine.id,
        trigger: "routine",
        status: "running",
        leaseFence: 1,
        startedAt: new Date(),
      },
    });
    const attempt = await db.attempt.create({
      data: { runId: run.id, fence: 1, status: "running" },
    });

    await rpc(
      app,
      cookie,
      "routines/stopRun",
      { botId: bot.id, routineId: routine.id, runId: run.id },
      actor.spaceId,
    );

    await expect(db.run.findUnique({ where: { id: run.id } })).resolves.toMatchObject({
      status: "cancelled",
      completedAt: expect.any(Date),
    });
    await expect(db.run.findUnique({ where: { taskId: task.id } })).resolves.toMatchObject({
      status: "cancelled",
    });
    await expect(db.attempt.findUnique({ where: { id: attempt.id } })).resolves.toMatchObject({
      status: "cancelled",
      finishedAt: expect.any(Date),
    });
  });

  it("keeps another member's routine test run keys apart from a send's", async () => {
    const owner = await signup(app, `routine-keys-owner-${stamp}@rakazo.test`, "Owner");
    const peer = await signup(app, `routine-keys-peer-${stamp}@rakazo.test`, "Peer");
    const ownerActor = await rpc<Actor>(app, owner, "me");
    const peerActor = await rpc<Actor>(app, peer, "me");
    const space = await db.space.findUniqueOrThrow({ where: { id: ownerActor.spaceId } });
    await db.member.create({
      data: {
        id: `routine-keys-member-${stamp}`,
        organizationId: space.organizationId,
        userId: peerActor.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const ownBot = await rpc<Bot>(app, owner, "bots/create", botInput("Own"), space.id);
    const peerBot = await rpc<Bot>(app, peer, "bots/create", botInput("Peer"), space.id);
    const own = await rpc<{ id: string }>(
      app,
      owner,
      "routines/create",
      routineInput(ownBot.id),
      space.id,
    );
    const peers = await rpc<{ id: string }>(
      app,
      peer,
      "routines/create",
      routineInput(peerBot.id),
      space.id,
    );
    const clientNonce = `routine-keys-${stamp}`;
    // The peer test-runs their own routine under the key the owner's send will use.
    await rpc(
      app,
      peer,
      "routines/testRun",
      { routineId: peers.id, clientNonce: `routine-mention:${clientNonce}:${own.id}` },
      space.id,
    );

    const sent = await rpc<{ routineRunIds: string[] }>(
      app,
      owner,
      "threads/sendWithRoutines",
      { botId: ownBot.id, clientNonce, routineIds: [own.id] },
      space.id,
    );

    expect(sent.routineRunIds).toHaveLength(1);
    expect(await db.run.findUniqueOrThrow({ where: { id: sent.routineRunIds[0] } })).toMatchObject({
      routineId: own.id,
      userId: ownerActor.userId,
    });

    // The previous release stored `routine-test:<client nonce>` as given, so the peer could write
    // a key shaped like the owner's. That run must not become the owner's receipt.
    const later = `routine-keys-legacy-${stamp}`;
    const peerThread = await db.thread.findUniqueOrThrow({ where: { botId: peerBot.id } });

    await db.run.create({
      data: {
        spaceId: space.id,
        botId: peerBot.id,
        threadId: peerThread.id,
        prompt: "Peer routine",
        userId: peerActor.userId,
        status: "queued",
        trigger: "routine",
        routineId: peers.id,
        clientNonce: `routine-test:${ownerActor.userId}:routine-mention:${later}:${own.id}`,
      },
    });
    const withText = await rpc<{ routineRunIds: string[]; send?: { runId: string } }>(
      app,
      owner,
      "threads/sendWithRoutines",
      { botId: ownBot.id, clientNonce: later, text: "and the notes", routineIds: [own.id] },
      space.id,
    );
    expect(withText.send).toBeDefined();
    expect(await db.message.count({ where: { clientNonce: later } })).toBe(1);
    expect(withText.routineRunIds).toHaveLength(1);
    expect(
      await db.run.findUniqueOrThrow({ where: { id: withText.routineRunIds[0] } }),
    ).toMatchObject({ routineId: own.id, userId: ownerActor.userId });
  });

  it("batches routine mentions with the same space and archive isolation as per-bot reads", async () => {
    const owner = await signup(app, `routine-mentions-owner-${stamp}@rakazo.test`, "Owner");
    const peer = await signup(app, `routine-mentions-peer-${stamp}@rakazo.test`, "Peer");
    const ownerActor = await rpc<Actor>(app, owner, "me");
    const peerActor = await rpc<Actor>(app, peer, "me");
    const space = await db.space.findUniqueOrThrow({ where: { id: ownerActor.spaceId } });
    await db.member.deleteMany({ where: { userId: peerActor.userId } });
    await db.member.create({
      data: {
        id: `mention-member-${stamp}`,
        organizationId: space.organizationId,
        userId: peerActor.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const own = await rpc<Bot>(app, owner, "bots/create", botInput("Own"), space.id);
    const other = await rpc<Bot>(app, peer, "bots/create", botInput("Peer"), space.id);
    const archived = await rpc<Bot>(app, owner, "bots/create", botInput("Archived"), space.id);
    const second = await rpc<Space>(app, owner, "spaces/create", { name: "Second" });
    const cross = await rpc<Bot>(app, owner, "bots/create", botInput("Cross"), second.id);
    for (const [cookie, bot, targetSpace] of [
      [owner, own, space.id],
      [peer, other, space.id],
      [owner, archived, space.id],
      [owner, cross, second.id],
    ] as const) {
      await rpc(app, cookie, "routines/create", routineInput(bot.id), targetSpace);
    }
    await rpc(app, owner, "bots/archive", { botId: archived.id }, space.id);
    const botIds = [own.id, other.id, archived.id, cross.id, "missing-bot"];
    // Members of one space share its bots and routines; archived and other-space bots stay out.
    // Each row says whether the viewer is who it runs as, so a viewer's batch matches their own reads.
    const listFor = async (cookie: string) => [
      {
        botId: own.id,
        routines: await rpc<unknown[]>(app, cookie, "routines/list", { botId: own.id }, space.id),
      },
      {
        botId: other.id,
        routines: await rpc<unknown[]>(app, cookie, "routines/list", { botId: other.id }, space.id),
      },
    ];
    const ownerShared = await listFor(owner);
    const peerShared = await listFor(peer);
    expect(peerShared).not.toEqual(ownerShared);
    expect(await rpc(app, owner, "routines/listForMentions", { botIds }, space.id)).toEqual(
      ownerShared,
    );
    expect(await rpc(app, peer, "routines/listForMentions", { botIds }, space.id)).toEqual(
      peerShared,
    );
    const crossRows = await rpc<unknown[]>(
      app,
      owner,
      "routines/list",
      { botId: cross.id },
      second.id,
    );
    expect(await rpc(app, owner, "routines/listForMentions", { botIds }, second.id)).toEqual([
      { botId: cross.id, routines: crossRows },
    ]);
  });

  it("rejects unauthenticated calls to every protected RPC family", async () => {
    const calls = exhaustiveProtectedCalls([
      ["me"],
      ["dashboard/list"],
      ["dashboard/dismiss", { messageId: "missing-message", blockIndex: 0 }],
      ["feedback/submit", { kind: "feedback", description: "Test" }],
      ["apiKeys/list"],
      ["apiKeys/settingsPage"],
      ["apiKeys/create", { name: "script" }],
      ["apiKeys/revoke", { id: "missing-key" }],
      ["mcpConsent", { accept: true, query: "sig=fixture" }],
      ["mcpClients/list"],
      ["mcpClients/disconnect", { id: "missing-client" }],
      ["deployment/get"],
      ["deployment/update", { signupsEnabled: true }],
      ["cloudAccounts/list"],
      ["cloudAccounts/connect", { provider: "test-cloud", token: "fake-token" }],
      ["cloudAccounts/disconnect", { provider: "test-cloud" }],
      ["updater/status"],
      ["updater/check", {}],
      ["updater/apply", {}],
      ["models/list"],
      ["models/credentials"],
      ["models/organizationConnections/available"],
      ["models/organizationConnections/select", { id: null }],
      ["models/organizationConnections/list", {}],
      [
        "models/organizationConnections/create",
        { provider: "test", apiKey: "not-a-real-key", modelId: "test/model", label: "Test" },
      ],
      ["models/organizationConnections/remove", { id: "missing-connection" }],
      ["models/connect", { provider: "test", apiKey: "not-a-real-key" }],
      ["models/beginOAuth", { provider: "openai-codex" }],
      ["models/submitOAuthCode", { loginId: "missing-login", code: "fake-code" }],
      ["models/completeOAuth", { loginId: "missing-login" }],
      ["models/finishOAuth", { loginId: "missing-login" }],
      ["models/cancelOAuth", { loginId: "missing-login" }],
      ["models/setDefault", { provider: "test", modelId: "test/model" }],
      ["models/forRole"],
      ["models/role"],
      ["models/setRole"],
      ["models/replaceFallback"],
      ["models/media"],
      ["models/setMedia"],
      ["models/backups"],
      ["models/setBackups"],
      ["models/probeOpenAiCompatible"],
      ["models/probeCatalog"],
      ["models/probeCli"],
      ["models/rename"],
      ["models/saveModelSettings"],
      ["models/testCompatibleModel"],
      ["models/disconnectPreview"],
      ["models/disconnect"],
      ["models/deployment/get"],
      ["models/deployment/update", { provider: null }],
      ["mcp/defaultClients/get"],
      [
        "mcp/defaultClients/save",
        {
          issuer: "https://auth.example.test",
          clientId: "fake-client",
          servers: ["https://mcp.example.test"],
        },
      ],
      ["mcp/defaultClients/remove", { issuer: "https://auth.example.test/" }],
      ["spaces/list"],
      ["meetingCalendar/status", { botId: "missing-bot" }],
      ["meetingCalendar/upcoming", { botId: "missing-bot" }],
      ["devices/phone", { deviceToken: "missing-device" }],
      [
        "devices/grant",
        { deviceToken: "missing-device", action: "app_usage.today", granted: true },
      ],
      ["devices/claim", { deviceToken: "missing-device" }],
      ["devices/result", { deviceToken: "missing-device", invocationId: "missing", result: {} }],
      ["meetingCalendar/begin", { botId: "missing-bot", client: "web" }],
      [
        "meetingCalendar/connectAccount",
        {
          botId: "missing-bot",
          serverUrl: "https://caldav.example.test",
          username: "member@example.test",
          password: "app-password",
        },
      ],
      ["meetingCalendar/complete", { code: "fake-code", state: "fake-state" }],
      ["meetingCalendar/autoJoin", { botId: "missing-bot", enabled: true }],
      ["meetingCalendar/select", { botId: "missing-bot", eventId: "missing-event", scope: "once" }],
      ["meetingCalendar/skip", { botId: "missing-bot", eventId: "missing-event" }],
      ["meetingCalendar/removeSeries", { botId: "missing-bot", eventId: "missing-event" }],
      ["meetingCalendar/disconnect", {}],
      ["spaces/create", { name: "Nope" }],
      ["spaces/rename", { spaceId: "missing-space", name: "Nope" }],
      ["spaces/remove", { spaceId: "missing-space" }],
      ["spaces/members/list", { spaceId: "missing-space" }],
      [
        "spaces/members/setEnrollment",
        { spaceId: "missing-space", spaceName: "Team", enabled: true },
      ],
      ["spaces/members/add", { spaceId: "missing-space", userId: "missing-user" }],
      ["spaces/members/remove", { spaceId: "missing-space", userId: "missing-user" }],
      ["spaces/members/leave", { spaceId: "missing-space" }],
      ["spaces/invites/create", { spaceId: "missing-space" }],
      ["spaces/invites/preview", { token: "missing-token" }],
      ["spaces/invites/accept", { token: "missing-token" }],
      ["spaces/invites/cancel", { spaceId: "missing-space" }],
      ["organizations/list"],
      ["organizations/integrations"],
      [
        "organizations/setPolicy",
        { organizationId: "missing-organization", key: "allowGuests", allowed: false },
      ],
      ["organizations/vault/list"],
      ["organizations/vault/settings"],
      ["organizations/vault/revokeSession", { loginId: "missing-login" }],
      [
        "organizations/vault/signIn",
        {
          loginId: "missing-login",
          url: "https://example.test",
          steps: [
            { kind: "fill", role: "textbox", name: "Password", text: "fake-password" },
            { kind: "click", role: "button", name: "Sign in" },
            { kind: "wait", role: "heading", name: "Account" },
          ],
        },
      ],
      ["organizations/vault/create", { origin: "https://example.test", name: "Test", botIds: [] }],
      ["organizations/vault/setAgents", { loginId: "missing-login", botIds: [] }],
      ["organizations/vault/remove", { loginId: "missing-login" }],
      ["organizations/create", { name: "Nope" }],
      ["organizations/rename", { organizationId: "missing-organization", name: "Nope" }],
      ["organizations/remove", { organizationId: "missing-organization" }],
      ["organizations/members/list", { organizationId: "missing-organization" }],
      [
        "organizations/members/setBudget",
        { organizationId: "missing-organization", userId: "missing-user", budgetCents: 100 },
      ],
      [
        "organizations/members/setRole",
        { organizationId: "missing-organization", userId: "missing-user", role: "member" },
      ],
      [
        "organizations/members/remove",
        { organizationId: "missing-organization", userId: "missing-user" },
      ],
      [
        "organizations/members/addAllowedDomain",
        { organizationId: "missing-organization", domain: "example.test" },
      ],
      [
        "organizations/members/removeAllowedDomain",
        { organizationId: "missing-organization", domain: "example.test" },
      ],
      [
        "organizations/invitations/create",
        { organizationId: "missing-organization", email: "nobody@example.test" },
      ],
      [
        "organizations/invitations/createMany",
        { organizationId: "missing-organization", emails: ["nobody@example.test"] },
      ],
      [
        "organizations/invitations/cancel",
        { organizationId: "missing-organization", invitationId: "missing-invitation" },
      ],
      ["organizations/invitations/preview", { invitationId: "missing-invitation" }],
      ["organizations/invitations/accept", { invitationId: "missing-invitation" }],
      ["bots/list"],
      ["bots/listArchived"],
      ["phoneCalls/transcript", { callId: "00000000-0000-4000-8000-000000000000" }],
      ["phoneCalls/end", { callId: "00000000-0000-4000-8000-000000000000" }],
      ["phoneCalls/say", { callId: "00000000-0000-4000-8000-000000000000", text: "hi" }],
      ["meetings/list", { botId: "missing-bot" }],
      ["meetings/join", { botId: "missing-bot", url: "https://meet.google.com/abc-defg-hij" }],
      ["meetings/leave", { id: "missing-meeting" }],
      ["meetings/transcript", { id: "missing-meeting" }],
      ["meetings/shareTranscript", { id: "missing-meeting" }],
      ["meetings/deleteTranscript", { id: "missing-meeting" }],
      ["meetings/ask", { id: "missing-meeting", question: "What was decided?" }],
      ["bots/get", { botId: "missing-bot" }],
      ["bots/browserEgress", { botId: "missing-bot" }],
      ["bots/clearBrowserEgress", { botId: "missing-bot" }],
      ["browserSync/status"],
      ["browserSync/connect", {}],
      ["browserSync/update", { paused: true }],
      ["browserSync/removeSite", { siteKey: "example.test" }],
      ["browserSync/disconnect"],
      ["bots/create", botInput("Unauthenticated")],
      ["bots/duplicate", { botId: "missing-bot" }],
      ["bots/importPreview", { files: [{ path: "SOUL.md", content: "Calm." }] }],
      [
        "bots/importCreate",
        {
          files: [{ path: "SOUL.md", content: "Calm." }],
          name: "Nope",
          selection: { instructions: [], memory: [], skills: [] },
        },
      ],
      ["bots/update", { botId: "missing-bot", name: "Nope" }],
      ["bots/getAccess", { botId: "missing-bot" }],
      [
        "bots/distribute",
        { botId: "missing-bot", userId: "missing-user", expectedUpdatedAt: "stale" },
      ],
      ["bots/setAccess", { botId: "missing-bot", access: "space" }],
      ["bots/archive", { botId: "missing-bot" }],
      ["bots/restore", { botId: "missing-bot" }],
      ["bots/remove", { botId: "missing-bot" }],
      ["bots/removePreview", { botId: "missing-bot" }],
      ["bots/importCreate"],
      [
        "bots/importMany",
        {
          agents: [{ importKey: "import-key-1", files: [{ path: "SOUL.md", content: "Calm." }] }],
        },
      ],
      ["bots/importGroups", { groups: [{ name: "Team", botIds: ["missing-a", "missing-b"] }] }],
      ["bots/importSetupState"],
      ["bots/templates"],
      ["bots/createFromTemplate", { templateId: "morning-briefing", version: 1 }],
      ["bots/templateSharing", { botId: "missing-bot" }],
      ["bots/shareTemplate", { botId: "missing-bot", fingerprint: "seen", summary: "Summary" }],
      ["bots/unshareTemplate", { botId: "missing-bot" }],
      ["bots/templateShares", { status: "pending" }],
      ["bots/reviewTemplateShare", { id: "missing-share", decision: "approve" }],
      ["bots/reorder"],
      ["bots/restoreInstructions"],
      ["bots/setComputer"],
      ["bots/rotateWebhookSecret"],
      ["bots/ensureWebhookSecret", { botId: "missing-bot" }],
      ["bots/revealWebhookSecret", { botId: "missing-bot" }],
      ["bots/emailAddress", { botId: "missing-bot" }],
      ["bots/emailAddresses"],
      [
        "bots/setEmailRecipient",
        { botId: "missing-bot", address: "reports@example.test", allow: true },
      ],
      ["bots/unlinkEmailAddress", { botId: "missing-bot", address: "scout@bots.test" }],
      ["bots/claimEmailAddress", { botId: "missing-bot", name: "intruder" }],
      ["groups/create", { name: "Nope", botIds: ["missing-a", "missing-b"] }],
      ["groups/list"],
      ["groups/exists", { groupId: "missing-group" }],
      ["groups/get", { groupId: "missing-group" }],
      ["groups/update", { groupId: "missing-group", name: "Nope" }],
      ["groups/remove", { groupId: "missing-group" }],
      ["groups/listArchived"],
      ["groups/duplicate"],
      ["groups/archive"],
      ["groups/restore"],
      ["botSections/list"],
      ["botSections/create", { botId: "missing-bot", name: "Planning" }],
      ["botSections/update", { sectionId: "missing-section", name: "Planning" }],
      ["botSections/remove", { sectionId: "missing-section" }],
      ["threads/get", { botId: "missing-bot" }],
      ["threads/sideChats", { botId: "missing-bot" }],
      ["threads/startSideChat", { botId: "missing-bot", messageId: "missing-message" }],
      ["threads/get", { groupId: "missing-group" }],
      ["threads/messages", { botId: "missing-bot", before: 1 }],
      ["threads/replies", { botId: "missing-bot", messageId: "missing-message" }],
      ["threads/codeModeActivity", { threadId: "missing-thread", messageId: "missing-message" }],
      ["threads/exportMarkdown", { botId: "missing-bot" }],
      ["threads/diagnose", { botId: "missing-bot" }],
      ["threads/pins", { botId: "missing-bot" }],
      ["threads/createReplyPage", { botId: "missing-bot", messageId: "missing-message" }],
      ["threads/setPin", { botId: "missing-bot", messageId: "missing-message", pinned: true }],
      ["threads/cart", { botId: "missing-bot", expectedThreadId: "missing-thread" }],
      [
        "threads/addCartItem",
        {
          botId: "missing-bot",
          expectedThreadId: "missing-thread",
          messageId: "missing-message",
          index: 0,
        },
      ],
      [
        "threads/clearCart",
        { only: ["entry"], botId: "missing-bot", expectedThreadId: "missing-thread" },
      ],
      ["threads/subscribe", { botId: "missing-bot", cursor: -1 }],
      ["threads/send", { botId: "missing-bot", text: "Nope" }],
      [
        "threads/nativeCalendarPending",
        { botId: "missing-bot", deviceKey: "00000000-0000-4000-8000-000000000000" },
      ],
      [
        "threads/nativeCalendarClaim",
        {
          id: "missing",
          runId: "missing",
          threadId: "missing",
          deviceKey: "00000000-0000-4000-8000-000000000000",
        },
      ],
      [
        "threads/nativeCalendarResult",
        {
          id: "missing",
          runId: "missing",
          threadId: "missing",
          deviceKey: "00000000-0000-4000-8000-000000000000",
          response: { status: "cancelled" },
        },
      ],
      ["threads/send", { groupId: "missing-group", text: "Nope" }],
      [
        "threads/sendWithRoutines",
        { botId: "missing-bot", clientNonce: "nope", routineIds: ["missing-routine"] },
      ],
      [
        "threads/skipImage",
        { botId: "missing-bot", messageId: "missing-message", artifactId: "missing-artifact" },
      ],
      ["threads/stop", { botId: "missing-bot" }],
      ["threads/stopHelper", { botId: "missing-bot", messageId: "missing-message" }],
      ["threads/retry", { botId: "missing-bot", runId: "missing-run" }],
      ["threads/clear", { botId: "missing-bot" }],
      ["threads/followUp", { botId: "missing-bot", text: "Nope" }],
      [
        "threads/answer",
        {
          botId: "missing-bot",
          runId: "missing-run",
          messageId: "missing-message",
          answer: "Nope",
        },
      ],
      [
        "threads/answerToolQuestion",
        { botId: "missing-bot", messageId: "missing-message", action: "decline" },
      ],
      ["threads/markRead", { botId: "missing-bot" }],
      ["threads/markUnread", { botId: "missing-bot" }],
      ["threads/snooze", { botId: "missing-bot", until: null }],
      ["threads/mute", { botId: "missing-bot", muted: true }],
      ["threads/head"],
      ["threads/react"],
      ["threads/endCall"],
      ["threads/answerCall"],
      ["threads/confirmCallAnswer"],
      ["threads/releaseCallAnswer"],
      ["threads/declineCall"],
      ["threads/answer"],
      ["computer/status", { botId: "missing-bot" }],
      ["computer/boot", { botId: "missing-bot" }],
      ["computer/stop", { botId: "missing-bot" }],
      ["computer/keepAwake", { botId: "missing-bot", computerId: "missing-computer", hours: 1 }],
      ["computer/localSize/get", { botId: "missing-bot" }],
      ["computer/localSize/set", { botId: "missing-bot", memoryGb: 4, cpus: 2 }],
      ["computer/takeover", { botId: "missing-bot" }],
      ["computer/release", { botId: "missing-bot" }],
      ["computer/input", { botId: "missing-bot", kind: "key", payload: { key: "A" } }],
      ["computer/files", { botId: "missing-bot", path: "/" }],
      ["computer/readFile", { botId: "missing-bot", path: "MEMORY.md" }],
      ["computer/screenUrl", { botId: "missing-bot" }],
      ["computer/preview", { botId: "missing-bot" }],
      ["computer/heartbeat", { botId: "missing-bot" }],
      ["computer/recover"],
      ["computer/reset"],
      ["computer/restart", { botId: "missing-bot", expectedComputerId: "missing-computer" }],
      ["computer/erase", { botId: "missing-bot", expectedComputerId: "missing-computer" }],
      ["computer/update"],
      ["computer/updates"],
      ["computer/releaseInterrupted"],
      ["computer/dismissUpdate"],
      ["computer/dismissDiskWarning", { botId: "missing-bot" }],
      ["computer/homeVersions", { botId: "missing-bot" }],
      ["computer/restoreHomeVersion", { botId: "missing-bot", versionId: "missing-version" }],
      ["computer/downloadFile"],
      ["computer/uploadFile"],
      ["computer/terminalUrl"],
      ["computer/commands"],
      ["computerProvider/get"],
      ["computerProvider/update", { provider: "default" }],
      ["computerProvider/account/get"],
      ["computerProvider/account/update", { provider: "default" }],
      ["computerProvider/account/signIn/begin", { provider: "boat" }],
      ["computerProvider/account/signIn/complete", { state: "fake-state", code: "fake-code" }],
      ["memory/list", {}],
      ["memory/budget", { botId: "missing-bot" }],
      ["memory/update", { documentId: "missing-memory", content: "Nope" }],
      ["memory/exportMarkdown", {}],
      ["memory/remove"],
      ["memory/suggestions", { botId: "missing-bot" }],
      ["memory/reviewSuggestion", { suggestionId: "missing-suggestion", decision: "reject" }],
      ["memory/providerConfig"],
      ["memory/providers"],
      ["memory/connectProvider"],
      ["memory/updateProvider"],
      ["memory/setDefaultScope"],
      ["memory/disconnectProvider"],
      ["routines/list", { botId: "missing-bot" }],
      [
        "routines/stopRun",
        { botId: "missing-bot", routineId: "missing-routine", runId: "missing-run" },
      ],
      ["routines/mcpEventServers", { botId: "missing-bot" }],
      ["routines/mcpEventTypes", { botId: "missing-bot", serverId: "missing-server" }],
      ["routines/listForMentions", { botIds: ["missing-bot"] }],
      ["routines/create", routineInput("missing-bot")],
      ["routines/update", { routineId: "missing-routine", name: "Nope" }],
      ["routines/remove", { routineId: "missing-routine" }],
      ["routines/testRun", { routineId: "missing-routine" }],
      ["routines/runFromPage"],
      ["routines/history"],
      ["scratchpad/list", { botId: "missing-bot" }],
      ["scratchpad/create", { botId: "missing-bot", title: "Nope" }],
      ["scratchpad/update", { itemId: "missing-item", title: "Nope" }],
      ["scratchpad/remove", { itemId: "missing-item" }],
      ["skills/list", { botId: "missing-bot" }],
      ["skills/get", { skillId: "missing-skill" }],
      ["skills/start", { botId: "missing-bot", goal: "Demonstrate export" }],
      [
        "skills/appendEvent",
        {
          skillId: "missing-skill",
          event: { at: new Date().toISOString(), kind: "key", key: "a" },
        },
      ],
      ["skills/snapshot", { skillId: "missing-skill" }],
      ["skills/stop", { skillId: "missing-skill" }],
      ["skills/updateDraft", { skillId: "missing-skill", playbook: skillPlaybookInput() }],
      ["skills/save", { skillId: "missing-skill" }],
      ["skills/testRun", { skillId: "missing-skill" }],
      ["skills/remove", { skillId: "missing-skill" }],
      ["skills/appendEvent"],
      ["agentSkills/list"],
      ["agentSkills/get", { skillId: "missing-skill" }],
      ["agentSkills/create", { name: "Unauthenticated", description: "Nope", body: "Steps" }],
      ["agentSkills/update", { skillId: "missing-skill", description: "Nope" }],
      ["agentSkills/remove", { skillId: "missing-skill" }],
      ["agentSkills/history", { skillId: "missing-skill" }],
      ["agentSkills/lastEdit", { skillId: "missing-skill" }],
      [
        "agentSkills/setEditUndone",
        { skillId: "missing-skill", editId: "missing-edit", undone: true },
      ],
      ["capabilities/list"],
      ["capabilities/sourcePresets"],
      ["capabilities/deviceFlow/begin", { presetId: "github" }],
      ["capabilities/deviceFlow/poll", { sessionToken: "invalid" }],
      ["capabilities/install", capabilityInput("Unauthenticated")],
      ["capabilities/remove", { id: "missing-capability" }],
      ["capabilities/catalogSearch"],
      ["capabilities/pluginParts"],
      ["capabilities/pluginPreview"],
      ["connections/catalog", {}],
      ["connections/list"],
      ["connections/begin", connectionInput("Unauthenticated")],
      ["connections/beginForOrganization", connectionInput("Unauthenticated")],
      ["connections/reconnectOrganization", { connectionId: "missing-connection" }],
      ["connections/complete", { connectionId: "missing-connection" }],
      ["connections/revoke", { connectionId: "missing-connection" }],
      ["connections/rename"],
      ["connections/tools"],
      ["approvalRules/list"],
      ["approvalRules/effective"],
      ["approvalRules/set", { effect: "deny", matchKind: "tool", matchValue: "gmail_send_email" }],
      ["approvalRules/remove", { id: "missing-rule" }],
      ["artifacts/list", { botId: "missing-bot" }],
      ["artifacts/listSpace"],
      ["artifacts/listVersions"],
      ["artifacts/create"],
      ["artifacts/get"],
      ["artifacts/getById"],
      ["artifacts/remove"],
      ["artifacts/removeMany"],
      ["artifacts/markUp"],
      ["pageReviews/list"],
      ["pageReviews/get"],
      ["pageReviews/grants"],
      ["pageReviews/grant"],
      ["pageReviews/revoke"],
      ["pageReviews/comments"],
      ["pageReviews/comment"],
      ["pageReviews/resolve"],
      ["pageReviews/askRevision"],
      ["pageReviews/draft"],
      ["pageReviews/publish"],
      ["pageReviews/saveState"],
      ["pageReviews/image"],
      ["pages/list"],
      ["pages/chatPins"],
      ["pages/get"],
      ["pages/rename"],
      ["pages/setVisibility"],
      ["pages/pin"],
      ["pages/remove"],
      ["pageApps/install"],
      ["pageApps/remove"],
      ["pins/list"],
      ["pins/pin", { pageId: "missing-page" }],
      ["pins/unpin", { pageId: "missing-page" }],
      ["pins/reorder", { pinIds: ["missing-pin"] }],
      ["collections/list", {}],
      ["collections/get", { collectionId: "missing-collection" }],
      [
        "collections/create",
        {
          name: "Test",
          fields: [{ id: "title", name: "Title", type: "text" }],
        },
      ],
      ["collections/update", { collectionId: "missing-collection", name: "Test" }],
      ["collections/archive", { collectionId: "missing-collection" }],
      ["collections/records/list", { collectionId: "missing-collection" }],
      ["collections/records/save", { collectionId: "missing-collection", values: {} }],
      [
        "collections/records/archive",
        { collectionId: "missing-collection", recordId: "missing-record" },
      ],
      [
        "collections/records/relations",
        { collectionId: "missing-collection", recordId: "missing-record" },
      ],
      [
        "collections/records/activities",
        { collectionId: "missing-collection", recordId: "missing-record" },
      ],
      ["calendar/range", { from: "2026-06-01T00:00:00.000Z", to: "2026-06-30T00:00:00.000Z" }],
      ["calendar/createEntry", { title: "Test", startsAt: "2026-06-01T10:00:00.000Z" }],
      ["calendar/updateEntry", { recordId: "missing-record", title: "Test" }],
      ["calendar/deleteEntry", { recordId: "missing-record" }],
      ["mail/mailboxes"],
      ["mail/threads", { folder: "inbox" }],
      ["mail/thread", { mailboxId: "missing-bot", threadId: "missing-thread" }],
      ["mail/setThreadState", { mailboxId: "missing-bot", threadId: "missing-thread", read: true }],
      [
        "mail/send",
        { mailboxId: "missing-bot", to: ["user@example.test"], subject: "Hi", text: "Hello" },
      ],
      ["mail/labels/list", { mailboxId: "missing-bot" }],
      ["mail/labels/create", { mailboxId: "missing-bot", name: "Important" }],
      ["mail/labels/delete", { mailboxId: "missing-bot", labelId: "missing-label" }],
      [
        "mail/labels/setOnThread",
        { mailboxId: "missing-bot", threadId: "missing-thread", labelIds: [] },
      ],
      ["pages/ask"],
      ["pages/routineAction"],
      ["pages/readSource"],
      ["pages/followSource"],
      ["pages/readCollection"],
      ["pages/writeCollection"],
      ["pages/followCollections"],
      ["usage/list"],
      ["usage/summary"],
      ["usage/limits"],
      ["usage/breakdown", {}],
      ["export/bot", { botId: "missing-bot" }],
      ["export/accountPage"],
      ["export/accountToken"],
      ["notifications/subscribe"],
      ["notifications/subscribeCalls"],
      ["notifications/declineIncomingCall", { callId: "00000000-0000-4000-8000-000000000001" }],
      [
        "notifications/registerCallPush",
        {
          deviceId: "00000000-0000-4000-8000-000000000002",
          platform: "android",
          expoToken: "ExponentPushToken[not-real]",
        },
      ],
      ["notifications/registerPush", { token: "ExponentPushToken[not-real]" }],
      ["notifications/unregisterPush"],
      ["notifications/followWorkActivity", { token: "ab".repeat(32) }],
      ["notifications/registerDesktopPush", { token: "0".repeat(64) }],
      ["notifications/registerWorkActivityStarts", { token: "ab".repeat(32) }],
      ["search/query", { q: "anything" }],
      ["voice/catalog"],
      ["voice/status"],
      ["voice/credentials"],
      ["voice/connect", { provider: "elevenlabs", apiKey: "not-a-real-key" }],
      ["voice/disconnect", { provider: "elevenlabs" }],
      ["voice/setVoice", { voiceId: "missing-voice" }],
      ["voice/voices", {}],
      ["voice/lookupVoice", { provider: "fish-audio", voiceId: "missing-voice" }],
      ["voice/models", { provider: "openrouter" }],
      ["voice/prepare", { text: "Nope" }],
      ["voice/setSpeechModel"],
      ["voice/setRealtimeModel"],
      ["analytics/screen"],
      ["analytics/desktopCheckout", { step: "opened" }],
      ["analytics/voiceTiming"],
      ["analytics/changelog"],
      ["analytics/onboardingChecklist"],
      ["analytics/modelSignInStep"],
      ["analytics/starterCreditRecovery"],
      ["aiConsent/status"],
      ["aiConsent/allow"],
      ["aiConsent/decline"],
      ["aiConsent/revoke"],
      ["billing/status"],
      ["billing/computerUsage"],
      ["billing/accountDeletion"],
      ["cloudComputers/size/get", { scope: "account" }],
      ["cloudComputers/size/set", { scope: "account", size: "standard" }],
      ["localComputers/size/get"],
      ["localComputers/size/set", { memoryGb: 4, cpus: 2 }],
      ["billing/refresh"],
      ["billing/selectFunding"],
      ["billing/purchaseCredits"],
      ["billing/setMonthlyCredits"],
      ["billing/checkout"],
      ["billing/startStorePurchase"],
      ["billing/abandonStorePurchase"],
      ["billing/verifyStorePurchase", { purchaseToken: "test" }],
      ["billing/portal"],
      ["billing/endTrial"],
      ["billing/switchToYearly"],
      ["billing/changeTier"],
      ["billing/renewTrial"],
      ["billing/claimReferral"],
      ["billing/redeemCreditCode", { code: "NOT-A-REAL-CODE" }],
      ["accessGrants/list"],
      ["accessGrants/codes"],
      ["accessGrants/create"],
      ["accessGrants/revoke"],
      ["releaseFreshness"],
      ["preferences/update"],
      ["preferences/adoptTimezone"],
      ["bootstrap"],
      ["security/events"],
      ["audit/events"],
      ["availability/set"],
      ["availability/items"],
      ["availability/chooseForSpace"],
      ["marketplace/catalog"],
      ["marketplace/skillDirectorySearch", { query: "test" }],
      ["marketplace/review"],
      ["marketplace/submissions"],
      ["marketplace/submissionCounts"],
      ["mcp/servers/list"],
      ["mcp/servers/spaceAccess"],
      ["mcp/servers/create"],
      ["mcp/servers/createForBots"],
      ["mcp/servers/createInSpaces"],
      ["mcp/servers/createForOrganization"],
      ["mcp/servers/connect"],
      ["mcp/servers/addAccount"],
      ["mcp/servers/update"],
      ["mcp/servers/save"],
      ["mcp/servers/remove"],
      ["mcp/servers/test"],
      ["mcp/servers/tools"],
      ["mcp/servers/organizationTools"],
      ["mcp/servers/agents"],
      ["mcp/assignments/list"],
      ["mcp/assignments/all"],
      ["mcp/assignments/approve"],
      ["mcp/assignments/dismiss"],
      ["mcp/assignments/replace"],
      ["mcp/oauth/begin"],
      ["mcp/oauth/complete"],
      ["mcp/oauth/sessionSpace"],
      ["mcp/oauth/disconnect"],
      ["onboarding/signupSurvey"],
      ["onboarding/checklist"],
      ["onboarding/firstBot"],
      ["onboarding/start"],
      ["onboarding/promptFocus"],
      ["onboarding/choose"],
      ["onboarding/dismissFocus"],
      ["onboarding/appConnected"],
      ["integrationSetup/get"],
      ["integrationSetup/save"],
      ["messaging/installations/list"],
      ["messaging/installations/start"],
      ["messaging/installations/complete", { state: "state", code: "code" }],
      ["messaging/installations/remove"],
      ["messaging/installations/setBot"],
      ["messaging/status"],
      ["messaging/link/start"],
      ["messaging/identities/setBot"],
      ["messaging/identities/unlink"],
      ["messaging/channels/list"],
      ["messaging/channels/respond"],
      ["messaging/channels/leave"],
      ["messaging/connections/list"],
      ["messaging/connections/respond"],
      ["messaging/connections/revoke"],
      ["messaging/personal/list"],
      ["messaging/personal/prepare", { provider: "linq" }],
      ["messaging/personal/save"],
      ["messaging/personal/remove"],
      ["messaging/deployment/list"],
      ["messaging/deployment/save"],
      ["messaging/deployment/setEnabled"],
      ["messaging/deployment/remove"],
      ["trustedLinkSites/list"],
      ["trustedLinkSites/trust"],
      ["trustedLinkSites/remove"],
      ["autoReview/get"],
      ["autoReview/set"],
      ["spaceSettings/browser"],
      ["spaceSettings/setBrowser"],
      ["spaceSettings/overrides"],
      ["spaceSettings/setOverride"],
      ["spacePolicy/get"],
      ["spacePolicy/save"],
      ["links/favicon"],
      ["runs/list"],
      ["paymentWallet/status"],
      ["paymentWallet/connect"],
      ["paymentWallet/disconnect"],
      ["spendingLimit/get"],
      ["spendingLimit/set", { limit: null }],
      ["spendingLimit/payments"],
      ["credentialProviders/status"],
      ["credentialProviders/connect"],
      ["credentialProviders/createPairing"],
      ["credentialProviders/sync"],
      ["credentialProviders/disconnect"],
      ["credentialProviders/logins"],
      ["credentialProviders/saveLogin"],
      ["botAvatars/generation"],
      ["botAvatars/createDesigner"],
      ["externalConversations/updatePolicy"],
      ["externalConversations/botChoices", { externalConversationId: "missing-conversation" }],
      ["externalConversations/asks", { externalConversationId: "missing-conversation" }],
      ["externalConversations/answer"],
      ["agentSecrets/list"],
      ["agentSecrets/put"],
      ["agentSecrets/remove"],
      ["vault/list"],
      ["vault/bots"],
      ["vault/put"],
      ["vault/reveal"],
      ["vault/activity"],
      ["vault/import"],
      ["vault/remove"],
      ["botSecrets/list"],
      ["botSecrets/put"],
      ["botSecrets/remove"],
    ]);

    const results = await Promise.all(
      calls.map(async ([procedure, input]) => ({
        procedure,
        response: await raw(app, "", procedure, input),
      })),
    );

    for (const { procedure, response } of results) {
      expect(response.status, procedure).toBe(401);
    }
  });

  it("refuses cart reads and writes for the chat shown before a mode switch", async () => {
    const cookie = await signup(app, `cart-mode-${stamp}@rakazo.test`, "Owner");
    const { id: botId } = await rpc<Bot>(app, cookie, "bots/create", botInput("Shopper"));
    const cartTarget = async () => ({
      botId,
      expectedThreadId: (await rpc<{ threadId: string }>(app, cookie, "threads/head", { botId }))
        .threadId,
    });
    const add = async (target: Awaited<ReturnType<typeof cartTarget>>, title: string) => {
      const card = await db.message.create({
        data: {
          threadId: target.expectedThreadId,
          seq: 10,
          role: "bot",
          blocks: [
            {
              kind: "products",
              items: [
                {
                  title,
                  href: "https://shop.example.test/product",
                  images: ["https://shop.example.test/product.png"],
                },
              ],
            },
          ],
        },
      });
      await rpc(app, cookie, "threads/addCartItem", {
        ...target,
        messageId: card.id,
        index: 0,
      });
      return card.id;
    };
    const shared = await cartTarget();
    await add(shared, "Shared cart");
    await rpc(app, cookie, "bots/update", { botId, conversationMode: "private" });
    const current = await cartTarget();
    expect(current.expectedThreadId).not.toBe(shared.expectedThreadId);
    const messageId = await add(current, "Private cart");
    for (const [path, input] of [
      ["threads/cart", shared],
      ["threads/addCartItem", { ...shared, messageId, index: 0 }],
      ["threads/clearCart", { ...shared, only: ["entry"] }],
    ] as const) {
      expect((await raw(app, cookie, path, input)).status, path).toBe(409);
    }
    expect(await rpc(app, cookie, "threads/cart", current)).toMatchObject([{ messageId }]);
  });

  it("prevents one user from reading or mutating another user's resources", async () => {
    const owner = await signup(app, `owner-authz-${stamp}@rakazo.test`, "Authorization Owner");
    const intruder = await signup(
      app,
      `intruder-authz-${stamp}@rakazo.test`,
      "Authorization Intruder",
    );
    const ownerActor = await rpc<Actor>(app, owner, "me");
    const intruderActor = await rpc<Actor>(app, intruder, "me");
    expect(ownerActor.spaceId).not.toBe(intruderActor.spaceId);

    const ownerBot = await rpc<Bot>(app, owner, "bots/create", botInput("Owner Bot"));
    const ownerComputerId = (await db.bot.findUniqueOrThrow({ where: { id: ownerBot.id } }))
      .computerId!;
    const intruderBot = await rpc<Bot>(app, intruder, "bots/create", botInput("Intruder Bot"));
    const ownerRoutine = await rpc<{ id: string }>(
      app,
      owner,
      "routines/create",
      routineInput(ownerBot.id),
    );
    const ownerScratchpad = await rpc<{ id: string }>(app, owner, "scratchpad/create", {
      botId: ownerBot.id,
      title: "Owner open work",
      notes: "private",
    });
    const ownerSkill = await db.taughtSkill.create({
      data: {
        spaceId: ownerActor.spaceId,
        botId: ownerBot.id,
        userId: ownerActor.userId,
        name: "Owner Skill",
        goal: "Owner-only skill",
        status: "saved",
        playbook: skillPlaybookInput(),
        recording: { events: [], snapshots: [] },
      },
    });
    const ownerAgentSkill = await rpc<{ id: string }>(app, owner, "agentSkills/create", {
      name: "Owner Recipe",
      description: "Owner-only shared skill",
      body: "1. Do the private thing.",
    });
    const ownerCapability = await rpc<{ id: string }>(
      app,
      owner,
      "capabilities/install",
      capabilityInput("Owner Capability"),
    );
    const ownerConnection = await rpc<{ connectionId: string }>(
      app,
      owner,
      "connections/begin",
      connectionInput("Owner Connection"),
    );
    const ownerMemory = await db.memoryDocument.create({
      data: {
        spaceId: ownerActor.spaceId,
        userId: ownerActor.userId,
        botId: ownerBot.id,
        scope: "bot",
        path: "PRIVATE.md",
        content: "owner-only-memory",
      },
    });
    const ownerArtifact = await db.artifact.create({
      data: {
        spaceId: ownerActor.spaceId,
        userId: ownerActor.userId,
        botId: ownerBot.id,
        name: "owner-secret.txt",
        mimeType: "text/plain",
        size: 17,
        hash: "sha256:not-a-real-hash",
        storageKey: "test/owner-secret.txt",
      },
    });
    const ownerThread = await db.thread.findUniqueOrThrow({
      where: { botId: ownerBot.id },
    });
    const ownerRun = await asSystem(handles.prisma).run.create({
      data: {
        spaceId: ownerActor.spaceId,
        userId: ownerActor.userId,
        botId: ownerBot.id,
        threadId: ownerThread.id,
        prompt: "owner prompt",
        status: "waiting_input",
        trigger: "user",
      },
    });

    const botIdCalls: Array<[string, unknown]> = [
      ["bots/get", { botId: ownerBot.id }],
      ["bots/browserEgress", { botId: ownerBot.id }],
      ["bots/clearBrowserEgress", { botId: ownerBot.id }],
      ["bots/duplicate", { botId: ownerBot.id }],
      ["bots/update", { botId: ownerBot.id, name: "Stolen Bot" }],
      ["bots/getAccess", { botId: ownerBot.id }],
      [
        "bots/distribute",
        { botId: ownerBot.id, userId: "missing-user", expectedUpdatedAt: "stale" },
      ],
      ["bots/setAccess", { botId: ownerBot.id, access: "space" }],
      ["bots/archive", { botId: ownerBot.id }],
      ["bots/restore", { botId: ownerBot.id }],
      ["bots/emailAddress", { botId: ownerBot.id }],
      [
        "bots/setEmailRecipient",
        { botId: ownerBot.id, address: "reports@example.test", allow: true },
      ],
      ["bots/unlinkEmailAddress", { botId: ownerBot.id, address: "scout@bots.test" }],
      ["bots/claimEmailAddress", { botId: ownerBot.id, name: "intruder-claim" }],
      ["threads/get", { botId: ownerBot.id }],
      ["threads/sideChats", { botId: ownerBot.id }],
      ["threads/startSideChat", { botId: ownerBot.id, messageId: "missing-message" }],
      ["threads/messages", { botId: ownerBot.id, before: 1 }],
      ["threads/replies", { botId: ownerBot.id, messageId: "missing-message" }],
      ["threads/exportMarkdown", { botId: ownerBot.id }],
      ["threads/diagnose", { botId: ownerBot.id }],
      ["threads/pins", { botId: ownerBot.id }],
      ["threads/createReplyPage", { botId: ownerBot.id, messageId: "missing-message" }],
      ["threads/setPin", { botId: ownerBot.id, messageId: "missing-message", pinned: true }],
      ["threads/cart", { botId: ownerBot.id, expectedThreadId: ownerThread.id }],
      [
        "threads/addCartItem",
        {
          botId: ownerBot.id,
          expectedThreadId: ownerThread.id,
          messageId: "missing-message",
          index: 0,
        },
      ],
      [
        "threads/clearCart",
        { only: ["entry"], botId: ownerBot.id, expectedThreadId: ownerThread.id },
      ],
      ["threads/subscribe", { botId: ownerBot.id, cursor: -1 }],
      ["threads/send", { botId: ownerBot.id, text: "intruder message" }],
      ["threads/send", { botId: ownerBot.id, artifactIds: [ownerArtifact.id] }],
      ["threads/stop", { botId: ownerBot.id }],
      ["threads/stopHelper", { botId: ownerBot.id, messageId: "missing-message" }],
      ["threads/retry", { botId: ownerBot.id, runId: ownerRun.id }],
      ["threads/clear", { botId: ownerBot.id }],
      ["threads/followUp", { botId: ownerBot.id, text: "intruder follow-up" }],
      [
        "threads/answer",
        {
          botId: ownerBot.id,
          runId: ownerRun.id,
          messageId: "missing-message",
          answer: "intruder answer",
        },
      ],
      [
        "threads/answerToolQuestion",
        { botId: ownerBot.id, messageId: "missing-message", action: "decline" },
      ],
      ["threads/markRead", { botId: ownerBot.id }],
      ["threads/markUnread", { botId: ownerBot.id }],
      ["threads/snooze", { botId: ownerBot.id, until: null }],
      ["computer/status", { botId: ownerBot.id }],
      ["computer/boot", { botId: ownerBot.id }],
      ["computer/stop", { botId: ownerBot.id }],
      ["computer/keepAwake", { botId: ownerBot.id, computerId: ownerComputerId, hours: 1 }],
      ["computer/localSize/get", { botId: ownerBot.id }],
      ["computer/localSize/set", { botId: ownerBot.id, memoryGb: 4, cpus: 2 }],
      ["computer/restart", { botId: ownerBot.id, expectedComputerId: ownerComputerId }],
      ["computer/erase", { botId: ownerBot.id, expectedComputerId: ownerComputerId }],
      ["computer/takeover", { botId: ownerBot.id }],
      ["computer/release", { botId: ownerBot.id }],
      ["computer/input", { botId: ownerBot.id, kind: "key", payload: { key: "A" } }],
      ["computer/files", { botId: ownerBot.id, path: "/" }],
      ["computer/readFile", { botId: ownerBot.id, path: "PRIVATE.md" }],
      ["computer/screenUrl", { botId: ownerBot.id }],
      ["computer/preview", { botId: ownerBot.id }],
      ["computer/heartbeat", { botId: ownerBot.id }],
      ["routines/list", { botId: ownerBot.id }],
      [
        "routines/stopRun",
        { botId: ownerBot.id, routineId: "missing-routine", runId: "missing-run" },
      ],
      ["routines/mcpEventServers", { botId: ownerBot.id }],
      ["routines/mcpEventTypes", { botId: ownerBot.id, serverId: "missing-server" }],
      ["routines/create", routineInput(ownerBot.id)],
      ["scratchpad/list", { botId: ownerBot.id }],
      ["scratchpad/create", { botId: ownerBot.id, title: "Stolen item" }],
      ["skills/list", { botId: ownerBot.id }],
      ["skills/start", { botId: ownerBot.id, goal: "Intruder demo" }],
      ["artifacts/list", { botId: ownerBot.id }],
      [
        "artifacts/create",
        {
          botId: ownerBot.id,
          name: "intruder.txt",
          mimeType: "text/plain",
          contentBase64: Buffer.from("nope").toString("base64"),
        },
      ],
      ["artifacts/get", { botId: ownerBot.id, artifactId: ownerArtifact.id }],
      [
        "artifacts/markUp",
        {
          botId: ownerBot.id,
          artifactId: ownerArtifact.id,
          marks: [{ kind: "pin", at: [0.5, 0.5] }],
          clientNonce: "intruder-markup",
        },
      ],
      ["export/bot", { botId: ownerBot.id }],
      ["voice/prepare", { text: "stolen speech", botId: ownerBot.id }],
    ];
    await Promise.all(
      botIdCalls.map(([procedure, input]) => expectDenied(app, intruder, procedure, input)),
    );

    const ownerBot2 = await rpc<Bot>(app, owner, "bots/create", botInput("Owner Bot Two"));
    const ownerGroup = await rpc<{ id: string }>(app, owner, "groups/create", {
      name: "Owner Group",
      botIds: [ownerBot.id, ownerBot2.id],
    });
    const groupCalls: Array<[string, unknown]> = [
      ["groups/get", { groupId: ownerGroup.id }],
      ["groups/update", { groupId: ownerGroup.id, name: "Stolen Group" }],
      ["groups/remove", { groupId: ownerGroup.id }],
      ["threads/get", { groupId: ownerGroup.id }],
      ["threads/messages", { groupId: ownerGroup.id, before: 1 }],
      ["threads/replies", { groupId: ownerGroup.id, messageId: "missing-message" }],
      ["threads/exportMarkdown", { groupId: ownerGroup.id }],
      ["threads/subscribe", { groupId: ownerGroup.id, cursor: -1 }],
      ["threads/send", { groupId: ownerGroup.id, text: "intruder group message" }],
      ["threads/stop", { groupId: ownerGroup.id }],
      ["threads/followUp", { groupId: ownerGroup.id, text: "intruder follow-up" }],
      ["threads/markRead", { groupId: ownerGroup.id }],
      ["threads/markUnread", { groupId: ownerGroup.id }],
      ["threads/snooze", { groupId: ownerGroup.id, until: null }],
    ];
    await Promise.all(
      groupCalls.map(([procedure, input]) => expectDenied(app, intruder, procedure, input)),
    );

    // A caller cannot pair their own bot with another workspace's run ID.
    await expectDenied(app, intruder, "threads/answer", {
      botId: intruderBot.id,
      runId: ownerRun.id,
      messageId: "missing-message",
      answer: "mixed-resource attack",
    });

    const resourceIdCalls = [
      ["routines/update", { routineId: ownerRoutine.id, name: "Stolen Routine" }],
      ["routines/remove", { routineId: ownerRoutine.id }],
      ["routines/testRun", { routineId: ownerRoutine.id }],
      [
        "threads/sendWithRoutines",
        { botId: intruderBot.id, clientNonce: "stolen", routineIds: [ownerRoutine.id] },
      ],
      [
        "threads/sendWithRoutines",
        {
          botId: intruderBot.id,
          clientNonce: "stolen-text",
          text: "intruder message",
          routineIds: [ownerRoutine.id],
        },
      ],
      ["scratchpad/update", { itemId: ownerScratchpad.id, title: "Stolen item" }],
      ["scratchpad/remove", { itemId: ownerScratchpad.id }],
      ["skills/get", { skillId: ownerSkill.id }],
      [
        "skills/appendEvent",
        { skillId: ownerSkill.id, event: { at: new Date().toISOString(), kind: "key", key: "x" } },
      ],
      ["skills/snapshot", { skillId: ownerSkill.id }],
      ["skills/stop", { skillId: ownerSkill.id }],
      ["skills/updateDraft", { skillId: ownerSkill.id, playbook: skillPlaybookInput() }],
      ["skills/save", { skillId: ownerSkill.id }],
      ["skills/testRun", { skillId: ownerSkill.id }],
      ["skills/remove", { skillId: ownerSkill.id }],
      ["agentSkills/get", { skillId: ownerAgentSkill.id }],
      ["agentSkills/update", { skillId: ownerAgentSkill.id, description: "Stolen" }],
      ["agentSkills/remove", { skillId: ownerAgentSkill.id }],
      ["agentSkills/history", { skillId: ownerAgentSkill.id }],
      ["agentSkills/lastEdit", { skillId: ownerAgentSkill.id }],
      [
        "agentSkills/setEditUndone",
        { skillId: ownerAgentSkill.id, editId: "missing-edit", undone: true },
      ],
      ["memory/update", { documentId: ownerMemory.id, content: "stolen" }],
      ["connections/complete", { connectionId: ownerConnection.connectionId }],
    ] satisfies Array<[string, unknown]>;
    await Promise.all(
      resourceIdCalls.map(([procedure, input]) => expectDenied(app, intruder, procedure, input)),
    );

    expect(await rpc<unknown[]>(app, intruder, "memory/list", { botId: ownerBot.id })).toEqual([]);
    expect(await rpc<string>(app, intruder, "memory/exportMarkdown", { botId: ownerBot.id })).toBe(
      "",
    );
    expect(await rpc<Array<{ id: string }>>(app, intruder, "capabilities/list")).not.toContainEqual(
      expect.objectContaining({ id: ownerCapability.id }),
    );
    expect(await rpc<Array<{ id: string }>>(app, intruder, "agentSkills/list")).not.toContainEqual(
      expect.objectContaining({ id: ownerAgentSkill.id }),
    );
    expect(await rpc<Array<{ id: string }>>(app, intruder, "connections/list")).not.toContainEqual(
      expect.objectContaining({ id: ownerConnection.connectionId }),
    );
    expect(
      await rpc<{ hits: unknown[] }>(app, intruder, "search/query", { q: ownerBot.name }),
    ).toEqual({ hits: [] });

    // These endpoints are deliberately idempotent for unknown IDs. Success must not mutate
    // a row in a different workspace or disclose whether it exists.
    await rpc(app, intruder, "capabilities/remove", { id: ownerCapability.id });
    await rpc(app, intruder, "connections/revoke", {
      connectionId: ownerConnection.connectionId,
    });
    expect(
      await db.capabilityInstall.findUnique({ where: { id: ownerCapability.id } }),
    ).not.toBeNull();
    expect(
      await asSystem(handles.prisma).connection.findUniqueOrThrow({
        where: { id: ownerConnection.connectionId },
      }),
    ).toMatchObject({ status: "connected", userId: ownerActor.userId });

    const ownerBotAfter = await asSystem(handles.prisma).bot.findUniqueOrThrow({
      where: { id: ownerBot.id },
    });
    expect(ownerBotAfter.name).toBe("Owner Bot");
    expect(
      await asSystem(handles.prisma).routine.findUniqueOrThrow({ where: { id: ownerRoutine.id } }),
    ).toMatchObject({ name: "Owner Routine" });
    expect(
      await asSystem(handles.prisma).scratchpadItem.findUniqueOrThrow({
        where: { id: ownerScratchpad.id },
      }),
    ).toMatchObject({ title: "Owner open work", notes: "private" });
    expect(
      await db.memoryDocument.findUniqueOrThrow({ where: { id: ownerMemory.id } }),
    ).toMatchObject({ content: "owner-only-memory" });

    // Destructive bot removal is checked last so an authorization regression is unmistakable.
    await expectDenied(app, intruder, "bots/removePreview", { botId: ownerBot.id });
    await expectDenied(app, intruder, "bots/remove", {
      botId: ownerBot.id,
      deleteMemories: true,
    });
    expect(
      await asSystem(handles.prisma).bot.findUnique({ where: { id: ownerBot.id } }),
    ).not.toBeNull();
  });

  it("hands a device's push token to the account that registers it last", async () => {
    const first = await signup(app, `push-first-${stamp}@rakazo.test`, "Push First");
    const second = await signup(app, `push-second-${stamp}@rakazo.test`, "Push Second");
    const firstUser = (await rpc<Actor>(app, first, "me")).userId;
    const secondUser = (await rpc<Actor>(app, second, "me")).userId;
    const device = "ExponentPushToken[shared-device]";

    await rpc(app, first, "notifications/registerPush", { token: device });
    // Another device, or unregistering, only ever touches the caller's own token.
    await rpc(app, second, "notifications/registerPush", { token: "ExponentPushToken[other]" });
    await rpc(app, second, "notifications/unregisterPush");
    await expect(loadPushToken(firstUser)).resolves.toBe(device);

    await rpc(app, second, "notifications/registerPush", { token: device });
    await expect(loadPushToken(secondUser)).resolves.toBe(device);
    await expect(loadPushToken(firstUser)).resolves.toBeUndefined();
    const multiline = await raw(app, first, "notifications/registerPush", {
      token: `${device}\nsession`,
    });
    expect(multiline.status).toBe(400);
  });

  // On the wire, the POST older phone apps send without a body arrives as an empty one.
  const emptyBody = { method: "POST", body: "" };

  it("ends the session when an older phone app signs out with an empty body", async () => {
    const phone = await phoneSession(app, `phone-sign-out-${stamp}@rakazo.test`);
    const signedOut = await app.request("/api/auth/sign-out", {
      ...emptyBody,
      headers: { ...phone.headers, "content-type": "application/json", "content-length": "0" },
    });
    expect(signedOut.status).toBe(200);
    expect(await phone.me()).toBe(401);
  });

  it("accepts the deletion-code request older apps send with no body", async () => {
    const phone = await phoneSession(app, `phone-deletion-code-${stamp}@rakazo.test`);
    const response = await app.request("/api/auth/request-account-deletion", {
      ...emptyBody,
      headers: { ...phone.headers, "content-length": "0" },
    });
    // A password account reaches the endpoint, which offers deletion by password instead.
    expect(await response.json()).toMatchObject({ code: "EMAIL_DELETION_UNAVAILABLE" });
  });

  it("still rejects a malformed auth body", async () => {
    const phone = await phoneSession(app, `phone-malformed-${stamp}@rakazo.test`);
    const response = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { ...phone.headers, "content-type": "application/json" },
      body: "{",
    });
    expect(response.status).toBe(400);
    expect(await phone.me()).toBe(200);
  });

  it("marks account and RPC replies as not cacheable, including errors", async () => {
    const email = `phone-no-store-${stamp}@rakazo.test`;
    const phone = await phoneSession(app, email);
    const rpc = (path: string, headers: Record<string, string>) =>
      app.request(`/rpc/${path}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ json: {} }),
      });
    const signIn = (password: string) =>
      app.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "rakazo://" },
        body: JSON.stringify({ email, password }),
      });
    const responses = {
      signIn: await signIn("password12"),
      wrongPassword: await signIn("wrong-pass"),
      blockedAuthPath: await app.request("/api/auth/organization/list"),
      oversizedAuthBody: await app.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(1024 * 1024) },
        body: "{}",
      }),
      me: await rpc("me", phone.headers),
      signedOutMe: await rpc("me", { origin: "rakazo://" }),
      unknownProcedure: await rpc("not-a-procedure", phone.headers),
    };

    expect(
      Object.fromEntries(
        Object.entries(responses).map(([name, response]) => [
          name,
          [response.status, response.headers.get("cache-control")],
        ]),
      ),
    ).toEqual({
      signIn: [200, "no-store"],
      wrongPassword: [401, "no-store"],
      blockedAuthPath: [404, "no-store"],
      oversizedAuthBody: [413, "no-store"],
      me: [200, "no-store"],
      signedOutMe: [401, "no-store"],
      unknownProcedure: [404, "no-store"],
    });
  });

  it("uses the bearer session over another account's session cookie", async () => {
    const a = await phoneSession(app, `phone-cookie-a-${stamp}@rakazo.test`);
    const b = await phoneSession(app, `phone-cookie-b-${stamp}@rakazo.test`);
    const both = { ...b.headers, cookie: a.cookie, "content-type": "application/json" };
    const me = () =>
      app.request("/rpc/me", { method: "POST", headers: both, body: JSON.stringify({ json: {} }) });

    const signedIn = await me();
    expect(signedIn.status).toBe(200);
    expect(await signedIn.json()).toMatchObject({ json: { userId: b.userId } });

    const signedOut = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: both,
      body: "{}",
    });
    expect(signedOut.status).toBe(200);
    expect((await me()).status).toBe(401);
    expect(await a.me()).toBe(200);
  });
});

function skillPlaybookInput() {
  return {
    whenToUse: "When needed",
    inputs: ["example"],
    steps: ["Do the thing"],
    howToCheck: "Verify result",
    whatToReturn: "Summary",
    approvalBoundaries: "Ask first",
    failureHandling: "Stop and ask",
  };
}

function capabilityInput(name: string) {
  return { kind: "skill", name, source: "test://authorization", config: {} };
}

function connectionInput(displayName: string) {
  return { provider: "SLACK", displayName };
}

function exhaustiveProtectedCalls<
  const Calls extends ReadonlyArray<readonly [ProtectedRpcPath, unknown?]>,
>(calls: Calls & (ProtectedRpcPath extends Calls[number][0] ? unknown : never)): Calls {
  return calls;
}
