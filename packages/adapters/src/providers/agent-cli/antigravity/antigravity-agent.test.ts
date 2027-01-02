import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownerCliHome } from "../../../cli-models/owner-cli-profile.js";
import { hostCredentialSource, resolveDeploymentModel } from "../../../models/deployment-model.js";
import { antigravityAgent } from "./antigravity-agent.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "./provider-id.js";

let operatorHome: string | undefined;

function useTestHome(): string {
  operatorHome = mkdtempSync(join(tmpdir(), "rakazo-antigravity-test-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", operatorHome);
  return operatorHome;
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (operatorHome) rmSync(operatorHome, { recursive: true, force: true });
  operatorHome = undefined;
});

describe("antigravityAgent", () => {
  it("adds Rakazo's instructions to each session", () => {
    expect(
      antigravityAgent.sessionMeta?.({ instructions: "You are Pip.", toolServer: "rakazo" }),
    ).toEqual({
      antigravity: {
        enabledTools: [],
        eagerMcpServers: ["rakazo"],
        systemPrompt: { append: "You are Pip." },
      },
    });
    // A turn without tools has no tool server for the CLI to load.
    expect(antigravityAgent.sessionMeta?.({ instructions: "You are Pip." })).toMatchObject({
      antigravity: { eagerMcpServers: [] },
    });
  });

  it("recognizes a call to Rakazo's tools with or without the CLI's mcp_ prefix", () => {
    const reported = (title: string) =>
      antigravityAgent.reportedToolName?.({ sessionUpdate: "tool_call", title });
    const askUser = antigravityAgent.toolCallName("rakazo", "ask_user");

    expect(reported("mcp_rakazo_ask_user")).toBe(askUser);
    expect(reported("rakazo_ask_user")).toBe(askUser);
    // The CLI's own tools keep their names, so the runtime still refuses them.
    expect(reported("run_command")).toBe("run_command");
    expect(antigravityAgent.deniedOwnTools?.has("manage_task")).toBe(true);
    expect(antigravityAgent.deniedOwnTools?.has("run_command")).toBe(false);
  });

  it("starts a workspace agent with no built-in tools and a separate profile", async () => {
    const operatorHome = useTestHome();
    const env = { PATH: "/usr/bin", HOME: operatorHome };

    const cwd = join(operatorHome, "workspace");
    const launch = await antigravityAgent.launch({
      cwd,
      files: operatorHome,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env,
    });
    const profile = join(operatorHome, ".rakazo-antigravity");
    const cliBinDir = join(operatorHome, ".antigravity", "antigravity", "bin");
    expect(launch).toEqual({
      args: ["acp", "--gemini-dir", profile, "--process-per-session", "--agent", "rakazo"],
      env: { PATH: `/usr/bin${delimiter}${cliBinDir}`, HOME: operatorHome },
    });
    const agent = join(cwd, ".agents", "agents", "rakazo.md");
    expect(readFileSync(agent, "utf8")).toContain("tools: []");
    expect(readdirSync(profile)).toEqual([]);
  });

  it.skipIf(process.platform !== "linux")(
    "keeps each member's profile and keyring separate",
    async () => {
      const root = useTestHome();
      const id = "00000000-0000-4000-8000-000000000001";
      vi.stubEnv("RAKAZO_CLI_VOLUME_ID", id);
      mkdirSync(join(root, ".rakazo-cli-volume", id), { recursive: true, mode: 0o700 });
      await using first = await ownerCliHome(root, antigravityAgent.id, "a", "test-profile");
      await using second = await ownerCliHome(root, antigravityAgent.id, "b", "test-profile");
      expect(realpathSync(first.home)).not.toBe(realpathSync(second.home));
      for (const { home } of [first, second]) {
        const agent = antigravityAgent.forOwnerHome!(home);
        const launch = await agent.launch({
          cwd: home,
          files: root,
          instructions: "",
          toolServer: "",
          env: { HOME: root, XDG_RUNTIME_DIR: root, DBUS_SESSION_BUS_ADDRESS: "host-bus" },
        });
        expect(launch.env).toMatchObject({
          HOME: home,
          PATH: join(root, ".antigravity", "antigravity", "bin"),
          XDG_RUNTIME_DIR: join(home, "run"),
          DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, "run", "bus")}`,
        });
        expect(launch.args).toEqual([
          "acp",
          "--gemini-dir",
          join(home, ".gemini"),
          "--process-per-session",
          "--agent",
          "rakazo",
        ]);
        expect(readFileSync(join(home, ".agents", "agents", "rakazo.md"), "utf8")).toContain(
          "tools: []",
        );
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a profile accessible to other users",
    async () => {
      const home = useTestHome();
      const profile = join(home, ".rakazo-antigravity");
      mkdirSync(profile);
      chmodSync(profile, 0o755);

      await expect(
        antigravityAgent.launch({
          cwd: home,
          files: home,
          instructions: "",
          toolServer: "",
          env: {},
        }),
      ).rejects.toThrow("private directory before using Antigravity");
    },
  );

  it("refuses a profile that redirects to another directory", async () => {
    const home = useTestHome();
    const target = join(home, "another-profile");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(home, ".rakazo-antigravity"), "junction");

    await expect(
      antigravityAgent.launch({
        cwd: home,
        files: home,
        instructions: "",
        toolServer: "",
        env: {},
      }),
    ).rejects.toThrow("private directory before using Antigravity");
  });

  it("is a deployment model the operator configures with the CLI's own sign-in", () => {
    const model = resolveDeploymentModel({
      PI_DEFAULT_PROVIDER: ANTIGRAVITY_CLI_PROVIDER_ID,
      PI_DEFAULT_CREDENTIALS: "host",
      PI_DEFAULT_MODEL: "gemini-model",
    });

    expect(model).toMatchObject({ configured: true, hostCredentials: true, key: undefined });
    expect(hostCredentialSource(ANTIGRAVITY_CLI_PROVIDER_ID)).toBe("CLI");
  });
});
