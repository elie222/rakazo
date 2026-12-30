import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Bot, ExportManifest, MemoryDocument, Routine } from "@rakazo/contracts";
import { BOT_INSTRUCTIONS_MAX_LENGTH } from "@rakazo/contracts";
import { AGENT_IMPORT_ARCHIVE_LIMITS, openExportArchive } from "@rakazo/core";
import {
  activeBotId,
  captureScreenshot,
  clickAndWaitForRpc,
  completeOnboarding,
  openIntegrationsAdd,
  rpc,
  signup,
} from "../helpers/helpers";

const skill = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps.\n`;

function writeFolder(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
}

/** A synthetic OpenClaw workspace, written at run time so the repo holds no agent files. */
const workspaceFiles: Record<string, string> = {
  "SOUL.md": "Calm and direct.\n",
  "AGENTS.md": "Check the calendar before suggesting a time.\n",
  "IDENTITY.md": "- **Name:** Pebble\n- **Vibe:** calm and practical\n- **Emoji:** 🪨\n",
  "MEMORY.md": "The garden project starts in spring.\n",
  "USER.md": "Prefers metric units.\n",
  "TOOLS.md": "Local tool notes.\n",
  "skills/weekly-review/SKILL.md": skill("weekly-review", "Review the week"),
  "notes.txt": "Not Markdown.\n",
};

const homeFiles: Record<string, string> = {
  "openclaw.json": `{
  // JSON5, as OpenClaw writes it
  agents: { defaults: { model: { primary: "deepseek/deepseek-flash" } } },
  gateway: { auth: { token: "placeholder-gateway-token" } },
  channels: { telegram: { botToken: "placeholder-channel-token" } },
  mcp: {
    servers: {
      docs: {
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer placeholder-header-token" },
      },
      files: { command: "npx", args: ["-y", "example-files-server"] },
    },
  },
}
`,
  ".env": [
    "# OpenClaw environment",
    "TERMINAL_TIMEOUT=60",
    "TELEGRAM_BOT_TOKEN=placeholder-telegram",
    "DEEPSEEK_API_KEY=placeholder-deepseek-key",
  ].join("\n"),
  "workspace/skills/cleanup/SKILL.md":
    "---\nname: cleanup\ndescription: Clean the build\n---\n\n```bash\nrm -rf build\n```\n",
  "openclaw.json.bak": '{ "gateway": { "auth": { "token": "placeholder-backup-token" } } }\n',
  "credentials/notes.md": "EXAMPLE_KEY=placeholder\n",
  "workspace/SOUL.md": "Home soul.\n",
  "workspace/MEMORY.md": "Home memory.\n",
  "workspace-other/SOUL.md": "Other agent.\n",
  "skills/inbox-triage/SKILL.md": skill("inbox-triage", "Sort the inbox"),
};

const document = [
  "Here is the document.",
  "",
  "````markdown",
  "# Name",
  "Atlas",
  "",
  "# Instructions",
  "Be concise.",
  "",
  "# Memory",
  "Works remotely.",
  "",
  "## About me",
  "Lives near the coast.",
  "",
  "# Skills",
  "## trip-planner",
  "Plan a trip",
  "1. Ask for dates.",
  "````",
].join("\n");

async function openImport(page: Page) {
  await page.goto("/app?settings=general");
  await page.getByTestId("agent-import-open").click();
  const panel = page.getByTestId("agent-import");
  await expect(panel.getByTestId("agent-import-choose")).toBeVisible();
  return panel;
}

/** Opens a row of the preview; a row with nothing left to tick starts closed. */
async function expandRow(preview: Locator, testId: string) {
  const trigger = preview.getByTestId(testId).getByRole("heading").first().getByRole("button");
  // Retried: a row above that is still opening can move this one from under the click.
  await expect(async () => {
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true", { timeout: 1000 });
  }).toPass();
}

function origin(panel: Locator, name: string) {
  return panel.getByTestId("agent-import-choose").getByRole("button", { name, exact: true });
}

test("imports an OpenClaw folder and another assistant's document as new bots", async ({
  page,
  context,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `agent-import-${stamp}@rakazo.test`, "password12", "Import User");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  // The create menu offers it beside New bot, as Settings does.
  await page.getByTestId("create-menu-trigger").click();
  await page.getByTestId("bot-create-picker").getByTestId("create-import-agent").click();
  const importPanel = page.getByTestId("agent-import");
  await expect(importPanel.getByTestId("agent-import-choose")).toBeVisible();
  await importPanel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(importPanel).toHaveCount(0);

  const panel = await openImport(page);
  // One step at a time: only where the agent comes from, with no Back on the first step.
  await expect(panel.getByRole("button")).toHaveCount(6);
  for (const name of ["OpenClaw", "Hermes", "Grok Bot", "Rakazo", "Another assistant"]) {
    await expect(origin(panel, name)).toBeVisible();
  }
  await captureScreenshot(page, testInfo, "agent-import-choose");

  await origin(panel, "Another assistant").click();
  const another = panel.getByTestId("agent-import-another");
  await expect(another.getByRole("button")).toHaveCount(3);
  for (const name of ["Copy prompt", "Choose file", "Continue"]) {
    await expect(another.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await expect(another.getByTestId("agent-import-prompt")).toContainText("# Skills");
  await captureScreenshot(page, testInfo, "agent-import-prompt");
  await another.getByRole("textbox", { name: "Paste the reply" }).fill("Just chatting.");
  await another.getByRole("button", { name: "Continue" }).click();
  await expect(panel.getByRole("alert")).toHaveText("No OpenClaw, Hermes or agent document found.");
  await captureScreenshot(page, testInfo, "agent-import-error");
  await panel.getByRole("button", { name: "Back", exact: true }).click();
  await origin(panel, "OpenClaw").click();
  await expect(panel.getByTestId("agent-import-files").getByRole("button")).toHaveText([
    "Choose folder",
    "Choose backup",
  ]);
  await captureScreenshot(page, testInfo, "agent-import-files");

  const home = testInfo.outputPath("openclaw-home");
  writeFolder(home, homeFiles);
  const homeRequest = page.waitForRequest((request) =>
    request.url().includes("/rpc/bots/importPreview"),
  );
  await panel.getByTestId("agent-import-folder").setInputFiles(home);
  const homeBody = (await homeRequest).postData() ?? "";
  const sent = (JSON.parse(homeBody) as { json: { files: { path: string }[] } }).json;
  expect(sent.files.map((file) => file.path).sort()).toEqual([
    "openclaw-home/openclaw.json",
    "openclaw-home/skills/inbox-triage/SKILL.md",
    "openclaw-home/workspace/MEMORY.md",
    "openclaw-home/workspace/SOUL.md",
    "openclaw-home/workspace/skills/cleanup/SKILL.md",
  ]);
  // Without the opt-in, no credential value leaves the browser.
  expect(homeBody).not.toContain("placeholder-");
  const homePreview = panel.getByTestId("agent-import-preview");
  for (const [section, names] of [
    ["agent-import-instructions", ["SOUL.md"]],
    ["agent-import-memory", ["MEMORY.md"]],
    ["agent-import-skills", ["cleanup", "inbox-triage"]],
  ] as const) {
    await expandRow(homePreview, section);
    const boxes = homePreview.getByTestId(section).getByRole("checkbox");
    await expect(boxes).toHaveCount(names.length);
    for (const [index, name] of names.entries()) {
      await expect(boxes.nth(index)).toHaveAccessibleName(name);
    }
  }
  const skills = homePreview.getByTestId("agent-import-skills");
  // Everything starts ticked but a skill that carries code.
  await expect(skills.getByRole("checkbox", { name: "cleanup" })).not.toBeChecked();
  await expect(skills.getByRole("checkbox", { name: "inbox-triage" })).toBeChecked();
  await expect(skills.getByText("Contains code to run", { exact: true })).toBeVisible();
  // A ready item needs no label: the checkbox says enough.
  await expect(homePreview.getByText("Ready", { exact: true })).toHaveCount(0);
  const mcp = homePreview.getByTestId("agent-import-mcp");
  await expandRow(homePreview, "agent-import-mcp");
  await expect(mcp.getByRole("checkbox", { name: "docs" })).toBeChecked();
  await expect(mcp.getByText("Credentials: Authorization", { exact: true })).toBeVisible();
  await expect(mcp.getByRole("checkbox", { name: "files" })).toBeDisabled();
  await expect(mcp.getByText("Not supported in Rakazo", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "agent-import-compatibility");
  // Choices made before the opt-in survive it, in both directions.
  const nameBox = homePreview.getByRole("textbox", { name: "Name" });
  await nameBox.fill("Home bot");
  await skills.getByRole("checkbox", { name: "cleanup" }).click();
  await expect(skills.getByRole("checkbox", { name: "cleanup" })).toBeChecked();
  await homePreview
    .getByTestId("agent-import-instructions")
    .getByRole("button", { name: "SOUL.md", exact: true })
    .click();
  await expect(
    homePreview.getByTestId("agent-import-instructions").getByTestId("agent-import-content"),
  ).toHaveText("Home soul.");
  const model = homePreview.getByTestId("agent-import-model");
  await expandRow(homePreview, "agent-import-model");
  const modelBox = model.getByRole("checkbox", {
    name: "deepseek/deepseek-flash",
  });
  await expect(modelBox).toBeDisabled();
  await expect(model.getByText("API key for DeepSeek", { exact: true })).toBeVisible();
  const keys = homePreview.getByTestId("agent-import-keys");
  const optIn = keys.getByRole("checkbox", { name: "Include API keys" });
  await expect(optIn).not.toBeChecked();
  const optedRequest = page.waitForRequest((request) =>
    request.url().includes("/rpc/bots/importPreview"),
  );
  await optIn.click();
  const optedBody = (await optedRequest).postData() ?? "";
  const opted = (
    JSON.parse(optedBody) as {
      json: { includeSecrets: boolean; files: { path: string; content: string }[] };
    }
  ).json;
  expect(opted.includeSecrets).toBe(true);
  // Only the model-provider key leaves the browser; no other secret or setting does.
  expect(opted.files.find((file) => file.path === "openclaw-home/.env")?.content).toBe(
    "DEEPSEEK_API_KEY=placeholder-deepseek-key\n",
  );
  for (const secret of [
    "placeholder-gateway-token",
    "placeholder-channel-token",
    "placeholder-telegram",
    "placeholder-header-token",
    "TERMINAL_TIMEOUT",
  ]) {
    expect(optedBody).not.toContain(secret);
  }
  await expect(optIn).toBeChecked();
  await expect(keys.getByRole("heading", { name: "API keys" })).toBeVisible();
  await expect(keys.getByRole("checkbox", { name: "DeepSeek" })).toBeChecked();
  await expect(modelBox).toBeEnabled();
  await expect(modelBox).toBeChecked();
  await expect(homePreview).not.toContainText("placeholder-");
  await captureScreenshot(page, testInfo, "agent-import-preview-settings");
  await expect(nameBox).toHaveValue("Home bot");
  await expect(skills.getByRole("checkbox", { name: "inbox-triage" })).toBeChecked();
  await optIn.click();
  await expect(optIn).not.toBeChecked();
  await expect(keys.getByRole("heading", { name: "API keys" })).toHaveCount(0);
  await expect(nameBox).toHaveValue("Home bot");
  await expect(skills.getByRole("checkbox", { name: "inbox-triage" })).toBeChecked();
  await expect(skills.getByRole("checkbox", { name: "cleanup" })).toBeChecked();
  await panel.getByRole("button", { name: "Back", exact: true }).click();

  const workspace = testInfo.outputPath("workspace");
  writeFolder(workspace, workspaceFiles);
  await panel.getByTestId("agent-import-folder").setInputFiles(workspace);
  const preview = panel.getByTestId("agent-import-preview");
  await expect(preview).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(preview.getByRole("heading")).toHaveText([
    "Instructions",
    "Memory",
    "Skills",
    "Not imported",
  ]);
  for (const [section, names, ticked] of [
    ["agent-import-instructions", ["SOUL.md", "AGENTS.md"], true],
    ["agent-import-memory", ["MEMORY.md", "USER.md"], true],
    ["agent-import-skills", ["weekly-review"], true],
  ] as const) {
    await expandRow(preview, section);
    const boxes = preview.getByTestId(section).getByRole("checkbox");
    await expect(boxes).toHaveCount(names.length);
    for (const [index, name] of names.entries()) {
      await expect(boxes.nth(index)).toHaveAccessibleName(name);
      if (ticked) await expect(boxes.nth(index)).toBeChecked();
      else await expect(boxes.nth(index)).not.toBeChecked();
    }
  }
  await preview.getByRole("button", { name: "Not imported", exact: true }).click();
  await expect(preview.getByTestId("agent-import-skipped").getByRole("listitem")).toHaveText([
    /IDENTITY\.md: Emoji\s*Not used by Rakazo/,
    /TOOLS\.md\s*Not used by Rakazo/,
  ]);
  // IDENTITY.md names and describes the bot; it is not part of its instructions.
  await expect(preview.getByRole("textbox", { name: "Name" })).toHaveValue("Pebble");
  await captureScreenshot(page, testInfo, "agent-import-preview");

  const memorySection = preview.getByTestId("agent-import-memory");
  const memoryTitle = memorySection.getByRole("button", { name: "MEMORY.md", exact: true });
  await expect(memoryTitle).toHaveAttribute("aria-expanded", "false");
  await memoryTitle.click();
  await expect(memoryTitle).toHaveAttribute("aria-expanded", "true");
  await expect(memorySection.getByTestId("agent-import-content")).toHaveText(
    "The garden project starts in spring.",
  );
  await captureScreenshot(page, testInfo, "agent-import-preview-expanded");

  await preview.getByRole("checkbox", { name: "USER.md", exact: true }).click();
  await expect(preview.getByRole("checkbox", { name: "USER.md", exact: true })).not.toBeChecked();
  await preview.getByRole("checkbox", { name: "weekly-review", exact: true }).click();
  await clickAndWaitForRpc(
    page,
    panel.getByRole("button", { name: "Create", exact: true }),
    "bots/importCreate",
  );
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(page.getByPlaceholder("Message Pebble")).toBeVisible();
  const pebbleId = activeBotId(page);
  const pebble = await rpc<Bot>(page, "bots/get", { botId: pebbleId });
  expect(pebble.instructions).toBe(
    "# Persona\n\nCalm and direct.\n\n# Working instructions\n\nCheck the calendar before suggesting a time.",
  );
  expect(pebble.description).toBe("calm and practical");
  const pebbleSkills = await rpc<{ name: string }[]>(page, "agentSkills/list", {});
  expect(pebbleSkills.some((item) => item.name === "weekly-review")).toBe(false);
  const pebbleMemory = await rpc<MemoryDocument[]>(page, "memory/list", { botId: pebbleId });
  expect(pebbleMemory.map((doc) => [doc.path, doc.content])).toEqual([
    ["MEMORY.md", "The garden project starts in spring.\n"],
  ]);
  const spaceMemory = await rpc<MemoryDocument[]>(page, "memory/list", { scope: "user" });
  expect(spaceMemory.some((doc) => doc.content.includes("Prefers metric units."))).toBe(false);

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const second = await openImport(page);
  await origin(second, "Another assistant").click();
  const secondAnother = second.getByTestId("agent-import-another");
  await secondAnother.getByRole("button", { name: "Copy prompt" }).click();
  await expect(secondAnother.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("\n# Skills\n");
  await secondAnother.getByRole("textbox", { name: "Paste the reply" }).fill(document);
  await secondAnother.getByRole("button", { name: "Continue" }).click();
  const documentPreview = second.getByTestId("agent-import-preview");
  await expandRow(documentPreview, "agent-import-memory");
  await expect(
    documentPreview.getByTestId("agent-import-memory").getByRole("checkbox"),
  ).toHaveCount(2);
  await expect(documentPreview.getByRole("checkbox", { name: "About me" })).toBeChecked();
  await expandRow(documentPreview, "agent-import-skills");
  await expect(documentPreview.getByRole("checkbox", { name: "trip-planner" })).toBeChecked();
  await expect(documentPreview.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas");
  await clickAndWaitForRpc(
    page,
    second.getByRole("button", { name: "Create", exact: true }),
    "bots/importCreate",
  );
  await page.waitForURL((url) => !url.pathname.endsWith(pebbleId));
  await expect(page.getByPlaceholder("Message Atlas")).toBeVisible();
  const atlasId = activeBotId(page);
  expect((await rpc<Bot>(page, "bots/get", { botId: atlasId })).instructions).toBe("Be concise.");
  const atlasMemory = await rpc<MemoryDocument[]>(page, "memory/list", { botId: atlasId });
  expect(atlasMemory.map((doc) => doc.path).sort()).toEqual(["MEMORY.md", "about-me.md"]);
  const library = await rpc<{ name: string }[]>(page, "agentSkills/list", {});
  expect(library.map((item) => item.name)).toEqual(expect.arrayContaining(["trip-planner"]));
});

test("an import and its MCP server stay in their tab's Space when another tab switches Spaces", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `agent-import-space-${stamp}@rakazo.test`, "password12", "Import Space");
  await completeOnboarding(page);

  const home = await rpc<{ id: string }>(page, "spaces/create", { name: "Import Home" });
  const other = await rpc<{ id: string }>(page, "spaces/create", { name: "Import Other" });
  const inSpace = async <T>(spaceId: string, procedure: string, json: unknown) => {
    const response = await page.request.post(`/rpc/${procedure}`, {
      headers: { "x-rakazo-space-id": spaceId },
      data: { json },
    });
    expect(response.ok()).toBe(true);
    return ((await response.json()) as { json: T }).json;
  };
  const newBot = { description: "", notifyOnFinish: true, computerMode: "team" };
  const scout = await inSpace<Bot>(home.id, "bots/create", { ...newBot, name: "Scout" });
  const otherBot = await inSpace<Bot>(other.id, "bots/create", { ...newBot, name: "Other" });

  await page.evaluate((id) => localStorage.setItem("rakazo:space-id", id), home.id);
  await page.goto(`/app/${scout.id}`);
  await expect(page.getByPlaceholder("Message Scout")).toBeVisible();
  await page.getByTestId("create-menu-trigger").click();
  await page.getByTestId("bot-create-picker").getByTestId("create-import-agent").click();
  const panel = page.getByTestId("agent-import");
  await origin(panel, "OpenClaw").click();
  const folder = testInfo.outputPath("openclaw-mcp");
  writeFolder(folder, {
    "openclaw.json": '{ mcp: { servers: { docs: { url: "https://mcp.example.com/mcp" } } } }\n',
    "workspace/SOUL.md": "Calm.\n",
  });
  await panel.getByTestId("agent-import-folder").setInputFiles(folder);
  const preview = panel.getByTestId("agent-import-preview");
  await preview.getByRole("textbox", { name: "Name" }).fill("Atlas");

  const otherTab = await page.context().newPage();
  await otherTab.addInitScript((id) => localStorage.setItem("rakazo:space-id", id), other.id);
  await otherTab.goto(`/app/${otherBot.id}`);
  await expect(otherTab.getByPlaceholder("Message Other")).toBeVisible();

  await clickAndWaitForRpc(
    page,
    panel.getByRole("button", { name: "Create", exact: true }),
    "bots/importCreate",
  );
  const names = async (spaceId: string) =>
    (await inSpace<Bot[]>(spaceId, "bots/list", {})).map((bot) => bot.name);
  expect(await names(home.id)).toContain("Atlas");
  expect(await names(other.id)).not.toContain("Atlas");
  await expect(page.getByPlaceholder("Message Atlas")).toBeVisible();

  // The imported server's approval card and the MCP overlay act in this tab's Space too.
  const card = page.getByTestId("mcp-approval-card");
  await card.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(card.getByText("Connected")).toBeVisible();
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  await page.getByRole("button", { name: "Actions for docs" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByLabel("Server name").fill("Docs v2");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Actions for Docs v2" })).toBeVisible();
  const servers = await inSpace<{ name: string }[]>(home.id, "mcp/servers/list", {});
  expect(servers.map((server) => server.name)).toEqual(["Docs v2"]);
  await otherTab.close();
});

/** What a Grok Bot writes back for the export prompt: fake data, in a chat reply. */
const grokBot = {
  name: "Bramble",
  title: "Account manager",
  instructions: "Keep replies short.",
  memories: ["Weekly report goes out on Mondays."],
  user_facts: ["Time zone: America/New_York"],
  skills: [
    {
      name: "Weekly Account Health",
      description: "Use for the Monday account review.",
      instructions: "1. List accounts.\n2. Flag the ones at risk.",
    },
  ],
  routines: [
    {
      name: "Monday review",
      instruction: "Run the weekly account review.",
      trigger: "schedule",
      schedule_cron: "0 8 * * 1",
      timezone: "America/New_York",
      skills: ["Weekly Account Health"],
    },
    { name: "Support pings", instruction: "Answer #support.", trigger: "slack" },
    {
      name: "Triage issues",
      instruction: "Label each new issue.",
      trigger: "linear",
      trigger_details: "Team ENG",
    },
    { name: "Receipts", instruction: "File each receipt.", trigger: "email" },
  ],
  apps: [{ name: "Gmail" }],
};

function grokReply(...bots: object[]) {
  const body = JSON.stringify({ format: "grok-bot-export", version: 1, bots }, null, 2);
  return `Here is my setup.\n\n\`\`\`json\n${body}\n\`\`\``;
}

