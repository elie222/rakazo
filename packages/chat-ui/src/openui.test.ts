import { describe, expect, it } from "vitest";
import { extractOpenUiDeclarations, isOpenUiFence, isRenderableOpenUiBlock } from "./openui";

describe("OpenUI fence helpers", () => {
  it("matches openui fence info strings case-insensitively", () => {
    expect(isOpenUiFence("openui")).toBe(true);
    expect(isOpenUiFence("OpenUI")).toBe(true);
    expect(isOpenUiFence("  openui title=dashboard")).toBe(true);
    expect(isOpenUiFence("")).toBe(false);
    expect(isOpenUiFence(undefined)).toBe(false);
    expect(isOpenUiFence("openui2")).toBe(false);
    expect(isOpenUiFence("text openui")).toBe(false);
  });

  it("extracts declarations and requires a root entry before rendering", () => {
    const sample = [
      "// dashboard overview",
      "kpis = Row([Card(title='Open', value=12)])",
      "chart = BarChart(data=byStage)",
      "root = Stack([kpis, chart])",
    ].join("\n");
    expect(extractOpenUiDeclarations(sample)).toEqual(["kpis", "chart", "root"]);
    expect(isRenderableOpenUiBlock(sample)).toBe(true);
    expect(isRenderableOpenUiBlock("kpis = Row([])")).toBe(false);
    expect(isRenderableOpenUiBlock("   ")).toBe(false);
  });
});
