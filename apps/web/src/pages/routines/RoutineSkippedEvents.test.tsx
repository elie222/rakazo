// @vitest-environment jsdom

import type { RoutineSkippedEvents as SkippedEvents } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const routines = vi.hoisted(() => ({ skippedEvents: vi.fn() }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: { routines },
  rpcForSpace: () => ({ routines }),
  createSpaceRpc: () => ({ routines }),
  selectedSpaceId: () => null,
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button type="button" {...props} />
  ),
  Disclosure: ({ summary, children }: { summary: ReactNode; children: ReactNode }) => (
    <details>
      <summary>{summary}</summary>
      {children}
    </details>
  ),
  SectionHeading: (props: ComponentProps<"h3">) => <h3 {...props} />,
}));

import { RoutineSkippedEvents } from "./RoutineSkippedEvents";

afterEach(() => vi.unstubAllGlobals());

it("reaches every skipped event, a page at a time", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const nextCursor = { id: "event:1", createdAt: "2026-01-02T12:00:00Z" };
  routines.skippedEvents.mockImplementation(
    async ({ before }: { before?: unknown }): Promise<SkippedEvents> =>
      before
        ? {
            events: [{ id: "event:2", text: "subject: Refund please", at: "2026-01-01T12:00:00Z" }],
            nextCursor: null,
          }
        : {
            events: [{ id: "event:1", text: "subject: Lunch?", at: nextCursor.createdAt }],
            nextCursor,
          },
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const settled = (check: () => void) => act(async () => vi.waitFor(check));
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <RoutineSkippedEvents routineId="routine-1" />
        </QueryClientProvider>,
      ),
    );
    await settled(() => expect(container.textContent).toContain("Lunch?"));
    await act(async () => container.querySelector("button")!.click());
    await settled(() => expect(container.textContent).toContain("Refund please"));
    expect(container.textContent).toContain("Lunch?");
    expect(routines.skippedEvents).toHaveBeenLastCalledWith(
      { routineId: "routine-1", before: nextCursor },
      expect.anything(),
    );
    expect(container.querySelector("button")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
