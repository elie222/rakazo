import type {
  AccountChatPreferencesPatch,
  AiDataUse,
  AiRecipient,
  BotAvatarSet,
  LabFeature,
  Me,
  RpcInput,
} from "@rakazo/contracts";
import { hasLab, withLab } from "@rakazo/contracts/labs";
import { canonicalTimeZone, sameTimeZone } from "@rakazo/core/device-timezone";
import { APP_LOCALE_LABELS } from "@rakazo/core/ui-locale";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { profileOf } from "../auth/session.ts";
import { noteAccountLocale } from "../files/artifacts.ts";

type Preferences = Result<"preferences">;

const NO_PREFERENCES: Preferences = {
  loaded: false,
  botStyle: "",
  locale: "en",
  locales: [],
  timezone: "",
  deviceZoneDiffers: false,
  zones: [],
  chatSaved: false,
  modelPicker: false,
  streamReplies: false,
  soundsOffered: false,
  sounds: false,
  labs: [],
};

/** The labs this app has something to show for; it lists no other. */
const LAB_COPY: Partial<Record<LabFeature, { title: string; detail: string }>> = {
  board: { title: "Board", detail: "A kanban board of tickets your bots can work on" },
  brief_updates: {
    title: "Short texts",
    detail:
      "A bot setting to reply in a few short messages, like texting, with its working kept out of the chat",
  },
};

const CHAT_KEYS = ["composerModelPicker", "streamReplies", "notificationSounds"] as const;

const AI_USES: ReadonlyArray<{ use: AiDataUse; title: string; footer: string }> = [
  {
    use: "model",
    title: "AI models",
    footer:
      "Messages, chat history, bot instructions, memories, attachments, screenshots and connected-app content are sent to run your bots, including routines.",
  },
  {
    use: "voice",
    title: "Voice",
    footer:
      "Your recordings are sent for transcription, and text you play is sent to generate speech.",
  },
  {
    use: "memory",
    title: "Memory",
    footer:
      "Conversations, names, memories, searches and bot and Space IDs are sent to store and recall context.",
  },
];

const AI_SUMMARY: Record<AiDataUse, string> = {
  model:
    "Messages, files, bot instructions, memories and connected-app content are sent to run your bots.",
  voice: "Your recordings and the text you play are sent for transcription and speech.",
  memory: "Conversations, names and searches are sent to store and recall context.",
};

const OPTIONAL_SUMMARY =
  "Messages, files, bot instructions, memories and connected-app content are sent when a helper or backup model uses it. Not now: bots in this Space won't use it.";

const RAKAZO_PRIVACY = "https://rakazo.com/privacy/";

