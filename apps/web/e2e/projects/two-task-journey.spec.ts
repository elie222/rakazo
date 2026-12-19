import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { test as base, expect } from "@playwright/test";
import type { DedicatedApi } from "../helpers/dedicated-api";
import { startDedicatedApi } from "../helpers/dedicated-api";
import {
  chooseOption,
  clickAndWaitForRpc,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

const execute = promisify(execFile);

const test = base.extend<{ projectsApi: DedicatedApi }>({
  projectsApi: [
    async ({ page: _page }, use, testInfo) => {
      const root = testInfo.outputPath("repositories");
      await mkdir(root);
      const api = await startDedicatedApi(root);
      try {
        await use(api);
      } finally {
        await api.stop();
      }
    },
    { timeout: 120_000 },
  ],
});

test.skip(
  !process.env.E2E_API_DATABASE_URL || process.env.AGENT_RUNTIME !== "scripted",
  "run through pnpm test:e2e, which provides the database and the workspace roots",
);

type ProjectTask = { title: string; file: string; marker: string; line: string };

function projectTask(title: string, file: string): ProjectTask {
  const marker = randomUUID();
  return { title, file, marker, line: `${title} ${marker}` };
}

test("one bot works two Projects tasks in isolation, and both survive an API restart", async ({
  page,
  projectsApi,
}, testInfo) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(20_000);
  const alpha = projectTask("Alpha notes", "alpha.md");
  const beta = projectTask("Beta notes", "beta.md");
  const feedback = `Shorten this line ${randomUUID()}`;

  await signup(page, `projects-${randomUUID()}@rakazo.test`, "password12", "Projects Journey");
  await completeOnboarding(page);
  await rpc(page, "preferences/update", { labToggle: { feature: "projects", enabled: true } });
  const { current: space } = await rpc<{ current: { id: string; bots: { name: string }[] } }>(
    page,
    "spaces/list",
    {},
  );
  expect(space.bots).toHaveLength(1);
  const botName = space.bots[0]!.name;
  await enableProjectsAsOperator(space.id);
  const repository = await seedRepository(projectsApi.root);

  await projectsApi.serve(page);
  await page.goto("/app/projects");
  await page.getByRole("button", { name: "Open project", exact: true }).first().click();
  const openDialog = page.getByRole("dialog");
  await chooseOption(openDialog.locator("#dev-project-repo"), `${repository.name} (main)`);
  await clickAndWaitForRpc(
    page,
    openDialog.getByRole("button", { name: "Open project", exact: true }),
    "devWorkspace/projects/create",
  );

  for (const task of [alpha, beta]) {
    await page.getByRole("button", { name: "New task", exact: true }).first().click();
    const taskDialog = page.getByRole("dialog");
    await expect(taskDialog.locator("#dev-task-bot")).toContainText(botName);
    await taskDialog.locator("#dev-task-title").fill(task.title);
    await taskDialog
      .locator("#dev-task-prompt")
      .fill(`Plan it: create ${task.file} containing "${task.line}".`);
    await clickAndWaitForRpc(
      page,
      taskDialog.getByRole("button", { name: "Create task", exact: true }),
      "devWorkspace/tasks/create",
    );
    await expect(inspector(page).getByText(`Create ${task.file} containing`)).toBeVisible();
  }

  for (const task of [alpha, beta]) {
    await openTask(page, task);
    await expect(inspector(page).getByRole("tab", { name: "Changes (0)" })).toBeVisible();
    await clickAndWaitForRpc(
      page,
      inspector(page).getByRole("button", { name: "Approve plan v1", exact: true }),
      "devWorkspace/plans/approve",
    );
    await clickAndWaitForRpc(
      page,
      inspector(page).getByRole("button", { name: "Continue implementing", exact: true }),
      "threads/send",
    );
    await inspector(page).getByRole("tab", { name: "Changes (1)" }).click();
    await expect(inspector(page).getByRole("button", { name: task.line })).toBeVisible();
  }
  await expectTaskIsolated(page, alpha, [beta.marker]);
  await expectTaskIsolated(page, beta, [alpha.marker]);

  await openTask(page, alpha);
  await inspector(page).getByRole("tab", { name: "Changes (1)" }).click();
  await inspector(page).getByRole("button", { name: alpha.line }).click();
  await inspector(page).getByLabel("Line feedback comment").fill(feedback);
  await clickAndWaitForRpc(
    page,
    inspector(page).getByRole("button", { name: "Send feedback", exact: true }),
    "devWorkspace/feedback/submit",
  );
  await expect(conversation(page).getByText(`Noted on ${alpha.file}: ${feedback}`)).toBeVisible();
  await expectFeedbackAnchored(page, alpha, feedback);

  await inspector(page).getByRole("tab", { name: "Plan" }).click();
  await clickAndWaitForRpc(
    page,
    inspector(page).getByRole("button", { name: "Approve checks", exact: true }),
    "devWorkspace/plans/approve",
  );
  await runBuiltInCheck(page, 1);

  const patchBeforeRestart = await exportPatch(page);
  expect(patchBeforeRestart).toContain(`+${alpha.line}`);
  expect(patchBeforeRestart).not.toContain(beta.file);
  const patchFile = testInfo.outputPath("alpha.patch");
  await writeFile(patchFile, patchBeforeRestart);
  await git(repository.path, "apply", "--check", patchFile);

  await page.goto("about:blank");
  await projectsApi.restart();
  await page.goto("/app/projects");

  await expectTaskIsolated(page, alpha, [beta.marker]);
  await expect(conversation(page).getByText(`Noted on ${alpha.file}: ${feedback}`)).toBeVisible();
  await expectFeedbackAnchored(page, alpha, feedback);
  expect(await exportPatch(page)).toBe(patchBeforeRestart);
  // A second run reads the restored worktree, which must still match the saved candidate.
  await runBuiltInCheck(page, 2);
  await expectTaskIsolated(page, beta, [alpha.marker, feedback]);

  expect(await git(repository.path, "status", "--porcelain")).toBe("");
  expect(await git(repository.path, "rev-parse", "HEAD")).toBe(repository.head);
});

