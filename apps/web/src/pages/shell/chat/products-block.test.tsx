// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { RemoteImagesContext } from "@rakazo/chat-ui/web";
import type { ProductItem } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProductsBlockView } from "./products-block";

const photo = (name: string) => `https://images.example.test/${name}.png`;
const tumbler: ProductItem = {
  title: "Trail tumbler",
  images: [photo("front"), photo("side"), photo("lid")],
  href: "https://shop.example.test/tumbler",
  store: "Trail Supply",
  badge: "Most reviewed",
};

// The row's size and offset, which jsdom does not lay out.
const row = { scrollWidth: 1000, clientWidth: 400, scrollLeft: 0 };
const PHOTO_WIDTH = 224;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe() {
        this.callback();
      }
      disconnect() {}
    },
  );
  Object.assign(row, { scrollWidth: 1000, clientWidth: 400, scrollLeft: 0 });
  for (const key of Object.keys(row) as (keyof typeof row)[])
    Object.defineProperty(HTMLUListElement.prototype, key, {
      configurable: true,
      get: () => row[key],
    });
  Object.defineProperty(HTMLDivElement.prototype, "clientWidth", {
    configurable: true,
    get: () => PHOTO_WIDTH,
  });
  HTMLUListElement.prototype.scrollBy = vi.fn();
  HTMLDivElement.prototype.scrollTo = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  for (const key of [...Object.keys(row), "scrollBy"])
    delete (HTMLUListElement.prototype as unknown as Record<string, unknown>)[key];
  delete (HTMLDivElement.prototype as unknown as Record<string, unknown>).clientWidth;
  delete (HTMLDivElement.prototype as unknown as Record<string, unknown>).scrollTo;
  vi.unstubAllGlobals();
});

// Most cases read as someone who turned on loading web images.
const render = (
  items: ProductItem[],
  loadRemote = true,
  onNotifyRestock?: (item: ProductItem) => void,
  onBuy?: (item: ProductItem) => void,
) =>
  act(() =>
    root.render(
      <RemoteImagesContext.Provider value={loadRemote}>
        <ProductsBlockView items={items} onNotifyRestock={onNotifyRestock} onBuy={onBuy} />
      </RemoteImagesContext.Provider>,
    ),
  );
const button = (name: string) =>
  container.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);

it("holds photos from other hosts until Show photos, which loads the whole row", () => {
  const held = [photo("held-front"), photo("held-side")];
  render(
    [
      { ...tumbler, images: held },
      { ...tumbler, title: "Metro mug", images: [photo("held-mug")] },
    ],
    false,
  );
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("li")?.textContent).toMatch(/^T/);
  const show = [...container.querySelectorAll("button")].filter(
    (b) => b.textContent === "Show photos",
  );
  expect(show).toHaveLength(1);
  act(() => show[0]!.click());
  expect([...container.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([
    ...held,
    photo("held-mug"),
  ]);
  expect(container.textContent).not.toContain("Show photos");
});

it("holds a store's own image host photo like any other while web images are off", () => {
  const shop = "https://m.media-amazon.com/images/I/kettle.jpg";
  render([{ ...tumbler, images: [shop] }], false);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("li")?.textContent).toMatch(/^T/);
  expect(container.textContent).toContain("Show photos");
});

it("renders a card whose link is not a readable address", () => {
  render([{ title: "Paper filters", images: [photo("paper")], href: "https://[bad" }]);
  expect(container.querySelector("li")?.textContent).toContain("Paper filters");
});

it("loads every photo when web images are on, without sending the page address", () => {
  render([tumbler]);
  const images = [...container.querySelectorAll("img")];
  expect(images.map((image) => image.getAttribute("src"))).toEqual(tumbler.images);
  for (const image of images) {
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(image.getAttribute("loading")).toBe("lazy");
  }
});

it("shows arrows only toward the side with more cards, and pages the row", () => {
  render([tumbler, { ...tumbler, title: "Metro mug" }, { ...tumbler, title: "Camp flask" }]);
  expect(button("Previous products")).toBeNull();
  act(() => button("Next products")!.click());
  expect(HTMLUListElement.prototype.scrollBy).toHaveBeenCalledWith({
    left: 400,
    behavior: "smooth",
  });
  row.scrollLeft = 600;
  act(() => container.querySelector("ul")!.dispatchEvent(new Event("scroll")));
  expect(button("Next products")).toBeNull();
  expect(button("Previous products")).not.toBeNull();
});

