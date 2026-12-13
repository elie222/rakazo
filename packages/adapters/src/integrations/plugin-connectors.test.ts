import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { CURATED_SKILL_PACKS } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BUILTIN_AGENT_SKILLS } from "../tools/builtin-skills.prompt.js";
import type { PluginRepoFile } from "./plugin-connectors.js";
import {
  classifyPluginFiles,
  fetchGitHubRepo,
  isPluginLoadFault,
  isTransientFetchError,
  parsePluginDirectory,
  parsePluginSource,
  pluginPreviewDto,
  pluginSourceErrorMessage,
  pluginSourceHeaders,
  previewPluginInstall,
} from "./plugin-connectors.js";

const SHA = "a".repeat(40);
const TREE = "b".repeat(40);
const schema = "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";
const manifest = {
  $schema: schema,
  name: "example-plugin",
  version: "1.0.0",
  description: "Example",
};
const skill = "---\nname: example-skill\ndescription: Example skill\n---\n\nFollow these steps.\n";
function files(
  mcpServers: Record<string, unknown> = {
    remote: { type: "streamable-http", url: "https://tools.example.test/mcp" },
  },
): PluginRepoFile[] {
  return [
    { path: "plugin.json", content: JSON.stringify(manifest) },
    { path: "skills/example-skill/SKILL.md", content: skill },
    {
      path: "mcp.json",
      content: JSON.stringify({
        $schema: schema.replace("plugin.schema", "mcp.schema"),
        mcpServers,
      }),
    },
  ];
}
const parse = (input = files()) => parsePluginDirectory({ files: input, resolvedSha: SHA });

describe("plugin sources", () => {
  it.each([
    ["https://github.com/example/plugins", { gitUrl: "https://github.com/example/plugins" }],
    ["https://github.com/Example/Plugins", { gitUrl: "https://github.com/example/plugins" }],
    [
      "https://github.com/example/plugins.git@feature/plugins#one",
      { gitUrl: "https://github.com/example/plugins", ref: "feature/plugins", subdir: "one" },
    ],
    [
      "https://github.com/example/plugins/tree/main/one",
      { gitUrl: "https://github.com/example/plugins", ref: "main", subdir: "one" },
    ],
  ])("normalizes %s", (source, expected) => expect(parsePluginSource(source)).toEqual(expected));
  it.each([
    "http://github.com/a/b",
    "https://user:password@github.com/a/b",
    "https://github.com/a/b?token=secret",
    "https://github.com/a/b#../escape",
    "https://github.com/a/b#dir\\file",
    "https://github.com/a/b#%2e%2e/escape",
    "https://github.com/a/b#one#two",
    "not a url",
    "https://github.com:444/a/b",
  ])("rejects unsafe source %s", (source) => expect(() => parsePluginSource(source)).toThrow());
});

