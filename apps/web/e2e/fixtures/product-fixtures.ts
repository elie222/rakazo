import type { MessageBlock } from "@rakazo/contracts";

// Served by the dev server, so product cards show real photos without reaching the web.
// Cards load only https photos; the spec serves this host from the gallery's own files.
const productPhoto = (name: string) =>
  `https://images.example.test${new URL(`products/${name}.webp`, location.href).pathname}`;

// Unbroken words that are too long for any card, so narrow screens can be checked.
const longProduct = {
  title: "Stainlesssteelvacuuminsulatedwidemouthtravelbottlewithleakprooflid",
  price: "$1,299.99-$4,999.99-per-unit-before-tax",
  href: "https://outdoorsupply.example.test/bottle",
  store: "Thewidestoutdoorsupplystoreonthewholeinternet",
  badge: "Bestsellerininsulateddrinkware",
  rating: 4.2,
  reviews: 98765,
};

export const productCards: MessageBlock = {
  kind: "products",
  items: [
    {
      title: "Trail tumbler 30 oz with straw lid",
      price: "$24.00",
      images: ["tumbler-1", "tumbler-2", "tumbler-3"].map(productPhoto),
      href: "https://trailsupply.example.test/tumbler",
      store: "Trail Supply",
      badge: "Most reviewed",
      rating: 4.8,
      reviews: 284,
    },
    { ...longProduct, images: [productPhoto("bottle-1")] },
    {
      title: "Metro travel mug 16 oz",
      price: "$30.00",
      images: ["mug-1", "mug-2"].map(productPhoto),
      href: "https://metrogoods.example.test/mug",
      store: "Metro Goods",
      rating: 4.6,
      reviews: 1203,
    },
    {
      title: "Summit insulated flask 32 oz",
      price: "$36.00",
      images: ["flask-1", "flask-2", "flask-3"].map(productPhoto),
      href: "https://www.summitgear.example.test/flask",
      badge: "Top rated",
      rating: 4.9,
      reviews: 512,
    },
    {
      title: "Pocket thermos 12 oz",
      price: "$18.00",
      images: [productPhoto("thermos-1")],
      href: "https://campco.example.test/thermos",
      store: "Camp Co",
      orderHref: "https://campco.example.test/orders/1042",
    },
    {
      title: "Ceramic lined tumbler 20 oz",
      price: "$28.00",
      images: [productPhoto("bottle-1")],
      href: "https://trailsupply.example.test/ceramic",
      store: "Trail Supply",
      rating: 4.4,
      reviews: 61,
    },
    {
      title: "Insulated growler 64 oz",
      price: "$42.00",
      images: [productPhoto("missing")],
      href: "https://campco.example.test/growler",
      store: "Camp Co",
    },
  ],
};

const restockProductCards: MessageBlock = {
  kind: "products",
  items: [
    {
      title: "Trail tumbler",
      price: "$24.00",
      href: "https://trail.example.test/cup",
      images: [productPhoto("tumbler-1")],
      store: "Trail Supply",
      inStock: false,
      variant: "Sage / 30 oz",
    },
    {
      title: "Metro travel mug",
      price: "$30.00",
      href: "https://metrogoods.example.test/mug",
      images: [productPhoto("mug-1")],
      store: "Metro Goods",
      inStock: true,
    },
  ],
};

// The gallery's restock scenario: a sold-out card with a variant beside an in-stock one.
export const restockChat = <M>(user: (text: string) => M, bot: (blocks: MessageBlock[]) => M) => [
  user("Can you find me a travel tumbler?"),
  bot([
    { kind: "text", text: "The sage tumbler is sold out. This travel mug is available." },
    restockProductCards,
  ]),
];

export const hotelCards: MessageBlock = {
  kind: "products",
  items: [
    {
      title: "Harbor House",
      badge: "4-star",
      rating: 4.3,
      reviews: 432,
      price: "$189/night",
      href: "https://stay.example.test/harbor",
    },
    {
      title: "Bay Lodge",
      rating: 4.7,
      reviews: 298,
      price: "$165/night",
      href: "https://stay.example.test/bay",
    },
    {
      title: "Old Town Courtyard Hotel and Gardens",
      rating: 4.5,
      reviews: 914,
      price: "$205/night",
      href: "https://stay.example.test/gardens",
    },
  ].map((item) => ({ ...item, isHotel: true, images: [], variant: "May 12–15 · 2 guests" })),
};
