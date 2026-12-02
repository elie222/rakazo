// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  const t = (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((text, part, index) => text + part + (values[index] ?? ""), "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

import { SheetGrid } from "./sheet-grid";

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps only a window of a long sheet's rows in the page", async () => {
  const rows = Array.from({ length: 50_000 }, (_, index) => [`row ${index + 1}`, String(index)]);
  await act(async () =>
    root?.render(<SheetGrid rows={rows} columnWidths={[120, 80]} merges={[]} label="Log" />),
  );

  const drawn = container.querySelectorAll("tbody tr:not([aria-hidden])");
  expect(drawn.length).toBeGreaterThan(0);
  expect(drawn.length).toBeLessThan(100);
  expect(container.querySelector("table")?.getAttribute("aria-rowcount")).toBe("50001");
});

it("spans a merged title across its columns", async () => {
  await act(async () =>
    root?.render(
      <SheetGrid
        rows={[
          ["Doanh thu", "", ""],
          ["Hà Nội", "1", "2"],
        ]}
        columnWidths={[100, 100, 100]}
        merges={[{ row: 0, column: 0, rows: 1, columns: 3 }]}
        label="Doanh thu"
      />,
    ),
  );

  const firstRow = container.querySelector("tbody tr");
  expect(firstRow?.querySelectorAll("td")).toHaveLength(1);
  expect(firstRow?.querySelector("td")?.colSpan).toBe(3);
});
