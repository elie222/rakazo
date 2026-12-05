import type { RestockObservation } from "@rakazo/contracts";
import { flatProductText } from "@rakazo/core";

/**
 * Reads whether a product, or one of its variants, can be bought from a page's structured data:
 * JSON-LD, a JSON product, then Open Graph or microdata tags. Every scan is a single pass with no
 * backtracking patterns, and every walk is bounded, so a hostile page costs linear time.
 */

type Availability = "available" | "unavailable";
type Offer = { labels: string[]; availability?: Availability; price?: string; seller?: string };
type ProductFacts = { name?: string; seller?: string; offers: Offer[] };

const MAX_LD_BLOCKS = 30;
const MAX_DEPTH = 32;
const MAX_NODES = 5_000;
const MAX_OFFERS = 500;

const AVAILABILITY: Record<string, Availability> = {
  instock: "available",
  limitedavailability: "available",
  onlineonly: "available",
  instoreonly: "available",
  availablefororder: "available",
  outofstock: "unavailable",
  oos: "unavailable",
  soldout: "unavailable",
  discontinued: "unavailable",
  backorder: "unavailable",
  preorder: "unavailable",
  presale: "unavailable",
};

const PRODUCT_TAGS = new Set([
  "product:availability",
  "og:availability",
  "product:price:amount",
  "product:price:currency",
  "og:price:amount",
  "og:price:currency",
  "og:title",
  "og:site_name",
]);
const ITEM_PROPS = new Set(["availability", "price", "pricecurrency", "name", "sku"]);

/** What a product page says about the item, or the variant asked for, right now. */
export function readRestockPage(
  text: string,
  contentType: string | null,
  variant?: string,
): RestockObservation {
  const json = isJson(text, contentType);
  let products: ProductFacts[];
  let tags: PageTags = { meta: new Map(), props: new Map() };
  if (json) {
    const data = parseBounded(text);
    products = jsonLdProducts([data]);
    if (!products.length) products = jsonProducts(data);
  } else {
    const page = scanHtml(text);
    tags = page;
    products = jsonLdProducts(page.ldBlocks.map(parseBounded));
  }
  const product = products.find((facts) => facts.offers.some((offer) => offer.availability));
  const chosen = product ?? products[0];
  const structured = chosen ? observe(chosen, variant) : undefined;
  // A variant the page lists but cannot be matched is unknown, never another variant's stock.
  if (structured && (structured.availability !== "unknown" || structured.variantListed))
    return clean(structured.observation);
  const fallback = observe(tagFacts(tags), variant).observation;
  return clean({
    ...fallback,
    productName: structured?.observation.productName ?? fallback.productName,
    seller: structured?.observation.seller ?? fallback.seller,
  });
}

function isJson(text: string, contentType: string | null): boolean {
  const type = contentType?.toLowerCase() ?? "";
  if (type.includes("json")) return true;
  const start = text.trimStart();
  return start.startsWith("{");
}

/** Parsed JSON within the depth limit, or null for anything malformed or too deep. */
function parseBounded(text: string): unknown {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const pending: { value: unknown; depth: number }[] = [{ value: data, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (value === null || typeof value !== "object") continue;
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES * 10) return null;
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === "object")
        pending.push({ value: child, depth: depth + 1 });
    }
  }
  return data;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined ? [] : [value];

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

/** A name given as text or as an object with a name, as schema.org allows for brands and sellers. */
const nameOf = (value: unknown): string | undefined =>
  text(value) ?? (isObject(value) ? text(value.name) : undefined);

/** A type's local name: "https://schema.org/Product" and "schema:Product" are both "product". */
function localName(value: string): string {
  const cut = Math.max(value.lastIndexOf("/"), value.lastIndexOf(":"), value.lastIndexOf("#"));
  return value.slice(cut + 1).toLowerCase();
}

function types(node: Json): Set<string> {
  return new Set(
    asArray(node["@type"]).flatMap((type) => (typeof type === "string" ? [localName(type)] : [])),
  );
}

