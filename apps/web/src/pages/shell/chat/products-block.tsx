import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { productIllustration } from "@rakazo/chat-ui/product-art";
import {
  markRemoteImageLoaded,
  RemoteImagesContext,
  remoteImageRenders,
  useLinkFavicon,
  useLinkPrompt,
} from "@rakazo/chat-ui/web";
import type { ProductItem } from "@rakazo/contracts";
import {
  productLinkHref,
  productListingTarget,
  productPhotos,
  productRestockCard,
  productStoreName,
} from "@rakazo/core";
import { Badge, Button, buttonVariants } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import {
  BellIcon,
  Check,
  ChevronLeftIcon,
  ChevronRightIcon,
  ImageIcon,
  ShoppingCart,
} from "lucide-react";
import type { ReactNode, RefObject, UIEvent } from "react";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

/** Whether the row can scroll toward each side, and which way its start faces. */
type RowEdges = { start: boolean; end: boolean; rtl: boolean };

export function ProductsBlockView({
  items,
  onBuy,
  onBuyFromCart,
  onNotifyRestock,
  inCart,
  onCart,
}: {
  items: readonly ProductItem[];
  /** Offers to buy an item; absent where the reader cannot write in the chat. */
  onBuy?: (item: ProductItem) => void;
  onBuyFromCart?: (index: number) => void;
  /** Offers to watch a sold-out item; absent where the reader cannot write in the chat. */
  onNotifyRestock?: (item: ProductItem) => void;
  /** Whether the item at this position is in the chat's cart. */
  inCart?: (index: number) => boolean;
  /** Adds or removes the item at this position; absent where the cart cannot change now. */
  onCart?: (index: number, inCart: boolean) => void;
}) {
  const { t } = useLingui();
  const container = useRef<HTMLDivElement>(null);
  const dialog = useLinkPrompt(container);
  const row = useRef<HTMLUListElement>(null);
  const startArrow = useRef<HTMLButtonElement>(null);
  const endArrow = useRef<HTMLButtonElement>(null);
  const refocus = useRef<RefObject<HTMLButtonElement | null>>(null);
  const [edges, setEdges] = useState<RowEdges>({ start: false, end: false, rtl: false });
  // The bot writes the photo URL, which can carry chat text to its host, so photos follow the
  // reader's choice about web images.
  const loadRemote = useContext(RemoteImagesContext);
  const [, setRevision] = useState(0);
  const loads = (src: string) => remoteImageRenders(src, loadRemote, false);
  const held = items.flatMap(productPhotos).filter((src) => !loads(src));
  const measure = useCallback(() => {
    const element = row.current;
    if (!element) return;
    // Right-to-left rows scroll into negative offsets.
    const offset = Math.abs(element.scrollLeft);
    const next = {
      start: offset > 1,
      end: offset + element.clientWidth < element.scrollWidth - 1,
      rtl: directionSign(element) === -1,
    };
    // An arrow goes away at its end of the row, so its keyboard focus moves to the other one.
    const focused = document.activeElement;
    if (focused === endArrow.current && !next.end) refocus.current = startArrow;
    if (focused === startArrow.current && !next.start) refocus.current = endArrow;
    setEdges((edges) =>
      edges.start === next.start && edges.end === next.end && edges.rtl === next.rtl ? edges : next,
    );
  }, []);
  useEffect(() => {
    const element = row.current;
    if (!element) return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measure]);
  useLayoutEffect(() => {
    refocus.current?.current?.focus();
    refocus.current = null;
  });
  const page = (toEnd: boolean) => {
    const element = row.current;
    if (!element) return;
    const step = element.clientWidth * (toEnd ? 1 : -1) * directionSign(element);
    element.scrollBy({ left: step, behavior: "smooth" });
  };
  return (
    <div ref={container} className="w-full min-w-0">
      <div data-testid="product-cards" className="relative">
        <ul
          ref={row}
          aria-label={t`Products`}
          onScroll={measure}
          style={{ maskImage: edgeFade(edges) }}
          className="flex list-none snap-x snap-mandatory gap-4 overflow-x-auto [scrollbar-width:none]"
        >
          {items.map((item, index) => (
            <ProductCard
              key={`${item.title}-${index}`}
              item={item}
              index={index}
              loads={loads}
              onBuy={onBuy}
              onBuyFromCart={onBuyFromCart && (() => onBuyFromCart(index))}
              onNotifyRestock={onNotifyRestock}
              inCart={inCart?.(index) ?? false}
              onCart={onCart && ((next) => onCart(index, next))}
              showsCart={Boolean(inCart)}
            />
          ))}
        </ul>
        {edges.start && (
          <ArrowButton
            ref={startArrow}
            label={t`Previous products`}
            side="start"
            onClick={() => page(false)}
          />
        )}
        {edges.end && (
          <ArrowButton
            ref={endArrow}
            label={t`Next products`}
            side="end"
            onClick={() => page(true)}
          />
        )}
      </div>
      {held.length > 0 && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2"
          onClick={() => {
            for (const src of held) markRemoteImageLoaded(src);
            setRevision((revision) => revision + 1);
          }}
        >
          <ImageIcon aria-hidden="true" />
          {t`Show photos`}
        </Button>
      )}
      {dialog}
    </div>
  );
}