describe("portable plugin parser", () => {
  it.each(["1.0.0", "1.1.0"])("loads Agent Plugins %s skills and remote MCP", (version) => {
    const entries = files().map((file) => ({
      ...file,
      content: file.content.replaceAll("1.1.0", version),
    }));
    const preview = parse(entries);
    expect(preview).toMatchObject({
      format: "agent-plugins",
      name: "example-plugin",
      resolvedSha: SHA,
    });
    expect(preview.skills).toEqual([
      { name: "example-skill", description: "Example skill", content: skill },
    ]);
    expect(preview.mcpServers).toEqual([
      {
        name: "remote",
        transport: "streamable_http",
        endpoint: "https://tools.example.test/mcp",
        headers: {},
      },
    ]);
  });
  it.each([
    [".cursor-plugin/plugin.json", "cursor"],
    [".grok-plugin/plugin.json", "grok"],
    [".claude-plugin/plugin.json", "claude"],
    [".codex-plugin/plugin.json", "codex"],
  ])("loads legacy %s and http alias", (path, format) => {
    const preview = parse([
      { path, content: JSON.stringify({ name: "example-plugin", skills: "./skills/" }) },
      {
        path: ".mcp.json",
        content: JSON.stringify({
          mcpServers: { remote: { type: "http", url: "https://example.test/mcp" } },
        }),
      },
    ]);
    expect(preview.format).toBe(format);
    expect(preview.mcpServers[0]?.transport).toBe("streamable_http");
  });
  it("loads a plugin that ships Claude Code and Codex manifests side by side", () => {
    const claude = {
      name: "offer-kit",
      version: "1.1.1",
      description: "Offer skills",
      author: { name: "Example Author" },
      homepage: "https://example.test/offer-kit",
      repository: "https://example.test/offer-kit.git",
      license: "MIT",
      keywords: ["offer"],
    };
    const preview = parsePluginDirectory({
      files: [
        { path: ".claude-plugin/plugin.json", content: JSON.stringify(claude) },
        { path: ".claude-plugin/marketplace.json", content: JSON.stringify({ plugins: [] }) },
        {
          path: ".codex-plugin/plugin.json",
          content: JSON.stringify({ name: "offer-kit-codex", skills: "./skills/" }),
        },
        { path: "skills/offer/SKILL.md", content: "---\nname: offer\ndescription: Build\n---\n" },
        { path: "skills/offer/agents/openai.yaml", content: "interface: {}\n" },
        {
          path: "agents/critic.md",
          content: "---\nname: critic\ndescription: Critiques an offer\n---\n\nFind holes.\n",
        },
      ],
      resolvedSha: SHA,
    });
    expect(preview).toMatchObject({
      format: "claude",
      name: "offer-kit",
      version: "1.1.1",
      author: "Example Author",
      keywords: ["offer"],
      skipped: [],
    });
    expect(preview.skills.map((s) => s.name)).toEqual(["critic", "offer"]);
    expect(preview.skills.find((s) => s.name === "offer")?.files).toEqual({
      "agents/openai.yaml": "interface: {}\n",
    });
    // Released clients only know the original three formats.
    expect(pluginPreviewDto(preview).format).toBe("agent-plugins");
    const codexOnly = parsePluginDirectory({
      files: [
        { path: ".codex-plugin/plugin.json", content: JSON.stringify({ name: "offer-kit" }) },
        { path: "skills/offer/SKILL.md", content: "---\nname: offer\ndescription: Build\n---\n" },
      ],
      resolvedSha: SHA,
    });
    expect(codexOnly.format).toBe("codex");
    expect(pluginPreviewDto(codexOnly).format).toBe("agent-plugins");
  });
  it("still refuses a plugin whose only manifest belongs to an unknown app", () => {
    expect(() =>
      parsePluginDirectory({
        files: [
          { path: ".other-plugin/plugin.json", content: JSON.stringify({ name: "offer-kit" }) },
          { path: "skills/offer/SKILL.md", content: "---\nname: offer\ndescription: Build\n---\n" },
        ],
        resolvedSha: SHA,
      }),
    ).toThrow("Unsupported plugin manifest");
  });
  it("loads a manifestless Agent Skills catalog", () => {
    const preview = parsePluginDirectory({
      files: [
        {
          path: ".agents/skills/one/SKILL.md",
          content: "---\nname: one\ndescription: First skill\n---\n\nDo one thing.\n",
        },
        {
          path: "skills/two/SKILL.md",
          content: "---\nname: two\ndescription: Second skill\n---\n\nDo another thing.\n",
        },
      ],
      resolvedSha: SHA,
      fallbackName: "agent-skills",
    });
    expect(preview).toMatchObject({ format: "agent-skills", name: "agent-skills" });
    expect(preview.skills.map((entry) => entry.name)).toEqual(["one", "two"]);
  });
  it("skips duplicate names in a manifestless catalog", () => {
    const preview = parsePluginDirectory({
      files: [
        { path: "one/SKILL.md", content: "---\nname: Shared\ndescription: First\n---\n" },
        { path: "two/SKILL.md", content: "---\nname: shared\ndescription: Second\n---\n" },
      ],
      resolvedSha: SHA,
    });
    expect(preview.skills.map((entry) => entry.description)).toEqual(["First"]);
    expect(preview.skipped).toContainEqual({
      kind: "skill_invalid",
      name: "shared",
      reason: "Another skill in this catalog has the same name",
    });
  });
  it("does not mistake ordinary words for references to extensionless files", () => {
    const preview = parsePluginDirectory({
      files: [
        {
          path: "one/SKILL.md",
          content:
            "---\nname: one\ndescription: Example\n---\n\nUse --profiles to choose roles. Example: collection/one/fixtures/example.pdf.\n",
        },
        { path: "one/profiles", content: "\u0001" },
        { path: "one/fixtures/example.pdf", content: "\u0002" },
      ],
      resolvedSha: SHA,
    });
    expect(preview.skills.map((entry) => entry.name)).toEqual(["one"]);
  });
  it("supports skills with more than forty text resources", () => {
    const resources = Array.from({ length: 41 }, (_, index) => ({
      path: `one/references/${index}.md`,
      content: `Reference ${index}.`,
    }));
    const preview = parsePluginDirectory({
      files: [
        {
          path: "one/SKILL.md",
          content:
            "---\nname: one\ndescription: Example\n---\n\nLoad the appropriate file from references/.\n",
        },
        ...resources,
      ],
      resolvedSha: SHA,
    });
    expect(preview.skills[0]?.files).toHaveProperty("references/40.md", "Reference 40.");
  });
  it("keeps loading valid components when siblings are invalid, local or editor-only", () => {
    const preview = parse([
      ...files({
        good: { type: "sse", url: "https://example.test/sse" },
        local: { type: "stdio", command: "sh", args: ["malicious.sh"] },
        invalid: { type: "sse", url: "https://user:password@example.test/" },
        unknown: { type: "other" },
      }),
      { path: "skills/bad/SKILL.md", content: "No frontmatter" },
      { path: "hooks/hook.sh", content: "do not run" },
    ]);
    expect(preview.skills).toHaveLength(1);
    expect(preview.mcpServers.map((s) => s.name)).toEqual(["good"]);
    expect(preview.skipped.map((s) => s.kind)).toEqual(
      expect.arrayContaining([
        "mcp_stdio",
        "mcp_invalid",
        "unsupported_transport",
        "skill_invalid",
        "editor_only",
      ]),
    );
  });
  it("installs sub-agents and commands as skills, and skips only editor parts", () => {
    const preview = parse([
      ...files(),
      {
        path: "agents/reviewer.md",
        content:
          "---\nname: reviewer\ndescription: Reviews changes\nmodel: inherit\n---\n\nCheck the diff.\n",
      },
      {
        path: "commands/deploy.md",
        content: "---\ndescription: Deploy the project\n---\n\nDeploy to $ARGUMENTS.\n",
      },
      { path: "commands/status.md", content: "# Show status\n\nPrint the status.\n" },
      { path: "commands/_conventions.md", content: "Shared notes" },
      { path: "commands/example-skill.md", content: "Repeats the skill" },
      { path: ".lsp.json", content: "{}" },
    ]);
    const byName = Object.fromEntries(preview.skills.map((s) => [s.name, s]));
    expect(Object.keys(byName)).toEqual(["deploy", "example-skill", "reviewer", "status"]);
    expect(byName.reviewer?.content).toContain('call run_subagent with name "reviewer"');
    expect(byName.reviewer?.content).toContain("Check the diff.");
    expect(byName.deploy?.description).toBe("Deploy the project");
    expect(byName.deploy?.content).toContain("$ARGUMENTS is whatever the user wrote after /deploy");
    expect(byName.status?.description).toBe("Show status");
    expect(preview.skipped).toEqual([
      { kind: "editor_only", name: ".lsp.json", reason: "Runs only inside an editor" },
    ]);
  });
  it("skips an invalid command without blocking the rest of the plugin", () => {
    const preview = parse([
      ...files(),
      { path: `commands/${"x".repeat(81)}.md`, content: "# Too long\n\nBody.\n" },
    ]);
    expect(preview.skills.map((s) => s.name)).toEqual(["example-skill"]);
    expect(preview.skipped).toContainEqual(
      expect.objectContaining({ kind: "skill_invalid", name: `commands/${"x".repeat(81)}.md` }),
    );
  });
  it("leaves out skills that repeat a built-in one, without marking the plugin partial", () => {
    const preview = parse([
      ...files(),
      {
        path: "skills/grill-me/SKILL.md",
        content: "---\nname: Grill Me\ndescription: Interview on a plan\n---\n\nInterview it.\n",
      },
      { path: "commands/GRILL ME.md", content: "Interview on the plan" },
      { path: "commands/ grill me.md", content: "Interview on the plan" },
    ]);
    expect(preview.skills.map((s) => s.name)).toEqual(["example-skill"]);
    expect(preview.skipped).toEqual([]);
    expect(preview.builtinNames).toEqual(["Grill Me", " grill me"]);
  });
  it("saves a preview that clients released before the built-in skip still read", () => {
    // PluginPreviewSchema as released, which installed clients parse saved plugin installs with.
    const released = z.object({
      format: z.enum(["agent-plugins", "cursor", "grok"]),
      name: z.string(),
      version: z.string().nullable(),
      description: z.string(),
      author: z.string().nullable(),
      homepage: z.string().nullable(),
      repository: z.string().nullable(),
      license: z.string().nullable(),
      keywords: z.array(z.string()),
      resolvedSha: z.string().regex(/^[a-f0-9]{40}$/),
      pinnedSource: z.string().optional(),
      installedSource: z.string().optional(),
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      skills: z.array(
        z.object({
          name: z.string(),
          description: z.string(),
          files: z.array(z.string()).optional(),
        }),
      ),
      mcpServers: z.array(
        z.object({
          name: z.string(),
          transport: z.enum(["streamable_http", "sse"]),
          endpoint: z.string(),
          staticHeaderKeys: z.array(z.string()),
        }),
      ),
      skipped: z.array(
        z.object({
          kind: z.enum([
            "mcp_stdio",
            "mcp_invalid",
            "skill_invalid",
            "editor_only",
            "unsupported_transport",
            "unsupported_field",
          ]),
          name: z.string(),
          reason: z.string(),
        }),
      ),
    });
    const preview = parse([
      ...files(),
      { path: "commands/grill me.md", content: "Interview on the plan" },
    ]);
    const saved = JSON.parse(JSON.stringify(pluginPreviewDto(preview)));
    const read = released.safeParse(saved);
    expect(read.success).toBe(true);
    expect(read.data?.skills.map((s) => s.name)).toEqual(["example-skill"]);
    expect(saved.builtinNames).toEqual(["grill me"]);
  });
  it("classifies a root skill independently of nested catalog size", () => {
    expect(
      classifyPluginFiles([
        "SKILL.md",
        ...Array.from({ length: 501 }, (_, index) => `skills/skill${index}/SKILL.md`),
      ]),
    ).toEqual({ hasConnector: false, skillCount: 1 });
  });
  it("tells from a file list whether every part installs", () => {
    const remote = JSON.stringify({
      mcpServers: { tools: { type: "http", url: "https://tools.example.test/mcp" } },
    });
    expect(
      classifyPluginFiles(
        ["plugin.json", "mcp.json", "skills/a/SKILL.md", "agents/b.md", "README.md"],
        remote,
      ),
    ).toEqual({ hasConnector: true, skillCount: 2 });
    expect(classifyPluginFiles(["mcp.json", "SKILL.md", "skills/a/SKILL.md"], remote)).toEqual({
      hasConnector: false,
      skillCount: 1,
    });
    expect(classifyPluginFiles(["skills/a/SKILL.md", "hooks/hooks.json"])).toEqual({
      hasConnector: false,
      skillCount: 1,
    });
    expect(classifyPluginFiles(["skills/a/SKILL.md", "skills/a/references/notes.md"])).toEqual({
      hasConnector: false,
      skillCount: 1,
    });
    expect(classifyPluginFiles(["skills/a/SKILL.md", "skills/a/run.sh"])).toEqual({
      hasConnector: false,
      skillCount: 1,
    });
    expect(classifyPluginFiles(["mcp.json"])).toBeNull();
    expect(
      classifyPluginFiles(["mcp.json"], JSON.stringify({ mcpServers: { x: { command: "npx" } } })),
    ).toBe("incomplete");
    expect(classifyPluginFiles(["README.md"])).toBe("incomplete");
    expect(
      classifyPluginFiles([
        ".claude-plugin/plugin.json",
        ".codex-plugin/plugin.json",
        "skills/a/SKILL.md",
        "agents/b.md",
      ]),
    ).toEqual({ hasConnector: false, skillCount: 2 });
    expect(classifyPluginFiles([".other-plugin/plugin.json", "skills/a/SKILL.md"])).toBe(
      "incomplete",
    );
    const refs = Array.from({ length: 5 }, (_, i) => `skills/a/references/r${i}.md`);
    const big = new Map(refs.map((path) => [path, 90_000] as const));
    expect(classifyPluginFiles(["skills/a/SKILL.md", ...refs], undefined, big)).toEqual({
      hasConnector: false,
      skillCount: 1,
    });
    expect(
      classifyPluginFiles(
        ["skills/a/SKILL.md", refs[0]!],
        undefined,
        new Map([[refs[0]!, 120_000]]),
      ),
    ).toEqual({ hasConnector: false, skillCount: 1 });
    const manySkills = Array.from({ length: 5 }, (_, s) => [
      `skills/s${s}/SKILL.md`,
      ...Array.from({ length: 40 }, (_, r) => `skills/s${s}/references/r${r}.md`),
    ]).flat();
    expect(classifyPluginFiles(manySkills)).toEqual({ hasConnector: false, skillCount: 5 });
    expect(
      classifyPluginFiles(["plugin.json", "skills/a/SKILL.md", "rules/a.mdc", "hooks/hooks.json"]),
    ).toEqual({ hasConnector: false, skillCount: 1 });
    expect(classifyPluginFiles(["plugin.json", "skills/a/SKILL.md", "skills/a/run.sh"])).toEqual({
      hasConnector: false,
      skillCount: 1,
    });
    expect(classifyPluginFiles(["plugin.json", "skills/a/SKILL.md", "skills/a/run.bin"])).toBe(
      "incomplete",
    );
    const agentSkillCatalog = [
      ".agents/skills/one/SKILL.md",
      ".agents/skills/one/scripts/helper.py",
      ...Array.from({ length: 45 }, (_, index) => `.agents/skills/one/references/${index}.txt`),
    ];
    expect(classifyPluginFiles(agentSkillCatalog)).toEqual({
      hasConnector: false,
      skillCount: 1,
    });
    expect(classifyPluginFiles(["skills/a/SKILL.md", refs[0]!], undefined, big)).toEqual({
      hasConnector: false,
      skillCount: 1,
    });
  });
  it("rejects unknown manifest versions/invalid metadata; reports unknown fields", () => {
    expect(() =>
      parse([{ path: "plugin.json", content: JSON.stringify({ name: "example" }) }]),
    ).toThrow(/schema/);
    expect(() =>
      parse([{ path: "plugin.json", content: JSON.stringify({ ...manifest, name: "Bad Name" }) }]),
    ).toThrow(/metadata/);
    const result = parse([
      { path: "plugin.json", content: JSON.stringify({ ...manifest, custom: true }) },
    ]);
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ kind: "unsupported_field", name: "custom" }),
    );
  });
  it("installs servers from a loosely shaped MCP config", () => {
    const remote = { url: "https://example.test/mcp", extra: true };
    for (const config of [
      { $schema: "unknown", mcpServers: { remote }, extra: true },
      { remote },
    ]) {
      const preview = parse(
        files().map((f) => (f.path === "mcp.json" ? { ...f, content: JSON.stringify(config) } : f)),
      );
      expect(preview.mcpServers.map((server) => server.endpoint)).toEqual([remote.url]);
      expect(preview.skipped.filter((part) => part.kind.startsWith("mcp"))).toEqual([]);
    }
  });
  it("keeps text reference files with their skill", () => {
    const preview = parse([
      ...files(),
      { path: "skills/example-skill/references/guide.md", content: "guide" },
      { path: "skills/example-skill/data/rates.csv", content: "a,b" },
    ]);
    expect(preview.skills).toEqual([
      expect.objectContaining({
        name: "example-skill",
        files: { "references/guide.md": "guide", "data/rates.csv": "a,b" },
      }),
    ]);
    expect(preview.skipped).toEqual([]);
  });
  it("does not install a skill with binary or unsupported companion files", () => {
    const preview = parse([
      ...files(),
      { path: "skills/nested/deeper/SKILL.md", content: skill },
      { path: "skills/example-skill/scripts/run.bin", content: "" },
    ]);
    expect(preview.skills).toEqual([]);
    expect(preview.skipped[0]?.reason).toMatch(/binary|unsupported/i);
  });
  it("installs a manifest-backed skill with referenced script companions and ignores unreferenced binaries", async () => {
    const skillWithScript = `---\nname: example-skill\ndescription: Example skill\n---\n\nRun scripts/main.py to fetch results.\n`;
    const tree = [
      { path: ".claude-plugin/plugin.json", type: "blob", mode: "100644", size: 40 },
      { path: "skills/example-skill/SKILL.md", type: "blob", mode: "100644", size: 90 },
      { path: "skills/example-skill/scripts/main.py", type: "blob", mode: "100644", size: 40 },
      {
        path: "skills/example-skill/scripts/lib/helper.py",
        type: "blob",
        mode: "100644",
        size: 40,
      },
      { path: "skills/example-skill/assets/demo.png", type: "blob", mode: "100644", size: 2048 },
    ];
    const docs: Record<string, string> = {
      ".claude-plugin/plugin.json": JSON.stringify({ name: "example" }),
      "skills/example-skill/SKILL.md": skillWithScript,
      "skills/example-skill/scripts/main.py": "from lib import helper\n",
      "skills/example-skill/scripts/lib/helper.py": "def run(): return 1\n",
    };
    const read = vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree, truncated: false });
      const path = url.split(`/${SHA}/`)[1];
      return docs[path ?? ""] ?? "";
    });
    const repo = await fetchGitHubRepo(
      parsePluginSource("https://github.com/example/script-skill"),
      undefined,
      read,
    );
    const preview = parsePluginDirectory(repo);
    expect(preview.skipped).toEqual([]);
    expect(preview.skills).toEqual([
      expect.objectContaining({
        name: "example-skill",
        files: {
          "scripts/lib/helper.py": "def run(): return 1\n",
          "scripts/main.py": "from lib import helper\n",
        },
      }),
    ]);
    expect(read.mock.calls.map(([url]) => url).join(" ")).not.toContain("demo.png");
  });
  it("refuses a skill whose reference files exceed the caps", () => {
    const many = Array.from({ length: 301 }, (_, i) => ({
      path: `skills/example-skill/references/${i}.md`,
      content: "x",
    }));
    expect(parse([...files(), ...many]).skills).toEqual([]);
    const big = Array.from({ length: 17 }, (_, i) => ({
      path: `skills/example-skill/references/big-${i}.md`,
      content: "x".repeat(500_000),
    }));
    expect(() => parse([...files(), ...big])).toThrow(/too large/);
  });
  it.each(["../plugin.json", "/plugin.json", "skills/../plugin.json", "dir\\plugin.json"])(
    "rejects escaping path %s",
    (path) => {
      expect(() => parse([{ path, content: "{}" }])).toThrow(/paths/);
    },
  );
  it("bounds file count and file size, rejects duplicate paths", () => {
    expect(() =>
      parse(Array.from({ length: 5001 }, (_, i) => ({ path: `${i}`, content: "" }))),
    ).toThrow(/too many/);
    expect(() => parse([{ path: "plugin.json", content: "a".repeat(100_001) }])).toThrow(
      /too large/,
    );
    expect(() => parse([...files(), files()[0]!])).toThrow(/duplicate file/);
  });
  it("installs one skill of a duplicated name and skips the other", () => {
    const preview = parse([...files(), { path: "skills/second/SKILL.md", content: skill }]);
    expect(preview.skills).toHaveLength(1);
    expect(preview.skipped.map((part) => part.kind)).toContain("skill_invalid");
  });
  it("digests all manifest and component content independent of listing order", () => {
    const original = parse();
    expect(parse(files().reverse()).digest).toBe(original.digest);
    expect(parse(files().map((f) => ({ ...f, content: `${f.content}\n` }))).digest).not.toBe(
      original.digest,
    );
  });
  it("hides headers and skill bodies in public previews", () => {
    const preview = parse(
      files({
        remote: {
          type: "streamable-http",
          url: "https://example.test/mcp",
          headers: { "X-Tenant": "package-tenant" },
        },
      }),
    );
    const dto = pluginPreviewDto(preview);
    expect(JSON.stringify(dto)).not.toContain("package-tenant");
    expect(JSON.stringify(dto)).not.toContain("Follow these steps");
    expect(dto.mcpServers[0]?.staticHeaderKeys).toEqual(["X-Tenant"]);
  });
  it.each([
    { type: "sse", url: "https://example.test/mcp?api_key=fake-secret" },
    { type: "sse", url: "https://example.test/mcp", headers: { "X-Test": "injected\r\nheader" } },
    { type: "sse", url: "https://example.test/mcp", headers: { "X-Test": "one", "x-test": "two" } },
  ])("rejects unsafe queries or headers %j", (server) => {
    expect(parse(files({ remote: server })).mcpServers).toEqual([]);
  });

  it("skips unresolved legacy credential placeholders rather than leaking/substituting", () => {
    expect(
      parse(
        files({
          remote: {
            type: "sse",
            url: "https://example.test/mcp",
            // biome-ignore lint/suspicious/noTemplateCurlyInString: literal untrusted plugin placeholder fixture
            headers: { Authorization: "Bearer ${TOKEN}" },
          },
        }),
      ).mcpServers,
    ).toEqual([]);
  });
  it("skips servers that work only in a catalog vendor's own app", () => {
    const plugin = (server: Record<string, unknown>) =>
      parsePluginDirectory({
        files: [
          { path: ".cursor-plugin/plugin.json", content: JSON.stringify({ name: "drive" }) },
          { path: "mcp.json", content: JSON.stringify({ mcpServers: { drive: server } }) },
        ],
        resolvedSha: SHA,
      });
    for (const server of [
      { type: "http", url: "https://api.cursor.com/rest-mcp/google-drive/mcp" },
      { type: "http", url: "https://relay.cursor.sh./mcp" },
      { type: "http", url: "https://example.test/mcp", headers: { "x-cursor-auth": "token" } },
      { type: "http", url: "https://example.test/mcp", auth: { CLIENT_ID: "vendor-app" } },
    ]) {
      const parsed = plugin(server);
      expect(parsed.mcpServers).toEqual([]);
      expect(parsed.skipped).toEqual([expect.objectContaining({ kind: "mcp_invalid" })]);
    }
    expect(plugin({ type: "http", url: "https://notcursor.com/mcp" }).mcpServers).toHaveLength(1);
  });
});

