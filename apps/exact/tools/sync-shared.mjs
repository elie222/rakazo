// Builds shared/: the code this app shares with the other clients, in the form Exact can read.
//
// Exact type-checks a data module against `.d.ts` files only, and traces every import it
// resolves, so the packages' source (hundreds of modules) is turned into a few files:
//   live-thread.js    the live-thread reducers of `@rakazo/core`, bundled, with live-thread.d.ts
//   avatar-art.js     the still bot avatar, group avatar and chat colours of `@rakazo/core`, with avatar-art.d.ts
//   app-catalog.js    the app catalog's ordering, state and naming of `@rakazo/core`, with app-catalog.d.ts
//   thread-cards.js   how `@rakazo/core` reads questions, tool work, failed runs, message actions and replies, with thread-cards.d.ts
//   routine-presets.js  the routine schedules, drafts and run history of `@rakazo/core`, with routine-presets.d.ts
//   bot-model.js     a bot's model and thinking choices from `@rakazo/core`, with bot-model.d.ts
//   model-providers.js how `@rakazo/core` groups model choices by provider, with model-providers.d.ts
//   model-connection-form.js, model-settings-form.js, model-role-settings.js, model-probe.js,
//   model-oauth.js, model-connection-error.js  the model connection, model settings, model role
//                    and subscription sign-in helpers of `@rakazo/core`, each with its .d.ts
//   model-backups.js, openai-compatible-ui.js, model-connections.js, model-provider.js  how `@rakazo/contracts` names
//                    model choices and connections and reads hosted OpenAI-compatible presets
//   signup-policy.js  whether a sign-up of `@rakazo/core` waits for the person to confirm their email, with signup-policy.d.ts
//   chat-snooze.js   when a snoozed chat wakes and the snooze presets of `@rakazo/core`, with chat-snooze.d.ts
//   bot-sections.js  how `@rakazo/core` groups a chat list into pinned chats and sections, with bot-sections.d.ts
//   organizations.js who may manage an organization, and who an address typed into a Space's invite is, from `@rakazo/core`
//   action-approval.js the approval rule labels, choices and effects of `@rakazo/core`, with action-approval.d.ts
//   room-settings.js how `@rakazo/core` reads and changes a team-chat room's listening and automated senders
//   spending.js      how `@rakazo/core` reads and shows a spending limit's amount, with spending.d.ts
//   search.js        how `@rakazo/core` keys, dedupes and previews Space search results, with search.d.ts
//   bot-templates.js the apps a bot template works with, from `@rakazo/core`, with bot-templates.d.ts
//   open-work-list.js which of a bot's open work its settings show, from `@rakazo/core`, with open-work-list.d.ts
//   artifact-sandbox.js, review.js, page-links.js  how `@rakazo/core` builds a page's sandboxed document and
//                    reads what it posts, a page review's comments, and which page card is the newest
//   ui-locale.js     the app languages `@rakazo/core` names for language pickers, with ui-locale.d.ts
//   device-timezone.js how `@rakazo/core` reads and compares the device's timezone, with device-timezone.d.ts
//   password-policy.js the password length limits of `@rakazo/core`, with password-policy.d.ts
//   first-bot.js     when `@rakazo/core` asks the server for a new account's first bot, with first-bot.d.ts
//   auth.js          the sign-in buttons a server lists, from `@rakazo/contracts`
//   signup-survey.js the signup survey's choices and answers, from `@rakazo/contracts`
//   labs.js          the Labs features an account opts into, from `@rakazo/contracts`
//   vault.js         the Vault's bot access, save and import rules of `@rakazo/core`, with vault.d.ts
//   agent-import-reader.js how `@rakazo/core` reads an agent's backup or export on this device
//   bot.js           a bot's name and description limits from `@rakazo/contracts`
//   import-setup.js, tool-activity.js  the checklist an imported agent's chat keeps, and when it is retired
//   network-host.js  the server address validation from `@rakazo/contracts`
//   groups.js        a group's member limits and default name from `@rakazo/contracts`
//   bot-email.js     how `@rakazo/contracts` suggests and checks a bot's email address name
//   bot-memory.js    which of a bot's memory notes `@rakazo/contracts` counts as empty or deletable
//   vault-items.js, vault-import.js, bot-secrets.js  the Vault's kinds, CSV import and saved values from `@rakazo/contracts`
//   contracts.d.ts    the types of `@rakazo/contracts` (types only: import them with `import type`)
// Every declaration points into types.d.ts, where each source module is one ambient module.
// Run it with `bun run shared` after a change under packages/contracts or packages/core.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  globSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = resolve(app, "../../packages");
const out = resolve(app, "shared");
const declarations = join(out, ".declarations");
const SCOPE = "rakazo-shared";
const TYPES_ONLY = { contracts: "contracts/src/index" };
const CODE = {
  "network-host": "contracts/src/clients/network-host",
  "phone-pairing": "contracts/src/clients/phone-pairing",
  computer: "contracts/src/computers/computer",
  "user-device-client": "core/src/devices/user-device-client",
  groups: "contracts/src/spaces/groups",
  bot: "contracts/src/bots/bot",
  "bot-access": "contracts/src/bot-access/bot-access",
  collections: "contracts/src/artifacts/collections",
  "bot-email": "contracts/src/bots/bot-email",
  "bot-memory": "contracts/src/bots/bot-memory",
  "bot-secrets": "contracts/src/bots/bot-secrets",
  "vault-items": "contracts/src/integrations/vault-items",
  "organization-vault-problems": "contracts/src/integrations/organization-vault-problems",
  "vault-import": "contracts/src/integrations/vault-import",
  "agent-import": "contracts/src/integrations/agent-import",
  "agent-import-reader": "core/src/agent-import/index",
  "agent-import-document": "core/src/agent-import/document",
  "agent-import-rakazo-export": "core/src/agent-import/rakazo-export",
  "agent-import-selection": "core/src/agent-import/selection",
  "import-setup": "core/src/agent-import/setup",
  "tool-activity": "core/src/runs/tool-activity",
  "live-thread": "core/src/threads/live-thread",
  "composer-slash": "core/src/composer/composer-slash",
  "attachment-mime": "core/src/messages/attachments",
  "avatar-art": "core/src/avatars/avatar-art",
  "app-catalog": "core/src/integrations/app-catalog",
  "messaging-providers": "core/src/messaging/messaging-providers",
  "meeting-display": "core/src/meetings/meeting-display",
  "avatar-messages": "i18n/src/avatar-messages",
  "meeting-status": "i18n/src/meeting-status",
  "model-refresh": "i18n/src/model-refresh",
  "plugin-category-messages": "i18n/src/plugin-category-messages",
  "run-status": "i18n/src/run-status",
  "activity-preview": "i18n/src/activity-preview",
  "routine-event-messages": "i18n/src/routine-event-messages",
  "avatar-set-request.prompt": "i18n/src/avatar-set-request.prompt",
  "import-need": "i18n/src/import-need",
  "activity-sections": "core/src/runs/activity-sections",
  "record-format": "core/src/collections/record-format",
  "activity-filters": "core/src/runs/activity-filters",
  "messaging-requests": "core/src/messaging/messaging-requests",
  "room-settings": "core/src/bots/room-settings",
  "thread-cards": "core/src/threads/thread-cards",
  "message-quote": "core/src/messages/message-quote",
  "call-client": "core/src/calls/call-client",
  "display-name": "core/src/bots/display-name",
  "speech-locale": "core/src/calls/speech-locale",
  "speech-text": "core/src/calls/speech-text",
  "voice-assignment": "core/src/calls/voice-assignment",
  "voice-response": "core/src/calls/voice-response",
  "routine-presets": "core/src/routines/routine-presets",
  "bot-model": "core/src/bots/bot-model",
  "model-providers": "core/src/models/model-providers",
  "model-connection-form": "core/src/models/model-connection-form",
  "model-settings-form": "core/src/models/model-settings-form",
  "provider-settings-form": "core/src/models/provider-settings-form",
  "model-role-settings": "core/src/models/model-role-settings",
  "model-probe": "core/src/models/model-probe",
  "model-oauth": "core/src/models/model-oauth",
  "model-connection-error": "core/src/models/model-connection-error",
  "model-backups": "contracts/src/models/model-backups",
  "openai-compatible-ui": "contracts/src/models/openai-compatible-ui",
  "model-connections": "contracts/src/models/model-connections",
  "model-headers": "contracts/src/models/model-headers",
  "model-provider": "contracts/src/models/model-provider",
  "signup-policy": "core/src/account/signup-policy",
  "chat-snooze": "core/src/threads/chat-snooze",
  "bot-sections": "core/src/bots/bot-sections",
  organizations: "core/src/account/organizations",
  "action-approval": "core/src/runs/approval/action-approval",
  spending: "core/src/billing/spending",
  "usage-model-labels": "core/src/billing/usage-model-labels",
  "best-effort": "logging/src/best-effort",
  "console-logger": "logging/src/console-logger",
  subscription: "core/src/billing/subscription",
  billing: "contracts/src/billing/billing",
  search: "core/src/primitives/search",
  retry: "core/src/primitives/retry",
  "bot-templates": "core/src/bots/bot-templates",
  "open-work-list": "core/src/bots/open-work-list",
  "artifact-sandbox": "core/src/computers/artifact-sandbox",
  "mcp-app": "core/src/integrations/mcp-app",
  review: "core/src/pages/review",
  "page-links": "core/src/messages/page-links",
  "ui-locale": "core/src/locale/ui-locale",
  "device-timezone": "core/src/locale/device-timezone",
  "password-policy": "core/src/account/password-policy",
  "first-bot": "core/src/account/first-bot",
  auth: "contracts/src/account/auth",
  "signup-survey": "contracts/src/account/signup-survey",
  labs: "contracts/src/labs",
  vault: "core/src/integrations/vault",
};
const ENTRIES = { ...TYPES_ONLY, ...CODE };