/** A web address to open, or null: a link opens only an http or https page. */
function webAddress(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** Every zone the runtime knows, with the saved and the device's always among them. */
function zoneChoices(saved: string, device: string): Result<"preferences">["zones"] {
  const zones = new Set<string>(
    typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [],
  );
  zones.add("UTC");
  if (device && !(saved && sameTimeZone(saved, device))) zones.add(device);
  if (saved) {
    zones.delete(canonicalTimeZone(saved));
    zones.add(saved);
  }
  return [...zones]
    .sort((a, b) => a.localeCompare(b))
    .map((zone) => ({ key: zone, label: zone.replaceAll("_", " ") }));
}

/** Saves preferences, and keeps what sign-in reads (the model picker) in step with the answer. */
async function update(store: Store, input: RpcInput<"preferences/update">) {
  const token = store.get(KEPT.token);
  const me = await rpc(store, "preferences/update", input, { space: null });
  if (store.get(KEPT.token) === token) {
    store.set(KEPT.profile, JSON.stringify(profileOf(me)));
    noteAccountLocale(me.locale);
  }
  return me;
}

function preferencesOf(me: Me, deviceZone: string): Preferences {
  const chat = me.chatPreferences;
  const timezone = me.timezone ?? "";
  return {
    loaded: true,
    botStyle: me.botAvatarSet ?? "",
    locale: me.locale ?? "en",
    locales: Object.entries(APP_LOCALE_LABELS).map(([key, label]) => ({ key, label })),
    timezone,
    deviceZoneDiffers: deviceZone !== "" && !(timezone && sameTimeZone(timezone, deviceZone)),
    zones: zoneChoices(timezone, deviceZone),
    chatSaved: chat !== undefined,
    modelPicker: chat?.composerModelPicker === true,
    streamReplies: chat?.streamReplies === true,
    soundsOffered: chat?.notificationSounds !== undefined,
    sounds: chat?.notificationSounds === true,
    labs: (me.labsAvailable ?? []).flatMap((key) => {
      const copy = Object.hasOwn(LAB_COPY, key) ? LAB_COPY[key] : undefined;
      return copy ? [{ key, ...copy, on: (me.labs ?? []).includes(key) }] : [];
    }),
  };
}

function recipientSummary(recipient: AiRecipient): string {
  return recipient.optional ? OPTIONAL_SUMMARY : AI_SUMMARY[recipient.use];
}

export const generalSources: Pick<
  Sources,
  | "preferences"
  | "briefUpdatesLab"
  | "setBotStyle"
  | "setLocale"
  | "setTimezone"
  | "setChatPreference"
  | "setLab"
  | "aiSharing"
  | "allowAi"
  | "revokeAi"
> = {
  preferences: async ([deviceZone], store) => {
    try {
      return preferencesOf(await rpc(store, "me", {}, { space: null }), deviceZone);
    } catch (error) {
      rethrowBake(error);
      return NO_PREFERENCES;
    }
  },

  briefUpdatesLab: async (_args, store) => {
    const me = await rpc(store, "me", {}, { space: null });
    return { enabled: hasLab(me.labs, "brief_updates") };
  },

  setBotStyle: ([style], store) =>
    reply(async () => {
      await update(store, { botAvatarSet: style as BotAvatarSet });
    }),

  setLocale: ([locale], store) =>
    reply(async () => {
      if (!(locale in APP_LOCALE_LABELS)) throw new Refusal("Choose a language.");
      await update(store, { locale: locale as keyof typeof APP_LOCALE_LABELS });
    }),

  setTimezone: ([zone, current], store) =>
    reply(async () => {
      if (current && sameTimeZone(zone, current)) return;
      await update(store, { timezone: zone });
    }),

  setChatPreference: ([key, on], store) =>
    reply(async () => {
      const name = CHAT_KEYS.find((candidate) => candidate === key);
      if (!name) throw new Refusal("Could not save");
      const patch: AccountChatPreferencesPatch = { [name]: on };
      await update(store, { chatPreferences: patch });
    }),

  setLab: ([feature, on], store) =>
    reply(async () => {
      const me = await rpc(store, "me", {}, { space: null });
      const known = (me.labsAvailable ?? []).find((lab) => lab === feature);
      if (!known) throw new Refusal("Couldn't update Labs");
      await update(store, { labs: withLab(me.labs, known, on) });
    }),

  aiSharing: async (_args, store) => {
    try {
      const status = await rpc(store, "aiConsent/status", {});
      const links = new Map<string, { name: string; url: string }>();
      for (const recipient of status.recipients) {
        const url = webAddress(recipient.privacyUrl);
        if (url) links.set(`${recipient.name}\n${url}`, { name: recipient.name, url });
      }
      links.set("Rakazo", { name: "Rakazo", url: webAddress(status.privacyUrl) ?? RAKAZO_PRIVACY });
      return {
        loaded: true,
        scope: status.scope,
        version: status.version,
        groups: AI_USES.map(({ use, title, footer }) => ({
          use,
          title,
          footer,
          recipients: status.recipients
            .filter((recipient) => recipient.use === use)
            .map((recipient) => ({
              key: recipient.key,
              name: recipient.name,
              detail: recipient.detail,
              summary: recipientSummary(recipient),
              allowed: recipient.allowed,
            })),
        })).filter((group) => group.recipients.length > 0),
        links: [...links.values()],
      };
    } catch (error) {
      rethrowBake(error);
      return { loaded: false, scope: "", version: "", groups: [], links: [] };
    }
  },

  allowAi: ([key, scope, version], store) =>
    reply(async () => {
      await rpc(store, "aiConsent/allow", { scope, version, keys: [key] });
    }),

  revokeAi: ([key], store) =>
    reply(async () => {
      await rpc(store, "aiConsent/revoke", { key: key || null });
    }),
};
