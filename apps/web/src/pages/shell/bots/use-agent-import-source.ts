import { useLingui } from "@lingui/react/macro";
import type {
  AgentImportFile,
  AgentImportMemoryDestination,
  AgentImportPlan,
  Bot,
  Group,
  RakazoBotImport,
} from "@rakazo/contracts";
import {
  AGENT_IMPORT_MAX_BATCH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  GROK_BOT_EXPORT_MAX_LENGTH,
  GROK_BOT_EXPORT_PATH,
  RAKAZO_BOT_EXPORT_PATH,
  RAKAZO_EXPORT_MAX_BYTES,
} from "@rakazo/contracts";
import type { AgentImportReader, GrokBot, GrokBotExportBundle, GrokBotGroup } from "@rakazo/core";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  AGENT_IMPORT_NOT_FOUND,
  AgentImportArchiveError,
  agentImportSkillFiles,
  agentImportUncheckedByDefault,
  agentImportUpload,
  chooseAgentImportFiles,
  GROK_BOT_REPLY_MAX_LENGTH,
  GrokBotExportError,
  grokBotExportJson,
  hasAgentImportSecrets,
  importedInstructions,
  mergeGrokGroups,
  newClientId,
  openAgentImportArchive,
  parseGrokBotBundle,
  readGrokBotArchive,
  readRakazoBotArchive,
  readRakazoBotExport,
  spendRakazoReadBudget,
  textHash,
} from "@rakazo/core";
import {
  agentImportErrorText,
  grokBotErrorText,
  rakazoExportErrorText,
  rakazoImportErrorText,
} from "@rakazo/i18n/agent-import-errors";
import { useEffect, useRef, useState } from "react";
import { readAgentDocument } from "../../../lib/bots/agent-document";
import { useSpaceRpc } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";

export type AgentImportSource = ReturnType<typeof useAgentImportSource>;

/** Listed Bots and Groups, by id/key: unticked, imported, and why one was not. */
export type ExportBatch = {
  unpicked: ReadonlySet<string>;
  created: ReadonlyMap<string, Bot>;
  reasons: ReadonlyMap<string, string>;
  unpickedGroups: ReadonlySet<string>;
  createdGroups: ReadonlyMap<string, Group>;
  groupReasons: ReadonlyMap<string, string>;
};
const EMPTY_EXPORT_BATCH: ExportBatch = {
  unpicked: new Set(),
  created: new Map(),
  reasons: new Map(),
  unpickedGroups: new Set(),
  createdGroups: new Map(),
  groupReasons: new Map(),
};

/**
 * A Bot of an export, as its import sends it, known by `id` across reads; or, with `refusal`,
 * a chosen file that holds none, named by the file.
 */
export type ExportedBot = {
  id: string;
  exportId?: string;
  name: string;
  content: string;
  workspaceFileCount?: number;
  refusal?: string;
};

/**
 * A chosen file's Bots and explicit Groups, or those of each export inside a .zip of them.
 * Another JSON file in a .zip is skipped; a .zip with no export is not one.
 */
async function grokExportBundle(file: File): Promise<GrokBotExportBundle> {
  if (!file.name.toLowerCase().endsWith(".zip")) {
    return parseGrokBotBundle(await file.text(), { requireBots: false });
  }
  return readGrokBotArchive(new Uint8Array(await file.arrayBuffer()), undefined, {
    requireBots: false,
  });
}

/** An export as its import sends it; one too large to send is refused. */
function exportedBot(id: string, file: string, exported: RakazoBotImport): ExportedBot {
  const content = JSON.stringify(exported);
  if (content.length > GROK_BOT_EXPORT_MAX_LENGTH) throw new GrokBotExportError("too_large");
  return { id, name: exported.bot.name.trim() || file, content };
}

/**
 * Reads a folder, backup, or agent document on this device, previews what it would import, and
 * holds the choices that preview starts with.
 */
