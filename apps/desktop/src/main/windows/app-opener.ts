export type OpenMode = "launch" | "switch" | "alongside";
type OpenOnce = (targetUrl: string, mode: OpenMode) => Promise<boolean>;

/**
 * Keeps one app open in flight. A launch or reopen joins it. A server switch
 * never adopts another open's result (that open may be for a different server
 * and accepts the web app's error screen), so it fails while one is running.
 */
export function createAppOpener(openOnce: OpenOnce) {
  let inFlight: Promise<boolean> | null = null;
  return {
    busy: () => inFlight !== null,
    pending: () => inFlight,
    open(targetUrl: string, mode: OpenMode = "launch"): Promise<boolean> {
      if (inFlight !== null) return mode === "launch" ? inFlight : Promise.resolve(false);
      inFlight = openOnce(targetUrl, mode).finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}
