// Rasterize the same organic shapes and eyes as the web and mobile clients at build time.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import {
  ApprovalModeSchema,
  BOT_COLOR_LIST,
  BOT_EMAIL_SEND_RECIPIENTS_MAX,
  BotSettingsValuesSchema,
  BUILTIN_TOOL_NAMES,
  CollectionFieldSchema,
  CreateCollectionInput,
  defaultCollectionFields,
  INCLUDED_VOICE,
  isUserComputerToolName,
  MAIL_FOLDERS,
  MESSAGE_REACTIONS,
  voiceConnectionForm,
  voiceConnectionInput,
  voiceProviderSelection,
} from "@rakazo/contracts";
import type { WorkspaceAppId } from "@rakazo/contracts/labs";
import { WORKSPACE_APPS } from "@rakazo/contracts/labs";
import {
  avatarEyeRects,
  avatarIdentitySeed,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_LOOKS,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarPath,
  organicAvatarSampleIdentity,
} from "../src/avatars/avatar-shape.ts";
import { botEyeTone } from "../src/avatars/bot-avatar-colors.ts";
import {
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  shippedBotAvatarShapePath,
} from "../src/avatars/bot-avatar-shapes.ts";
import { illustratedAvatar } from "../src/avatars/illustrated-avatar.ts";
import { CALL_CLIENT_NONCE_PREFIX } from "../src/calls/call-nonce.ts";
import { ENDPOINT_SILENCE_MS } from "../src/calls/voice-timing.ts";
import { humanizeToolName } from "../src/integrations/app-catalog.ts";
import { CLOUD_STATUS } from "../src/integrations/cloud-agent.ts";
import { CHAT_EVENTS } from "../src/messages/chat-events.ts";
import {
  CRON_FREQ_LABELS,
  CRON_FREQS,
  cronFromPreset,
  cronIntervalAmounts,
  defaultCronPreset,
  routineScheduleUsesTime,
} from "../src/routines/schedule.ts";
import {
  awayModeChoices,
  continuesReceiptName,
  effectiveAwayMode,
  NATIVE_RECEIPT_LABELS,
  nextAwayModeForModeChange,
  toolAllowsStandingApproval,
} from "../src/runs/action-approval.ts";
import { HELPER_LABELS, LIVE_HELPER_PREFIX, STOPPED_HELPER_RESULT } from "../src/runs/run-state.ts";

await writeFile(
  `${process.argv[2]}/helpers.json`,
  JSON.stringify({
    ...HELPER_LABELS,
    cloud: CLOUD_STATUS,
    prefix: LIVE_HELPER_PREFIX,
    marker: STOPPED_HELPER_RESULT,
  }),
);

const initial = defaultCronPreset();
const schedules = CRON_FREQS.map((freq) => {
  const label = CRON_FREQ_LABELS[freq];
  if (freq === "Advanced") return { label, custom: true };
  if (freq === "Interval") {
    const intervals = (["minutes", "hours", "days"] as const).flatMap((unit) =>
      cronIntervalAmounts(unit).map((n) => ({
        label: `${n} ${n === 1 ? unit.slice(0, -1) : unit}`,
        cron: cronFromPreset({ freq, unit, n }),
        selected: unit === initial.unit && n === initial.n,
      })),
    );
    return { label, intervals };
  }
  const cron = cronFromPreset({ freq, time: initial.time });
  // Blood accepts arbitrary HH:MM, so keep the day, month and weekday fields.
  return routineScheduleUsesTime(freq)
    ? { label, days: cron.split(" ").slice(2).join(" "), selected: freq === initial.freq }
    : { label, cron };
});
await writeFile(`${process.argv[2]}/schedules.json`, JSON.stringify(schedules));

await writeFile(`${process.argv[2]}/chat-events.json`, JSON.stringify(CHAT_EVENTS));
await writeFile(`${process.argv[2]}/reactions.json`, JSON.stringify(MESSAGE_REACTIONS));

// Blood can reuse an existing connection without asking for a secret. Evaluate
// the shared form for each combination of capabilities sent by the catalog.
const connect = new Map<string, { withoutKey: boolean; withSpeechConnection: boolean }>();
for (const keyless of [false, true]) {
  for (const serverEndpoint of [false, true]) {
    for (const modelConnectionOnly of [false, true]) {
      const form = (speechConnectionId?: string) =>
        voiceConnectionForm({
          entry: {
            id: "provider",
            keyless,
            serverEndpoint,
            modelConnectionOnly,
            speechConnections: [{ id: "saved", label: "Saved" }],
          },
          credential: undefined,
          apiKey: "",
          baseUrl: "",
          speechConnectionId,
        });
      connect.set(`${keyless}:${serverEndpoint}:${modelConnectionOnly}`, {
        withoutKey: form().canConnect,
        withSpeechConnection: serverEndpoint && form("saved").canConnect,
      });
    }
  }
}
const { apiKey, transcriptionEnabled } = voiceConnectionInput(
  { id: "provider", name: "", description: "", transcribe: false, serverEndpoint: true },
  {
    apiKey: "",
    speechConnectionId: "saved",
    baseUrl: "",
    ttsModel: "",
    sttModel: "",
    speechModel: "",
    sttApiKey: "",
    sttBaseUrl: "",
    transcriptionEnabled: true,
    transcriptionVocabulary: undefined,
  },
  new Set(),
  "",
);
const includedSelection = voiceProviderSelection(
  INCLUDED_VOICE,
  {
    included: "available",
    configured: false,
    ready: false,
    transcribe: false,
    provider: null,
    voiceId: "",
  },
  undefined,
  "account",
);
await writeFile(
  `${process.argv[2]}/voice.json`,
  JSON.stringify({
    callNoncePrefix: CALL_CLIENT_NONCE_PREFIX,
    endpointSilenceMs: ENDPOINT_SILENCE_MS,
    includedProvider: INCLUDED_VOICE,
    includedSelection,
    connect: Object.fromEntries(connect),
    speechConnection: { apiKey, transcriptionEnabled },
  }),
);

