import { SEARCH_QUERY_MAX_LENGTH } from "@rakazo/contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { querySpaceSearch } from "./search";

vi.mock("../api/api", () => ({ rpc: vi.fn(async () => ({ hits: [] })) }));

beforeEach(() => {
  vi.mocked(rpc).mockClear();
});

function sentQuery() {
  return vi.mocked(rpc).mock.calls[0]![1] as { q: string };
}

it("sends at most the search query limit and keeps whole characters", async () => {
  // A surrogate pair straddles the limit, so the cut must back off one unit.
  const long = `${"a".repeat(SEARCH_QUERY_MAX_LENGTH - 1)}\u{1F600}tail`;
  await querySpaceSearch(long);
  const sent = sentQuery().q;
  expect(sent.length).toBeLessThanOrEqual(SEARCH_QUERY_MAX_LENGTH);
  expect(sent).toBe("a".repeat(SEARCH_QUERY_MAX_LENGTH - 1));
});

it("sends a short query trimmed and unchanged", async () => {
  await querySpaceSearch("  quarterly plan  ");
  expect(sentQuery().q).toBe("quarterly plan");
});

it("passes kind and chat filters to search/query and drops mismatched hits from older servers", async () => {
  vi.mocked(rpc).mockResolvedValueOnce({
    hits: [
      { kind: "message", botId: "bot-1", title: "A", snippet: "match", messageId: "m-1" },
      { kind: "message", botId: "bot-2", title: "B", snippet: "match", messageId: "m-2" },
      { kind: "file", botId: "bot-1", title: "f.pdf", snippet: "PDF", artifactId: "a-1" },
    ],
  });
  const hits = await querySpaceSearch("match", undefined, { kind: "message", botId: "bot-1" });
  expect(rpc).toHaveBeenCalledWith(
    "search/query",
    { q: "match", kind: "message", botId: "bot-1" },
    { signal: undefined },
  );
  expect(hits.map((h) => h.messageId)).toEqual(["m-1"]);
});
