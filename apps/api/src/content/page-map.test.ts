import type { PageMapView } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it } from "vitest";
import { drawPageMap } from "./page-map.js";

const view: PageMapView = { lat: 0, lng: 0, zoom: 3, width: 640, height: 360, theme: "light" };

describe("page map", () => {
  it("draws three maps at once, and a failed draw gives its turn to the next", async () => {
    const draws: ReturnType<typeof deferred<{ svg: string; attribution: string }>>[] = [];
    const provider = {
      snapshot: () => {
        const draw = deferred<{ svg: string; attribution: string }>();
        draws.push(draw);
        return draw.promise;
      },
    };
    const maps = Array.from({ length: 4 }, () => drawPageMap(provider, view));
    await flush();
    expect(draws).toHaveLength(3);

    draws[0]!.reject(new Error("no tiles"));
    await expect(maps[0]).rejects.toThrow("The map is unavailable");
    await flush();
    expect(draws).toHaveLength(4);
    for (const draw of draws.slice(1)) draw.resolve({ svg: "", attribution: "" });
    await Promise.all(maps.slice(1));
  });
});
