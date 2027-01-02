// @vitest-environment ctrl-dom
import { CAPABILITY_READ_PATHS } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SkillScreen from "../../app/(settings)/skill";
import SkillChangesScreen from "../../app/(settings)/skill/changes";
import { announceToScreenReader } from "../native/announce";
import { queryClient, refreshRpcQueriesAfterInFlight } from "../query/query";

vi.mock("../spaces/organizations", () => ({
  useOrganizations: () => ({}),
  activeOrganization: () => ({ role: mocks.organizationRole }),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => children,
  SettingsRow: ({
    title,
    disabled,
    onPress,
  }: {
    title: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {title}
    </button>
  ),
  SettingsSwitch: ({ value, onChange }: { value: boolean; onChange: (value: boolean) => void }) => (
    <button type="button" onClick={() => onChange(!value)}>
      Share with organization
    </button>
  ),
  useStackedSettings: () => false,
}));
vi.mock("../native/announce", () => ({ announceToScreenReader: vi.fn() }));

const mocks = vi.hoisted(() => ({
  organizationRole: "member",
  params: {} as { id?: string },
  options: {} as { title?: string; headerRight?: () => ReactNode },
  back: vi.fn(),
  push: vi.fn(),
  rpc: vi.fn(),
  lastEdit: vi.fn(),
  alert: vi.fn(),
  t: (text: string, values?: Record<string, unknown>) =>
    text.replace(/\{(\w+)\}/g, (_, key: string) => String(values?.[key] ?? "")),
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../native/native-controls", () => ({ iosAtLeast: () => false }));
vi.mock("../appearance/appearance", () => ({
  mobileTokens: () => ({ primary: "#000", destructive: "#f00", success: "#0f0" }),
}));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({ primary: "#000", destructive: "#f00" }),
  useThemedStyles: (create: () => unknown) => create(),
}));
vi.mock("../api/api", () => ({
  rpc: (...args: Parameters<typeof mocks.rpc>) =>
    args[0] === "agentSkills/lastEdit" ? mocks.lastEdit() : mocks.rpc(...args),
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async (spaceId: string | null = "space-1") => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ back: mocks.back, push: mocks.push }),
  useNavigation: () => ({
    setOptions: (next: typeof mocks.options) => Object.assign(mocks.options, next),
  }),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: View,
    Text: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    ActivityIndicator: () => <span role="status" />,
    TextInput: ({
      value,
      onChangeText,
      editable,
    }: {
      value: string;
      onChangeText: (text: string) => void;
      editable?: boolean;
    }) => (
      <textarea
        aria-label="SKILL.md"
        value={value}
        readOnly={editable === false}
        onChange={(event) => onChangeText(event.target.value)}
      />
    ),
    Alert: { alert: mocks.alert },
    Platform: {
      OS: "ios",
      select: <T,>(values: { ios?: T; default?: T }) => values.ios ?? values.default,
    },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});

const own = {
  id: "skill-1",
  name: "weekly-review",
  description: "Review the week",
  content: "---\nname: weekly-review\ndescription: Review the week\n---\n\nList what shipped.\n",
  source: "user",
  readOnly: false,
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  mocks.params = {};
  mocks.organizationRole = "member";
  mocks.options = {};
  mocks.lastEdit.mockResolvedValue(null);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function settle() {
  await act(flush);
}
async function render() {
  await act(async () => root.render(<SkillScreen />));
  await settle();
}
function editor() {
  return container.querySelector("textarea") as HTMLTextAreaElement;
}
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      editor(),
      text,
    );
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function headerSave() {
  const holder = document.createElement("div");
  const header = createRoot(holder);
  act(() => header.render(mocks.options.headerRight?.()));
  const save = holder.querySelector("button") as HTMLButtonElement | null;
  return { save, unmount: () => act(() => header.unmount()) };
}
function button(label: string) {
  const match = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!match) throw new Error(`Missing ${label}`);
  return match;
}
async function pressSave(times = 1) {
  const { save, unmount } = headerSave();
  await act(async () => {
    for (let tap = 0; tap < times; tap += 1) save?.click();
  });
  unmount();
}
async function confirmDelete() {
  await act(async () => button("Delete").click());
  const buttons = mocks.alert.mock.lastCall?.[2] as Array<{ text: string; onPress?: () => void }>;
  await act(async () => buttons.find((b) => b.text === "Delete")?.onPress?.());
}
/** Answers the skill's read, and holds the named write open so a test decides how it ends. */
function hold(write: string) {
  let finish!: (outcome?: Error) => void;
  mocks.rpc.mockImplementation((proc: string, body: Record<string, unknown>) =>
    proc === "agentSkills/get"
      ? Promise.resolve(own)
      : proc === write
        ? new Promise((resolve, reject) => {
            finish = (outcome) =>
              outcome ? reject(outcome) : resolve({ ...own, content: body.content ?? own.content });
          })
        : Promise.reject(new Error(`Unexpected ${proc}`)),
  );
  return {
    finish: (outcome?: Error) => act(async () => finish(outcome)),
    calls: () => mocks.rpc.mock.calls.filter(([proc]) => proc === write),
  };
}

