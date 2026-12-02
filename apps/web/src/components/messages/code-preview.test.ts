import { expect, it } from "vitest";
import { codeLanguage, diffLineKind, shellTokens } from "./code-preview";

/** `${USER}` as shell writes it, kept out of a template literal's own syntax. */
const BRACED_USER = ["$", "{USER}"].join("");

it("tells added and removed lines from the file headers that share their first character", () => {
  expect(
    ["+++ b/app.ts", "--- a/app.ts", "+const a = 1;", "-const a = 0;", "@@ -1 +1 @@", " same"].map(
      diffLineKind,
    ),
  ).toEqual(["header", "header", "added", "removed", "hunk", "context"]);
});

it("recognizes patches and shell scripts by type, name or first line, and nothing else", () => {
  expect(codeLanguage("fix.patch", "text/plain", "anything")).toBe("diff");
  expect(codeLanguage("notes.txt", "text/plain", "diff --git a/x b/x")).toBe("diff");
  expect(codeLanguage("deploy", "text/plain", "#!/usr/bin/env bash\necho hi")).toBe("shell");
  expect(codeLanguage("run.sh", "application/x-sh", "echo hi")).toBe("shell");
  expect(codeLanguage("notes.txt", "text/plain", "+1 for this idea")).toBeNull();
});

it("sets apart a shell line's comment, strings, variables and keywords", () => {
  expect(
    shellTokens(`if [ "$NAME" = ${BRACED_USER} ]; then echo 'hi' # greet`).filter(
      (token) => token.kind !== "plain",
    ),
  ).toEqual([
    { kind: "keyword", text: "if" },
    { kind: "string", text: '"$NAME"' },
    { kind: "variable", text: BRACED_USER },
    { kind: "keyword", text: "then" },
    { kind: "string", text: "'hi'" },
    { kind: "comment", text: "# greet" },
  ]);
  expect(shellTokens("curl https://example.test/#top").map((token) => token.kind)).toEqual([
    "plain",
  ]);
});
