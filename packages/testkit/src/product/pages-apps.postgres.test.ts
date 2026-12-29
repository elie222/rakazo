import { randomUUID } from "node:crypto";
import type { PageAppInstall, PageAppView, PageAskEvent, PageDetail } from "@rakazo/contracts";
import {
  PAGE_APP_API_PATH,
  PAGE_APP_TOKEN_PREFIX,
  SHARED_PAGE_PATH_PREFIX,
} from "@rakazo/contracts";
import { pageViewerCode } from "@rakazo/page-kit/compile";
import { expect, it } from "vitest";
import type { App } from "./pages-harness.js";
import { describePages, page, raw, signup, usePagesHarness } from "./pages-harness.js";

describePages("pages: concurrency, pagination, and page apps", () => {
  let app: App;
  const { stamp, db, holdingPageRow, lastResult, createBot, rpc, sendAndWait } = usePagesHarness(
    (handles) => {
      ({ app } = handles);
    },
  );

  it("lets only one of two saves built on the same version through", async () => {
    const cookie = await signup(app, `pages-save-race-${stamp}@rakazo.test`, "Save Racer");
    const first = await createBot(app, cookie, "First");
    const second = await createBot(app, cookie, "Second");
    await sendAndWait(app, cookie, first.id, {
      text: `call save_page with ${JSON.stringify({ title: "Race", source: page("One") })}`,
    });
    const pageId = (await lastResult(first.id))!.pageId as string;
    // A page of both bots' group: its maker saves from its own chat, the other in the group.
    const group = await rpc<{ id: string; threadId: string }>(app, cookie, "groups/create", {
      name: "Racers",
      botIds: [first.id, second.id],
    });
    await db().page.update({ where: { id: pageId }, data: { groupId: group.id } });
    const saveText = (heading: string) =>
      `call save_page with ${JSON.stringify({ pageId, source: page(heading) })}`;
    // Hold the page row until both saves have read version 1 and wait to write.
    await holdingPageRow(pageId, async (waitFor) => {
      await Promise.all([
        rpc(app, cookie, "threads/send", { botId: first.id, text: saveText("Two") }),
        rpc(app, cookie, "threads/send", {
          groupId: group.id,
          text: `@Second ${saveText("Three")}`,
          mentions: [{ kind: "bot", id: second.id }],
        }),
      ]);
      await waitFor(2);
    });
    await sendAndWait(app, cookie, first.id, { text: "hello" });
    await expect
      .poll(
        () =>
          db().run.count({
            where: {
              threadId: group.threadId,
              status: { in: ["completed", "failed", "cancelled"] },
            },
          }),
        { timeout: 20_000, interval: 100 },
      )
      .toBe(1);
    const results = await db().externalEffect.findMany({
      where: { kind: "save_page", run: { botId: { in: [first.id, second.id] } } },
      orderBy: { createdAt: "asc" },
      select: { result: true },
    });
    const outcomes = results.slice(1).map((effect) => effect.result as Record<string, unknown>);
    expect(outcomes).toHaveLength(2);
    expect(outcomes.filter((result) => result.version === 2)).toHaveLength(1);
    expect(outcomes.filter((result) => result.unchanged === true)).toEqual([
      { error: "The page changed while saving; read it again and retry.", unchanged: true },
    ]);
    expect(await db().pageVersion.count({ where: { pageId } })).toBe(2);
  });

  it("keeps a page editable after importing an export that a save raced", async () => {
    const cookie = await signup(app, `pages-export-race-${stamp}@rakazo.test`, "Export Racer");
    const bot = await createBot(app, cookie, "Builder");
    await sendAndWait(app, cookie, bot.id, {
      text: `call save_page with ${JSON.stringify({ title: "Plan", source: page("One") })}`,
    });
    const pageId = (await lastResult(bot.id))!.pageId as string;
    const confirmed = await app.request("/api/auth/confirm-identity", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ password: "test-password-123" }),
    });
    expect(confirmed.status).toBe(200);
    const { token } = await rpc<{ token: string }>(app, cookie, "export/accountToken");
    // The export has read the page at version 1 and waits on its versions while a save commits.
    const { archive } = await holdingPageRow(pageId, async (waitFor, tx) => {
      await tx.$executeRaw`LOCK TABLE page_versions IN ACCESS EXCLUSIVE MODE`;
      const archive = Promise.resolve(app.request(`/api/account/export?token=${token}`)).then(
        (response) => response.arrayBuffer(),
      );
      await waitFor(1);
      await tx.page.update({ where: { id: pageId }, data: { currentVersion: 2 } });
      await tx.pageVersion.create({
        data: { pageId, version: 2, title: "Plan", source: page("Two"), code: "" },
      });
      return { archive };
    });
    const imported = await app.request("/api/account/import", {
      method: "POST",
      headers: { cookie, origin: "http://127.0.0.1:5173", "content-type": "application/zip" },
      body: await archive,
    });
    expect(imported.status).toBe(200);
    const [space] = ((await imported.json()) as { spaces: { id: string }[] }).spaces;
    const copy = await db().page.findFirstOrThrow({ where: { spaceId: space!.id } });
    const builder = await db().bot.findFirstOrThrow({ where: { spaceId: space!.id } });
    await sendAndWait(
      app,
      cookie,
      builder.id,
      { text: `call save_page with ${JSON.stringify({ pageId: copy.id, source: page("Three") })}` },
      space!.id,
    );
    expect(await lastResult(builder.id)).toMatchObject({ pageId: copy.id, version: 2 });
  });

  it("keeps a rename that lands while a bot's untitled save is in flight", async () => {
    const cookie = await signup(app, `pages-rename-race-${stamp}@rakazo.test`, "Rename Racer");
    const bot = await createBot(app, cookie, "Builder");
    await sendAndWait(app, cookie, bot.id, {
      text: `call save_page with ${JSON.stringify({ title: "Q3 plan", source: page("One") })}`,
    });
    const pageId = (await lastResult(bot.id))!.pageId as string;
    const edits = [{ find: 'title="One"', replace: 'title="Two"' }];
    // The save has read the page and waits to write; the user's rename commits first.
    await holdingPageRow(pageId, async (waitFor, tx) => {
      await rpc(app, cookie, "threads/send", {
        botId: bot.id,
        text: `call save_page with ${JSON.stringify({ pageId, edits })}`,
      });
      await waitFor(1);
      await tx.page.update({ where: { id: pageId }, data: { title: "Budget" } });
    });
    await sendAndWait(app, cookie, bot.id, { text: "hello" });
    expect(await lastResult(bot.id)).toMatchObject({ version: 2, title: "Budget" });
    const stored = await db().page.findUniqueOrThrow({
      where: { id: pageId },
      select: { title: true, versions: { where: { version: 2 }, select: { title: true } } },
    });
    expect(stored.title).toBe("Budget");
    expect(stored.versions).toEqual([{ title: "Budget" }]);
  });

  it("pages through sidebar-pinned then unpinned pages one at a time with no gap or repeat, and finds titles", async () => {
    const cookie = await signup(app, `pages-walk-${stamp}@rakazo.test`, "Walker");
    const owner = await rpc<{ userId: string; spaceId: string }>(app, cookie, "me");
    const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 12, minute));
    const made = async (title: string, updatedAt: Date, pinPosition: number | null) =>
      (
        await db().page.create({
          data: {
            spaceId: owner.spaceId,
            userId: owner.userId,
            title,
            updatedAt,
            versions: {
              create: { version: 1, title, source: page(title), code: pageViewerCode(page(title)) },
            },
            ...(pinPosition === null
              ? {}
              : {
                  sidebarPins: {
                    create: { spaceId: owner.spaceId, userId: owner.userId, position: pinPosition },
                  },
                }),
          },
        })
      ).id;
    // Two pinned in sidebar order, then three unpinned of which two share one updatedAt.
    const order = [
      await made("Pinned first", at(1), 1024),
      await made("Pinned second", at(8), 2048),
      await made("Newest", at(7), null),
    ];
    const tied = [await made("Tie A", at(3), null), await made("Tie B", at(3), null)];
    order.push(...tied.sort().reverse(), await made("Zeta oldest", at(2), null));

    const walked: string[] = [];
    const pinned: string[] = [];
    let cursor: string | null = null;
    do {
      const step: {
        items: { id: string; pinned: boolean }[];
        nextCursor: string | null;
      } = await rpc(app, cookie, "pages/list", { limit: 1, ...(cursor ? { cursor } : {}) });
      walked.push(...step.items.map((item) => item.id));
      pinned.push(...step.items.filter((item) => item.pinned).map((item) => item.id));
      cursor = step.nextCursor;
    } while (cursor && walked.length < 20);
    expect(walked).toEqual(order);
    expect(pinned).toEqual(order.slice(0, 2));

    const found = await rpc<{ items: { title: string }[] }>(app, cookie, "pages/list", {
      query: "zETA",
    });
    expect(found.items.map((item) => item.title)).toEqual(["Zeta oldest"]);
  });

  it("answers every unusable token alike and throttles one address", async () => {
    const answers = new Set<string>();
    for (const token of [
      "short",
      "x".repeat(43),
      `${"x".repeat(42)}!`,
      `${"x".repeat(35)}%2f..%2f`,
    ]) {
      const response = await app.request(`${SHARED_PAGE_PATH_PREFIX}${token}`);
      answers.add(
        `${response.status} ${response.headers.get("cache-control")} ${await response.text()}`,
      );
    }
    expect([...answers]).toEqual(['404 no-store {"error":"Not found"}']);
    let last = 0;
    for (let i = 0; i < 125 && last !== 429; i++) {
      last = (await app.request(`${SHARED_PAGE_PATH_PREFIX}${"y".repeat(43)}`)).status;
    }
    expect(last).toBe(429);
  });

  it("lets an installed page app read and save only its own page until it is removed", async () => {
    const owner = await signup(app, `app-owner-${stamp}@example.test`, "Owner");
    const outsider = await signup(app, `app-outsider-${stamp}@example.test`, "Outsider");
    const bot = await createBot(app, owner, "App bot");
    const save = async (args: Record<string, unknown>) => {
      await sendAndWait(app, owner, bot.id, {
        text: `call save_page with ${JSON.stringify(args)}`,
      });
      return (await lastResult(bot.id)) as { pageId: string };
    };
    const { pageId } = await save({
      title: "Deals",
      source: page("Deals"),
      icon: "rocket",
      iconColor: "green",
    });
    const other = await save({ title: "Other", source: page("Other") });
    expect((await raw(app, outsider, "pageApps/install", { pageId, abilities: [] })).status).toBe(
      404,
    );
    const installed = await rpc<PageAppInstall>(app, owner, "pageApps/install", {
      pageId,
      abilities: ["notify"],
    });
    expect(installed).toMatchObject({ title: "Deals", icon: "rocket", iconColor: "green" });
    const call = (path = "", init: RequestInit = {}, token = installed.token) =>
      app.request(`${PAGE_APP_API_PATH}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      });

    const view = (await (await call()).json()) as PageAppView;
    // Asked for, but this version never calls notify, so nothing is approved yet.
    expect(view).toMatchObject({ appId: installed.appId, approved: [] });
    expect(view.page).toMatchObject({ id: pageId, title: "Deals" });
    const saved = await call("/state", {
      method: "PUT",
      body: JSON.stringify({ values: { done: true } }),
    });
    expect(saved.status).toBe(200);
    expect((await rpc<PageDetail>(app, owner, "pages/get", { pageId })).readerState).toEqual({
      done: true,
    });
    const question = () =>
      call("/ask", {
        method: "POST",
        body: JSON.stringify({ text: "Next?", clientNonce: "app-ask-1" }),
      });
    expect((await question()).status).toBe(403);
    const approved = await call("/abilities", {
      method: "PUT",
      body: JSON.stringify({ abilities: ["ask", "notify"] }),
    });
    expect(await approved.json()).toEqual({ approved: [] });
    expect(await (await call()).json()).toMatchObject({ approved: [] });

    // The token names one page: nothing in it reaches the owner's other pages or session routes.
    const forged = `${PAGE_APP_TOKEN_PREFIX}${"x".repeat(43)}`;
    expect((await call("", {}, forged)).status).toBe(401);
    expect(
      (
        await app.request(`/rpc/pages/get`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${installed.token}`,
            "content-type": "application/json",
            origin: "http://127.0.0.1:5173",
          },
          body: JSON.stringify({ json: { pageId: other.pageId } }),
        })
      ).status,
    ).toBe(401);

    expect((await call("", { method: "DELETE" })).status).toBe(200);
    expect((await call()).status).toBe(401);

    const again = await rpc<PageAppInstall>(app, owner, "pageApps/install", {
      pageId,
      abilities: [],
    });
    await rpc(app, owner, "pages/remove", { pageId });
    expect((await call("", {}, again.token)).status).toBe(401);
  });

  it("keeps an existing app's approval when a new page version adds an ability", async () => {
    const owner = await signup(app, `app-upgrade-${stamp}@example.test`, "Owner");
    const bot = await createBot(app, owner, "Upgrade bot");
    const source =
      'const App = () => <Page title="Updates"><Button label="Notify" onClick={() => notify("Ready")} /></Page>;\nexport default App;\n';
    await sendAndWait(app, owner, bot.id, {
      text: `call save_page with ${JSON.stringify({ title: "Updates", source })}`,
    });
    const { pageId } = (await lastResult(bot.id)) as { pageId: string };
    const installed = await rpc<PageAppInstall>(app, owner, "pageApps/install", {
      pageId,
      abilities: ["notify"],
    });
    await sendAndWait(app, owner, bot.id, {
      text: `call save_page with ${JSON.stringify({
        pageId,
        source: source.replace(
          "</Page>",
          '<Button label="Ask" onClick={() => askBot("Next?")} /></Page>',
        ),
      })}`,
    });
    const headers = {
      authorization: `Bearer ${installed.token}`,
      "content-type": "application/json",
    };
    const view = await app.request(PAGE_APP_API_PATH, { headers });
    expect(await view.json()).toMatchObject({
      appId: installed.appId,
      approved: ["notify"],
      page: { version: 2, abilities: ["ask", "notify"] },
    });
    const updated = await app.request(`${PAGE_APP_API_PATH}/abilities`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ abilities: ["notify", "ask"] }),
    });
    expect(await updated.json()).toEqual({ approved: ["ask", "notify"] });
    expect(
      await db().pageApp.findUnique({
        where: { id: installed.appId },
        select: { abilities: true },
      }),
    ).toEqual({ abilities: ["ask", "notify"] });
  });

  it("installs with the version that wins a concurrent publication", async () => {
    const owner = await signup(app, `app-install-version-${stamp}@example.test`, "Owner");
    const bot = await createBot(app, owner, "Install bot");
    const source =
      'const App = () => <Page title="Plan"><Button label="Ask" onClick={() => askBot("Next?")} /></Page>;\nexport default App;\n';
    await sendAndWait(app, owner, bot.id, {
      text: `call save_page with ${JSON.stringify({ title: "Plan", source })}`,
    });
    const { pageId } = (await lastResult(bot.id)) as { pageId: string };
    const { installing } = await holdingPageRow(pageId, async (waitFor, tx) => {
      const installing = rpc<PageAppInstall>(app, owner, "pageApps/install", {
        pageId,
        abilities: ["ask"],
      });
      await waitFor(1);
      await tx.pageVersion.create({
        data: { pageId, version: 2, title: "Plan", source: page("Plan"), code: "" },
      });
      await tx.page.update({ where: { id: pageId }, data: { currentVersion: 2 } });
      return { installing };
    });
    const installed = await installing;
    expect(
      await db().pageApp.findUnique({
        where: { id: installed.appId },
        select: { abilities: true },
      }),
    ).toEqual({ abilities: [] });
  });

  it("ends an installed app with the sign-in that installed it", async () => {
    const owner = await signup(app, `app-session-${stamp}@example.test`, "Owner");
    const bot = await createBot(app, owner, "Session bot");
    await sendAndWait(app, owner, bot.id, {
      text: `call save_page with ${JSON.stringify({ title: "Mine", source: page("Mine") })}`,
    });
    const { pageId } = (await lastResult(bot.id)) as { pageId: string };
    const installed = await rpc<PageAppInstall>(app, owner, "pageApps/install", {
      pageId,
      abilities: [],
    });
    const read = () =>
      app.request(PAGE_APP_API_PATH, { headers: { authorization: `Bearer ${installed.token}` } });
    expect((await read()).status).toBe(200);
    await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie: owner, origin: "http://127.0.0.1:5173" },
    });
    expect((await read()).status).toBe(401);
  });

  it("streams an installed app's question to the page's bot and back", async () => {
    const owner = await signup(app, `app-asker-${stamp}@example.test`, "Asker");
    const bot = await createBot(app, owner, "Asked bot");
    const source =
      'const App = () => <Page title="Ask"><Button label="Ask" onClick={() => askBot("Next?")} /></Page>;\nexport default App;\n';
    await sendAndWait(app, owner, bot.id, {
      text: `call save_page with ${JSON.stringify({ title: "Ask", source })}`,
    });
    const { pageId } = (await lastResult(bot.id)) as { pageId: string };
    const installed = await rpc<PageAppInstall>(app, owner, "pageApps/install", {
      pageId,
      abilities: ["ask"],
    });
    const response = await app.request(`${PAGE_APP_API_PATH}/ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${installed.token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "Next?", clientNonce: "app-ask-stream" }),
    });
    expect(response.status).toBe(200);
    const events = (await response.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as PageAskEvent);
    expect(events.at(-1)).toMatchObject({ kind: "answer", text: expect.any(String) });
  });

  it("starts a Page's routine once, recovers that run after the Page changes, and asks again when a skill changed", async () => {
    const owner = await signup(app, `page-runner-${stamp}@example.test`, "Runner");
    const bot = await createBot(app, owner, "Run bot");
    const skill = (body: string) => `---\nname: garden\ndescription: Waters\n---\n\n${body}\n`;
    const { id: skillId } = await rpc<{ id: string }>(app, owner, "agentSkills/create", {
      content: skill("Water the beds."),
    });
    const routine = await rpc<{ id: string }>(app, owner, "routines/create", {
      botId: bot.id,
      name: "Refresh",
      prompt: "@garden now",
      crons: ["0 9 * * 1"],
      timezone: "UTC",
      notify: false,
      active: false,
    });
    const source = page("Garden");
    await sendAndWait(app, owner, bot.id, {
      text: `call save_page with ${JSON.stringify({ title: "Garden", source })}`,
    });
    const { pageId } = (await lastResult(bot.id)) as { pageId: string };
    const confirm = async (version: number) => {
      const target = { pageId, version, routineId: routine.id };
      const { revision } = await rpc<{ revision: string }>(
        app,
        owner,
        "pages/routineAction",
        target,
      );
      return (clientNonce: string) => ({ ...target, revision, clientNonce });
    };

    const first = await confirm(1);
    const nonce = randomUUID();
    const started = await rpc<{ runId: string }>(app, owner, "routines/runFromPage", first(nonce));
    await db().page.update({
      where: { id: pageId },
      data: {
        currentVersion: 2,
        versions: { create: { title: "Garden", source, code: pageViewerCode(source), version: 2 } },
      },
    });
    // The reply was lost and the Page was published again: the retry still finds its run.
    await expect(rpc(app, owner, "routines/runFromPage", first(nonce))).resolves.toMatchObject({
      runId: started.runId,
    });
    // A new run for the old version is refused.
    expect((await raw(app, owner, "routines/runFromPage", first(randomUUID()))).status).toBe(409);

    // Editing a skill the prompt names changes what would run, so the confirmation is stale.
    const second = await confirm(2);
    await rpc(app, owner, "agentSkills/update", {
      skillId,
      content: skill("Water nothing."),
    });
    expect((await raw(app, owner, "routines/runFromPage", second(randomUUID()))).status).toBe(409);
    const third = await confirm(2);
    await rpc(app, owner, "routines/runFromPage", third(randomUUID()));
  });
});
