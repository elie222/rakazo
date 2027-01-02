import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { McpHeadersEditor } from "./McpServerForm";

const draft = { headers: [{ name: "Authorization", value: "" }] };
const update = () => {};

describe("McpHeadersEditor", () => {
  it("marks a stored header value as stored without putting it in the input", () => {
    const html = renderToStaticMarkup(
      <McpHeadersEditor
        draft={draft}
        update={update}
        savedNames={["Authorization"]}
        disabled={false}
      />,
    );
    expect(html).toContain('placeholder="••••••••"');
    expect(html).toContain('value=""');
  });

  it("keeps the ordinary placeholder when no value is stored for the header", () => {
    expect(
      renderToStaticMarkup(<McpHeadersEditor draft={draft} update={update} disabled={false} />),
    ).toContain('placeholder="Header value"');
  });
});
