import { createHash, randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { TransactionalEmail } from "@rakazo/adapter-kit";
import type { PluginRepoFetcher } from "@rakazo/adapters";
import {
  assertNoMcpEndpointCredential,
  fetchAnonymousGitHubRepo,
  NotRemoteMcpServerError,
  parsePluginSource,
  pluginDisplayName,
  previewPluginInstall,
  readRemoteMcpDetails,
  truncateListingDescription,
} from "@rakazo/adapters";
import {
  emailLocale,
  integrationClaimConfirmEmail,
  pluginSubmissionAdminEmail,
  pluginSubmissionReceivedEmail,
  pluginSubmissionReviewedEmail,
} from "@rakazo/auth";
import type {
  ApprovedPluginAction,
  ApprovedPluginListing,
  IntegrationClaim,
  PluginMarketplaceEntry,
  PluginSubmission,
  PluginSubmissionCounts,
  PluginSubmissionReview,
  PluginSubmissionStatus,
} from "@rakazo/contracts";
import {
  APPROVED_PLUGINS_PATH,
  ApprovedPluginActionSchema,
  INTEGRATION_CLAIM_CONFIRM_PATH,
  INTEGRATION_CLAIMS_PATH,
  INTEGRATIONS_DIRECTORY_URL,
  IntegrationClaimInputSchema,
  integrationPageUrl,
  McpRemoteEndpointSchema,
  PLUGIN_SUBMISSION_PREVIEW_PATH,
  PLUGIN_SUBMISSIONS_PATH,
  PluginCategorySchema,
  PluginSubmissionInputSchema,
  PluginSubmissionPreviewInputSchema,
  PluginSubmissionPreviewSchema,
  pluginShareImagePath,
  pluginSharePath,
} from "@rakazo/contracts";
import { ClientError, deadlineSignal, pluginCategory } from "@rakazo/core";
import { hostSite, isPublicSuffix } from "@rakazo/core/egress";
import type { PluginSubmission as PluginSubmissionRow, Prisma, PrismaClient } from "@rakazo/db";
import { readJsonColumn } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Context } from "hono";
import { Hono } from "hono";
import { adminRecipients } from "../auth/admins.js";
import { readBoundedBody } from "../http/http-body.js";
import { throttleKey, windowCounter } from "../http/window-counter.js";
import type { RouterDeps } from "../router.js";
import { assertMcpRemoteEndpoint } from "./mcp-servers.js";
import { rethrowUnlessPluginSourceFailed } from "./plugin-installs.js";
import { pluginShareBadges, renderPluginShareImage } from "./plugin-share-image.js";

const PLUGIN_REGISTRY = "Rakazo";
const MAX_BODY_BYTES = 32 * 1024;
const HOUR_MS = 60 * 60_000;
const EMAIL_WINDOW_MS = 24 * HOUR_MS;
const SUBMISSIONS_PER_IP_PER_HOUR = 10;
// Anyone can type any address, so one inbox gets at most a few confirmations a day.
const CONFIRMATIONS_PER_EMAIL_PER_DAY = 3;
// Submissions are public and each one mails every admin, so one operator inbox gets a bounded
// number of review notices a day. Past it the submission is still queued for review; only the
// mail is skipped, which keeps a flood from burying the operator's inbox.
const ADMIN_NOTICES_PER_EMAIL_PER_DAY = 20;
const CLAIM_LINK_MS = 24 * HOUR_MS;
// Previews spend the server's anonymous GitHub quota (60 calls an hour, a few per preview), so
// they share a cap that leaves room for installs on deployments without a GitHub token.
const PREVIEWS_PER_HOUR = 15;

/** These endpoints accept public requests and read no cookies. */
export function isPublicPluginSubmissionPath(path: string): boolean {
  return path === PLUGIN_SUBMISSIONS_PATH || path === PLUGIN_SUBMISSION_PREVIEW_PATH;
}

type EmailDeps = Pick<RouterDeps, "email" | "onEmailError">;
type SourceRef = ReturnType<typeof parsePluginSource>;

// The provider tracks the send, so shutdown drains it; requests do not wait on delivery.
function sendLater({ email, onEmailError }: EmailDeps, message: Promise<TransactionalEmail>) {
  if (email) void message.then((built) => email.send(built)).catch((e) => onEmailError?.(e));
}

function sourceString(ref: SourceRef, pin: string | undefined): string {
  return ref.gitUrl + (pin ? `@${pin}` : "") + (ref.subdir ? `#${ref.subdir}` : "");
}

function browseUrl(source: string): string {
  const ref = parsePluginSource(source);
  return ref.ref || ref.subdir
    ? `${ref.gitUrl}/tree/${ref.ref ?? "HEAD"}${ref.subdir ? `/${ref.subdir}` : ""}`
    : ref.gitUrl;
}

