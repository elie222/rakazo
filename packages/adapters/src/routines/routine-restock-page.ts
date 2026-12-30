import type { RestockObservation } from "@rakazo/contracts";
import { decodeHtmlEntities, RESTOCK_VARIANT_MAX } from "@rakazo/contracts";
import { flatProductText } from "@rakazo/core";
import { urlSite } from "@rakazo/core/egress";

/**
 * Reads whether a product, or one of its variants, can be bought from a page's structured data:
 * JSON-LD, a JSON product, then Open Graph or microdata tags. Every scan is a single pass with no
 * backtracking patterns, and every walk is bounded, so a hostile page costs linear time.
 */

type Availability = "available" | "unavailable";
/** `aggregate` marks an offer that sums up the offers listed under it. */
type Offer = {
  labels: string[];
  availability?: Availability;
  price?: string;
  seller?: string;
  aggregate?: boolean;
  /** The address of this offer, such as a variant's own query. */
  url?: string;
};
/** `urls` are the addresses the data names for the product, to tell it from related ones. */
type ProductFacts = { name?: string; seller?: string; offers: Offer[]; urls: string[] };

const MAX_LD_BLOCKS = 30;
const MAX_DEPTH = 32;
const MAX_NODES = 5_000;
const MAX_OFFERS = 500;
/** Offer nodes one page's JSON-LD may queue in all, however its references fan out. */
const MAX_OFFER_STEPS = MAX_NODES * 10;
const MAX_JSON_PRODUCTS = 50;
const MAX_ITEM_SCOPES = 1_000;
/** Text read for one microdata field, and how many fields may read text at once. */
const MAX_ITEM_TEXT = 256;
const MAX_TEXT_FIELDS = 4;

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
  "og:url",
]);
/** Products a page recommends, never the one it sells. */
const RELATED_KEYS = new Set(["isRelatedTo", "isSimilarTo"]);
const ITEM_PROPS = new Set([
  "availability",
  "price",
  "lowprice",
  "pricecurrency",
  "name",
  "sku",
  "url",
]);
const RELATED_PROPS = new Set(["isrelatedto", "issimilarto"]);
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/**
 * What a product page says about the item, or the variant asked for, right now. `pageUrls` are the
 * watched address and the one the page was served from, to pick the product the page is about.
 */
export function readRestockPage(
  text: string,
  contentType: string | null,
  variant?: string,
  pageUrls: readonly string[] = [],
): RestockObservation {
  // Each source in turn: JSON-LD or a JSON product, then microdata.
  let sources: ProductFacts[][];
  let tags: PageTags = { meta: new Map(), props: new Map(), canonical: undefined };
  if (isJson(text, contentType)) {
    const data = parseBounded(text);
    const linked = jsonLdProducts([data]);
    sources = [linked.length ? linked : jsonProducts(data)];
  } else {
    const page = scanHtml(text);
    tags = page;
    sources = [jsonLdProducts(page.ldBlocks.map(parseBounded)), page.products];
  }
  const base = pageUrls[0];
  const queries = watchedQueries(pageUrls, base);
  const urls = [...pageUrls, tags.canonical, tags.meta.get("og:url")].flatMap((url) =>
    url ? [url] : [],
  );
  let structured: RestockObservation | undefined;
  // Offers that give stock for other variants but not the one asked for: the page's own tags
  // describe its default variant, so they never stand in for this one.
  let variantUnlisted = false;
  for (const products of sources) {
    const chosen = primaryProduct(products, variant, urls, tags.meta.get("og:title"), base);
    if (!chosen) continue;
    const seen = observe(chosen, variant, queries, base);
    if (seen.availability !== "unknown") return clean(seen);
    structured ??= seen;
    if (variant && chosen.offers.some((offer) => offer.availability)) variantUnlisted = true;
  }
  if (structured && variantUnlisted) return clean(structured);
  const fallback = observe(tagFacts(tags), variant);
  if (!structured || fallback.availability !== "unknown")
    return clean({
      ...fallback,
      productName: structured?.productName ?? fallback.productName,
      seller: structured?.seller ?? fallback.seller,
    });
  return clean(structured);
}

