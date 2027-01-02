import type { McpSourcePreset } from "@rakazo/contracts";
import { mcpAppLogo } from "./mcp-app-logos.js";

type SourcePreset = McpSourcePreset & {
  /** Web origins the service accepts sign-in from, besides this machine. Omitted: any. */
  signInOrigins?: readonly string[];
  /** Additional MCP endpoints suppressed from default catalog discovery when `signInOrigins` does
   * not allow this deployment. */
  restrictedMcpEndpoints?: readonly string[];
  /** Preset id this entry replaces when that preset is omitted by `signInOrigins`. */
  fallbackFor?: string;
  /** Integration provider that already offers this service when the deployment configures it. */
  replacedBy?: string;
};

export function publicSourcePreset(preset: SourcePreset): McpSourcePreset {
  const {
    signInOrigins: _,
    restrictedMcpEndpoints: __,
    fallbackFor: ___,
    replacedBy: ____,
    ...publicPreset
  } = preset;
  return publicPreset;
}

const svgLogo = (svg: string) => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;

const GITHUB_LOGO = svgLogo(
  '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#181717" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>',
);
const LINEAR_LOGO = svgLogo(
  '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#5E6AD2" d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z"/></svg>',
);
const NOTION_LOGO = svgLogo(
  '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#000000" d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z"/></svg>',
);
const ATOMIC_MAIL_LOGO = svgLogo(
  '<svg viewBox="0 0 936 1028" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M461.392 2.04585C720.78 -1.55665 932.248 207.605 932.248 466.224V470.148C930.592 668.432 690.474 765.529 550.714 625.773L467.992 543.061L312.326 698.721L242.867 629.264L381.303 490.833L200.353 415.87L237.957 325.125L418.821 400.06V204.193H517.049V400.081L697.977 325.125L735.573 415.87L554.666 490.819L620.166 556.323C698.74 634.896 832.95 579.914 834.021 469.51V466.238C834.021 262.339 667.305 97.4152 462.755 100.256C265.754 102.993 104.41 263.734 101.675 460.728C99.8331 593.33 168.848 706.588 272.933 772.277C346.708 814.612 454.918 808.318 493.123 884.312C501.957 901.883 510.292 927.57 510.292 955.229C510.422 975.363 510.292 999.594 510.292 1026H410.738C410.738 994.931 410.954 988.489 410.738 955.229C410.522 921.969 384.516 915.504 354.149 905.933C310.497 892.176 264.735 886.542 222.255 860.329C88.1312 777.565 1.4404 629.451 3.7989 459.625C7.27276 209.449 211.209 5.52015 461.392 2.04585Z" fill="#23C2EE"/></svg>',
);
const STRIPE_LOGO = svgLogo(
  '<svg viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg"><rect width="512" height="512" rx="96" fill="#533AFD"/><path fill="#FFFFFF" d="M120 392L392 334.317V120L120 178.357V392Z"/></svg>',
);

const SIGN_IN_LOGOS: Record<string, string> = {
  atomicmail: ATOMIC_MAIL_LOGO,
  stripe: STRIPE_LOGO,
};

type PresetRow = [id: string, name: string, url: string, site: string, description: string];