function availability(value: unknown): Availability | undefined {
  if (typeof value === "boolean") return value ? "available" : "unavailable";
  const given = text(value);
  if (!given) return undefined;
  let key = "";
  for (const char of localName(given.trim())) if (/[a-z]/.test(char)) key += char;
  return Object.hasOwn(AVAILABILITY, key) ? AVAILABILITY[key] : undefined;
}

function price(amount: unknown, currency: unknown): string | undefined {
  const value =
    typeof amount === "number" && Number.isFinite(amount) ? String(amount) : text(amount);
  if (!value) return undefined;
  const code = text(currency);
  return code ? `${code} ${value}` : value;
}

const labelsOf = (node: Json, keys: readonly string[]) =>
  keys.flatMap((key) => {
    const value = node[key];
    return typeof value === "string" && value.trim() ? [value] : [];
  });

const VARIANT_KEYS = ["name", "sku", "color", "size", "material", "pattern"] as const;
const OFFER_KEYS = ["name", "sku"] as const;

/** Each schema.org Product, ProductGroup or loose Offer in the given JSON-LD documents. */
function jsonLdProducts(documents: unknown[]): ProductFacts[] {
  const products: ProductFacts[] = [];
  const loose: Offer[] = [];
  let nodes = 0;
  const pending = documents.map((value) => ({ value, depth: 0 }));
  for (let head = 0; head < pending.length && nodes < MAX_NODES; head += 1) {
    const { value, depth } = pending[head]!;
    nodes += 1;
    if (depth > MAX_DEPTH) continue;
    if (Array.isArray(value)) {
      for (const item of value) pending.push({ value: item, depth: depth + 1 });
      continue;
    }
    if (!isObject(value)) continue;
    const kind = types(value);
    if (kind.has("productgroup")) products.push(productGroup(value));
    else if (kind.has("product")) products.push(product(value, []));
    else if (kind.has("offer") || kind.has("aggregateoffer")) loose.push(...offers(value, []));
    else for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
  if (!products.length && loose.length) products.push({ offers: loose });
  return products;
}

function product(node: Json, labels: string[]): ProductFacts {
  return {
    name: text(node.name),
    seller: nameOf(node.brand),
    offers: offers(node.offers, labels),
  };
}

function productGroup(node: Json): ProductFacts {
  const facts: ProductFacts = { ...product(node, []), offers: [] };
  facts.offers.push(...offers(node.offers, []));
  for (const variant of asArray(node.hasVariant).slice(0, MAX_OFFERS)) {
    if (!isObject(variant)) continue;
    const labels = labelsOf(variant, VARIANT_KEYS);
    const found = offers(variant.offers, labels);
    facts.offers.push(...(found.length ? found : [{ labels }]));
  }
  return facts;
}

/** Offers, whether one, a list or an AggregateOffer holding more, each with the labels it carries. */
function offers(value: unknown, labels: string[]): Offer[] {
  const found: Offer[] = [];
  const pending = asArray(value).map((item) => ({ item, depth: 0 }));
  for (let head = 0; head < pending.length && found.length < MAX_OFFERS; head += 1) {
    const { item, depth } = pending[head]!;
    if (!isObject(item) || depth > 4) continue;
    if (item.offers !== undefined)
      for (const child of asArray(item.offers).slice(0, MAX_OFFERS))
        pending.push({ item: child, depth: depth + 1 });
    const spec = isObject(item.priceSpecification) ? item.priceSpecification : {};
    found.push({
      labels: [...labels, ...labelsOf(item, OFFER_KEYS)],
      availability: availability(item.availability),
      price: price(
        item.price ?? item.lowPrice ?? spec.price,
        item.priceCurrency ?? spec.priceCurrency,
      ),
      seller: nameOf(item.seller),
    });
  }
  return found;
}

const JSON_VARIANT_KEYS = [
  "title",
  "name",
  "public_title",
  "sku",
  "option1",
  "option2",
  "option3",
] as const;

/**
 * A plain JSON product: the first object with a variants list or an `available` flag. A numeric
 * price is left out, since a feed may count it in minor units.
 */
function jsonProducts(data: unknown): ProductFacts[] {
  const pending = [{ value: data, depth: 0 }];
  let nodes = 0;
  for (let head = 0; head < pending.length && nodes < MAX_NODES; head += 1) {
    const { value, depth } = pending[head]!;
    nodes += 1;
    if (!isObject(value) || depth > MAX_DEPTH) continue;
    const variants = Array.isArray(value.variants) ? value.variants.filter(isObject) : [];
    if (variants.length || typeof value.available === "boolean") {
      const seller = nameOf(value.vendor) ?? nameOf(value.brand);
      const listed = variants.slice(0, MAX_OFFERS).map((variant) => ({
        labels: labelsOf(variant, JSON_VARIANT_KEYS),
        availability: availability(variant.available),
        price: text(variant.price),
      }));
      return [
        {
          name: text(value.title) ?? text(value.name),
          seller,
          offers: listed.length
            ? listed
            : [
                {
                  labels: [],
                  availability: availability(value.available),
                  price: text(value.price),
                },
              ],
        },
      ];
    }
    for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
  return [];
}

type PageTags = { meta: Map<string, string>; props: Map<string, string> };

/** Open Graph and microdata tags read as one product with one offer. */
function tagFacts({ meta, props }: PageTags): ProductFacts {
  const status =
    meta.get("product:availability") ?? meta.get("og:availability") ?? props.get("availability");
  const amount =
    meta.get("product:price:amount") ?? meta.get("og:price:amount") ?? props.get("price");
  const currency =
    meta.get("product:price:currency") ??
    meta.get("og:price:currency") ??
    props.get("pricecurrency");
  return {
    name: meta.get("og:title") ?? props.get("name"),
    seller: meta.get("og:site_name"),
    offers: [{ labels: [], availability: availability(status), price: price(amount, currency) }],
  };
}

/** The first answer each tag gives, and the JSON-LD blocks to read, in one pass over the page. */
function scanHtml(html: string): PageTags & { ldBlocks: string[] } {
  // ASCII-only lowering keeps every index the same as in the page.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const meta = new Map<string, string>();
  const props = new Map<string, string>();
  const ldBlocks: string[] = [];
  let at = lower.indexOf("<");
  while (at !== -1) {
    if (lower.startsWith("<!--", at)) {
      const close = lower.indexOf("-->", at + 4);
      if (close === -1) break;
      at = lower.indexOf("<", close + 3);
      continue;
    }
    const end = tagEnd(html, at + 1);
    if (end === -1) break;
    const tag = html.slice(at + 1, end);
    const name = tagName(lower, at + 1, end);
    let next = end + 1;
    if (name) {
      const attributes = tagAttributes(tag);
      if (name === "script" || name === "style") {
        const close = lower.indexOf(`</${name}`, next);
        if (close === -1) break;
        if (
          name === "script" &&
          attributes.get("type")?.trim().toLowerCase() === "application/ld+json" &&
          ldBlocks.length < MAX_LD_BLOCKS
        )
          ldBlocks.push(html.slice(next, close));
        next = close;
      } else {
        const property = (attributes.get("property") ?? attributes.get("name"))?.toLowerCase();
        const content = attributes.get("content");
        if (name === "meta" && property && PRODUCT_TAGS.has(property) && content !== undefined)
          if (!meta.has(property)) meta.set(property, content);
        const itemprop = attributes.get("itemprop");
        if (itemprop) {
          const following = lower.indexOf("<", next);
          const value =
            content ??
            attributes.get("href") ??
            decodeEntities(html.slice(next, following === -1 ? html.length : following));
          for (const prop of itemprop.toLowerCase().split(/\s+/))
            if (ITEM_PROPS.has(prop) && !props.has(prop) && value.trim()) props.set(prop, value);
        }
      }
    }
    at = lower.indexOf("<", next);
  }
  return { meta, props, ldBlocks };
}

const isSpace = (char: string | undefined) =>
  char === " " || char === "\n" || char === "\t" || char === "\r" || char === "\f";

/** Where a tag closes: the first ">" outside a quoted attribute value, or -1 if it never does. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  let afterEquals = false;
  for (let index = from; index < html.length; index += 1) {
    const char = html[index]!;
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === ">") return index;
    if ((char === '"' || char === "'") && afterEquals) quote = char;
    if (char === "=") afterEquals = true;
    else if (!isSpace(char)) afterEquals = false;
  }
  return -1;
}

/** An opening tag's lowercase name, or "" for a closing tag, comment or declaration. */
function tagName(lower: string, from: number, end: number): string {
  let index = from;
  while (index < end) {
    const char = lower[index]!;
    if (!((char >= "a" && char <= "z") || (char >= "0" && char <= "9") || char === "-")) break;
    index += 1;
  }
  return lower.slice(from, index);
}

function tagAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  let index = 0;
  while (index < tag.length && !isSpace(tag[index]) && tag[index] !== "/") index += 1;
  while (index < tag.length) {
    while (index < tag.length && (isSpace(tag[index]) || tag[index] === "/")) index += 1;
    const nameStart = index;
    while (index < tag.length && !isSpace(tag[index]) && tag[index] !== "=" && tag[index] !== "/")
      index += 1;
    const name = tag.slice(nameStart, index).toLowerCase();
    while (index < tag.length && isSpace(tag[index])) index += 1;
    let value = "";
    if (tag[index] === "=") {
      index += 1;
      while (index < tag.length && isSpace(tag[index])) index += 1;
      const quote = tag[index];
      if (quote === '"' || quote === "'") {
        const close = tag.indexOf(quote, index + 1);
        const stop = close === -1 ? tag.length : close;
        value = tag.slice(index + 1, stop);
        index = stop + 1;
      } else {
        const valueStart = index;
        while (index < tag.length && !isSpace(tag[index])) index += 1;
        value = tag.slice(valueStart, index);
      }
    }
    if (name && !attributes.has(name)) attributes.set(name, decodeEntities(value));
    if (index === nameStart) index += 1;
  }
  return attributes;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
};

function decodeEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|quot|apos|lt|gt|nbsp));/g,
    (entity, decimal?: string, hex?: string, named?: string) => {
      if (named) return NAMED_ENTITIES[named]!;
      const code = decimal ? Number(decimal) : Number.parseInt(hex!, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    },
  );
}