/**
 * A page address as its site and path, so a host's www form or a query does not matter but
 * another site's page at the same path never matches.
 */
function pageKey(url: string, base: string | undefined): string {
  try {
    const parsed = new URL(url, base);
    const site = urlSite(parsed.href);
    if (!site) return "";
    const path = parsed.pathname.toLowerCase();
    return `${site}${path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path}`;
  } catch {
    return "";
  }
}

const MAX_QUERY_URL = 4096;
const MAX_QUERY_PARAMS = 64;

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A page address with its query, sorted, for products that differ only by it; "" without one, or
 * for an address too long or with too many parameters to compare cheaply.
 */
function queryKey(url: string, base: string | undefined): string {
  if (url.length > MAX_QUERY_URL) return "";
  try {
    const parsed = new URL(url, base);
    const entries = [...parsed.searchParams];
    if (entries.length > MAX_QUERY_PARAMS) return "";
    entries.sort(([a, x], [b, y]) => (a === b ? byCodeUnit(x, y) : byCodeUnit(a, b)));
    const key = pageKey(url, base);
    return entries.length && key ? `${key}?${new URLSearchParams(entries)}` : "";
  } catch {
    return "";
  }
}

/**
 * The query that names the watched variant: the watched address's own, so a redirect or canonical
 * link to another variant never counts as it. Only an address with no query, such as a short
 * link, takes the others'.
 */
function watchedQueries(urls: readonly string[], base: string | undefined): Set<string> {
  const own = urls[0] ? queryKey(urls[0], base) : "";
  return new Set(own ? [own] : urls.map((url) => queryKey(url, base)).filter(Boolean));
}