function ArrowButton({
  ref,
  label,
  side,
  onClick,
}: {
  ref: RefObject<HTMLButtonElement | null>;
  label: string;
  side: "start" | "end";
  onClick: () => void;
}) {
  const Icon = side === "start" ? ChevronLeftIcon : ChevronRightIcon;
  return (
    <Button
      ref={ref}
      variant="floating"
      size="icon-lg"
      aria-label={label}
      onClick={onClick}
      // Centred on the photos. Touch screens swipe instead.
      className={cn(
        "absolute top-32 -translate-y-1/2 [@media(hover:none)]:hidden",
        side === "start" ? "start-2" : "end-2",
      )}
    >
      <Icon className="rtl:rotate-180" aria-hidden="true" />
    </Button>
  );
}

function ProductCard({
  item,
  index,
  loads,
  onBuy,
  onBuyFromCart,
  onNotifyRestock,
  inCart,
  onCart,
  showsCart,
}: {
  index: number;
  item: ProductItem;
  loads: (src: string) => boolean;
  onBuy?: (item: ProductItem) => void;
  onBuyFromCart?: () => void;
  onNotifyRestock?: (item: ProductItem) => void;
  inCart: boolean;
  onCart?: (inCart: boolean) => void;
  showsCart: boolean;
}) {
  const { t } = useLingui();
  const { title } = item;
  const order = productLinkHref(item.orderHref);
  const buy = productListingTarget(item) ? onBuy : undefined;
  const booking = item.isHotel && Boolean(buy);
  const stock = productRestockCard(item);
  const badge = stock.outOfStockBadge ? t`Out of stock` : item.badge;
  const notify = stock.watchUrl ? onNotifyRestock : undefined;
  const track = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState(0);
  const photos = productPhotos(item).filter((src) => loads(src) && !failed.has(src));
  const current = Math.min(active, photos.length - 1);
  const show = (index: number) => {
    setActive(index);
    const element = track.current;
    element?.scrollTo({
      left: index * element.clientWidth * directionSign(element),
      behavior: "smooth",
    });
  };
  const onSwipe = (event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    setActive(Math.round(Math.abs(element.scrollLeft) / element.clientWidth));
  };
  return (
    <li
      // The outline keeps white photos apart from a light page.
      className={cn(
        "relative flex shrink-0 snap-start flex-col overflow-hidden rounded-2xl bg-card outline outline-border -outline-offset-1",
        item.isHotel ? "w-68 max-w-[85%]" : "w-56",
      )}
    >
      <ProductLink href={productLinkHref(item.href)} className="flex flex-1 flex-col">
        {photos.length > 0 ? (
          <div
            ref={track}
            onScroll={onSwipe}
            className={cn(
              "flex shrink-0 snap-x snap-mandatory overflow-x-auto bg-favicon-plate [scrollbar-width:none]",
              item.isHotel ? "h-40" : "h-64",
            )}
          >
            {photos.map((src) => (
              <img
                key={src}
                src={src}
                // The link already says the title.
                alt=""
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                draggable={false}
                onError={() => setFailed((failed) => new Set(failed).add(src))}
                className={cn(
                  "size-full shrink-0 snap-center",
                  item.isHotel ? "object-cover" : "object-contain p-5",
                )}
              />
            ))}
          </div>
        ) : item.isHotel || !item.images.length ? (
          <img
            alt=""
            src={productIllustration(item.isHotel, index)}
            className={cn("w-full shrink-0 object-cover", item.isHotel ? "h-40" : "h-64")}
          />
        ) : (
          <div className="grid h-64 shrink-0 place-items-center bg-muted">
            <StoreMark item={item} className="size-14 rounded-2xl text-heading2" />
          </div>
        )}
        <div className="flex flex-1 flex-col gap-1 p-4">
          <div className="flex items-baseline justify-between gap-2">
            <span
              className={cn(
                "text-heading3 font-semibold",
                item.isHotel ? "line-clamp-2 wrap-anywhere" : "truncate",
              )}
              dir="auto"
              title={item.title}
            >
              {item.title}
            </span>
            {item.isHotel && <ProductMeta item={item} className="shrink-0 text-caption" />}
          </div>
          {item.variant && (
            <span
              className="truncate text-body text-muted-foreground"
              dir="auto"
              title={item.variant}
            >
              {item.variant}
            </span>
          )}
          {!item.isHotel && <ProductMeta item={item} className="text-body" />}
          {!booking && item.price && (
            <span
              className="truncate text-heading3 text-muted-foreground"
              dir="auto"
              title={item.price}
            >
              {item.price}
            </span>
          )}
          {!item.isHotel && productStoreName(item) && (
            <span className="mt-auto flex min-w-0 items-center gap-2 pt-4 text-body text-muted-foreground">
              <StoreMark item={item} className="size-5 rounded-md text-caption" />
              <span className="truncate" dir="auto" title={productStoreName(item)}>
                {productStoreName(item)}
              </span>
            </span>
          )}
        </div>
      </ProductLink>
      {order ? (
        <div className="px-4 pb-4">
          <a
            href={order}
            target="_blank"
            rel="noopener noreferrer"
            // A row of cards holds several, so each names its product.
            aria-label={t`View order for ${title}`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            {t`View order`}
          </a>
        </div>
      ) : (
        buy && (
          <div className="flex flex-wrap items-center gap-2 px-4 pb-4">
            {booking && item.price && (
              <span className="min-w-0 flex-1 wrap-anywhere text-heading3 font-semibold" dir="auto">
                {item.price}
              </span>
            )}
            <Button
              type="button"
              variant={item.isHotel ? "default" : "outline"}
              className={item.isHotel ? "ms-auto rounded-full px-5" : undefined}
              size="sm"
              aria-label={item.isHotel ? t`Book ${title}` : t`Buy ${title}`}
              disabled={inCart && !onBuyFromCart}
              onClick={() => (inCart ? onBuyFromCart?.() : buy(item))}
            >
              {item.isHotel ? t`Book` : t`Buy`}
            </Button>
            {showsCart && !item.isHotel && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-pressed={inCart}
                aria-label={inCart ? t`Remove ${title} from cart` : t`Add ${title} to cart`}
                disabled={!onCart}
                onClick={() => onCart?.(!inCart)}
              >
                {inCart ? (
                  <Check data-icon="inline-start" aria-hidden="true" />
                ) : (
                  <ShoppingCart data-icon="inline-start" aria-hidden="true" />
                )}
                {inCart ? t`In cart` : t`Add to cart`}
              </Button>
            )}
          </div>
        )
      )}
      {notify && (
        <div className="px-4 pb-4">
          <Button type="button" variant="outline" size="sm" onClick={() => notify(item)}>
            <BellIcon data-icon="inline-start" aria-hidden="true" />
            {t`Notify me`}
          </Button>
        </div>
      )}
      {badge && (
        <Badge
          // A dark pill in both themes, over the photo's white.
          data-theme="dark"
          variant="secondary"
          title={badge}
          dir="auto"
          className="pointer-events-none absolute start-3 top-3 block max-w-[calc(100%-1.5rem)] truncate bg-card text-card-foreground"
        >
          {badge}
        </Badge>
      )}
      {photos.length > 1 && (
        <div
          data-theme="dark"
          className={cn(
            "absolute inset-x-0 mx-auto flex w-fit items-center gap-1.5 rounded-full bg-card/80 px-2.5 py-2 backdrop-blur-sm",
            item.isHotel ? "top-32" : "top-56",
          )}
        >
          {photos.map((src, index) => (
            <button
              key={src}
              type="button"
              aria-label={t`Photo ${index + 1} of ${photos.length}`}
              aria-current={index === current}
              onClick={() => show(index)}
              className={cn(
                "h-1.5 rounded-full transition-all duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                index === current
                  ? "w-4 bg-foreground"
                  : "w-1.5 bg-foreground/50 hover:bg-foreground/80",
              )}
            />
          ))}
        </div>
      )}
    </li>
  );
}