function parseSubmissionSource(source: string): SourceRef {
  const ref = parsePluginSource(source);
  if (new URL(ref.gitUrl).hostname !== "github.com") {
    throw new ClientError("BAD_REQUEST", "Use a public GitHub repository");
  }
  return ref;
}

/** A submitted URL is a GitHub repository holding a plugin, or else a remote MCP server. */
function isRepositoryUrl(source: string): boolean {
  return new URL(source).hostname === "github.com";
}

function parseSubmissionEndpoint(source: string): string {
  const endpoint = McpRemoteEndpointSchema.safeParse(source);
  if (!endpoint.success || !endpoint.data.startsWith("https://")) {
    throw new ClientError("BAD_REQUEST", "Use a GitHub repository or an https MCP server URL");
  }
  // A submission is stored and mailed to admins, so a key in the URL must never reach either.
  assertNoMcpEndpointCredential(endpoint.data);
  return endpoint.data;
}

/**
 * An approved MCP server has no repository, so it installs as a plugin made from its listing,
 * under a source of its own that pins the listing's content like a commit pins a repository's.
 */
const LISTED_SERVER_SOURCE = "https://rakazo.com/mcp/";

function listedServerPlugin(
  row: Pick<PluginSubmissionRow, "name" | "description" | "website">,
  endpoint: string,
) {
  const name = pluginSlug(row.name);
  const files = [
    {
      path: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        description: row.description,
        ...(row.website && { homepage: row.website }),
      }),
    },
    {
      path: "mcp.json",
      content: JSON.stringify({ mcpServers: { [name]: { type: "http", url: endpoint } } }),
    },
  ];
  const listing = [row.name, row.description, row.website, endpoint];
  const resolvedSha = createHash("sha1").update(JSON.stringify(listing)).digest("hex");
  return { files, resolvedSha };
}

/** Serves approved MCP servers' listings to plugin previews and installs; repositories pass through. */
export function withListedServers(
  prisma: PrismaClient,
  fetcher: PluginRepoFetcher,
): PluginRepoFetcher {
  return async (ref, signal, options) => {
    if (!ref.gitUrl.startsWith(LISTED_SERVER_SOURCE)) {
      return options ? fetcher(ref, signal, options) : fetcher(ref, signal);
    }
    const row = await prisma.pluginSubmission.findFirst({
      where: {
        id: ref.gitUrl.slice(LISTED_SERVER_SOURCE.length),
        status: "approved",
        endpoint: { not: null },
      },
    });
    if (!row) throw new Error("Listed MCP server not found");
    return listedServerPlugin(row, row.endpoint!);
  };
}

function pluginSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** A claimant who reads mail at the website's domain speaks for the app. */
function emailMatchesWebsite(email: string, website: string): boolean {
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  const hostname = new URL(website).hostname.toLowerCase();
  if (isPublicSuffix(domain) || isPublicSuffix(hostname) || hostSite(domain) !== hostSite(hostname))
    return false;
  const host = hostname.replace(/^www\./, "");
  return domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`);
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const submissionRelations = {
  integrationClaim: { select: { claim: true, status: true } },
  relatedPlugins: { select: { source: true }, distinct: ["source"] },
} satisfies Prisma.PluginSubmissionInclude;

type SubmissionRelations = Prisma.PluginSubmissionGetPayload<{
  include: typeof submissionRelations;
}>;

function pluginSubmissionDto(
  row: PluginSubmissionRow & Partial<SubmissionRelations>,
): PluginSubmission {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    category: row.category ? PluginCategorySchema.parse(row.category) : undefined,
    website: row.website,
    logo: row.logo,
    claim: row.claim,
    relatedClaim: row.integrationClaim?.claim
      ? {
          slug: row.integrationClaim.claim,
          status: row.integrationClaim.status as NonNullable<
            PluginSubmission["relatedClaim"]
          >["status"],
        }
      : null,
    relatedPlugins: row.relatedPlugins?.flatMap(({ source }) =>
      source ? [browseUrl(source)] : [],
    ),
    source: row.source ? browseUrl(row.source) : row.endpoint,
    description: row.description,
    testing: row.testing,
    status: row.status as PluginSubmissionStatus,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
  };
}

type Issue = { field: string; message: string };

const issuesOf = (error: { issues: Array<{ path: PropertyKey[]; message: string }> }): Issue[] =>
  error.issues.map((issue) => ({
    field: issue.path.map(String).join("."),
    message: issue.message,
  }));

/** A plugin is matched to its pending resubmissions by repository, a claim by page. */
function submissionData(body: unknown) {
  if (body && typeof body === "object" && "claim" in body) {
    const parsed = IntegrationClaimInputSchema.safeParse(body);
    if (!parsed.success) return { issues: issuesOf(parsed.error) };
    const input = parsed.data;
    if (!emailMatchesWebsite(input.email, input.website)) {
      return { issues: [{ field: "email", message: "Use an email at your website's domain" }] };
    }
    return {
      match: { claim: input.claim },
      // A claim only links the page to the owner's site; the page keeps the catalog's words.
      data: { ...input, description: "", logo: null, source: null, testing: null },
    };
  }
  const parsed = PluginSubmissionInputSchema.safeParse(body);
  if (!parsed.success) return { issues: issuesOf(parsed.error) };
  const { tested: _tested, claimPage, claimPageName, ...input } = parsed.data;
  let requestedClaim: { claim: string; name: string; website: string } | undefined;
  if (claimPage) {
    if (!input.website) {
      return { issues: [{ field: "website", message: "Enter your website to claim the page" }] };
    }
    if (!emailMatchesWebsite(input.email, input.website)) {
      return { issues: [{ field: "email", message: "Use an email at your website's domain" }] };
    }
    requestedClaim = {
      claim: claimPage,
      name: claimPageName ?? input.name,
      website: input.website,
    };
  }
  try {
    const listing = {
      ...input,
      category: input.category ?? null,
      website: input.website ?? null,
      logo: input.logo ?? null,
      testing: input.testing || null,
      claim: null,
    };
    if (!isRepositoryUrl(input.source)) {
      const endpoint = parseSubmissionEndpoint(input.source);
      return {
        match: { endpoint },
        data: { ...listing, source: null, endpoint },
        requestedClaim,
      };
    }
    const ref = parseSubmissionSource(input.source);
    const source = sourceString(ref, ref.ref);
    return { match: { source }, data: { ...listing, source }, requestedClaim };
  } catch (error) {
    return { issues: [{ field: "source", message: (error as Error).message }] };
  }
}

type SubmissionDb = Pick<Prisma.TransactionClient, "pluginSubmission">;

async function saveSubmission(
  db: SubmissionDb,
  match: Prisma.PluginSubmissionWhereInput,
  data: Prisma.PluginSubmissionUncheckedCreateInput,
  waiting: string[],
) {
  // The same author resubmitting while it waits updates theirs; anyone else's is kept apart.
  const pending = await db.pluginSubmission.findFirst({
    where: { ...match, email: data.email, status: { in: waiting } },
    select: { id: true },
  });
  if (pending) {
    // A submission reviewed since the lookup keeps what the admin saw.
    const changed = await db.pluginSubmission.updateMany({
      where: { id: pending.id, status: { in: waiting } },
      data,
    });
    if (changed.count > 0) {
      return {
        row: await db.pluginSubmission.findUniqueOrThrow({ where: { id: pending.id } }),
        updated: true,
      };
    }
  }
  return { row: await db.pluginSubmission.create({ data }), updated: false };
}

async function saveClaim(
  db: SubmissionDb,
  input: { claim: string; email: string; name: string; website: string | null },
  waiting: string[],
) {
  const token = randomBytes(32).toString("base64url");
  const saved = await saveSubmission(
    db,
    { claim: input.claim },
    {
      ...input,
      source: null,
      description: "",
      logo: null,
      testing: null,
      status: "unconfirmed",
      confirmToken: hashToken(token),
      confirmExpiresAt: new Date(Date.now() + CLAIM_LINK_MS),
    },
    waiting,
  );
  return { ...saved, token };
}

/** A plugin already linked through its submitter's confirmation keeps that claim when edited. */
async function confirmedLinkedClaim(
  db: SubmissionDb,
  match: Prisma.PluginSubmissionWhereInput,
  input: { claim: string; email: string; website: string | null },
) {
  const plugin = await db.pluginSubmission.findFirst({
    where: { ...match, email: input.email, status: "pending" },
    select: { integrationClaim: true },
  });
  const linked = plugin?.integrationClaim;
  return linked &&
    linked.claim === input.claim &&
    linked.email === input.email &&
    linked.website === input.website &&
    (linked.status === "pending" || linked.status === "approved")
    ? linked
    : null;
}

export function pluginSubmissionRoutes(
  deps: EmailDeps & {
    prisma: PrismaClient;
    env: { adminEmails: readonly string[]; webOrigin: string; pluginShareCardsUrl?: string };
    clientIp: (c: Context) => string | undefined;
  },
) {
  const app = new Hono();
  const submissions = windowCounter(HOUR_MS);
  const previews = windowCounter(HOUR_MS);
  const confirmations = windowCounter(EMAIL_WINDOW_MS);
  const receipts = windowCounter(EMAIL_WINDOW_MS);
  const adminNotices = windowCounter(EMAIL_WINDOW_MS);
  const notifyAdmins = async (row: PluginSubmissionRow) => {
    const reviewUrl = new URL("/admin/plugins", deps.env.webOrigin).href;
    for (const admin of await adminRecipients(deps.prisma, deps.env.adminEmails)) {
      if (adminNotices(admin.trim().toLowerCase()) > ADMIN_NOTICES_PER_EMAIL_PER_DAY) continue;
      sendLater(deps, pluginSubmissionAdminEmail(admin, row, reviewUrl));
    }
  };

  app.post(PLUGIN_SUBMISSION_PREVIEW_PATH, async (c) => {
    const tooMany = () =>
      c.json({ error: "Too many previews. Try again later." }, 429, {
        "retry-after": String(HOUR_MS / 1000),
      });
    if (previews(throttleKey(deps.clientIp(c))) > SUBMISSIONS_PER_IP_PER_HOUR) return tooMany();
    const text = await readBoundedBody(c.req.raw, 4 * 1024);
    if (text === null) return c.json({ error: "Request is too large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "Send the repository URL as JSON" }, 400);
    }
    const input = PluginSubmissionPreviewInputSchema.safeParse(body);
    if (!input.success) {
      return c.json({ error: "Enter a GitHub repository or MCP server URL" }, 400);
    }
    const signal = c.req.raw.signal;
    if (!isRepositoryUrl(input.data.source)) {
      let endpoint: string;
      try {
        endpoint = parseSubmissionEndpoint(input.data.source);
      } catch (error) {
        return c.json({ error: (error as Error).message }, 400);
      }
      try {
        const details = await readRemoteMcpDetails(endpoint, {
          signal: deadlineSignal(8_000, signal),
        });
        const { shape } = PluginSubmissionPreviewSchema;
        return c.json(
          PluginSubmissionPreviewSchema.parse({
            name:
              shape.name.safeParse(details.name?.slice(0, 80)).data ?? new URL(endpoint).hostname,
            description:
              shape.description.safeParse(details.description?.slice(0, 2000)).data ?? null,
            website: shape.website.safeParse(details.website).data ?? null,
            logo: shape.logo.safeParse(details.logo).data ?? null,
          }),
        );
      } catch (error) {
        if (signal.aborted) throw error;
        return c.json(
          {
            error:
              error instanceof NotRemoteMcpServerError
                ? error.message
                : "Could not load details from this URL",
          },
          400,
        );
      }
    }
    try {
      parseSubmissionSource(input.data.source);
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
    if (previews("all") > PREVIEWS_PER_HOUR) return tooMany();
    try {
      const plugin = await previewPluginInstall({
        source: input.data.source,
        signal: deadlineSignal(8_000, signal),
        fetcher: fetchAnonymousGitHubRepo,
      });
      const website = PluginSubmissionPreviewSchema.shape.website.safeParse(plugin.homepage);
      return c.json(
        PluginSubmissionPreviewSchema.parse({
          name: pluginDisplayName(plugin.name),
          description: plugin.description.trim().slice(0, 2000) || null,
          website: website.success ? website.data : null,
        }),
      );
    } catch (error) {
      rethrowUnlessPluginSourceFailed(error, signal);
      return c.json({ error: "Could not load plugin details from this repository" }, 400);
    }
  });

  app.post(PLUGIN_SUBMISSIONS_PATH, async (c) => {
    if (submissions(throttleKey(deps.clientIp(c))) > SUBMISSIONS_PER_IP_PER_HOUR) {
      return c.json({ error: "Too many submissions. Try again later." }, 429, {
        "retry-after": String(HOUR_MS / 1000),
      });
    }
    const text = await readBoundedBody(c.req.raw, MAX_BODY_BYTES);
    if (text === null) return c.json({ error: "Submission is too large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "Send the submission as JSON" }, 400);
    }
    const submission = submissionData(body);
    if (submission.issues) {
      return c.json({ error: "Invalid submission", issues: submission.issues }, 400);
    }
    const email = submission.data.email.toLowerCase();
    const data = { ...submission.data, email };
    const requestedClaim = submission.requestedClaim && { ...submission.requestedClaim, email };
    const kept =
      requestedClaim && (await confirmedLinkedClaim(deps.prisma, submission.match, requestedClaim));
    const confirming = Boolean(data.claim || (requestedClaim && !kept));
    const canSendEmail =
      (confirming ? confirmations : receipts)(email) <= CONFIRMATIONS_PER_EMAIL_PER_DAY;
    if (confirming && !canSendEmail) {
      return c.json({ error: "Too many confirmation emails. Try again later." }, 429, {
        "retry-after": String(EMAIL_WINDOW_MS / 1000),
      });
    }
    const plugin = (db: SubmissionDb, pageSubmissionId?: string) =>
      saveSubmission(
        db,
        submission.match,
        { ...data, pageSubmissionId: pageSubmissionId ?? null },
        ["pending"],
      );
    const result = data.claim
      ? {
          claim: await saveClaim(deps.prisma, { ...data, claim: data.claim }, [
            "unconfirmed",
            "pending",
          ]),
        }
      : requestedClaim
        ? await deps.prisma.$transaction(async (tx) => {
            // A plugin links only to a claim its own submitter confirms, never to an earlier one.
            const claim = kept
              ? { row: kept, updated: true, token: null }
              : await saveClaim(tx, requestedClaim, ["unconfirmed"]);
            return { claim, plugin: await plugin(tx, claim.row.id) };
          })
        : { plugin: await plugin(deps.prisma) };
    const { row, updated } = result.plugin ?? result.claim!;
    if (canSendEmail) {
      const locale = emailLocale(null, c.req.raw.headers);
      if (result.claim?.token) {
        const url = new URL(INTEGRATION_CLAIM_CONFIRM_PATH, deps.env.webOrigin);
        url.searchParams.set("token", result.claim.token);
        sendLater(deps, integrationClaimConfirmEmail(email, url.href, locale));
      } else if (result.plugin) {
        sendLater(deps, pluginSubmissionReceivedEmail(email, locale));
      }
    }
    if (result.plugin && !updated) await notifyAdmins(row);
    return c.json(
      {
        id: row.id,
        status: row.status,
        ...(result.plugin && result.claim && { claimStatus: result.claim.row.status }),
      },
      updated ? 200 : 201,
    );
  });

  // Opening the link proves the claimant reads mail at the app's domain; only then is it reviewed.
  app.get(INTEGRATION_CLAIM_CONFIRM_PATH, async (c) => {
    const token = c.req.query("token");
    const row = token
      ? await deps.prisma.pluginSubmission.findUnique({
          where: { confirmToken: hashToken(token) },
        })
      : null;
    if (!row?.claim || row.status !== "unconfirmed" || !row.confirmExpiresAt) {
      return c.text("This link was already used or is invalid.", 404);
    }
    if (row.confirmExpiresAt.getTime() < Date.now()) {
      return c.redirect(`${integrationPageUrl(row.claim)}claim/?expired`, 303);
    }
    const confirmed = await deps.prisma.pluginSubmission.updateMany({
      where: { id: row.id, status: "unconfirmed", confirmToken: row.confirmToken },
      data: { status: "pending", confirmToken: null, confirmExpiresAt: null },
    });
    if (confirmed.count > 0) await notifyAdmins(row);
    return c.redirect(`${integrationPageUrl(row.claim)}claim/?confirmed`, 303);
  });

  const cardsUrl = deps.env.pluginShareCardsUrl;
  // Only a deployment with share cards has a card for each approved plugin.
  const sharedPlugin = (id: string | undefined) =>
    cardsUrl && id
      ? deps.prisma.pluginSubmission.findFirst({
          where: { id, status: "approved", pinnedSource: { not: null } },
          select: { id: true, name: true },
        })
      : null;

  app.get(pluginShareImagePath(":id"), async (c) => {
    const plugin = await sharedPlugin(c.req.param("id"));
    if (!plugin || !cardsUrl) return c.notFound();
    const image = await renderPluginShareImage(cardsUrl, plugin.id, plugin.name);
    return c.body(new Uint8Array(image), 200, {
      "content-type": "image/jpeg",
      "cache-control": "public, max-age=86400",
    });
  });

  // Social sites read the card from this page; a person who opens it goes on to the directory.
  app.get(pluginSharePath(":id"), async (c) => {
    const plugin = await sharedPlugin(c.req.param("id"));
    if (!plugin) return c.notFound();
    const title = escapeHtml(`${plugin.name} is now on Rakazo`);
    const url = escapeHtml(new URL(pluginSharePath(plugin.id), deps.env.webOrigin).href);
    const image = escapeHtml(new URL(pluginShareImagePath(plugin.id), deps.env.webOrigin).href);
    const directory = escapeHtml(INTEGRATIONS_DIRECTORY_URL);
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
        `<meta property="og:type" content="website"><meta property="og:url" content="${url}">` +
        `<meta property="og:title" content="${title}"><meta property="og:image" content="${image}">` +
        '<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">' +
        `<meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${image}">` +
        `<meta http-equiv="refresh" content="0;url=${directory}"></head>` +
        `<body><a href="${directory}">${title}</a></body></html>`,
      200,
      { "cache-control": "public, max-age=3600" },
    );
  });

  // The marketing site reads these when it builds; a few minutes of staleness is fine.
  app.get(INTEGRATION_CLAIMS_PATH, async (c) =>
    c.json({ claims: await approvedIntegrationClaims(deps.prisma) }, 200, {
      "cache-control": "public, max-age=300",
    }),
  );

  app.get(APPROVED_PLUGINS_PATH, async (c) =>
    c.json({ plugins: await approvedPublicPluginListings(deps.prisma) }, 200, {
      "cache-control": "public, max-age=300",
    }),
  );

  return app;
}

