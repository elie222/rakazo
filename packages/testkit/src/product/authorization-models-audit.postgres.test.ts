import type { Space, SpaceNavigation } from "@rakazo/contracts";
import {
  claimSpaceDeletionForMember,
  deleteClaimedSpaceForMember,
  listClaimedSpaceComputers,
  releaseSpaceDeletionClaim,
  renewSpaceDeletionClaim,
  runAsSystem,
  runAsTenant,
  withLease,
} from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { asSystem } from "../system-db.js";
import type {
  Actor,
  App,
  AppHandles,
  Bot,
  ModelCredential,
  ModelRoleSettings,
} from "./authorization-harness.js";
import {
  botInput,
  describeAuthorization,
  phoneSession,
  raw,
  signup,
  useAuthorizationHarness,
} from "./authorization-harness.js";

describeAuthorization("API authorization: space deletion, models, and audit", () => {
  let handles: AppHandles;
  let db: AppHandles["prisma"];
  let app: App;
  const { stamp, rpc } = useAuthorizationHarness((ready) => {
    ({ handles, app, db } = ready);
  });

  it("keeps the Better Auth organization routes closed to product sessions", async () => {
    const cookie = await signup(app, `org-routes-${stamp}@rakazo.test`, "Org Routes");
    const actor = await rpc<Actor>(app, cookie, "me");
    const marker = await rpc<Space>(app, cookie, "spaces/create", { name: "Marker" });

    for (const route of ["delete", "leave", "update", "list"]) {
      const res = await app.request(`/api/auth/organization/${route}`, {
        method: route === "list" ? "GET" : "POST",
        headers: {
          ...(route === "list" ? {} : { "content-type": "application/json" }),
          cookie,
          origin: "http://127.0.0.1:5173",
        },
        body:
          route === "list"
            ? undefined
            : JSON.stringify({ organizationId: actor.spaceId, data: { name: "Renamed" } }),
      });
      expect(res.status, route).toBe(404);
    }

    await expect(
      handles.prisma.space.findMany({
        where: { id: { in: [actor.spaceId, marker.id] } },
        select: { id: true },
      }),
    ).resolves.toHaveLength(2);
    await expect(
      handles.prisma.member.count({ where: { userId: actor.userId } }),
    ).resolves.toBeGreaterThan(0);
    expect((await raw(app, cookie, "me")).status).toBe(200);
  });

  it("blocks bot creation after space deletion is claimed", async () => {
    const cookie = await signup(app, `space-race-${stamp}@rakazo.test`, "Space Race");
    const actor = await rpc<Actor>(app, cookie, "me");
    const space = await rpc<Space>(app, cookie, "spaces/create", { name: "Concurrent" });
    await asSystem(handles.prisma).computer.create({
      data: {
        spaceId: space.id,
        userId: actor.userId,
        scopeKey: `space-race-scope-${stamp}`,
        homeKey: `space-race-home-${stamp}`,
        kind: "fake",
        providerRef: `space-race-provider-${stamp}`,
      },
    });
    const deleteInput = {
      currentSpaceId: space.id,
      userId: actor.userId,
      spaceId: space.id,
    };
    // The procedures run these as a member of the Space being deleted.
    const asMember = <T>(fn: () => Promise<T>) =>
      runAsTenant({ spaceId: space.id, userId: actor.userId }, fn);

    const firstClaim = await asMember(() =>
      claimSpaceDeletionForMember(handles.prisma, deleteInput),
    );
    expect(firstClaim.recovered).toBe(false);
    expect(
      await asMember(() =>
        listClaimedSpaceComputers(handles.prisma, { ...deleteInput, claimId: firstClaim.claimId }),
      ),
    ).toEqual([expect.objectContaining({ providerRef: `space-race-provider-${stamp}` })]);
    await expect(
      asMember(() =>
        renewSpaceDeletionClaim(handles.prisma, { ...deleteInput, claimId: firstClaim.claimId }),
      ),
    ).resolves.toBe(true);
    const claimedNavigation = await rpc<SpaceNavigation>(app, cookie, "spaces/list", {}, space.id);
    expect(claimedNavigation.spaces.find((item) => item.id === space.id)).toMatchObject({
      canDelete: false,
      canRename: false,
    });
    await expect(
      raw(app, cookie, "spaces/rename", { spaceId: space.id, name: "Blocked" }, space.id),
    ).resolves.toMatchObject({ status: 409 });
    const blockedCreate = await raw(app, cookie, "bots/create", botInput("Racing bot"), space.id);
    expect(blockedCreate.ok).toBe(false);
    expect(blockedCreate.status).toBe(409);
    expect(await asSystem(handles.prisma).bot.count({ where: { spaceId: space.id } })).toBe(0);
    expect(
      await asSystem(handles.prisma).computer.findFirst({
        where: { spaceId: space.id },
        select: { providerRef: true },
      }),
    ).toEqual({ providerRef: `space-race-provider-${stamp}` });

    await handles.prisma.space.update({
      where: { id: space.id },
      data: { deletingAt: new Date(Date.now() - 6 * 60_000) },
    });
    const staleNavigation = await rpc<SpaceNavigation>(app, cookie, "spaces/list", {}, space.id);
    expect(staleNavigation.spaces.find((item) => item.id === space.id)).toMatchObject({
      canDelete: true,
      canRename: false,
    });
    await expect(
      raw(app, cookie, "spaces/rename", { spaceId: space.id, name: "Still blocked" }, space.id),
    ).resolves.toMatchObject({ status: 409 });
    await expect(
      handles.prisma.space.findUniqueOrThrow({ where: { id: space.id }, select: { name: true } }),
    ).resolves.toEqual({ name: "Concurrent" });
    const replacementClaim = await asMember(() =>
      claimSpaceDeletionForMember(handles.prisma, deleteInput),
    );
    expect(replacementClaim.recovered).toBe(true);
    // Even while holding the Space's lease, a replaced claim deletes nothing.
    await expect(
      asMember(() =>
        withLease(handles.prisma, `space-deletion:${space.id}`, { ttlMs: 60_000 }, (lease) =>
          deleteClaimedSpaceForMember(handles.prisma, {
            ...deleteInput,
            claimId: firstClaim.claimId,
            lease,
          }),
        ),
      ),
    ).rejects.toThrow("Space deletion is already in progress");
    await asMember(() =>
      releaseSpaceDeletionClaim(handles.prisma, { ...deleteInput, claimId: firstClaim.claimId }),
    );
    expect(
      await handles.prisma.space.findUnique({
        where: { id: space.id },
        select: { deletionClaimId: true },
      }),
    ).toEqual({ deletionClaimId: replacementClaim.claimId });
    await asMember(() =>
      releaseSpaceDeletionClaim(handles.prisma, {
        ...deleteInput,
        claimId: replacementClaim.claimId,
      }),
    );
    const created = await raw(app, cookie, "bots/create", botInput("After retry"), space.id);
    expect(created.ok).toBe(true);
  });

  it("keeps a space claimed after ambiguous sandbox teardown failure", async () => {
    const cookie = await signup(app, `space-teardown-${stamp}@rakazo.test`, "Teardown");
    const actor = await rpc<Actor>(app, cookie, "me");
    const space = await rpc<Space>(app, cookie, "spaces/create", { name: "Teardown" });
    await asSystem(handles.prisma).computer.create({
      data: {
        spaceId: space.id,
        userId: actor.userId,
        scopeKey: `space-teardown-scope-${stamp}`,
        homeKey: `space-teardown-home-${stamp}`,
        kind: "fake",
        providerRef: `space-teardown-provider-${stamp}`,
      },
    });
    const destroy = vi
      .spyOn(handles.sandbox, "destroy")
      .mockRejectedValueOnce(new Error("ambiguous provider failure"));

    try {
      const removed = await raw(app, cookie, "spaces/remove", { spaceId: space.id }, space.id);
      expect(removed.status).toBe(500);
      const lifecycle = await handles.prisma.space.findUnique({
        where: { id: space.id },
        select: { deletingAt: true, deletionClaimId: true },
      });
      expect(lifecycle?.deletingAt).toBeInstanceOf(Date);
      expect(lifecycle?.deletionClaimId).toBeTruthy();
      expect(
        await asSystem(handles.prisma).computer.findFirst({
          where: { spaceId: space.id },
          select: { providerRef: true },
        }),
      ).toEqual({ providerRef: `space-teardown-provider-${stamp}` });
      const blockedCreate = await raw(
        app,
        cookie,
        "bots/create",
        botInput("Blocked after teardown"),
        space.id,
      );
      expect(blockedCreate.ok).toBe(false);
    } finally {
      destroy.mockRestore();
      const lifecycle = await handles.prisma.space.findUnique({
        where: { id: space.id },
        select: { deletionClaimId: true },
      });
      if (lifecycle?.deletionClaimId) {
        await releaseSpaceDeletionClaim(handles.prisma, {
          currentSpaceId: space.id,
          spaceId: space.id,
          userId: actor.userId,
          claimId: lifecycle.deletionClaimId,
        });
      }
    }
  });

  it("times out a hung sandbox teardown without unblocking the space", async () => {
    const cookie = await signup(app, `space-deadline-${stamp}@rakazo.test`, "Deadline");
    const actor = await rpc<Actor>(app, cookie, "me");
    const space = await rpc<Space>(app, cookie, "spaces/create", { name: "Deadline" });
    await asSystem(handles.prisma).computer.create({
      data: {
        spaceId: space.id,
        userId: actor.userId,
        scopeKey: `space-deadline-scope-${stamp}`,
        homeKey: `space-deadline-home-${stamp}`,
        kind: "fake",
        providerRef: `space-deadline-provider-${stamp}`,
      },
    });
    vi.stubEnv("SPACE_TEARDOWN_TIMEOUT_MS", "50");
    const destroy = vi
      .spyOn(handles.sandbox, "destroy")
      .mockImplementation(() => new Promise(() => undefined));

    try {
      const removed = await raw(app, cookie, "spaces/remove", { spaceId: space.id }, space.id);
      expect(removed.status).toBe(500);
      const lifecycle = await handles.prisma.space.findUnique({
        where: { id: space.id },
        select: { deletingAt: true, deletionClaimId: true },
      });
      expect(lifecycle?.deletingAt).toBeInstanceOf(Date);
      expect(lifecycle?.deletionClaimId).toBeTruthy();
      const blockedCreate = await raw(
        app,
        cookie,
        "bots/create",
        botInput("Blocked during teardown"),
        space.id,
      );
      expect(blockedCreate.status).toBe(409);
    } finally {
      destroy.mockRestore();
      const lifecycle = await handles.prisma.space.findUnique({
        where: { id: space.id },
        select: { deletionClaimId: true },
      });
      if (lifecycle?.deletionClaimId) {
        await releaseSpaceDeletionClaim(handles.prisma, {
          currentSpaceId: space.id,
          spaceId: space.id,
          userId: actor.userId,
          claimId: lifecycle.deletionClaimId,
        });
      }
    }
  });

  it("keeps compatible headers encrypted and out of DTOs across reconnects", async () => {
    const cookie = await signup(app, `model-headers-${stamp}@rakazo.test`, "Model Headers");
    const actor = await rpc<Actor>(app, cookie, "me");
    const connection = {
      provider: "openai-compatible",
      modelId: "arbitrary-model",
      baseUrl: "http://localhost:8000/v1",
    };
    const connected = await rpc<ModelCredential>(app, cookie, "models/connect", {
      ...connection,
      headers: { "x-session": "fake-session-secret" },
    });
    expect(connected.headerNames).toEqual(["x-session"]);
    expect(JSON.stringify(connected)).not.toContain("fake-session-secret");
    const credential = await db.userModelCredential.findUniqueOrThrow({
      where: { id: connected.id },
    });
    const secret = await db.secret.findUniqueOrThrow({
      where: { id: credential.secretId },
    });
    expect(secret.ciphertext).not.toContain("fake-session-secret");
    await rpc(app, cookie, "models/connect", connection);
    expect(
      await runAsTenant(actor, () =>
        handles.executor.resolveModel({ userId: actor.userId, spaceId: actor.spaceId }),
      ),
    ).toMatchObject({ headers: { "x-session": "fake-session-secret" } });
    const listed = await rpc<Array<ModelCredential>>(app, cookie, "models/credentials");
    expect(listed.find((row) => row.id === connected.id)?.headerNames).toEqual(["x-session"]);
    expect(JSON.stringify(listed)).not.toContain("fake-session-secret");
    await rpc(app, cookie, "models/connect", { ...connection, headers: {} });
    expect(
      await runAsTenant(actor, () =>
        handles.executor.resolveModel({ userId: actor.userId, spaceId: actor.spaceId }),
      ),
    ).toMatchObject({ headers: {} });
    const cleared = await rpc<Array<ModelCredential>>(app, cookie, "models/credentials");
    expect(cleared.find((row) => row.id === connected.id)?.headerNames).toEqual([]);
  });

  it("validates custom thinking against the saved connection capability", async () => {
    const cookie = await signup(app, `custom-thinking-${stamp}@rakazo.test`, "Custom Thinking");
    const bot = await rpc<Bot>(app, cookie, "bots/create", botInput("Thinking Bot"));
    const connection = {
      provider: "openai-compatible",
      modelId: "arbitrary-model",
      baseUrl: "http://localhost:8000/v1",
    };
    await rpc(app, cookie, "models/connect", {
      ...connection,
      apiKey: "fake-saved-key",
      reasoning: false,
    });
    await rpc(app, cookie, "models/connect", { ...connection, reasoning: true });
    const actor = await rpc<Actor>(app, cookie, "me");
    expect(
      await runAsSystem("background job run.continue", () =>
        handles.executor.resolveModel({
          userId: actor.userId,
          spaceId: actor.spaceId,
          botId: bot.id,
        }),
      ),
    ).toMatchObject({ apiKey: "fake-saved-key", reasoning: true });
    const update = {
      botId: bot.id,
      modelProvider: connection.provider,
      modelId: connection.modelId,
    };
    expect(
      await rpc(app, cookie, "bots/update", { ...update, thinkingLevel: "low" }),
    ).toMatchObject({ thinkingLevel: "low" });
    expect(
      await rpc(app, cookie, "bots/update", { ...update, thinkingLevel: "xhigh" }),
    ).toMatchObject({ thinkingLevel: "xhigh" });
    expect(
      await rpc(app, cookie, "bots/update", { ...update, thinkingLevel: "max" }),
    ).toMatchObject({ thinkingLevel: "max" });
    await rpc(app, cookie, "models/connect", { ...connection, reasoning: false });
    expect(
      (await raw(app, cookie, "bots/update", { ...update, thinkingLevel: "low" })).status,
    ).toBe(400);
    expect(
      (await raw(app, cookie, "bots/update", { ...update, thinkingLevel: "xhigh" })).status,
    ).toBe(400);
    expect(
      await rpc(app, cookie, "bots/update", { ...update, thinkingLevel: "off" }),
    ).toMatchObject({ thinkingLevel: "off" });
  });

  it("validates per-bot model overrides against connected providers and catalog", async () => {
    const cookie = await signup(app, `bot-model-${stamp}@rakazo.test`, "Bot Model");
    const bot = await rpc<
      Bot & {
        modelProvider: string | null;
        modelId: string | null;
        thinkingLevel: string | null;
      }
    >(app, cookie, "bots/create", botInput("Model Bot"));
    await rpc(app, cookie, "models/connect", {
      provider: "xai",
      apiKey: "fake-xai-key-not-real",
      label: "xAI",
      modelId: "grok-4.6",
    });

    const updated = await rpc<
      Bot & {
        modelProvider: string | null;
        modelId: string | null;
        thinkingLevel: string | null;
      }
    >(app, cookie, "bots/update", {
      botId: bot.id,
      modelProvider: "xai",
      modelId: "grok-4.6",
      thinkingLevel: "high",
    });
    expect(updated).toMatchObject({
      modelProvider: "xai",
      modelId: "grok-4.6",
      thinkingLevel: "high",
    });

    const unknown = await raw(app, cookie, "bots/update", {
      botId: bot.id,
      modelProvider: "xai",
      modelId: "not-a-real-grok",
    });
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    expect(await unknown.text()).toMatch(/unknown model/i);

    const disconnected = await raw(app, cookie, "bots/update", {
      botId: bot.id,
      modelProvider: "anthropic",
      modelId: "claude-opus-4-6",
    });
    expect(disconnected.status).toBeGreaterThanOrEqual(400);
    expect(await disconnected.text()).toMatch(/connect/i);

    const partialClear = await raw(app, cookie, "bots/update", {
      botId: bot.id,
      modelId: null,
    });
    expect(partialClear.status).toBeGreaterThanOrEqual(400);
    expect(await partialClear.text()).toMatch(/both be set or both cleared/i);
  });

  it("keeps a bot's own fallback model through reads, copies and unrelated saves", async () => {
    const cookie = await signup(app, `bot-fallback-${stamp}@rakazo.test`, "Bot Fallback");
    const bot = await rpc<Bot>(app, cookie, "bots/create", botInput("Fallback Bot"));
    expect(bot.fallbackModel).toBeNull();
    await rpc(app, cookie, "models/connect", {
      provider: "xai",
      apiKey: "fake-xai-key-not-real",
      modelId: "grok-4.6",
    });
    const fallbackModel = { provider: "xai", modelId: "grok-4.6" };
    const update = (patch: object) =>
      raw(app, cookie, "bots/update", { botId: bot.id, ...patch }).then((res) => res.status);
    const saved = () => rpc<Bot>(app, cookie, "bots/get", { botId: bot.id });

    expect(await update({ fallbackModel })).toBe(200);
    expect(await update({ fallbackModel: { provider: "xai", modelId: "not-a-real-grok" } })).toBe(
      400,
    );
    expect(await update({ name: "Renamed Bot" })).toBe(200);
    expect(await saved()).toMatchObject({ name: "Renamed Bot", fallbackModel });
    expect(await rpc<Bot>(app, cookie, "bots/duplicate", { botId: bot.id })).toMatchObject({
      fallbackModel,
    });
    expect(await update({ fallbackModel: null })).toBe(200);
    expect((await saved()).fallbackModel).toBeNull();
  });

  it("binds a new default to the space preference credential, not a newer unused duplicate", async () => {
    const cookie = await signup(app, `model-duplicates-${stamp}@rakazo.test`, "Model Duplicates");
    const actor = await rpc<Actor>(app, cookie, "me");
    const olderSecret = await db.secret.create({
      data: {
        userId: actor.userId,
        spaceId: null,
        kind: "model",
        ciphertext: "encrypted-older-key",
      },
    });
    const newerSecret = await db.secret.create({
      data: {
        userId: actor.userId,
        spaceId: null,
        kind: "model",
        ciphertext: "encrypted-newer-key",
      },
    });
    const older = await db.userModelCredential.create({
      data: {
        userId: actor.userId,
        provider: "duplicate-provider",
        label: "Older",
        secretId: olderSecret.id,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-02T00:00:00.000Z"),
      },
    });
    const newer = await db.userModelCredential.create({
      data: {
        userId: actor.userId,
        provider: "duplicate-provider",
        label: "Newer",
        secretId: newerSecret.id,
        createdAt: new Date("2026-02-01T00:00:00.000Z"),
        updatedAt: new Date("2026-02-02T00:00:00.000Z"),
      },
    });
    await db.userModelPreference.create({
      data: { userId: actor.userId, credentialId: older.id, modelId: "older/model" },
    });

    await rpc(app, cookie, "models/setDefault", {
      provider: "duplicate-provider",
      modelId: "newer/selected",
    });

    const preferences = await db.userModelPreference.findMany({
      where: { userId: actor.userId },
    });
    const main = await rpc<ModelRoleSettings>(app, cookie, "models/role", { role: "main" });
    expect(main.primary).toMatchObject({ modelId: "newer/selected", credentialId: older.id });
    expect(preferences.find((row) => row.credentialId === older.id)).toMatchObject({
      modelId: "newer/selected",
    });
    expect(preferences.find((row) => row.credentialId === newer.id)).toBeUndefined();
    const listed = await rpc<ModelCredential[]>(app, cookie, "models/credentials");
    expect(
      listed.filter((row) => row.provider === "duplicate-provider").map((row) => row.id),
    ).toEqual([newer.id, older.id]);
  });

  it("never hands out session tokens and asks for the password before account deletion", async () => {
    const email = `sessions-${stamp}@rakazo.test`;
    const cookie = await signup(app, email, "Sessions");
    const second = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ email, password: "password12" }),
    });
    const { token } = (await second.json()) as { token: string };
    expect(token).toEqual(expect.any(String));

    const listed = await app.request("/api/auth/list-sessions", { headers: { cookie } });
    expect(listed.status).toBe(200);
    const text = await listed.text();
    const sessions = JSON.parse(text) as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(2);
    for (const session of sessions) expect(session).not.toHaveProperty("token");
    expect(text).not.toContain(token);
    const current = (await (
      await app.request("/api/auth/get-session", { headers: { cookie } })
    ).json()) as { session: Record<string, unknown> };
    expect(current.session).not.toHaveProperty("token");

    const deleted = await app.request("/api/auth/delete-user", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({}),
    });
    expect(deleted.status).toBe(400);
    expect(await handles.prisma.user.findUnique({ where: { email } })).not.toBeNull();
  });

  it("refuses an activity log export that another site started with the browser's cookies", async () => {
    const owner = await signup(app, `audit-origin-${stamp}@rakazo.test`, "Audit Origin Owner");
    const account = await rpc<Actor>(app, owner, "me");
    const { organizationId } = await db.space.findUniqueOrThrow({
      where: { id: account.spaceId },
    });
    const exports = () =>
      db.auditEvent.count({ where: { organizationId, action: "audit_log.exported" } });
    const exportLog = (headers: Record<string, string>) =>
      app.request("/api/audit-events/export", { headers });
    // Names a failing case without printing the session cookie in it.
    const caseName = (headers: Record<string, string>) =>
      JSON.stringify({ ...headers, cookie: headers.cookie ? "session" : undefined });

    // A navigation or an embedded element sends cookies with no Origin and no custom Space header
    // (and browsers omit Fetch Metadata altogether on plain-HTTP LAN installs).
    const withSpace = { cookie: owner, "x-rakazo-space-id": account.spaceId };
    const refused: Record<string, string>[] = [
      { cookie: owner },
      { cookie: owner, "x-rakazo-space-id": "   " },
      { ...withSpace, origin: "https://another.example.test" },
      { ...withSpace, "sec-fetch-site": "Cross-Site" },
      { ...withSpace, "sec-fetch-site": " same-site " },
      { ...withSpace, "sec-fetch-site": "same-site", origin: "https://another.example.test" },
    ];
    for (const headers of refused) {
      const response = await exportLog(headers);
      expect(response.status, caseName(headers)).toBe(403);
      expect(await response.text()).toBe("Forbidden");
    }
    expect(await exports()).toBe(0);

    const appOrigin = "http://127.0.0.1:5173";
    const allowed: Record<string, string>[] = [
      withSpace,
      { ...withSpace, origin: appOrigin },
      { ...withSpace, "sec-fetch-site": "same-origin" },
      { ...withSpace, "sec-fetch-site": " NONE " },
      { ...withSpace, "sec-fetch-site": "same-site", origin: appOrigin },
      { ...withSpace, "sec-fetch-site": "cross-site", origin: appOrigin },
    ];
    for (const headers of allowed) {
      const response = await exportLog(headers);
      expect(response.status, caseName(headers)).toBe(200);
      await response.text();
    }
    expect(await exports()).toBe(6);

    // A bearer token is not something a browser attaches on its own, and needs no Space header.
    const phone = await phoneSession(app, `audit-origin-phone-${stamp}@rakazo.test`);
    const bearer = await exportLog({
      authorization: phone.headers.authorization,
      origin: "https://another.example.test",
      "sec-fetch-site": "cross-site",
    });
    expect(bearer.status).toBe(200);
    await bearer.text();
  });

  it("shows an organization's whole audit log to its owners and admins, a member only their own, past deleted spaces", async () => {
    const owner = await signup(app, `audit-owner-${stamp}@rakazo.test`, "Audit Owner");
    const outsider = await signup(app, `audit-outsider-${stamp}@rakazo.test`, "Audit Outsider");
    const account = await rpc<Actor>(app, owner, "me");
    const space = await rpc<Space>(app, owner, "spaces/create", { name: "Client A" });
    await rpc(app, owner, "spaces/remove", { spaceId: space.id });

    type Page = {
      events: Array<{ action: string; spaceName: string | null; organizationId: string }>;
    };
    const actions = (page: Page) => page.events.map((event) => event.action);
    const ownLog = await rpc<Page>(app, owner, "audit/events", { spaceId: space.id });
    expect(actions(ownLog)).toEqual(["space.deleted", "space.created"]);
    expect(ownLog.events[0]?.spaceName).toBe("Client A");
    expect(actions(await rpc<Page>(app, outsider, "audit/events", { spaceId: space.id }))).toEqual(
      [],
    );
    const ownerExportHeaders = { cookie: owner, "x-rakazo-space-id": account.spaceId };
    const exported = await app.request("/api/audit-events/export", {
      headers: ownerExportHeaders,
    });
    expect(exported.status).toBe(200);
    expect(await exported.text()).toContain('"action":"space.created"');

    // Another person's event in the same organization, which a plain member must not see.
    const organizationId = ownLog.events[0]!.organizationId;
    await db.auditEvent.create({
      data: {
        organizationId,
        actorType: "user",
        actorId: "someone-else",
        action: "credential.created",
        outcome: "success",
      },
    });
    expect(actions(await rpc<Page>(app, owner, "audit/events", {}))).toContain(
      "credential.created",
    );

    await db.member.updateMany({ where: { userId: account.userId }, data: { role: "member" } });
    const memberLog = await rpc<Page>(app, owner, "audit/events", { spaceId: space.id });
    expect(actions(memberLog)).toEqual(["space.deleted", "space.created"]);
    const memberExport = await app.request("/api/audit-events/export", {
      headers: ownerExportHeaders,
    });
    expect(memberExport.status).toBe(200);
    expect(await memberExport.text()).not.toContain("credential.created");

    // A guest is not a member, so they read nothing.
    await db.member.updateMany({ where: { userId: account.userId }, data: { role: "guest" } });
    await expectForbidden(app, owner, "audit/events", {});
    expect(
      (await app.request("/api/audit-events/export", { headers: ownerExportHeaders })).status,
    ).toBe(403);
  });

  it("refuses an audit log filter or cursor with a NUL byte, before recording an export", async () => {
    const owner = await signup(app, `audit-nul-${stamp}@rakazo.test`, "Audit NUL Owner");
    const account = await rpc<Actor>(app, owner, "me");
    const { organizationId } = await db.space.findUniqueOrThrow({
      where: { id: account.spaceId },
    });
    const exports = () =>
      db.auditEvent.count({ where: { organizationId, action: "audit_log.exported" } });

    const refused = await app.request("/api/audit-events/export?action=a%00b", {
      headers: { cookie: owner, "x-rakazo-space-id": account.spaceId },
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toBe("Invalid filter");
    expect(await exports()).toBe(0);

    for (const input of [{ spaceId: "a\u0000b" }, { action: "a\u0000b" }, { cursor: "a\u0000b" }]) {
      const response = await raw(app, owner, "audit/events", input);
      expect(response.status, JSON.stringify(input)).toBe(400);
    }
    expect(await exports()).toBe(0);
  });

  it("denies server administration to every app account, including a stored former owner", async () => {
    const formerOwner = await signup(app, `former-owner-${stamp}@rakazo.test`, "Test Account");
    const other = await signup(app, `ordinary-${stamp}@rakazo.test`, "Other Account");
    const account = await rpc<Actor>(app, formerOwner, "me");
    await handles.prisma.deploymentSettings.update({
      where: { id: "default" },
      data: { ownerUserId: account.userId },
    });
    for (const cookie of [formerOwner, other]) {
      expect((await rpc<Actor>(app, cookie, "me")).isDeploymentOwner).toBe(false);
      await expectForbidden(app, cookie, "deployment/get", {});
      await expectForbidden(app, cookie, "deployment/update", { signupsEnabled: false });
      await expectForbidden(app, cookie, "security/events", {});
      await expectForbidden(app, cookie, "updater/status", {});
      await expectForbidden(app, cookie, "updater/check", {});
      await expectForbidden(app, cookie, "updater/apply", {});
      await expectForbidden(app, cookie, "integrationSetup/save", {
        provider: "composio",
        apiKey: "fake-key",
      });
      await expectForbidden(app, cookie, "models/deployment/get", {});
      await expectForbidden(app, cookie, "models/deployment/update", {
        provider: "openrouter",
        modelId: "anthropic/claude-haiku-5.5",
        apiKey: "fake-key",
      });
      await expectForbidden(app, cookie, "mcp/defaultClients/get", {});
      await expectForbidden(app, cookie, "mcp/defaultClients/save", {
        issuer: "https://auth.example.test",
        clientId: "fake-client",
        clientSecret: "fake-client-secret",
        servers: ["https://mcp.example.test"],
      });
      await expectForbidden(app, cookie, "mcp/defaultClients/remove", {
        issuer: "https://auth.example.test/",
      });
    }
  });
});

async function expectForbidden(app: App, cookie: string, procedure: string, body: unknown) {
  const response = await raw(app, cookie, procedure, body);
  expect(response.status, procedure).toBe(403);
  expect(await response.text(), procedure).toMatch(/forbidden/i);
}
