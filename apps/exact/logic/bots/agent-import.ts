import { BOT_DESCRIPTION_MAX_LENGTH } from "@rakazo/contracts";
import type { RakazoBotImport } from "@rakazo/contracts/agent-import";
import {
  AGENT_IMPORT_MAX_FILE_LENGTH,
  GROK_BOT_EXPORT_MAX_LENGTH,
  RAKAZO_BOT_EXPORT_PATH,
  RAKAZO_EXPORT_MAX_BYTES,
} from "@rakazo/contracts/agent-import";
import { AGENT_IMPORT_PROMPT, isAgentDocument } from "@rakazo/core/agent-import-document";
import {
  GrokBotExportError,
  readRakazoBotExport,
  readRakazoBotImportJson,
} from "@rakazo/core/agent-import-rakazo-export";
import {
  agentImportSelection,
  agentImportUncheckedByDefault,
} from "@rakazo/core/agent-import-selection";
import type { Result, Sources, Storage } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake, rpc } from "../api/client.ts";

type Review = Result<"reviewAgentImport">;

const EMPTY: Review = {
  error: "",
  spaceId: "",
  key: "",
  name: "",
  groups: [],
  selected: [],
  choices: { instructions: [], memory: [], skills: [], routines: [], leftovers: [] },
};

async function readReply(storage: Storage, path: string, maximumBytes: number): Promise<string> {
  let bytes: Uint8Array;
  try {
    const { size } = await storage.fs.stat(path);
    if (size > maximumBytes) throw new Refusal("The file is too large to import.");
    bytes = new Uint8Array(await storage.fs.readFile(path));
  } catch (error) {
    rethrowBake(error);
    if (error instanceof Refusal) throw error;
    throw new Refusal("Could not read the import file.");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    rethrowBake(error);
    throw new Refusal("Choose a file saved as UTF-8.");
  }
}

function importFile(content: string, exported: RakazoBotImport | null) {
  if (exported) return [{ path: RAKAZO_BOT_EXPORT_PATH, content: JSON.stringify(exported) }];
  if (content.length > AGENT_IMPORT_MAX_FILE_LENGTH)
    throw new Refusal("The reply is too long to import.");
  if (!isAgentDocument(content))
    throw new Refusal("Use the Markdown reply created with the import prompt.");
  return [{ path: "agent.md", content }];
}

function readSelectedExport(content: string, exportName: string) {
  if (!exportName) return null;
  const exported = readRakazoBotImportJson(content);
  if (!exported) throw new Refusal("Choose a Rakazo bot export.");
  return exported;
}

export const agentImportSources: Pick<
  Sources,
  "agentImportPrompt" | "readAgentImportReply" | "reviewAgentImport" | "createAgentImport"
> = {
  agentImportPrompt: () => ({ text: AGENT_IMPORT_PROMPT }),
  readAgentImportReply: async ([path, fileName], _store, storage) => {
    let text = "";
    const exported = fileName.toLowerCase().endsWith(".json");
    const { error } = await reply(async () => {
      text = await readReply(
        storage,
        path,
        exported ? RAKAZO_EXPORT_MAX_BYTES : AGENT_IMPORT_MAX_FILE_LENGTH * 4,
      );
      if (exported) {
        try {
          text = JSON.stringify(readRakazoBotExport(text));
        } catch (error) {
          if (!(error instanceof GrokBotExportError)) throw error;
          if (error.code === "too_large") throw new Refusal("The file is too large to import.");
          if (error.code === "newer_version")
            throw new Refusal("This export needs a newer version of Rakazo.");
          throw new Refusal("Choose a Rakazo bot export.");
        }
        if (text.length > GROK_BOT_EXPORT_MAX_LENGTH)
          throw new Refusal("The file is too large to import.");
      } else {
        importFile(text, null);
      }
    });
    return { error, text: error ? "" : text, exportName: exported && !error ? fileName : "" };
  },
  reviewAgentImport: async ([spaceId, content, exportName], store) => {
    let result = EMPTY;
    const { error } = await reply(async () => {
      if (!spaceId) throw new Refusal("Choose a Space to import into.");
      const exported = readSelectedExport(content, exportName);
      const plan = await rpc(
        store,
        "bots/importPreview",
        { files: importFile(content, exported), includeSecrets: false, skillFiles: {} },
        { space: spaceId },
      );
      if (plan.source !== (exported ? "rakazo" : "document"))
        throw new Refusal("Could not review this import.");
      const eligible = agentImportSelection(plan, {
        unchecked: new Set(agentImportUncheckedByDefault(plan)),
        destinations: {},
        modelUsable: false,
      });
      const choices = {
        instructions: eligible.instructions,
        memory: eligible.memory.map(({ id }) => id),
        skills: eligible.skills,
        routines: eligible.routines,
        leftovers: exported ? eligible.leftovers : [],
      };
      const selected = [
        ...choices.instructions,
        ...choices.memory,
        ...choices.skills,
        ...choices.routines,
        ...choices.leftovers,
      ];
      const allowed = new Set(selected);
      const groups = [
        { title: "Instructions", items: plan.instructions },
        { title: "Memory", items: plan.memory },
        { title: "Skills", items: plan.skills },
        { title: "Paused routines", items: plan.routines },
        { title: "Send to the new bot", items: exported ? plan.leftovers : [] },
        {
          title: "Not imported",
          items: plan.skipped.map(({ path, reason }, index) => ({
            id: `skipped:${index}`,
            title:
              reason === "not_copied" && path === "files"
                ? "Workspace files"
                : reason === "not_copied" && path === "history"
                  ? "Chat history"
                  : path,
            content: reason === "invalid_skill" ? "This isn’t a valid skill." : "",
          })),
        },
      ];
      result = {
        error: "",
        spaceId,
        key: crypto.randomUUID(),
        name: plan.suggestedName,
        groups: groups
          .filter((group) => group.items.length > 0)
          .map((group) => ({
            title: group.title,
            items: group.items.map((item) => ({
              id: item.id,
              title: item.title,
              content: item.content,
              canSelect: allowed.has(item.id),
            })),
          })),
        selected,
        choices,
      };
    });
    return { ...result, error };
  },
  createAgentImport: async ([spaceId, key, content, exportName, name, picked, choices], store) => {
    let id = "";
    const { error } = await reply(async () => {
      const included = new Set(picked);
      const exported = readSelectedExport(content, exportName);
      const bot = await rpc(
        store,
        "bots/importCreate",
        {
          importKey: key,
          files: importFile(content, exported),
          includeSecrets: false,
          skillFiles: {},
          name,
          description: exported?.bot.description.slice(0, BOT_DESCRIPTION_MAX_LENGTH) ?? "",
          computerMode: "team",
          selection: {
            instructions: choices.instructions.filter((item) => included.has(item)),
            memory: choices.memory
              .filter((item) => included.has(item))
              .map((id) => ({ id, destination: "bot" as const })),
            skills: choices.skills.filter((item) => included.has(item)),
            routines: choices.routines.filter((item) => included.has(item)),
            leftovers: choices.leftovers.filter((item) => included.has(item)),
          },
        },
        { space: spaceId, timeout: 120_000 },
      );
      id = bot.id;
    });
    return { id, error };
  },
};
