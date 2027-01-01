// @vitest-environment ctrl-dom
import type { MailFolderView } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useMailThreads } from "./use-mail-threads";

const { rpc, selected } = vi.hoisted(() => ({ rpc: vi.fn(), selected: { space: "space-1" } }));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => selected.space,
  captureApiRequestContext: async () => ({ apiBase: "https://app.example.test", headers: {} }),
  rpc,
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
afterEach(() => vi.unstubAllGlobals());

it("adds older conversations and starts a folder again from its newest page, within one Space", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpc.mockImplementation(async (_proc, { folder, cursor }) => ({
    threads: (cursor ? ["b", "c"] : ["a", "b"]).map((id) => ({ id: `${folder}-${id}` })),
    nextCursor: cursor ? null : "page-2",
  }));
  let list!: ReturnType<typeof useMailThreads>;
  function Probe({ folder }: { folder: MailFolderView }) {
    list = useMailThreads({ mailboxId: "mailbox-1", folder }, { enabled: true });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const show = async (folder: MailFolderView) => {
    await act(async () => root.render(<Probe folder={folder} />));
    await act(flush);
    return list.threads?.map((thread) => thread.id);
  };

  expect(await show("inbox")).toEqual(["inbox-a", "inbox-b"]);
  await act(async () => list.loadOlder());
  expect(await show("inbox")).toEqual(["inbox-a", "inbox-b", "inbox-c"]);
  expect(list.hasOlder).toBe(false);

  expect(await show("sent")).toEqual(["sent-a", "sent-b"]);
  expect(await show("inbox")).toEqual(["inbox-a", "inbox-b"]);
  expect(list.hasOlder).toBe(true);

  // Another Space is selected before this screen has caught up.
  selected.space = "space-2";
  rpc.mockClear();
  await act(async () => list.loadOlder());
  await act(flush);
  // The old list's next page is never asked of the new Space, which reads its own newest page.
  expect(rpc.mock.calls.map(([, input]) => input)).toEqual([
    { mailboxId: "mailbox-1", folder: "inbox" },
  ]);
  await act(async () => root.unmount());
});
