import { describe, expect, it } from "vitest";
import { emptyStateActionLayout } from "./empty-state-layout";

describe("emptyStateActionLayout", () => {
  it("centers compact actions at standard text scales while preserving caller overrides", () => {
    expect(emptyStateActionLayout(1)).toEqual({
      fill: false,
      paddingHorizontal: 32,
      style: { alignSelf: "center" },
    });
    expect(emptyStateActionLayout(1, { marginTop: 4 })).toEqual({
      fill: false,
      paddingHorizontal: 32,
      style: [{ alignSelf: "center" }, { marginTop: 4 }],
    });
    expect(emptyStateActionLayout(1, { alignSelf: "flex-start" })).toEqual({
      fill: false,
      paddingHorizontal: 32,
      style: [{ alignSelf: "center" }, { alignSelf: "flex-start" }],
    });
  });

  it("stretches actions and tightens side padding at large Dynamic Type scales", () => {
    expect(emptyStateActionLayout(1.35)).toEqual({
      fill: true,
      paddingHorizontal: 16,
      style: undefined,
    });
    expect(emptyStateActionLayout(2.5, { marginTop: 4 })).toEqual({
      fill: true,
      paddingHorizontal: 16,
      style: { marginTop: 4 },
    });
  });
});