export async function listPluginSubmissions(
  prisma: PrismaClient,
  status: PluginSubmissionStatus,
): Promise<PluginSubmission[]> {
  const rows = await prisma.pluginSubmission.findMany({
    where: { status },
    orderBy: { createdAt: status === "pending" ? "asc" : "desc" },
    take: 200,
    include: submissionRelations,
  });
  return rows.map(pluginSubmissionDto);
}

export async function countPluginSubmissions(
  prisma: PrismaClient,
): Promise<PluginSubmissionCounts> {
  const rows = await prisma.pluginSubmission.groupBy({
    by: ["status"],
    where: { status: { in: ["pending", "approved", "rejected"] } },
    _count: { _all: true },
  });
  const counts: PluginSubmissionCounts = { pending: 0, approved: 0, rejected: 0 };
  for (const row of rows) {
    if (row.status === "pending" || row.status === "approved" || row.status === "rejected") {
      counts[row.status] = row._count._all;
    }
  }
  return counts;
}

export async function reviewPluginSubmission(
  deps: EmailDeps & Pick<RouterDeps, "prisma" | "pluginRepoFetcher" | "remoteConnectors" | "env">,
  input: PluginSubmissionReview,
  signal?: AbortSignal,
): Promise<PluginSubmission> {
  const row = await deps.prisma.pluginSubmission.findUnique({ where: { id: input.id } });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Submission not found" });
  if (row.status !== "pending") throw new ORPCError("CONFLICT", { message: "Already reviewed" });
  let listing = {};
  // A claim only changes how its page reads, so there is no plugin to check.
  if (input.decision === "approve" && row.endpoint) {
    await assertMcpRemoteEndpoint(row.endpoint, deps);
    const details = await readRemoteMcpDetails(row.endpoint, {
      signal,
      resolveHostname: deps.remoteConnectors?.resolveHostname,
      includeTools: true,
    }).catch((error) => {
      if (signal?.aborted) throw error;
      throw new ClientError("BAD_REQUEST", "This URL did not answer as an MCP server");
    });
    const { resolvedSha } = listedServerPlugin(row, row.endpoint);
    listing = {
      pinnedSource: `${LISTED_SERVER_SOURCE}${row.id}@${resolvedSha}`,
      hasConnector: true,
      skillCount: 0,
      actions: details.tools ?? [],
    };
  } else if (input.decision === "approve" && row.source) {
    // Approval lists the commit that was checked, the same way the other registries pin theirs.
    const preview = await previewPluginInstall({
      source: row.source,
      signal,
      fetcher: deps.pluginRepoFetcher,
    }).catch((error) => {
      rethrowUnlessPluginSourceFailed(error, signal);
      throw new ClientError(
        "BAD_REQUEST",
        "Could not preview a supported plugin from this repository",
      );
    });
    for (const server of preview.mcpServers) await assertMcpRemoteEndpoint(server.endpoint, deps);
    if (!preview.skills.length && !preview.mcpServers.length) {
      throw new ORPCError("BAD_REQUEST", { message: "This plugin has no skills or MCP servers" });
    }
    const actions = await collectPluginActions(
      preview.skills,
      preview.mcpServers.map((server) => server.endpoint),
      deps,
      signal,
    );
    listing = {
      pinnedSource: sourceString(preview.source, preview.resolvedSha),
      hasConnector: preview.mcpServers.length > 0,
      skillCount: preview.skills.length,
      actions,
    };
  }
  const status = input.decision === "approve" ? "approved" : "rejected";
  const reason = input.decision === "reject" ? input.reason : null;
  // During the preview another admin may decide or the author may resubmit; only the reviewed
  // version is decided, once.
  const decided = await deps.prisma.pluginSubmission.updateMany({
    where: { id: row.id, status: "pending", updatedAt: row.updatedAt },
    data: { ...listing, status, reason, reviewedAt: new Date() },
  });
  if (decided.count === 0)
    throw new ORPCError("CONFLICT", { message: "Changed or already reviewed. Reload to see it." });
  const reviewed = await deps.prisma.pluginSubmission.findUniqueOrThrow({
    where: { id: row.id },
    include: { integrationClaim: submissionRelations.integrationClaim },
  });
  const shouldNotify = input.decision === "approve" || input.notify !== false;
  if (deps.email && shouldNotify) {
    try {
      const built = await decisionEmail(deps, reviewed);
      void deps.email.send(built).catch((e) => deps.onEmailError?.(e));
    } catch (error) {
      deps.onEmailError?.(error);
    }
  }
  return pluginSubmissionDto(reviewed);
}

