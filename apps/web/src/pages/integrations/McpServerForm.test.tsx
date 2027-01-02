import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { McpHeaderFields } from "./McpServerForm";

const draft = { headerName: "Authorization", headerValue: "" };
const update = () => {};

describe("McpHeaderFields", () => {
  it("marks a stored header value as stored without putting it in the input", () => {
    const html = renderToStaticMarkup(
      <McpHeaderFields draft={draft} update={update} hasStoredValue />,
    );
    expect(html).toContain("Stored encrypted");
    expect(html).toContain('value=""');
  });

  it("keeps the ordinary placeholder when no value is stored for the header", () => {
    expect(renderToStaticMarkup(<McpHeaderFields draft={draft} update={update} />)).toContain(
      "Optional header value",
    );
  });
});