/** The one product that `matches`, or none when no product or several do. */
function only(products: ProductFacts[], matches: (facts: ProductFacts) => boolean) {
  const found = products.filter(matches);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * The product a page is about. With several, it is the one at the page's own address with its
 * query, else at its address, else the only one with the variant asked for, else the one the
 * page's title names, each narrowed to those at the page's address when there are any. When none
 * of these tells, there is no guess, so the page's other tags decide or the stock stays unknown.
 */
function primaryProduct(
  products: ProductFacts[],
  variant: string | undefined,
  pageUrls: string[],
  title: string | undefined,
  base: string | undefined,
): ProductFacts | undefined {
  if (products.length <= 1) return products[0];
  const queries = watchedQueries(pageUrls, base);
  const atQuery = queries.size
    ? only(products, (facts) => facts.urls.some((url) => queries.has(queryKey(url, base))))
    : undefined;
  if (atQuery) return atQuery;
  const paths = new Set(pageUrls.map((url) => pageKey(url, base)).filter(Boolean));
  const atPage = products.filter((facts) =>
    facts.urls.some((url) => paths.has(pageKey(url, base))),
  );
  if (atPage.length === 1) return atPage[0];
  const pool = atPage.length ? atPage : products;
  const named = variant
    ? only(pool, (facts) => matchingOffers(facts.offers, variant).length > 0)
    : undefined;
  if (named) return named;
  const titled = title ? words(title).join(" ") : "";
  return titled
    ? only(pool, (facts) => Boolean(facts.name) && words(facts.name!).join(" ") === titled)
    : undefined;
}

function isJson(text: string, contentType: string | null): boolean {
  const type = contentType?.toLowerCase() ?? "";
  if (type.includes("json")) return true;
  const start = text.trimStart();
  return start.startsWith("{") || start.startsWith("[");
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

const stringsOf = (node: Json, keys: readonly string[]) =>
  keys.flatMap((key) => {
    const value = node[key];
    return typeof value === "string" && value.trim() ? [value] : [];
  });

/** Labels to match a variant against, each cut to a bound so matching stays cheap. */
const labelsOf = (node: Json, keys: readonly string[]) =>
  stringsOf(node, keys).map((label) => label.slice(0, MAX_ITEM_TEXT));

const VARIANT_KEYS = ["name", "sku", "color", "size", "material", "pattern"] as const;
const OFFER_KEYS = ["name", "sku"] as const;
const PRODUCT_OPTION_KEYS = VARIANT_KEYS.filter((key) => key !== "name");

/**
 * A node another one points to by `@id` alone, as an offer or a group's variant listed apart in a
 * `@graph`: an offer reference resolves only to an offer, a variant only to a product.
 */
type Resolve = (node: Json, kind?: "offer" | "product") => Json;

const REFERENCED_KINDS = { offer: ["offer", "aggregateoffer"], product: ["product"] } as const;

/**
 * Each offer and product node the documents name with an `@id`, the first one for each, up to a
 * bound, and the ids a group lists as its variants, which are read as part of that group.
 */
function nodesById(documents: unknown[]): { resolve: Resolve; variantIds: Set<string> } {
  const byId = new Map<string, Json>();
  const variantIds = new Set<string>();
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
    const id = text(value["@id"]);
    const kind = types(value);
    if (
      id &&
      !byId.has(id) &&
      (kind.has("offer") || kind.has("aggregateoffer") || kind.has("product"))
    )
      byId.set(id, value);
    if (kind.has("productgroup"))
      for (const variant of asArray(value.hasVariant).slice(0, MAX_OFFERS)) {
        const variantId = isObject(variant) ? text(variant["@id"]) : undefined;
        if (variantId) variantIds.add(variantId);
      }
    for (const [key, child] of Object.entries(value))
      if (!RELATED_KEYS.has(key)) pending.push({ value: child, depth: depth + 1 });
  }
  // What the reference itself says wins over the node it points to.
  const resolve: Resolve = (node, kind = "offer") => {
    const id = text(node["@id"]);
    const target = id ? byId.get(id) : undefined;
    if (!target || target === node) return node;
    const targetKinds = types(target);
    return REFERENCED_KINDS[kind].some((name) => targetKinds.has(name))
      ? { ...target, ...node }
      : node;
  };
  return { resolve, variantIds };
}

/** Each schema.org Product, ProductGroup or loose Offer in the given JSON-LD documents. */
function jsonLdProducts(documents: unknown[]): ProductFacts[] {
  const { resolve, variantIds } = nodesById(documents);
  const budget: Budget = { steps: MAX_OFFER_STEPS };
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
    if (kind.has("productgroup")) products.push(productGroup(value, resolve, budget));
    else if (kind.has("product")) {
      // A group's variant listed apart is read with its group, not as another product.
      const id = text(value["@id"]);
      if (!id || !variantIds.has(id)) products.push(product(value, resolve, budget));
    } else if (kind.has("offer") || kind.has("aggregateoffer"))
      loose.push(...offers(value, [], resolve, budget));
    else
      for (const [key, child] of Object.entries(value))
        if (!RELATED_KEYS.has(key)) pending.push({ value: child, depth: depth + 1 });
  }
  if (!products.length && loose.length) products.push({ offers: loose, urls: [] });
  return products;
}

/** The addresses a product node gives for itself and its offers. */
function urlsOf(node: Json, resolve: Resolve): string[] {
  const own = [text(node.url), text(node["@id"])];
  const offered = asArray(node.offers).map((offer) =>
    isObject(offer) ? text(resolve(offer).url) : undefined,
  );
  return [...own, ...offered].flatMap((url) => (url ? [url] : []));
}

/**
 * A product page's sku and options label its offers, so a page for one variant matches it. Its
 * name labels only an offer that names none of its own, so the title's words never stand in for
 * an offer's variant.
 */
function product(node: Json, resolve: Resolve, budget: Budget): ProductFacts {
  return {
    name: text(node.name),
    seller: nameOf(node.brand),
    offers: offers(
      node.offers,
      labelsOf(node, PRODUCT_OPTION_KEYS),
      resolve,
      budget,
      labelsOf(node, ["name"]),
    ),
    urls: urlsOf(node, resolve),
  };
}