/** Services that sign the person in themselves, most widely used first. */
const SIGN_IN_PRESETS: PresetRow[] = [
  [
    "x",
    "X",
    "https://api.x.com/mcp",
    "https://x.com",
    "Search posts, users, bookmarks, trends, and Articles",
  ],
  [
    "meta-ads",
    "Meta Ads",
    "https://mcp.facebook.com/ads",
    "https://meta.com",
    "Manage Meta ad campaigns, audiences, and performance",
  ],
  [
    "whatsapp-business",
    "WhatsApp Business",
    "https://mcp.facebook.com/whatsapp_business_tools",
    "https://business.whatsapp.com",
    "Manage WhatsApp Business accounts, templates, and messages",
  ],
  [
    "meta-developer-tools",
    "Meta Developer Tools",
    "https://mcp.facebook.com/devtools",
    "https://developers.facebook.com",
    "Manage Meta apps, webhooks, and developer docs",
  ],
  [
    "google-search-console",
    "Google Search Console",
    "https://searchconsole.googleapis.com/mcp",
    "https://search.google.com",
    "Query search performance and site data",
  ],
  [
    "google-analytics",
    "Google Analytics",
    "https://analyticsdata.googleapis.com/mcp/v1",
    "https://analytics.google.com",
    "Query GA4 reports and realtime analytics",
  ],
  [
    "google-bigquery",
    "BigQuery",
    "https://bigquery.googleapis.com/mcp",
    "https://cloud.google.com",
    "Explore datasets and run SQL queries",
  ],
  [
    "google-maps",
    "Google Maps",
    "https://mapstools.googleapis.com/mcp",
    "https://maps.google.com",
    "Search places, routes, and weather",
  ],
  [
    "figma",
    "Figma",
    "https://mcp.figma.com/mcp",
    "https://figma.com",
    "Inspect designs, components, and variables",
  ],
  [
    "vercel",
    "Vercel",
    "https://mcp.vercel.com",
    "https://vercel.com",
    "Manage projects, deployments, and logs",
  ],
  [
    "gitlab",
    "GitLab",
    "https://gitlab.com/api/v4/mcp",
    "https://gitlab.com",
    "Manage repositories, issues, and merge requests",
  ],
  [
    "intercom",
    "Intercom",
    "https://mcp.intercom.com/mcp",
    "https://intercom.com",
    "Search conversations, contacts, and help articles",
  ],
  [
    "dropbox",
    "Dropbox",
    "https://mcp.dropbox.com/mcp",
    "https://dropbox.com",
    "Search and manage files and folders",
  ],
  [
    "mailchimp",
    "Mailchimp",
    "https://mcp.mailchimp.com/mcp",
    "https://mailchimp.com",
    "Manage audiences, campaigns, and reports",
  ],
  [
    "square",
    "Square",
    "https://mcp.squareup.com/mcp",
    "https://squareup.com",
    "Manage payments, catalog, and orders",
  ],
  [
    "atlassian",
    "Atlassian",
    "https://mcp.atlassian.com/v1/mcp",
    "https://atlassian.com",
    "Search and update Jira issues and Confluence pages",
  ],
  [
    "asana",
    "Asana",
    "https://mcp.asana.com/v2/mcp",
    "https://asana.com",
    "Manage tasks and projects",
  ],
  [
    "hubspot",
    "HubSpot",
    "https://mcp.hubspot.com",
    "https://hubspot.com",
    "Read and update contacts, companies, and deals",
  ],
  [
    "stripe",
    "Stripe",
    "https://mcp.stripe.com",
    "https://stripe.com",
    "Look up customers, payments, and subscriptions",
  ],
  [
    "monday",
    "monday.com",
    "https://mcp.monday.com/mcp",
    "https://monday.com",
    "Manage boards and items",
  ],
  [
    "clickup",
    "ClickUp",
    "https://mcp.clickup.com/mcp",
    "https://clickup.com",
    "Manage tasks, docs, and lists",
  ],
  [
    "airtable",
    "Airtable",
    "https://mcp.airtable.com/mcp",
    "https://airtable.com",
    "Read and update bases and records",
  ],
  [
    "todoist",
    "Todoist",
    "https://ai.todoist.net/mcp",
    "https://todoist.com",
    "Add and complete tasks",
  ],
  [
    "zapier",
    "Zapier",
    "https://mcp.zapier.com/api/mcp/mcp",
    "https://zapier.com",
    "Run actions in thousands of apps",
  ],
  ["canva", "Canva", "https://mcp.canva.com/mcp", "https://canva.com", "Create and edit designs"],
  ["miro", "Miro", "https://mcp.miro.com", "https://miro.com", "Read and add to boards"],
  [
    "sentry",
    "Sentry",
    "https://mcp.sentry.dev/mcp",
    "https://sentry.io",
    "Investigate errors and issues",
  ],
  [
    "supabase",
    "Supabase",
    "https://mcp.supabase.com/mcp",
    "https://supabase.com",
    "Manage projects and query databases",
  ],
  [
    "posthog",
    "PostHog",
    "https://mcp.posthog.com/mcp",
    "https://posthog.com",
    "Query product analytics and feature flags",
  ],
  [
    "paypal",
    "PayPal",
    "https://mcp.paypal.com/mcp",
    "https://paypal.com",
    "Manage invoices, orders, and payments",
  ],
  [
    "attio",
    "Attio",
    "https://mcp.attio.com/mcp",
    "https://attio.com",
    "Read and update CRM records",
  ],
  [
    "close",
    "Close",
    "https://mcp.close.com/mcp",
    "https://close.com",
    "Manage leads and sales activity",
  ],
  [
    "granola",
    "Granola",
    "https://mcp.granola.ai/mcp",
    "https://granola.ai",
    "Search meeting notes",
  ],
  [
    "fireflies",
    "Fireflies",
    "https://api.fireflies.ai/mcp",
    "https://fireflies.ai",
    "Search meeting transcripts",
  ],
  ["otter", "Otter", "https://mcp.otter.ai/mcp", "https://otter.ai", "Search meeting transcripts"],
  [
    "calendly",
    "Calendly",
    "https://mcp.calendly.com",
    "https://calendly.com",
    "Manage scheduling links and events",
  ],
  [
    "cal",
    "Cal.com",
    "https://mcp.cal.com/mcp",
    "https://cal.com",
    "Manage bookings and availability",
  ],
  [
    "basecamp",
    "Basecamp",
    "https://mcp.basecamp.com/mcp",
    "https://basecamp.com",
    "Manage projects, to-dos, and messages",
  ],
  [
    "webflow",
    "Webflow",
    "https://mcp.webflow.com/mcp",
    "https://webflow.com",
    "Edit sites and CMS content",
  ],
  ["wix", "Wix", "https://mcp.wix.com/mcp", "https://wix.com", "Manage sites and store content"],
  [
    "jotform",
    "Jotform",
    "https://mcp.jotform.com",
    "https://jotform.com",
    "Create forms and read submissions",
  ],
  [
    "klaviyo",
    "Klaviyo",
    "https://mcp.klaviyo.com/mcp",
    "https://klaviyo.com",
    "Manage email campaigns and audiences",
  ],
  [
    "ramp",
    "Ramp",
    "https://mcp.ramp.com/mcp",
    "https://ramp.com",
    "Review spend, cards, and bills",
  ],
  [
    "mercury",
    "Mercury",
    "https://mcp.mercury.com/mcp",
    "https://mercury.com",
    "Review accounts and transactions",
  ],
  [
    "amplitude",
    "Amplitude",
    "https://mcp.amplitude.com/mcp",
    "https://amplitude.com",
    "Query product analytics",
  ],
  [
    "mixpanel",
    "Mixpanel",
    "https://mcp.mixpanel.com/mcp",
    "https://mixpanel.com",
    "Query product analytics",
  ],
  [
    "neon",
    "Neon",
    "https://mcp.neon.tech/mcp",
    "https://neon.tech",
    "Manage Postgres projects and run queries",
  ],
  [
    "netlify",
    "Netlify",
    "https://netlify-mcp.netlify.app/mcp",
    "https://netlify.com",
    "Deploy and manage sites",
  ],
  [
    "prisma",
    "Prisma Postgres",
    "https://mcp.prisma.io/mcp",
    "https://prisma.io",
    "Manage Prisma Postgres databases",
  ],
  [
    "cloudflare-workers",
    "Cloudflare Workers",
    "https://bindings.mcp.cloudflare.com/mcp",
    "https://cloudflare.com",
    "Manage Workers, KV, R2, and D1",
  ],
  [
    "cloudflare-observability",
    "Cloudflare Observability",
    "https://observability.mcp.cloudflare.com/mcp",
    "https://cloudflare.com",
    "Read Workers logs and analytics",
  ],
  [
    "buildkite",
    "Buildkite",
    "https://mcp.buildkite.com/mcp",
    "https://buildkite.com",
    "Inspect pipelines and builds",
  ],
  [
    "socket",
    "Socket",
    "https://mcp.socket.dev",
    "https://socket.dev",
    "Check open-source packages for risk",
  ],
  ["jam", "Jam", "https://mcp.jam.dev/mcp", "https://jam.dev", "Read bug reports and recordings"],
  [
    "tavily",
    "Tavily",
    "https://mcp.tavily.com/mcp",
    "https://tavily.com",
    "Search and extract from the web",
  ],
  [
    "apify",
    "Apify",
    "https://mcp.apify.com",
    "https://apify.com",
    "Run web scrapers and automations",
  ],
  [
    "dataforseo",
    "DataForSEO",
    "https://mcp.dataforseo.com/v3/mcp",
    "https://dataforseo.com",
    "Query SERP, keyword, backlink, and SEO data",
  ],
  [
    "semrush",
    "Semrush",
    "https://mcp.semrush.com/v1/mcp",
    "https://semrush.com",
    "Query SEO, keyword, and domain analytics",
  ],
  [
    "ahrefs",
    "Ahrefs",
    "https://api.ahrefs.com/mcp/mcp",
    "https://ahrefs.com",
    "Query backlinks, keywords, and site audits",
  ],
  [
    "gong",
    "Gong",
    "https://mcp.gong.io/mcp",
    "https://gong.io",
    "Search sales calls and transcripts",
  ],
  [
    "resend",
    "Resend",
    "https://mcp.resend.com/mcp",
    "https://resend.com",
    "Send emails and manage domains and audiences",
  ],
  [
    "launchdarkly",
    "LaunchDarkly",
    "https://mcp.launchdarkly.com/mcp",
    "https://launchdarkly.com",
    "Manage feature flags and experiments",
  ],
  [
    "honeycomb",
    "Honeycomb",
    "https://mcp.honeycomb.io/mcp",
    "https://honeycomb.io",
    "Query traces, events, and SLOs",
  ],
  [
    "digitalocean",
    "DigitalOcean",
    "https://mcp.digitalocean.com/mcp",
    "https://digitalocean.com",
    "Manage droplets, apps, and databases",
  ],
  [
    "inbox-zero",
    "Inbox Zero",
    "https://www.getinboxzero.com/mcp",
    "https://getinboxzero.com",
    "Manage email rules and inbox cleanup",
  ],
  [
    "atomicmail",
    "Atomic Mail",
    "https://mcp.atomicmail.ai/mcp",
    "https://atomicmail.ai",
    "Search your inbox, read emails, and reply in the same thread",
  ],
];