type DecisionEmailDeps = Pick<RouterDeps, "prisma"> & {
  env: Pick<RouterDeps["env"], "webOrigin" | "pluginShareCardsUrl">;
};

/** The author's decision email; an approved plugin's also offers its card to share and site badges. */
async function decisionEmail(
  deps: DecisionEmailDeps,
  row: Prisma.PluginSubmissionGetPayload<{
    include: { integrationClaim: typeof submissionRelations.integrationClaim };
  }>,
): Promise<TransactionalEmail> {
  const approved = row.status === "approved";
  const claim = row.integrationClaim;
  const cardsUrl = deps.env.pluginShareCardsUrl;
  // A deployment's cards that fail to load leave the email without them rather than unsent.
  const badges =
    approved && row.pinnedSource && cardsUrl
      ? await bestEffort("load plugin share cards", pluginShareBadges(cardsUrl))
      : undefined;
  // The author's language (English without an account) only shapes the email.
  const author = await deps.prisma.user
    .findUnique({ where: { email: row.email }, select: { locale: true } })
    .catch(() => null);
  return pluginSubmissionReviewedEmail(
    {
      email: row.email,
      name: row.name,
      status: approved ? "approved" : "rejected",
      reason: row.reason,
      claim: row.claim !== null,
      integrationUrl:
        claim?.status === "approved" && claim.claim
          ? integrationPageUrl(claim.claim)
          : INTEGRATIONS_DIRECTORY_URL,
      share: badges
        ? {
            page: new URL(pluginSharePath(row.id), deps.env.webOrigin).href,
            image: new URL(pluginShareImagePath(row.id), deps.env.webOrigin).href,
            badges,
          }
        : undefined,
    },
    emailLocale(author?.locale),
  );
}