/** What every write carries: the server, session and space its save was started in. */
const pinned = {
  requestContext: {
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-1" },
  },
};
it("opens a saved skill, saves an edit from the header, and deletes after a native confirm", async () => {
  mocks.params = { id: own.id };
  mocks.rpc.mockImplementation(async (proc: string, body: Record<string, unknown>) => {
    if (proc === "agentSkills/get") return own;
    if (proc === "agentSkills/update") return { ...own, content: body.content };
    if (proc === "agentSkills/remove") return { ok: true };
    throw new Error(`Unexpected ${proc}`);
  });
  await render();
  expect(mocks.rpc).toHaveBeenCalledWith("agentSkills/get", { skillId: own.id }, expect.anything());
  expect(editor().value).toBe(own.content);
  expect(mocks.options.title).toBe("weekly-review");
  expect(headerSave().save?.disabled).toBe(true);

  await type(`${own.content}Note what slipped.\n`);
  const { save, unmount } = headerSave();
  expect(save?.disabled).toBe(false);
  await act(async () => save?.click());
  unmount();
  expect(mocks.rpc).toHaveBeenCalledWith(
    "agentSkills/update",
    {
      skillId: own.id,
      content: `${own.content}Note what slipped.\n`,
      expectedContent: own.content,
    },
    pinned,
  );

  await act(async () => button("Delete").click());
  expect(mocks.rpc).not.toHaveBeenCalledWith("agentSkills/remove", expect.anything(), pinned);
  const [title, , buttons] = mocks.alert.mock.calls[0] as [
    string,
    undefined,
    Array<{ text: string; onPress?: () => void }>,
  ];
  expect(title).toBe("Delete weekly-review?");
  await act(async () => buttons.find((b) => b.text === "Delete")?.onPress?.());
  expect(mocks.rpc).toHaveBeenCalledWith("agentSkills/remove", { skillId: own.id }, pinned);
  expect(mocks.back).toHaveBeenCalled();
});

it("shows a built-in skill read-only, without Save or Delete", async () => {
  mocks.params = { id: "builtin-1" };
  mocks.rpc.mockResolvedValue({ ...own, id: "builtin-1", source: "builtin", readOnly: true });
  await render();
  expect(editor().readOnly).toBe(true);
  expect(mocks.options.headerRight).toBeUndefined();
  expect(container.textContent).not.toContain("Delete");
});

it("keeps a skill that failed to load from being saved as a new one, and retries", async () => {
  mocks.params = { id: "own-1" };
  mocks.rpc.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(own);
  await render();
  expect(container.querySelector('[aria-label="SKILL.md"]')).toBeNull();
  expect(mocks.rpc).not.toHaveBeenCalledWith("agentSkills/create", expect.anything(), pinned);
  const retry = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Retry",
  );
  expect(container.textContent).toContain("offline");
  expect(announceToScreenReader).not.toHaveBeenCalled();
  await act(async () => retry?.click());
  await settle();
  expect(editor().value).toBe(own.content);
  expect(container.textContent).not.toContain("offline");
  expect(announceToScreenReader).not.toHaveBeenCalled();
});

it("creates a new skill from the template and goes back", async () => {
  mocks.rpc.mockResolvedValue(own);
  await render();
  expect(mocks.options.title).toBe("New skill");
  expect(editor().value).toContain("name: my-skill");
  const { save, unmount } = headerSave();
  await act(async () => save?.click());
  unmount();
  expect(mocks.rpc).toHaveBeenCalledWith(
    "agentSkills/create",
    { content: expect.stringContaining("name: my-skill") },
    pinned,
  );
  expect(mocks.back).toHaveBeenCalled();
});

