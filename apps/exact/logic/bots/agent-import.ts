import type {
  AgentImportFile,
  AgentImportMemoryDestination,
  AgentImportPlan,
  AgentImportWarning,
} from "@rakazo/contracts";
import { agentImportErrorReason } from "@rakazo/contracts";
import {
  AGENT_IMPORT_MAX_BATCH,
  AGENT_IMPORT_MAX_FILE_LENGTH,
  AGENT_IMPORT_MAX_TOTAL_LENGTH,
  AgentImportPlanSchema,
  GROK_BOT_EXPORT_MAX_LENGTH,
  GROK_BOT_EXPORT_PATH,
  RAKAZO_BOT_EXPORT_PATH,
  RAKAZO_EXPORT_MAX_BYTES,
} from "@rakazo/contracts/agent-import";
import { BOT_DESCRIPTION_MAX_LENGTH } from "@rakazo/contracts/bot";
import type { AgentImportReader, GrokBot, GrokBotExportErrorCode } from "@rakazo/core/agent-import";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  AGENT_IMPORT_ASSISTANTS,
  AGENT_IMPORT_NOT_FOUND,
  AgentImportArchiveError,
  agentImportSkillFiles,
  agentImportUpload,
  chooseAgentImportFiles,
  GROK_BOT_EXPORT_PROMPT,
  GROK_BOT_REPLY_MAX_LENGTH,
  GrokBotExportError,
  grokBotExportJson,
  hasAgentImportSecrets,
  looksLikeCredential,
  openAgentImportArchive,
  parseGrokBotExport,
  readRakazoBotExport,
} from "@rakazo/core/agent-import";
import { AGENT_IMPORT_PROMPT, isAgentDocument } from "@rakazo/core/agent-import-document";
import {
  agentImportSelection,
  agentImportUncheckedByDefault,
} from "@rakazo/core/agent-import-selection";
import { importSkipMessage } from "@rakazo/i18n/import-need";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { readAgentImportDirectory } from "./agent-import-directory.ts";
import { importStatusText, need } from "./import-status.ts";

type Review = Result<"reviewAgentImport">;
type Item = Review["sections"][number]["items"][number];
type Section = Review["sections"][number];

/** One bot a read holds. `refusal` says why it cannot come over, "" when it can. */
type Candidate = {
  id: string;
  name: string;
  file: AgentImportFile | null;
  refusal: string;
  fingerprint?: string;
};

type ExportReceipt = { key: string; botId: string; error: string };

/** A preview, with what its create sends. */
type Prepared = {
  plan: AgentImportPlan;
  files: AgentImportFile[];
  skillFiles: Record<string, string[]>;
  secrets: boolean;
  secretsAvailable: boolean;
};

/**
 * Something read on this device for one Space: an assistant's backup, or the bots of a reply or
 * export. Nothing is sent until a bot of it is previewed.
 */
type Read = {
  spaceId: string;
  /** The catalog's name for where it came from, "" for a reply or a Rakazo export. */
  origin: string;
  reader: AgentImportReader | null;
  candidates: Candidate[];
  keys: Map<string, string>;
  receipts: Map<string, ExportReceipt>;
  prepared: Map<string, Promise<Prepared>>;
};

const reads = new Map<string, Read>();
let readsAsked = 0;
let exportSession = { scope: "", receipts: new Map<string, ExportReceipt>() };

const RAKAZO = "rakazo";
const ANOTHER = "another";

const TOO_LARGE = "These files are too large to import.";
const UNREADABLE_BACKUP = "This backup could not be read.";
const UNREADABLE = "Could not read these files";
const NOT_A_REPLY = "Use the Markdown reply created with the import prompt.";
const AGAIN = "Choose the files again.";

/** What a bad export says, naming the assistant it should have come from. */
function exportError(code: GrokBotExportErrorCode, origin: string): string {
  switch (code) {
    case "not_export":
      return origin
        ? `That isn't a ${origin} export. Paste its whole reply.`
        : "That isn't a bot export from Rakazo.";
    case "cut_off":
      return "The reply looks cut off. Ask for the rest, then paste both.";
    case "too_large":
      return "This export is too large to import.";
    case "newer_version":
      return "This export is newer than Rakazo can read. Update Rakazo and try again.";
  }
}

