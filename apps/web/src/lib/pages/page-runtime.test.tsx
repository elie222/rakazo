// @vitest-environment jsdom

import { PAGE_RUNTIME_PATH, pageLibrariesHeader, pageLibraryPath } from "@rakazo/core/page-viewer";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "../query/query";
import type { PageContent } from "./pages";
import { usePageDocument } from "./pages";

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  document.body.replaceChildren();
});

const content = (
  images: PageContent["images"] = {},
  read: (imageId: string) => Promise<{ src: string }> = () => Promise.reject(new Error("unread")),
): PageContent => ({
  code: "export default () => null;",
  images,
  readImage: (imageId) => ({ queryKey: ["test-image", imageId], queryFn: () => read(imageId) }),
});

it("asks the server for the page runtime again each time a page opens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("/*kit-v1*/"))
    .mockResolvedValueOnce(new Response("/*kit-v2*/"));
  vi.stubGlobal("fetch", fetcher);
  let shown: string | null = null;
  function Page() {
    shown = usePageDocument(content()).document;
    return null;
  }
  const open = async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Page />
        </QueryClientProvider>,
      ),
    );
    await act(flush);
    return root;
  };
  (await open()).unmount();
  expect(shown).toContain("kit-v1");
  // The browser revalidates the runtime's no-cache response, so a server upgrade shows here.
  await open();
  expect(shown).toContain("kit-v2");
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("adds to the page the library a new version imports", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async (path: string) => new Response(`/*from ${path}*/`));
  let shown: string | null = null;
  function Page({ code }: { code: string }) {
    const [page] = useState(content);
    shown = usePageDocument({ ...page, code }).document;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = async (code: string) => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Page code={code} />
        </QueryClientProvider>,
      ),
    );
    await act(flush);
  };
  await show("export default () => null;");
  expect(shown).toContain(`/*from ${PAGE_RUNTIME_PATH}*/`);
  expect(shown).not.toContain(pageLibraryPath("d3"));
  await show(`${pageLibrariesHeader(["d3"])}export default () => null;`);
  expect(shown).toContain(`/*from ${pageLibraryPath("d3")}*/\n/*from ${PAGE_RUNTIME_PATH}*/`);
  await act(async () => root.unmount());
});

it("repairs every page on screen with one retry, whichever library it needs", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const fetcher = vi.fn<typeof fetch>(async () => new Response("", { status: 503 }));
  vi.stubGlobal("fetch", fetcher);
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ queries: { ...defaults.queries, retry: false } });
  const pages: ReturnType<typeof usePageDocument>[] = [];
  function Page({ library, index }: { library: "d3" | "three"; index: number }) {
    const [page] = useState(content);
    pages[index] = usePageDocument({ ...page, code: pageLibrariesHeader([library]) });
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Page library="d3" index={0} />
        <Page library="three" index={1} />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
  expect(pages.map((page) => page.failed)).toEqual([true, true]);
  fetcher.mockImplementation(async () => new Response("/*script*/"));
  await act(async () => pages[0]!.retry());
  await act(flush);
  expect(pages.map((page) => [page.failed, page.document !== null])).toEqual([
    [false, true],
    [false, true],
  ]);
  queryClient.setDefaultOptions(defaults);
  await act(async () => root.unmount());
});

it("rebuilds the review document when only its section changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async () => new Response("/*kit*/"));
  let shown: string | null = null;
  function Page({ occurrence }: { occurrence: number }) {
    shown = usePageDocument(content(), "card", false, undefined, true, {
      section: "Summary",
      sectionOccurrence: occurrence,
    }).document;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (occurrence: number) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Page occurrence={occurrence} />
        </QueryClientProvider>,
      );
    });
  await show(0);
  await act(flush);
  expect(shown).toContain('"reviewAnchor":"Summary","reviewAnchorOccurrence":0');
  await show(1);
  expect(shown).toContain('"reviewAnchor":"Summary","reviewAnchorOccurrence":1');
  await act(async () => root.unmount());
});

it("waits for a page's pictures and leaves out one that cannot be read", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async () => new Response("/*kit*/"));
  const hotel = deferred<{ src: string }>();
  let shown: string | null = null;
  function Page() {
    shown = usePageDocument(
      content({ hotel: "i1", logo: "i2" }, (imageId) =>
        imageId === "i1"
          ? hotel.promise
          : Promise.reject(Object.assign(new Error("gone"), { status: 404 })),
      ),
    ).document;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Page />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
  expect(shown).toBeNull();
  await act(async () => hotel.resolve({ src: "data:image/webp;base64,AAAA" }));
  await vi.waitFor(() =>
    expect(shown).toContain('"images":{"hotel":"data:image/webp;base64,AAAA"}'),
  );
  await act(async () => root.unmount());
});

it("reads a page's picture once however often the page opens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async () => new Response("/*kit*/"));
  const read = vi.fn(async () => ({ src: "data:image/webp;base64,AAAA" }));
  let shown: string | null = null;
  function Page() {
    shown = usePageDocument(content({ hotel: "i1" }, read)).document;
    return null;
  }
  for (let open = 0; open < 2; open++) {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Page />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(shown).toContain("data:image/webp;base64,AAAA"));
    await act(async () => root.unmount());
  }
  expect(read).toHaveBeenCalledTimes(1);
});

it("uses current reader values when a Page revision replaces its iframe", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async () => new Response("/*kit*/"));
  const sameContent = content();
  let shown: string | null = null;
  function Page({ version, done }: { version: number; done: boolean }) {
    shown = usePageDocument(
      sameContent,
      "card",
      false,
      undefined,
      false,
      undefined,
      { done },
      false,
      false,
      true,
      version,
    ).document;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (version: number, done: boolean) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Page version={version} done={done} />
        </QueryClientProvider>,
      ),
    );
  await render(1, false);
  await act(flush);
  expect(shown).toContain('"state":{"done":false}');
  await render(1, true);
  expect(shown).toContain('"state":{"done":false}');
  await render(2, true);
  expect(shown).toContain('"state":{"done":true}');
  await act(async () => root.unmount());
});