it("keeps the selected organization scope after management permission changes", async () => {
  mocks.organizationRole = "admin";
  mocks.rpc.mockResolvedValue(own);
  await render();
  await act(async () => button("Share with organization").click());

  mocks.organizationRole = "member";
  await render();
  await pressSave();

  expect(mocks.rpc).toHaveBeenCalledWith(
    "agentSkills/create",
    { content: expect.stringContaining("name: my-skill"), organization: true },
    pinned,
  );
});

it("reads the skill again on a later visit instead of showing the earlier copy", async () => {
  mocks.params = { id: own.id };
  const answer = deferred<typeof own>();
  mocks.rpc.mockResolvedValueOnce(own).mockReturnValueOnce(answer.promise);
  await render();
  expect(editor().value).toBe(own.content);
  await act(async () => root.render(null));
  await settle();

  await render();
  expect(container.querySelector("textarea")).toBeNull();
  await act(async () => answer.resolve({ ...own, content: "Edited since.\n" }));
  await settle();
  expect(editor().value).toBe("Edited since.\n");
});

it("holds the editor, Save and Delete while a save runs, and saves once for two taps", async () => {
  mocks.params = { id: own.id };
  const update = hold("agentSkills/update");
  await render();
  await type(`${own.content}More.\n`);
  await pressSave(2);
  expect(update.calls()).toHaveLength(1);
  expect(editor().readOnly).toBe(true);
  expect(button("Delete").disabled).toBe(true);
  expect(headerSave().save?.disabled).toBe(true);

  await update.finish();
  expect(editor().readOnly).toBe(false);
  expect(button("Delete").disabled).toBe(false);
  expect(headerSave().save?.disabled).toBe(true);
  expect(mocks.back).not.toHaveBeenCalled();
});

it("shows a failed save or delete until the next save or delete starts", async () => {
  mocks.params = { id: own.id };
  const update = hold("agentSkills/update");
  await render();
  await type(`${own.content}More.\n`);
  await pressSave();
  await update.finish(new Error("Name taken"));
  expect(container.textContent).toContain("Name taken");
  expect(editor().readOnly).toBe(false);
  expect(headerSave().save?.disabled).toBe(false);

  const remove = hold("agentSkills/remove");
  await confirmDelete();
  expect(container.textContent).not.toContain("Name taken");
  await remove.finish(new Error("Still in use"));
  expect(container.textContent).toContain("Still in use");
  expect(button("Delete").disabled).toBe(false);
  expect(mocks.back).not.toHaveBeenCalled();

  hold("agentSkills/update");
  await pressSave();
  expect(container.textContent).not.toContain("Still in use");
});

it("keeps Delete held after a delete that closes the screen", async () => {
  mocks.params = { id: own.id };
  const remove = hold("agentSkills/remove");
  await render();
  await confirmDelete();
  expect(button("Delete").disabled).toBe(true);
  await remove.finish();
  expect(mocks.back).toHaveBeenCalledTimes(1);
  expect(button("Delete").disabled).toBe(true);
  expect(editor().readOnly).toBe(true);
});

const writes = [
  ["agentSkills/create", undefined, () => pressSave(), "Could not save skill"],
  [
    "agentSkills/update",
    own.id,
    async () => {
      await type(`${own.content}More.\n`);
      await pressSave();
    },
    "Could not save skill",
  ],
  ["agentSkills/remove", own.id, () => confirmDelete(), "Could not delete skill"],
] as const;

it.each(writes)(
  "announces each %s failure with the displayed message, including repeated failures",
  async (write, id, start, fallback) => {
    mocks.params = id ? { id } : {};
    await renderWithWrite();
    expect(announceToScreenReader).not.toHaveBeenCalled();

    for (const [index, message] of ["Name taken", "Name taken", ""].entries()) {
      const pending = deferred<never>();
      mocks.rpc.mockImplementation((proc: string) =>
        proc === "agentSkills/get" ? Promise.resolve(own) : pending.promise,
      );
      await start();
      expect(mocks.rpc).toHaveBeenCalledWith(write, expect.anything(), pinned);
      expect(announceToScreenReader).toHaveBeenCalledTimes(index);
      await act(async () => pending.reject(new Error(message)));
      await settle();
      const displayed = container.querySelector("p")?.textContent;
      expect(displayed).toBe(message || fallback);
      expect(announceToScreenReader).toHaveBeenCalledTimes(index + 1);
      expect(announceToScreenReader).toHaveBeenLastCalledWith(displayed);
      expect(mocks.back).not.toHaveBeenCalled();
    }
  },
);

