import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFERRED_MIGRATION_MARKER } from "./deferred-migrations.js";

const migrationsDir = fileURLToPath(new URL("../../prisma/migrations", import.meta.url));
// Migrations up to this one predate the check; later ones must follow it.
const LAST_UNCHECKED = "20261115120000_billing_byok_price";

// The previous release still reads what these remove while both run during a deploy, so they
// wait for the next deploy behind the deferred marker.
// `COLUMN` is optional in `ALTER TABLE … DROP`; dropping a constraint is fine.
const DROP =
  /\bDROP\s+(?:TABLE|TYPE|(?:MATERIALIZED\s+)?VIEW)\b|^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?\S+\s+DROP\s+(?!CONSTRAINT\b)|,\s*DROP\s+(?!CONSTRAINT\b)/i;
// This repository writes DDL through `DO $$ ... EXECUTE format('ALTER TABLE ...') $$`, where the
// statement starts with `DO`, so the patterns above never see the DDL inside the literal.
const DYNAMIC_DDL = /EXECUTE\s+(?:format\(\s*)?'\s*((?:[^']|'')*)'/gi;
// No marker makes a rename safe: one of the two releases always reads the missing name.
// Renaming a constraint is fine.
const RENAME = /^ALTER\s+TABLE\b.*\bRENAME\s+(?!CONSTRAINT\b)/i;
const CREATE_TABLE =
  /^CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"[^"]+"|\w+)\.)?(?:"([^"]+)"|(\w+))/i;
const ALTER_TABLE =
  /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:(?:"[^"]+"|\w+)\.)?(?:"([^"]+)"|(\w+))\s+(.+)$/i;
const TABLE_CONSTRAINT_ADD = /^ADD\s+(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b/i;
const ADD_COLUMN = /^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?/i;
const SET_NOT_NULL = /^ALTER\s+(?:COLUMN\s+)?\S+\s+SET\s+NOT\s+NULL\b/i;

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

/**
 * Adding a NOT NULL column with no DEFAULT, or tightening an existing column to SET NOT NULL
 * before the previous release stops, breaks INSERTs from the release running alongside during
 * a deploy. Tables created in the same migration have no readers on the previous release.
 */
function hasUnsafeNullability(
  code: string,
  deferred: boolean,
  createdTables: ReadonlySet<string>,
): boolean {
  const alter = ALTER_TABLE.exec(code);
  if (!alter) return false;
  const table = (alter[1] ?? alter[2] ?? "").toLowerCase();
  if (createdTables.has(table)) return false;
  for (const clause of splitTopLevelCommas(alter[3] ?? "")) {
    if (ADD_COLUMN.test(clause) && !TABLE_CONSTRAINT_ADD.test(clause)) {
      if (
        /\bNOT\s+NULL\b/i.test(clause) &&
        !/\bDEFAULT\b/i.test(clause) &&
        !/\bGENERATED\b/i.test(clause)
      ) {
        return true;
      }
    }
    if (!deferred && SET_NOT_NULL.test(clause)) return true;
  }
  return false;
}

function isUnsafeDdl(code: string, deferred: boolean, createdTables: ReadonlySet<string>): boolean {
  if (RENAME.test(code)) return true;
  if (hasUnsafeNullability(code, deferred, createdTables)) return true;
  if (deferred) return false;
  return DROP.test(code);
}

/** Statements that break the release running alongside this migration during a deploy. */
function unsafeStatements(sql: string): string[] {
  const deferred = sql.startsWith(DEFERRED_MIGRATION_MARKER);
  const createdTables = new Set<string>();
  const statements = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((statement) => statement.trim().replace(/\s+/g, " "))
    .filter(Boolean);

  const flagged: string[] = [];
  for (const statement of statements) {
    // A literal inside a comment, a NOTICE or a COMMENT ON is text, not DDL the deploy runs.
    const code = statement.replace(/'(?:[^']|'')*'/g, "''");
    const created = CREATE_TABLE.exec(code);
    if (created) {
      createdTables.add((created[1] ?? created[2] ?? "").toLowerCase());
    }
    if (
      isUnsafeDdl(code, deferred, createdTables) ||
      [...statement.matchAll(DYNAMIC_DDL)].some((match) =>
        isUnsafeDdl((match[1] ?? "").trim().replace(/\s+/g, " "), deferred, createdTables),
      )
    ) {
      flagged.push(statement);
    }
  }
  return flagged;
}

describe("migration safety", () => {
  it("keeps every new migration working with the previous release", () => {
    const offenders = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name > LAST_UNCHECKED)
      .flatMap((entry) =>
        unsafeStatements(
          readFileSync(path.join(migrationsDir, entry.name, "migration.sql"), "utf8"),
        ).map((statement) => `${entry.name}: ${statement}`),
      );
    expect(
      offenders,
      `Drops and SET NOT NULL need "${DEFERRED_MIGRATION_MARKER}" on the first line; new NOT NULL columns on existing tables need a DEFAULT; renames must add, backfill and drop the old name deferred (AGENTS.md)`,
    ).toEqual([]);
  });

  it("flags undeferred drops, unsafe NOT NULL additions, and every table or column rename", () => {
    const sql = `
      -- DROP COLUMN in a comment is fine
      CREATE TABLE "brand_new" ("id" TEXT NOT NULL);
      ALTER TABLE "brand_new" ADD COLUMN "required" TEXT NOT NULL;
      ALTER TABLE "brand_new" ALTER COLUMN "id" SET NOT NULL;
      ALTER TABLE "bots" ADD COLUMN "nickname" TEXT NOT NULL DEFAULT '';
      ALTER TABLE "bots" ADD COLUMN "computed" TEXT GENERATED ALWAYS AS ('x') STORED NOT NULL;
      ALTER TABLE "bots" ADD CONSTRAINT "bots_check" CHECK ("name" IS NOT NULL);
      ALTER TABLE "bots" ADD COLUMN "broken" TEXT NOT NULL;
      ALTER TABLE "bots" ADD COLUMN "ok" TEXT, ADD COLUMN "also_broken" INT NOT NULL;
      ALTER TABLE "bots" ALTER COLUMN "name" SET NOT NULL;
      ALTER TABLE "bots" DROP COLUMN "title";
      ALTER TABLE "bots" DROP "label";
      ALTER TABLE "bots" DROP /* cleanup */ COLUMN "notes";
      DROP TABLE IF EXISTS "old";
      DROP TYPE "old_status";
      DROP VIEW "old_dashboard";
      DROP MATERIALIZED VIEW "old_totals";
      DO $$ BEGIN EXECUTE 'DROP TYPE "old_kind"'; END $$;
      DO $$ BEGIN EXECUTE 'ALTER TABLE "bots" RENAME COLUMN "x" TO "y"'; END $$;
      DO $$ BEGIN EXECUTE format('
        ALTER TABLE %I DROP COLUMN %I', 'bots', 'title'); END $$;
      ALTER TABLE "bots" RENAME COLUMN "a" TO "b";
      ALTER TABLE "bots" RENAME TO "agents";
      ALTER TABLE "bots" DROP CONSTRAINT "bots_pkey";
      ALTER TABLE "bots" RENAME CONSTRAINT "x" TO "y";
      ALTER TABLE "bots" ALTER COLUMN "name" DROP DEFAULT;
      ALTER TABLE "bots" ALTER COLUMN "name" DROP NOT NULL, DROP CONSTRAINT "c";
      DROP INDEX "bots_name_idx";
      ALTER INDEX "a_idx" RENAME TO "b_idx";
      DROP FUNCTION IF EXISTS "helper"();
      DO $$ BEGIN EXECUTE format('DROP POLICY %I ON %I', 'a_policy', 'a_table'); END $$;
      COMMENT ON TABLE "bots" IS 'DROP TYPE "old_status"';
      DO $$ BEGIN RAISE NOTICE 'DROP VIEW "old"'; END $$;
    `;
    expect(unsafeStatements(sql)).toEqual([
      'ALTER TABLE "bots" ADD COLUMN "broken" TEXT NOT NULL',
      'ALTER TABLE "bots" ADD COLUMN "ok" TEXT, ADD COLUMN "also_broken" INT NOT NULL',
      'ALTER TABLE "bots" ALTER COLUMN "name" SET NOT NULL',
      'ALTER TABLE "bots" DROP COLUMN "title"',
      'ALTER TABLE "bots" DROP "label"',
      'ALTER TABLE "bots" DROP COLUMN "notes"',
      'DROP TABLE IF EXISTS "old"',
      'DROP TYPE "old_status"',
      'DROP VIEW "old_dashboard"',
      'DROP MATERIALIZED VIEW "old_totals"',
      `DO $$ BEGIN EXECUTE 'DROP TYPE "old_kind"'`,
      `DO $$ BEGIN EXECUTE 'ALTER TABLE "bots" RENAME COLUMN "x" TO "y"'`,
      "DO $$ BEGIN EXECUTE format(' ALTER TABLE %I DROP COLUMN %I', 'bots', 'title')",
      'ALTER TABLE "bots" RENAME COLUMN "a" TO "b"',
      'ALTER TABLE "bots" RENAME TO "agents"',
    ]);
    expect(unsafeStatements(`${DEFERRED_MIGRATION_MARKER}\n${sql}`)).toEqual([
      'ALTER TABLE "bots" ADD COLUMN "broken" TEXT NOT NULL',
      'ALTER TABLE "bots" ADD COLUMN "ok" TEXT, ADD COLUMN "also_broken" INT NOT NULL',
      `DO $$ BEGIN EXECUTE 'ALTER TABLE "bots" RENAME COLUMN "x" TO "y"'`,
      'ALTER TABLE "bots" RENAME COLUMN "a" TO "b"',
      'ALTER TABLE "bots" RENAME TO "agents"',
    ]);
  });
});
