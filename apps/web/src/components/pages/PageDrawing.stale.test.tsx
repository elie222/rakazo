// @vitest-environment ctrl-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PageDrawing, usePageDrawing } from "./PageDrawing";

it("waits for the replacement document even if the previous height arrives late", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  function Page({ html }: { html: string }) {
    const drawing = usePageDrawing(html);
    return <PageDrawing drawing={drawing} title="Example" />;
  }
  const frame = () => container.querySelector<HTMLIFrameElement>('[title="Example"]')!;
  const height = (source: Window | null) =>
    act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source,
          data: { type: "rakazo-page:height", height: 300 },
        }),
      );
    });
  try {
    await act(async () => root.render(<Page html="A" />));
    const previous = frame().contentWindow;
    await act(async () => root.render(<Page html="B" />));
    await height(previous);
    expect(container.querySelector('[data-testid="page-loading"]')).not.toBeNull();
    await height(frame().contentWindow);
    expect(container.querySelector('[data-testid="page-loading"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
