import { expect, test } from "@playwright/test";
import type {
  AgentSkillCatalogEntry,
  BotMcpServer,
  CapabilityInstall,
  McpServer,
  OrganizationList,
} from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { mcpAppLogo } from "@rakazo/core";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openIntegrationsAdd,
  rpc,
  signup,
} from "../helpers/helpers";

test("Integrations installs a plugin, completes real broker OAuth against a fake provider, and removes its children", async ({
  page,
}, testInfo) => {
  await signup(page, `marketplace-${Date.now()}@rakazo.test`, "password12", "Marketplace Test");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  let cancel = true;
  await page.context().route("https://marketplace-auth.example.test/authorize**", async (route) => {
    const authorize = new URL(route.request().url());
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("code_challenge")).toBeTruthy();
    if (cancel)
      return route.fulfill({ contentType: "text/html", body: "<h1>Fixture provider sign-in</h1>" });
    const redirect = new URL(authorize.searchParams.get("redirect_uri")!);
    redirect.searchParams.set("state", authorize.searchParams.get("state")!);
    redirect.searchParams.set("code", "fake-marketplace-code");
    return route.fulfill({ status: 302, headers: { location: redirect.toString() } });
  });

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Integrations", exact: true });
  const section = dialog.getByTestId("plugin-section").filter({ hasText: "Productivity" });
  await expect(section.getByText("Planning Notes", { exact: true })).toBeVisible();
  // A skill pack has nothing to connect, so it is offered under Skills instead.
  await expect(dialog.getByText("Review Kit", { exact: true })).toHaveCount(0);
  const heading = dialog.getByRole("heading", { name: "Integrations", exact: true });
  const addCustom = dialog.getByRole("button", { name: "Add custom", exact: true });
  const headingBox = await heading.boundingBox();
  const addBox = await addCustom.boundingBox();
  expect(Math.abs(headingBox!.y - addBox!.y)).toBeLessThan(32);
  await captureScreenshot(page, testInfo, "integrations-plugins");
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  const close = dialog.getByRole("button", { name: "Close integrations", exact: true });
  await expect(close).toBeInViewport();
  await expect(dialog.getByRole("button", { name: "Add custom", exact: true })).toBeInViewport();
  await captureScreenshot(page, testInfo, "integrations-plugins-phone");
  await captureScreenshot(page, testInfo, "integrations-narrow-header");

  await page.setViewportSize({ width: 900, height: 800 });
  const dialogBox = (await dialog.boundingBox())!;
  expect(dialogBox.x).toBeGreaterThanOrEqual(0);
  expect(dialogBox.y).toBeGreaterThanOrEqual(0);
  expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(900);
  expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(800);
  await expect(close).toBeVisible();
  await expect(close).toBeInViewport();
  await captureScreenshot(page, testInfo, "integrations-dialog-narrow-window");
  if (originalViewport) await page.setViewportSize(originalViewport);

  await dialog.getByRole("textbox", { name: "Search apps", exact: true }).fill("planning");
  const row = dialog.getByTestId("plugin-results").getByTestId("plugin-row");
  await expect(row).toHaveCount(1);
  await captureScreenshot(page, testInfo, "integrations-plugin-search");
  await row.getByRole("button", { name: "Add Planning Notes", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Planning Notes", exact: true })).toBeVisible();
  await expect(
    dialog.getByText("https://marketplace-tools.example.test/mcp", { exact: true }),
  ).toBeVisible();
  await expect(dialog.getByText(/^Not added/)).toHaveCount(0);
  expect(await rpc(page, "capabilities/list", undefined)).toEqual([]);
  await expect(
    dialog.getByRole("checkbox", { name: "Install for organization" }),
  ).not.toBeChecked();
  await captureScreenshot(page, testInfo, "integrations-plugin-detail");

  // Connecting adds only the connector; the skills are a separate choice.
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  const installs = await rpc<CapabilityInstall[]>(page, "capabilities/list", undefined);
  const install = installs.find((row) => row.kind === "plugin")!;
  expect(install.version).toBe("f".repeat(40));
  expect(install.config).toMatchObject({ parts: ["connector"] });
  const skillNames = async () =>
    (await rpc<AgentSkillCatalogEntry[]>(page, "agentSkills/list", undefined)).map(
      (skill) => skill.name,
    );
  expect(await skillNames()).not.toContain("planning-notes");
  await dialog.getByRole("button", { name: "Add skills", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Remove skills", exact: true })).toBeVisible();
  expect(await rpc<AgentSkillCatalogEntry[]>(page, "agentSkills/list", undefined)).toContainEqual(
    expect.objectContaining({ name: "planning-notes", source: "plugin", readOnly: true }),
  );
  const servers = await rpc<McpServer[]>(page, "mcp/servers/list", undefined);
  const server = servers.find((row) => row.installId === install.id)!;
  expect(server.oauthStatus).toBe("none");
  expect(await rpc(page, "mcp/assignments/list", { botId })).toEqual([]);

  // Closing the provider must not claim Connected or lose the install.
  const cancelledPopup = page.waitForEvent("popup", { timeout: 30_000 });
  await dialog.getByRole("button", { name: "Sign in", exact: true }).click();
  const first = await cancelledPopup;
  await expect(first.getByRole("heading", { name: "Fixture provider sign-in" })).toBeVisible();
  await first.close();
  await expect(dialog.getByRole("alert")).toContainText("Sign-in cancelled");
  await expect(dialog.getByRole("button", { name: "Reconnect", exact: true })).toBeEnabled();

  cancel = false;
  const popupPromise = page.waitForEvent("popup", { timeout: 30_000 });
  await dialog.getByRole("button", { name: "Reconnect", exact: true }).click();
  const popup = await popupPromise;
  await expect(dialog.getByRole("img", { name: "Connected", exact: true })).toBeVisible();
  await expect.poll(() => popup.isClosed()).toBe(true);
  const connected = (await rpc<McpServer[]>(page, "mcp/servers/list", undefined)).find(
    (row) => row.id === server.id,
  )!;
  expect(connected).toMatchObject({ oauthStatus: "connected", hasSecret: true });
  expect(JSON.stringify(connected)).not.toContain("fake-marketplace-access");
  await dialog.getByRole("button", { name: "Use in this bot", exact: true }).click();
  await expect(dialog.getByText("In this bot", { exact: true })).toBeVisible();
  expect(await rpc<BotMcpServer[]>(page, "mcp/assignments/list", { botId })).toContainEqual(
    expect.objectContaining({ serverId: server.id }),
  );
  await captureScreenshot(page, testInfo, "integrations-plugin-connected");

  await dialog.getByRole("button", { name: "Close integrations", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await dialog.getByRole("button", { name: /^\d+ connected$/ }).click();
  const apps = dialog.getByTestId("connected-apps").getByTestId("installed-plugin");
  await expect(apps).toContainText("Planning Notes");
  await expect(apps).toContainText("1 connector");
  await expect(apps.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  // Skills are managed in the Skills dialog; the Connected view lists apps only.
  await expect(dialog.getByTestId("connected-skills")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "integrations-manage");

  // Removing the connector keeps the skills; removing the last part removes the plugin.
  await apps.getByRole("button", { name: /Planning Notes/ }).click();
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await dialog.getByRole("button", { name: "Confirm removal", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Connect", exact: true })).toBeVisible();
  expect(await rpc(page, "mcp/servers/list", undefined)).toEqual([]);
  expect(await rpc(page, "mcp/assignments/list", { botId })).toEqual([]);
  expect(await skillNames()).toContain("planning-notes");
  await dialog.getByRole("button", { name: "Remove skills", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Add skills", exact: true })).toBeVisible();
  expect(await rpc(page, "capabilities/list", undefined)).toEqual([]);
  expect(await skillNames()).not.toContain("planning-notes");
  await dialog.getByRole("button", { name: "Close integrations", exact: true }).click();
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Skills", exact: true }).click();
  const skillsDialog = page.getByRole("dialog", { name: "Skills", exact: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const packs = skillsDialog.getByTestId("skill-packs");
  await packs.scrollIntoViewIfNeeded();
  await expect(packs.getByText("last30days", { exact: true })).toBeVisible();
  await expect(packs.getByText("Review Kit", { exact: true })).toHaveCount(0);
  await skillsDialog.getByRole("textbox", { name: "Search skills" }).fill("Review");
  await expect(packs.getByText("Review Kit", { exact: true })).toBeVisible();
  expect(await packs.evaluate((grid) => getComputedStyle(grid).display)).toBe("grid");
  expect(
    await packs.evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(" ").length),
  ).toBe(1);
  await captureScreenshot(page, testInfo, "skills-packs-phone");
  await page.setViewportSize({ width: 1280, height: 720 });
  expect(
    await packs.evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(" ").length),
  ).toBe(2);
});

test("shows directly registered MCP servers in Integrations without catalog connections", async ({
  page,
}, testInfo) => {
  await signup(page, `direct-mcp-list-${Date.now()}@rakazo.test`, "password12", "Direct MCP List");
  await completeOnboarding(page);
  let role: "member" | "admin" = "member";
  await page.route("**/rpc/organizations/list", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: OrganizationList };
    const organizations = body.json.organizations.map((organization) => ({
      ...organization,
      name: "Example Team",
      role,
      memberCount: 2,
    }));
    await route.fulfill({ response, json: { ...body, json: { ...body.json, organizations } } });
  });
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "MCP server");
  await expect(page.getByRole("textbox", { name: "Server name", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close MCP servers", exact: true }).click();
  for (const name of ["Dropbox", "GitHub"])
    await rpc(page, "mcp/servers/create", {
      slug: name.toLowerCase(),
      name,
      transport: "streamable_http",
      endpoint: `https://${name.toLowerCase()}.example.test/mcp`,
      secret: "fake-mcp-credential",
    });
  expect(await rpc(page, "connections/list", undefined)).toEqual([]);
  // Every connection state, on the two real servers plus copies of one.
  // "partial": Docs has one connected and one failing server; "all": both connected;
  // "down": nothing is connected.
  let phase: "partial" | "all" | "down" = "partial";
  const states: Record<string, [string, (server: McpServer) => McpServer]> = {
    Dropbox: [
      "Connected",
      (s) => ({ ...s, health: { ...s.health, status: phase === "down" ? "error" : "ok" } }),
    ],
    GitHub: [
      "Needs sign-in",
      (s) => ({ ...s, oauthStatus: "reconnect", organization: true, manageable: role === "admin" }),
    ],
    Gmail: [
      "Not connected",
      (s) => ({
        ...s,
        logo: mcpAppLogo("https://gmailmcp.googleapis.com/mcp/v1"),
        health: { ...s.health, status: "unknown" },
      }),
    ],
    Notion: ["Not working", (s) => ({ ...s, health: { ...s.health, status: "error" } })],
    Figma: [
      "Needs an OAuth client ID",
      (s) => ({ ...s, health: { ...s.health, status: "error", code: MCP_OAUTH_CLIENT_REQUIRED } }),
    ],
    Slack: ["Disabled", (s) => ({ ...s, enabled: false })],
  };
  await page.route("**/rpc/mcp/servers/list", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: McpServer[] };
    const [first] = body.json;
    const copies = Object.keys(states)
      .filter((name) => !body.json.some((server) => server.name === name))
      .map((name) => ({ ...first!, id: `copy-${name}`, slug: name.toLowerCase(), name }));
    const json = [...body.json, ...copies].map((server) => states[server.name]![1](server));
    // Plugin servers: Notes is signed in but failing, Docs has two, and Empty has none.
    const pluginServer = (install: string, slug: string, working: boolean) => ({
      ...first!,
      id: `copy-${slug}`,
      slug,
      name: `${install}: ${slug}`,
      installId: `install-${install}`,
      oauthStatus: "connected" as const,
      health: { ...first!.health, status: working ? ("ok" as const) : ("error" as const) },
    });
    const plugins = [
      pluginServer("notes", "notes-mcp", false),
      pluginServer("docs", "docs-read", phase !== "down"),
      pluginServer("docs", "docs-write", phase === "all"),
    ];
    await route.fulfill({ response, json: { ...body, json: [...json, ...plugins] } });
  });
  await page.route("**/rpc/capabilities/list", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: CapabilityInstall[] };
    const plugins = ["notes", "docs", "empty"].map(
      (name): CapabilityInstall => ({
        id: `install-${name}`,
        kind: "plugin",
        name: name.charAt(0).toUpperCase() + name.slice(1),
        source: `https://plugins.example.test/${name}`,
        version: null,
        digest: null,
        secretConfigured: false,
        config: { parts: ["connector"] },
        createdAt: new Date().toISOString(),
      }),
    );
    await route.fulfill({ response, json: { ...body, json: [...body.json, ...plugins] } });
  });
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  // Of six saved servers and three plugins, only Dropbox is connected: Docs has a failing
  // server. The plugin rows show once installs have loaded, so the count is read after that.
  await page.getByRole("button", { name: /^\d+ connected$/ }).click();
  await expect(page.getByTestId("installed-plugin")).toHaveCount(3);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  // The count's logos are decorative (aria-hidden); a plugin shows one only once it counts.
  const marks = (count: string) =>
    page.getByRole("button", { name: count, exact: true }).locator("span[aria-hidden]").first();
  await expect(marks("1 connected")).toHaveText("");
  await page.getByRole("button", { name: "1 connected", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Your apps", exact: true })).toBeVisible();
  const servers = page.getByTestId("registered-mcp-servers");
  await expect(servers.getByText("Dropbox", { exact: true })).toBeVisible();
  await expect(servers.getByText("GitHub", { exact: true })).toBeVisible();
  await expect(servers.getByTestId("registered-mcp-server")).toHaveCount(6);
  for (const [name, [label]] of Object.entries(states)) {
    const server = servers.getByTestId("registered-mcp-server").filter({
      has: page.getByText(name, { exact: true }),
    });
    await expect(server.getByText(label, { exact: true })).toBeVisible();
    if (name === "Gmail") {
      const logo = server.locator("img");
      await expect(logo).toBeVisible();
      await expect(logo).toHaveJSProperty("complete", true);
      expect(await logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(
        0,
      );
    } else {
      await expect(server.getByText(name.charAt(0), { exact: true })).toBeVisible();
    }
    // Rows say who can use a server; signing in and removing stay in MCP settings.
    await expect(server.getByRole("button", { name: /Connect|Sign in|Remove|Delete/ })).toHaveCount(
      0,
    );
    const tone =
      label === "Connected"
        ? "text-success"
        : label === "Not working"
          ? "text-destructive"
          : label === "Needs sign-in" || label === "Needs an OAuth client ID"
            ? "text-warning"
            : "text-muted-foreground";
    await expect(server.getByText(label, { exact: true }).locator("..")).toHaveClass(
      new RegExp(tone),
    );
    await expect(
      server.getByText(label, { exact: true }).locator("..").locator("svg[aria-hidden='true']"),
    ).toHaveCount(label === "Not connected" || label === "Disabled" ? 0 : 1);
  }
  await expect(servers).not.toContainText("fake-mcp-credential");
  await expect(
    servers.getByTestId("registered-mcp-server").filter({ hasText: "GitHub" }),
  ).toContainText("Organization");
  await captureScreenshot(page, testInfo, "integrations-direct-mcp-servers");
  await page.setViewportSize({ width: 390, height: 844 });
  await captureScreenshot(page, testInfo, "integrations-direct-mcp-mobile");
  await page
    .getByTestId("connected-apps")
    .getByRole("button", { name: "Manage MCP servers", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "MCP servers", exact: true })).toBeVisible();
  const mcpDialog = page.getByRole("dialog", { name: "MCP servers", exact: true });
  const sharedServer = mcpDialog.getByTestId("mcp-server").filter({
    has: page.getByText("GitHub", { exact: true }),
  });
  await expect(sharedServer).toBeVisible();
  await expect(mcpDialog.getByRole("heading", { name: "Organization", exact: true })).toBeVisible();
  await expect(sharedServer.getByRole("button", { name: "Actions for GitHub" })).toHaveCount(0);
  await expect(sharedServer.getByRole("button", { name: "Reconnect OAuth" })).toHaveCount(0);
  await expect(mcpDialog.getByRole("button", { name: "Actions for Dropbox" })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  await captureScreenshot(page, testInfo, "integrations-organization-mcp-member");

  // Once both of its servers are connected, Docs counts once.
  phase = "all";
  await page.getByRole("button", { name: "Close MCP servers", exact: true }).click();
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await expect(page.getByRole("button", { name: "2 connected", exact: true })).toBeVisible();
  await expect(marks("2 connected")).toHaveText("D");
  await page.getByRole("button", { name: "Close integrations", exact: true }).click();

  // With nothing connected, the count still opens the saved apps.
  phase = "down";
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await expect(marks("0 connected")).toHaveText("");
  await page.getByRole("button", { name: "0 connected", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Your apps", exact: true })).toBeVisible();
  await expect(servers.getByTestId("registered-mcp-server")).toHaveCount(6);
  await expect(
    servers.getByTestId("registered-mcp-server").filter({ hasText: "Dropbox" }),
  ).toContainText("Not working");
  await page.getByRole("button", { name: "Close integrations", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Integrations", exact: true })).toBeHidden();
  role = "admin";
  await page.reload();
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  await mcpDialog.getByRole("button", { name: "Add server", exact: true }).click();
  await mcpDialog.getByText("Available to", { exact: true }).waitFor();
  await mcpDialog.locator("#mcp-owner").click();
  await expect(page.getByRole("option", { name: "Just me", exact: true })).toBeVisible();
  await expect(
    page.getByRole("option", { name: "Everyone in Example Team Organization", exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "integrations-organization-mcp-availability");
  await page.unrouteAll({ behavior: "wait" });
});

test("integration fallback icons preserve non-BMP initials", async ({ page }, testInfo) => {
  await page.route("**/rpc/connections/catalog", (route) =>
    route.fulfill({
      json: {
        json: [
          {
            connectorId: "fixture",
            slug: "unicode",
            name: "𠮷野",
            logo: null,
            connected: true,
            noAuth: false,
          },
        ],
      },
    }),
  );
  await page.route("**/rpc/connections/list", (route) => route.fulfill({ json: { json: [] } }));
  await page.route("**/rpc/connections/tools", (route) => route.fulfill({ json: { json: [] } }));
  await page.route("**/rpc/marketplace/catalog", (route) =>
    route.fulfill({
      json: {
        json: {
          entries: [
            {
              id: "openclaw",
              name: "openclaw",
              displayName: "🦞 OpenClaw",
              description: "Fixture integration",
              keywords: [],
              category: "productivity",
              logo: null,
              homepage: null,
              domains: [],
              registry: "fixture",
              source: "https://example.test/plugin",
              installedSource: "https://example.test/plugin",
              hasConnector: true,
              skillCount: 0,
            },
          ],
          unavailableRegistries: [],
          skippedEntries: 0,
        },
      },
    }),
  );
  await signup(page, `unicode-icons-${Date.now()}@rakazo.test`, "password12", "Unicode Icons");
  await completeOnboarding(page);
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Integrations", exact: true });
  await expect(dialog.getByText("🦞", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "integrations-unicode-plugin");
  const connected = dialog.getByRole("button", { name: /^\d+ connected$/ });
  await expect(connected.locator("span[aria-hidden] .place-items-center")).toHaveText("𠮷");
  await connected.click();
  const tile = dialog.getByTestId("connected-apps");
  await expect(tile.getByText("𠮷", { exact: true })).toBeVisible();
  await tile.getByRole("button", { name: "𠮷野", exact: true }).click();
  await expect(
    dialog.getByTestId("connection-detail").getByText("𠮷", { exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "integrations-unicode-connector");
});

test("an app that is also a chat app here leads to messaging settings", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/connections/catalog", (route) =>
    route.fulfill({
      json: {
        json: [
          { slug: "chatty", name: "Chatty", chatApp: true },
          { slug: "notes", name: "Notes" },
        ].map((app) => ({
          connectorId: "fixture",
          logo: null,
          connected: false,
          noAuth: false,
          ...app,
        })),
      },
    }),
  );
  await page.route("**/rpc/connections/list", (route) => route.fulfill({ json: { json: [] } }));
  await page.route("**/rpc/messaging/status", (route) =>
    route.fulfill({
      json: { json: { enabled: true, providers: ["chatty"], openSignup: false, identities: [] } },
    }),
  );
  await signup(page, `chat-app-hint-${Date.now()}@rakazo.test`, "password12", "Chat App Hint");
  await completeOnboarding(page);
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Integrations", exact: true });
  const hint = dialog.getByTestId("chat-app-hint");
  await expect(hint).toHaveCount(1);
  await expect(hint).toHaveText("Tools for your bot.Chat from Chatty");
  await captureScreenshot(page, testInfo, "integrations-chat-app-hint");
  await hint.getByRole("button", { name: "Chat from Chatty", exact: true }).click();
  await expect(dialog).toBeHidden();
});

test("Skills search explains an empty result", async ({ page }, testInfo) => {
  await page.route("**/rpc/marketplace/skillDirectorySearch", (route) =>
    route.fulfill({ json: { json: { results: [] } } }),
  );
  await signup(page, `skills-search-${Date.now()}@rakazo.test`, "password12", "Skills Search");
  await completeOnboarding(page);
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Skills", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Skills", exact: true });
  await dialog
    .getByRole("textbox", { name: "Search skills", exact: true })
    .fill("zzzz-no-matching-skill");
  // The loading spinners are statuses too, so look for this one by its words.
  await expect(
    dialog.getByRole("status").filter({ hasText: "No skills match your search." }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "skills-search-empty");
});