const listLabels = {
  title: "Title",
  status: "Status",
  open: "Open",
  inProgress: "In progress",
  done: "Done",
  notes: "Notes",
};
const field = CollectionFieldSchema.shape;
const fieldNames = {
  text: "Text",
  number: "Number",
  select: "Single choice",
  multi_select: "Multiple choices",
  boolean: "Checkbox",
  date: "Date",
  url: "URL",
  email: "Email",
  phone: "Phone",
} satisfies Record<Exclude<(typeof field.type.options)[number], "relation">, string>;
const lists = {
  basic: defaultCollectionFields(listLabels, false),
  withStatus: defaultCollectionFields(listLabels, true),
  types: field.type.options
    .filter((type) => type !== "relation")
    .map((type) => ({ id: type, name: fieldNames[type] })),
  maxFields: CreateCollectionInput.shape.fields.toJSONSchema().maxItems,
  maxOptions: field.options.unwrap().toJSONSchema().maxItems,
  maxName: CreateCollectionInput.shape.name.maxLength,
  maxField: field.name.maxLength,
  maxChoice: field.options.unwrap().element.shape.label.maxLength,
};

const appNames = {
  collections: "Lists",
  mail: "Mail",
  calendar: "Calendar",
  dashboard: "Dashboard",
} satisfies Record<WorkspaceAppId, string>;
await writeFile(
  `${process.argv[2]}/workspace.json`,
  JSON.stringify([
    ...WORKSPACE_APPS.map(({ id, webPath }) => ({
      id,
      webPath,
      name: appNames[id],
      lists: id === "collections" ? lists : undefined,
      folders:
        id === "mail"
          ? MAIL_FOLDERS.map((folder) => ({
              id: folder,
              name: folder.charAt(0).toUpperCase() + folder.slice(1),
            }))
          : undefined,
      maxRecipients: id === "mail" ? BOT_EMAIL_SEND_RECIPIENTS_MAX : undefined,
    })),
    { id: "artifacts", name: "Artifacts", webPath: "/app/artifacts" },
  ]),
);

const tools = BUILTIN_TOOL_NAMES.map((name) => ({
  name,
  label: humanizeToolName(name),
  userComputer: isUserComputerToolName(name),
  canAllow: toolAllowsStandingApproval(name),
})).sort((a, b) => a.label.localeCompare(b.label));
await writeFile(`${process.argv[2]}/tools.json`, JSON.stringify(tools));

// Keep the native picker and its background-run defaults on the same policy as the web.
const modes = ApprovalModeSchema.options;
const approvals = new Map<string, object>();
// Blood's Alphabetic property includes combining marks. Generate the same
// letter/number boundaries used by receiptItems, once per build.
const wordEdges: number[] = [];
for (let code = 0; code <= 0x10ffff; code++) {
  const inWord = continuesReceiptName(String.fromCodePoint(code));
  if (inWord !== (wordEdges.length % 2 === 1)) wordEdges.push(code);
}
approvals.set("receipt", { ...NATIVE_RECEIPT_LABELS, wordEdges });
for (const mode of modes) {
  for (const stored of [...modes, undefined]) {
    for (const available of [false, true]) {
      const away = effectiveAwayMode(mode, stored);
      const choices = modes.filter((next) => next !== "auto" || available || mode === "auto");
      approvals.set(`${mode}:${stored ?? ""}:${available}`, {
        mode,
        awayMode: away,
        choices: choices.map((next) => ({
          mode: next,
          awayMode: nextAwayModeForModeChange(mode, stored, next, available),
        })),
        awayChoices: awayModeChoices(mode, available, away).map((awayMode) => ({ awayMode })),
      });
    }
  }
}
await writeFile(
  `${process.argv[2]}/approvals.json`,
  JSON.stringify({
    ...Object.fromEntries(approvals),
    undoFields: BotSettingsValuesSchema.keyof().options,
  }),
);

