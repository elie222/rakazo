// @vitest-environment ctrl-dom
import { deferred, flush } from "@rakazo/core/test-async";
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pdfjs = vi.hoisted(() => ({
  getDocument: vi.fn(),
  version: "6.5.438",
  GlobalWorkerOptions: { workerPort: null as Worker | null },
}));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => pdfjs);

const workers = vi.hoisted(() => ({ instances: [] as { terminate: ReturnType<typeof vi.fn> }[] }));
class FakeWorker {
  terminate = vi.fn();
  constructor() {
    workers.instances.push(this);
  }
}

import { PdfViewer } from "./PdfViewer";

type FakePage = {
  getViewport: (options: { scale: number }) => { width: number; height: number };
  render: ReturnType<typeof vi.fn>;
};

function fakeLoading(pageCount: number) {
  const pages: FakePage[] = Array.from({ length: pageCount }, () => ({
    getViewport: ({ scale }) => ({ width: 100 * scale, height: 200 * scale }),
    render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
  }));
  const pdf = {
    numPages: pageCount,
    getPage: vi.fn(async (number: number) => pages[number - 1]!),
  };
  const loading = {
    destroy: vi.fn().mockResolvedValue(undefined),
    promise: Promise.resolve(pdf),
  };
  return { loading, pages, pdf };
}

async function settle() {
  await act(async () => {
    await flush();
  });
}

async function waitFor(assert: () => void) {
  let last: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await settle();
    try {
      assert();
      return;
    } catch (error) {
      last = error;
    }
  }
  throw last;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Worker", FakeWorker);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  pdfjs.getDocument.mockReset();
  pdfjs.GlobalWorkerOptions.workerPort = null;
  workers.instances.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("never commits the previous PDF when switching between cached versions", async () => {
  pdfjs.getDocument.mockImplementation(
    ({ data }: { data: Uint8Array }) => fakeLoading(data[0] === 1 ? 2 : 1).loading,
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  const commits: number[] = [];
  function show(bytes: Uint8Array) {
    act(() =>
      root.render(
        <Profiler
          id="pdf"
          onRender={() => commits.push(container.querySelectorAll("canvas").length)}
        >
          <PdfViewer bytes={bytes} title="preview.pdf" />
        </Profiler>,
      ),
    );
  }
  try {
    show(new Uint8Array([1]));
    await waitFor(() => expect(container.querySelectorAll("canvas")).toHaveLength(2));
    const previous = container.querySelectorAll("canvas").length;
    expect(previous).toBe(2);
    commits.length = 0;
    show(new Uint8Array([2]));
    expect(container.querySelectorAll("canvas")).toHaveLength(0);
    await waitFor(() => expect(container.querySelectorAll("canvas")).toHaveLength(1));
    expect(commits).not.toContain(previous);
  } finally {
    await act(async () => root.unmount());
  }
});

it("copies input bytes and cleans up the loading task and worker on unmount", async () => {
  const gate = deferred();
  let passed: Uint8Array | undefined;
  const fake = {
    destroy: vi.fn().mockResolvedValue(undefined),
    promise: gate.promise,
  };
  pdfjs.getDocument.mockImplementation(({ data }: { data: Uint8Array }) => {
    passed = data;
    structuredClone(data.buffer, { transfer: [data.buffer] });
    return fake;
  });
  const input = new Uint8Array([1, 2, 3]);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<PdfViewer bytes={input} title="preview.pdf" />));
  await waitFor(() => expect(passed).toBeDefined());
  expect(passed).not.toBe(input);
  expect([...input]).toEqual([1, 2, 3]);
  const worker = workers.instances[0]!;
  await act(async () => root.unmount());
  await settle();
  expect(fake.destroy).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("shows a downloadable error when the document cannot be read", async () => {
  pdfjs.getDocument.mockReturnValue({
    destroy: vi.fn().mockResolvedValue(undefined),
    promise: Promise.reject(new Error("Invalid PDF")),
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<PdfViewer bytes={new Uint8Array([1])} title="preview.pdf" />));
    await waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "Could not preview this document. You can still download it.",
      ),
    );
  } finally {
    await act(async () => root.unmount());
  }
});
