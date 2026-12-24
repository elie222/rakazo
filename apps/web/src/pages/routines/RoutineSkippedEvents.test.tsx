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

const nextCursor = { id: "event:1", createdAt: "2026-01-02T12:00:00Z" };
const newest: SkippedEvents = {
  events: [{ id: "event:1", text: "subject: Lunch?", at: nextCursor.createdAt }],
  nextCursor,
};
const oldest: SkippedEvents = {
  events: [{ id: "event:2", text: "subject: Refund please", at: "2026-01-01T12:00:00Z" }],
  nextCursor: null,
};

it("reaches every skipped event, and says when a read fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  routines.skippedEvents
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(newest)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(oldest);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const shows = (text: string) =>
    act(async () => vi.waitFor(() => expect(container.textContent).toContain(text)));
  const press = (name: string) =>
    act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === name)!.click(),
    );
  const failure = "Could not load skipped events";
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <RoutineSkippedEvents routineId="routine-1" />
        </QueryClientProvider>,
      ),
    );
    await shows(failure);
    await press("Try again");
    await shows("Lunch?");
    expect(container.textContent).not.toContain(failure);
    await press("Load older events");
    await shows(failure);
    expect(container.textContent).toContain("Lunch?");
    await press("Load older events");
    await shows("Refund please");
    expect(container.textContent).toContain("Lunch?");
    expect(container.textContent).not.toContain(failure);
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