const CREATE_ERRORS: Record<string, string> = {
  selection_mismatch: "These files or choices no longer match. Choose the files again.",
  cannot_run_here: "Something you chose cannot work here. Untick it and try again.",
  model_needs_key: "Connect this model's provider first.",
  instructions_too_long: "Instructions are too long. Untick some files.",
  import_reused: "This import was already used. Choose the files again.",
  name_just_taken: "Something with the same name was just added. Try again.",
  key_unverified: "An imported API key could not be checked. Try again.",
  key_check_failed: "An imported API key could not be used. Untick it and try again.",
  name_required: "This bot has no name. Review it to give it one.",
};

function createError(message: string, reason: string, path: string | undefined): string {
  if (reason === "instructions_too_long" && path === RAKAZO_BOT_EXPORT_PATH)
    return "Its instructions are longer than a bot can have.";
  if (
    reason === "import_reused" &&
    (path === RAKAZO_BOT_EXPORT_PATH || path === GROK_BOT_EXPORT_PATH)
  )
    return "This export already created a bot that can't be opened here.";
  return CREATE_ERRORS[reason] ?? message;
}

function previouslyCreatedBot(reason: string, data?: Record<string, unknown>): string {
  const id = data?.botId;
  return reason === "import_reused" && typeof id === "string" ? id : "";
}

function keyFor(source: Read, id: string): string {
  const receipt = source.receipts.get(id);
  if (receipt) return receipt.key;
  let key = source.keys.get(id);
  if (!key) {
    key = crypto.randomUUID();
    source.keys.set(id, key);
  }
  return key;
}

async function exportFingerprint(bytes: Uint8Array<ArrayBuffer>, filename = ""): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return JSON.stringify([filename, ...digest]);
}

/** Reselecting an export in the same sheet keeps its key and any confirmed creation. */
async function rememberExports(source: Read, receipts: Map<string, ExportReceipt>) {
  const occurrences = new Map<string, number>();
  for (const { id, file, fingerprint } of source.candidates) {
    if (file?.path !== RAKAZO_BOT_EXPORT_PATH && file?.path !== GROK_BOT_EXPORT_PATH) continue;
    const exportId =
      fingerprint ?? (await exportFingerprint(new TextEncoder().encode(file.content)));
    const group = `${file.path}:${exportId}`;
    const occurrence = occurrences.get(group) ?? 0;
    occurrences.set(group, occurrence + 1);
    const identity = `${group}:${occurrence}`;
    const receipt = receipts.get(identity) ?? { key: crypto.randomUUID(), botId: "", error: "" };
    receipts.set(identity, receipt);
    source.receipts.set(id, receipt);
  }
}

function readError(error: unknown, directory = false): string {
  rethrowBake(error);
  if (error instanceof AgentImportArchiveError && error.reason === "too_large") return TOO_LARGE;
  if (error instanceof Refusal) return error.message;
  if (directory) return "This folder could not be read.";
  return error instanceof AgentImportArchiveError ? UNREADABLE_BACKUP : UNREADABLE;
}

async function readBytes(
  storage: Storage,
  path: string,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if ((await storage.fs.stat(path)).size > maxBytes) throw new Refusal(TOO_LARGE);
  return new Uint8Array(await storage.fs.readFile(path));
}

async function readText(storage: Storage, path: string, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBytes(storage, path, maxBytes));
}

async function checkExportSizes(
  storage: Storage,
  paths: string[],
  maxBytes: number,
  maxFileBytes = maxBytes,
) {
  let bytes = 0;
  for (const path of paths) {
    let size: number;
    try {
      size = (await storage.fs.stat(path)).size;
    } catch (error) {
      // The reader reports inaccessible files with the rest of the import results.
      rethrowBake(error);
      continue;
    }
    if (size > maxFileBytes) continue;
    bytes += size;
    if (bytes > maxBytes) throw new Refusal(TOO_LARGE);
  }
}

/** A reply saved as a file, which must be UTF-8. */
async function readReply(storage: Storage, path: string): Promise<string> {
  const bytes = await readBytes(storage, path, AGENT_IMPORT_MAX_FILE_LENGTH * 4);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    rethrowBake(error);
    throw new Refusal("Choose a Markdown file saved as UTF-8.");
  }
}

