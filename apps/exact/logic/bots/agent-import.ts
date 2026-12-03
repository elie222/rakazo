import { AGENT_IMPORT_MAX_FILE_LENGTH } from "@rakazo/contracts/agent-import";
import { AGENT_IMPORT_PROMPT, isAgentDocument } from "@rakazo/core/agent-import-document";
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
  choices: { instructions: [], memory: [], skills: [] },
};

async function readReply(storage: Storage, path: string): Promise<string> {
  let bytes: Uint8Array;
  try {
    const { size } = await storage.fs.stat(path);
    if (size > AGENT_IMPORT_MAX_FILE_LENGTH * 4)
      throw new Refusal("The file is too large to import.");
    bytes = new Uint8Array(await storage.fs.readFile(path));
  } catch (error) {
    rethrowBake(error);
    if (error instanceof Refusal) throw error;
    throw new Refusal("Could not read the reply file.");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    rethrowBake(error);
    throw new Refusal("Choose a Markdown file saved as UTF-8.");
  }
}

function replyFile(content: string) {
  if (content.length > AGENT_IMPORT_MAX_FILE_LENGTH)
    throw new Refusal("The reply is too long to import.");
  if (!isAgentDocument(content))
    throw new Refusal("Use the Markdown reply created with the import prompt.");
  return [{ path: "agent.md", content }];
}

export const agentImportSources: Pick<
  Sources,
  "agentImportPrompt" | "readAgentImportReply" | "reviewAgentImport" | "createAgentImport"
> = {
  agentImportPrompt: () => ({ text: AGENT_IMPORT_PROMPT }),
  readAgentImportReply: async ([path], _store, storage) => {
    let text = "";
    const { error } = await reply(async () => {
      text = await readReply(storage, path);
      replyFile(text);
    });
    return { error, text: error ? "" : text };
  },
  reviewAgentImport: async ([spaceId, content], store) => {
    let result = EMPTY;
    const { error } = await reply(async () => {
      if (!spaceId) throw new Refusal("Choose a Space to import into.");
      const plan = await rpc(
        store,
        "bots/importPreview",
        { files: replyFile(content), includeSecrets: false, skillFiles: {} },
        { space: spaceId },
      );
      if (plan.source !== "document")
        throw new Refusal("Use the Markdown reply created with the import prompt.");
      const eligible = agentImportSelection(plan, {
        unchecked: new Set(agentImportUncheckedByDefault(plan)),
        destinations: {},
        modelUsable: false,
      });
      const choices = {
        instructions: eligible.instructions,
        memory: eligible.memory.map(({ id }) => id),
        skills: eligible.skills,
      };
      const selected = [...choices.instructions, ...choices.memory, ...choices.skills];
      const allowed = new Set(selected);
      const groups = [
        { title: "Instructions", items: plan.instructions },
        { title: "Memory", items: plan.memory },
        { title: "Skills", items: plan.skills },
        {
          title: "Not imported",
          items: plan.skipped.map(({ path, reason }, index) => ({
            id: `skipped:${index}`,
            title: path,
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
  createAgentImport: async ([spaceId, key, content, name, picked, choices], store) => {
    let id = "";
    const { error } = await reply(async () => {
      const included = new Set(picked);
      const bot = await rpc(
        store,
        "bots/importCreate",
        {
          importKey: key,
          files: replyFile(content),
          includeSecrets: false,
          skillFiles: {},
          name,
          description: "",
          computerMode: "team",
          selection: {
            instructions: choices.instructions.filter((item) => included.has(item)),
            memory: choices.memory
              .filter((item) => included.has(item))
              .map((id) => ({ id, destination: "bot" as const })),
            skills: choices.skills.filter((item) => included.has(item)),
          },
        },
        { space: spaceId, timeout: 120_000 },
      );
      id = bot.id;
    });
    return { id, error };
  },
};