function productGroup(node: Json, resolve: Resolve, budget: Budget): ProductFacts {
  const facts: ProductFacts = {
    name: text(node.name),
    seller: nameOf(node.brand),
    offers: offers(node.offers, [], resolve, budget),
    urls: urlsOf(node, resolve),
  };
  // The offers of every variant together stay within one bound.
  for (const listed of asArray(node.hasVariant).slice(0, MAX_OFFERS)) {
    if (facts.offers.length >= MAX_OFFERS) break;
    if (!isObject(listed)) continue;
    const variant = resolve(listed, "product");
    const labels = labelsOf(variant, VARIANT_KEYS);
    const found = offers(
      variant.offers,
      labels,
      resolve,
      budget,
      [],
      MAX_OFFERS - facts.offers.length,
    );
    facts.offers.push(...(found.length ? found : [{ labels }]));
    facts.urls.push(...urlsOf(variant, resolve));
  }
  return facts;
}

/** An offer's price node, given alone or in a list that may also hold the price before a sale. */
function currentPrice(value: unknown): Json {
  const listed = asArray(value).slice(0, MAX_OFFERS).filter(isObject);
  const isFormer = ({ priceType }: Json) =>
    ["listprice", "strikethroughprice"].includes(localName(text(priceType) ?? ""));
  return listed.find((spec) => !isFormer(spec)) ?? listed[0] ?? {};
}

/** How many more offer nodes the page's JSON-LD may queue, shared by every product on it. */
type Budget = { steps: number };

/**
 * Offers, whether one, a list or an AggregateOffer holding more, each with the labels it carries.
 * A node reached again by its `@id` is read once, and every node queued counts against `budget`.
 */
