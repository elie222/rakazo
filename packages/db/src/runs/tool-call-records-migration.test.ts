import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const migrationSql = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../../prisma/migrations/20270108000000_tool_call_records/migration.sql",
  ),
  "utf8",
);

/** The migration's statements, without comments, so a commented-out grant counts for nothing. */
const statements = migrationSql
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/--[^\n]*/g, "")
  .split(";")
  .map((statement) => statement.trim().replace(/\s+/g, " "))
  .filter(Boolean);

/** The privileges granted on the table to the application role, across every GRANT. */
function appPrivileges(table: string): string[] {
  return statements.flatMap((statement) => {
    const grant = statement.match(/^GRANT (.+) ON (?:TABLE )?"?(\w+)"? TO (.+)$/i);
    if (!grant || grant[2] !== table) return [];
    const roles = grant[3]!.split(",").map((role) => role.trim().replace(/"/g, ""));
    return roles.includes("rakazo_app")
      ? grant[1]!.split(",").map((privilege) => privilege.trim().toUpperCase())
      : [];
  });
}

describe("tool_call_records migration grants", () => {
  it("lets the application role read, write, update and delete the table", () => {
    // Encryption maintenance rewrites each record in place, so UPDATE is needed as well as
    // the INSERT of a new record and the DELETE of the retention sweep.
    expect(appPrivileges("tool_call_records").sort()).toEqual([
      "DELETE",
      "INSERT",
      "SELECT",
      "UPDATE",
    ]);
  });
});
