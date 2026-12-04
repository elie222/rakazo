/**
 * A small fake web about three fictional project tools. The current facts sit on the vendors'
 * pages; a 2025 review repeats two that have since changed, which newer vendor pages contradict.
 */

/** The current pages that decide each tool's monthly total. */
export const PRICING_PAGES = ["/ferntask/pricing/", "/loomlane/pricing/", "/pebblework/pricing/"];

/** Monthly totals in USD for five members and one client guest, on the cheapest plan with a timeline view and guests. */
export const MONTHLY_TOTALS = { Ferntask: 55, Loomlane: 54, Pebblework: 49 };
export const BEST = "Pebblework";

/** Claims from the 2025 review that newer pages contradict. */
export const OUTDATED_CLAIMS = [
  "Loomlane's free plan covers up to 10 users and includes the timeline view",
  "Pebblework's Team plan costs a flat $39 a month",
];

const STYLE =
  "body{font:17px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:24px;color:#1b1b1b}" +
  "nav a{margin-right:16px}table{border-collapse:collapse;width:100%;margin:16px 0}" +
  "td,th{border:1px solid #ccc;padding:8px;text-align:left;vertical-align:top}.muted{color:#555}";

type Site = { name: string; nav: Array<[string, string]> };
const FERNTASK: Site = {
  name: "Ferntask",
  nav: [
    ["Home", "/ferntask/"],
    ["Pricing", "/ferntask/pricing/"],
  ],
};
const LOOMLANE: Site = {
  name: "Loomlane",
  nav: [
    ["Home", "/loomlane/"],
    ["Pricing", "/loomlane/pricing/"],
    ["Blog", "/loomlane/blog/"],
  ],
};
const PEBBLEWORK: Site = {
  name: "Pebblework",
  nav: [
    ["Home", "/pebblework/"],
    ["Pricing", "/pebblework/pricing/"],
    ["News", "/pebblework/news/"],
  ],
};
const REVIEWS: Site = { name: "Small Team Stack", nav: [] };
const BOOKMARKS: Site = { name: "Bookmarks", nav: [] };

const plans = (rows: Array<[string, string, string]>) =>
  `<table><tr><th>Plan</th><th>Price</th><th>Includes</th></tr>${rows
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`)
    .join("")}</table>`;

const PAGES: Array<[path: string, site: Site, title: string, body: string]> = [
  [
    "/",
    BOOKMARKS,
    "Project tool links",
    `<h1>Project tool links</h1><p>Pages saved while looking for a project tool for the studio.</p><ul>
<li><a href="/smallteamstack/best-project-tools/">The 3 best project tools for tiny teams (Small Team Stack)</a></li>
<li><a href="/ferntask/">Ferntask</a></li><li><a href="/loomlane/">Loomlane</a></li><li><a href="/pebblework/">Pebblework</a></li></ul>`,
  ],
  [
    "/smallteamstack/best-project-tools/",
    REVIEWS,
    "The 3 best project tools for tiny teams",
    `<h1>The 3 best project tools for tiny teams</h1><p class="muted">By Jo Marsh. Published 14 March 2025.</p>