/** Sends an approved plugin's email again, such as after the email gains something to share. */
export async function resendPluginApprovalEmail(
  deps: DecisionEmailDeps & Pick<RouterDeps, "email">,
  id: string,
): Promise<string> {
  const row = await deps.prisma.pluginSubmission.findFirst({
    where: { id, status: "approved", pinnedSource: { not: null } },
    include: { integrationClaim: submissionRelations.integrationClaim },
  });
  if (!row) throw new ClientError("NOT_FOUND", "No approved plugin submission has that id");
  if (!deps.email) throw new ClientError("BAD_REQUEST", "This deployment sends no email");
  await deps.email.send(await decisionEmail(deps, row));
  return row.name;
}

/** Newest approval per repository and folder. */
export async function approvedPluginEntries(
  prisma: PrismaClient,
): Promise<PluginMarketplaceEntry[]> {
  const rows = await prisma.pluginSubmission.findMany({
    where: { status: "approved", pinnedSource: { not: null } },
    orderBy: { reviewedAt: "desc" },
  });
  const listed = new Set<string>();
  return rows.flatMap((row) => {
    const source = row.pinnedSource!;
    const installedSource = sourceString(parsePluginSource(source), undefined);
    if (listed.has(installedSource)) return [];
    listed.add(installedSource);
    const name = pluginSlug(row.name);
    return [
      {
        id: `${PLUGIN_REGISTRY}:${source}`,
        name,
        displayName: row.name,
        description: row.description,
        keywords: [],
        category: row.category ?? pluginCategory({ name, category: null }),
        logo: row.logo,
        homepage: row.website,
        domains: [],
        registry: PLUGIN_REGISTRY,
        source,
        installedSource,
        hasConnector: row.hasConnector,
        skillCount: row.skillCount,
      },
    ];
  });
}