async function readArchive(storage: Storage, path: string, limits = AGENT_IMPORT_ARCHIVE_LIMITS) {
  if ((await storage.fs.stat(path)).size > AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes)
    throw new AgentImportArchiveError("too_large");
  return openAgentImportArchive(new Uint8Array(await storage.fs.readFile(path)), limits);
}

/** A chosen file's bots, or those of each export inside a .zip of them. */
async function exportFileBots(storage: Storage, path: string, name: string): Promise<GrokBot[]> {
  if (!name.toLowerCase().endsWith(".zip"))
    return parseGrokBotExport(await readText(storage, path, GROK_BOT_REPLY_MAX_LENGTH * 4));
  // A character can take four bytes, so the archive's byte limits follow the export's.
  const archive = await readArchive(storage, path, {
    ...AGENT_IMPORT_ARCHIVE_LIMITS,
    fileBytes: GROK_BOT_EXPORT_MAX_LENGTH * 4,
    readBytes: GROK_BOT_REPLY_MAX_LENGTH * 4,
  });
  const bots = archive.paths
    .filter((entry) => {
      const file = entry.split("/").at(-1) ?? "";
      return (
        file.toLowerCase().endsWith(".json") &&
        !file.startsWith(".") &&
        !entry.includes("__MACOSX/")
      );
    })
    .flatMap((entry) => {
      try {
        return parseGrokBotExport(archive.read(entry));
      } catch (error) {
        if (error instanceof GrokBotExportError && error.code === "not_export") return [];
        throw error;
      }
    });
  if (bots.length === 0) throw new GrokBotExportError("not_export");
  return bots;
}

/** One chosen Rakazo export as a bot, or, when it cannot come over, a row saying why. */
async function rakazoCandidate(
  storage: Storage,
  path: string,
  name: string,
  index: number,
  alone: boolean,
): Promise<Candidate> {
  const id = String(index);
  try {
    // Larger files hold workspace and history the import leaves behind; their parse stays bounded.
    const bytes = await readBytes(storage, path, RAKAZO_EXPORT_MAX_BYTES);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Refusal("Choose a file saved as UTF-8.");
    }
    const exported = readRakazoBotExport(text);
    const content = JSON.stringify(exported);
    if (content.length > GROK_BOT_EXPORT_MAX_LENGTH) throw new GrokBotExportError("too_large");
    return {
      id,
      name: exported.bot.name.trim() || name,
      fingerprint: await exportFingerprint(bytes, name),
      file: { path: RAKAZO_BOT_EXPORT_PATH, content },
      refusal: "",
    };
  } catch (error) {
    rethrowBake(error);
    const tooLarge =
      (error instanceof GrokBotExportError && error.code === "too_large") ||
      (error instanceof Refusal && error.message === TOO_LARGE);
    if (alone && !tooLarge) throw error;
    return {
      id,
      name,
      file: null,
      refusal:
        error instanceof GrokBotExportError
          ? exportError(error.code, "")
          : tooLarge
            ? TOO_LARGE
            : readError(error),
    };
  }
}

function replyFile(content: string): AgentImportFile {
  if (content.length > AGENT_IMPORT_MAX_FILE_LENGTH)
    throw new Refusal("The reply is too long to import.");
  if (!isAgentDocument(content)) throw new Refusal(NOT_A_REPLY);
  return { path: "agent.md", content };
}

