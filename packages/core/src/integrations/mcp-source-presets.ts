import type { McpSourcePreset } from "@rakazo/contracts";
import { mcpAppLogo } from "./mcp-app-logos.js";

type SourcePreset = McpSourcePreset & {
  /** Web origins the service accepts sign-in from, besides this machine. Omitted: any. */
  signInOrigins?: readonly string[];
  /** Integration provider that already offers this service when the deployment configures it. */
  replacedBy?: string;
};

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
const DEVOPNESS_LOGO = svgLogo(
  '<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg"><path fill="#786EFD" d="M30.2586 12.7324L17.4459 0.462142C17.0206 0.035163 16.5601 0 16.1599 0C16.0645 0 3.4175 0.0133954 3.21825 0.0133954C2.41117 0.0133954 0.00167351 0.606143 0.00167351 3.05416C0.00167351 4.07054 0.371724 4.91445 1.16205 5.70645L4.91612 9.78536L2.30234 12.3824C1.48689 13.1962 1.03646 14.2762 1.03646 15.4232C1.03646 16.5752 1.48689 17.6568 2.30234 18.4706L4.87425 21.0442C3.49285 22.5512 1.2106 25.0444 1.16037 25.0963C0.413572 25.8448 0 26.8428 0 27.9027C0 28.9626 0.413572 29.9572 1.16037 30.709C1.95907 31.5044 3.07759 32 4.08058 32C4.08058 32 12.4745 31.9933 15.254 31.9933C15.8468 31.9933 16.5618 31.5613 17.1997 31.0087L30.2636 18.0353C30.9719 17.3287 31.3604 16.3876 31.3604 15.3863C31.3604 14.385 30.9736 13.444 30.2586 12.7324ZM10.7113 19.5004C11.4933 19.5004 12.1312 20.1383 12.1312 20.9203C12.1312 21.7056 11.4933 22.3402 10.7113 22.3402C9.92935 22.3402 9.28972 21.7056 9.28972 20.9203C9.28972 20.1383 9.92935 19.5004 10.7113 19.5004ZM3.05917 27.1023L6.81994 23.0602C7.05771 23.2896 7.40265 23.6128 7.55837 23.7702C8.43075 24.6459 9.60619 25.1633 10.7113 25.1633C13.0371 25.1633 14.9309 23.2662 14.9309 20.932C14.9309 18.5996 13.0371 16.7041 10.7113 16.7041C9.53754 16.7041 8.40563 17.2014 7.6086 18.0621L6.59891 19.1638L4.10402 16.6656C3.77081 16.3357 3.58495 15.8903 3.58495 15.4165C3.58495 14.9459 3.76913 14.5006 4.10402 14.1673L6.61901 11.6557C6.89696 11.9638 7.32897 12.441 7.51149 12.6503C8.33196 13.5863 9.49903 14.1188 10.7096 14.1188C13.0354 14.1188 14.9292 12.2217 14.9292 9.89755C14.9292 7.56842 13.0003 5.67799 10.6276 5.67799C9.56601 5.67799 8.13939 6.37455 7.43613 7.23186L6.90198 7.76767C6.90198 7.76767 3.7842 4.35686 2.69582 3.26681C2.50158 3.07425 2.61713 2.53174 3.16634 2.53174C3.25341 2.53174 15.2306 2.52504 15.3696 2.52504L28.2694 15.1033C28.482 15.3193 28.5172 15.3679 28.5172 15.5638C28.5172 15.7463 28.4787 15.7932 28.2426 16.0276L15.6894 29.0999C15.5521 29.2372 15.1201 29.4465 14.7601 29.4465H3.9349C3.19648 29.4465 2.60038 28.904 2.60038 28.1187C2.60038 27.7269 2.84987 27.3116 3.05917 27.1023ZM9.28972 9.89252C9.28972 9.10722 9.92935 8.47261 10.7113 8.47261C11.4933 8.47261 12.1312 9.10722 12.1312 9.89252C12.1312 10.6745 11.4933 11.3124 10.7113 11.3124C9.92935 11.3124 9.28972 10.6745 9.28972 9.89252Z"/></svg>',
);

type PresetRow = [id: string, name: string, url: string, site: string, description: string];

/** Services that sign the person in themselves, most widely used first. */
const SIGN_IN_PRESETS: PresetRow[] = [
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
    "inbox-zero",
    "Inbox Zero",
    "https://www.getinboxzero.com/mcp",
    "https://getinboxzero.com",
    "Manage email rules and inbox cleanup",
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
  ...SIGN_IN_PRESETS.map(([id, name, url, site, description]) => ({
    id,
    name,
    description,
    site,
    url,
    signIn: true,
  })),
  {
    id: "devopness",
    name: "Devopness",
    description: "Manage servers and apps on AWS, Azure, Google Cloud, Hetzner",
    logo: DEVOPNESS_LOGO,
    site: "https://devopness.com",
    url: "https://mcp.devopness.com/mcp",
    signIn: true,
  },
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

const presetSiteByEndpoint = new Map<string, string>();
for (const preset of MCP_SOURCE_PRESETS) {
  if (!preset.site) continue;
  for (const candidate of [preset.url, preset.defaultUrl]) {
    const key = candidate ? normalizedPresetUrl(candidate) : null;
    if (key && !presetSiteByEndpoint.has(key)) presetSiteByEndpoint.set(key, preset.site);
  }
}

/** Homepage URL for a known MCP preset endpoint, so icons fall back to the brand's favicon. */
export function mcpPresetSite(endpoint?: string | null): string | undefined {
  if (!endpoint) return undefined;
  const key = normalizedPresetUrl(endpoint);
  return key ? presetSiteByEndpoint.get(key) : undefined;
}
