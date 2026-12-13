import { notificationAvatarSource } from "@rakazo/core";

export { notificationAvatarSource } from "@rakazo/core";

const ICON_SIZE = 96;

// Chromium and Electron do not reliably draw SVG notification icons.
export function rasterizeAvatar(source: string, size = ICON_SIZE): Promise<string | undefined> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext("2d");
        if (!context) return resolve(undefined);
        context.drawImage(image, 0, 0, size, size);
        resolve(canvas.toDataURL("image/png"));
      } catch {
        resolve(undefined);
      }
    };
    image.onerror = () => resolve(undefined);
    image.src = source;
  });
}

type IconCache = Map<string, Promise<string | undefined>>;
export function trayIcon(
  bot: Parameters<typeof notificationAvatarSource>[0],
  previousIcons: IconCache,
  nextIcons: IconCache,
) {
  const avatar = notificationAvatarSource(bot);
  // Keep the native menu independent of network loads. Photo avatars use the bot's
  // generated silhouette here, so a slow image never holds up a menu update.
  const source = avatar.startsWith("data:image/svg+xml,")
    ? avatar
    : notificationAvatarSource({ ...bot, color: "" });
  const image = nextIcons.get(source) ?? previousIcons.get(source) ?? rasterizeAvatar(source, 32);
  nextIcons.set(source, image);
  return image;
}