/** Reads what was chosen or pasted, on this device. */
async function read(
  storage: Storage,
  spaceId: string,
  originId: string,
  paths: string[],
  names: string[],
  text: string,
  folder: string,
): Promise<Read> {
  const assistant = AGENT_IMPORT_ASSISTANTS.find((item) => item.id === originId);
  const fresh = (candidates: Candidate[], reader: AgentImportReader | null = null): Read => ({
    spaceId,
    origin: assistant?.name ?? "",
    reader,
    candidates,
    keys: new Map(),
    receipts: new Map(),
    prepared: new Map(),
  });
  if (assistant?.home) {
    if (folder) {
      // Browser document handles cannot tell the app whether a name points through a symlink.
      if (exactHost() !== "native") throw new Refusal("Choose a backup of the folder.");
      return fresh([], await readAgentImportDirectory(storage, folder));
    }
    const [path] = paths;
    if (!path) throw new Refusal(UNREADABLE);
    return fresh([], await readArchive(storage, path));
  }
  if ((assistant || originId === RAKAZO) && paths.length > AGENT_IMPORT_MAX_BATCH)
    throw new Refusal(`Choose at most ${AGENT_IMPORT_MAX_BATCH} exports at a time.`);
  if (assistant) {
    try {
      const maxBytes = GROK_BOT_REPLY_MAX_LENGTH * 4;
      await checkExportSizes(storage, paths, maxBytes, AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes);
      const parts: string[] = [];
      let length = 0;
      for (const [index, path] of paths.entries()) {
        for (const bot of await exportFileBots(storage, path, names[index] ?? "")) {
          const part = grokBotExportJson(bot);
          length += part.length + (parts.length ? 2 : 0);
          if (length > GROK_BOT_REPLY_MAX_LENGTH) throw new GrokBotExportError("too_large");
          parts.push(part);
        }
      }
      const bots = paths.length ? parts.join("\n\n") : text;
      return fresh(
        parseGrokBotExport(bots).map((bot, index) => {
          const content = grokBotExportJson(bot);
          const tooLarge = content.length > GROK_BOT_EXPORT_MAX_LENGTH;
          return {
            id: String(index),
            name: bot.name,
            file: tooLarge ? null : { path: GROK_BOT_EXPORT_PATH, content },
            refusal: tooLarge ? exportError("too_large", assistant.name) : "",
          };
        }),
      );
    } catch (error) {
      if (error instanceof GrokBotExportError)
        throw new Refusal(exportError(error.code, assistant.name));
      throw error;
    }
  }
  if (originId === RAKAZO) {
    await checkExportSizes(
      storage,
      paths,
      AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes,
      RAKAZO_EXPORT_MAX_BYTES,
    );
    try {
      const candidates: Candidate[] = [];
      for (const [index, path] of paths.entries())
        candidates.push(
          await rakazoCandidate(storage, path, names[index] ?? "", index, paths.length === 1),
        );
      return fresh(candidates);
    } catch (error) {
      if (error instanceof GrokBotExportError) throw new Refusal(exportError(error.code, ""));
      throw error;
    }
  }
  const [path] = paths;
  const document = path ? await readReply(storage, path) : text;
  return fresh([{ id: "0", name: "", file: replyFile(document), refusal: "" }]);
}

/** The files a preview and its create send: from a backup, only those the import uses. */
async function prepare(
  store: Store,
  source: Read,
  candidate: Candidate | undefined,
  secrets: boolean,
): Promise<Prepared> {
  let files: AgentImportFile[];
  let skillFiles: Record<string, string[]> = {};
  let secretsAvailable = false;
  if (source.reader) {
    const reader = source.reader;
    const chosen = await chooseAgentImportFiles(reader.paths, reader.read, {
      includeSecrets: secrets,
      size: reader.size,
    });
    skillFiles = agentImportSkillFiles(
      reader.paths,
      new Map(chosen.entries.map((entry) => [entry.path, entry.home])),
    );
    secretsAvailable =
      chosen.hasSecretFiles ||
      chosen.entries.some(({ home, content }) => hasAgentImportSecrets(home, content));
    files = agentImportUpload(chosen.entries, { includeSecrets: secrets });
  } else {
    if (!candidate?.file) throw new Refusal(UNREADABLE);
    files = [candidate.file];
  }
  if (files.length === 0) throw new Refusal(AGENT_IMPORT_NOT_FOUND);
  const plan = AgentImportPlanSchema.parse(
    await rpc(
      store,
      "bots/importPreview",
      { files, includeSecrets: secrets && secretsAvailable, skillFiles },
      { space: source.spaceId, timeout: 30_000 },
    ),
  );
  return { plan, files, skillFiles, secrets: secrets && secretsAvailable, secretsAvailable };
}

