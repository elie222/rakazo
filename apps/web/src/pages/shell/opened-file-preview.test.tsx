// @vitest-environment jsdom
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenedFile } from "../../lib/pages/file-preview-panel";

type Version = { id: string; version: number; name: string; mimeType: string };
const versions = vi.hoisted(() => ({ list: vi.fn<(familyId: string) => Promise<Version[]>>() }));
vi.mock("../../lib/query/query", () => ({
  useSpaceQueries: () => ({
    artifacts: {
      listVersions: {
        queryOptions: ({ input }: { input: { familyId: string } }) => ({
          queryKey: ["versions", input.familyId],
          queryFn: () => versions.list(input.familyId),
        }),
      },
    },
  }),
}));
vi.mock("../../components/messages/ArtifactFileCard", () => ({
  FilePreview: ({ artifactId, name }: { artifactId: string; name: string }) => (
    <button type="button" data-panel-close data-artifact={artifactId}>
      {name}
    </button>
  ),
}));

import { OpenedFilePreview } from "./opened-file-preview";

const file = (artifactId: string, name = artifactId): OpenedFile => ({
  target: { botId: "bot" },
  artifactId,
  name,
  mimeType: "application/pdf",
  size: 1,
});

let root: Root;
let client: QueryClient;
let cards: HTMLButtonElement[];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cards = ["a", "b"].map((name) => {
    const card = document.createElement("button");
    card.textContent = name;
    document.body.append(card);
    return card;
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  document.body.innerHTML = "";
  versions.list.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function show(opened: OpenedFile) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <OpenedFilePreview file={opened} onClose={() => undefined} />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
}

const shown = () => document.querySelector<HTMLElement>("[data-panel-close]");

it("hands focus back to the card that opened the last file, only when the panel closes", async () => {
  versions.list.mockResolvedValue([]);
  const [first, second] = cards as [HTMLButtonElement, HTMLButtonElement];
  const firstFocus = vi.spyOn(first, "focus");
  first.focus();
  await show(file("a"));
  expect(document.activeElement).toBe(shown());

  second.focus();
  await show(file("b"));
  expect(firstFocus).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(shown());

  const secondFocus = vi.spyOn(second, "focus");
  act(() => root.unmount());
  expect(secondFocus).toHaveBeenCalledWith({ preventScroll: true });
});

it("opens the version its card is for, and follows one saved after it opened", async () => {
  versions.list.mockResolvedValue([
    { id: "v3", version: 3, name: "v3.pdf", mimeType: "application/pdf" },
    { id: "v1", version: 1, name: "v1.pdf", mimeType: "application/pdf" },
  ]);
  await show(file("v1", "v1.pdf"));
  expect(shown()?.dataset.artifact).toBe("v1");

  versions.list.mockResolvedValue([
    {
      id: "v4",
      version: 4,
      name: "v4.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
  ]);
  await act(async () => client.invalidateQueries());
  await act(flush);
  expect([shown()?.dataset.artifact, shown()?.textContent]).toEqual(["v4", "v4.docx"]);
});