const ApprovedPluginActionsSchema = ApprovedPluginActionSchema.array();
const MAX_STORED_ACTIONS = 100;
function cleanActionText(value: string, maxCodePoints: number): string {
  return [...value.replaceAll("\0", "").trim()].slice(0, maxCodePoints).join("");
}

async function collectPluginActions(
  skills: ReadonlyArray<{ name: string; description?: string }>,
  endpoints: readonly string[],
  deps: Pick<RouterDeps, "remoteConnectors">,
  signal?: AbortSignal,
): Promise<ApprovedPluginAction[]> {
  const seen = new Set<string>();
  const actions: ApprovedPluginAction[] = [];
  const add = (action: ApprovedPluginAction) => {
    const name = cleanActionText(action.name, 120);
    if (!name || seen.has(name) || actions.length >= MAX_STORED_ACTIONS) return;
    seen.add(name);
    actions.push({
      name,
      description: truncateListingDescription(action.description, 300),
      readOnly: action.readOnly,
    });
  };
  for (const skill of skills) {
    add({ name: skill.name, description: skill.description ?? "", readOnly: false });
  }
  for (const endpoint of endpoints) {
    if (actions.length >= MAX_STORED_ACTIONS) break;
    const details = await bestEffort(
      "read public MCP tools for plugin listing",
      readRemoteMcpDetails(endpoint, {
        signal,
        resolveHostname: deps.remoteConnectors?.resolveHostname,
        includeTools: true,
      }),
    );
    for (const tool of details?.tools ?? []) add(tool);
  }
  return actions;
}

