import type { AgentImportPlan } from "@rakazo/contracts";
import { AGENT_IMPORT_MAX_FILE_LENGTH } from "@rakazo/contracts/agent-import";
import { AGENT_IMPORT_PROMPT, isAgentDocument } from "@rakazo/core/agent-import-document";
import {
  agentImportSelection,
  agentImportUncheckedByDefault,
} from "@rakazo/core/agent-import-selection";
import type { Result, Sources, Storage } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake, rpc } from "../api/client.ts";

type Review = Result<"reviewAgentImport">;

// This review belongs to the current window only. Raw text stays in the form that opened it.
let reviewed: { key: string; spaceId: string; plan: AgentImportPlan } | undefined;
let reviewRequest = 0;

const EMPTY: Review = { error: "", spaceId: "", key: "", name: "", groups: [], selected: [] };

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
    const request = ++reviewRequest;
    reviewed = undefined;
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
      const key = crypto.randomUUID();
      const unchecked = new Set(agentImportUncheckedByDefault(plan));
      const groups = [
        { title: "Instructions", items: plan.instructions },
        { title: "Memory", items: plan.memory },
        {
          title: "Skills",
          items: plan.skills.filter(
            (item) =>
              item.status.kind !== "unsupported" && !item.warnings.includes("unsupported_command"),
          ),
        },
      ];
      result = {
        error: "",
        spaceId,
        key,
        name: plan.suggestedName,
        groups: groups
          .filter((group) => group.items.length > 0)
          .map((group) => ({
            title: group.title,
            items: group.items.map((item) => ({
              id: item.id,
              title: item.title,
              content: item.content,
              canSelect: !unchecked.has(item.id),
            })),
          })),
        selected: groups.flatMap((group) =>
          group.items.filter((item) => !unchecked.has(item.id)).map((item) => item.id),
        ),
      };
      if (request === reviewRequest) reviewed = { key, spaceId, plan };
    });
    return { ...result, error };
  },
  createAgentImport: async ([spaceId, key, content, name, picked], store) => {
    let id = "";
    const { error } = await reply(async () => {
      if (!reviewed || reviewed.key !== key || reviewed.spaceId !== spaceId)
        throw new Refusal("Review this reply again before importing.");
      const { plan } = reviewed;
      const included = new Set(picked);
      const unchecked = new Set([
        ...[...plan.instructions, ...plan.memory, ...plan.skills]
          .filter((item) => !included.has(item.id))
          .map((item) => item.id),
        ...[...plan.mcpServers, ...plan.routines, ...plan.apiKeys, ...plan.leftovers].map(
          (item) => item.id,
        ),
        ...agentImportUncheckedByDefault(plan),
      ]);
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
          selection: agentImportSelection(plan, {
            unchecked,
            destinations: {},
            modelUsable: false,
          }),
        },
        { space: spaceId, timeout: 120_000 },
      );
      id = bot.id;
      if (reviewed?.key === key) reviewed = undefined;
    });
    return { id, error };
  },
};
