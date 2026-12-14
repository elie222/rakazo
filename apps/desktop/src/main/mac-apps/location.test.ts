import { describe, expect, it, vi } from "vitest";
import { locationHandler } from "./location.js";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";

const operation = { action: "get_current_location", input: {} };

function context(commands: Record<string, MacHelperAnswer>) {
  const helper = vi.fn(
    async (command: string): Promise<MacHelperAnswer> =>
      commands[command] ?? { ok: false, error: "failed" },
  );
  return { helper, confirm: vi.fn(async () => true) } satisfies MacAppContext;
}

async function run(ctx: MacAppContext) {
  const prepared = await locationHandler.prepare(operation, ctx);
  return "perform" in prepared ? prepared.perform() : prepared;
}

describe("locationHandler", () => {
  it("reports Location Services refused as denied without asking the person", async () => {
    const ctx = context({ access: { ok: false, error: "denied" } });
    expect(await run(ctx)).toEqual({ status: "denied" });
    expect(ctx.confirm).not.toHaveBeenCalled();
  });

  it("answers unavailable rather than share a fix from earlier", async () => {
    const capturedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const ctx = context({
      access: { ok: true, data: true },
      current: { ok: true, data: { latitude: 45.5, longitude: -73.6, capturedAt } },
    });
    expect(await run(ctx)).toEqual({ status: "unavailable" });
  });
});

it("rounds coordinates before they leave the Mac", async () => {
  const capturedAt = new Date().toISOString();
  const ctx = context({
    access: { ok: true, data: true },
    current: { ok: true, data: { latitude: 45.50172, longitude: -73.56736, capturedAt } },
  });
  expect(await run(ctx)).toEqual({
    status: "ok",
    data: { latitude: 45.502, longitude: -73.567, capturedAt },
  });
});
