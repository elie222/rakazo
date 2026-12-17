import { createHash } from "node:crypto";
import type {
  AdapterContext,
  DurableMemoryScope,
  SemanticMemoryForgetRequest,
  SemanticMemoryProvider,
  SemanticMemoryPurgeHistoryRequest,
  SemanticMemoryRecallRequest,
  SemanticMemoryResponse,
  SemanticMemoryResult,
  SemanticMemorySaveRequest,
} from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import {
  classifySerenityConnectionSettings,
  normalizeSerenityEndpoint,
} from "../../../memory/mcp-memory-endpoint.js";
import { MemoryProviderPrivateEndpointRequiredError } from "../../../memory/private-endpoint-error.js";
import { parseRecallBanks } from "../../../memory/recall-banks.js";
import { egressRefused } from "../../../network/network-address.js";
import type { MnemosyneConnectionConfig, MnemosyneNetwork } from "./mnemosyne-client.js";
import {
  forgetMnemosyne,
  probeMnemosyne,
  recallMnemosyne,
  rememberMnemosyne,
} from "./mnemosyne-client.js";

const MNEMOSYNE_PROVIDER_ID = "mnemosyne";

/** The longest bank name sent; a longer or unusual id is hashed instead. */
const MAX_BANK_CHARS = 100;
const BANK_NAME = /^[A-Za-z0-9._-]+$/;

/** A bank this build owns for one bot or one Space. */
export function mnemosyneBank(kind: "bot" | "space", id: string): string {
  const name = `rakazo-${kind}-${id}`;
  return name.length <= MAX_BANK_CHARS && BANK_NAME.test(name)
    ? name
    : `rakazo-${kind}-${createHash("sha256").update(id).digest("hex")}`;
}

/** Everything a bot may read. A shared bot still sees what it saved while isolated. */
function ownBanks(scope: DurableMemoryScope, botId: string, spaceId: string): string[] {
  const bot = mnemosyneBank("bot", botId);
  return scope === "shared" ? [mnemosyneBank("space", spaceId), bot] : [bot];
}

interface MnemosyneConnection extends MnemosyneConnectionConfig {
  /** Banks other apps keep, read only on an explicit recall and never written. */
  recallBanks: string[];
}

function parseConnection(
  settings: Record<string, string>,
  credentials: Record<string, string>,
): MnemosyneConnection {
  const endpoint = settings.endpoint?.trim();
  if (!endpoint) throw new ClientError("BAD_REQUEST", "endpoint is required");
  const token = credentials.token?.trim() ?? "";
  if (token && token.length < 8)
    throw new ClientError("BAD_REQUEST", "token must contain at least 8 characters");
  return {
    endpoint: normalizeSerenityEndpoint(endpoint),
    token,
    endpointTrust: settings.endpointTrust === "private" ? "private" : "public",
    recallBanks: parseRecallBanks(settings.recallBanks),
  };
}

const defaultClient = {
  probe: probeMnemosyne,
  recall: recallMnemosyne,
  remember: rememberMnemosyne,
  forget: forgetMnemosyne,
};
type MnemosyneClient = typeof defaultClient;

export async function prepareMnemosyneConnection(
  settings: Record<string, string>,
  credentials: Record<string, string>,
  network?: MnemosyneNetwork,
  options?: { allowPrivateEndpoint?: boolean },
  client: MnemosyneClient = defaultClient,
): Promise<{ settings: Record<string, string>; credentials: Record<string, string> }> {
  const classified = await classifySerenityConnectionSettings(settings, network);
  // Reclassification can flip public to private between the API owner check and this probe.
  if (classified.endpointTrust === "private" && options?.allowPrivateEndpoint === false) {
    throw egressRefused(
      URL.parse(classified.endpoint ?? "")?.hostname ?? "",
      new MemoryProviderPrivateEndpointRequiredError(),
    );
  }
  const connection = parseConnection(classified, credentials);
  const probe = await client.probe(connection, undefined, network);
  if (!probe.ok) throw new Error(probe.error);
  return {
    settings: {
      endpoint: connection.endpoint,
      ...(connection.endpointTrust === "private" ? { endpointTrust: "private" } : {}),
      ...(connection.recallBanks.length ? { recallBanks: connection.recallBanks.join(",") } : {}),
    },
    credentials: connection.token ? { token: connection.token } : {},
  };
}

