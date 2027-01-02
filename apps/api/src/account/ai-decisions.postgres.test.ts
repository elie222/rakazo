import { randomUUID } from "node:crypto";
import { aiRecipient } from "@rakazo/adapters";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { modelGraph } from "@rakazo/core/node/test-model";
import { asSystem, createDb, createOrganizationForUser, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasDeploymentVoiceConsent } from "../voice/deployment-consent.js";
import { readAiDecisions, writeAiDecision } from "./ai-decisions.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && url ? describe : describe.skip;

describePostgres("AI data sharing decisions", () => {
  const userId = randomUUID();
  let db: ReturnType<typeof createDb>;
  let owner: { userId: string; spaceId: string };
  beforeAll(async () => {
    db = createDb(url!);
    const system = asSystem(db.prisma);
    await system.user.create({
      data: { id: userId, name: "Fixture", email: `${userId}@rakazo.test`, emailVerified: false },
    });
    const org = await createOrganizationForUser(system, { userId, name: "Test" });
    owner = { userId, spaceId: org.defaultSpaceId };
  });
  afterAll(async () => {
    const system = asSystem(db.prisma);
    if (owner) await system.organization.deleteMany({ where: { id: owner.spaceId } });
    await system.user.deleteMany({ where: { id: userId } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  const read = () => readAiDecisions(db.prisma, owner);
  const answer = (scope: string, key: string, decision: "ALLOWED" | "DECLINED" = "ALLOWED") =>
    writeAiDecision(db.prisma, owner, {
      decision,
      scope,
      version: AI_DISCLOSURE_VERSION,
      keys: [key],
    });
  const revoke = (key: string | null) =>
    writeAiDecision(db.prisma, owner, { decision: "UNANSWERED", key });

  it("a live voice backup loses permission on decline and can be approved again", () =>
    runAsTenant(owner, async () => {
      const key = aiRecipient({ provider: "openai", use: "voice" })!.key;
      const allowed = () =>
        hasDeploymentVoiceConsent(
          db.prisma,
          owner,
          { provider: "openai", connection: { plaintext: "fixture" } },
          { synthesize: true, transcribe: true },
        );
      const first = await read();
      await answer(first.scope, key);
      expect(await allowed()).toBe(true);
      await answer((await read()).scope, key, "DECLINED");
      expect(await allowed()).toBe(false);
      await expect(answer(first.scope, key)).rejects.toMatchObject({ code: "CONFLICT" });
      await answer((await read()).scope, key);
      expect(await allowed()).toBe(true);
    }));

  it("ignores an obsolete disclosure and keeps a Page approval scoped to the reviewed Page", () =>
    runAsTenant(owner, async () => {
      const key = "page";
      await answer((await read()).scope, key);
      await db.prisma.aiDataDecision.updateMany({
        where: { ...owner, recipientKey: key },
        data: { version: "old" },
      });
      const page = await readAiDecisions(db.prisma, owner, "one");
      expect(page.choices.has(key)).toBe(false);
      await expect(
        writeAiDecision(db.prisma, owner, {
          decision: "ALLOWED",
          scope: page.scope,
          keys: [key],
          version: AI_DISCLOSURE_VERSION,
          pageId: "two",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }));

  it("serializes competing first answers while allowing other keys from the same prompt", () =>
    runAsTenant(owner, async () => {
      const { scope } = await read();
      const results = await Promise.allSettled([
        answer(scope, "a"),
        answer(scope, "a", "DECLINED"),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results).toContainEqual(
        expect.objectContaining({
          status: "rejected",
          reason: expect.objectContaining({ code: "CONFLICT" }),
        }),
      );
      await answer(scope, "b");
      expect((await read()).choices.get("b")).toBe("ALLOWED");
    }));

  it("matches approval availability across grant and withdrawal (NoStaleApproval)", async () => {
    const { initial, follow, next } = await modelGraph("ai-consent");
    const empty = initial((state) => state.grant === 0 && state.decline === 0);
    let step = follow(empty, "Scan", "Switch");
    await runAsTenant(owner, async () => {
      const key = "delayed";
      let prompt = "";
      for (const action of [
        "Open",
        "Approve",
        "Open",
        "Write(0,FALSE)",
        "Approve",
        "Open",
        "Approve",
      ]) {
        if (action === "Approve") {
          const enabled = next(step).some((edge) => edge.action === action);
          if (!enabled) {
            await expect(answer(prompt, key)).rejects.toMatchObject({ code: "CONFLICT" });
          } else {
            await answer(prompt, key);
            step = follow(step, action);
          }
        } else {
          step = follow(step, action);
          if (action === "Open") prompt = (await read()).scope;
          else await revoke(key);
        }
        expect((await read()).choices.get(key) === "ALLOWED", action).toBe(
          step.state.decision === step.state.disclosure,
        );
      }
    });
  });

  it("keeps the Live scope through new answers and changes it on a withdrawal or new membership", () =>
    runAsTenant(owner, async () => {
      const live = async () => (await read()).liveScope;
      const first = await live();
      // Before any answer the two could be the same, and devices hold approvals of the other one.
      await db.prisma.aiDataDecision.deleteMany({ where: owner });
      expect((await read()).scope).not.toBe(first);
      await answer((await read()).scope, "voice");
      await answer((await read()).scope, "helper", "DECLINED");
      expect(await live()).toBe(first);

      await revoke("voice");
      const second = await live();
      expect(second).not.toBe(first);
      await revoke(null);
      const third = await live();
      expect([first, second]).not.toContain(third);

      const where = { spaceId_userId: owner };
      const { id } = await db.prisma.spaceMember.findUniqueOrThrow({ where });
      await db.prisma.spaceMember.update({ where, data: { id: `${id}-again` } });
      expect([first, second, third]).not.toContain(await live());
      await db.prisma.spaceMember.update({ where, data: { id } });
    }));

  it("invalidates pending prompts for unanswered recipients on individual and bulk withdrawal", () =>
    runAsTenant(owner, async () => {
      const first = await read();
      await revoke("c");
      await expect(answer(first.scope, "c")).rejects.toMatchObject({ code: "CONFLICT" });
      const second = await read();
      await revoke(null);
      await expect(answer(second.scope, "d")).rejects.toMatchObject({ code: "CONFLICT" });
      await answer((await read()).scope, "d");
      expect((await read()).choices.get("d")).toBe("ALLOWED");
    }));
});
