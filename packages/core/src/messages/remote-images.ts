export const REMOTE_IMAGES_STORAGE_KEY = "rakazo.loadRemoteImages";
export type RemoteImagesPreference = "on" | "off";

/**
 * Missing and unknown values stay off: a markdown image from the web waits for the reader's tap
 * unless they explicitly chose to load web images automatically on this device.
 */
export function normalizeRemoteImagesPreference(
  raw: string | null | undefined,
): RemoteImagesPreference {
  return raw?.trim().toLowerCase() === "on" ? "on" : "off";
}

// Big stores' own image servers, which serve the store's photos rather than fetching other
// addresses, so a photo URL a tricked bot writes is not read by whoever it targets.
const SHOP_IMAGE_HOSTS = new Set([
  "m.media-amazon.com",
  "images-na.ssl-images-amazon.com",
  "rukminim1.flixcart.com",
  "rukminim2.flixcart.com",
  "i5.walmartimages.com",
  "cdn.shopify.com",
  "i.ebayimg.com",
  "i.etsystatic.com",
  "pisces.bbystatic.com",
  "ae01.alicdn.com",
]);

/** Whether a product photo comes from a big store's own image server, so it loads without a tap. */
export function isShopImageUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && SHOP_IMAGE_HOSTS.has(hostname);
  } catch {
    return false;
  }
}