rmSync(out, { recursive: true, force: true });

const compiled = spawnSync("pnpm", ["exec", "tsc", "-p", "tools/shared.tsconfig.json"], {
  cwd: app,
  stdio: "inherit",
});
if (compiled.status !== 0) process.exit(compiled.status ?? 1);
// A module written in JavaScript beside its own declaration is an input, so tsc emits nothing for it.
for (const file of globSync("{contracts,core}/src/**/*.d.ts", { cwd: packages })) {
  if (existsSync(join(packages, file.replace(/\.d\.ts$/, ".js"))))
    cpSync(join(packages, file), join(declarations, file));
}

/** The ambient module a specifier written in `from` names, or the specifier itself for an installed package. */
function moduleId(from, specifier) {
  if (specifier === "@rakazo/contracts") return `${SCOPE}/${ENTRIES.contracts}`;
  const contractsEntry = specifier.match(/^@rakazo\/contracts\/(.+)$/)?.[1];
  if (contractsEntry && CODE[contractsEntry]) return `${SCOPE}/${CODE[contractsEntry]}`;
  if (!specifier.startsWith(".")) return specifier;
  return `${SCOPE}/${posix.join(posix.dirname(from), specifier).replace(/\.(js|ts)$/, "")}`;
}

const modules = globSync("**/*.d.ts", { cwd: declarations })
  .sort()
  .map((file) => {
    const id = file
      .split("\\")
      .join("/")
      .replace(/\.d\.ts$/, "");
    // Exact traces each type import. Repeating one per schema node overflows the compiler's
    // output buffer on large RPC declarations, so resolve each package once per module.
    const imports = new Map();
    const body = readFileSync(join(declarations, file), "utf8")
      .replace(/\bimport\("(zod|zod\/v4\/core|@orpc\/contract)"\)\./g, (_, specifier) => {
        if (!imports.has(specifier)) imports.set(specifier, `__exactType${imports.size}`);
        return `${imports.get(specifier)}.`;
      })
      .replace(
        /(\bfrom\s+|\bimport\(\s*|\bimport\s+)(["'])([^"']+)\2/g,
        (_, lead, quote, specifier) => `${lead}${quote}${moduleId(id, specifier)}${quote}`,
      )
      // Everything inside `declare module` is already ambient.
      .replace(/^(\s*)(export\s+)?declare\s+/gm, "$1$2");
    const aliases = [...imports]
      .map(([specifier, name]) => `import type * as ${name} from "${specifier}";\n`)
      .join("");
    return `declare module "${SCOPE}/${id}" {\n${aliases}${body}\n}\n`;
  });
writeFileSync(
  join(out, "types.d.ts"),
  `// Generated by tools/sync-shared.mjs. Do not edit.\n${modules.join("\n")}`,
);
rmSync(declarations, { recursive: true, force: true });

for (const [name, entry] of Object.entries(ENTRIES)) {
  writeFileSync(
    join(out, `${name}.d.ts`),
    `/// <reference path="./types.d.ts" />\nexport * from "${SCOPE}/${entry}";\n`,
  );
}

// json5's browser build carries a polyfill that builds code from a string, which native hosts
// refuse; its ES module build has none.
const json5Module = {
  name: "json5-module",
  setup(build) {
    const entry = createRequire(join(packages, "core/package.json")).resolve("json5");
    build.onResolve({ filter: /^json5$/ }, () => ({
      path: join(dirname(entry), "../dist/index.mjs"),
    }));
  },
};

// The Markdown parser must also run in the native data module, where there is no document.
const markdownEntities = {
  name: "markdown-entities",
  setup(build) {
    build.onResolve({ filter: /^decode-named-character-reference$/ }, ({ importer, path }) => ({
      path: createRequire(importer).resolve(path),
    }));
  },
};

// One bundle per entry, with what they share (the contracts' schemas) in a chunk loaded once.
const bundle = await Bun.build({
  entrypoints: Object.values(CODE).map((entry) => join(packages, `${entry}.ts`)),
  outdir: out,
  format: "esm",
  target: "browser",
  splitting: true,
  naming: { entry: "[name].js", chunk: "chunk-[hash].js" },
  external: ["zod", "@orpc/contract"],
  plugins: [json5Module, markdownEntities],
});
if (!bundle.success) {
  for (const log of bundle.logs) console.error(log);
  process.exit(1);
}
// An entry that is a folder's `index` is bundled under that name, so it takes its own.
for (const [name, entry] of Object.entries(CODE)) {
  if (posix.basename(entry) === "index") renameSync(join(out, "index.js"), join(out, `${name}.js`));
}
