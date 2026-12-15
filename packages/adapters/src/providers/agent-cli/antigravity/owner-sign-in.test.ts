import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionSetupError } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { signInOwner } from "./owner-sign-in.js";

it.skipIf(process.platform === "win32").each([
  ["answered", 0],
  ["pending", 0],
  ["pending", 1],
] as const)("settles sign-in with authorization %s and exit code %i", async (state, exitCode) => {
  const answered = state === "answered";
  const root = await mkdtemp(join(tmpdir(), "cli-login-"));
  const code = deferred<string>();
  try {
    const home = join(root, "member");
    const bin = join(root, ".antigravity", "antigravity", "bin");
    await mkdir(home);
    await mkdir(bin, { recursive: true });
    vi.stubEnv("HOME", root);
    await writeFile(
      join(bin, "agy"),
      `#!/bin/sh
test "$HOME" -ef . || exit 1
echo https://accounts.google.com/fixture
${answered ? 'read -r code && test "$code" = fixture' : `exit ${exitCode}`}
`,
      { mode: 0o700 },
    );
    vi.stubEnv("PATH", home);
    const authorize = vi.fn(() => (answered ? Promise.resolve("fixture") : code.promise));
    const login = signInOwner(home, authorize, new AbortController().signal);
    if (answered) await expect(login).resolves.toBeUndefined();
    else await expect(login).rejects.toBeInstanceOf(ConnectionSetupError);
    expect(authorize).toHaveBeenCalledOnce();
  } finally {
    code.resolve("late");
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
