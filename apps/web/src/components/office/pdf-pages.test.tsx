// @vitest-environment jsdom
import { deferred, flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pdfjs = vi.hoisted(() => ({
  getDocument: vi.fn(),
  GlobalWorkerOptions: {} as { workerPort?: unknown },
  version: "9.9.9",
}));
vi.mock("pdfjs-dist", () => pdfjs);
vi.mock("@lingui/react/macro", () => {
  const t = (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((text, part, index) => text + part + (values[index] ?? ""), "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

import { PdfPages } from "./pdf-pages";

/** A document whose pages have these widths and heights, drawn at once. */
function fakePdf(sizes: [number, number][]) {
  const page = (number: number) => {
    const [width, height] = sizes[number - 1]!;
    return {
      getViewport: ({ scale }: { scale: number }) => ({
        width: width * scale,
        height: height * scale,
      }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
    };
  };
  return { numPages: sizes.length, getPage: vi.fn(async (number: number) => page(number)) };
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Worker", class {});
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  pdfjs.getDocument.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("asks pdf.js for its character maps, fonts and decoders from this app", async () => {
  pdfjs.getDocument.mockReturnValue({ promise: deferred().promise, destroy: vi.fn() });
  await act(async () => root.render(<PdfPages bytes={new Uint8Array([1])} title="Báo cáo" />));

  expect(pdfjs.getDocument).toHaveBeenCalledWith(
    expect.objectContaining({
      cMapUrl: "/assets/pdfjs-9.9.9/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/assets/pdfjs-9.9.9/standard_fonts/",
      wasmUrl: "/assets/pdfjs-9.9.9/wasm/",
    }),
  );
});

it("releases a PDF closed while it is still loading", async () => {
  const destroy = vi.fn(async () => undefined);
  pdfjs.getDocument.mockReturnValue({ promise: deferred().promise, destroy });
  await act(async () => root.render(<PdfPages bytes={new Uint8Array([1])} title="Báo cáo" />));

  await act(async () => root.unmount());

  expect(destroy).toHaveBeenCalled();
  root = createRoot(container);
});

it("gives each page its own shape once it is read", async () => {
  const pdf = fakePdf([
    [600, 800],
    [800, 600],
  ]);
  pdfjs.getDocument.mockReturnValue({ promise: Promise.resolve(pdf), destroy: vi.fn() });
  await act(async () => root.render(<PdfPages bytes={new Uint8Array([1])} title="Báo cáo" />));
  await act(flush);

  const [first, second] = container.querySelectorAll<HTMLElement>("section > div");
  expect(first?.style.aspectRatio).toBe("1 / 1.3333333333333333");
  expect(second?.style.aspectRatio).toBe("1 / 0.75");
});
