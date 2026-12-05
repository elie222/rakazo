import type { ProductItem } from "@rakazo/contracts";
import {
  flatProductText,
  productLinkHref,
  productPhotos,
  productStoreName,
} from "@rakazo/core/thread-cards";
import type { Result } from "../../app.contract.d.ts";

type Cards = Result<"thread">["rows"][number]["products"];

export function productCards(id: string, items: readonly ProductItem[]): Cards {
  const cards = items.flatMap((item, index) => {
    const title = flatProductText(item.title);
    if (!title) return [];
    const href = productLinkHref(item.href) ?? "";
    return [
      {
        id: `${index}:${title}`,
        title,
        href,
        price: flatProductText(item.price) ?? "",
        store: flatProductText(productStoreName({ store: item.store, href })) ?? "",
        badge: flatProductText(item.badge) ?? "",
        rating: item.rating === undefined ? "" : String(item.rating),
        reviews:
          item.reviews === undefined
            ? ""
            : `${item.reviews} ${item.reviews === 1 ? "review" : "reviews"}`,
        photos: [...new Set(productPhotos(item).map((url) => new URL(url).href))],
      },
    ];
  });
  return { id, items: cards, photoSet: cards.flatMap((card) => card.photos).join("\n") };
}