/** The whole product opens its link, through the same confirmation as links in replies. */
function ProductLink({
  href,
  className,
  children,
}: {
  href: string | undefined;
  className: string;
  children: ReactNode;
}) {
  if (!href) return <div className={className}>{children}</div>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
        className,
      )}
    >
      {children}
    </a>
  );
}

function ProductMeta({ item, className }: { item: ProductItem; className: string }) {
  const { i18n, t } = useLingui();
  const number = new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: 1 });
  const { rating, reviews } = item;
  if (rating === undefined && reviews === undefined) return null;
  return (
    <span className={cn("flex gap-1 text-muted-foreground", className)}>
      {rating !== undefined && (
        <span role="img" aria-label={t`Rated ${number.format(rating)} out of 5`}>
          ★ {number.format(rating)}
        </span>
      )}
      {reviews !== undefined && (
        <span
          role="img"
          aria-label={t`${plural(reviews, { one: "# review", other: "# reviews" })}`}
        >
          ({number.format(reviews)})
        </span>
      )}
    </span>
  );
}

/** The store's site icon, or its first letter when there is none. */
function StoreMark({ item, className }: { item: ProductItem; className: string }) {
  const favicon = useLinkFavicon(item.href ?? "");
  if (favicon.icon) {
    return (
      <img
        src={favicon.icon}
        alt=""
        aria-hidden
        draggable={false}
        onLoad={(event) => {
          // A 1×1 image is a tracking pixel, not an icon.
          const image = event.currentTarget;
          if (image.naturalWidth <= 1 || image.naturalHeight <= 1) favicon.unusable();
        }}
        onError={favicon.unusable}
        className={cn("shrink-0 bg-favicon-plate object-contain p-0.5", className)}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center bg-foreground/10 font-semibold text-muted-foreground uppercase",
        className,
      )}
    >
      {Array.from(productStoreName(item) ?? item.title)[0]}
    </span>
  );
}

function directionSign(element: HTMLElement): number {
  return getComputedStyle(element).direction === "rtl" ? -1 : 1;
}

/** Fades the side that has more cards, so the row reads as scrollable. */
// Cards snap flush to the row's start, so only the cut-off end fades.
function edgeFade({ end, rtl }: RowEdges): string | undefined {
  if (!end) return undefined;
  return `linear-gradient(to ${rtl ? "left" : "right"}, black calc(100% - 3rem), transparent)`;
}