async function renderWithWrite() {
  mocks.rpc.mockResolvedValue(own);
  await render();
}

it.each(writes)("does not announce a successful %s", async (_write, id, start) => {
  mocks.params = id ? { id } : {};
  await renderWithWrite();
  await start();
  await settle();
  expect(announceToScreenReader).not.toHaveBeenCalled();
});

it.each(writes)(
  "does not announce a late %s failure after leaving or switching skills",
  async (write, id, start) => {
    for (const leave of ["unmount", "switch"] as const) {
      mocks.params = id ? { id } : {};
      await renderWithWrite();
      const pending = deferred<never>();
      mocks.rpc.mockImplementation((proc: string) =>
        proc === "agentSkills/get" ? Promise.resolve(own) : pending.promise,
      );
      await start();
      expect(mocks.rpc).toHaveBeenCalledWith(write, expect.anything(), pinned);
      if (leave === "unmount") {
        await act(async () => root.render(null));
      } else {
        mocks.params = { id: "skill-2" };
        await render();
      }
      await act(async () => pending.reject(new Error("Late failure")));
      await settle();
      expect(announceToScreenReader).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Late failure");
      expect(mocks.back).not.toHaveBeenCalled();
      await act(async () => root.render(null));
    }
  },
);

it.each([
  ["agentSkills/create", undefined, () => pressSave()],
  ["agentSkills/remove", own.id, () => confirmDelete()],
] as const)("does not go back when %s ends after the screen has gone", async (write, id, start) => {
  mocks.params = id ? { id } : {};
  const pending = hold(write);
  await render();
  await start();
  expect(pending.calls()).toHaveLength(1);
  await act(async () => root.render(null));
  await pending.finish();
  expect(mocks.back).not.toHaveBeenCalled();
});

it("keeps Save disabled when a refresh started before the update returns old text", async () => {
  mocks.params = { id: own.id };
  const update = hold("agentSkills/update");
  const initial = { ...own, content: "alpha" };
  mocks.rpc.mockResolvedValueOnce(initial);
  await render();
  const refresh = deferred<typeof own>();
  mocks.rpc.mockReturnValueOnce(refresh.promise);
  const reading = queryClient.refetchQueries({ type: "active" });
  await settle();
  expect(mocks.rpc).toHaveBeenCalledTimes(2);

  await type("beta");
  await pressSave();
  expect(update.calls()).toHaveLength(1);
  await update.finish();
  await settle();
  expect(headerSave().save?.disabled).toBe(true);

  await act(async () => {
    refresh.resolve(initial);
    await reading;
  });
  await settle();
  expect(editor().value).toBe("beta");
  expect(headerSave().save?.disabled).toBe(true);
});

/** Opens the history over the skill's editor, where the bot's edit can be rolled back once. */
async function renderWithHistory() {
  mocks.params = { id: own.id };
  let undone = false;
  mocks.rpc.mockImplementation(async (proc: string) => {
    if (proc === "agentSkills/get") return own;
    if (proc === "agentSkills/setEditUndone") {
      undone = true;
      return { ...own, content: "before" };
    }
    if (proc === "agentSkills/history")
      return [
        {
          id: "edit-1",
          path: null,
          createdAt: new Date(0).toISOString(),
          undone,
          canToggle: true,
          hiddenChanges: 2,
          lines: [{ kind: "added", text: "after" }],
        },
      ];
    throw new Error(`Unexpected ${proc}`);
  });
  await act(async () =>
    root.render(
      <>
        <SkillScreen />
        <SkillChangesScreen />
      </>,
    ),
  );
  await settle();
}