const sharp = createRequire(new URL("../../ui-tokens/package.json", import.meta.url))("sharp");
const palette = BOT_COLOR_LIST.map(({ hex, name, previousHex }) => ({
  hex,
  name,
  previousHex,
  r: parseInt(hex.slice(1, 3), 16),
  g: parseInt(hex.slice(3, 5), 16),
  b: parseInt(hex.slice(5), 16),
}));
await writeFile(`${process.argv[2]}/palette.json`, JSON.stringify(palette));
for (const [color, { hex }] of palette.entries()) {
  for (const [index, style] of ["graphic", "matte"].entries()) {
    const svg = illustratedAvatar(style, hex, "", false);
    if (!svg) throw Error("Missing shared portrait");
    await writeFile(
      `${process.argv[2]}/${color * 18 + 16 + index}.rgba`,
      await sharp(Buffer.from(svg)).resize(128, 128).ensureAlpha().raw().toBuffer(),
    );
  }
  for (let shape = 0; shape < 16; shape++) {
    const family = ORGANIC_AVATAR_LOOKS[shape];
    const organic = family !== undefined;
    const box = organic ? ORGANIC_AVATAR_VIEWBOX : SHIPPED_BOT_AVATAR_VIEWBOX;
    const path = organic
      ? organicAvatarPath(avatarIdentitySeed(organicAvatarSampleIdentity(family)))
      : shippedBotAvatarShapePath(shape - 8);
    const ink = botEyeTone(hex) === "dark" ? "#222" : "#fff";
    const eyes = avatarEyeRects(organic ? ORGANIC_AVATAR_EYES : SHIPPED_BOT_AVATAR_EYES)
      .map(
        ({ x, y, width, height, rx }) =>
          `<rect fill="${ink}" x="${x}" y="${y}" width="${width}" height="${height}" rx="${rx}"/>`,
      )
      .join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" width="128" height="128"><path fill="${hex}" stroke="#0002" stroke-width="1" d="${path}"/>${eyes}</svg>`;
    await writeFile(
      `${process.argv[2]}/${color * 18 + shape}.rgba`,
      await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer(),
    );
  }
}

// Use the same Lucide paths as the desktop app. No web runtime ships in the app.
const fromWeb = createRequire(new URL("../../ui-web/package.json", import.meta.url));
const icons = fromWeb("lucide-react");
const { createElement } = fromWeb("react");
const { renderToStaticMarkup } = fromWeb("react-dom/server");
const glyphs = {
  "sidebar.left": "PanelLeftClose",
  magnifyingglass: "Search",
  bell: "Bell",
  "bell.fill": "Bell",
  plus: "Plus",
  desktopcomputer: "Monitor",
  xmark: "X",
  ellipsis: "Ellipsis",
  "chevron.left": "ChevronLeft",
  powerplug: "Plug",
  lock: "Lock",
  "chevron.down": "ChevronDown",
  "chevron.right": "ChevronRight",
  "arrow.up": "ArrowUp",
};
for (const [key, name] of Object.entries(glyphs)) {
  for (const theme of ["dark", "light"]) {
    const color = theme === "dark" ? "#dedede" : "#424242";
    const svg = renderToStaticMarkup(
      createElement(icons[name], {
        size: 16,
        strokeWidth: 1.55,
        color,
        fill: key === "bell.fill" ? color : "none",
      }),
    );
    await writeFile(
      `${process.argv[2]}/${theme}-${key}.rgba`,
      await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer(),
    );
  }
}
await writeFile(`${process.argv[2]}/symbols.json`, JSON.stringify(Object.keys(glyphs)));

// Reuse the website artwork and the bundled Workspace marks. Never fetch arbitrary catalog URLs.
const { mcpAppLogo } = await import("../src/integrations/mcp-app-logos.ts");
const marks = new Map<string, Buffer>();
for (const name of [
  "github",
  "gmail",
  "googlecalendar",
  "linear",
  "notion",
  "slack",
  "telegram",
  "whatsapp",
  "microsoftteams",
  "imessage",
  "wix",
]) {
  marks.set(
    name,
    await readFile(
      new URL(`../../../apps/www/src/components/brand-logos/${name}.svg`, import.meta.url),
    ),
  );
}
for (const name of ["drive", "docs", "sheets", "slides"]) {
  const url = mcpAppLogo(`https://${name}mcp.googleapis.com/mcp`);
  if (url) marks.set(`google${name}`, Buffer.from(url.split(",")[1], "base64"));
}
marks.set(
  "mail",
  Buffer.from(renderToStaticMarkup(createElement(icons.Mail, { size: 24, color: "#287ae8" }))),
);
for (const [name, svg] of marks) {
  await writeFile(
    `${process.argv[2]}/mark-${name}.rgba`,
    await sharp(svg, { density: 216 })
      .resize(48, 48, { fit: "contain", background: "#0000" })
      .ensureAlpha()
      .raw()
      .toBuffer(),
  );
}
await writeFile(`${process.argv[2]}/marks.json`, JSON.stringify([...marks.keys()]));
