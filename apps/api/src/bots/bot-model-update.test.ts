import { describe, expect, it } from "vitest";
import { modelChangeNotice } from "./bot-model-update.js";

const catalog = [
  { provider: "anthropic", id: "claude-opus", label: "Opus" },
  // A declared custom vision model is listed under its raw ID.
  {
    provider: "openai-compatible",
    id: "acme-private-vision",
    label: "acme-private-vision",
    placeholder: true,
  },
];

describe("model change notice", () => {
  it("names a catalog model", () => {
    expect(modelChangeNotice(catalog, "anthropic", "claude-opus")).toEqual({
      kind: "model_change",
      name: "Opus",
    });
  });

  it("keeps a placeholder entry's raw ID out of the shared notice", () => {
    expect(modelChangeNotice(catalog, "openai-compatible", "acme-private-vision")).toStrictEqual({
      kind: "model_change",
    });
  });

  it("marks a switch to the default model", () => {
    expect(modelChangeNotice(catalog, null, null)).toEqual({ kind: "model_change", name: null });
  });
});