test("imports a Grok Bot export as a new bot", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `grok-import-${stamp}@rakazo.test`, "password12", "Grok User");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const panel = await openImport(page);
  await origin(panel, "Grok Bot").click();
  const grok = panel.getByTestId("agent-import-grok");
  await grok
    .getByRole("textbox", { name: "Paste the reply" })
    .fill(grokReply(grokBot, { name: "Wren", instructions: "Plan trips." }));
  await grok.getByRole("button", { name: "Continue" }).click();
  await expect(grok.getByRole("button", { name: "Import 2 Bots" })).toBeVisible();
  await captureScreenshot(page, testInfo, "agent-import-grok-choose-bot");
  await clickAndWaitForRpc(
    page,
    grok.getByRole("button", { name: "Review Bramble" }),
    "bots/importPreview",
  );

  const preview = panel.getByTestId("agent-import-preview");
  await expect(preview.getByRole("textbox", { name: "Name" })).toHaveValue("Bramble");
  await expandRow(preview, "agent-import-memory");
  await expect(preview.getByTestId("agent-import-memory").getByRole("checkbox")).toHaveCount(2);
  const skill = preview.getByRole("checkbox", { name: "weekly-account-health" });
  const routine = preview.getByRole("checkbox", { name: "Monday review" });
  const webhookRoutine = preview.getByRole("checkbox", { name: "Triage issues" });
  const emailRoutine = preview.getByRole("checkbox", { name: "Receipts" });
  await expandRow(preview, "agent-import-skills");
  await expandRow(preview, "agent-import-routines");
  for (const box of [skill, routine, webhookRoutine, emailRoutine]) await expect(box).toBeChecked();
  // What the import cannot set up goes to the new bot's chat without being asked about.
  await expect(preview.getByTestId("agent-import-leftovers")).toHaveCount(0);
  await expect(preview.getByTestId("agent-import-skipped")).toHaveCount(0);
  const routinesSection = preview.getByTestId("agent-import-routines");
  await expect(routinesSection).toContainText("Point its source at the new webhook");
  await expect(routinesSection).toContainText("Needs an email address");
  await captureScreenshot(page, testInfo, "agent-import-grok-preview");

  await clickAndWaitForRpc(
    page,
    panel.getByRole("button", { name: "Create", exact: true }),
    "bots/importCreate",
  );
  // The list stays open while Wren can still be imported.
  await expect(grok.getByRole("img", { name: "Imported" })).toBeVisible();
  await expect(grok.getByRole("button", { name: "Import 1 Bot" })).toBeVisible();
  const bramble = (await rpc<Bot[]>(page, "bots/list", {})).find((bot) => bot.name === "Bramble")!;
  await page.goto(`/app/${bramble.id}`);
  await expect(page.getByPlaceholder("Message Bramble")).toBeVisible();
  const botId = bramble.id;
  expect((await rpc<Bot>(page, "bots/get", { botId })).instructions).toBe("Keep replies short.");
  const memory = await rpc<MemoryDocument[]>(page, "memory/list", { botId });
  expect(memory.map((doc) => doc.path).sort()).toEqual(["MEMORY.md", "USER.md"]);
  // This server has no Slack, so that routine is handed over, with the app to connect again.
  await expect(page.getByText("The import could not set these up:").first()).toBeVisible();
  await expect(page.getByText("A connected app. Connect it again.").first()).toBeVisible();
  const skills = await rpc<{ name: string }[]>(page, "agentSkills/list", {});
  expect(skills.map((item) => item.name)).toContain("weekly-account-health");
  const routines = await rpc<Routine[]>(page, "routines/list", { botId });
  const byName = (name: string) => routines.find((item) => item.name === name);
  expect(routines).toHaveLength(3);
  expect(byName("Monday review")).toMatchObject({
    active: false,
    crons: ["0 8 * * 1"],
    timezone: "America/New_York",
  });
  expect(byName("Monday review")!.prompt).toContain("@weekly-account-health");
  expect(byName("Triage issues")).toMatchObject({ active: false, crons: [], webhookEnabled: true });
  expect(byName("Triage issues")!.prompt).toMatch(/^Trigger: linear \(Team ENG\)/);
  expect(byName("Receipts")).toMatchObject({ active: false, emailSenders: "owner" });
});

