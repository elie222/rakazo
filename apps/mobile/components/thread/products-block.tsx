import { ph, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import {
  markRemoteImageLoaded,
  RemoteImagesContext,
  remoteImageRenders,
  useLinkFavicon,
  useNativeLinkConfirm,
} from "@rakazo/chat-ui/native";
import { productIllustration } from "@rakazo/chat-ui/product-art";
import type { ProductItem } from "@rakazo/contracts";
import {
  productLinkHref,
  productListingTarget,
  productPhotos,
  productRestockCard,
  productStoreName,
} from "@rakazo/core";
import { productBuyText } from "@rakazo/i18n/product-buy";
import { restockNotifyText } from "@rakazo/i18n/restock-notify";
import type { ColorTokens } from "@rakazo/ui-tokens";
import { darkTokens, fontWeight, typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useContext, useRef, useState } from "react";
import type { StyleProp, ViewInstance, ViewStyle } from "react-native";
import {
  I18nManager,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { ComposerOfferContext } from "../../lib/composer/composer-offer";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens } from "../../lib/native/native";
import { ThreadColumnLayoutContext } from "../../lib/thread/scroll/thread-column";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";
import type { MessageActionProps } from "./message-bubble";
import { ThreadCartContext } from "./thread-cart-context";

const CARD_GAP = 12;
const CARD_MAX_WIDTH = 280;

/** Cards that start at the reply's edge and run to the screen's, one card per swipe. */
export function ProductsBlockView({
  items,
  actionProps,
  cart: { messageId, offset },
}: {
  items: readonly ProductItem[];
  actionProps: MessageActionProps;
  cart: { messageId: string; offset: number };
}) {
  const { t } = useLingui();
  const offerText = useContext(ComposerOfferContext);
  const readOnly = useThreadReadOnly() || !offerText;
  const cartItems = useContext(ThreadCartContext);
  const onBuy = readOnly
    ? undefined
    : (item: ProductItem) => {
        const text = productBuyText(item);
        if (text) offerText(text);
      };
  const onNotifyRestock = readOnly
    ? undefined
    : (item: ProductItem) => {
        const text = restockNotifyText(item);
        if (text) offerText(text);
      };
  const tokens = useMobileTokens();
  const { width: screenWidth } = useWindowDimensions();
  const column = useContext(ThreadColumnLayoutContext);
  // The bot writes the photo URL, which can carry chat text to its host, so photos follow the
  // reader's choice about web images.
  const loadRemote = useContext(RemoteImagesContext);
  const [, setRevision] = useState(0);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const loads = (src: string) => !failed.has(src) && remoteImageRenders(src, loadRemote, false);
  // A card shows its first photo that loads, so only a card with none waits for the reader.
  const held = items.flatMap((item) =>
    productPhotos(item).some(loads) ? [] : productPhotos(item).filter((src) => !failed.has(src)),
  );
  const frame = useRef<ViewInstance>(null);
  const [bleed, setBleed] = useState(0);
  const basisWidth = column?.columnWidth ?? screenWidth;
  const cardWidth = Math.min(Math.round(basisWidth * 0.6), CARD_MAX_WIDTH);
  const leftSafeEdge = column?.insets.left ?? 0;
  const rightSafeEdge = screenWidth - (column?.insets.right ?? 0);
  return (
    <View
      ref={frame}
      onLayout={() =>
        frame.current?.measureInWindow((x, _y, width) =>
          setBleed(Math.max(0, I18nManager.isRTL ? x - leftSafeEdge : rightSafeEdge - x - width)),
        )
      }
    >
      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator={false}
        snapToInterval={cardWidth + CARD_GAP}
        snapToAlignment="start"
        decelerationRate="fast"
        disableIntervalMomentum
        style={{ marginEnd: -bleed }}
        contentContainerStyle={[styles.strip, { paddingEnd: bleed }]}
      >
        {items.map((item, index) => {
          const entryId = cartItems?.entryId(messageId, offset + index);
          return (
            <ProductCard
              key={`${item.title}-${index}`}
              item={item}
              index={index}
              width={cardWidth}
              actionProps={actionProps}
              onNotifyRestock={onNotifyRestock}
              tokens={tokens}
              loads={loads}
              onFail={(src) => setFailed((current) => new Set(current).add(src))}
              onBuy={entryId && onBuy ? () => cartItems?.buy?.(entryId) : onBuy}
              buyDisabled={Boolean(entryId && !cartItems?.buy)}
              inCart={cartItems ? Boolean(entryId) : undefined}
              onCart={
                cartItems?.set &&
                ((inCart) => cartItems.set?.({ messageId, index: offset + index, inCart }))
              }
            />
          );
        })}
      </ScrollView>
      {held.length > 0 && (
        <NativeActionButton
          label={t`Show photos`}
          prominence="secondary"
          size="compact"
          onPress={() => {
            for (const src of held) markRemoteImageLoaded(src);
            setRevision((revision) => revision + 1);
          }}
          style={styles.showPhotos}
        />
      )}
    </View>
  );
}

function ProductCard({
  item,
  index,
  width,
  actionProps,
  onNotifyRestock,
  tokens,
  loads,
  onFail,
  onBuy,
  buyDisabled,
  inCart,
  onCart,
}: {
  index: number;
  item: ProductItem;
  width: number;
  actionProps: MessageActionProps;
  onNotifyRestock?: (item: ProductItem) => void;
  tokens: ColorTokens;
  loads: (src: string) => boolean;
  onFail: (src: string) => void;
  onBuy?: (item: ProductItem) => void;
  buyDisabled: boolean;
  /** Absent where the chat has no cart. */
  inCart?: boolean;
  onCart?: (inCart: boolean) => void;
}) {
  const { t } = useLingui();
  const open = useNativeLinkConfirm();
  const order = productLinkHref(item.orderHref);
  const buy = productListingTarget(item) ? onBuy : undefined;
  // Swiping between a product's photos would fight the swipe between products, so the card shows
  // the first photo that loads.
  const photo = productPhotos(item).find(loads);
  const booking = item.isHotel && Boolean(buy);
  const stock = productRestockCard(item);
  const badge = stock.outOfStockBadge ? t`Out of stock` : item.badge;
  const notify = stock.watchUrl ? onNotifyRestock : undefined;
  return (
    <View
      style={[styles.card, { width, backgroundColor: tokens.card, borderColor: tokens.border }]}
    >
      <ProductLink href={productLinkHref(item.href)} actionProps={actionProps} style={styles.link}>
        <View
          style={[
            styles.photo,
            (item.isHotel || !item.images.length) && styles.cover,
            { height: Math.round(width * 0.55) },
            { backgroundColor: photo ? tokens.faviconPlate : tokens.muted },
          ]}
        >
          {photo ? (
            <Image
              key={photo}
              source={{ uri: photo }}
              resizeMode={item.isHotel ? "cover" : "contain"}
              accessibilityIgnoresInvertColors
              onError={() => onFail(photo)}
              style={styles.photoImage}
            />
          ) : item.isHotel || !item.images.length ? (
            <Image
              source={productIllustration(item.isHotel, index)}
              accessible={false}
              resizeMode="cover"
              style={styles.photoImage}
            />
          ) : (
            <StoreMark item={item} size={56} radius={16} tokens={tokens} />
          )}
          {badge && (
            <Text numberOfLines={1} style={styles.badge}>
              {badge}
            </Text>
          )}
        </View>
        <View style={styles.details}>
          <View style={styles.headline}>
            <Text
              numberOfLines={item.isHotel ? 2 : 1}
              style={[styles.title, styles.shrink, { color: tokens.foreground }]}
            >
              {item.title}
            </Text>
            {item.isHotel && <ProductMeta item={item} tokens={tokens} />}
          </View>
          {item.variant && (
            <Text numberOfLines={1} style={[styles.detail, { color: tokens.mutedForeground }]}>
              {item.variant}
            </Text>
          )}
          {!item.isHotel && <ProductMeta item={item} tokens={tokens} />}
          {!booking && item.price && (
            <Text numberOfLines={1} style={[styles.title, { color: tokens.foreground }]}>
              {item.price}
            </Text>
          )}
          {!item.isHotel && productStoreName(item) && (
            <View style={styles.store}>
              <StoreMark item={item} size={20} radius={6} tokens={tokens} />
              <Text
                numberOfLines={1}
                style={[styles.detail, styles.shrink, { color: tokens.mutedForeground }]}
              >
                {productStoreName(item)}
              </Text>
            </View>
          )}
        </View>
      </ProductLink>
      {order ? (
        <NativeActionButton
          label={t`View order`}
          // A row of cards holds several, so each names its product.
          accessibilityLabel={t`View order for ${ph({ title: item.title })}`}
          prominence="secondary"
          size="compact"
          onPress={() => open(order)}
          style={styles.action}
        />
      ) : (
        buy && (
          <View style={styles.actions}>
            {booking && item.price && (
              <Text style={[styles.title, styles.rate, { color: tokens.foreground }]}>
                {item.price}
              </Text>
            )}
            <NativeActionButton
              label={item.isHotel ? t`Book` : t`Buy`}
              accessibilityLabel={
                item.isHotel
                  ? t`Book ${ph({ title: item.title })}`
                  : t`Buy ${ph({ title: item.title })}`
              }
              prominence={item.isHotel ? "primary" : "secondary"}
              fill={false}
              size="compact"
              disabled={buyDisabled}
              onPress={() => buy(item)}
            />
            {inCart !== undefined && !item.isHotel && (
              <NativeActionButton
                label={inCart ? t`In cart` : t`Add to cart`}
                accessibilityLabel={
                  inCart
                    ? t`Remove ${ph({ title: item.title })} from cart`
                    : t`Add ${ph({ title: item.title })} to cart`
                }
                prominence="secondary"
                size="compact"
                disabled={!onCart}
                onPress={() => onCart?.(!inCart)}
              />
            )}
          </View>
        )
      )}
      {notify && (
        <NativeActionButton
          label={t`Notify me`}
          prominence="secondary"
          size="compact"
          onPress={() => notify(item)}
          style={styles.action}
        />
      )}
    </View>
  );
}

/**
 * The whole product opens its link, through the same confirmation as links in replies. It is one
 * element to a screen reader, so it carries the message actions.
 */
function ProductLink({
  href,
  actionProps,
  style,
  children,
}: {
  href: string | undefined;
  actionProps: MessageActionProps;
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const open = useNativeLinkConfirm();
  if (!href)
    return (
      <Pressable {...actionProps} style={style}>
        {children}
      </Pressable>
    );
  return (
    <Pressable {...actionProps} accessibilityRole="link" onPress={() => open(href)} style={style}>
      {children}
    </Pressable>
  );
}

function ProductMeta({ item, tokens }: { item: ProductItem; tokens: ColorTokens }) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const { rating, reviews } = item;
  if (rating === undefined && reviews === undefined) return null;
  const number = new Intl.NumberFormat(dateLocale, { maximumFractionDigits: 1 });
  const style = [styles.detail, { color: tokens.mutedForeground }];
  return (
    <View style={styles.meta}>
      {rating !== undefined && (
        <Text style={style} accessibilityLabel={t`Rated ${number.format(rating)} out of 5`}>
          {`★ ${number.format(rating)}`}
        </Text>
      )}
      {reviews !== undefined && (
        <Text
          style={style}
          accessibilityLabel={t`${plural(reviews, { one: "# review", other: "# reviews" })}`}
        >
          {`(${number.format(reviews)})`}
        </Text>
      )}
    </View>
  );
}

/** The store's site icon, or its first letter when there is none. */
function StoreMark({
  item,
  size,
  radius,
  tokens,
}: {
  item: ProductItem;
  size: number;
  radius: number;
  tokens: ColorTokens;
}) {
  const favicon = useLinkFavicon(item.href ?? "");
  const box = { width: size, height: size, borderRadius: radius };
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.mark,
        box,
        { backgroundColor: favicon.icon ? tokens.faviconPlate : tokens.secondary },
      ]}
    >
      {favicon.icon ? (
        <Image
          source={{ uri: favicon.icon }}
          resizeMode="contain"
          onLoad={(event) => {
            // A 1×1 image is a tracking pixel, not an icon.
            const { width, height } = event.nativeEvent.source;
            if (width <= 1 || height <= 1) favicon.unusable();
          }}
          onError={favicon.unusable}
          style={styles.markIcon}
        />
      ) : (
        <Text
          style={[styles.letter, { fontSize: size / 2, color: tokens.mutedForeground }]}
          allowFontScaling={false}
        >
          {Array.from(productStoreName(item) ?? item.title)[0]?.toUpperCase()}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { flexDirection: "row", gap: CARD_GAP },
  showPhotos: { marginTop: 8 },
  card: { borderRadius: 24, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  link: { flexGrow: 1 },
  action: { alignSelf: "flex-start", marginHorizontal: 16, marginBottom: 16 },
  headline: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  rate: { flex: 1 },
  actions: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 16,
  },
  photo: { alignItems: "center", justifyContent: "center", padding: 12 },
  cover: { padding: 0 },
  photoImage: { width: "100%", height: "100%" },
  badge: {
    ...typeScale.caption,
    fontWeight: fontWeight.medium,
    position: "absolute",
    top: 12,
    start: 12,
    maxWidth: "80%",
    overflow: "hidden",
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
    // A dark pill in both themes, like the photo's own white.
    backgroundColor: darkTokens.card,
    color: darkTokens.foreground,
  },
  details: { flexGrow: 1, gap: 4, padding: 16 },
  title: { ...typeScale.cardTitle, fontWeight: fontWeight.semibold },
  detail: typeScale.secondary,
  meta: { flexDirection: "row", alignItems: "center", gap: 4 },
  store: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: "auto",
    paddingTop: 12,
  },
  shrink: { flexShrink: 1 },
  mark: { alignItems: "center", justifyContent: "center", overflow: "hidden" },
  markIcon: { width: "80%", height: "80%" },
  letter: { fontWeight: fontWeight.semibold },
});
