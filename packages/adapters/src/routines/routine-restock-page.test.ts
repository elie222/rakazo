import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import { readRestockPage } from "./routine-restock-page.js";

const ld = (...documents: unknown[]) =>
  `<html><head>${documents
    .map((document) => `<script type="application/ld+json">${JSON.stringify(document)}</script>`)
    .join("")}</head><body></body></html>`;

const shirt = {
  "@context": "https://schema.org",
  "@type": "ProductGroup",
  name: "Field Shirt",
  brand: { "@type": "Brand", name: "Example Outfitters" },
  hasVariant: [
    {
      "@type": "Product",
      name: "Field Shirt - Blue / M",
      sku: "SHIRT-BLUE-M",
      offers: {
        "@type": "Offer",
        availability: "https://schema.org/OutOfStock",
        price: "49.00",
        priceCurrency: "USD",
      },
    },
    {
      "@type": "Product",
      name: "Field Shirt - Red / L",
      sku: "SHIRT-RED-L",
      offers: {
        "@type": "Offer",
        availability: "https://schema.org/InStock",
        price: "45.00",
        priceCurrency: "USD",
        seller: { "@type": "Organization", name: "Example Store" },
      },
    },
  ],
};

describe("readRestockPage", () => {
  it("reads a JSON-LD product's offer, price and seller", () => {
    const page = ld({
      "@context": "https://schema.org",
      "@type": "Product",
      name: "Trail Shoe",
      offers: {
        "@type": "Offer",
        availability: "https://schema.org/OutOfStock",
        price: 199,
        priceCurrency: "USD",
        seller: { "@type": "Organization", name: "Example Store" },
      },
    });
    expect(readRestockPage(page, "text/html")).toEqual({
      availability: "unavailable",
      productName: "Trail Shoe",
      price: "USD 199",
      seller: "Example Store",
    });
  });

  it("reads the current price from an offer's list of price specifications", () => {
    // The shape WooCommerce writes, with the regular price listed beside a sale price.
    const price = (amount: string, priceType?: string) => ({
      "@type": "UnitPriceSpecification",
      price: amount,
      priceCurrency: "USD",
      ...(priceType ? { priceType } : {}),
    });
    const priceOf = (...priceSpecification: unknown[]) =>
      readRestockPage(
        ld({
          "@type": "Product",
          name: "Trail Shoe",
          offers: [
            { "@type": "Offer", priceSpecification, availability: "https://schema.org/InStock" },
          ],
        }),
        "text/html",
      ).price;
    const regular = price("199.00", "https://schema.org/ListPrice");
    expect(priceOf(price("199.00"))).toBe("USD 199.00");
    expect(priceOf(price("149.00"), regular)).toBe("USD 149.00");
    expect(priceOf(regular, price("149.00"))).toBe("USD 149.00");
  });

  it("finds a product inside @graph and reads an AggregateOffer's lowest price", () => {
    const page = ld([
      { "@type": "WebSite", name: "Example" },
      {
        "@graph": [
          {
            "@type": ["Thing", "http://schema.org/Product"],
            name: "Desk Lamp",
            brand: "Example Lights",
            offers: {
              "@type": "AggregateOffer",
              lowPrice: "20.00",
              priceCurrency: "EUR",
              availability: "InStock",
            },
          },
        ],
      },
    ]);
    expect(readRestockPage(page, "text/html")).toEqual({
      availability: "available",
      productName: "Desk Lamp",
      price: "EUR 20.00",
      seller: "Example Lights",
    });
  });

  it.each([
    ["Blue / M", "unavailable"],
    ["blue m", "unavailable"],
    ["shirt-red-l", "available"],
  ])("matches the variant %s to its own offer", (variant, availability) => {
    expect(readRestockPage(ld(shirt), "text/html", variant).availability).toBe(availability);
  });

  it("reads an offer a product points to by @id in a @graph", () => {
    const page = ld({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "Product", name: "Trail Boots", offers: { "@id": "#offer-1" } },
        {
          "@type": "Offer",
          "@id": "#offer-1",
          availability: "https://schema.org/InStock",
          price: "120.00",
          priceCurrency: "USD",
        },
      ],
    });
    expect(readRestockPage(page, "text/html")).toEqual({
      availability: "available",
      productName: "Trail Boots",
      price: "USD 120.00",
    });
  });

  it("reads offers that point to each other by @id without looping", () => {
    const page = ld({
      "@graph": [
        { "@type": "Product", name: "Loop", offers: { "@id": "#a" } },
        { "@type": "AggregateOffer", "@id": "#a", offers: { "@id": "#b" } },
        {
          "@type": "Offer",
          "@id": "#b",
          availability: "https://schema.org/OutOfStock",
          offers: { "@id": "#a" },
        },
      ],
    });
    expect(readRestockPage(page, "text/html").availability).toBe("unavailable");
  });

  it("reads a group's variants listed apart by @id in a @graph", () => {
    const variant = (id: string, sku: string, availability: string) => ({
      "@type": "Product",
      "@id": id,
      name: `Field Shirt - ${sku}`,
      sku,
      offers: { "@type": "Offer", availability: `https://schema.org/${availability}` },
    });
    const page = ld({
      "@graph": [
        {
          "@type": "ProductGroup",
          name: "Field Shirt",
          hasVariant: [{ "@id": "#blue" }, { "@id": "#red" }],
        },
        variant("#blue", "SHIRT-BLUE-M", "OutOfStock"),
        variant("#red", "SHIRT-RED-L", "InStock"),
      ],
    });
    expect(readRestockPage(page, "text/html", "SHIRT-BLUE-M")).toMatchObject({
      availability: "unavailable",
      productName: "Field Shirt",
      variant: "SHIRT-BLUE-M",
    });
    expect(readRestockPage(page, "text/html", "SHIRT-RED-L").availability).toBe("available");
  });

  it("names the variant as asked, or as the label that names it exactly, with its price", () => {
    expect(readRestockPage(ld(shirt), "text/html", "shirt-blue-m").variant).toBe("SHIRT-BLUE-M");
    expect(readRestockPage(ld(shirt), "text/html", "Blue / M")).toEqual({
      availability: "unavailable",
      productName: "Field Shirt",
      variant: "Blue / M",
      price: "USD 49.00",
      seller: "Example Outfitters",
    });
  });

  it("never reads another variant's stock for one the page does not list", () => {
    const page = `${ld(shirt)}<meta property="product:availability" content="instock">`;
    expect(readRestockPage(page, "text/html", "Green / S")).toMatchObject({
      availability: "unknown",
      variant: "Green / S",
    });
  });

  it("matches a variant whose color and size are given apart", () => {
    const group = {
      "@type": "ProductGroup",
      name: "Rain Jacket",
      hasVariant: [
        { "@type": "Product", color: "Blue", size: "M", offers: { availability: "OutOfStock" } },
        { "@type": "Product", color: "Blue", size: "L", offers: { availability: "InStock" } },
        { "@type": "Product", color: "Red", size: "M", offers: { availability: "InStock" } },
      ],
    };
    expect(readRestockPage(ld(group), "text/html", "Blue / M")).toMatchObject({
      availability: "unavailable",
      variant: "Blue / M",
    });
    const body = JSON.stringify({
      title: "Rain Jacket",
      variants: [
        { option1: "Blue", option2: "M", available: true },
        { option1: "Blue", option2: "L", available: false },
      ],
    });
    expect(readRestockPage(body, "application/json", "blue m").availability).toBe("available");
  });

  it("reads no variant from a product that does not name it", () => {
    const shoe = { "@type": "Product", name: "Shoe", offers: { availability: "InStock" } };
    expect(readRestockPage(ld(shoe), "text/html", "Blue M").availability).toBe("unknown");
    const tagged = `<meta property="og:title" content="Shoe">
      <meta property="product:availability" content="instock">`;
    expect(readRestockPage(tagged, "text/html", "Blue M").availability).toBe("unknown");
  });

  it("matches a page that is all about one variant", () => {
    const page = {
      "@type": "Product",
      name: "Shoe",
      color: "Blue",
      size: "M",
      offers: { availability: "InStock" },
    };
    expect(readRestockPage(ld(page), "text/html", "Blue M").availability).toBe("available");
  });

  it("reads the product the page is about, not one it recommends first", () => {
    const related = {
      "@type": "Product",
      name: "Related hat",
      url: "https://shop.example.com/hat",
      offers: { availability: "InStock" },
    };
    const watched = {
      "@type": "Product",
      name: "Watched boots",
      url: "https://shop.example.com/boots",
      offers: { availability: "OutOfStock" },
    };
    const pageUrl = ["https://shop.example.com/boots?ref=mail"];
    expect(readRestockPage(ld(related, watched), "text/html", undefined, pageUrl)).toMatchObject({
      productName: "Watched boots",
      availability: "unavailable",
    });
    const titled = `${ld({ ...related, url: undefined }, { ...watched, url: undefined })}
      <meta property="og:title" content="Watched Boots">`;
    expect(readRestockPage(titled, "text/html").productName).toBe("Watched boots");
    const recommended = { ...watched, url: undefined, isRelatedTo: related };
    expect(
      readRestockPage(ld({ "@type": "WebPage", mainEntity: recommended }), "text/html"),
    ).toMatchObject({ productName: "Watched boots", availability: "unavailable" });
  });

  it("never takes another site's product at the same path for the watched one", () => {
    const elsewhere = {
      "@type": "Product",
      name: "Other boots",
      url: "https://other.example.net/boots",
      offers: { availability: "InStock" },
    };
    const watched = {
      "@type": "Product",
      name: "Watched boots",
      url: "https://www.shop.example.com/boots/",
      offers: { availability: "OutOfStock" },
    };
    const page = ld(elsewhere, watched);
    expect(
      readRestockPage(page, "text/html", undefined, ["https://shop.example.com/boots"]),
    ).toMatchObject({ productName: "Watched boots", availability: "unavailable" });
  });

  it("does not guess between products when nothing says which the page is about", () => {
    const hat = { "@type": "Product", name: "Related hat", offers: { availability: "InStock" } };
    const boots = {
      "@type": "Product",
      name: "Watched boots",
      offers: { availability: "OutOfStock" },
    };
    expect(readRestockPage(ld(hat, boots), "text/html").availability).toBe("unknown");
  });

  it("tells products apart by the query in the watched address", () => {
    const shirt = (color: string, availability: string) => ({
      "@type": "Product",
      name: "Shirt",
      url: `https://shop.example.com/shirt?variant=${color}`,
      offers: { availability },
    });
    const page = ld(shirt("red", "InStock"), shirt("blue", "OutOfStock"));
    const watched = ["https://shop.example.com/shirt?variant=blue"];
    expect(readRestockPage(page, "text/html", undefined, watched).availability).toBe("unavailable");
    // At the same address with no query to tell them apart, there is no guess.
    const bare = ["https://shop.example.com/shirt"];
    expect(readRestockPage(page, "text/html", undefined, bare).availability).toBe("unknown");
  });

  it("never reads a size from a word in the product's title", () => {
    const tee = {
      "@type": "Product",
      name: "Men's Tee",
      offers: { "@type": "Offer", name: "Men's Tee - L / Blue", availability: "InStock" },
    };
    expect(readRestockPage(ld(tee), "text/html", "S / Blue").availability).toBe("unknown");
    const titled = {
      "@type": "Product",
      name: "Men's Tee",
      offers: { "@type": "Offer", name: "L / Blue", availability: "InStock" },
    };
    expect(readRestockPage(ld(titled), "text/html", "S / Blue").availability).toBe("unknown");
    expect(readRestockPage(ld(titled), "text/html", "L / Blue").availability).toBe("available");
  });

  it("reads the offers under an aggregate before the aggregate's own stock", () => {
    const sold = (sku: string) => ({ "@type": "Offer", sku, availability: "OutOfStock" });
    const jacket = {
      "@type": "Product",
      name: "Jacket",
      offers: {
        "@type": "AggregateOffer",
        availability: "InStock",
        lowPrice: "80",
        offers: [sold("JACKET-M"), sold("JACKET-L")],
      },
    };
    expect(readRestockPage(ld(jacket), "text/html").availability).toBe("unavailable");
    expect(readRestockPage(ld(jacket), "text/html", "jacket-m").availability).toBe("unavailable");
  });

  it("counts any variant in stock when none is asked for", () => {
    expect(readRestockPage(ld(shirt), "text/html").availability).toBe("available");
  });

  it("maps every schema.org availability", () => {
    const status = (value: string) =>
      readRestockPage(ld({ "@type": "Product", offers: { availability: value } }), "text/html")
        .availability;
    for (const value of ["InStock", "LimitedAvailability", "OnlineOnly", "InStoreOnly"])
      expect(status(`https://schema.org/${value}`)).toBe("available");
    for (const value of [
      "OutOfStock",
      "SoldOut",
      "Discontinued",
      "BackOrder",
      "PreOrder",
      "PreSale",
    ])
      expect(status(`https://schema.org/${value}`)).toBe("unavailable");
    expect(status("https://schema.org/Rumored")).toBe("unknown");
  });

  it("reads a JSON product response and its variants", () => {
    const body = JSON.stringify({
      product: {
        title: "Wool Hat",
        vendor: "Example Knits",
        variants: [
          { title: "Grey", option1: "Grey", available: false, price: "30.00" },
          { title: "Navy", option1: "Navy", available: true, price: 3000 },
        ],
      },
    });
    expect(readRestockPage(body, "application/json", "grey")).toEqual({
      availability: "unavailable",
      productName: "Wool Hat",
      variant: "Grey",
      price: "30.00",
      seller: "Example Knits",
    });
    // A numeric price may be in minor units, so it is left out.
    expect(readRestockPage(body, "application/json", "navy")).toEqual({
      availability: "available",
      productName: "Wool Hat",
      variant: "Navy",
      seller: "Example Knits",
    });
    expect(readRestockPage(body, null, "Plum").availability).toBe("unknown");
  });

  it("reads a product feed that is a top-level JSON list without a JSON content type", () => {
    const body = JSON.stringify([{ title: "Boots", available: false, price: "80.00" }]);
    expect(readRestockPage(body, "text/plain")).toEqual({
      availability: "unavailable",
      productName: "Boots",
      price: "80.00",
    });
  });

  it("reads the watched one of several JSON products, and never guesses between them", () => {
    const item = (title: string, available: boolean) => ({
      title,
      url: `/products/${title.toLowerCase()}`,
      available,
    });
    const body = JSON.stringify({ products: [item("Hat", true), item("Boots", false)] });
    const watched = ["https://shop.example.com/products/boots"];
    expect(readRestockPage(body, "application/json", undefined, watched)).toMatchObject({
      productName: "Boots",
      availability: "unavailable",
    });
    const list = JSON.stringify([item("Hat", true), item("Boots", false)]);
    expect(readRestockPage(list, "application/json", undefined, watched).availability).toBe(
      "unavailable",
    );
    const elsewhere = ["https://shop.example.com/collections/all"];
    expect(readRestockPage(body, "application/json", undefined, elsewhere).availability).toBe(
      "unknown",
    );
  });

  it("reads the offer at the watched address's query when no variant is named", () => {
    const offer = (color: string, availability: string) => ({
      "@type": "Offer",
      url: `https://shop.example.com/shirt?variant=${color}`,
      availability: `https://schema.org/${availability}`,
    });
    const page = ld({
      "@type": "Product",
      name: "Shirt",
      offers: [offer("red", "InStock"), offer("blue", "OutOfStock")],
    });
    const watched = ["https://shop.example.com/shirt?variant=blue"];
    expect(readRestockPage(page, "text/html", undefined, watched).availability).toBe("unavailable");
  });

  it("reads the watched variant, not another one its address redirected to", () => {
    const offer = (color: string, availability: string) => ({
      "@type": "Offer",
      url: `https://shop.example.com/shirt?variant=${color}`,
      availability: `https://schema.org/${availability}`,
    });
    const page = ld({
      "@type": "Product",
      name: "Shirt",
      offers: [offer("red", "InStock"), offer("blue", "OutOfStock")],
    });
    const redirected = [
      "https://shop.example.com/shirt?variant=blue",
      "https://shop.example.com/shirt?variant=red",
    ];
    expect(readRestockPage(page, "text/html", undefined, redirected).availability).toBe(
      "unavailable",
    );
    // A short link with no query of its own takes the variant it lands on.
    const short = ["https://shop.example.com/s/abc", "https://shop.example.com/shirt?variant=blue"];
    expect(readRestockPage(page, "text/html", undefined, short).availability).toBe("unavailable");
  });

  it("never reads the page's own stock tags for a variant its offers leave out", () => {
    const size = (name: string, availability: string) => ({
      "@type": "Offer",
      name,
      availability: `https://schema.org/${availability}`,
    });
    const page = `<meta property="og:title" content="Boots M">
      <meta property="og:availability" content="instock">${ld({
        "@type": "Product",
        name: "Boots",
        offers: [size("Boots - S", "OutOfStock"), size("Boots - L", "InStock")],
      })}`;
    expect(readRestockPage(page, "text/html", "M").availability).toBe("unknown");
    // Without stock in the structured data, the page's tags still answer.
    const bare = `<meta property="og:title" content="Boots M">
      <meta property="og:availability" content="instock">${ld({ "@type": "Product", name: "Boots" })}`;
    expect(readRestockPage(bare, "text/html", "M").availability).toBe("available");
  });

  it("reads a JSON-LD block whose text has a tag name starting with script", () => {
    const page = ld({
      "@type": "Product",
      name: "Notes </scripture> book",
      offers: { availability: "InStock" },
    });
    expect(readRestockPage(page, "text/html")).toMatchObject({
      availability: "available",
      productName: "Notes </scripture> book",
    });
  });

  it("falls back to Open Graph product tags", () => {
    const page = `<html><head>
      <meta property="og:title" content="Camp Stove &amp; Pot">
      <meta property="og:site_name" content="Example Store">
      <meta property="product:availability" content="oos">
      <meta property="product:price:amount" content="89.50">
      <meta property="product:price:currency" content="USD">
    </head></html>`;
    expect(readRestockPage(page, "text/html")).toEqual({
      availability: "unavailable",
      productName: "Camp Stove & Pot",
      price: "USD 89.50",
      seller: "Example Store",
    });
  });

  it("reads the first availability tag that names a stock state", () => {
    const page = `<meta property="product:availability" content="ask in store">
      <meta property="og:availability" content="instock">`;
    expect(readRestockPage(page, "text/html").availability).toBe("available");
  });

  it("falls back to microdata", () => {
    const page = `<div itemscope itemtype="https://schema.org/Product">
      <h1 itemprop="name">Water Bottle</h1>
      <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
        <span itemprop="priceCurrency" content="GBP"></span><span itemprop="price">12.00</span>
        <link itemprop="availability" href="https://schema.org/InStock">
      </div>
    </div>`;
    expect(readRestockPage(page, "text/html")).toEqual({
      availability: "available",
      productName: "Water Bottle",
      price: "GBP 12.00",
    });
  });

  it("reads only a microdata product's own offers, not another offer inside it", () => {
    const page = `<div itemscope itemtype="https://schema.org/Product">
      <h1 itemprop="name">Rain Jacket</h1>
      <div itemscope itemtype="https://schema.org/Offer">
        <link itemprop="availability" href="https://schema.org/InStock">
      </div>
      <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
        <link itemprop="availability" href="https://schema.org/OutOfStock">
      </div>
    </div>`;
    expect(readRestockPage(page, "text/html")).toEqual({
      availability: "unavailable",
      productName: "Rain Jacket",
    });
  });

  it("reads a microdata data element's value", () => {
    const page = `<div itemscope itemtype="https://schema.org/Product">
      <h1 itemprop="name">Desk Lamp</h1>
      <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
        <data itemprop="availability" value="https://schema.org/InStock">Ships today</data>
        <data itemprop="price" value="49.99"></data>
      </div>
    </div>`;
    expect(readRestockPage(page, "text/html")).toEqual({
      availability: "available",
      productName: "Desk Lamp",
      price: "49.99",
    });
  });

  it("reads the watched one of several microdata products, and never guesses between them", () => {
    const item = (name: string, availability: string, url = "") =>
      `<div itemscope itemtype="https://schema.org/Product">
        <span itemprop="name">${name}</span>${url ? `<link itemprop="url" href="${url}">` : ""}
        <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
          <link itemprop="availability" href="https://schema.org/${availability}">
        </div>
      </div>`;
    const watched = ["https://shop.example.com/boots"];
    const page = `${item("Related hat", "InStock")}${item("Watched boots", "OutOfStock", watched[0])}`;
    expect(readRestockPage(page, "text/html", undefined, watched)).toMatchObject({
      productName: "Watched boots",
      availability: "unavailable",
    });
    const unnamed = `${item("Related hat", "InStock")}${item("Watched boots", "OutOfStock")}`;
    expect(readRestockPage(unnamed, "text/html", undefined, watched).availability).toBe("unknown");
  });

  it("reads a microdata field's text through the elements inside it", () => {
    const page = `<div itemscope itemtype="https://schema.org/Product">
      <h1 itemprop="name"><b>Tea</b> &AMP; <i>Cups</i></h1>
      <span itemprop="availability"><span>In Stock</span></span>
    </div>`;
    expect(readRestockPage(page, "text/html")).toEqual({
      availability: "available",
      productName: "Tea & Cups",
    });
  });

  it("ignores malformed and too deeply nested JSON-LD", () => {
    let deep: unknown = { "@type": "Product", offers: { availability: "InStock" } };
    for (let level = 0; level < 40; level += 1) deep = { wrap: deep };
    const page = `<script type="application/ld+json">{"@type": "Product",</script>${ld(deep)}
      <meta property="og:availability" content="out of stock">`;
    expect(readRestockPage(page, "text/html").availability).toBe("unavailable");
  });

  it("reads at most 30 JSON-LD blocks", () => {
    const filler = Array.from({ length: 30 }, () => ({ "@type": "WebPage" }));
    const page = ld(...filler, { "@type": "Product", offers: { availability: "InStock" } });
    expect(readRestockPage(page, "text/html").availability).toBe("unknown");
  });

  it("keeps each field to one line within its stored bounds", () => {
    const page = ld({
      "@type": "Product",
      name: `Line one\nline\u0007two ${"x".repeat(400)}`,
      offers: { availability: "InStock", seller: { name: "Example\r\nStore" } },
    });
    const observation = readRestockPage(page, "text/html");
    expect(observation.productName).toMatch(/^Line one line two x+$/);
    expect(observation.productName).toHaveLength(200);
    expect(observation.seller).toBe("Example Store");
  });

  it("reads a hostile page in linear time", () => {
    const size = 400_000;
    const pages = [
      "<a b='".repeat(size / 6),
      "<".repeat(size),
      `<meta itemprop="name" content="x">${"<i itemprop=price>".repeat(size / 18)}`,
      `<script type="application/ld+json">${"[".repeat(size)}</script>`,
      `<x a=${'"'.repeat(size)}>`,
      `<p>${"&#1".repeat(size / 3)}</p><meta property="og:title" content="${"&amp".repeat(size / 4)}">`,
      `${"<div itemscope itemtype=Product><span itemprop=name>".repeat(size / 50)}${"</div>".repeat(size / 50)}`,
      `${"<b>".repeat(size / 8)}${"</i></b>".repeat(size / 16)}`,
    ];
    for (const page of pages) expectLinearTime(() => readRestockPage(page, "text/html", "a b c"));
    expectLinearTime(() => readRestockPage(`{"variants":${"[".repeat(size)}`, "application/json"));
    const long = Array.from({ length: 300 }, (_, index) => `w${index}`).join(" ");
    const group = {
      "@type": "ProductGroup",
      hasVariant: Array.from({ length: 100 }, () => ({
        name: long,
        sku: long,
        color: long,
        size: long,
        offers: Array.from({ length: 450 }, () => ({})),
      })),
    };
    expectLinearTime(() => readRestockPage(ld(group), "text/html", "zz"));
    const loop = {
      "@type": "AggregateOffer",
      "@id": "#loop",
      offers: Array.from({ length: 400 }, () => ({ "@id": "#loop" })),
    };
    const sharing = Array.from({ length: 2_000 }, () => ({
      "@type": "Product",
      offers: { "@id": "#loop" },
    }));
    expectLinearTime(() => readRestockPage(ld({ "@graph": [loop, ...sharing] }), "text/html"));
    const params = Array.from({ length: 2_000 }, (_, index) => `p${2_000 - index}=v`).join("&");
    const shirts = Array.from({ length: 200 }, (_, index) => ({
      "@type": "Product",
      url: `https://shop.example.com/shirt?${params}&n=${index}`,
      offers: { url: `https://shop.example.com/shirt?${params}&o=${index}` },
    }));
    expectLinearTime(() =>
      readRestockPage(ld(...shirts), "text/html", undefined, [
        `https://shop.example.com/shirt?${params}`,
      ]),
    );
  });
});