export function createMnemosyneProvider(
  settings: Record<string, string>,
  credentials: Record<string, string>,
): SemanticMemoryProvider {
  return new MnemosyneMemoryProvider(parseConnection(settings, credentials));
}

export class MnemosyneMemoryProvider implements SemanticMemoryProvider {
  constructor(
    private readonly connection: MnemosyneConnection,
    private readonly client: MnemosyneClient = defaultClient,
  ) {}

  describe() {
    return {
      id: MNEMOSYNE_PROVIDER_ID,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        recall: true,
        save: true,
        purgeHistory: true,
        sharedScope: true,
      } as const,
    };
  }

  async recall(
    request: SemanticMemoryRecallRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<SemanticMemoryResult[]>> {
    const query = request.query.trim();
    if (!query) return { ok: true, value: [] };
    const own = ownBanks(request.scope, request.botId, context.spaceId);
    const extra =
      request.includeExternal === false
        ? []
        : this.connection.recallBanks.filter((bank) => !own.includes(bank));
    const banks = [...own, ...extra];
    const answers = await Promise.all(
      banks.map((bank) =>
        this.client.recall(this.connection, query, bank, request.limit, { signal: context.signal }),
      ),
    );
    const failed: Array<{ bank: string; error: string }> = [];
    // Keyed by text: the same fact saved under both scopes sits in two banks as two memories.
    const byContent = new Map<string, SemanticMemoryResult>();
    for (const [index, answer] of answers.entries()) {
      const bank = banks[index]!;
      if (!answer.ok) {
        failed.push({ bank, error: answer.error });
        continue;
      }
      for (const item of answer.value) {
        const seen = byContent.get(item.content);
        // An owned hit stays, so forget can still find it by its own bank's id.
        if (seen && (seen.score >= item.score || (!seen.external && extra.includes(bank)))) {
          continue;
        }
        byContent.set(item.content, {
          memory: item.content,
          score: item.score,
          id: item.id,
          provenance: MNEMOSYNE_PROVIDER_ID,
          entity: bank,
          ...(extra.includes(bank) ? { external: true as const } : {}),
        });
      }
    }
    // One bank answering is enough to recall from; none answering is a failure.
    // A failed own bank is never hidden behind an external bank that merely had no hits.
    const ownFailure = failed.find((entry) => own.includes(entry.bank));
    if (failed.length === banks.length || (ownFailure && byContent.size === 0)) {
      return { ok: false, error: failed.map((entry) => entry.error).join("; ") };
    }
    if (failed.length > 0) {
      getLogger().warn("Mnemosyne recall is missing a bank that did not answer", { failed });
    }
    const value = [...byContent.values()].sort((a, b) => b.score - a.score).slice(0, request.limit);
    return { ok: true, value };
  }

  async save(
    request: SemanticMemorySaveRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse> {
    // Compaction summaries stay in Rakazo; Mnemosyne holds durable facts only.
    if (request.source.kind === "history") return { ok: true, value: undefined };
    const bank =
      request.scope === "shared"
        ? mnemosyneBank("space", context.spaceId)
        : mnemosyneBank("bot", request.botId);
    return this.client.remember(this.connection, request.content, bank, { signal: context.signal });
  }

  async purgeHistory(
    _request: SemanticMemoryPurgeHistoryRequest,
    _context: AdapterContext,
  ): Promise<SemanticMemoryResponse> {
    // History generations are never written to Mnemosyne.
    return { ok: true, value: undefined };
  }

  async forget(
    request: SemanticMemoryForgetRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ id: string; expired: boolean; reason: string | null }>> {
    const id = request.id.trim();
    if (!id) return { ok: false, error: "id is required" };
    // The server deletes by id inside the bank it is asked about, so only banks this bot
    // writes to are ever named; a read-only bank is never one of them.
    const allowed = ownBanks(request.scope, request.botId, context.spaceId);
    if (request.entity && !allowed.includes(request.entity)) {
      return { ok: false, error: "That memory belongs to another bot, Space or bank." };
    }
    for (const bank of request.entity ? [request.entity] : allowed) {
      const removed = await this.client.forget(this.connection, id, bank, {
        signal: context.signal,
      });
      if (!removed.ok) return removed;
      if (removed.value.deleted) break;
    }
    // Nothing left to delete counts as done, so a retried forget ends here.
    return { ok: true, value: { id, expired: true, reason: request.reason ?? null } };
  }
}
