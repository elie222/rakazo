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
const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
const RELATION = String.raw`(?:(${IDENT})\.)?(${IDENT})`;
const CREATE_TABLE = new RegExp(
  String.raw`^CREATE\s+(?:(TEMP|TEMPORARY)\s+|UNLOGGED\s+)?TABLE\s+(?!IF\s+NOT\s+EXISTS\b)${RELATION}(?=[\s(]|$)`,
  "i",
);
const ALTER_TABLE = new RegExp(
  String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:(${RELATION})|(%[A-Za-z]))\s+(.+)$`,
  "i",
);
const TABLE_CONSTRAINT_ADD = /^ADD\s+(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b/i;
const ADD_COLUMN = /^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?/i;
const SET_NOT_NULL = new RegExp(
  String.raw`^ALTER\s+(?:COLUMN\s+)?(?:${IDENT}|%[A-Za-z])\s+SET\s+NOT\s+NULL\b`,
  "i",
);

function normalizeIdentifier(token: string): string {
  if (token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1).replace(/""/g, '"');
  }
  return token.toLowerCase();
}

function relationKey(schema: string | undefined, table: string): string {
  const normalizedSchema = schema ? normalizeIdentifier(schema) : "public";
  return `${normalizedSchema}.${normalizeIdentifier(table)}`;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuotes = false;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (ch === '"') {
      if (inQuotes && text[index + 1] === '"') {
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (inQuotes) continue;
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
 * Strip double-quoted identifiers and parenthesized expressions (e.g. CHECK (...), DEFAULT (...))
 * so constraint keyword checks only see top-level column constraint keywords.
 */
function topLevelConstraintTokens(clause: string): string {
  let out = "";
  let depth = 0;
  let inQuotes = false;
  for (let index = 0; index < clause.length; index++) {
    const ch = clause[index];
    if (ch === '"') {
      if (inQuotes && clause[index + 1] === '"') {
        index += 1;
      } else {
        inQuotes = !inQuotes;
        if (depth === 0) out += " ";
      }
      continue;
    }
    if (inQuotes) continue;
    if (ch === "(") {
      depth += 1;
      out += " ";
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
      out += " ";
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

/**
 * Adding a NOT NULL column with no DEFAULT, or tightening an existing column to SET NOT NULL
 * before the previous release stops, breaks INSERTs from the release running alongside during
 * a deploy. Tables unconditionally created in the same migration have no readers on the previous
 * release.
 */
function hasUnsafeNullability(
  code: string,
  deferred: boolean,
  createdTables: ReadonlySet<string>,
  tempTables: ReadonlySet<string>,
): boolean {
  const alter = ALTER_TABLE.exec(code);
  if (!alter) return false;
  const schema = alter[2];
  const table = alter[3];
  const placeholder = alter[4];
  const actions = alter[5] ?? "";
  if (!placeholder && table) {
    const normalizedTable = normalizeIdentifier(table);
    const normalizedSchema = schema ? normalizeIdentifier(schema) : undefined;
    if ((!normalizedSchema || normalizedSchema === "pg_temp") && tempTables.has(normalizedTable)) {
      return false;
    }
    if (createdTables.has(relationKey(schema, table))) return false;
  }
  for (const clause of splitTopLevelCommas(actions)) {
    if (ADD_COLUMN.test(clause) && !TABLE_CONSTRAINT_ADD.test(clause)) {
      const topLevel = topLevelConstraintTokens(clause.replace(ADD_COLUMN, ""));
      if (
        /\bNOT\s+NULL\b/i.test(topLevel) &&
        !/\bDEFAULT\b/i.test(topLevel) &&
        !/\bGENERATED\b/i.test(topLevel)
      ) {
        return true;
      }
    }
    if (!deferred && SET_NOT_NULL.test(clause)) return true;
  }
  return false;
}

function isUnsafeDdl(
  code: string,
  deferred: boolean,
  createdTables: ReadonlySet<string>,
  tempTables: ReadonlySet<string>,
): boolean {
  if (RENAME.test(code)) return true;
  if (hasUnsafeNullability(code, deferred, createdTables, tempTables)) return true;
  if (deferred) return false;
  return DROP.test(code);
}

/** Statements that break the release running alongside this migration during a deploy. */
function unsafeStatements(sql: string): string[] {
  const deferred = sql.startsWith(DEFERRED_MIGRATION_MARKER);
  const createdTables = new Set<string>();
  const tempTables = new Set<string>();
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
      const isTemp = Boolean(created[1]);
      const schema = created[2];
      const table = created[3] ?? "";
      if (isTemp) {
        tempTables.add(normalizeIdentifier(table));
      } else {
        createdTables.add(relationKey(schema, table));
      }
    }
    if (
      isUnsafeDdl(code, deferred, createdTables, tempTables) ||
      [...statement.matchAll(DYNAMIC_DDL)].some((match) =>
        isUnsafeDdl(
          (match[1] ?? "").trim().replace(/\s+/g, " "),
          deferred,
          createdTables,
          tempTables,
        ),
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
      CREATE TEMP TABLE "staging_rows" ("id" TEXT);
      ALTER TABLE "staging_rows" ADD COLUMN "required" TEXT NOT NULL;
      ALTER TABLE "staging_rows" ALTER COLUMN "id" SET NOT NULL;
      CREATE TABLE IF NOT EXISTS "maybe_existing" ("id" TEXT NOT NULL);
      ALTER TABLE "maybe_existing" ADD COLUMN "required" TEXT NOT NULL;
      CREATE TABLE "other_schema"."bots" ("id" TEXT NOT NULL);
      ALTER TABLE "public"."bots" ADD COLUMN "cross_schema" TEXT NOT NULL;
      CREATE TABLE "MixedCase" ("id" TEXT NOT NULL);
      ALTER TABLE "mixedcase" ADD COLUMN "case_mismatch" TEXT NOT NULL;
      ALTER TABLE "bots" ADD COLUMN "nickname" TEXT NOT NULL DEFAULT '';
      ALTER TABLE "bots" ADD COLUMN "computed" TEXT GENERATED ALWAYS AS ('x') STORED NOT NULL;
      ALTER TABLE "bots" ADD COLUMN "nullable_checked" TEXT CHECK ("nullable_checked" IS NOT NULL OR "nullable_checked" IS NULL);
      ALTER TABLE "bots" ADD COLUMN "default" TEXT NOT NULL;
      ALTER TABLE "bots" ADD CONSTRAINT "bots_check" CHECK ("name" IS NOT NULL);
      ALTER TABLE "bots" ADD COLUMN "broken" TEXT NOT NULL;
      ALTER TABLE "bots" ADD COLUMN "ok" TEXT, ADD COLUMN "also_broken" INT NOT NULL;
      ALTER TABLE "bots" ALTER COLUMN "name" SET NOT NULL;
      DO $$ BEGIN EXECUTE format('ALTER TABLE %I ADD COLUMN %I TEXT NOT NULL', 'bots', 'dyn_req'); END $$;
      DO $$ BEGIN EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET NOT NULL', 'bots', 'name'); END $$;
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
      'ALTER TABLE "maybe_existing" ADD COLUMN "required" TEXT NOT NULL',
      'ALTER TABLE "public"."bots" ADD COLUMN "cross_schema" TEXT NOT NULL',
      'ALTER TABLE "mixedcase" ADD COLUMN "case_mismatch" TEXT NOT NULL',
      'ALTER TABLE "bots" ADD COLUMN "default" TEXT NOT NULL',
      'ALTER TABLE "bots" ADD COLUMN "broken" TEXT NOT NULL',
      'ALTER TABLE "bots" ADD COLUMN "ok" TEXT, ADD COLUMN "also_broken" INT NOT NULL',
      'ALTER TABLE "bots" ALTER COLUMN "name" SET NOT NULL',
      "DO $$ BEGIN EXECUTE format('ALTER TABLE %I ADD COLUMN %I TEXT NOT NULL', 'bots', 'dyn_req')",
      "DO $$ BEGIN EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET NOT NULL', 'bots', 'name')",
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
      'ALTER TABLE "maybe_existing" ADD COLUMN "required" TEXT NOT NULL',
      'ALTER TABLE "public"."bots" ADD COLUMN "cross_schema" TEXT NOT NULL',
      'ALTER TABLE "mixedcase" ADD COLUMN "case_mismatch" TEXT NOT NULL',
      'ALTER TABLE "bots" ADD COLUMN "default" TEXT NOT NULL',
      'ALTER TABLE "bots" ADD COLUMN "broken" TEXT NOT NULL',
      'ALTER TABLE "bots" ADD COLUMN "ok" TEXT, ADD COLUMN "also_broken" INT NOT NULL',
      "DO $$ BEGIN EXECUTE format('ALTER TABLE %I ADD COLUMN %I TEXT NOT NULL', 'bots', 'dyn_req')",
      `DO $$ BEGIN EXECUTE 'ALTER TABLE "bots" RENAME COLUMN "x" TO "y"'`,
      'ALTER TABLE "bots" RENAME COLUMN "a" TO "b"',
      'ALTER TABLE "bots" RENAME TO "agents"',
    ]);
  });
});