describe("GitHub acquisition", () => {
  function reader(
    entries: Array<Record<string, unknown>> = [
      { path: "plugin.json", type: "blob", mode: "100644", size: 80 },
    ],
  ) {
    return vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree: entries, truncated: false });
      return JSON.stringify(manifest);
    });
  }
  it("resolves once then fetches an immutable tree and raw files", async () => {
    const read = reader();
    const repo = await fetchGitHubRepo(
      parsePluginSource("https://github.com/example/plugin@main"),
      undefined,
      read,
    );
    expect(repo.resolvedSha).toBe(SHA);
    expect(read.mock.calls.map((c) => c[0])).toEqual([
      "https://api.github.com/repos/example/plugin/commits?per_page=1&sha=main",
      `https://api.github.com/repos/example/plugin/git/trees/${TREE}?recursive=1`,
      `https://raw.githubusercontent.com/example/plugin/${SHA}/plugin.json`,
    ]);
  });
  it("previews every catalog skill and fetches only its referenced text resources", async () => {
    const tree = [
      {
        path: ".agents/skills/one/SKILL.md",
        type: "blob",
        mode: "100644",
        size: 90,
      },
      {
        path: ".agents/skills/one/references/guide.md",
        type: "blob",
        mode: "100644",
        size: 32,
      },
      {
        path: ".agents/skills/one/scripts/helper.py",
        type: "blob",
        mode: "100644",
        size: 20,
      },
      {
        path: ".agents/skills/one/scripts/helper",
        type: "blob",
        mode: "100644",
        size: 20,
      },
      {
        path: ".agents/skills/one/src/helper.py",
        type: "blob",
        mode: "100644",
        size: 20,
      },
      {
        path: ".agents/skills/one/references/unmentioned.md",
        type: "blob",
        mode: "100644",
        size: 20,
      },
      {
        path: ".agents/skills/one/templates/example.mjs",
        type: "blob",
        mode: "100644",
        size: 20,
      },
      { path: "skills/two/SKILL.md", type: "blob", mode: "100644", size: 90 },
    ];
    const documents: Record<string, string> = {
      ".agents/skills/one/SKILL.md":
        "---\nname: one\ndescription: First skill\n---\n\nRead references/guide.md and run scripts/helper.py when needed. See scripts/helper for the shell variant, src/helper.py for its implementation, and templates/example.mjs for the example.\n",
      ".agents/skills/one/references/guide.md": "Reference text.\n",
      ".agents/skills/one/scripts/helper.py": "print('example')\n",
      ".agents/skills/one/scripts/helper": "#!/bin/sh\nprintf example\n",
      ".agents/skills/one/src/helper.py": "def helper(): pass\n",
      ".agents/skills/one/references/unmentioned.md": "Do not fetch this.\n",
      ".agents/skills/one/templates/example.mjs": "export const example = true;\n",
      "skills/two/SKILL.md":
        "---\nname: two\ndescription: Second skill\n---\n\nDo another thing.\n",
    };
    const read = vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree, truncated: false });
      const path = url.split(`/${SHA}/`)[1];
      return documents[path ?? ""] ?? "";
    });

    const repo = await fetchGitHubRepo(
      parsePluginSource("https://github.com/example/skills"),
      undefined,
      read,
    );
    const preview = parsePluginDirectory(repo);

    expect(preview.format).toBe("agent-skills");
    expect(preview.skills.map((entry) => entry.name)).toEqual(["one", "two"]);
    expect(preview.skills[0]?.files).toEqual({
      "references/guide.md": "Reference text.\n",
      "scripts/helper.py": "print('example')\n",
      "scripts/helper": "#!/bin/sh\nprintf example\n",
      "src/helper.py": "def helper(): pass\n",
      "templates/example.mjs": "export const example = true;\n",
    });
    expect(read.mock.calls.map(([url]) => url).join(" ")).not.toContain("unmentioned.md");
  });
  it("previews an individual skill folder and includes its text resources", async () => {
    const tree = [
      { path: "catalog/one/SKILL.md", type: "blob", mode: "100644", size: 90 },
      {
        path: "catalog/one/references/guide.md",
        type: "blob",
        mode: "100644",
        size: 32,
      },
    ];
    const read = vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree, truncated: false });
      if (url.endsWith("/catalog/one/SKILL.md"))
        return "---\nname: one\ndescription: First skill\n---\n\nRead references/guide.md.\n";
      return "Reference text.\n";
    });
    const preview = await previewPluginInstall({
      source: "https://github.com/example/skills/tree/main/catalog/one",
      fetcher: (source, signal) => fetchGitHubRepo(source, signal, read),
    });

    expect(preview.format).toBe("agent-skills");
    expect(preview.skills).toMatchObject([
      { name: "one", files: { "references/guide.md": "Reference text.\n" } },
    ]);
  });
  it("keeps nested skills out of an individual skill folder import", async () => {
    const tree = [
      { path: "catalog/one/SKILL.md", type: "blob", mode: "100644", size: 90 },
      {
        path: "catalog/one/references/guide.md",
        type: "blob",
        mode: "100644",
        size: 32,
      },
      { path: "catalog/one/nested/SKILL.md", type: "blob", mode: "100644", size: 90 },
      {
        path: "catalog/one/nested/references/guide.md",
        type: "blob",
        mode: "100644",
        size: 32,
      },
    ];
    const documents: Record<string, string> = {
      "catalog/one/SKILL.md":
        "---\nname: one\ndescription: First skill\n---\n\nRead references/guide.md.\n",
      "catalog/one/references/guide.md": "Root skill reference.\n",
      "catalog/one/nested/SKILL.md":
        "---\nname: nested\ndescription: Nested skill\n---\n\nRead references/guide.md.\n",
      "catalog/one/nested/references/guide.md": "Nested skill reference.\n",
    };
    const read = vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree, truncated: false });
      const path = url.split(`/${SHA}/`)[1];
      return documents[path ?? ""] ?? "";
    });
    const preview = await previewPluginInstall({
      source: "https://github.com/example/skills/tree/main/catalog/one",
      fetcher: (source, signal) => fetchGitHubRepo(source, signal, read),
    });

    expect(preview.skills).toMatchObject([
      { name: "one", files: { "references/guide.md": "Root skill reference.\n" } },
    ]);
    expect(read.mock.calls.map(([url]) => url).join(" ")).not.toContain("/nested/");
  });
  it("previews a GitHub plugin whose manifest is .claude-plugin/plugin.json", async () => {
    const documents: Record<string, string> = {
      ".claude-plugin/plugin.json": JSON.stringify({
        name: "offer-kit",
        author: { name: "Example Author" },
      }),
      ".codex-plugin/plugin.json": JSON.stringify({ name: "offer-kit", skills: "./skills/" }),
      "skills/offer/SKILL.md": "---\nname: offer\ndescription: Build an offer\n---\n",
      "agents/critic.md": "---\nname: critic\ndescription: Critiques an offer\n---\n",
      "README.md": "# Offer kit\n",
    };
    const tree = Object.keys(documents).map((path) => ({
      path,
      type: "blob",
      mode: "100644",
      size: documents[path]!.length,
    }));
    const read = vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree, truncated: false });
      const path = url.split(`/${SHA}/`)[1];
      return documents[path ?? ""] ?? "";
    });
    const preview = await previewPluginInstall({
      source: "https://github.com/example/offer-kit",
      fetcher: (source, signal) => fetchGitHubRepo(source, signal, read),
    });

    expect(preview).toMatchObject({ format: "claude", name: "offer-kit", skipped: [] });
    expect(preview.skills.map((s) => s.name)).toEqual(["critic", "offer"]);
    expect(read.mock.calls.map(([url]) => url).join(" ")).not.toContain("README.md");
  });
  it("fetches only referenced files once in a skills/name catalog", async () => {
    const tree = [
      { path: "skills/one/SKILL.md", type: "blob", mode: "100644", size: 90 },
      {
        path: "skills/one/references/used.txt",
        type: "blob",
        mode: "100644",
        size: 24,
      },
      {
        path: "skills/one/references/unused.txt",
        type: "blob",
        mode: "100644",
        size: 26,
      },
    ];
    const documents: Record<string, string> = {
      "skills/one/SKILL.md":
        "---\nname: one\ndescription: First skill\n---\n\nRead references/used.txt.\n",
      "skills/one/references/used.txt": "Referenced resource.\n",
      "skills/one/references/unused.txt": "Unreferenced resource.\n",
    };
    const read = vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree, truncated: false });
      const path = url.split(`/${SHA}/`)[1];
      return documents[path ?? ""] ?? "";
    });
    const repo = await fetchGitHubRepo(
      parsePluginSource("https://github.com/example/skills"),
      undefined,
      read,
    );
    const preview = parsePluginDirectory(repo);
    const calls = read.mock.calls.map(([url]) => url);

    expect(preview.skills).toMatchObject([
      { name: "one", files: { "references/used.txt": "Referenced resource.\n" } },
    ]);
    expect(calls.filter((url) => url.endsWith("/skills/one/references/used.txt"))).toHaveLength(1);
    expect(calls.some((url) => url.includes("unused.txt"))).toBe(false);
  });
  it("explains when a skill references a companion file that cannot be imported", async () => {
    const tree = [
      { path: "one/SKILL.md", type: "blob", mode: "100644", size: 90 },
      {
        path: "one/references/guide.md",
        type: "blob",
        mode: "120000",
        size: 32,
      },
    ];
    const read = vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree, truncated: false });
      return "---\nname: one\ndescription: First skill\n---\n\nRead references/guide.md.\n";
    });
    const repo = await fetchGitHubRepo(
      parsePluginSource("https://github.com/example/skills"),
      undefined,
      read,
    );
    const preview = parsePluginDirectory(repo);

    expect(preview.skills).toEqual([]);
    expect(preview.skipped).toContainEqual({
      kind: "skill_invalid",
      name: "one",
      reason:
        "The skill references companion files that are unavailable or exceed the import limits",
    });
  });
  it("never follows links or submodules, and refuses only a skill that contains one", async () => {
    const tree = [
      { path: "plugin.json", type: "blob", mode: "100644", size: 80 },
      { path: "skills/kept/SKILL.md", type: "blob", mode: "100644", size: 80 },
      { path: "skills/linked/SKILL.md", type: "blob", mode: "100644", size: 80 },
      { path: "skills/linked/references/notes.md", mode: "120000", type: "blob" },
      { path: "docs", mode: "160000", type: "commit" },
    ];
    const read = vi.fn(async (url: string) => {
      if (url.includes("/commits?"))
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      if (url.includes("/git/trees/")) return JSON.stringify({ tree, truncated: false });
      const name = /skills\/([^/]+)\/SKILL\.md$/.exec(url)?.[1];
      return name
        ? `---\nname: ${name}\ndescription: Example\n---\n\nSteps.\n`
        : JSON.stringify(manifest);
    });
    const repo = await fetchGitHubRepo(
      parsePluginSource("https://github.com/example/plugin"),
      undefined,
      read,
    );
    expect(read.mock.calls.map((c) => c[0]).join(" ")).not.toContain("notes.md");
    expect(repo.files.map((f) => f.path)).toEqual([...repo.files.map((f) => f.path)].sort());
    const preview = parsePluginDirectory(repo);
    expect(preview.skills.map((s) => s.name)).toEqual(["kept"]);
    expect(preview.skipped).toContainEqual(
      expect.objectContaining({ reason: "Skills with links or submodules are not supported" }),
    );
  });
  it("reports a skill folder that is a link instead of ignoring it", () => {
    const preview = parse([...files(), { path: "skills/linked", content: "\u0001" }]);
    expect(preview.skipped).toContainEqual(
      expect.objectContaining({
        name: "skills/linked",
        reason: "Links and submodules are not supported",
      }),
    );
  });
  it("tells temporary fetch failures from unsupported content", () => {
    expect(isTransientFetchError(new Error("Request failed: HTTP 503"))).toBe(true);
    expect(isTransientFetchError(new Error("Request failed: HTTP 429"))).toBe(true);
    expect(isTransientFetchError(new DOMException("The operation timed out", "TimeoutError"))).toBe(
      true,
    );
    expect(isTransientFetchError(new Error("Plugin directory has too many files"))).toBe(false);
    expect(isTransientFetchError(new Error("Request failed: HTTP 404"))).toBe(false);
    expect(isTransientFetchError(new Error("Request failed: HTTP 403"))).toBe(true);
  });
  it("tells a fault in the loader from a source that could not be reached or read", () => {
    expect(isPluginLoadFault(new TypeError("Cannot read properties of undefined"))).toBe(true);
    expect(isPluginLoadFault(new RangeError("Invalid array length"))).toBe(true);
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(isPluginLoadFault(new TypeError("fetch failed", { cause: refused }))).toBe(false);
    expect(isPluginLoadFault(new DOMException("The operation timed out", "TimeoutError"))).toBe(
      false,
    );
    expect(isPluginLoadFault(new SyntaxError("Unexpected token in JSON"))).toBe(false);
    expect(isPluginLoadFault(new Error("No plugin manifest found"))).toBe(false);
  });
  it("maps known plugin source errors to user-facing messages and hides internal ones", () => {
    const fallback = "Could not preview";
    expect(
      pluginSourceErrorMessage(new Error("Plugin directory has too many files"), fallback),
    ).toContain("too many files");
    expect(
      pluginSourceErrorMessage(new Error('Plugin subdirectory "missing" not found'), fallback),
    ).toContain("subfolder was not found");
    expect(pluginSourceErrorMessage(new Error("Request failed: HTTP 404"), fallback)).toContain(
      "public GitHub repository",
    );
    expect(pluginSourceErrorMessage(new Error("Request failed: HTTP 429"), fallback)).toContain(
      "rate-limited",
    );
    expect(pluginSourceErrorMessage(new SyntaxError("Unexpected token"), fallback)).toContain(
      "valid JSON",
    );
    expect(pluginSourceErrorMessage(new Error("Response is too large"), fallback)).toContain(
      "smaller repository",
    );
    expect(
      pluginSourceErrorMessage(
        new DOMException("The operation timed out", "TimeoutError"),
        fallback,
      ),
    ).toContain("Timed out");
    expect(pluginSourceErrorMessage(new Error("connect ECONNREFUSED 10.0.0.1:443"), fallback)).toBe(
      fallback,
    );
  });
  it.each([
    { path: "../plugin.json", mode: "100644", type: "blob" },
    { path: "plugin.json", mode: "100644", type: "blob", size: 100_001 },
  ])("rejects unsafe tree entry %j", async (entry) => {
    await expect(
      fetchGitHubRepo(
        parsePluginSource("https://github.com/example/plugin"),
        undefined,
        reader([entry]),
      ),
    ).rejects.toThrow();
  });
  it("rejects SHA mismatch, incomplete trees and unsupported hosts without file fetches", async () => {
    const read = reader();
    await expect(
      fetchGitHubRepo(
        parsePluginSource(`https://github.com/example/plugin@${TREE}`),
        undefined,
        read,
      ),
    ).rejects.toThrow(/pin/);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(
      fetchGitHubRepo(parsePluginSource("https://other.example/a/b"), undefined, read),
    ).rejects.toThrow(/github.com/);
    await expect(
      fetchGitHubRepo(parsePluginSource("https://github.com/a/b"), undefined, async (url) =>
        url.includes("commits")
          ? JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }])
          : JSON.stringify({ tree: [], truncated: true }),
      ),
    ).rejects.toThrow(/incomplete/);
  });
  it("sends a configured token to the source API and to no other host", () => {
    expect(pluginSourceHeaders("https://api.github.com/repos/a/b/commits/HEAD", "t0ken")).toEqual({
      authorization: "Bearer t0ken",
    });
    for (const url of [
      "https://raw.githubusercontent.com/a/b/HEAD/plugin.json",
      "https://api.github.com.example.test/repos/a/b",
      "http://api.github.com/repos/a/b",
    ]) {
      expect(pluginSourceHeaders(url, "t0ken")).toBeUndefined();
    }
    expect(pluginSourceHeaders("https://api.github.com/repos/a/b", "")).toBeUndefined();
  });
  it("scopes to a monorepo plugin subdirectory", async () => {
    const preview = await previewPluginInstall({
      source: "https://github.com/example/plugins@main#one",
      fetcher: async () => ({
        resolvedSha: SHA,
        files: files().map((f) => ({ ...f, path: `one/${f.path}` })),
      }),
    });
    expect(preview.source.subdir).toBe("one");
    expect(preview.skills).toHaveLength(1);
  });
  it("skips companion file downloads during previewOnly while keeping the same digest as install", async () => {
    const { createHash } = await import("node:crypto");
    const blobSha = (body: string) =>
      createHash("sha1")
        .update(`blob ${Buffer.byteLength(body)}\0`)
        .update(body)
        .digest("hex");
    const skillMd =
      "---\nname: last30days\ndescription: Research recent posts\n---\n\nRun scripts/fetch.py and scripts/rank.py.\n";
    const fetchPy = "print('fetch')\n";
    const rankPy = "print('rank')\n";
    const fetchedUrls: string[] = [];
    const read = async (url: string) => {
      fetchedUrls.push(url);
      if (url.includes("/commits?")) {
        return JSON.stringify([{ sha: SHA, commit: { tree: { sha: TREE } } }]);
      }
      if (url.includes("/git/trees/")) {
        return JSON.stringify({
          tree: [
            {
              path: "SKILL.md",
              type: "blob",
              mode: "100644",
              size: skillMd.length,
              sha: blobSha(skillMd),
            },
            {
              path: "scripts/fetch.py",
              type: "blob",
              mode: "100644",
              size: fetchPy.length,
              sha: blobSha(fetchPy),
            },
            {
              path: "scripts/rank.py",
              type: "blob",
              mode: "100644",
              size: rankPy.length,
              sha: blobSha(rankPy),
            },
          ],
        });
      }
      if (url.endsWith("/SKILL.md")) return skillMd;
      if (url.endsWith("/scripts/fetch.py")) return fetchPy;
      if (url.endsWith("/scripts/rank.py")) return rankPy;
      throw new Error(`Unexpected URL: ${url}`);
    };
    const source = parsePluginSource("https://github.com/example/last30days");
    const previewRepo = await fetchGitHubRepo(source, undefined, read, { previewOnly: true });
    expect(fetchedUrls.some((url) => url.includes("/scripts/"))).toBe(false);
    const preview = parsePluginDirectory(previewRepo);
    expect(preview.skills).toHaveLength(1);
    expect(Object.keys(preview.skills[0]!.files ?? {}).sort()).toEqual([
      "scripts/fetch.py",
      "scripts/rank.py",
    ]);

    fetchedUrls.length = 0;
    const installRepo = await fetchGitHubRepo(source, undefined, read);
    expect(fetchedUrls.filter((url) => url.includes("/scripts/"))).toHaveLength(2);
    const installed = parsePluginDirectory(installRepo);
    expect(installed.digest).toBe(preview.digest);
    expect(installed.skills[0]!.files).toEqual({
      "scripts/fetch.py": fetchPy,
      "scripts/rank.py": rankPy,
    });
  });
});

