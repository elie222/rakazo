/** The Notch draws a photo avatar a few dozen pixels wide, and main refuses anything over 40 KB. */
const SIZE = 96;
/** The most photos kept: those of the bots at work, with room for a few that left. */
const KEPT = 32;

const made = new Map<string, string>();
const pending = new Set<string>();

/**
 * A small copy of a photo avatar (a data URL), or undefined until it is ready: `onReady` runs then.
 * Each photo is shrunk once and kept; the thumbnail (about 96 px) travels with each state sent.
 */
function keep(photo: string, thumbnail: string) {
  pending.delete(photo);
  made.set(photo, thumbnail);
  // The oldest goes first: a Map keeps its keys in the order they came.
  for (const old of made.keys()) {
    if (made.size <= KEPT) break;
    made.delete(old);
  }
}

export function notchThumbnail(photo: string, onReady: () => void): string | undefined {
  const known = made.get(photo);
  if (known !== undefined || pending.has(photo)) return known;
  pending.add(photo);
  const image = new Image();
  image.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = SIZE;
    canvas.height = SIZE;
    // Centered and cropped to a square, as the app's round avatar crops it.
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    canvas
      .getContext("2d")
      ?.drawImage(
        image,
        (image.naturalWidth - side) / 2,
        (image.naturalHeight - side) / 2,
        side,
        side,
        0,
        0,
        SIZE,
        SIZE,
      );
    keep(photo, canvas.toDataURL("image/webp", 0.8));
    onReady();
  };
  // A photo that cannot be read stays a plain bot in the Notch.
  image.onerror = () => keep(photo, "");
  image.src = photo;
  return undefined;
}