/** A read's preview of one bot, asked once and kept until it fails. */
function prepared(
  store: Store,
  readId: string,
  spaceId: string,
  botId: string,
  secrets: boolean,
): Promise<Prepared> {
  const source = reads.get(readId);
  if (!source || source.spaceId !== spaceId) throw new Refusal(AGAIN);
  const key = `${botId}\n${secrets}`;
  let found = source.prepared.get(key);
  if (!found) {
    const candidate = source.candidates.find((entry) => entry.id === botId) ?? source.candidates[0];
    found = prepare(store, source, candidate, secrets);
    found.catch(() => source.prepared.delete(key));
    source.prepared.set(key, found);
  }
  return found;
}

/** Warnings the status note already says. */
const STATUS_WARNINGS: ReadonlySet<AgentImportWarning> = new Set([
  "needs_setup",
  "unsupported_command",
  "local_path",
  "bundled_files",
]);
const KEY_NOTE = "Looks like it contains a key";

const WARNING_TEXT: Partial<Record<AgentImportWarning, string>> = {
  runs_code: "Contains code to run",
  dropped_settings: "Some settings are not imported",
  changed_schedule: "Timing may differ",
};

const join = (parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(", ");

function statusNote(
  status: AgentImportPlan["skills"][number]["status"],
  warnings: AgentImportWarning[],
): string {
  const others = warnings.filter(
    (warning) =>
      !STATUS_WARNINGS.has(warning) && !(warning === "runs_code" && status.kind === "needs_review"),
  );
  return join([
    status.kind === "ready" ? null : importStatusText(status),
    ...others.map((warning) => WARNING_TEXT[warning]),
  ]);
}

const changed = (entries: readonly { warnings: AgentImportWarning[] }[]) =>
  entries.some((entry) =>
    entry.warnings.some(
      (warning) => warning === "dropped_settings" || warning === "changed_schedule",
    ),
  );

const blank: Omit<Item, "id" | "title" | "content"> = {
  spaceTitle: "",
  note: "",
  offNote: "",
  checked: true,
  off: false,
  memory: false,
  needs: "",
  provider: "",
  modelKey: "",
  modelNote: "",
};

/** A label that itself looks like a key reads as its kind and position instead. */
const safeLabel = (label: string, containsKey: boolean | undefined, fallback: string) =>
  containsKey && looksLikeCredential(label) ? fallback : label;

/** The review of a plan: one section per kind of thing, a box per item, as the web shows it. */
function reviewOf(prepared: Prepared, readId: string, spaceId: string): Review {
  const { plan } = prepared;
  const unchecked = new Set(agentImportUncheckedByDefault(plan));
  const assistant = AGENT_IMPORT_ASSISTANTS.find((item) => item.id === plan.source);
  const defaultNote = assistant ? `Default from ${assistant.name}` : "";
  // An assistant's export has no files: its memory is named for what it holds.
  const exportMemoryTitle = (path: string) => {
    if (!assistant || assistant.home) return null;
    const [, stem, part] = /^(MEMORY|USER)(?:-(\d+))?\.md$/.exec(path) ?? [];
    if (!stem) return null;
    const name = stem === "USER" ? "About you" : "What it remembers";
    return part ? `${name} ${part}` : name;
  };
  const ticked = (id: string) => !unchecked.has(id);
  const keyedProviders = new Set(
    plan.apiKeys.filter((key) => ticked(key.id)).map((key) => key.provider),
  );
  const modelUsableFor = (model: AgentImportPlan["routines"][number]["model"]) =>
    Boolean(model) &&
    (model!.status === "ready" ||
      (model!.status === "needs_key" && keyedProviders.has(model!.provider)));
  const section = (key: string, title: string, items: Item[], forceOpen = false): Section[] =>
    items.length
      ? [{ key, title, open: forceOpen || items.some((item) => item.off || !item.checked), items }]
      : [];
  const sections: Section[] = [
    ...section(
      "instructions",
      "Instructions",
      plan.instructions.map((entry, index) => ({
        ...blank,
        id: entry.id,
        title: safeLabel(entry.title, entry.containsKey, `Instructions ${index + 1}`),
        content: entry.content,
        checked: ticked(entry.id),
        note: join([
          entry.role === "persona" ? "Persona" : "Working instructions",
          entry.containsKey && KEY_NOTE,
          entry.stock
            ? defaultNote
            : entry.mentions.length
              ? `Mentions: ${entry.mentions.join(", ")}`
              : null,
        ]),
      })),
    ),
    ...section(
      "memory",
      "Memory",
      plan.memory.map((entry, index) => {
        const fallback = `Memory ${index + 1}`;
        const title = safeLabel(
          exportMemoryTitle(entry.path) ?? entry.title,
          entry.containsKey,
          fallback,
        );
        return {
          ...blank,
          id: entry.id,
          title,
          spaceTitle:
            entry.spacePath === entry.path
              ? title
              : safeLabel(`${title}, saved as ${entry.spacePath}`, entry.containsKey, fallback),
          content: entry.content,
          checked: ticked(entry.id),
          memory: true,
          note: join([entry.containsKey && KEY_NOTE, entry.stock && defaultNote]),
        };
      }),
    ),
    ...section(
      "skills",
      "Skills",
      plan.skills.map((entry, index) => ({
        ...blank,
        id: entry.id,
        title: safeLabel(
          entry.name === entry.title ? entry.title : `${entry.title}, saved as ${entry.name}`,
          entry.containsKey,
          `Skill ${index + 1}`,
        ),
        content: entry.description ? `${entry.description}\n\n${entry.content}` : entry.content,
        checked: ticked(entry.id),
        off: entry.status.kind === "unsupported",
        note: join([entry.containsKey && KEY_NOTE, statusNote(entry.status, entry.warnings)]),
      })),
    ),
    ...section(
      "model",
      "Model",
      plan.model
        ? [
            {
              ...blank,
              id: plan.model.id,
              title: plan.model.title,
              content: `${plan.model.provider}\n${plan.model.modelId}`,
              checked: ticked(plan.model.id),
              off: plan.model.status === "unknown",
              needs: plan.model.status === "needs_key" ? plan.model.provider : "",
              offNote:
                plan.model.status === "unknown"
                  ? "Not in Rakazo's catalog"
                  : need({
                      kind: "api_key",
                      provider: plan.model.providerName ?? plan.model.provider,
                    }),
            },
          ]
        : [],
      // Open while the model cannot be used as the review starts.
      Boolean(
        plan.model &&
          plan.model.status !== "ready" &&
          !plan.apiKeys.some((key) => key.provider === plan.model?.provider && ticked(key.id)),
      ),
    ),
    ...section(
      "mcp",
      "MCP servers",
      plan.mcpServers.map((entry) => ({
        ...blank,
        id: entry.id,
        title: entry.name === entry.title ? entry.title : `${entry.title}, saved as ${entry.name}`,
        content: entry.content,
        checked: ticked(entry.id),
        off: entry.status.kind === "unsupported",
        note: statusNote(entry.status, entry.warnings),
      })),
      changed(plan.mcpServers),
    ),
    ...section(
      "routines",
      "Routines",
      plan.routines.map((entry) => {
        // The sentence is carried separately so the contract can show it only while the
        // provider's key is unticked; it is populated for every model that needs a key.
        const model = entry.model;
        const modelNote =
          model && model.status !== "ready"
            ? `Model ${model.title} is unavailable; this routine will use the bot model.`
            : "";
        return {
          ...blank,
          id: entry.id,
          title: entry.title,
          content: entry.content,
          checked: ticked(entry.id),
          note: join([
            looksLikeCredential(entry.content) && KEY_NOTE,
            statusNote(entry.status, entry.warnings),
          ]),
          modelKey: model?.status === "needs_key" ? model.provider : "",
          modelNote,
        };
      }),
      changed(plan.routines) ||
        plan.routines.some((entry) => entry.model && !modelUsableFor(entry.model)),
    ),
    ...section(
      "leftovers",
      "Send to the new bot",
      plan.leftovers.map((entry, index) => ({
        ...blank,
        id: entry.id,
        title: safeLabel(entry.title, entry.containsKey, `Note ${index + 1}`),
        content: entry.content,
        checked: ticked(entry.id),
        note: entry.containsKey ? KEY_NOTE : "",
      })),
    ),
    ...section(
      "keys",
      "API keys",
      plan.apiKeys.map((entry) => ({
        ...blank,
        id: entry.id,
        title: entry.title,
        content: entry.provider,
        provider: entry.provider,
        checked: ticked(entry.id),
      })),
    ),
  ];
  return {
    error: "",
    readId,
    spaceId,
    name: plan.suggestedName,
    sections,
    secrets: prepared.secretsAvailable,
    skipped: plan.skipped.map((entry) => ({
      label:
        entry.reason !== "not_copied"
          ? entry.path
          : entry.path === "files"
            ? "Workspace files"
            : "Chat history",
      reason: importSkipMessage(entry, plan.source).message,
    })),
  };
}

const NO_REVIEW: Review = {
  error: "",
  readId: "",
  spaceId: "",
  name: "",
  sections: [],
  secrets: false,
  skipped: [],
};

function previewError(error: unknown, source: Read | undefined): string {
  rethrowBake(error);
  const path = source?.candidates[0]?.file?.path;
  if (
    error instanceof ApiError &&
    error.message === AGENT_IMPORT_NOT_FOUND &&
    source &&
    (path === GROK_BOT_EXPORT_PATH || path === RAKAZO_BOT_EXPORT_PATH)
  )
    return exportError("not_export", source.origin);
  if (error instanceof ApiError || error instanceof Refusal) return error.message;
  return readError(error);
}

export const agentImportSources: Pick<
  Sources,
  | "agentImportOrigins"
  | "readAgentImport"
  | "reviewAgentImport"
  | "createAgentImport"
  | "createAgentImportBatch"
> = {
  // The assistants the shared catalog names, then a bot's Export and any other assistant.
  agentImportOrigins: () => [
    ...AGENT_IMPORT_ASSISTANTS.map((assistant) => ({
      id: assistant.id,
      name: assistant.name,
      kind: assistant.home ? "backup" : "prompt",
      home: assistant.home ?? "",
      prompt: assistant.home ? "" : GROK_BOT_EXPORT_PROMPT,
    })),
    { id: RAKAZO, name: "Rakazo", kind: "export", home: "", prompt: "" },
    {
      id: ANOTHER,
      name: "Another assistant",
      kind: "document",
      home: "",
      prompt: AGENT_IMPORT_PROMPT,
    },
  ],

  readAgentImport: async (
    [entryId, spaceId, origin, paths, names, text, folder],
    _store,
    storage,
  ) => {
    try {
      if (!spaceId) throw new Refusal("Choose a Space to import into.");
      const scope = JSON.stringify([entryId, spaceId]);
      if (exportSession.scope !== scope)
        exportSession = { scope, receipts: new Map<string, ExportReceipt>() };
      const receipts = exportSession.receipts;
      const asked = ++readsAsked;
      const source = await read(storage, spaceId, origin, paths, names, text, folder);
      await rememberExports(source, receipts);
      const id = crypto.randomUUID();
      // One import is open at a time: the newest read lets go of earlier ones and their files.
      if (asked === readsAsked) reads.clear();
      reads.set(id, source);
      const outcomes = [...source.receipts].flatMap(([candidateId, { botId, error }]) =>
        botId || error ? [{ candidateId, id: botId, error }] : [],
      );
      return {
        error: "",
        id,
        spaceId,
        maxBatchBots: AGENT_IMPORT_MAX_BATCH,
        maxBatchChars: AGENT_IMPORT_MAX_TOTAL_LENGTH,
        outcomes,
        // One bot is reviewed at once; a read with several lists them to choose from.
        bots:
          outcomes.length > 0 ||
          source.candidates.length > 1 ||
          source.candidates.some((entry) => entry.refusal)
            ? source.candidates.map(({ id: botId, name, refusal, file }) => ({
                id: botId,
                name,
                refusal,
                chars: file?.content.length ?? 0,
              }))
            : [],
      };
    } catch (error) {
      return {
        error: readError(error, folder !== ""),
        id: "",
        spaceId,
        bots: [],
        outcomes: [],
        maxBatchBots: AGENT_IMPORT_MAX_BATCH,
        maxBatchChars: AGENT_IMPORT_MAX_TOTAL_LENGTH,
      };
    }
  },

  reviewAgentImport: async ([readId, spaceId, botId, secrets], store) => {
    if (!readId) return NO_REVIEW;
    try {
      return reviewOf(await prepared(store, readId, spaceId, botId, secrets), readId, spaceId);
    } catch (error) {
      return { ...NO_REVIEW, readId, spaceId, error: previewError(error, reads.get(readId)) };
    }
  },

  createAgentImport: async (
    [readId, spaceId, botId, secrets, name, flipped, spaceMemory],
    store,
  ) => {
    let id = "";
    const result = await reply(async () => {
      const source = reads.get(readId);
      if (!source || source.spaceId !== spaceId) throw new Refusal(AGAIN);
      const ready = await prepared(store, readId, spaceId, botId, secrets);
      const candidateId = botId || source.candidates[0]?.id || "";
      const { plan } = ready;
      const unchecked = new Set(agentImportUncheckedByDefault(plan));
      for (const item of flipped) {
        if (unchecked.has(item)) unchecked.delete(item);
        else unchecked.add(item);
      }
      const keyed = new Set(
        plan.apiKeys.filter((key) => !unchecked.has(key.id)).map((key) => key.provider),
      );
      const modelUsable =
        plan.model?.status === "ready" ||
        (plan.model?.status === "needs_key" && keyed.has(plan.model.provider));
      const destinations: Record<string, AgentImportMemoryDestination> = Object.fromEntries(
        spaceMemory.map((memoryId) => [memoryId, "space"]),
      );
      try {
        const bot = await rpc(
          store,
          "bots/importCreate",
          {
            importKey: keyFor(source, candidateId),
            files: ready.files,
            includeSecrets: ready.secrets,
            skillFiles: ready.skillFiles,
            name: name.trim(),
            // The review has no field for it, so an over-long suggestion is cut, never refused.
            description: plan.suggestedDescription.trim().slice(0, BOT_DESCRIPTION_MAX_LENGTH),
            computerMode: "team",
            selection: agentImportSelection(plan, { unchecked, destinations, modelUsable }),
          },
          { space: spaceId, timeout: 120_000 },
        );
        id = bot.id;
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        id = previouslyCreatedBot(error.reason, error.data);
        if (!id) throw new Refusal(createError(error.message, error.reason, ready.files[0]?.path));
      }
      const receipt = source.receipts.get(candidateId);
      if (receipt) Object.assign(receipt, { botId: id, error: "" });
      if (source.candidates.length < 2) reads.delete(readId);
    });
    return { ...result, id, readId, spaceId, candidateId: botId };
  },

  createAgentImportBatch: async ([readId, spaceId, ids], store) => {
    let outcomes: Result<"createAgentImportBatch">["outcomes"] = [];
    const result = await reply(async () => {
      const source = reads.get(readId);
      if (!source || source.spaceId !== spaceId) throw new Refusal(AGAIN);
      const picked = new Set(ids);
      const sent = source.candidates.flatMap(({ id, file }) =>
        picked.has(id) && file ? [{ id, file }] : [],
      );
      if (!sent.length || sent.length !== picked.size) throw new Refusal(AGAIN);
      const results = await rpc(
        store,
        "bots/importMany",
        {
          agents: sent.map(({ id, file }) => ({ importKey: keyFor(source, id), files: [file] })),
        },
        { space: spaceId, timeout: 120_000 },
      );
      outcomes = results.map((outcome, index) => {
        const { id, file } = sent[index]!;
        const receipt = source.receipts.get(id);
        const reason = agentImportErrorReason(outcome) ?? "";
        const botId =
          "bot" in outcome ? outcome.bot.id : previouslyCreatedBot(reason, outcome.data);
        if (botId) {
          if (receipt) Object.assign(receipt, { botId, error: "" });
          return { candidateId: id, id: botId, error: "" };
        }
        const error =
          "error" in outcome
            ? outcome.error === AGENT_IMPORT_NOT_FOUND
              ? exportError("not_export", source.origin)
              : createError(outcome.error, reason, file.path)
            : AGAIN;
        if (receipt) receipt.error = error;
        return { candidateId: id, id: "", error };
      });
    });
    return { ...result, readId, spaceId, outcomes };
  },
};
