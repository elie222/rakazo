import type { MapSnapshotProvider } from "@rakazo/adapter-kit";
import type { PageMapPicture, PageMapView } from "@rakazo/contracts";
import { PAGE_MAP_IMAGE_PREFIX } from "@rakazo/contracts";
import { ClientError, concurrencySlots, deadlineSignal } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";

const TIMEOUT_MS = 10_000;
/** Each draw holds its tiles and shapes in memory, so only a few run at once. */
const withDrawSlot = concurrencySlots(3);

/** One picture from the configured map source. Nothing is stored. */
export async function drawPageMap(
  provider: MapSnapshotProvider | undefined,
  view: PageMapView,
): Promise<PageMapPicture> {
  const unavailable = new ClientError("SERVICE_UNAVAILABLE", "The map is unavailable");
  if (!provider) throw unavailable;
  try {
    // Waiting for a turn counts against the same deadline as drawing.
    const signal = deadlineSignal(TIMEOUT_MS);
    const draw = () => provider.snapshot(view, signal);
    const { svg, attribution } = await withDrawSlot(draw, signal);
    return {
      // Percent-encoded rather than base64, which compresses much worse.
      image: `${PAGE_MAP_IMAGE_PREFIX}${encodeURIComponent(svg)}`,
      attribution,
    };
  } catch (error) {
    getLogger().warn("map snapshot failed", {
      reason: error instanceof Error ? error.message : "unknown",
    });
    throw unavailable;
  }
}