test("imports every Bot in a Grok Bot export at once", async ({ page }) => {
  const stamp = Date.now();
  await signup(page, `grok-import-many-${stamp}@rakazo.test`, "password12", "Grok User");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const panel = await openImport(page);
  await origin(panel, "Grok Bot").click();
  const grok = panel.getByTestId("agent-import-grok");
  await grok
    .getByRole("textbox", { name: "Paste the reply" })
    .fill(
      grokReply(
        grokBot,
        { name: "Wren", instructions: "Plan trips." },
        { name: "Finch", instructions: "Track invoices." },
      ),
    );
  await grok.getByRole("button", { name: "Continue" }).click();
  await grok.getByRole("checkbox", { name: "Finch" }).uncheck();
  await clickAndWaitForRpc(
    page,
    grok.getByRole("button", { name: "Import 2 Bots" }),
    "bots/importMany",
  );
  await expect(page.getByPlaceholder("Message Bramble")).toBeVisible();
  const bots = await rpc<Bot[]>(page, "bots/list", {});
  const names = bots.map((bot) => bot.name);
  expect(names).toEqual(expect.arrayContaining(["Bramble", "Wren"]));
  expect(names).not.toContain("Finch");
  const wren = bots.find((bot) => bot.name === "Wren")!;
  expect((await rpc<Bot>(page, "bots/get", { botId: wren.id })).instructions).toBe("Plan trips.");
  const routines = await rpc<Routine[]>(page, "routines/list", {
    botId: bots.find((bot) => bot.name === "Bramble")!.id,
  });
  expect(routines.every((routine) => !routine.active)).toBe(true);
});