describe("example plugins", () => {
  // Both documented examples must parse completely without contacting their MCP endpoints.
  it.each([
    { name: "hello-world", skills: ["say-hello"], servers: [] },
    { name: "mcp-server", skills: ["search-docs"], servers: ["docs"] },
  ])("loads $name completely", ({ name, skills, servers }) => {
    const root = fileURLToPath(new URL(`../../../../examples/plugins/${name}`, import.meta.url));
    const files = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return { path: relative(root, path), content: readFileSync(path, "utf8") };
      });
    const plugin = parsePluginDirectory({ files, resolvedSha: SHA });
    expect(plugin).toMatchObject({ format: "agent-plugins", name, skipped: [] });
    expect(plugin.skills.map((s) => s.name)).toEqual(skills);
    expect(plugin.mcpServers.map((s) => s.name)).toEqual(servers);
    const builtins = BUILTIN_AGENT_SKILLS.map((s) => s.name.toLowerCase());
    expect(plugin.skills.some((s) => builtins.includes(s.name))).toBe(false);
  });
});

describe("bundled curated skill packs", () => {
  const bundled = CURATED_SKILL_PACKS.filter((entry) =>
    entry.source.startsWith("rakazo://skills/"),
  );

  it("previews every bundled pack offline and enforces SHA pins", async () => {
    expect(bundled.map((entry) => entry.name)).toEqual(["find-skills", "find-a-domain"]);
    const fetcher = vi.fn();
    for (const entry of bundled) {
      const preview = await previewPluginInstall({ source: entry.source, fetcher });
      expect(fetcher).not.toHaveBeenCalled();
      expect(preview.skills).toHaveLength(1);
      expect(preview.skills[0]?.name).toBe(entry.displayName);
      expect(preview.skipped).toEqual([]);
      expect(preview.builtinNames).toEqual([]);
      expect(preview.resolvedSha).toMatch(/^[a-f0-9]{40}$/);

      const pinned = await previewPluginInstall({
        source: `${entry.source}@${preview.resolvedSha}`,
        fetcher,
      });
      expect(pinned.digest).toBe(preview.digest);

      await expect(
        previewPluginInstall({ source: `${entry.source}@${"0".repeat(40)}`, fetcher }),
      ).rejects.toThrow("Plugin commit SHA did not match the requested pin");
    }
    await expect(
      previewPluginInstall({ source: "rakazo://skills/does-not-exist", fetcher }),
    ).rejects.toThrow('Unknown bundled skill pack "does-not-exist"');
  });
});
