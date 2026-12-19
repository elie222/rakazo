import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openNewGroup,
  rpc,
  signup,
} from "../helpers/helpers";

async function createBot(page: Page, name: string) {
  return createNamedBot(page, name);
}

test("create group from + and see two bots in one transcript", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `group-${stamp}@rakazo.test`, "password12", "Group E2E");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const researcherId = await createBot(page, "Researcher");
  const writerId = await createBot(page, "Research Writer");

  await openNewGroup(page);
  await page.getByLabel("Name").fill("Draft team");
  const panel = page.getByTestId("side-panel");
  await panel.getByRole("checkbox", { name: "Add Researcher to the group" }).click();
  await panel.getByRole("checkbox", { name: "Add Research Writer to the group" }).click();
  await captureScreenshot(page, testInfo, "group-creation");
  await page.route("**/rpc/groups/create", async (route) => route.abort("failed"));
  await page.getByRole("button", { name: "Create group", exact: true }).click();
  await expect(panel.getByRole("alert")).toHaveText("Could not reach the server");
  await expect(page.getByRole("button", { name: "Create group", exact: true })).toBeEnabled();
  await page.unroute("**/rpc/groups/create");
  await page.getByRole("button", { name: "Create group", exact: true }).click();
  await page.waitForURL(/\/app\/g\/[^/]+$/);
  const groupUrl = page.url();
  const draftGroupId = new URL(groupUrl).pathname.split("/").at(-1)!;
  const reviewGroup = await rpc<{ id: string }>(page, "groups/create", {
    name: "Review team",
    botIds: [researcherId, writerId],
  });
  await rpc(page, "voice/connect", {
    provider: "scripted",
    apiKey: "fake-group-voice-key",
  });
  await page.reload();
  await expect(page).toHaveURL(groupUrl);
  await expect(page.getByRole("combobox", { name: "Message Draft team" })).toBeVisible();

  const groups = await rpc<
    Array<{
      id: string;
      members: Array<{ botId: string; name: string; color: string; status?: string }>;
    }>
  >(page, "groups/list", {});
  const groupSnapshot = await rpc<{
    members?: Array<{ botId: string; name: string; color: string; status?: string }>;
  }>(page, "threads/get", { groupId: draftGroupId });
  await page.route("**/rpc/groups/list", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: groups.map((group) => ({
          ...group,
          members: group.members.map((member, index) => ({
            ...member,
            status: index === 0 ? "running" : "idle",
          })),
        })),
      }),
    });
  });
  await page.route("**/rpc/threads/get", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          ...groupSnapshot,
          members: groupSnapshot.members?.map((member, index) => ({
            ...member,
            status: index === 0 ? "running" : "idle",
          })),
        },
      }),
    });
  });
  await page.reload();
  // Anchor ^ so Now/Recent activity rows ("Bot, Draft team, …") do not match.
  const groupAvatar = page
    .locator("aside")
    .first()
    .getByRole("button", { name: /^Draft team/ })
    .locator(".rakazo-group-avatar");
  await expect(groupAvatar).toBeVisible();
  await expect(groupAvatar.locator(".rakazo-organic-avatar")).toHaveCount(2);
  const workingAvatar = groupAvatar.locator('[data-working="true"]');
  await expect(workingAvatar).toHaveCount(1);
  await expect(workingAvatar.locator(".rakazo-mascot-avatar-body-working")).toHaveCSS(
    "animation-name",
    /rakazo-mascot-/,
  );
  await captureScreenshot(page, testInfo, "group-avatar-active");
  await page.unroute("**/rpc/groups/list");
  await page.unroute("**/rpc/threads/get");
  await page.reload();

  // The route header renders before bootstrap finishes restoring the group.
  // Wait for its composer before opening a panel that bootstrap may reset.
  await expect(page.getByRole("combobox", { name: "Message Draft team" })).toBeVisible();
  const groupPill = page.getByTestId("bot-settings-trigger");
  if ((await groupPill.getAttribute("aria-expanded")) !== "true") await groupPill.click();
  const desktopSettings = page.getByTestId("side-panel");
  const groupName = desktopSettings.getByRole("textbox", { name: "Name", exact: true });
  await groupName.fill("Unsaved Draft team name");
  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: /^Review team/ }).click();
  await expect(page.getByRole("combobox", { name: "Message Review team" })).toBeVisible();
  await expect(desktopSettings).toHaveAttribute("data-panel", "closed");
  await sidebar.getByRole("button", { name: /^Draft team/ }).click();
  await expect(groupName).toHaveValue("Draft team");
  await page.route("**/rpc/groups/update", async (route) => route.abort("failed"));
  await desktopSettings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(desktopSettings.getByRole("alert")).toHaveText("Could not reach the server");
  await expect(desktopSettings.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await page.unroute("**/rpc/groups/update");
  await desktopSettings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(desktopSettings).not.toBeVisible();

  await page
    .getByRole("combobox", { name: "Message Draft team" })
    .fill("@Researcher unfinished draft");
  await sidebar.getByRole("button", { name: /^Review team/ }).click();
  await expect(page.getByRole("combobox", { name: "Message Review team" })).toHaveValue("");
  await sidebar.getByRole("button", { name: /^Draft team/ }).click();
  await expect(page.getByRole("combobox", { name: "Message Draft team" })).toHaveValue(
    "@Researcher unfinished draft",
  );

  const composer = page.getByRole("combobox", { name: "Message Draft team" });
  const wordSpacing = await composer.evaluate((field) => getComputedStyle(field).wordSpacing);
  // Where the drawn draft shows the first letter after its nth @, chip or not.
  const nameX = (nth: number) =>
    composer.evaluate((field, nth) => {
      const mirror = field.parentElement!.querySelector<HTMLElement>("[inert]")!;
      let offset = -1;
      for (let i = 0; i <= nth; i++) offset = mirror.textContent!.indexOf("@", offset + 1);
      offset += 1;
      const walker = document.createTreeWalker(mirror, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node as Text;
        if (offset < text.length) {
          const range = document.createRange();
          range.setStart(text, offset);
          range.setEnd(text, offset + 1);
          return range.getBoundingClientRect().x;
        }
        offset -= text.length;
      }
      throw new Error(`No name after @ ${nth}`);
    }, nth);
  // Typing, picking and deleting the space after a mention must not move the name.
  const expectStableName = async (nth: number, typed: number) =>
    expect(Math.abs((await nameX(nth)) - typed)).toBeLessThan(0.5);
  await composer.fill("@Res");
  await captureScreenshot(page, testInfo, "group-mention-picker");
  const leadingTyped = await nameX(0);
  await page.getByRole("option", { name: "@Research Writer", exact: true }).click();
  const leading = page.getByTestId("mention-chip").filter({ hasText: "Research Writer" });
  await expect(leading).toBeVisible();
  await expectStableName(0, leadingTyped);
  await composer.press("Backspace");
  await expect(composer).toHaveValue("@Research Writer");
  await expect(leading).toBeVisible();
  await expectStableName(0, leadingTyped);
  await composer.pressSequentially(" turn the sources into a draft. @Res");
  const inlineTyped = await nameX(1);
  await page.getByRole("option", { name: "@Researcher", exact: true }).click();
  const mention = page.getByTestId("mention-chip").filter({ hasText: "Researcher" });
  await expect(mention).toBeVisible();
  await expectStableName(1, inlineTyped);
  await composer.press("Backspace");
  await expect(mention).toBeVisible();
  await expectStableName(1, inlineTyped);
  await composer.pressSequentially(" ");
  await expectStableName(0, leadingTyped);
  await expect(composer).toHaveCSS("word-spacing", wordSpacing);
  await expect(mention).toHaveCSS("word-spacing", wordSpacing);
  await captureScreenshot(page, testInfo, "group-inline-mentions");

  // A multiword chip must wrap like the same plain draft, including the caret after it.
  const positions = await leading.evaluate((chip) => {
    const mirror = chip.closest<HTMLElement>("[inert]")!;
    const plain = mirror.cloneNode(false) as HTMLElement;
    plain.textContent = mirror.textContent;
    mirror.after(plain);
    const width = mirror.style.width;
    const end = (node: Node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      range.collapse(false);
      const { x, y } = range.getBoundingClientRect();
      return { x, y };
    };
    try {
      mirror.style.width = plain.style.width = "110px";
      const prefix = plain.firstChild! as Text;
      prefix.splitText(chip.textContent!.length);
      return {
        lines: chip.getClientRects().length,
        chipEnd: end(chip.lastChild!),
        plainEnd: end(prefix),
        actual: end(mirror.lastChild!),
        expected: end(plain.lastChild!),
      };
    } finally {
      mirror.style.width = width;
      plain.remove();
    }
  });
  expect(positions.lines).toBeGreaterThan(1);
  expect(Math.abs(positions.chipEnd.x - positions.plainEnd.x)).toBeLessThan(1);
  expect(positions.actual.y).toBe(positions.expected.y);
  expect(Math.abs(positions.actual.x - positions.expected.x)).toBeLessThan(1);

  // Start browser composition without depending on the runner's OS input method.
  const draft = await composer.inputValue();
  const cdp = await page.context().newCDPSession(page);
  await composer.focus();
  await cdp.send("Input.imeSetComposition", {
    text: "にほんご",
    selectionStart: 4,
    selectionEnd: 4,
  });
  await expect(composer).toHaveValue(`${draft}にほんご`);
  await expect(composer).not.toHaveCSS("color", "rgba(0, 0, 0, 0)");
  await expect(mention).toBeVisible();
  // Hiding the native glyphs must not change any pixels under the chip.
  const nativeHidden = await mention.screenshot({
    animations: "disabled",
    style: "textarea { -webkit-text-fill-color: transparent !important; }",
  });
  expect((await mention.screenshot({ animations: "disabled" })).equals(nativeHidden)).toBe(true);
  await captureScreenshot(page, testInfo, "group-composer-ime");
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  await cdp.detach();
  await expect(composer).toHaveValue(draft);
  await expect(composer).toHaveCSS("color", "rgba(0, 0, 0, 0)");
  await expect(mention).toBeVisible();

  // Typing keeps the picked chips; filling the field would replace them with plain text.
  await composer.press("ControlOrMeta+End");
  await composer.pressSequentially("gather sources.");
  await expect(mention).toBeVisible();
  // How a chip sits among the words around it, so the sent chip can match the composer's.
  const chipGeometry = (chip: Locator) =>
    chip.evaluate((element) => {
      let outer: Node = element;
      while (!outer.nextSibling) outer = outer.parentNode!;
      const range = document.createRange();
      range.setStart(outer.nextSibling!, 1);
      range.setEnd(outer.nextSibling!, 2);
      const box = element.getBoundingClientRect();
      return {
        width: box.width,
        height: box.height,
        gap: range.getBoundingClientRect().x - box.right,
      };
    });
  const composerChip = await chipGeometry(mention);
  await composer.press("Enter");

  await expect(page.getByTestId("transcript")).toContainText(/handled|on it|gather/i, {
    timeout: 60_000,
  });
  const transcript = page.getByTestId("transcript");
  await expect(transcript.getByText("Researcher", { exact: true }).first()).toBeVisible();
  await expect(transcript.getByText("Research Writer", { exact: true }).first()).toBeVisible();
  const sentChip = await chipGeometry(
    transcript.getByTestId("sent-mention").filter({ hasText: "Researcher" }).first(),
  );
  for (const key of ["width", "height", "gap"] as const)
    expect(Math.abs(sentChip[key] - composerChip[key]), key).toBeLessThan(0.5);
  const researcherMessage = transcript
    .locator("[data-message-id]")
    .filter({ has: page.getByText("Researcher", { exact: true }) })
    .filter({ has: page.getByTestId("message-bot-bubble") })
    .first();
  await researcherMessage.hover();
  await researcherMessage.getByRole("button", { name: "More" }).click();
  const [speechRequest] = await Promise.all([
    page.waitForRequest(
      (request) => request.url().includes("/api/voice/speak") && request.method() === "POST",
    ),
    page.getByRole("menuitem", { name: "Read aloud" }).click(),
  ]);
  expect(speechRequest.postDataJSON()).toMatchObject({ botId: researcherId });
  await captureScreenshot(page, testInfo, "group-transcript");

  await composer.fill("@Res");
  await page.getByRole("option", { name: "@Research Writer", exact: true }).click();
  await expect(
    page.getByTestId("mention-chip").filter({ hasText: "Research Writer" }),
  ).toBeVisible();
  await composer.pressSequentially("ask me which city to use");
  await composer.press("Enter");
  // threads/get can observe waiting_input before the shell realtime feed paints the ask card.
  await expect
    .poll(
      async () => {
        const snapshot = await rpc<{ run?: { status: string } | null }>(page, "threads/get", {
          groupId: draftGroupId,
        });
        return snapshot.run?.status ?? null;
      },
      { timeout: 60_000 },
    )
    .toBe("waiting_input");
  const cityAsk = page.locator("p").filter({ hasText: /^Which city should I use\?$/ });
  if ((await cityAsk.count()) === 0) {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("combobox", { name: "Message Draft team" })).toBeVisible({
      timeout: 15_000,
    });
  }
  await expect(cityAsk).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Edit first" })).toHaveCount(0);
  await composer.fill("Paris");
  await composer.press("Enter");
  const cityAnswer = page.getByTestId("message-user-bubble").filter({ hasText: /^Paris$/ });
  await expect(cityAnswer).toBeVisible({ timeout: 30_000 });
  const answeredQuestion = page
    .getByTestId("question-card")
    .filter({ hasText: "Which city should I use?" });
  await expect(answeredQuestion).toHaveCSS("opacity", "1");
  await expect(answeredQuestion).not.toContainText("Paris");
  await captureScreenshot(page, testInfo, "answered-question-composer-reply");

  const firstMessage = transcript.locator("[data-message-id]").first();
  await firstMessage.hover();
  const replyButton = firstMessage.getByRole("button", { name: "Reply" });
  await expect(replyButton).toBeVisible();
  await replyButton.click();
  const excerpt = await firstMessage.getByTestId("message-user-bubble").innerText();
  await expect(page.getByTestId("reply-chip")).toContainText(`You: ${excerpt.split(/\r?\n/u)[0]}`);
  await expect(
    page.getByTestId("reply-chip").getByRole("button", { name: "Cancel reply" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel reply" }).click();

  let releaseReviewSnapshot!: () => void;
  let sawReviewSnapshot!: () => void;
  const reviewSnapshotReleased = new Promise<void>((resolve) => {
    releaseReviewSnapshot = resolve;
  });
  const reviewSnapshotIntercepted = new Promise<void>((resolve) => {
    sawReviewSnapshot = resolve;
  });
  await page.route("**/rpc/threads/{get,head}", async (route) => {
    if (route.request().postData()?.includes(reviewGroup.id) !== true) {
      await route.continue();
      return;
    }
    sawReviewSnapshot();
    await reviewSnapshotReleased;
    await route.continue();
  });
  await sidebar.getByRole("button", { name: /^Review team/ }).click();
  await reviewSnapshotIntercepted;
  await expect(page).toHaveURL(new RegExp(`/app/g/${reviewGroup.id}$`));
  await expect(page.getByTestId("transcript").getByTestId("ask-answer")).toHaveCount(0);
  releaseReviewSnapshot();
  await expect(page.getByRole("combobox", { name: "Message Review team" })).toBeVisible();
  await page.unroute("**/rpc/threads/{get,head}");
  await sidebar.getByRole("button", { name: /^Draft team/ }).click();
  await expect(cityAnswer).toBeVisible();

  await composer.fill(
    "@Researcher write path notes/group-preview.md and attach it to the thread says # Group artifact",
  );
  await composer.press("Enter");
  const groupMarkdown = page.getByRole("button", { name: "Preview group-preview.md" });
  await expect(groupMarkdown).toBeVisible({ timeout: 30_000 });
  await groupMarkdown.click();
  const markdownDialog = page.getByRole("dialog", { name: "group-preview.md" });
  await expect(markdownDialog.getByRole("heading", { name: "Group artifact" })).toBeVisible();
  await markdownDialog.getByRole("button", { name: "Close preview" }).click();

  await expect(page.getByTestId("chat-top-fade")).toBeVisible();
  await transcript.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const originalTheme = await page.locator("html").getAttribute("data-theme");
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (value) => document.documentElement.setAttribute("data-theme", value),
      theme,
    );
    await captureScreenshot(page, testInfo, `chat-top-fade-scrolled-${theme}`);
  }
  await page.evaluate((theme) => {
    if (theme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", theme);
  }, originalTheme);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
  await expect(page.getByTestId("app-rail")).toHaveCount(0);
  const transcriptBox = await transcript.boundingBox();
  expect(transcriptBox?.x).toBeLessThanOrEqual(16);
  expect(transcriptBox?.width).toBeGreaterThan(390 - 24);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByRole("button", { name: "Close navigation" })).toBeVisible();
  await page.getByRole("button", { name: "Close navigation" }).click();
  await page.getByTestId("bot-settings-trigger").click();
  const settings = page.getByTestId("side-panel");
  await expect(settings).toHaveAttribute("data-panel", "group-settings");
  expect((await settings.boundingBox())?.width).toBeLessThanOrEqual(390);
  await captureScreenshot(page, testInfo, "group-settings-mobile");
  await settings.getByRole("button", { name: "Delete group", exact: true }).click();
  const confirmDelete = page.getByRole("alertdialog", { name: "Delete Draft team?" });
  await expect(confirmDelete).toBeVisible();
  await captureScreenshot(page, testInfo, "group-settings-delete-confirm-mobile");
  await page.keyboard.press("Escape");
  await expect(confirmDelete).toHaveCount(0);
  await expect(settings).toHaveAttribute("data-panel", "group-settings");
  await page.keyboard.press("Escape");
  await expect(settings).toHaveAttribute("data-panel", "closed");
  await page.getByTestId("bot-settings-trigger").click();
  await settings.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(settings).toHaveAttribute("data-panel", "closed");
  await expect(page.getByRole("combobox", { name: "Message Draft team" })).toBeVisible();

  await rpc(page, "groups/remove", { groupId: reviewGroup.id });
  await page.goto(`/app/g/${reviewGroup.id}`);
  await page.waitForURL(/\/app\/(?!g\/)[^/]+$/);
  await expect(page.getByRole("combobox", { name: /Message/ })).toBeVisible();
});