export function useAgentImportSource() {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const [files, setFiles] = useState<AgentImportFile[]>([]);
  const [source, setSource] = useState<AgentImportReader | null>(null);
  const [sourceFiles, setSourceFiles] = useState<{ path: string; home: string; content: string }[]>(
    [],
  );
  const [hasSecretFiles, setHasSecretFiles] = useState(false);
  const [includeSecrets, setIncludeSecrets] = useState(false);
  // One key per import, so a retried create returns the bot the first one made.
  const importKey = useRef<string | null>(null);
  // Names of the other files in each skill's folder; never their contents.
  const [skillFiles, setSkillFiles] = useState<Record<string, string[]>>({});
  const [plan, setPlan] = useState<AgentImportPlan | null>(null);
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [destinations, setDestinations] = useState<Record<string, AgentImportMemoryDestination>>(
    {},
  );
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  // Bots and explicit groups in one Grok Bot reply/archive, while the user picks which to import.
  const [grokBots, setGrokBots] = useState<GrokBot[]>([]);
  const [grokGroups, setGrokGroups] = useState<GrokBotGroup[]>([]);
  const [rakazoBots, setRakazoBots] = useState<ExportedBot[]>([]);
  // Kept by each listed Bot's id, so a Bot read again after a review keeps its import key and
  // shows as imported.
  const [exportBatch, setExportBatch] = useState<ExportBatch>(EMPTY_EXPORT_BATCH);
  const exportKeys = useRef(new Map<string, string>());
  // Bumped by every new read, so a slower earlier one never lands over it.
  const latestRead = useRef(0);
  const [error, setError] = useState<string | null>(null);

  function clearBots() {
    setGrokBots([]);
    setGrokGroups([]);
    setRakazoBots([]);
    setExportBatch((current) => ({
      ...current,
      unpickedGroups: new Set(),
      createdGroups: new Map(),
      groupReasons: new Map(),
    }));
  }

  function failure(err: unknown, fallback: string) {
    const message = err instanceof Error ? err.message : "";
    setError(
      message === AGENT_IMPORT_NOT_FOUND
        ? notFound()
        : ((files[0]?.path === RAKAZO_BOT_EXPORT_PATH
            ? rakazoImportErrorText(err)
            : agentImportErrorText(err)) ?? errorText(err, fallback)),
    );
  }

  function notFound() {
    return t`No OpenClaw, Hermes or agent document found.`;
  }

  async function preview(
    read: number,
    next: AgentImportFile[],
    { secrets = false, keepChoices = false, siblings = skillFiles } = {},
  ) {
    setError(null);
    if (next.length === 0) {
      setError(notFound());
      setBusy(false);
      return;
    }
    setBusy(true);
    try {
      const found = await rpc.bots.importPreview({
        files: next,
        includeSecrets: secrets,
        skillFiles: siblings,
      });
      if (read !== latestRead.current) return;
      setFiles(next);
      setIncludeSecrets(secrets);
      const flagged = agentImportUncheckedByDefault(found);
      if (keepChoices && plan) {
        // Turning the API key opt-in on or off keeps every choice; only new items get defaults.
        const known = new Set(
          [
            ...plan.instructions,
            ...plan.memory,
            ...plan.skills,
            ...plan.mcpServers,
            ...plan.routines,
            ...plan.leftovers,
            ...(plan.workspaceFiles ?? []),
            ...plan.apiKeys,
            ...(plan.model ? [plan.model] : []),
          ].map((item) => item.id),
        );
        setUnchecked((current) => {
          const merged = new Set(current);
          for (const id of flagged) if (!known.has(id)) merged.add(id);
          return merged;
        });
      } else {
        setUnchecked(new Set(flagged));
        setDestinations({});
        setName(found.suggestedName);
        setDescription(found.suggestedDescription);
      }
      setPlan(found);
    } catch (err) {
      if (read === latestRead.current) {
        const path = next[0]?.path;
        const noExport = err instanceof Error && err.message === AGENT_IMPORT_NOT_FOUND;
        if (noExport && path === GROK_BOT_EXPORT_PATH) setError(grokBotErrorText("not_export"));
        else if (noExport && path === RAKAZO_BOT_EXPORT_PATH)
          setError(rakazoExportErrorText("not_export"));
        else failure(err, t`Could not read these files`);
      }
    } finally {
      if (read === latestRead.current) setBusy(false);
    }
  }

  function readError(err: unknown) {
    if (err instanceof AgentImportArchiveError) {
      return err.reason === "too_large"
        ? t`These files are too large to import.`
        : t`This backup could not be read.`;
    }
    return t`Could not read these files`;
  }

  /** Only the files an import uses leave the device; `.env`/`auth.json` are not read. */
  async function loadSource(next: AgentImportReader, read = ++latestRead.current) {
    setError(null);
    clearBots();
    setBusy(true);
    try {
      const chosen = await chooseAgentImportFiles(next.paths, next.read, {
        includeSecrets: false,
        size: next.size,
      });
      if (read !== latestRead.current) return;
      const siblings = agentImportSkillFiles(
        next.paths,
        new Map(chosen.entries.map((entry) => [entry.path, entry.home])),
      );
      setSource(next);
      setSourceFiles(chosen.entries);
      setHasSecretFiles(chosen.hasSecretFiles);
      setSkillFiles(siblings);
      importKey.current = newClientId();
      await preview(read, agentImportUpload(chosen.entries, { includeSecrets: false }), {
        siblings,
      });
    } catch (err) {
      if (read !== latestRead.current) return;
      setError(readError(err));
      setBusy(false);
    }
  }

  /** The opt-in reads `.env`/`auth.json` now, and sends only their allowlisted entries. */
  async function toggleSecrets(checked: boolean) {
    if (!source) return;
    const read = ++latestRead.current;
    setBusy(true);
    try {
      const chosen = await chooseAgentImportFiles(source.paths, source.read, {
        includeSecrets: checked,
        size: source.size,
      });
      if (read !== latestRead.current) return;
      setSourceFiles(chosen.entries);
      await preview(read, agentImportUpload(chosen.entries, { includeSecrets: checked }), {
        secrets: checked,
        keepChoices: true,
      });
    } catch (err) {
      if (read !== latestRead.current) return;
      setError(readError(err));
      setBusy(false);
    }
  }

  async function pickFolder(list: FileList | null) {
    if (!list?.length) {
      ++latestRead.current;
      setBusy(false);
      return;
    }
    const byPath = new Map(
      [...(list ?? [])].map((file) => [file.webkitRelativePath || file.name, file]),
    );
    await loadSource({
      paths: [...byPath.keys()],
      read: (path) => byPath.get(path)!.text(),
      size: (path) => byPath.get(path)?.size,
    });
  }

  /** Unpacked on this device, one file at a time. */
  async function pickArchive(file: File | undefined) {
    const read = ++latestRead.current;
    // Another source replaces any Bot choices an earlier reply left.
    clearBots();
    if (!file) {
      setBusy(false);
      return;
    }
    setError(null);
    try {
      if (file.size > AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes) {
        throw new AgentImportArchiveError("too_large");
      }
      const bytes = await file.arrayBuffer();
      if (read !== latestRead.current) return;
      const archive = openAgentImportArchive(new Uint8Array(bytes));
      await loadSource(archive, read);
    } catch (err) {
      if (read !== latestRead.current) return;
      setError(readError(err));
      setBusy(false);
    }
  }

  useEffect(
    () => () => {
      ++latestRead.current;
    },
    [],
  );

  const secretsAvailable =
    hasSecretFiles || sourceFiles.some(({ home, content }) => hasAgentImportSecrets(home, content));

  /** A pasted reply or one chosen file: no folder, so no secrets or skill siblings. */
  async function previewOne(read: number, file: AgentImportFile, key = newClientId()) {
    setSource(null);
    setSourceFiles([]);
    setHasSecretFiles(false);
    setSkillFiles({});
    importKey.current = key;
    await preview(read, [file], { siblings: {} });
  }

  async function previewDocument(content: string, read = ++latestRead.current) {
    await previewOne(read, { path: "agent.md", content });
  }

  /** One Bot previews at once; a reply with several asks which. */
  async function previewGrokReply(
    text: string,
    read = ++latestRead.current,
    extraGroups: GrokBotGroup[] = [],
  ) {
    setError(null);
    clearBots();
    let bundle: GrokBotExportBundle;
    try {
      bundle = parseGrokBotBundle(text);
    } catch (err) {
      if (!(err instanceof GrokBotExportError)) throw err;
      setError(grokBotErrorText(err.code));
      setBusy(false);
      return;
    }
    const groups = extraGroups.length > 0 ? extraGroups : bundle.groups;
    const [only] = bundle.bots;
    if (only && bundle.bots.length === 1 && groups.length === 0) await previewGrokBot(only, read);
    else {
      setGrokBots(bundle.bots);
      setGrokGroups(groups);
      setBusy(false);
    }
  }

  async function previewGrokBot(bot: GrokBot, read = ++latestRead.current) {
    const content = grokBotExportJson(bot);
    await previewExport({ id: content, name: bot.name, content }, GROK_BOT_EXPORT_PATH, read);
  }

  async function previewExport(bot: ExportedBot, path: string, read = ++latestRead.current) {
    const { id, content } = bot;
    if (content.length > GROK_BOT_EXPORT_MAX_LENGTH) {
      setError(grokBotErrorText("too_large"));
      setBusy(false);
      return;
    }
    // The key a batch used or will use for this Bot, so it can never be created twice.
    let key = exportKeys.current.get(id);
    if (!key) {
      key = newClientId();
      exportKeys.current.set(id, key);
    }
    await previewOne(read, { path, content }, key);
  }

  /**
   * One chosen file as a bot, or each export in a .zip of them; when one cannot come over, a row
   * saying why. What each holds comes out of `budget`, shared by every file chosen with it.
   */
  async function readRakazoFile(
    file: File,
    alone: boolean,
    budget: { bytes: number },
  ): Promise<ExportedBot[]> {
    // A file never read is only told apart by what the browser says about it.
    let id = [file.name, file.size, file.lastModified].join("\n");
    const refused = (err: unknown) =>
      err instanceof GrokBotExportError ? rakazoExportErrorText(err.code) : readError(err);
    try {
      if (file.name.toLowerCase().endsWith(".zip")) {
        if (file.size > AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes) {
          throw new AgentImportArchiveError("too_large");
        }
        const data = new Uint8Array(await file.arrayBuffer());
        const entries = await readRakazoBotArchive(data, budget);
        return entries.map((entry) => {
          const entryId = `${file.name}\n${entry.path}`;
          try {
            if ("error" in entry) throw entry.error;
            return exportedBot(`${entryId}\n${entry.hash}`, entry.path, entry.exported);
          } catch (err) {
            return { id: entryId, name: entry.path, content: "", refusal: refused(err) };
          }
        });
      }
      if (file.size > RAKAZO_EXPORT_MAX_BYTES) throw new GrokBotExportError("too_large");
      spendRakazoReadBudget(budget, file.size);
      const text = await file.text();
      // Known by its name and whole text, so choosing it again keeps its import key.
      id = `${file.name}\n${textHash(text)}`;
      return [exportedBot(id, file.name, readRakazoBotExport(text))];
    } catch (err) {
      // One file that cannot come over is listed with why; the others still import.
      const tooLarge =
        (err instanceof GrokBotExportError && err.code === "too_large") ||
        (err instanceof AgentImportArchiveError && err.reason === "too_large");
      if (alone && !tooLarge) throw err;
      return [{ id, name: file.name, content: "", refusal: refused(err) }];
    }
  }

  /**
   * Read on this device; only what the import uses is sent, never files or history. Each file is
   * its own bot, known by the file, so choosing it again keeps its import key.
   */
  async function pickRakazoFiles(list: FileList | null) {
    const chosen = [...(list ?? [])];
    // Choosing nothing keeps the bots listed and what was imported.
    if (chosen.length === 0) return;
    const read = ++latestRead.current;
    clearBots();
    setError(null);
    const { archiveBytes } = AGENT_IMPORT_ARCHIVE_LIMITS;
    if (chosen.length > AGENT_IMPORT_MAX_BATCH) {
      const max = AGENT_IMPORT_MAX_BATCH;
      setError(t`Choose at most ${max} exports at a time.`);
      setBusy(false);
      return;
    }
    // A file too large on its own is listed as refused, so only the others share one budget.
    const readable = chosen.filter(
      (file) =>
        file.size <=
        (file.name.toLowerCase().endsWith(".zip") ? archiveBytes : RAKAZO_EXPORT_MAX_BYTES),
    );
    if (readable.reduce((sum, file) => sum + file.size, 0) > archiveBytes) {
      setError(t`These files are too large to import.`);
      setBusy(false);
      return;
    }
    setBusy(true);
    try {
      // One file at a time, so parsing a large export never blocks the page for all of them.
      const bots: ExportedBot[] = [];
      const occurrences = new Map<string, number>();
      const budget = { bytes: archiveBytes };
      for (const file of chosen) {
        const found = await readRakazoFile(file, chosen.length === 1, budget);
        if (read !== latestRead.current) return;
        for (const bot of found) {
          const occurrence = occurrences.get(bot.id) ?? 0;
          occurrences.set(bot.id, occurrence + 1);
          bots.push({ ...bot, id: JSON.stringify([bot.id, occurrence]) });
        }
      }
      const [only] = bots;
      if (only && bots.length === 1 && only.refusal === undefined)
        await previewExport(only, RAKAZO_BOT_EXPORT_PATH, read);
      else {
        setRakazoBots(bots);
        setBusy(false);
      }
    } catch (err) {
      if (read !== latestRead.current) return;
      setError(
        err instanceof GrokBotExportError ? rakazoExportErrorText(err.code) : readError(err),
      );
      setBusy(false);
    }
  }

  async function pickGrokFiles(list: FileList | null) {
    const read = ++latestRead.current;
    setBusy(true);
    clearBots();
    const chosen = [...(list ?? [])];
    if (chosen.length === 0) {
      setBusy(false);
      return;
    }
    if (chosen.reduce((sum, file) => sum + file.size, 0) > GROK_BOT_REPLY_MAX_LENGTH * 4) {
      setError(grokBotErrorText("too_large"));
      setBusy(false);
      return;
    }
    try {
      const bundles = await Promise.all(chosen.map(grokExportBundle));
      if (read !== latestRead.current) return;
      const bots = bundles.flatMap((bundle) => bundle.bots);
      const groups = mergeGrokGroups(bundles.flatMap((bundle) => bundle.groups));
      if (bots.length === 0) throw new GrokBotExportError("not_export");
      const parts = bots.map(grokBotExportJson);
      await previewGrokReply(parts.join("\n\n"), read, groups);
    } catch (err) {
      if (read !== latestRead.current) return;
      setError(err instanceof GrokBotExportError ? grokBotErrorText(err.code) : readError(err));
      setBusy(false);
    }
  }

  async function pickDocument(list: FileList | null) {
    const read = ++latestRead.current;
    clearBots();
    const file = list?.[0];
    if (!file) {
      setBusy(false);
      return;
    }
    try {
      const text = await readAgentDocument(file);
      if (read !== latestRead.current) return;
      if (text === null) {
        setError(t`These files are too large to import.`);
        setBusy(false);
        return;
      }
      await previewDocument(text, read);
    } catch (err) {
      if (read !== latestRead.current) return;
      setError(readError(err));
      setBusy(false);
    }
  }

  /** Stops a read in progress; the Bots an export listed stay. */
  function cancelRead() {
    ++latestRead.current;
    setBusy(false);
  }

  function stopReading() {
    cancelRead();
    clearBots();
  }

  function toggle(id: string, checked: boolean) {
    setUnchecked((current) => {
      const next = new Set(current);
      if (checked) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const selectedInstructions = plan?.instructions.filter((item) => !unchecked.has(item.id)) ?? [];
  const chosen = <T extends { id: string }>(items: T[] | undefined) =>
    (items ?? []).filter((item) => !unchecked.has(item.id));
  const keyedProviders = new Set(chosen(plan?.apiKeys).map((key) => key.provider));
  // A model needs a connection now, or its provider's key in this import.
  const modelUsableFor = (
    model: AgentImportPlan["routines"][number]["model"] | null | undefined,
  ): boolean =>
    Boolean(model) &&
    (model!.status === "ready" ||
      (model!.status === "needs_key" && keyedProviders.has(model!.provider)));
  const modelUsable = modelUsableFor(plan?.model);
  const tooLong =
    importedInstructions(plan?.source ?? "document", selectedInstructions).length >
    BOT_INSTRUCTIONS_MAX_LENGTH;

  const ready = Boolean(name.trim()) && !tooLong;

  return {
    files,
    includeSecrets,
    skillFiles,
    importKey,
    plan,
    setPlan,
    unchecked,
    toggle,
    destinations,
    setDestinations,
    name,
    setName,
    description,
    setDescription,
    busy,
    setBusy,
    error,
    setError,
    failure,
    secretsAvailable,
    toggleSecrets,
    pickFolder,
    pickArchive,
    previewDocument,
    pickDocument,
    grokBots,
    grokGroups,
    previewGrokReply,
    previewExport,
    pickGrokFiles,
    rakazoBots,
    pickRakazoFiles,
    exportBatch,
    setExportBatch,
    exportKeys,
    cancelRead,
    stopReading,
    modelUsable,
    modelUsableFor,
    tooLong,
    ready,
  };
}
