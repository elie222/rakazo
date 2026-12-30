// @vitest-environment ctrl-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ChatMarkdown } from "./markdown.web";

describe("web markdown table text direction", () => {
  it("sets dir='rtl' on RTL tables even inside an LTR message", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const markdown = [
      "English lead-in paragraph.",
      "",
      "| منبع | آخرین تاریخ محتوا |",
      "| :--- | --- |",
      "| The Hacker News | ۵ دسامبر |",
      "",
      "| Item | Qty |",
      "| --- | --- |",
      "| Apple | 5 |",
    ].join("\n");

    await act(async () => {
      root.render(
        <div dir="auto">
          <ChatMarkdown>{markdown}</ChatMarkdown>
        </div>,
      );
    });

    const tables = [...container.querySelectorAll<HTMLTableElement>("table.rk-table")];
    expect(tables).toHaveLength(2);
    expect(tables[0]?.getAttribute("dir")).toBe("rtl");
    expect(tables[0]?.querySelectorAll("thead th")[0]?.className).toContain("rk-align-left");
    expect(tables[0]?.querySelectorAll("thead th")[1]?.className).toBe("");
    expect(tables[1]?.hasAttribute("dir")).toBe(false);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
