import type { ThinkingLevel } from "@rakazo/contracts";
import { botModelState } from "@rakazo/core/bot-model";
import { groupModelChoices } from "@rakazo/core/model-providers";
import { botInboundUrl } from "@rakazo/core/routine-presets";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import {
  ApiError,
  auth,
  KEPT,
  Refusal,
  reply,
  rethrowBake,
  rpc,
  serverBase,
} from "../api/client.ts";
import { supportsWebhookSignIn, WEBHOOK_PROVIDER_SIGN_IN_UNAVAILABLE } from "../auth/session.ts";
import { botEmailDetails } from "../bots/bot-settings.ts";
import { identityConfirmationMethods, readAccountSecurity } from "../settings/account.ts";

type Key = Result<"revealRoutineKey">;
type ChatKey = Result<"revealRoutineChatWebhook">;
const NO_CHAT_KEY: ChatKey = {
  secret: "",
  error: "",
  confirmation: { password: false, emailCode: false, signIn: false },
};

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/** A key request's outcome: the key to show, a refusal, or that the person must confirm it's them. */
async function keyReply(work: () => Promise<string>, refusal: string): Promise<Key> {
  try {
    return { secret: await work(), error: "", confirm: false };
  } catch (error) {
    rethrowBake(error);
    if (error instanceof ApiError && error.code === "IDENTITY_CONFIRMATION_REQUIRED") {
      return { secret: "", error: "", confirm: true };
    }
    if (error instanceof ApiError && error.code === "FORBIDDEN") {
      return { secret: "", error: refusal, confirm: false };
    }
    const message = error instanceof ApiError ? error.message : "Something went wrong. Try again.";
    return { secret: "", error: message, confirm: false };
  }
}

/** A read whose failure only leaves its trigger out of the menu, as on the web. */
async function optional<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    rethrowBake(error);
    return null;
  }
}

function inboundUrl(
  origin: string | null | undefined,
  store: Store,
  botId: string,
  kind: "webhook" | "github",
): string {
  return botInboundUrl(origin ?? serverBase(store), botId, kind);
}

const SEE_REFUSAL = "Only the bot's creator can see its webhook key.";
const SET_REFUSAL = "Only the bot's creator can set its webhook key.";

export const routineInboundSources: Pick<
  Sources,
  | "routineInbound"
  | "routineModel"
  | "revealRoutineKey"
  | "confirmRoutineKey"
  | "rotateRoutineKey"
  | "ensureRoutineKey"
  | "routineChatWebhookUrl"
  | "revealRoutineChatWebhook"
  | "sendRoutineChatWebhookCode"
