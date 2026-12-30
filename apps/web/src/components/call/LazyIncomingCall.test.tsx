// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LazyIncomingCall } from "./LazyIncomingCall";

vi.mock("./IncomingCall", () => {
  throw new Error("chunk did not load");
});

it("leaves the app up when it cannot load", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onCaughtError = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container, { onCaughtError });
  await act(async () =>
    root.render(
      <>
        the app
        <LazyIncomingCall ready bots={[]} onAnswered={() => undefined} />
      </>,
    ),
  );
  await vi.waitFor(() => expect(onCaughtError).toHaveBeenCalledOnce());
  expect(container.textContent).toBe("the app");
  act(() => root.unmount());
});