/** Public services that need no account. */
const OPEN_PRESETS: PresetRow[] = [
  [
    "context7",
    "Context7",
    "https://mcp.context7.com/mcp",
    "https://context7.com",
    "Up-to-date docs for code libraries",
  ],
  [
    "deepwiki",
    "DeepWiki",
    "https://mcp.deepwiki.com/mcp",
    "https://deepwiki.com",
    "Ask questions about GitHub repositories",
  ],
  ["exa", "Exa", "https://mcp.exa.ai/mcp", "https://exa.ai", "Search the web"],
  [
    "firecrawl",
    "Firecrawl",
    "https://mcp.firecrawl.dev/mcp",
    "https://firecrawl.dev",
    "Scrape and search web pages",
  ],
  [
    "huggingface",
    "Hugging Face",
    "https://huggingface.co/mcp",
    "https://huggingface.co",
    "Search models, datasets, and Spaces",
  ],
  [
    "microsoft-learn",
    "Microsoft Learn",
    "https://learn.microsoft.com/api/mcp",
    "https://learn.microsoft.com",
    "Search Microsoft documentation",
  ],
  [
    "aws-knowledge",
    "AWS Knowledge",
    "https://knowledge-mcp.global.api.aws",
    "https://aws.amazon.com",
    "Search AWS documentation",
  ],
  [
    "cloudflare-docs",
    "Cloudflare Docs",
    "https://docs.mcp.cloudflare.com/mcp",
    "https://cloudflare.com",
    "Search Cloudflare documentation",
  ],
];

