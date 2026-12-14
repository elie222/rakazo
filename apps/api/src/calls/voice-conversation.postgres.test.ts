import { randomUUID } from "node:crypto";
import type { VoiceConversation, VoiceProvider } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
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
import * as aiConsent from "../account/ai-consent.js";
import type { RouterDeps } from "../router.js";
import { resolveThreadTarget, sendThreadMessage } from "../threads/thread-target.js";
import { deploymentVoiceFromEnv } from "../voice/deployment-config.js";
import * as voice from "./voice.js";
import { converseWithBot } from "./voice-conversation.js";
import { conversationGreeting } from "./voice-conversation.prompt.js";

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

    it.each([
      { name: "Riley Example", greeting: undefined },
      { name: "", greeting: true },
      { name: "voice@example.test", greeting: true },
      { name: "Riley Example", greeting: false },
    ])(
      "opens with the account greeting for $name (enabled: $greeting)",
      async ({ name, greeting }) => {
        await runAsTenant(actor, async () => {
          await db.prisma.aiDataConsent.upsert({
            where: {
              userId_spaceId_recipientKey: {
                userId: actor.userId,
                spaceId: actor.spaceId,
                recipientKey: recipient.key,
              },
            },
            create: {
              userId: actor.userId,
              spaceId: actor.spaceId,
              recipientKey: recipient.key,
              version: AI_DISCLOSURE_VERSION,
            },
            update: { version: AI_DISCLOSURE_VERSION },
          });
          await db.prisma.user.update({ where: { id: actor.userId }, data: { name } });
          const session: VoiceConversation = {
            sessionId: "greeting",
            answerSdp: "answer",
            close: vi.fn(async () => {}),
            finalSeconds: () => 1,
            respond: vi.fn(),
            events: (async function* () {
              yield { type: "closed" } as const;
            })(),
          };
          const converse = vi.fn(async () => session);
          vi.spyOn(voice, "voiceProviderFor").mockResolvedValue(
            Object.assign(createVoiceProvider("openai"), { converse }),
          );
          const send = vi.fn();
          for await (const _event of converseWithBot(
            deps,
            { actor },
            { ...input(), greeting },
            send,
          )) {
          }
          expect(converse).toHaveBeenCalledWith(
            expect.objectContaining({
              greeting: greeting === false ? undefined : conversationGreeting(name),
            }),
            expect.anything(),
          );
          expect(send).not.toHaveBeenCalled();
          await db.prisma.aiDataConsent.deleteMany({ where: { userId: actor.userId } });
          await asSystem(db.prisma).speechCost.deleteMany({
            where: { userId: actor.userId, providerRequestId: session.sessionId },
          });
        });
      },
    );

    it("keeps media live during work, steers only the call's run, and persists the transcript and final usage", async () => {
      const onStop = deferred();
      const onApproval = deferred();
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
        if (_id === "d2" && text.includes("Open the chat")) onApproval.resolve();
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
          await onApproval.promise;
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

    it.each([
      ["rejected", new VoiceAccountError("VOICE_KEY_REJECTED", "fixture"), "estimated", 0],
      ["uncertain", new Error("fixture timeout"), "unresolved", null],
    ] as const)(
      "settles a %s setup failure with the available cost evidence",
      async (_, error, state, units) => {
        vi.spyOn(voice, "voiceProviderFor").mockResolvedValue(
          Object.assign(createVoiceProvider("openai"), {
            converse: vi.fn().mockRejectedValue(error),
          }),
        );
        await runAsTenant(actor, async () => {
          const previous = await db.prisma.speechCost.findMany({
            where: { userId: actor.userId },
            select: { id: true },
          });
          await expect(converseWithBot(deps, { actor }, input(), vi.fn()).next()).rejects.toBe(
            error,
          );
          const rows = await db.prisma.speechCost.findMany({
            where: { userId: actor.userId, id: { notIn: previous.map((row) => row.id) } },
          });
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatchObject({ state, units });
          if (units === 0) expect(rows[0]?.accountedMicros).toBe(0n);
        });
      },
    );

    it("closes before delegation after model or memory consent is withdrawn", async () => {
      await runAsTenant(actor, async () => {
        const initial = await aiConsent.aiConsentStatus(deps, actor, {
          botId,
          uses: ["voice", "model", "memory"],
        });
        const recipient = aiRecipient({ provider: "openai", use: "model" })!;
        const consentStatus = vi.spyOn(aiConsent, "aiConsentStatus").mockResolvedValue(initial);
        const session: VoiceConversation = {
          sessionId: "revoked",
          answerSdp: "answer",
          close: vi.fn(async () => {}),
          finalSeconds: () => 1,
          respond: vi.fn(),
          events: (async function* () {
            yield { type: "delegation", id: "revoked", offsetMs: 10 } as const;
          })(),
        };
        vi.spyOn(voice, "voiceProviderFor").mockResolvedValue(
          Object.assign(createVoiceProvider("openai"), { converse: async () => session }),
        );
        const send = vi.fn();
        const stream = converseWithBot(deps, { actor }, input(), send);
        expect((await stream.next()).value).toMatchObject({ type: "connected" });
        consentStatus.mockResolvedValue({
          ...initial,
          recipients: [{ ...recipient, optional: false, allowed: false }],
        });
        await expect(stream.next()).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(send).not.toHaveBeenCalled();
        expect(session.close).toHaveBeenCalledOnce();
      });
    });

    it("includes quiet time in the final persisted duration", async () => {
      await runAsTenant(actor, async () => {
        let now = 100000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const session: VoiceConversation = {
          sessionId: "quiet",
          answerSdp: "answer",
          close: vi.fn(async () => {}),
          finalSeconds: () => 10,
          respond: vi.fn(),
          events: (async function* () {
            yield {
              type: "transcript",
              id: "quiet",
              role: "user",
              text: "Hello",
              startMs: 0,
              endMs: 10,
            } as const;
            now += 10000;
            yield { type: "closed" } as const;
          })(),
        };
        vi.spyOn(voice, "voiceProviderFor").mockResolvedValue(
          Object.assign(createVoiceProvider("openai"), { converse: async () => session }),
        );
        for await (const _event of converseWithBot(deps, { actor }, input(), vi.fn())) {
        }
        const marker = await db.prisma.message.findFirst({
          where: { threadId, clientNonce: { endsWith: ":marker" } },
          orderBy: { seq: "desc" },
        });
        expect(marker?.blocks).toMatchObject([{ durationSeconds: 10 }]);
      });
    });
  },
);