function inspector(page: Page) {
  return page.getByRole("complementary", { name: "Task workspace" });
}

function conversation(page: Page) {
  return page.getByRole("region", { name: "Task conversation" });
}

async function openTask(page: Page, task: ProjectTask) {
  await page
    .getByRole("complementary", { name: "Projects and tasks" })
    .getByRole("button", { name: task.title })
    .click();
  await expect(page.getByLabel(`Message for ${task.title}`, { exact: true })).toBeVisible();
}

async function expectTaskIsolated(page: Page, task: ProjectTask, foreignText: string[]) {
  await openTask(page, task);
  await expect(conversation(page).getByText(task.marker).first()).toBeVisible();
  for (const text of foreignText) await expect(conversation(page).getByText(text)).toHaveCount(0);
  await inspector(page).getByRole("tab", { name: "Changes (1)" }).click();
  await expect(inspector(page).getByRole("button", { name: task.file })).toBeVisible();
  await expect(inspector(page).getByRole("button", { name: task.line })).toBeVisible();
  const otherFile = task.file === "alpha.md" ? "beta.md" : "alpha.md";
  await expect(inspector(page).getByRole("button", { name: otherFile })).toHaveCount(0);
}

async function expectFeedbackAnchored(page: Page, task: ProjectTask, comment: string) {
  await inspector(page).getByRole("tab", { name: "Changes (1)" }).click();
  await expect(inspector(page).getByText(`${task.file}, line 1 (Added)`)).toBeVisible();
  await expect(inspector(page).getByText(comment, { exact: true })).toBeVisible();
}

async function runBuiltInCheck(page: Page, expectedReceipts: number) {
  await inspector(page).getByRole("tab", { name: "Checks" }).click();
  await clickAndWaitForRpc(
    page,
    inspector(page).getByRole("button", { name: "Run", exact: true }),
    "devWorkspace/checks/run",
  );
  await expect(inspector(page).getByText("Passed", { exact: true })).toHaveCount(expectedReceipts);
}

async function exportPatch(page: Page) {
  await inspector(page).getByRole("tab", { name: "Changes (1)" }).click();
  const download = page.waitForEvent("download");
  await inspector(page).getByRole("button", { name: "Export patch", exact: true }).click();
  return readFile(await (await download).path(), "utf8");
}

async function enableProjectsAsOperator(spaceId: string) {
  const admin = ["--filter", "@rakazo/api", "exec", "tsx", "src/cli/admin.ts"];
  const { stdout } = await execute(
    "pnpm",
    [...admin, "space", "projects", spaceId, "enable", "--json"],
    { timeout: 60_000 },
  );
  // Startup logs may precede the result, which is the last line.
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ spaceId, enabled: true });
}

async function seedRepository(root: string) {
  const name = `projects-${randomUUID().slice(0, 8)}`;
  const repositoryPath = path.join(root, name);
  await mkdir(repositoryPath);
  await writeFile(path.join(repositoryPath, "README.md"), "# Projects fixture\n");
  await git(repositoryPath, "init", "--quiet", "-b", "main");
  await git(repositoryPath, "add", "README.md");
  await git(repositoryPath, "commit", "--quiet", "-m", "Seed the fixture");
  return { name, path: repositoryPath, head: await git(repositoryPath, "rev-parse", "HEAD") };
}

async function git(repositoryPath: string, ...args: string[]) {
  const { stdout } = await execute("git", ["-C", repositoryPath, ...args], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Projects Journey",
      GIT_AUTHOR_EMAIL: "projects@rakazo.test",
      GIT_COMMITTER_NAME: "Projects Journey",
      GIT_COMMITTER_EMAIL: "projects@rakazo.test",
    },
  });
  return stdout.trim();
}
