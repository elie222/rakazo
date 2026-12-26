import { afterEach, describe, expect, it } from "vitest";
import type { Pool } from "./client.js";
import { createDb, createListenerPool } from "./client.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("database connections (PostgreSQL)", () => {
  let pool: Pool | undefined;

  afterEach(() => pool?.end());

  it.each([
    ["the main pool", () => createDb(databaseUrl!).pool],
    ["a listener pool", () => createListenerPool(databaseUrl!, "rakazo-test-listener")],
  ])("asks the server to drop %s's connections when their machine vanishes", async (_, open) => {
    pool = open();
    const { rows } = await pool.query(
      `SELECT current_setting('tcp_keepalives_idle') AS idle,
              current_setting('tcp_keepalives_interval') AS interval,
              current_setting('tcp_keepalives_count') AS count,
              current_setting('tcp_user_timeout') AS timeout`,
    );
    expect(rows).toEqual([{ idle: "30", interval: "10", count: "3", timeout: "60000" }]);
  });
});