const google = (id: string, name: string, app: string, description: string): SourcePreset => {
  const url = `https://${app}mcp.googleapis.com/mcp/v1`;
  return {
    id,
    name,
    description,
    logo: mcpAppLogo(url) ?? undefined,
    site: "https://workspace.google.com",
    url,
    signIn: true,
  };
};

/** MCP services offered as one-step sources. A preset with a URL always connects there. */
export const MCP_SOURCE_PRESETS: SourcePreset[] = [
  { ...google("gmail", "Gmail", "gmail", "Read, draft, and send email"), featured: true },
  {
    ...google("google-calendar", "Google Calendar", "calendar", "Read and schedule events"),
    featured: true,
  },
  { ...google("google-drive", "Google Drive", "drive", "Search and read files"), featured: true },
  google("google-docs", "Google Docs", "docs", "Read and edit documents"),
  google("google-sheets", "Google Sheets", "sheets", "Read and edit spreadsheets"),
  google("google-slides", "Google Slides", "slides", "Read and edit presentations"),
  google("google-tasks", "Google Tasks", "tasks", "Manage task lists and to-dos"),
  google("google-chat", "Google Chat", "chat", "Read and send Google Chat messages"),
  {
    id: "slack",
    name: "Slack",
    description: "Search and send messages",
    site: "https://slack.com",
    url: "https://mcp.slack.com/mcp",
    signIn: true,
    featured: true,
  },
  {
    id: "github",
    name: "GitHub",
    description: "Manage repositories, issues, and pull requests",
    logo: GITHUB_LOGO,
    site: "https://github.com",
    url: "https://api.githubcopilot.com/mcp/",
    featured: true,
    credentialHelpUrl:
      "https://github.com/settings/personal-access-tokens/new?name=Rakazo&description=Manage+repositories%2C+issues%2C+and+pull+requests&expires_in=90&contents=write&issues=write&pull_requests=write",
    deviceFlow: {
      authorizationEndpoint: "https://github.com/login/device/code",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
      clientId: "Ov23li7QR4sqJttWagER",
      scope: "repo read:org",
    },
  },
  {
    id: "linear",
    name: "Linear",
    description: "Manage issues, projects, and cycles",
    logo: LINEAR_LOGO,
    site: "https://linear.app",
    url: "https://mcp.linear.app/mcp",
    signIn: true,
    featured: true,
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search and edit pages and databases",
    logo: NOTION_LOGO,
    site: "https://notion.so",
    url: "https://mcp.notion.com/mcp",
    signIn: true,
    featured: true,
  },
  ...SIGN_IN_PRESETS.map(([id, name, url, site, description]) => {
    const logo = SIGN_IN_LOGOS[id] ?? mcpAppLogo(url);
    return {
      id,
      name,
      description,
      ...(logo ? { logo } : {}),
      site,
      url,
      signIn: true,
    };
  }),
  ...OPEN_PRESETS.map(([id, name, url, site, description]) => ({
    id,
    name,
    description,
    site,
    url,
    noAuth: true,
  })),
  {
    id: "composio",
    name: "Composio",
    description: "Use hundreds of apps through one connection",
    site: "https://composio.dev",
    url: "https://connect.composio.dev/mcp",
    signIn: true,
    replacedBy: "composio",
  },
  {
    id: "treg",
    name: "Treg",
    description: "Search and call paid data APIs through one connection",
    site: "https://treg.to",
    url: "https://treg.to/mcp/",
    signIn: true,
    replacedBy: "treg",
  },
  {
    id: "postiz",
    name: "Postiz",
    description: "Schedule and publish social media posts",
    site: "https://postiz.com",
    url: "https://api.postiz.com/mcp-oauth-dynamic",
    signIn: true,
    signInOrigins: ["https://app.rakazo.com"],
    restrictedMcpEndpoints: [
      "https://api.postiz.com/mcp-oauth-dynamic",
      "https://mcp.postiz.com/mcp-oauth-dynamic",
      "https://mcp.postiz.com/mcp",
    ],
  },
  {
    id: "postiz-api",
    name: "Postiz",
    kind: "api",
    description: "Schedule and publish social media posts",
    site: "https://postiz.com",
    url: "https://api.postiz.com/public/v1",
    credentialHelpUrl: "https://platform.postiz.com/settings",
    fallbackFor: "postiz",
  },
  // A self-hosted Executor serves the same endpoint at its own origin, so the URL stays editable.
  {
    id: "executor",
    name: "Executor",
    description: "Run tools through your Executor server",
    site: "https://executor.sh",
    defaultUrl: "https://mcp.executor.sh/mcp",
    signIn: true,
  },
  // Each user's T3 Code environment has its own /mcp URL (via T3 Connect or a private host).
  {
    id: "t3code",
    name: "T3 Code",
    description: "Run coding tasks in your T3 Code environment",
    urlPlaceholder: "https://…/mcp",
    connectHint:
      "Copy the /mcp URL from T3 Code (Use T3 Code in another app) and choose Auto access when approving.",
    signIn: true,
  },
];

function normalizedPresetUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

const presetByEndpoint = new Map<string, SourcePreset>();
for (const preset of MCP_SOURCE_PRESETS) {
  for (const candidate of [preset.url, preset.defaultUrl]) {
    const key = candidate ? normalizedPresetUrl(candidate) : null;
    if (key && !presetByEndpoint.has(key)) presetByEndpoint.set(key, preset);
  }
}

/** Built-in MCP preset whose URL matches `endpoint`. */
export function mcpPresetForEndpoint(endpoint?: string | null): McpSourcePreset | undefined {
  if (!endpoint) return undefined;
  const key = normalizedPresetUrl(endpoint);
  const preset = key ? presetByEndpoint.get(key) : undefined;
  return preset ? publicSourcePreset(preset) : undefined;
}

/** Homepage URL for a known MCP preset endpoint, so icons fall back to the brand's favicon. */
export function mcpPresetSite(endpoint?: string | null): string | undefined {
  if (!endpoint) return undefined;
  const key = normalizedPresetUrl(endpoint);
  return key ? presetByEndpoint.get(key)?.site : undefined;
}

/** Bundled artwork for a known MCP preset endpoint, when one ships with the app. */
export function mcpPresetLogo(endpoint?: string | null): string | undefined {
  if (!endpoint) return undefined;
  const key = normalizedPresetUrl(endpoint);
  return key ? presetByEndpoint.get(key)?.logo : undefined;
}
