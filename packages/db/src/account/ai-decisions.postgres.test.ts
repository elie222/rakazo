import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

const url = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && url ? describe : describe.skip;

describePostgres("AI decision migration", () => {
  it("resolves conflicts, preserves withdrawals across mixed servers and retires projections", async () => {
    const client = new Client({ connectionString: url });
    const schema = `ai_test_${process.pid}_${Date.now()}`;
    const migrate = async (name: string) =>
      client.query(
        await readFile(
          new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url),
          "utf8",
        ),
      );
    await client.connect();
    try {
      await client.query(`
        CREATE SCHEMA ${schema};
        SET search_path TO ${schema};
        CREATE FUNCTION app_rls_bypass() RETURNS BOOLEAN LANGUAGE sql AS 'SELECT false';
        CREATE TABLE "user" (id TEXT PRIMARY KEY);
        CREATE TABLE spaces (id TEXT PRIMARY KEY);
        CREATE TABLE space_members ("spaceId" TEXT, "userId" TEXT, PRIMARY KEY ("spaceId","userId"));
        INSERT INTO "user" VALUES ('u');
        INSERT INTO spaces VALUES ('s');
        INSERT INTO space_members VALUES ('s','u');
      `);
      await migrate("20260914150000_ai_data_consent");
      await migrate("20270106090000_ai_data_declines");
      await client.query(`
        INSERT INTO ai_data_consents VALUES ('u','s','both','2026-11-12'), ('u','s','current','2026-11-12');
        INSERT INTO ai_data_declines VALUES ('u','s','both','2026-11-12'), ('u','s','current','old');
      `);
      await migrate("20270319000000_ai_data_decisions");
      await client.query("SET app.space_id = 's'; SET app.user_id = 'u'");
      const reset = async () =>
        (await client.query('SELECT "aiConsentReset" FROM space_members')).rows[0].aiConsentReset;
      const keys = async (sql: string) =>
        (await client.query(sql)).rows.map((row) => row.recipientKey);
      // A statement touching no rows can only take this lock before row triggers.
      const other = new Client({ connectionString: url });
      await other.connect();
      try {
        for (const table of ["ai_data_consents", "ai_data_declines"]) {
          await client.query(`BEGIN; UPDATE ${table} SET version = version WHERE false`);
          await expect(
            other.query(`SELECT 1 FROM ${schema}.space_members FOR NO KEY UPDATE NOWAIT`),
          ).rejects.toMatchObject({ code: "55P03" });
          await client.query("ROLLBACK");
        }
      } finally {
        await other.end();
      }
      expect(await keys("SELECT * FROM ai_data_consents")).toEqual(["current"]);
      expect(await keys("SELECT * FROM ai_data_declines")).toEqual(["both"]);
      await client.query("INSERT INTO ai_data_declines VALUES ('u','s','current','2026-11-12')");
      expect(await keys("SELECT * FROM ai_data_consents")).toEqual([]);
      await client.query(
        `UPDATE ai_data_decisions SET decision='ALLOWED', revision=3 WHERE "recipientKey"='both'`,
      );
      expect(await keys("SELECT * FROM ai_data_consents")).toEqual(["both"]);
      expect(await reset()).toBe(0);
      await client.query("DELETE FROM ai_data_consents");
      await expect(
        client.query("INSERT INTO ai_data_consents VALUES ('u','s','both','2026-11-12')"),
      ).rejects.toThrow("sharing changed");
      // A legacy bulk withdrawal must also invalidate prompts without any row.
      await client.query("DELETE FROM ai_data_declines");
      const before = await reset();
      await client.query(
        "BEGIN; DELETE FROM ai_data_consents; DELETE FROM ai_data_declines; COMMIT",
      );
      expect(await reset()).toBe(before + 1);
      await expect(
        client.query("INSERT INTO ai_data_consents VALUES ('u','s','unanswered','2026-11-12')"),
      ).rejects.toThrow("sharing changed");
      // Space imports disable ordinary triggers and supply only canonical rows.
      await client.query(`
        BEGIN;
        SET LOCAL session_replication_role = replica;
        INSERT INTO ai_data_decisions VALUES
          ('u','s','voice','2026-11-12','ALLOWED',7),
          ('u','s','helper','2026-11-12','DECLINED',8);
        COMMIT;
      `);
      expect(await keys("SELECT * FROM ai_data_consents")).toEqual(["voice"]);
      expect(await keys("SELECT * FROM ai_data_declines")).toEqual(["helper"]);
      await migrate("20270319000001_drop_ai_data_legacy");
      expect(
        await keys(
          `SELECT * FROM ai_data_decisions WHERE decision='UNANSWERED' ORDER BY "recipientKey"`,
        ),
      ).toEqual(["both", "current"]);
      await client.query("DELETE FROM space_members");
      expect(await keys("SELECT * FROM ai_data_decisions")).toEqual([]);
    } finally {
      await client.query(`ROLLBACK; DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
  });
});