> = {
  // What can start this bot's routines from outside, read once for the editor.
  routineInbound: async ([botId], store) => {
    const [bot, me, email, messaging] = await Promise.all([
      rpc(store, "bots/get", { botId }),
      rpc(store, "me", {}),
      optional(rpc(store, "bots/emailAddress", { botId })),
      optional(rpc(store, "messaging/status", {})),
    ]);
    return {
      email: botEmailDetails(email, bot.name),
      ownerDomain: me.email.slice(me.email.lastIndexOf("@") + 1),
      slack: (messaging?.providers ?? []).includes("slack"),
      keyConfigured: bot.webhookConfigured,
      webhookUrl: inboundUrl(me.inboundOrigin, store, botId, "webhook"),
      githubUrl: inboundUrl(me.inboundOrigin, store, botId, "github"),
    };
  },

  routineChatWebhookUrl: async ([botId, space], store) => {
    const me = await rpc(store, "me", {}, { space });
    return inboundUrl(me.inboundOrigin, store, botId, "webhook");
  },

  revealRoutineChatWebhook: async ([botId, space, platform, method, proof], store) => {
    const request = { base: serverBase(store), token: store.get(KEPT.token), space };
    const selectedSpace = store.get(KEPT.space);
    const sameSession = () =>
      store.get(KEPT.token) === request.token &&
      store.get(KEPT.space) === selectedSpace &&
      serverBase(store) === request.base;
    const result = await keyReply(async () => {
      if (method) {
        await auth(
          store,
          "confirm-identity",
          {
            method: "POST",
            body: method === "code" ? { code: proof.trim() } : { password: proof },
          },
          request,
        );
      }
      if (!sameSession()) return "";
      return (await rpc(store, "bots/revealWebhookSecret", { botId }, request)).secret;
    }, SEE_REFUSAL);
    if (!sameSession()) return NO_CHAT_KEY;
    if (!result.confirm) return { ...NO_CHAT_KEY, secret: result.secret, error: result.error };

    let choices = NO_CHAT_KEY;
    const { error } = await reply(async () => {
      const security = await readAccountSecurity(store, request);
      if (!sameSession()) return;
      const methods = identityConfirmationMethods(security);
      const confirmation = {
        ...methods,
        signIn: methods.signIn && supportsWebhookSignIn(platform),
      };
      if (!confirmation.password && !confirmation.emailCode && !confirmation.signIn)
        throw new Refusal(
          methods.signIn
            ? WEBHOOK_PROVIDER_SIGN_IN_UNAVAILABLE
            : "Could not confirm your identity.",
        );
      choices = { ...NO_CHAT_KEY, confirmation };
    });
    return sameSession() ? { ...choices, error } : NO_CHAT_KEY;
  },

  sendRoutineChatWebhookCode: ([space], store) =>
    reply(async () => {
      await auth(store, "request-identity-code", { method: "POST", body: {} }, { space });
    }),

  // A routine's own model, picked from the connected ones, or "" for the bot's. Its thinking
  // levels are the picked model's, with "" for the model's default.
  routineModel: async ([modelKey, thinking], store) => {
    const [catalog, credentials] = await Promise.all([
      rpc(store, "models/list", {}),
      rpc(store, "models/credentials", {}),
    ]);
    const state = botModelState({ credentials, catalog, me: null, modelKey });
    const groups = groupModelChoices(state.choices, "").map((group) => ({
      key: group.key,
      heading: group.heading ?? "",
      choices: group.data.map((choice) => ({
        key: choice.key,
        title: choice.title ?? choice.label,
      })),
    }));
    const levels = modelKey ? state.thinkingLevels.filter((level) => level !== "off") : [];
    const defaultTitle = `Default (${THINKING_LABELS[state.defaultThinkingLevel]})`;
    const level = levels.find((item) => item === thinking);
    return {
      name: modelKey ? (state.selectedName ?? modelKey) : "Bot's model",
      shownKey: modelKey,
      defaultKey: "",
      savedKey: modelKey,
      groups: [
        { key: "bot", heading: "", choices: [{ key: "", title: "Bot's model" }] },
        ...groups,
      ],
      thinking: level ?? "",
      thinkingTitle: levels.length ? (level ? THINKING_LABELS[level] : defaultTitle) : "",
      defaultThinking: "",
      savedThinking: level ?? "",
      levels: levels.length
        ? [
            { key: "", title: defaultTitle },
            ...levels.map((item) => ({ key: item, title: THINKING_LABELS[item] })),
          ]
        : [],
      nothingConnected: state.nothingConnected,
    };
  },

  revealRoutineKey: ([botId], store) =>
    keyReply(
      async () => (await rpc(store, "bots/revealWebhookSecret", { botId })).secret,
      SEE_REFUSAL,
    ),

  // Confirms it's the person with their password, then shows the key.
  confirmRoutineKey: ([botId, password], store) =>
    keyReply(async () => {
      await auth(store, "confirm-identity", { method: "POST", body: { password } });
      return (await rpc(store, "bots/revealWebhookSecret", { botId })).secret;
    }, SEE_REFUSAL),

  rotateRoutineKey: ([botId], store) =>
    keyReply(
      async () => (await rpc(store, "bots/rotateWebhookSecret", { botId })).secret,
      SET_REFUSAL,
    ),

  // Makes the bot's key when it has none; only a key made now comes back to show.
  ensureRoutineKey: ([botId], store) =>
    keyReply(
      async () => (await rpc(store, "bots/ensureWebhookSecret", { botId })).secret ?? "",
      SET_REFUSAL,
    ),
};
