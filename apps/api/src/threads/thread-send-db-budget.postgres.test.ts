import { describe, expect, it } from "vitest";
import { traceChatSendDb } from "./chat-send-db-trace.test-support.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

// Regression ceiling for SQL commands executed between sendAsUser and the first LLM HTTP fetch.
// Tighten these ceilings as duplicate reads, IN (NULL) includes, and serial credit queries are removed.
describePostgres("chat send to fetch DB query budget (PostgreSQL)", () => {
  it("stays within the SQL command budget for credit-funded sends", async () => {
    const result = await traceChatSendDb({
      databaseUrl: databaseUrl!,
      mode: "credits",
      messageCount: 10,
    });

    expect(result.totalCommands).toBeGreaterThan(0);
    expect(result.totalCommands).toBeLessThanOrEqual(138);
    expect(result.duplicateExtraCommands).toBeLessThanOrEqual(17);
    expect(result.emptyRelationCommands).toBe(0);
  });

  it("stays within the SQL command budget for personal-key sends", async () => {
    const result = await traceChatSendDb({
      databaseUrl: databaseUrl!,
      mode: "personal",
      messageCount: 10,
    });

    expect(result.totalCommands).toBeGreaterThan(0);
    expect(result.totalCommands).toBeLessThanOrEqual(122);
    expect(result.duplicateExtraCommands).toBeLessThanOrEqual(19);
    expect(result.emptyRelationCommands).toBe(0);
  });
});
