import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { expect, it } from "vitest";

const migration = (name: string) =>
  readFileSync(new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");

it.runIf(process.env.VERIFY_DATABASE === "1" && !!process.env.DATABASE_URL)(
  "upgrades mixed triggers, bridges both releases and retires the legacy columns",
  async () => {
    const client = new Client({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
    });
    await client.connect();
    const schema = `routine_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}";
      CREATE TABLE routines (
        "webhookEnabled" boolean DEFAULT false,"githubEnabled" boolean DEFAULT false,
        "messageProvider" text,"emailSenders" text,"eventFilters" jsonb DEFAULT '{}',
        "spaceEvents" jsonb DEFAULT '[]', subscriptions jsonb DEFAULT '[]', watch jsonb, active boolean DEFAULT false
      )`);
      const app = {
        kind: "app",
        provider: "example",
        accountId: "test",
        app: "calendar",
        event: "created",
        config: { folder: "team" },
      };
      const event = { kind: "event", topic: "build" };
      const watch = { kind: "tool", tool: "tickets", track: ["id"] };
      const filter = { contains: ["urgent"] };
      const row = async () => (await client.query("SELECT * FROM routines")).rows[0];
      await client.query(
        `INSERT INTO routines ("webhookEnabled","eventFilters",subscriptions,watch,"spaceEvents")
      VALUES(true,$1,$2,$3,'["retired"]')`,
        [{ webhook: filter, watch: filter }, JSON.stringify([{ kind: "git" }, app, event]), watch],
      );
      const upgrade = migration("20270319010000_routine_trigger_storage");
      await client.query(`UPDATE routines SET "eventFilters"=$1`, [{ unknown: filter }]);
      await expect(client.query(upgrade)).rejects.toThrow("Repair invalid routine triggers");
      await client.query("ROLLBACK");
      await client.query(`UPDATE routines SET "eventFilters"=$1`, [
        { webhook: filter, watch: filter },
      ]);
      const git = { where: { branch: ["main"] } };
      await client.query(
        `INSERT INTO routines ("webhookEnabled","githubEnabled","emailSenders","messageProvider","eventFilters",subscriptions,active)
         VALUES(true,true,'domain','chat',$1,$2,true)`,
        [
          { webhook: filter, git, email: filter, chat: filter },
          JSON.stringify([{ kind: "email", senders: "owner" }]),
        ],
      );
      await client.query(upgrade);
      const migrated = await client.query(
        "DELETE FROM routines WHERE active RETURNING subscriptions",
      );
      expect(migrated.rows).toEqual([
        {
          subscriptions: [
            { kind: "webhook", ...filter },
            { kind: "git", ...git },
            { kind: "email", senders: "domain", ...filter },
            { kind: "chat", provider: "chat", ...filter },
          ],
        },
      ]);
      expect(await row()).toMatchObject({
        subscriptions: [{ kind: "webhook", ...filter }, app, event],
        watch: { ...watch, filter },
        active: false,
      });
      // compat-shim(after v0.46.0): retire these old-writer checks once the deferred drop ships.
      await client.query(`UPDATE routines SET "messageProvider"='chat', "eventFilters"=$1`, [
        { chat: filter, watch: filter },
      ]);
      expect((await row()).subscriptions).toEqual([
        { kind: "webhook" },
        { kind: "chat", provider: "chat", ...filter },
        app,
        event,
      ]);
      await client.query("UPDATE routines SET watch=$1", [{ ...watch, everyMinutes: 30 }]);
      expect((await row()).watch.filter).toEqual(filter);
      const subscriptions = [{ kind: "email", senders: "owner", ...filter }, app];
      await client.query("UPDATE routines SET subscriptions=$1,watch=$2", [
        JSON.stringify(subscriptions),
        { ...watch, filter: null },
      ]);
      expect(await row()).toMatchObject({
        emailSenders: "owner",
        messageProvider: null,
        webhookEnabled: false,
        active: false,
      });
      expect((await row()).eventFilters).toEqual({ email: filter });
      await client.query(migration("20270319010001_drop_routine_trigger_columns"));
      expect(await row()).toEqual({
        subscriptions,
        watch: { ...watch, filter: null },
        active: false,
      });
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    }
  },
);
