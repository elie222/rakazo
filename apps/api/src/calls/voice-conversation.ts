import { createHash, randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { VoiceConversation } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { VoiceProviderRefusedError } from "@rakazo/adapters";
import type { Actor, MessageBlock, VoiceConversationEvent } from "@rakazo/contracts";
import { MessageBlock as Blocks } from "@rakazo/contracts";
import { pendingCallSecretAsk, realtimeHandoffClientNonce, VoiceTranscript } from "@rakazo/core";
import {
  admitSpeech,
  appendEventInTransaction,
  createThreadMessageInTransaction,
  IsolationError,
  settleSpeech,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { aiConsentStatus } from "../account/ai-consent.js";
import { assertTeachingSendAllowed } from "../bots/taught-skills.js";
import type { RouterDeps } from "../router.js";
import { assertShownThread } from "../threads/chat-moved.js";
import type { sendAsUser } from "../threads/thread-send.js";
import { threadSnapshot } from "../threads/thread-snapshot.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import { hasCredentialVoiceConsent } from "../voice/credential-consent.js";
import {
  catalogEntry,
  loadDefaultVoiceCredential,
  voiceContext,
  voiceProviderFor,
  withVoiceConnection,
} from "./voice.js";
import {
  conversationFeedback,
  conversationGreeting,
  conversationInstructions,
} from "./voice-conversation.prompt.js";

type CallInput = {
  botId: string;
  expectedThreadId: string;
  model: string;
  offerSdp: string;
  greeting?: boolean;
};
type Send = (actor: Actor, input: Parameters<typeof sendAsUser>[2]) => Promise<{ runId: string }>;
type Caller = { actor: Actor; signal?: AbortSignal; stillAuthorized?: () => Promise<boolean> };

export async function* converseWithBot(
  deps: RouterDeps,
  caller: Caller,
  input: CallInput,
  send: Send,
): AsyncGenerator<VoiceConversationEvent> {
  const { actor } = caller;
  const target = await resolveThreadTarget(deps.prisma, actor, input);
  if (target.kind !== "bot") throw new IsolationError();
  assertShownThread(target, input.expectedThreadId);
  await assertTeachingSendAllowed(deps.prisma, actor, target.botId);
  const { threadId, botId } = target;
  if (pendingCallSecretAsk(await threadSnapshot(deps, target, actor.userId))) {
    throw new ORPCError("CONFLICT", { message: "Complete private entry in chat before calling." });
  }
  const assertConsent = async () => {
    const consent = await aiConsentStatus(deps, actor, {
      botId,
      uses: ["voice", "model", "memory"],
    });
    if (consent.recipients.some((r) => !r.optional && !r.allowed))
      throw new ORPCError("FORBIDDEN", {
        message: "Review data sharing before starting this call.",
      });
  };
  await assertConsent();
  const voice = await loadDefaultVoiceCredential(
    deps,
    actor,
    undefined,
    caller.signal,
    "conversation",
  );
  if (!voice || input.model !== catalogEntry(voice.cred.provider)?.conversationModel)
    throw new ORPCError("BAD_REQUEST", {
      message: "This connection does not offer the selected call model.",
    });
  if (!(await hasCredentialVoiceConsent(deps.prisma, actor, voice.cred.provider, voice.apiKey)))
    throw new ORPCError("FORBIDDEN");
  if (caller.stillAuthorized && !(await caller.stillAuthorized()))
    throw new ORPCError("UNAUTHORIZED");
  const provider = await voiceProviderFor(deps, voice.cred.provider);
  if (!provider.converse) throw new ORPCError("BAD_REQUEST");
  const greeting =
    input.greeting === false
      ? undefined
      : conversationGreeting(
          (
            await deps.prisma.user.findUnique({
              where: { id: actor.userId },
              select: { name: true },
            })
          )?.name,
        );
  const price = voice.deployment ? deps.env.deploymentVoice?.pricing.conversation : undefined;
  if (voice.deployment && price?.model !== input.model) throw new ORPCError("FORBIDDEN");
  const callId = randomUUID();
  const costId = price
    ? await admitSpeech(
        deps.prisma,
        { ...actor, callId },
        voice.cred.provider,
        "conversation",
        price,
      )
    : undefined;
  const controller = new AbortController();
  const signal = caller.signal
    ? AbortSignal.any([caller.signal, controller.signal])
    : controller.signal;
  const openSession = provider.converse.bind(provider);
  let session: VoiceConversation;
  let rejected = false;
  try {
    session = await withVoiceConnection(voice.cred.provider, voice.linked, () =>
      openSession(
        {
          apiKey: voice.apiKey,
          voiceId: target.bot.voiceId || voice.cred.voiceId,
          offerSdp: input.offerSdp,
          instructions: conversationInstructions,
          greeting,
        },
        voiceContext(actor, signal),
      ).catch((error: unknown) => {
        // Classify the adapter's evidence before linked-account error translation.
        rejected = error instanceof VoiceAccountError || error instanceof VoiceProviderRefusedError;
        throw error;
      }),
    );
  } catch (error) {
    if (costId) {
      getLogger().warn("Live session setup failed", {
        speechCostId: costId,
        reason: error instanceof Error ? error.name : "unknown",
      });
      await bestEffort(
        `Settle failed live setup speechCostId=${costId}`,
        settleSpeech(
          deps.prisma,
          costId,
          rejected ? { model: input.model, unit: "seconds", units: 0 } : undefined,
        ),
      );
    }
    throw error;
  }
  const transcript = new VoiceTranscript();
  const delegated = new Set<string>();
  const started = Date.now();
  let checkpoint = 0;
  let dirty = false;
  let markerId: string | undefined;
  let lastAuthorized = 0;
  const authorize = async () => {
    signal.throwIfAborted();
    if (caller.stillAuthorized && !(await caller.stillAuthorized()))
      throw new ORPCError("UNAUTHORIZED");
    await assertConsent();
    const current = await resolveThreadTarget(deps.prisma, actor, input);
    assertShownThread(current, threadId);
    if (pendingCallSecretAsk(await threadSnapshot(deps, current, actor.userId))) {
      throw new ORPCError("CONFLICT", {
        message: "Complete private entry in chat before calling.",
      });
    }
    if (!(await hasCredentialVoiceConsent(deps.prisma, actor, voice.cred.provider, voice.apiKey)))
      throw new ORPCError("FORBIDDEN");
    lastAuthorized = Date.now();
  };
  const save = async (final = false) => {
    if (!dirty && !(final && markerId)) return;
    const blocks: MessageBlock[] = [
      {
        kind: "voice_call",
        title: "",
        farewell: "",
        callId,
        transcript: transcript.entries(),
        durationSeconds: Math.round((Date.now() - started) / 1000),
      },
    ];
    const committed = await deps.prisma.$transaction(async (tx) => {
      const message = markerId
        ? await tx.message.update({ where: { id: markerId, threadId }, data: { blocks } })
        : await createThreadMessageInTransaction(tx, {
            threadId,
            botId,
            role: "bot",
            blocks,
            clientNonce: `call:${callId}:marker`,
          });
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId,
        botId,
        type: markerId ? "thread.message.updated" : "thread.message.created",
        payload: { messageId: message.id, role: "bot", blocks, callId },
      });
      return { id: message.id, seq: event.seq };
    });
    markerId = committed.id;
    checkpoint = Date.now();
    dirty = false;
    await deps.events.notify(threadId, committed.seq);
  };
  let watch: AbortController | undefined;
  try {
    // Session setup can take time; recheck access before returning the media answer.
    await authorize();
    yield { type: "connected", answerSdp: session.answerSdp };
    for await (const event of session.events) {
      signal.throwIfAborted();
      if (Date.now() - lastAuthorized >= 10000 || event.type === "delegation") await authorize();
      if (event.type === "transcript") {
        if (!transcript.append(event)) continue;
        dirty = true;
      }
      if (dirty && Date.now() - checkpoint >= 15000) await save();
      if (event.type === "delegation") {
        if (delegated.has(event.id)) continue;
        if (delegated.size >= 1000) throw new ORPCError("TOO_MANY_REQUESTS");
        delegated.add(event.id);
        const text = transcript.takeRequest(event.offsetMs);
        if (!text || text.length > 12000) {
          session.respond(event.id, conversationFeedback.repeat);
          continue;
        }
        await save();
        const cursor = await deps.prisma.event.findFirst({
          where: { threadId },
          orderBy: { seq: "desc" },
          select: { seq: true },
        });
        const key = createHash("sha256")
          .update(session.sessionId)
          .update(":")
          .update(event.id)
          .digest("hex");
        try {
          const { runId } = await send(actor, {
            botId,
            expectedThreadId: threadId,
            liveCallId: callId,
            text,
            clientNonce: realtimeHandoffClientNonce(callId, key),
          });
          watch?.abort();
          watch = new AbortController();
          const watching = AbortSignal.any([signal, watch.signal]);
          void followDelegation(
            deps,
            actor,
            threadId,
            runId,
            cursor?.seq ?? 0,
            event.id,
            session,
            watching,
            authorize,
          ).catch((error: unknown) => {
            if (watching.aborted) return;
            getLogger().warn("Live task follow failed", {
              runId,
              reason: error instanceof Error ? error.name : "unknown",
            });
            controller.abort(error);
          });
        } catch (error) {
          if (error instanceof ORPCError && error.code === "CONFLICT") {
            getLogger().info("Live task refused", { code: error.code });
            session.respond(event.id, conversationFeedback.refused);
          } else throw error;
        }
        continue;
      }
      yield event;
      if (event.type === "closed" || event.type === "error") break;
    }
  } finally {
    controller.abort();
    watch?.abort();
    await session.close();
    if (costId) {
      const seconds = session.finalSeconds();
      await bestEffort(
        `Settle live conversation cost speechCostId=${costId} providerRequestId=${session.sessionId}`,
        settleSpeech(
          deps.prisma,
          costId,
          seconds === undefined
            ? undefined
            : { model: input.model, unit: "seconds", units: seconds },
          session.sessionId,
        ),
      );
    }
    await save(true);
  }
}

