import type { AdapterContext, ConnectorProvider, ConnectorTool } from "@rakazo/adapter-kit";
import { BoardSuggestionDraft, isBoardSuggestionRun } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  suggestionConnectorAllowed,
  suggestionConnectorCandidate,
  suggestionFingerprint,
} from "./board-suggestions.js";

const account = {
  id: "gmail-account",
  connectorId: "composio",
  externalId: "gmail",
  displayName: "Mail",
};
const context: AdapterContext = {
  operationId: "scan",
  traceId: "scan",
  userId: "owner",
  spaceId: "space",
  signal: new AbortController().signal,
  connectedConnections: [account],
};
const route = { connectorId: "composio", toolName: "GMAIL_FETCH_EMAILS" };
const read: ConnectorTool = {
  name: route.toolName,
  description: "Read",
  inputSchema: {},
  route,
  readOnly: true,
  readOnlyVetted: true,
};
const call = (tool: ConnectorTool, args = {}) => ({
  tool: tool.name,
  route: tool.route,
  args,
  executionId: "scan-read",
});
const draft = {
  title: "Follow up with customer",
  description: "Prepare a reply.",
  reason: "Unanswered request",
  kind: "unfinished",
  sourceKey: "mail:1",
  sourceLabel: "Gmail thread",
};

describe("private Board suggestion boundaries", () => {
  it("only recognizes scheduled suggestion runs, not chat turns with a crafted nonce", () => {
    expect(isBoardSuggestionRun({ trigger: "user", clientNonce: "board-suggestions:plan:1" })).toBe(
      false,
    );
    expect(
      isBoardSuggestionRun({ trigger: "routine", clientNonce: "board-suggestions:plan:1" }),
    ).toBe(true);
  });
  it("rejects invalid or unsafe source links without throwing", () => {
    for (const sourceUrl of [
      "not a URL",
      "javascript:alert(1)",
      "http://example.test",
      "https://u:p@example.test",
    ]) {
      expect(BoardSuggestionDraft.safeParse({ ...draft, sourceUrl }).success).toBe(false);
    }
    expect(
      BoardSuggestionDraft.safeParse({ ...draft, sourceUrl: "https://example.test/item" }).success,
    ).toBe(true);
  });
  it("deduplicates stable source items independently of wording", () => {
    const item = BoardSuggestionDraft.parse(draft);
    expect(suggestionFingerprint(item)).toBe(
      suggestionFingerprint({ ...item, title: "Different title" } as typeof item),
    );
    expect(suggestionFingerprint(item)).not.toBe(
      suggestionFingerprint({ ...item, sourceKey: "mail:2" }),
    );
  });
  it("requires a vetted read, not a self-declared read or an unrelated account", async () => {
    expect(await suggestionConnectorAllowed(read, call(read), context, undefined)).toBe(true);
    const selfDeclared = { ...read, readOnlyVetted: false };
    expect(
      await suggestionConnectorAllowed(selfDeclared, call(selfDeclared), context, undefined),
    ).toBe(false);
    const wrong = {
      ...read,
      route: { ...route, connectionId: "other-account", resourceId: "gmail" },
    };
    expect(suggestionConnectorCandidate(wrong, [account])).toBe(false);
    const selected = {
      ...read,
      route: { ...route, connectionId: account.id, resourceId: "gmail", resourceRevision: "rev1" },
    };
    expect(await suggestionConnectorAllowed(selected, call(selected), context, undefined)).toBe(
      true,
    );
    expect(
      await suggestionConnectorAllowed(
        selected,
        { ...call(selected), route: { ...selected.route!, resourceRevision: "rev2" } },
        context,
        undefined,
      ),
    ).toBe(false);
    const write = {
      ...read,
      name: "GMAIL_SEND_EMAIL",
      readOnly: false,
      route: { ...route, toolName: "GMAIL_SEND_EMAIL" },
    };
    expect(await suggestionConnectorAllowed(write, call(write), context, undefined)).toBe(false);
  });
  it("blocks a mixed batch and a batch naming an unselected app", async () => {
    const batch: ConnectorTool = {
      name: "COMPOSIO_MULTI_EXECUTE_TOOL",
      route: { connectorId: "composio", toolName: "COMPOSIO_MULTI_EXECUTE_TOOL" },
      description: "Batch",
      inputSchema: {},
      batch: { items: "tools", action: "tool_slug", arguments: "arguments" },
    };
    const declaredReads = vi.fn(async () => new Set(["GMAIL_FETCH_EMAILS"]));
    const connector = { declaredReads } as unknown as ConnectorProvider;
    const args = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }] };
    expect(await suggestionConnectorAllowed(batch, call(batch, args), context, connector)).toBe(
      true,
    );
    expect(
      await suggestionConnectorAllowed(
        batch,
        call(batch, { tools: [...args.tools, { tool_slug: "GMAIL_SEND_EMAIL" }] }),
        context,
        connector,
      ),
    ).toBe(false);
    expect(
      await suggestionConnectorAllowed(
        batch,
        call(batch, { tools: [{ tool_slug: "OUTLOOK_FETCH_EMAILS" }] }),
        context,
        connector,
      ),
    ).toBe(false);
    expect(
      await suggestionConnectorAllowed(
        batch,
        call(batch, { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, {}] }),
        context,
        connector,
      ),
    ).toBe(false);
  });
});