/** Words of a label, lowercase, so "Blue / M" and "blue-m" match. */
function words(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** The offers that are the variant asked for: exact labels first, then labels holding every word. */
function matchingOffers(offers: Offer[], variant: string): Offer[] {
  const wanted = words(variant);
  const exact = wanted.join(" ");
  const same = offers.filter((offer) =>
    offer.labels.some((label) => words(label).join(" ") === exact),
  );
  if (same.length) return same;
  if (!wanted.length) return [];
  return offers.filter((offer) =>
    offer.labels.some((label) => {
      const have = new Set(words(label));
      return wanted.every((word) => have.has(word));
    }),
  );
}

function observe(
  facts: ProductFacts,
  variant: string | undefined,
): { observation: RestockObservation; availability: string; variantListed: boolean } {
  const labelled = facts.offers.filter((offer) => offer.labels.length);
  const matched = variant ? matchingOffers(labelled, variant) : [];
  const variantListed = Boolean(variant) && labelled.length > 0;
  const pool = variantListed ? matched : facts.offers;
  const state: RestockObservation["availability"] = pool.some(
    (offer) => offer.availability === "available",
  )
    ? "available"
    : pool.some((offer) => offer.availability === "unavailable")
      ? "unavailable"
      : "unknown";
  const offer = pool.find((item) => item.availability === state) ?? pool[0];
  const observation: RestockObservation = {
    availability: state,
    productName: facts.name,
    variant: variant ? (matched[0]?.labels[0] ?? variant) : undefined,
    price: offer?.price,
    seller: offer?.seller ?? facts.seller,
  };
  return { observation, availability: state, variantListed };
}

const LIMITS = { productName: 200, variant: 200, price: 80, seller: 120 } as const;

/** One line of text per field, within the stored bounds, and no field the page left empty. */
function clean(observation: RestockObservation): RestockObservation {
  const result: RestockObservation = { availability: observation.availability };
  for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const value = flatProductText(observation[key]);
    if (value) result[key] = value.slice(0, LIMITS[key]).trim();
  }
  return result;
}
