import { parseArgs } from "node:util";

type Command =
  | { command: "keys" }
  | { command: "import"; dryRun: boolean; rehearsal: boolean }
  | { command: "export"; ids: string[]; rehearsal: boolean }
  | { command: "verify"; ids: string[] }
  | { command: "delete-source"; ids: string[]; receipt: string; confirm: boolean };

export function parseCommand(args: string[]): Command | undefined {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean" },
        rehearsal: { type: "boolean" },
        confirm: { type: "boolean" },
        receipt: { type: "string" },
      },
    });
    const [command, ...ids] = positionals;
    if (command === "keys" && !ids.length) return { command };
    const rehearsal = values.rehearsal === true;
    if (command === "import" && !ids.length)
      return { command, dryRun: values["dry-run"] === true, rehearsal };
    if (command === "export" && ids.length) return { command, ids, rehearsal };
    if (command === "verify" && ids.length) return { command, ids };
    if (
      command === "delete-source" &&
      ids.length &&
      values.receipt &&
      !values["dry-run"] &&
      !rehearsal
    )
      return { command, ids, receipt: values.receipt, confirm: values.confirm === true };
  } catch {
    // Falls through to the usage text.
  }
  return undefined;
}
