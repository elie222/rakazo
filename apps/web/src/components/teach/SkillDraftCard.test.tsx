// @vitest-environment ctrl-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  skills: { updateDraft: vi.fn(), save: vi.fn(), testRun: vi.fn() },
}));
vi.mock("../../lib/query/rpc", () => ({ rpc: rpcMock }));

import { SkillDraftCard } from "./SkillDraftCard";

const block = {
  kind: "skill_draft" as const,
  skillId: "skill-1",
  name: "Triage inbox",
  goal: "Sort the inbox",
  playbook: {
    whenToUse: "When new mail arrives",
    inputs: ["mail"],
    steps: [
      "Open the inbox",
      "Read new mail",
      "Label it",
      "Archive receipts",
      "Flag urgent mail",
      "Reply to Sam",
    ],
    howToCheck: "Count the sorted mail",
    whatToReturn: "A summary",
    approvalBoundaries: "Ask before sending",
    failureHandling: "Stop and report",
  },
  status: "draft" as const,
};

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function render(draft = block) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  async function refresh(next: typeof block) {
    await act(async () => {
      root.render(
        <SkillDraftCard
          block={next}
          onRefresh={vi.fn().mockResolvedValue(undefined)}
          onAddRoutine={vi.fn()}
        />,
      );
    });
  }
  await refresh(draft);
  return {
    container,
    refresh,
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function buttonNamed(container: HTMLElement, label: string) {
  const found = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === label,
  );
  if (!found) throw new Error(`no button named ${label}`);
  return found;
}

function alertNode(container: HTMLElement) {
  return container.querySelector<HTMLElement>('[role="alert"]');
}

async function click(button: HTMLElement) {
  await act(async () => button.click());
}