it("fades only the row's cut-off end, never the card snapped to its start", () => {
  render([tumbler, { ...tumbler, title: "Metro mug" }, { ...tumbler, title: "Camp flask" }]);
  const list = () => container.querySelector("ul")!;
  expect(list().style.maskImage).toContain("transparent");
  row.scrollLeft = 300;
  act(() => list().dispatchEvent(new Event("scroll")));
  expect(list().style.maskImage).not.toMatch(/^linear-gradient\(to right, transparent/);
  row.scrollLeft = 600;
  act(() => list().dispatchEvent(new Event("scroll")));
  expect(list().style.maskImage).toBe("");
});

it("moves keyboard focus to the other arrow when the pressed one reaches the end", () => {
  render([tumbler, { ...tumbler, title: "Metro mug" }, { ...tumbler, title: "Camp flask" }]);
  button("Next products")!.focus();
  act(() => button("Next products")!.click());
  row.scrollLeft = 600;
  act(() => container.querySelector("ul")!.dispatchEvent(new Event("scroll")));
  expect(button("Next products")).toBeNull();
  expect(document.activeElement).toBe(button("Previous products"));
});

it("switches a card's photo from its dots", () => {
  render([tumbler]);
  expect(button("Photo 1 of 3")?.getAttribute("aria-current")).toBe("true");
  act(() => button("Photo 3 of 3")!.click());
  expect(button("Photo 1 of 3")?.getAttribute("aria-current")).toBe("false");
  expect(button("Photo 3 of 3")?.getAttribute("aria-current")).toBe("true");
  expect(HTMLDivElement.prototype.scrollTo).toHaveBeenCalledWith({
    left: 2 * PHOTO_WIDTH,
    behavior: "smooth",
  });
});

it("shows a badge only on its own card", () => {
  render([tumbler, { ...tumbler, title: "Metro mug", badge: undefined }]);
  const [badged, plain] = container.querySelectorAll("li");
  expect(badged?.textContent).toContain("Most reviewed");
  expect(plain?.textContent).not.toContain("Most reviewed");
});

it("marks a sold-out card and offers to watch it without opening its link", () => {
  const notify = vi.fn();
  const soldOut = { ...tumbler, badge: undefined, inStock: false, variant: "Sage, 20 oz" };
  render([soldOut], true, notify);
  const card = container.querySelector("li")!;
  expect(card.textContent).toContain("Out of stock");
  expect(card.textContent).toContain("Sage, 20 oz");
  const watch = [...card.querySelectorAll("button")].find((b) => b.textContent === "Notify me");
  expect(watch?.closest("a")).toBeNull();
  act(() => watch!.click());
  expect(notify).toHaveBeenCalledExactlyOnceWith(soldOut);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

it("keeps the bot's own badge on a sold-out card", () => {
  render([{ ...tumbler, inStock: false }], true, vi.fn());
  expect(container.textContent).toContain("Most reviewed");
  expect(container.textContent).not.toContain("Out of stock");
});

it.each([
  ["in stock", { ...tumbler, inStock: true }, vi.fn()],
  [
    "with no address a watch can check",
    { ...tumbler, inStock: false, href: "http://shop.example.test/a" },
    vi.fn(),
  ],
  ["where the reader cannot write", { ...tumbler, inStock: false }, undefined],
])("offers no watch for an item %s", (_case, item, notify) => {
  render([item], true, notify);
  expect(container.textContent).not.toContain("Notify me");
});

it("names a card's link once, not again for each photo", () => {
  render([tumbler]);
  const photos = [...container.querySelectorAll("a img")];
  expect(photos).toHaveLength(3);
  for (const image of photos) expect(image.getAttribute("alt")).toBe("");
});

it("opens the whole card through the link confirmation", () => {
  render([tumbler]);
  const click = new MouseEvent("click", { button: 0, bubbles: true, cancelable: true });
  act(() => container.querySelector("img")!.dispatchEvent(click));
  expect(click.defaultPrevented).toBe(true);
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
    "shop.example.test",
  );
});

it("puts the store's letter where a photo fails to load", () => {
  render([{ ...tumbler, images: [photo("missing")] }]);
  act(() => container.querySelector("img")!.dispatchEvent(new Event("error")));
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("li")?.textContent).toMatch(/^T/);
});

it("shows every detail on a card, including a zero rating", () => {
  render([
    {
      title: "Paper filters",
      images: [photo("paper")],
      price: "$6",
      href: "https://www.brew.example.test/paper",
      badge: "Reusable",
      rating: 0,
      reviews: 0,
    },
  ]);
  const list = container.querySelector("ul");
  expect(list?.querySelector("a")?.getAttribute("href")).toBe(
    "https://www.brew.example.test/paper",
  );
  for (const text of ["Paper filters", "$6", "Reusable", "★ 0", "(0)", "brew.example.test"])
    expect(list?.textContent).toContain(text);
  expect(list?.querySelector('[aria-label="Rated 0 out of 5"]')).not.toBeNull();
});

it("counts a single review in the singular", () => {
  render([{ title: "Paper filters", images: [photo("paper")], reviews: 1 }]);
  expect(container.querySelector('[aria-label="1 review"]')).not.toBeNull();
});

it("offers to buy a linked item, and opens an ordered item's order instead", () => {
  const onBuy = vi.fn();
  const orderHref = "https://shop.example.test/orders/7";
  render(
    [tumbler, { ...tumbler, title: "Metro mug", orderHref }, { ...tumbler, href: undefined }],
    true,
    undefined,
    onBuy,
  );
  const [linked, ordered, unlinked] = container.querySelectorAll("li");
  const buy = [...linked!.querySelectorAll("button")].find((b) => b.textContent === "Buy");
  act(() => buy!.click());
  expect(onBuy).toHaveBeenCalledWith(tumbler);
  // A row holds several, so each names its product to a screen reader.
  expect(buy!.getAttribute("aria-label")).toBe(`Buy ${tumbler.title}`);
  expect(ordered!.textContent).not.toContain("Buy");
  const order = [...ordered!.querySelectorAll("a")].find((a) => a.textContent === "View order");
  expect(order?.getAttribute("href")).toBe(orderHref);
  expect(order?.getAttribute("aria-label")).toBe("View order for Metro mug");
  expect(unlinked!.textContent).not.toContain("Buy");
});

it("offers a hotel to the chat without a cart action, even with no photo", () => {
  const hotel = {
    title: "Park Hotel",
    isHotel: true,
    href: "https://stay.example.test/park",
    images: [],
  };
  const onBuy = vi.fn();
  act(() => root.render(<ProductsBlockView items={[hotel]} onBuy={onBuy} inCart={() => false} />));
  expect(button("Add Park Hotel to cart")).toBeNull();
  act(() => button("Book Park Hotel")!.click());
  expect(onBuy).toHaveBeenCalledExactlyOnceWith(hotel);
});