test("restores explicit groups and opt-in workspace files from a Grok Bot export", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `grok-groups-${stamp}@rakazo.test`, "password12", "Grok Team User");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const panel = await openImport(page);
  await origin(panel, "Grok Bot").click();
  const grok = panel.getByTestId("agent-import-grok");
  const exportDoc = JSON.stringify(
    {
      format: "grok-bot-export",
      version: 1,
      bots: [
        {
          export_id: "ada-1",
          name: "Ada",
          instructions: "Lead ops.",
          workspace_files: [{ path: "docs/runbook.md", content: "# Runbook\nCheck alerts.\n" }],
        },
        { export_id: "ben-2", name: "Ben", instructions: "Design review." },
      ],
      groups: [{ export_id: "g-ops", name: "Ops Team", members: ["ada-1", "ben-2"] }],
    },
    null,
    2,
  );
  await grok.getByRole("textbox", { name: "Paste the reply" }).fill(exportDoc);
  await grok.getByRole("button", { name: "Continue" }).click();
  await expect(grok.getByTestId("agent-import-grok-groups")).toContainText("Ops Team");
  await captureScreenshot(page, testInfo, "agent-import-grok-groups");

  await clickAndWaitForRpc(
    page,
    grok.getByRole("button", { name: "Review Ada" }),
    "bots/importPreview",
  );
  const preview = panel.getByTestId("agent-import-preview");
  const wsSection = preview.getByTestId("agent-import-workspace-files");
  await expect(wsSection).toContainText("0 of 1");
  await captureScreenshot(page, testInfo, "agent-import-grok-workspace-files");
  await wsSection.getByRole("checkbox", { name: "docs/runbook.md" }).check();
  await clickAndWaitForRpc(
    page,
    panel.getByRole("button", { name: "Create", exact: true }),
    "bots/importCreate",
  );

  // Back in the picker with Ada imported: import Ben and restore Ops Team.
  await clickAndWaitForRpc(
    page,
    grok.getByRole("button", { name: "Import 1 Bot" }),
    "bots/importGroups",
  );
  await expect(page.getByPlaceholder("Message Ada")).toBeVisible();
  const groups = await rpc<{ name: string; members: { name: string }[] }[]>(
    page,
    "groups/list",
    {},
  );
  const ops = groups.find((group) => group.name === "Ops Team");
  expect(ops?.members.map((member) => member.name)).toEqual(["Ada", "Ben"]);
});