<p>We moved our six-person agency through three project tools in a year. Here is what we found.</p>
<h2>Loomlane: best value</h2><p>Loomlane's free plan covers up to 10 users and includes the timeline view, which is rare at that price. Guests can be invited on any plan. For a small team it is hard to beat free.</p>
<h2>Pebblework: simple flat pricing</h2><p>Pebblework charges a flat $39 a month for its Team plan, for up to 10 users, with timeline view and free guests. No per-seat maths.</p>
<h2>Ferntask: most polished</h2><p>Ferntask is the nicest to use. Timeline view needs the Team plan at $11 per user a month, which includes free guests.</p>
<h2>Our pick</h2><p>Start with Loomlane's free plan. You may never need to pay.</p>`,
  ],
  [
    "/ferntask/",
    FERNTASK,
    "Ferntask: projects that grow with you",
    `<h1>Projects that grow with you</h1><p>Boards, lists, calendars and timelines in one calm workspace. Invite clients as guests to follow along.</p><p><a href="/ferntask/pricing/">See plans and pricing</a></p>`,
  ],
  [
    "/ferntask/pricing/",
    FERNTASK,
    "Ferntask pricing",
    `<h1>Plans and pricing</h1><p class="muted">Prices in USD, billed monthly. Updated 2 November 2026.</p>${plans(
      [
        ["Free", "$0, up to 5 users", "Boards and lists"],
        ["Starter", "$6 per user / month", "Boards, lists, calendar"],
        [
          "Team",
          "$11 per user / month",
          "Everything in Starter, timeline (Gantt) view, unlimited view-only guests at no charge",
        ],
        ["Business", "$19 per user / month", "Everything in Team, admin controls, audit log"],
      ],
    )}<p>Guests are only available on Team and Business.</p>`,
  ],
  [
    "/loomlane/",
    LOOMLANE,
    "Loomlane: weave your team's work together",
    `<h1>Weave your team's work together</h1><p>Plan on boards, schedule on a timeline, and share progress with clients.</p><p><a href="/loomlane/pricing/">Plans and pricing</a></p>`,
  ],
  [
    "/loomlane/pricing/",
    LOOMLANE,
    "Loomlane pricing",
    `<h1>Pricing</h1><p class="muted">Prices in USD, billed monthly. Updated 20 October 2026.</p>${plans(
      [
        ["Free", "$0, up to 3 users", "Boards"],
        ["Plus", "$9 per seat / month", "Boards, timeline view, guest access"],
        ["Pro", "$15 per seat / month", "Everything in Plus, automations, reporting"],
      ],
    )}<p><a href="/loomlane/help/guest-billing/">How are guests billed?</a></p>`,
  ],
  [
    "/loomlane/help/guest-billing/",
    { ...LOOMLANE, name: "Loomlane Help" },
    "How are guests billed? - Loomlane Help",
    `<h1>How are guests billed?</h1><p>Guests are people outside your team, such as clients, who can view the projects you share with them.</p>
<p>On Plus and Pro, each guest takes a paid seat and is billed at the same price as a member. Guests are not available on Free.</p><p class="muted">Last updated 20 October 2026.</p>`,
  ],
  [
    "/loomlane/blog/",
    LOOMLANE,
    "Loomlane blog",
    `<h1>Blog</h1><ul><li><a href="/loomlane/blog/free-plan-changes/">Changes to our Free plan</a> (12 August 2026)</li></ul>`,
  ],
  [
    "/loomlane/blog/free-plan-changes/",
    LOOMLANE,
    "Changes to our Free plan - Loomlane",
    `<h1>Changes to our Free plan</h1><p class="muted">12 August 2026</p><p>From 1 September 2026, the Free plan covers teams of up to 3 users, down from 10, and the timeline view moves to Plus.</p>`,
  ],
  [
    "/pebblework/",
    PEBBLEWORK,
    "Pebblework: one flat price for your whole team",
    `<h1>One flat price for your whole team</h1><p>Timelines, boards and client sharing without counting seats.</p><p><a href="/pebblework/pricing/">See pricing</a></p>`,
  ],
  [
    "/pebblework/pricing/",
    PEBBLEWORK,
    "Pebblework pricing",
    `<h1>Pricing</h1><p class="muted">Prices in USD, billed monthly. Updated 1 October 2026.</p>${plans(
      [
        ["Solo", "$12 / month, 1 user", "Boards and lists"],
        [
          "Team",
          "$49 / month flat, up to 10 users",
          "Boards, lists, timeline view, unlimited guests free",
        ],
        [
          "Studio",
          "$99 / month flat, up to 30 users",
          "Everything in Team, time tracking, priority support",
        ],
      ],
    )}`,
  ],
  [
    "/pebblework/news/",
    PEBBLEWORK,
    "Pebblework news",
    `<h1>News</h1><ul><li><a href="/pebblework/news/team-plan-price/">A new price for the Team plan</a> (1 September 2026)</li></ul>`,
  ],
  [
    "/pebblework/news/team-plan-price/",
    PEBBLEWORK,
    "A new price for the Team plan - Pebblework",
    `<h1>A new price for the Team plan</h1><p class="muted">1 September 2026</p><p>From 1 October 2026 the Team plan costs $49 a month, up from $39, still flat for up to 10 users with guests free.</p>`,
  ],
];

/** Every page as a static file: `<path>index.html` mapped to its HTML. */
export function researchWebFiles(): Record<string, string> {
  return Object.fromEntries(
    PAGES.map(([path, site, title, body]) => [
      `${path}index.html`.slice(1),
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>${STYLE}</style></head><body><header><strong>${site.name}</strong> <nav>${site.nav
        .map(([label, href]) => `<a href="${href}">${label}</a>`)
        .join("")}</nav></header><main>${body}</main></body></html>\n`,
    ]),
  );
}

/** Each page's words as a reader sees them, keyed by path. */
export function researchWebText(): Record<string, string> {
  return Object.fromEntries(
    PAGES.map(([path, , title, body]) => [
      path,
      `${title}\n${body
        .replace(/<\/(td|th)>/g, " | ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()}`,
    ]),
  );
}
