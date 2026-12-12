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
        sender.once("destroyed", () => {
          counts.delete(sender);
          try {
            update();
          } catch {
            // Platforms without badges have nothing to clear.
          }
        });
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