async function type(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("loads refreshed fields when a clean draft keeps its status", async () => {
  const view = await render();
  await view.refresh({ ...block, name: "New title" });
  await click(buttonNamed(view.container, "Edit"));
  expect(view.container.querySelector("input")?.value).toBe("New title");
  await view.cleanup();
});

it("summarizes the skill with its first five steps and no form", async () => {
  const view = await render();

  const steps = [...view.container.querySelectorAll("ol li")].map((item) => item.textContent);
  expect(steps).toEqual(block.playbook.steps.slice(0, 5));
  expect(view.container.textContent).toContain("and 1 more");
  expect(view.container.textContent).toContain("Use it when: When new mail arrives");
  expect(view.container.querySelector("input, textarea")).toBeNull();
  await view.cleanup();
});

it("shows the skill name once when the goal and usage repeat it", async () => {
  const view = await render({
    ...block,
    goal: block.name,
    playbook: { ...block.playbook, whenToUse: block.name },
  });

  expect(view.container.textContent?.split(block.name)).toHaveLength(2);
  await view.cleanup();
});

it("opens every field for editing behind Edit", async () => {
  const view = await render();
  const edit = buttonNamed(view.container, "Edit");
  expect(edit.getAttribute("aria-expanded")).toBe("false");

  await click(edit);

  expect(edit.textContent).toBe("Done");
  expect(edit.getAttribute("aria-expanded")).toBe("true");
  const labels = [...view.container.querySelectorAll("label")].map((label) => label.textContent);
  expect(labels).toEqual([
    "Name",
    "When to use it",
    "What it needs",
    "Steps",
    "How to know it worked",
    "What you get back",
    "Check with me before",
    "If something goes wrong",
  ]);
  await view.cleanup();
});

it("keeps the last written name when the editor is cleared before a refresh", async () => {
  rpcMock.skills.updateDraft.mockResolvedValue({ name: "New title", status: "draft" });
  rpcMock.skills.save.mockResolvedValue({ name: "New title", status: "saved" });
  const view = await render();
  await click(buttonNamed(view.container, "Edit"));
  const input = view.container.querySelector("input")!;
  await type(input, "New title");
  await click(buttonNamed(view.container, "Save skill"));
  await type(input, " ");
  await click(buttonNamed(view.container, "Done"));
  expect(view.container.textContent).toMatch(/^New title/);
  await view.cleanup();
});

it("keeps the saved name as the title while the name is blank", async () => {
  const view = await render();
  await click(buttonNamed(view.container, "Edit"));
  const label = [...view.container.querySelectorAll("label")].find(
    (item) => item.textContent === "Name",
  )!;

  await type(document.getElementById(label.htmlFor) as HTMLInputElement, "  ");
  await click(buttonNamed(view.container, "Done"));

  expect(view.container.textContent).toMatch(/^Triage inboxSort the inbox/);
  await view.cleanup();
});

it("saves the values edited in the editor", async () => {
  rpcMock.skills.updateDraft.mockResolvedValue({});
  rpcMock.skills.save.mockResolvedValue({});
  const view = await render();
  await click(buttonNamed(view.container, "Edit"));
  const field = (label: string) => {
    const found = [...view.container.querySelectorAll("label")].find(
      (item) => item.textContent === label,
    )!;
    return document.getElementById(found.htmlFor) as HTMLTextAreaElement;
  };

  await type(field("Name"), "Inbox zero");
  await type(field("Steps"), "Sort mail\nArchive the rest");
  await click(buttonNamed(view.container, "Save skill"));

  await vi.waitFor(() => expect(buttonNamed(view.container, "Saved")).not.toBeNull());
  expect(rpcMock.skills.updateDraft).toHaveBeenCalledWith({
    skillId: "skill-1",
    name: "Inbox zero",
    playbook: { ...block.playbook, steps: ["Sort mail", "Archive the rest"] },
  });
  expect(rpcMock.skills.save).toHaveBeenCalledWith({ skillId: "skill-1", name: "Inbox zero" });
  await view.cleanup();
});

it("announces a failed save as an alert", async () => {
  rpcMock.skills.updateDraft.mockRejectedValue(new Error("Skill name is already taken"));
  const view = await render();

  await click(buttonNamed(view.container, "Save skill"));

  await vi.waitFor(() =>
    expect(alertNode(view.container)?.textContent).toBe("Skill name is already taken"),
  );
  await view.cleanup();
});

it("recognizes a skill saved elsewhere when trying an edit", async () => {
  rpcMock.skills.updateDraft.mockResolvedValue({ ...block, name: "New title", status: "saved" });
  rpcMock.skills.testRun.mockResolvedValue({ runId: "run-1" });
  const view = await render();
  await click(buttonNamed(view.container, "Edit"));
  await type(view.container.querySelector("input")!, "New title");
  await click(buttonNamed(view.container, "Try it"));
  expect(buttonNamed(view.container, "Saved").disabled).toBe(false);
  await view.cleanup();
});

it("announces a failed test run as an alert", async () => {
  rpcMock.skills.updateDraft.mockResolvedValue({});
  rpcMock.skills.testRun.mockRejectedValue(new Error("Test run could not start"));
  const view = await render();

  await click(buttonNamed(view.container, "Try it"));

  await vi.waitFor(() =>
    expect(alertNode(view.container)?.textContent).toBe("Test run could not start"),
  );
  await view.cleanup();
});

it("announces a retry that fails again as a new alert", async () => {
  rpcMock.skills.updateDraft.mockRejectedValue(new Error("Skill name is already taken"));
  const view = await render();

  await click(buttonNamed(view.container, "Save skill"));
  await vi.waitFor(() => expect(alertNode(view.container)).not.toBeNull());
  const first = alertNode(view.container);

  await click(buttonNamed(view.container, "Save skill"));
  await vi.waitFor(() => {
    const second = alertNode(view.container);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });
  expect(rpcMock.skills.updateDraft).toHaveBeenCalledTimes(2);
  await view.cleanup();
});

it("announces no error after a successful save", async () => {
  rpcMock.skills.updateDraft.mockResolvedValue({});
  rpcMock.skills.save.mockResolvedValue({});
  const view = await render();

  await click(buttonNamed(view.container, "Save skill"));

  await vi.waitFor(() => expect(buttonNamed(view.container, "Saved")).not.toBeNull());
  expect(alertNode(view.container)).toBeNull();
  await view.cleanup();
});