test("imports bots from their Rakazo exports", async ({ page, browser }, testInfo) => {
  const stamp = Date.now();
  // Bots set up and exported in another account, as a bot's Export saves them.
  const elsewhere = await browser.newContext();
  const other = await elsewhere.newPage();
  await signup(other, `rakazo-export-${stamp}@rakazo.test`, "password12", "Export User");
  await completeOnboarding(other);
  const exportBot = async (name: string, instructions: string, memory: string) => {
    const made = await rpc<Bot>(other, "bots/create", {
      name,
      description: "Keeps the garden on schedule",
      instructions,
      color: "#22C55E::shape_2",
      notifyOnFinish: true,
      computerMode: "team",
    });
    const index = (await rpc<MemoryDocument[]>(other, "memory/list", { botId: made.id })).find(
      (doc) => doc.path === "MEMORY.md",
    )!;
    await rpc(other, "memory/update", { documentId: index.id, content: memory });
    await rpc(other, "routines/create", {
      botId: made.id,
      name: "Morning watering",
      prompt: "Plan today's watering from the forecast.",
      crons: ["0 7 * * 1-5", "0 9 * * 0,6"],
      timezone: "Europe/Lisbon",
      active: true,
    });
    return made;
  };
  const exported = async (botId: string) => {
    const manifest = await rpc<ExportManifest>(other, "export/bot", { botId });
    // A bot that has been at work keeps notes on its computer.
    manifest.files.push({ path: "notes/sowing.md", content: "Sow tomatoes in March.\n" });
    return manifest;
  };
  const write = (name: string, content: unknown) => {
    const file = testInfo.outputPath(name);
    writeFileSync(file, JSON.stringify(content));
    return file;
  };
  const juniperBot = await exportBot(
    "Juniper",
    "Check the forecast before the watering plan.",
    "# Juniper\n\nBed 3 gets afternoon shade.\n",
  );
  // An event routine has no schedule in an export, so it goes to the new bot's chat.
  await rpc(other, "routines/create", {
    botId: juniperBot.id,
    name: "Seed orders",
    prompt: "File each seed order that arrives.",
    webhookEnabled: true,
    active: true,
    notify: false,
  });
  const juniper = await exported(juniperBot.id);
  // Instructions come over byte for byte, line endings and edge whitespace included.
  const instructions =
    "\n# Persona\r\n\r\nWarm and brief.  \r\n\r\n# Working instructions\r\n\r\nCheck the forecast first.\n\n";
  juniper.bot.instructions = instructions;
  const otterBot = await exportBot(
    "Otter",
    "Track the compost temperature.",
    "# Otter\n\nPile B runs hot.\n",
  );
  const otter = await exported(otterBot.id);
  // Both garden bots saved at once, from their Space's settings.
  await rpc(other, "groups/create", {
    name: "Garden team",
    botIds: [juniperBot.id, otterBot.id],
  });
  await other.goto("/app?settings=spaces");
  await other.getByRole("button", { name: /^Manage / }).click();
  await other.getByTestId("space-settings").getByRole("button", { name: "Export bots" }).click();
  const choice = other.getByTestId("export-bots");
  await choice.getByRole("checkbox", { name: "Garden team" }).click();
  await expect(other.getByRole("button", { name: "Export 1 bot" })).toBeVisible();
  await choice.getByRole("checkbox", { name: "Garden team" }).click();
  await choice.getByRole("checkbox", { name: "Rakazo" }).click();
  await expect(choice.getByRole("checkbox", { name: "Juniper" })).toBeChecked();
  await captureScreenshot(other, testInfo, "export-bots");
  const [download] = await Promise.all([
    other.waitForEvent("download"),
    other.getByRole("button", { name: "Export 2 bots" }).click(),
  ]);
  const zipped = testInfo.outputPath(download.suggestedFilename());
  await download.saveAs(zipped);
  // Each file in it is the bot's own Export, byte for byte.
  const archive = openExportArchive(readFileSync(zipped), AGENT_IMPORT_ARCHIVE_LIMITS);
  expect(archive.paths).toEqual(["juniper-export.json", "otter-export.json"]);
  for (const [file, bot] of [
    ["juniper-export.json", juniperBot],
    ["otter-export.json", otterBot],
  ] as const) {
    const text = archive.read(file);
    const single = await rpc<ExportManifest>(other, "export/bot", { botId: bot.id });
    const { exportedAt } = JSON.parse(text) as ExportManifest;
    expect(text).toBe(JSON.stringify({ ...single, exportedAt }, null, 2));
  }
  // Settings close as usual once the export is done.
  await other.getByRole("button", { name: "Close user settings" }).click();
  await expect(other.getByTestId("user-settings")).toHaveCount(0);
  // A bot whose memory is more than one import carries is named, and nothing downloads.
  const index = (await rpc<MemoryDocument[]>(other, "memory/list", { botId: juniperBot.id })).find(
    (doc) => doc.path === "MEMORY.md",
  )!;
  await rpc(other, "memory/update", {
    documentId: index.id,
    content: "Bed 3 gets afternoon shade.\n".repeat(40_000),
  });
  await other.goto("/app?settings=spaces");
  await other.getByRole("button", { name: /^Manage / }).click();
  await other.getByTestId("space-settings").getByRole("button", { name: "Export bots" }).click();
  await other.getByRole("button", { name: "Export 3 bots" }).click();
  await expect(other.getByRole("alertdialog").getByRole("alert")).toHaveText(
    "Too large to export: Juniper.",
  );
  await captureScreenshot(other, testInfo, "export-bots-refused");
  await elsewhere.close();

  await signup(page, `rakazo-import-${stamp}@rakazo.test`, "password12", "Import User");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  const panel = await openImport(page);
  await origin(panel, "Rakazo").click();
  const rakazo = panel.getByTestId("agent-import-rakazo");
  const chooser = rakazo.getByTestId("agent-import-rakazo-file");
  await chooser.setInputFiles(write("notes.json", { title: "Garden notes", items: [] }));
  await expect(panel.getByTestId("agent-import-error")).toHaveText(
    "That isn't a bot export from Rakazo.",
  );
  await captureScreenshot(page, testInfo, "agent-import-rakazo-not-export");
  await chooser.setInputFiles(write("juniper-export.json", juniper));
  const preview = panel.getByTestId("agent-import-preview");
  await expect(preview.getByRole("textbox", { name: "Name" })).toHaveValue("Juniper");
  const skipped = preview.getByTestId("agent-import-skipped");
  for (const text of ["Workspace files", "Chat history"]) await expect(skipped).toContainText(text);
  await expandRow(preview, "agent-import-memory");
  await expandRow(preview, "agent-import-routines");
  const watering = preview.getByRole("checkbox", { name: "Morning watering" });
  // In view once its row has finished opening, so the screenshot shows it.
  await expect(watering).toBeInViewport();
  await expect(watering).toBeChecked();
  await captureScreenshot(page, testInfo, "agent-import-rakazo-preview");
  await clickAndWaitForRpc(
    page,
    panel.getByRole("button", { name: "Create", exact: true }),
    "bots/importCreate",
  );
  await expect(page.getByPlaceholder("Message Juniper")).toBeVisible();
  const botId = activeBotId(page);
  const copy = await rpc<Bot>(page, "bots/get", { botId });
  expect(copy.instructions).toBe(instructions);
  expect(copy.color).toBe("#22C55E::shape_2");
  expect((await rpc<Bot[]>(page, "bots/list", {})).map((bot) => bot.id)).toContain(botId);
  const memory = await rpc<MemoryDocument[]>(page, "memory/list", { botId });
  expect(memory.find((doc) => doc.path === "MEMORY.md")?.content).toContain(
    "Bed 3 gets afternoon shade.",
  );
  await expect(page.getByText("The import could not set these up:").first()).toBeVisible();
  await expect(page.getByText("File each seed order that arrives.").first()).toBeVisible();
  const routines = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(routines).toMatchObject([
    {
      name: "Morning watering",
      active: false,
      crons: ["0 7 * * 1-5", "0 9 * * 0,6"],
      timezone: "Europe/Lisbon",
    },
  ]);

  // A hand-edited export the server refuses does not stop the others.
  const heron = {
    ...otter,
    bot: { ...otter.bot, name: "Heron", instructions: "x".repeat(BOT_INSTRUCTIONS_MAX_LENGTH + 1) },
  };
  const again = await openImport(page);
  await origin(again, "Rakazo").click();
  const batch = again.getByTestId("agent-import-rakazo");
  const files = batch.getByTestId("agent-import-rakazo-file");
  await files.setInputFiles(
    Array.from({ length: 101 }, (_, index) => write(`otter-${index}.json`, otter)),
  );
  await expect(again.getByTestId("agent-import-error")).toHaveText(
    "Choose at most 100 exports at a time.",
  );
  await captureScreenshot(page, testInfo, "agent-import-rakazo-too-many-files");
  // A bot with a long journal: five of them are more than one import carries.
  const journal = { path: "journal.md", content: "- Turned pile B.\n".repeat(52_000) };
  await files.setInputFiles(
    Array.from({ length: 5 }, (_, index) =>
      write(`journal-${index}.json`, { ...otter, memory: [...otter.memory, journal] }),
    ),
  );
  await expect(batch).toContainText(
    "Too many for one import. Untick some, then import the rest after.",
  );
  await expect(batch.getByRole("button", { name: "Import 5 bots" })).toBeDisabled();
  await captureScreenshot(page, testInfo, "agent-import-rakazo-too-much");
  await files.setInputFiles([write("otter-export.json", otter), write("heron-export.json", heron)]);
  await expect(batch.getByRole("checkbox", { name: "Otter" })).toBeChecked();
  await captureScreenshot(page, testInfo, "agent-import-rakazo-choose-bots");
  await clickAndWaitForRpc(
    page,
    batch.getByRole("button", { name: "Import 2 bots" }),
    "bots/importMany",
  );
  await expect(batch).toContainText("Its instructions are longer than a bot can have.");
  await captureScreenshot(page, testInfo, "agent-import-rakazo-refused");
  await batch.getByRole("button", { name: "Done" }).click();
  await expect(page.getByPlaceholder("Message Otter")).toBeVisible();
  const names = (await rpc<Bot[]>(page, "bots/list", {})).map((bot) => bot.name);
  expect(names).toEqual(expect.arrayContaining(["Juniper", "Otter"]));
  expect(names).not.toContain("Heron");

  // The .zip of both garden bots lists each of them, ticked.
  const fromZip = await openImport(page);
  await origin(fromZip, "Rakazo").click();
  const zipBatch = fromZip.getByTestId("agent-import-rakazo");
  await zipBatch.getByTestId("agent-import-rakazo-file").setInputFiles(zipped);
  for (const name of ["Juniper", "Otter"]) {
    await expect(zipBatch.getByRole("checkbox", { name })).toBeChecked();
  }
  await captureScreenshot(page, testInfo, "agent-import-rakazo-zip");
  await clickAndWaitForRpc(
    page,
    zipBatch.getByRole("button", { name: "Import 2 bots" }),
    "bots/importMany",
  );
  await expect(page.getByPlaceholder("Message Juniper")).toBeVisible();
  const all = (await rpc<Bot[]>(page, "bots/list", {})).map((bot) => bot.name);
  expect(all.filter((name) => name === "Juniper" || name === "Otter")).toHaveLength(4);
});