test("subagents keep group approvals answerable across reload while conversation continues", async ({
  page,
}, testInfo) => {
  await signup(page, `group-subagent-${Date.now()}@rakazo.test`, "password12", "Group Delegation");
  await completeOnboarding(page);
  const researcherId = await createBot(page, "Researcher");
  const writerId = await createBot(page, "Writer");
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Delegation team",
    botIds: [researcherId, writerId],
  });
  await rpc(page, "autoReview/set", { mode: "ask" });
  await rpc(page, "approvalRules/set", {
    effect: "require_approval",
    matchKind: "tool",
    matchValue: "web_fetch",
  });
  await page.goto(`/app/g/${group.id}`);
  const composer = page.getByRole("combobox", { name: "Message Delegation team" });
  await composer.fill(
    "@Researcher delegate to a helper: fetch https://group-approval.rakazo.test/notes",
  );
  await page.keyboard.press("Enter");
  const allow = page.getByRole("button", { name: "Allow once", exact: true });
  await expect(allow).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(allow).toBeVisible();
  await expect(allow).toBeEnabled();
  await composer.fill("@Researcher this is a safe test");
  await page.keyboard.press("Enter");
  await expect(
    page.getByTestId("message-bot-bubble").getByText("Running the taught skill", { exact: false }),
  ).toBeVisible();
  await expect(allow).toBeEnabled();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "group-subagent-approval-chat-free");
  await allow.click();
  await expect(page.getByTestId("subagent-card")).toContainText("Completed", { timeout: 30_000 });
  await expect(allow).toBeHidden();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "group-subagent-completed");
});