it("shows the rolled back text in the skill screen underneath", async () => {
  await renderWithHistory();
  await type(`${own.content}x`);
  await type(own.content);
  expect(container.textContent).toContain("2 changed lines not shown");
  await act(async () => button("Roll back").click());
  await settle();
  expect(mocks.rpc).toHaveBeenCalledWith(
    "agentSkills/setEditUndone",
    { skillId: own.id, editId: "edit-1", undone: true },
    pinned,
  );
  expect(editor().value).toBe("before");
  expect(headerSave().save?.disabled).toBe(true);
  expect(button("Redo")).toBeTruthy();
});

it("names who made the latest edit, and follows a bot's edit and a roll back", async () => {
  await renderWithHistory();
  mocks.lastEdit.mockResolvedValue({ editorName: "Review bot" });
  await act(async () => {
    await Promise.all(CAPABILITY_READ_PATHS.map(refreshRpcQueriesAfterInFlight));
  });
  await settle();
  await act(async () => button("Edited by Review bot").click());
  expect(mocks.push).toHaveBeenCalledWith({ pathname: "/skill/changes", params: { id: own.id } });
  mocks.lastEdit.mockResolvedValue(null);
  await act(async () => button("Roll back").click());
  await settle();
  expect(button("See edit history")).toBeTruthy();
});

it("opens the history with unsaved text and keeps it across a roll back", async () => {
  await renderWithHistory();
  await type("my draft");
  expect(button("See edit history").disabled).toBe(false);
  await act(async () => button("Roll back").click());
  await settle();
  expect(button("Redo")).toBeTruthy();
  expect(editor().value).toBe("my draft");
  expect(headerSave().save?.disabled).toBe(true);
  await act(async () => button("Keep my text").click());
  expect(headerSave().save?.disabled).toBe(false);
  const update = hold("agentSkills/update");
  await pressSave();
  expect(update.calls()[0]?.[1]).toEqual({
    skillId: own.id,
    content: "my draft",
    expectedContent: "before",
  });
  await update.finish();
});

it("forgets typed text that someone else saved", async () => {
  await renderWithHistory();
  const answer = mocks.rpc.getMockImplementation()!;
  await type("same words");
  for (const content of ["same words", "newer"]) {
    mocks.rpc.mockImplementation(async (proc: string, ...rest: unknown[]) =>
      proc === "agentSkills/get" ? { ...own, content } : answer(proc, ...rest),
    );
    await act(async () => {
      await Promise.all(CAPABILITY_READ_PATHS.map(refreshRpcQueriesAfterInFlight));
    });
    await settle();
  }
  expect(editor().value).toBe("newer");
  expect(container.textContent).not.toContain("newer version");
});

it("treats a save whose answer was lost as saved, also when the server tidied its text", async () => {
  await renderWithHistory();
  const answer = mocks.rpc.getMockImplementation()!;
  const saved = { ...own, content: "my draft\n" };
  let sent = 0;
  mocks.rpc.mockImplementation(async (proc: string, ...rest: unknown[]) => {
    if (proc === "agentSkills/update") {
      sent += 1;
      if (sent === 1) throw new Error("connection lost");
      return saved;
    }
    return proc === "agentSkills/get" && sent ? saved : answer(proc, ...rest);
  });
  await type("my draft");
  await pressSave();
  await settle();
  expect(sent).toBe(2);
  expect(editor().value).toBe("my draft\n");
  expect(container.textContent).not.toMatch(/connection lost|newer version/);
});

it("shows a refused roll back in an alert, wherever the edit is scrolled to", async () => {
  await renderWithHistory();
  const answer = mocks.rpc.getMockImplementation()!;
  mocks.rpc.mockImplementation(async (proc: string, ...rest: unknown[]) => {
    if (proc === "agentSkills/setEditUndone") throw new Error("Changed in the meantime");
    return answer(proc, ...rest);
  });
  await act(async () => button("Roll back").click());
  await settle();
  expect(mocks.alert).toHaveBeenCalledWith("Changed in the meantime");
});

it("says a skill is gone when it is deleted while its history is open", async () => {
  await renderWithHistory();
  mocks.rpc.mockRejectedValue(Object.assign(new Error("Not found"), { code: "NOT_FOUND" }));
  await act(async () => {
    await Promise.all(CAPABILITY_READ_PATHS.map(refreshRpcQueriesAfterInFlight));
  });
  await settle();
  expect(container.textContent).toContain("This skill no longer exists");
  expect(container.textContent).not.toMatch(/Roll back|Retry/);
});