async function followDelegation(
  deps: RouterDeps,
  actor: Actor,
  threadId: string,
  runId: string,
  cursor: number,
  id: string,
  session: VoiceConversation,
  signal: AbortSignal,
  authorize: () => Promise<void>,
) {
  const run = await deps.prisma.run.findFirst({
    where: { id: runId, threadId, userId: actor.userId, spaceId: actor.spaceId },
    select: { id: true, status: true },
  });
  if (!run) throw new IsolationError();
  if (run.status === "waiting_input" || run.status === "waiting_takeover") {
    await authorize();
    if (!signal.aborted) session.respond(id, conversationFeedback.waiting);
  }
  let lastProgress = 0;
  for await (const event of deps.events.follow(threadId, cursor, signal)) {
    if (signal.aborted) return;
    if (event.runId !== runId) continue;
    if (event.type === "run.started") session.respond(id, conversationFeedback.working, true);
    if (event.type === "run.waiting_input" || event.type === "computer.takeover.requested") {
      await authorize();
      if (!signal.aborted) session.respond(id, conversationFeedback.waiting);
    }
    // Only narration shown in chat goes to the voice model. Tool arguments and outputs stay in the run.
    if (
      event.type === "thread.progress" &&
      event.payload.activity === true &&
      typeof event.payload.text === "string" &&
      Date.now() - lastProgress >= 5000
    ) {
      await authorize();
      if (!signal.aborted) session.respond(id, event.payload.text.slice(0, 500), true);
      lastProgress = Date.now();
    }
    if (event.type === "run.cancelled" || event.type === "run.failed") {
      session.respond(
        id,
        event.type === "run.cancelled" ? conversationFeedback.stopped : conversationFeedback.failed,
      );
      return;
    }
    if (event.type !== "run.completed") continue;
    await authorize();
    const reply = await deps.prisma.message.findFirst({
      where: { threadId, runId, role: "bot" },
      orderBy: { seq: "desc" },
      select: { blocks: true },
    });
    const parsed = Blocks.array().safeParse(reply?.blocks);
    const text = parsed.success
      ? parsed.data
          .filter((block) => block.kind === "text")
          .map((block) => block.text)
          .join("\n")
      : "";
    if (!signal.aborted)
      session.respond(id, text && text.length <= 4000 ? text : conversationFeedback.finished);
    return;
  }
}