/** Backfills stored skills and public MCP tools for approved plugins that do not have them yet. */
export async function refreshApprovedPluginActions(
  deps: Pick<RouterDeps, "prisma" | "pluginRepoFetcher" | "remoteConnectors">,
  signal?: AbortSignal,
): Promise<{ checked: number; updated: number; failed: number }> {
  const rows = await deps.prisma.pluginSubmission.findMany({
    where: { status: "approved", pinnedSource: { not: null } },
    orderBy: { reviewedAt: "desc" },
  });
  let checked = 0;
  let updated = 0;
  let failed = 0;
  for (const row of rows) {
    if (row.actions !== null && row.actions !== undefined) continue;
    checked += 1;
    try {
      let actions: ApprovedPluginAction[] = [];
      if (row.endpoint) {
        const details = await bestEffort(
          "read remote MCP details during actions backfill",
          readRemoteMcpDetails(row.endpoint, {
            signal,
            resolveHostname: deps.remoteConnectors?.resolveHostname,
            includeTools: true,
          }),
        );
        actions = details?.tools ?? [];
      } else if (row.pinnedSource) {
        const preview = await previewPluginInstall({
          source: row.pinnedSource,
          signal,
          fetcher: deps.pluginRepoFetcher,
        });
        actions = await collectPluginActions(
          preview.skills,
          preview.mcpServers.map((server) => server.endpoint),
          deps,
          signal,
        );
      }
      await deps.prisma.pluginSubmission.update({
        where: { id: row.id },
        data: { actions },
      });
      updated += 1;
    } catch (error) {
      getLogger().warn("failed to backfill plugin actions", {
        "plugin.submission_id": row.id,
        "error.message": error instanceof Error ? error.message : String(error),
      });
      failed += 1;
    }
  }
  return { checked, updated, failed };
}

/** The newest approved plugin per public URL slug, for the marketing site's directory. */
async function approvedPublicPluginListings(
  prisma: PrismaClient,
): Promise<ApprovedPluginListing[]> {
  const rows = await prisma.pluginSubmission.findMany({
    where: { status: "approved", pinnedSource: { not: null } },
    orderBy: { reviewedAt: "desc" },
  });
  const listedSources = new Set<string>();
  const slugs = new Set<string>();
  return rows.flatMap((row) => {
    const installedSource = sourceString(parsePluginSource(row.pinnedSource!), undefined);
    if (listedSources.has(installedSource)) return [];
    listedSources.add(installedSource);
    const slug = pluginSlug(row.name);
    if (!slug || slugs.has(slug)) return [];
    slugs.add(slug);
    const actions =
      row.actions == null
        ? []
        : readJsonColumn(
            ApprovedPluginActionsSchema,
            row.actions,
            { table: "plugin_submissions", column: "actions", id: row.id },
            { fallback: [] },
          );
    return [
      {
        slug,
        name: row.name,
        description: row.description,
        logo: row.logo,
        website: row.website,
        category: row.category ?? pluginCategory({ name: slug, category: null }),
        hasConnector: row.hasConnector,
        skillCount: row.skillCount,
        actions,
      },
    ];
  });
}

/** The newest approved claim for each integration page. */
export async function approvedIntegrationClaims(prisma: PrismaClient): Promise<IntegrationClaim[]> {
  const rows = await prisma.pluginSubmission.findMany({
    where: { status: "approved", claim: { not: null } },
    orderBy: { reviewedAt: "desc" },
    select: { claim: true, website: true },
  });
  const claimed = new Set<string>();
  return rows.flatMap((row) => {
    if (!row.claim || !row.website || claimed.has(row.claim)) return [];
    claimed.add(row.claim);
    return [{ slug: row.claim, website: row.website }];
  });
}
