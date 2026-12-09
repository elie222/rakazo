// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { RpcClient } from "../../lib/query/rpc";
import { usePageRoutineAction } from "./use-page-routine-action";

it("confirms the server's routine name and runs only the approved revision", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const preview = vi.fn(async () => ({
    name: "Refresh report",
    updatedAt: "2026-12-09T12:00:00Z",
  }));
  const runFromPage = vi.fn(async () => ({ runId: "run-1", groupId: null }));
  const rpc = {
    pages: { routineAction: preview },
    routines: { runFromPage },
  } as unknown as RpcClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Page({ version }: { version: number }) {
    const { prepare, dialog } = usePageRoutineAction(rpc, "page-1", version);
    return (
      <>
        <button type="button" onClick={() => void prepare("routine-1")}>
          Page label
        </button>
        {dialog}
      </>
    );
  }
  async function click(label: string) {
    const button = Array.from(document.querySelectorAll("button")).find(
      (node) => node.textContent === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  try {
    await act(async () => root.render(<Page version={1} />));
    await click("Page label");
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Refresh report");
    expect(runFromPage).not.toHaveBeenCalled();
    await click("Cancel");
    expect(runFromPage).not.toHaveBeenCalled();

    await click("Page label");
    await act(async () => root.render(<Page version={2} />));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(runFromPage).not.toHaveBeenCalled();

    await click("Page label");
    await click("Run now");
    expect(runFromPage).toHaveBeenCalledExactlyOnceWith(
      {
        routineId: "routine-1",
        clientNonce: expect.any(String),
        pageId: "page-1",
        version: 2,
        updatedAt: "2026-12-09T12:00:00Z",
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
