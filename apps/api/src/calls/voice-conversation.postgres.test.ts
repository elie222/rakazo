import { randomUUID } from "node:crypto";
import type { VoiceConversation, VoiceProvider } from "@rakazo/adapter-kit";
import { aiRecipient, createVoiceProvider } from "@rakazo/adapters";
import type { Actor, VoiceConversationEvent } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { resolveThreadTarget, sendThreadMessage } from "../threads/thread-target.js";
import { deploymentVoiceFromEnv } from "../voice/deployment-config.js";
import * as voice from "./voice.js";
import { converseWithBot } from "./voice-conversation.js";

describe.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL)(
  "operator-funded live call",
  () => {
    let db: ReturnType<typeof createDb>;
    let actor: Actor;
    let botId: string;
    let threadId: string;
    let deps: RouterDeps;
    const recipient = aiRecipient({ provider: "openai", use: "voice" })!;
    const model = "gpt-live-1.1";
    const input = () => ({ botId, expectedThreadId: threadId, model, offerSdp: "fixture SDP" });

    beforeAll(async () => {
      db = createDb(process.env.DATABASE_URL!);
      const identity = await runAsSystem("live voice fixture", () =>
        provisionMessagingIdentity(db.prisma, { provider: "test", address: randomUUID() }),
      );
      actor = {
        userId: identity.userId,
        spaceId: identity.spaceId,
        email: "voice@example.test",
        isDeploymentOwner: false,
      };
      await runAsTenant(actor, async () => {
        botId = identity.botId;
        threadId = (await resolveThreadTarget(db.prisma, actor, { botId })).threadId;
      });
      const price = {
        model,
        unit: "seconds",
        microsPerUnit: 1,
        maxRequestMicros: 2000,
        source: "https://example.test/rate",
        version: "fixture",
      };
      const deploymentVoice = deploymentVoiceFromEnv(
        JSON.stringify({
          provider: "openai",
          voiceId: "marin",
          connection: { plaintext: "fake-operator-key" },
          pricing: {
            synthesize: { ...price, unit: "characters", model: "gpt-4o-mini-tts" },
            transcribe: { ...price, model: "whisper-1" },
            conversation: price,
          },
        }),
      );
      deps = {
        prisma: db.prisma,
        secrets: {},
        env: { agentRuntime: "scripted", deploymentVoice },
        jobs: { enqueue: vi.fn() },
        sandbox: {},
        events: createThreadEvents(db.prisma, undefined, { catchUpMs: 10 }),
      } as unknown as RouterDeps;
    });
    afterAll(async () => {
      try {
        if (actor) {
          const system = asSystem(db.prisma);
          await system.speechCost.deleteMany({ where: { spaceId: actor.spaceId } });
          await system.space.delete({ where: { id: actor.spaceId } });
          await system.user.delete({ where: { id: actor.userId } });
        }
      } finally {
        await db?.prisma.$disconnect();
        await db?.pool.end();
      }
    });

    it("checks thread access and consent before reserving funds or opening media", async () => {
      const open = vi.spyOn(voice, "voiceProviderFor");
      await runAsTenant(actor, async () => {
        await expect(
          converseWithBot(
            deps,
            { actor },
            { ...input(), expectedThreadId: "another-thread" },
            vi.fn(),
          ).next(),
        ).rejects.toThrow();
        await expect(converseWithBot(deps, { actor }, input(), vi.fn()).next()).rejects.toThrow();
        expect(await db.prisma.speechCost.count({ where: { userId: actor.userId } })).toBe(0);
      });
      expect(open).not.toHaveBeenCalled();
    });

    it("keeps media live during work, steers only the call's run, and persists the transcript and final usage", async () => {
      const onStop = deferred();
      const heard = (id: string, text: string, time: number): VoiceConversationEvent => ({
        type: "transcript",
        role: "user",
        id,
        text,
        startMs: time - 1,
        endMs: time,
      });
      const handoff = (id: string, offsetMs: number): VoiceConversationEvent => ({
        type: "delegation",
        id,
        offsetMs,
      });
      const respond = vi.fn((_id: string, text: string) => {
        if (text.includes("stopped")) onStop.resolve();
        else if (text.includes("could not be started")) onStop.reject(new Error(text));
      });
      const session: VoiceConversation = {
        sessionId: "provider-session",
        answerSdp: "answer",
        close: vi.fn(async () => {}),
        finalSeconds: () => 7,
        respond,
        events: (async function* () {
          yield heard("a", "Find some trains", 20);
          yield handoff("d1", 20);
          yield handoff("d1", 20);
          yield {
            type: "transcript",
            role: "bot",
            id: "b",
            text: "I'll check.",
            startMs: 20,
            endMs: 40,
          } as const;
          yield heard("c", "Only morning trains", 32);
          yield handoff("d2", 32);
          yield heard("e", "Stop.", 60);
          yield handoff("d3", 60);
          await onStop.promise;
          yield { type: "closed" } as const;
        })(),
      };
      const converse = vi.fn(async () => session);
      const provider: VoiceProvider = createVoiceProvider("openai");
      vi.spyOn(voice, "voiceProviderFor").mockResolvedValue(Object.assign(provider, { converse }));
      await runAsTenant(actor, async () => {
        await db.prisma.aiDataConsent.create({
          data: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            version: AI_DISCLOSURE_VERSION,
            recipientKey: recipient.key,
          },
        });
        const target = await resolveThreadTarget(db.prisma, actor, { botId });
        const sent: string[] = [];
        let cardId = "";
        const stream = converseWithBot(deps, { actor }, input(), async (sender, request) => {
          const result = await sendThreadMessage(deps, sender, target, request);
          sent.push(result.runId);
          if (sent.length === 1) {
            // While the first request awaits a real approval, a correction must stay steering.
            await db.prisma.run.update({
              where: { id: result.runId },
              data: { status: "waiting_input" },
            });
            const card = await createThreadMessage(db.prisma, {
              threadId,
              botId,
              runId: result.runId,
              role: "bot",
              blocks: [
                {
                  kind: "ask",
                  text: "Allow action?",
                  approvalEffectId: "example-effect",
                  status: "pending",
                  actions: [{ id: "allow", label: "Allow once" }],
                },
              ],
            });
            cardId = card.id;
          }
          if (sent.length === 2) {
            expect(await db.prisma.message.findUnique({ where: { id: cardId } })).toMatchObject({
              blocks: [{ status: "pending" }],
            });
            expect(await db.prisma.steeringMessage.count({ where: { runId: result.runId } })).toBe(
              1,
            );
          }
          return result;
        });
        const received = [];
        for await (const event of stream) received.push(event);
        expect(received[0]).toEqual({ type: "connected", answerSdp: "answer" });
        expect(JSON.stringify(received)).not.toContain("fake-operator-key");
        expect(converse).toHaveBeenCalledWith(
          expect.objectContaining({ apiKey: "fake-operator-key" }),
          expect.anything(),
        );
        expect(sent).toHaveLength(3);
        expect(new Set(sent).size).toBe(1);
        expect(await db.prisma.run.findUnique({ where: { id: sent[0] } })).toMatchObject({
          status: "cancelled",
        });
        const marker = await db.prisma.message.findFirst({
          where: { threadId, clientNonce: { endsWith: ":marker" } },
        });
        expect(marker?.blocks).toMatchObject([
          {
            kind: "voice_call",
            transcript: expect.arrayContaining([
              expect.objectContaining({ role: "bot", text: "I'll check." }),
            ]),
          },
        ]);
        expect(
          await db.prisma.speechCost.findMany({ where: { userId: actor.userId } }),
        ).toMatchObject([
          {
            operation: "conversation",
            state: "estimated",
            units: 7,
            providerRequestId: "provider-session",
          },
        ]);
      });
    });
  },
);
