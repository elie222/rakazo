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

// Stays with no photo of their own here, so each card shows its site's letter.
export const hotelCards: MessageBlock = {
  kind: "products",
  items: [
    {
      title: "Harbor View Hotel",
      price: "$189 a night",
      images: [productPhoto("harbor-missing")],
      href: "https://stays.example.test/harbor-view",
      store: "Stays",
      badge: "Within budget",
      rating: 4.3,
      reviews: 2140,
      hotelClass: 4,
    },
    {
      title: "Old Town Inn",
      price: "$142 a night",
      images: [productPhoto("old-town-missing")],
      href: "https://stays.example.test/old-town-inn",
      store: "Stays",
      badge: "Within budget",
      rating: 4.6,
      reviews: 860,
      hotelClass: 3,
    },
    {
      title: "Grand Quay Hotel",
      price: "$265 a night",
      images: [productPhoto("grand-quay-missing")],
      href: "https://stays.example.test/grand-quay",
      store: "Stays",
      badge: "Over budget",
      rating: 4.7,
      reviews: 3912,
      hotelClass: 5,
    },
  ],
};
