// @vitest-environment ctrl-dom
import { expect, it, vi } from "vitest";
import { installSelectionComment } from "./selection-comment.js";

it("keeps whole emoji at the selection and fallback section limits", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const prefix = "a".repeat(199);
  const quote = prefix + "😀" + "b".repeat(797);
  host.textContent = quote + "😀tail";
  installSelectionComment(host, "Comment", new Map());
  const post = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  try {
    window.getSelection()!.selectAllChildren(host);
    document.querySelector<HTMLButtonElement>(".rk-selection-comment")!.click();
    expect(post).toHaveBeenCalledWith(
      { type: "rakazo-page:comment", section: prefix, text: quote + "…" },
      "*",
    );
  } finally {
    post.mockRestore();
    document.body.replaceChildren();
  }
});
