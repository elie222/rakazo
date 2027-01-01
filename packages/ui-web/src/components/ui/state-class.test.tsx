import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Separator } from "./separator.js";

it("merges classes derived from the current separator orientation", () => {
  for (const orientation of ["vertical", "horizontal"] as const) {
    const html = renderToStaticMarkup(
      <Separator
        orientation={orientation}
        className={(state) => (state.orientation === "vertical" ? "bg-primary" : undefined)}
      />,
    );
    expect(html).toContain("shrink-0");
    expect(html.includes("bg-primary")).toBe(orientation === "vertical");
    expect(html.includes("bg-border")).toBe(orientation === "horizontal");
  }
});