function offers(
  value: unknown,
  labels: string[],
  resolve: Resolve,
  budget: Budget,
  fallback: string[] = [],
  limit = MAX_OFFERS,
): Offer[] {
  const found: Offer[] = [];
  const pending: { item: unknown; depth: number }[] = [];
  const queue = (items: unknown, depth: number) => {
    if (budget.steps <= 0) return;
    for (const item of asArray(items).slice(0, Math.min(MAX_OFFERS, budget.steps))) {
      budget.steps -= 1;
      pending.push({ item, depth });
    }
  };
  queue(value, 0);
  const seen = new Set<string>();
  for (let head = 0; head < pending.length && found.length < limit; head += 1) {
    const { item: given, depth } = pending[head]!;
    if (!isObject(given) || depth > 4) continue;
    const item = resolve(given);
    const id = text(item["@id"]);
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const aggregate = item.offers !== undefined || types(item).has("aggregateoffer");
    if (item.offers !== undefined) queue(item.offers, depth + 1);
    const spec = currentPrice(item.priceSpecification);
    const own = labelsOf(item, OFFER_KEYS);
    found.push({
      labels: [...labels, ...(own.length ? own : fallback)],
      availability: availability(item.availability),
      price: price(
        item.price ?? item.lowPrice ?? spec.price,
        item.priceCurrency ?? spec.priceCurrency,
      ),
      seller: nameOf(item.seller),
      url: text(item.url),
      ...(aggregate ? { aggregate } : {}),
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

const JSON_URL_KEYS = ["url", "permalink", "link", "href"] as const;

/**
 * Plain JSON products: each object with a variants list or an `available` flag, up to a bound. A
 * numeric price is left out, since a feed may count it in minor units.
 */
function jsonProducts(data: unknown): ProductFacts[] {
  const found: ProductFacts[] = [];
  const pending = [{ value: data, depth: 0 }];
  let nodes = 0;
  for (
    let head = 0;
    head < pending.length && nodes < MAX_NODES && found.length < MAX_JSON_PRODUCTS;
    head += 1
  ) {
    const { value, depth } = pending[head]!;
    nodes += 1;
    if (depth > MAX_DEPTH) continue;
    if (Array.isArray(value)) {
      for (const item of value) pending.push({ value: item, depth: depth + 1 });
      continue;
    }
    if (!isObject(value)) continue;
    const variants = Array.isArray(value.variants) ? value.variants.filter(isObject) : [];
    if (!variants.length && typeof value.available !== "boolean") {
      for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
      continue;
    }
    const listed = variants.slice(0, MAX_OFFERS).map((variant) => ({
      labels: labelsOf(variant, JSON_VARIANT_KEYS),
      availability: availability(variant.available),
      price: text(variant.price),
      url: text(variant.url),
    }));
    found.push({
      name: text(value.title) ?? text(value.name),
      seller: nameOf(value.vendor) ?? nameOf(value.brand),
      urls: stringsOf(value, JSON_URL_KEYS),
      offers: listed.length
        ? listed
        : [{ labels: [], availability: availability(value.available), price: text(value.price) }],
    });
  }
  return found;
}

type PageTags = {
  meta: Map<string, string>;
  props: Map<string, string>;
  /** The page's canonical address, from its link tag. */
  canonical: string | undefined;
};

/** Open Graph and microdata tags read as one product with one offer, labelled by its name and sku. */
function tagFacts({ meta, props }: PageTags): ProductFacts {
  // The first tag that names a stock state, so an empty or unknown one never hides the next.
  const state = [
    meta.get("product:availability"),
    meta.get("og:availability"),
    props.get("availability"),
  ]
    .map(availability)
    .find(Boolean);
  const amount =
    meta.get("product:price:amount") ?? meta.get("og:price:amount") ?? props.get("price");
  const currency =
    meta.get("product:price:currency") ??
    meta.get("og:price:currency") ??
    props.get("pricecurrency");
  const name = meta.get("og:title") ?? props.get("name");
  const labels = [name, props.get("sku")].flatMap((label) => (label?.trim() ? [label] : []));
  return {
    name,
    seller: meta.get("og:site_name"),
    offers: [{ labels, availability: state, price: price(amount, currency) }],
    urls: [],
  };
}

/**
 * A microdata item. A product's fields and offers are its own; another item's fields count only
 * outside any product, and a related product's count nowhere.
 */
type ItemScope = {
  kind: "product" | "offer" | "other";
  aggregate: boolean;
  related: boolean;
  props: Map<string, string>;
  product?: ItemScope;
  offers: ItemScope[];
};

/** Where a field read inside `scope` belongs: its product or offer, the page, or nowhere. */
function fieldsFor(scope: ItemScope | undefined, page: Map<string, string>) {
  if (!scope) return page;
  if (scope.related) return undefined;
  if (!scope.product) return page;
  return scope.kind === "other" ? undefined : scope.props;
}

function setFields(target: Map<string, string> | undefined, names: string[], value: string) {
  if (!target || !value.trim()) return;
  for (const name of names) if (ITEM_PROPS.has(name) && !target.has(name)) target.set(name, value);
}

/** A field that reads its element's text, gathered up to a bound until the element closes. */
type TextField = { names: string[]; target: Map<string, string>; text: string };
type OpenElement = { name: string; scope: ItemScope | undefined; field?: TextField };

/**
 * The first answer each tag gives, each microdata product, and the JSON-LD blocks to read, in one
 * pass over the page. Open elements are kept on a stack that a closing tag pops back to its own,
 * so each element is pushed and popped once.
 */
function scanHtml(html: string): PageTags & { ldBlocks: string[]; products: ProductFacts[] } {
  // ASCII-only lowering keeps every index the same as in the page.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const meta = new Map<string, string>();
  const props = new Map<string, string>();
  const ldBlocks: string[] = [];
  const items: ItemScope[] = [];
  const open: OpenElement[] = [];
  const openCount = new Map<string, number>();
  const fields: TextField[] = [];
  let scopes = 0;
  let canonical: string | undefined;
  const pop = () => {
    const element = open.pop()!;
    openCount.set(element.name, openCount.get(element.name)! - 1);
    if (element.field) {
      fields.splice(fields.indexOf(element.field), 1);
      setFields(element.field.target, element.field.names, decodeHtmlEntities(element.field.text));
    }
    return element.name;
  };
  let at = lower.indexOf("<");
  while (at !== -1) {
    let next: number;
    if (lower.startsWith("<!--", at)) {
      const close = lower.indexOf("-->", at + 4);
      if (close === -1) break;
      next = close + 3;
    } else {
      const end = tagEnd(html, at + 1);
      if (end === -1) break;
      next = end + 1;
      const name = tagName(lower, at + 1, end);
      if (!name && lower[at + 1] === "/") {
        const closing = tagName(lower, at + 2, end);
        if (openCount.get(closing)) while (pop() !== closing);
      } else if (name) {
        const attributes = tagAttributes(html.slice(at + 1, end));
        if (name === "script" || name === "style") {
          const close = closingTag(lower, name, next);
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
          if (
            name === "link" &&
            canonical === undefined &&
            attributes.get("rel")?.toLowerCase().split(/\s+/).includes("canonical")
          )
            canonical = attributes.get("href");
          const names = attributes.get("itemprop")?.toLowerCase().split(/\s+/) ?? [];
          const scope = open.at(-1)?.scope;
          const element: OpenElement = { name, scope };
          if (attributes.has("itemscope") && scopes < MAX_ITEM_SCOPES) {
            scopes += 1;
            element.scope = itemScope(attributes.get("itemtype"), names, scope, items);
          } else if (names.length) {
            const target = fieldsFor(scope, props);
            // As microdata reads them: a data or meter element's value before its text.
            const given =
              content ??
              (name === "data" || name === "meter" ? attributes.get("value") : undefined) ??
              attributes.get("href");
            if (given !== undefined) setFields(target, names, given);
            else if (target && fields.length < MAX_TEXT_FIELDS) {
              element.field = { names, target, text: "" };
            }
          }
          if (!VOID_TAGS.has(name) && html[end - 1] !== "/") {
            open.push(element);
            openCount.set(name, (openCount.get(name) ?? 0) + 1);
            if (element.field) fields.push(element.field);
          }
        }
      }
    }
    const following = lower.indexOf("<", next);
    for (const field of fields) {
      if (field.text.length >= MAX_ITEM_TEXT) continue;
      const stop = following === -1 ? html.length : following;
      field.text += html.slice(next, Math.min(stop, next + MAX_ITEM_TEXT - field.text.length));
    }
    at = following;
  }
  while (open.length) pop();
  return { meta, props, canonical, ldBlocks, products: items.map(microdataProduct) };
}

/** A new microdata item inside `parent`, added to `products` when it is a product of the page. */
function itemScope(
  itemtype: string | undefined,
  names: string[],
  parent: ItemScope | undefined,
  products: ItemScope[],
): ItemScope {
  const kinds = new Set((itemtype ?? "").split(/\s+/).filter(Boolean).map(localName));
  const kind = kinds.has("product")
    ? "product"
    : kinds.has("offer") || kinds.has("aggregateoffer")
      ? "offer"
      : "other";
  const scope: ItemScope = {
    kind,
    aggregate: kinds.has("aggregateoffer"),
    related: Boolean(parent?.related) || names.some((name) => RELATED_PROPS.has(name)),
    props: new Map(),
    product: parent?.product,
    offers: [],
  };
  if (scope.related) return scope;
  if (kind === "product") {
    scope.product = scope;
    products.push(scope);
  } else if (
    kind === "offer" &&
    names.includes("offers") &&
    scope.product &&
    scope.product.offers.length < MAX_OFFERS
  )
    scope.product.offers.push(scope);
  return scope;
}

/** A microdata product, its sku labelling its offers as a JSON-LD product's does. */
function microdataProduct({ props, offers }: ItemScope): ProductFacts {
  const name = props.get("name");
  const sku = labelsOf(Object.fromEntries(props), ["sku"]);
  const offerOf = (fields: Map<string, string>, labels: string[], aggregate: boolean): Offer => ({
    labels,
    availability: availability(fields.get("availability")),
    price: price(fields.get("price") ?? fields.get("lowprice"), fields.get("pricecurrency")),
    url: fields.get("url"),
    ...(aggregate ? { aggregate } : {}),
  });
  const listed = offers.map((offer) => {
    const own = labelsOf(Object.fromEntries(offer.props), OFFER_KEYS);
    return offerOf(
      offer.props,
      [...sku, ...(own.length ? own : name ? [name] : [])],
      offer.aggregate,
    );
  });
  // The product's own stock counts after its offers', as an aggregate's does.
  if (!listed.length || props.has("availability") || props.has("price"))
    listed.push(offerOf(props, [...sku, ...(name ? [name] : [])], listed.length > 0));
  const urls = [props.get("url"), ...offers.map((offer) => offer.props.get("url"))];
  return { name, offers: listed, urls: urls.flatMap((url) => (url ? [url] : [])) };
}

/** Where `</name` closes the element, never a longer name such as `</scripture>`, or -1. */
function closingTag(lower: string, name: string, from: number): number {
  const opener = `</${name}`;
  for (let at = lower.indexOf(opener, from); at !== -1; at = lower.indexOf(opener, at + 1)) {
    const after = lower[at + opener.length];
    if (after === undefined || after === ">" || after === "/" || isSpace(after)) return at;
  }
  return -1;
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
    if (name && !attributes.has(name)) attributes.set(name, decodeHtmlEntities(value));
    if (index === nameStart) index += 1;
  }
  return attributes;
}

/** Words of a label, lowercase, so "Blue / M" and "blue-m" match. */
function words(value: string): string[] {
  return (
    value
      .toLowerCase()
      // "Men's" is one word, never "men" and a size "s".
      .replace(/['’]/g, "")
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
  );
}

/** One label that is the variant asked for, word for word, such as its sku or full name. */
function exactLabel(offer: Offer, variant: string): string | undefined {
  const wanted = words(variant).join(" ");
  return offer.labels.find((label) => words(label).join(" ") === wanted);
}

/**
 * The offers that are the variant asked for: one label naming it exactly, else every word of it
 * among all of the offer's labels together, so a color and a size given apart still match. Each
 * label is split into words once.
 */
function matchingOffers(offers: Offer[], variant: string): Offer[] {
  const wanted = words(variant);
  const phrase = wanted.join(" ");
  const read = offers.map((offer) => ({ offer, labels: offer.labels.map(words) }));
  const same = read.filter(({ labels }) => labels.some((label) => label.join(" ") === phrase));
  if (same.length) return same.map(({ offer }) => offer);
  if (!wanted.length) return [];
  return read
    .filter(({ labels }) => {
      const have = new Set(labels.flat());
      return wanted.every((word) => have.has(word));
    })
    .map(({ offer }) => offer);
}

/**
 * The stock of the product, or of the variant asked for. A variant is read only from offers that
 * name it, never from the product as a whole, so another variant's stock never counts.
 */
function observe(
  facts: ProductFacts,
  variant: string | undefined,
  queries: ReadonlySet<string> = new Set(),
  base?: string,
): RestockObservation {
  const matched = variant ? matchingOffers(facts.offers, variant) : offersAt(facts, queries, base);
  // An aggregate's own stock counts only when none of the offers under it says.
  const concrete = matched.filter((offer) => !offer.aggregate);
  const pool = concrete.some((offer) => offer.availability) ? concrete : matched;
  const state: RestockObservation["availability"] = pool.some(
    (offer) => offer.availability === "available",
  )
    ? "available"
    : pool.some((offer) => offer.availability === "unavailable")
      ? "unavailable"
      : "unknown";
  const offer = pool.find((item) => item.availability === state) ?? pool[0];
  const exact = variant ? pool.map((item) => exactLabel(item, variant)).find(Boolean) : undefined;
  return {
    availability: state,
    productName: facts.name,
    variant: variant ? (exact ?? variant) : undefined,
    price: offer?.price,
    seller: offer?.seller ?? facts.seller,
  };
}

/** The offers at the watched address's query, such as `?variant=blue`, else all of them. */
function offersAt(facts: ProductFacts, queries: ReadonlySet<string>, base: string | undefined) {
  if (!queries.size) return facts.offers;
  const at = facts.offers.filter((offer) => offer.url && queries.has(queryKey(offer.url, base)));
  return at.length ? at : facts.offers;
}

const LIMITS = { productName: 200, variant: RESTOCK_VARIANT_MAX, price: 80, seller: 120 } as const;

/** One line of text per field, within the stored bounds, and no field the page left empty. */
function clean(observation: RestockObservation): RestockObservation {
  const result: RestockObservation = { availability: observation.availability };
  for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const value = flatProductText(observation[key]);
    if (value) result[key] = value.slice(0, LIMITS[key]).trim();
  }
  return result;
}
