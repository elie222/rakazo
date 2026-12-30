import type { WebContents } from "electron";
import type { IpcCaller } from "../ipc/ipc.js";

export function createBadgeHandler(setBadgeCount: (count: number) => boolean) {
  const counts = new Map<WebContents, number>();
  const update = () =>
    setBadgeCount(
      Math.min(
        9999,
        [...counts.values()].reduce((sum, count) => sum + count, 0),
      ),
    );
  return ({ sender }: Pick<IpcCaller, "sender">, count: unknown): boolean => {
    try {
      if (!counts.has(sender)) {
        const clear = (destroyed: boolean) => {
          if (destroyed) counts.delete(sender);
          else counts.set(sender, 0);
          try {
            update();
          } catch {
            // Platforms without badges have nothing to clear.
          }
        };
        sender.on("did-navigate", () => clear(false));
        sender.on("render-process-gone", () => clear(false));
        sender.once("destroyed", () => clear(true));
      }
      counts.set(
        sender,
        typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : 0,
      );
      return update();
    } catch {
      return false;
    }
  };
}
