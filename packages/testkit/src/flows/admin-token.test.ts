import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { flowAdminToken } from "./admin-token.js";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return file.endsWith(".ts") || file.endsWith(".py") ? [file] : [];
  });
}

describe("flow harness admin tokens", () => {
  it("keeps the token out of shell arguments and unsets the private env", () => {
    const admin = flowAdminToken("FIXTURE_ADMIN_TOKEN");
    const secret = "never-on-argv";
    const launch = [admin.takeToken, `printf '%s' "$token" | python3 server.py &`].join("\n");
    const request = `${admin.takeToken}; ${admin.curl("http://127.0.0.1:9000/__admin/state")}`;
    expect(launch).not.toContain(secret);
    expect(request).not.toContain(secret);
    expect(launch).toContain('token="$FIXTURE_ADMIN_TOKEN"; unset FIXTURE_ADMIN_TOKEN');
    expect(request).toContain("-H @-");
    expect(admin.privateEnv(secret)).toEqual({ FIXTURE_ADMIN_TOKEN: secret });
  });

  it("has no flow harness passing an admin token in argv", () => {
    for (const file of sources(import.meta.dirname)) {
      if (file.endsWith("admin-token.test.ts")) continue;
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toContain("--admin-token");
      expect(text, file).not.toContain("'x-admin-token: ${");
    }
  });
});
