import { normalizeServerUrl } from "@rakazo/contracts/network-host";
import { serverHeaderRowsProblem, serverHeadersFromRows } from "@rakazo/contracts/server-headers";
import type { Sources } from "../../app.contract.d.ts";
import { KEPT, keptServerHeaders, normalizeServer, Refusal, reply } from "../api/client.ts";

type Row = { name: string; value: string };
type Problem = NonNullable<ReturnType<typeof serverHeaderRowsProblem>>;

function problemText(problem: Problem): string {
  if (problem.field === "syntax") return "Use only letters, digits, and - _ in a header name.";
  if (problem.field === "name") return "Enter an HTTP header name that isn’t reserved.";
  if (problem.field === "value") return "Use up to 1,024 printable ASCII characters.";
  if (problem.field === "duplicate") return "Use each header name once.";
  return "Use up to eight different header names.";
}

function filledRows(rows: Row[]): Row[] {
  return rows.filter(({ name, value }) => name.trim() !== "" || value !== "");
}

export const serverHeaderSources: Pick<
  Sources,
  "serverHeaders" | "validateServerHeaders" | "saveServerHeaders"
> = {
  serverHeaders: ([text], store) => {
    const saved = keptServerHeaders(store);
    const address = normalizeServerUrl(text);
    const origin = address ? new URL(address).origin : "";
    const rows =
      saved !== null && saved.origin === origin
        ? Object.entries(saved.headers).map(([name, value]) => ({ name, value }))
        : [];
    return { rows };
  },

  validateServerHeaders: ([rows, revision]) => {
    // A row still being typed is not an error: Save stays disabled until it is filled or removed.
    if (rows.some(({ name, value }) => !name.trim() || !value))
      return { revision, ready: false, row: -1, error: "" };
    const problem = serverHeaderRowsProblem(rows);
    if (problem === null) return { revision, ready: true, row: -1, error: "" };
    return { revision, ready: false, row: problem.row, error: problemText(problem) };
  },

  saveServerHeaders: ([text, rows], store) =>
    reply(async () => {
      const address = normalizeServer(text);
      if (!address) throw new Refusal("Enter your server’s address.");
      const filled = filledRows(rows);
      const problem = serverHeaderRowsProblem(filled);
      if (problem !== null) throw new Refusal(problemText(problem));
      store.set(
        KEPT.serverHeaders,
        JSON.stringify({ origin: new URL(address).origin, headers: serverHeadersFromRows(filled) }),
      );
    }),
};
