import {
  EmailEmulator,
  fetchAnonymousGitHubRepo,
  parsePluginDirectory,
  parsePluginSource,
} from "@rakazo/adapters";
import { writeEmailCopyDir } from "@rakazo/auth/test-email-copy";
import {
  APPROVED_PLUGINS_PATH,
  INTEGRATION_CLAIMS_PATH,
  PLUGIN_SUBMISSION_PREVIEW_PATH,
  PLUGIN_SUBMISSIONS_PATH,
  PluginSubmissionSchema,
} from "@rakazo/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const preview = vi.hoisted(() => vi.fn());
const remoteDetails = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/adapters", async (original) => ({
  ...(await original<typeof import("@rakazo/adapters")>()),
  previewPluginInstall: preview,
  readRemoteMcpDetails: remoteDetails,
}));

const {
  approvedIntegrationClaims,
  approvedPluginEntries,
  listPluginSubmissions,
  pluginSubmissionRoutes,
  reviewPluginSubmission,
  withListedServers,
} = await import("./plugin-submissions.js");

const SHA = "a".repeat(40);
const valid = {
  email: "dev@example.test",
  name: "Acme Tickets",
  logo: "https://example.test/logo.svg",
  source: "https://github.com/acme/plugins/tree/main/tickets",
  description: "Search Acme tickets.",
  testing: "Ask a bot to find ticket 42.",
  tested: true,
};
const claim = {
  claim: "acme-tickets",
  email: "owner@acme.test",
  name: "Acme Tickets",
  website: "https://www.acme.test",
};

type Row = Record<string, unknown> & {
  id: string;
  status: string;
  source: string | null;
  claim: string | null;
};

type Status = string | { in: string[] };
const statusIs = (status: unknown, want: Status) =>
  typeof want === "string" ? status === want : want.in.includes(status as string);

function fakePrisma(users: Array<{ id: string; email: string; emailVerified: boolean }> = []) {
  const rows: Row[] = [];
  const stamp = (data: Record<string, unknown>): Record<string, unknown> => ({
    reviewedAt: null,
    reason: null,
    endpoint: null,
    ...data,
  });
  const pluginSubmission = {
    findFirst: async ({
      where,
      select,
    }: {
      where: {
        source?: string;
        endpoint?: string;
        claim?: string;
        email: string;
        status: Status;
      };
      select?: { integrationClaim?: true };
    }) => {
      const row = rows.find(
        (candidate) =>
          (where.claim
            ? candidate.claim === where.claim
            : where.endpoint
              ? candidate.endpoint === where.endpoint
              : candidate.source === where.source) &&
          candidate.email === where.email &&
          statusIs(candidate.status, where.status),
      );
      if (!row || !select?.integrationClaim) return row ?? null;
      return { integrationClaim: rows.find((claim) => claim.id === row.pageSubmissionId) ?? null };
    },
    findUnique: async ({ where }: { where: { id?: string; confirmToken?: string } }) => {
      const row = rows.find((candidate) =>
        where.confirmToken
          ? candidate.confirmToken === where.confirmToken
          : candidate.id === where.id,
      );
      return row ? { ...row } : null;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = stamp({
        status: "pending",
        ...data,
        id: `sub-${rows.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(0),
      }) as Row;
      rows.push(row);
      return row;
    },
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const row = rows.find((row) => row.id === where.id)!;
      return { ...row, integrationClaim: rows.find((claim) => claim.id === row.pageSubmissionId) };
    },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = rows.find((candidate) => candidate.id === where.id)!;
      Object.assign(row, data);
      return row;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; status?: Status; updatedAt?: Date; confirmToken?: string };
      data: Record<string, unknown>;
    }) => {
      const row = rows.find((candidate) => candidate.id === where.id);
      if (!row || (where.status && !statusIs(row.status, where.status))) return { count: 0 };
      if (where.confirmToken && where.confirmToken !== row.confirmToken) return { count: 0 };
      if (where.updatedAt && where.updatedAt !== row.updatedAt) return { count: 0 };
      Object.assign(row, data, { updatedAt: new Date() });
      return { count: 1 };
    },
    findMany: async ({
      where,
      include,
    }: {
      where: { status?: string; claim?: unknown };
      include?: unknown;
    }) =>
      rows
        .filter((row) =>
          where.claim ? row.status === where.status && row.claim : row.status === where.status,
        )
        .filter((row) => where.claim || where.status !== "approved" || row.pinnedSource)
        .toSorted((a, b) => Number(b.reviewedAt ?? 0) - Number(a.reviewedAt ?? 0))
        .map((row) =>
          include
            ? {
                ...row,
                integrationClaim: rows.find((claim) => claim.id === row.pageSubmissionId),
                relatedPlugins: rows.filter((plugin) => plugin.pageSubmissionId === row.id),
              }
            : row,
        ),
  };
  const user = {
    findMany: async () => [],
    findUnique: async ({ where }: { where: { id: string } }) =>
      users.find((candidate) => candidate.id === where.id) ?? null,
  };
  return {
    rows,
    prisma: {
      pluginSubmission,
      user,
      $transaction: (work: (db: { pluginSubmission: typeof pluginSubmission }) => unknown) =>
        work({ pluginSubmission }),
    } as never,
  };
}

function routes(
  prisma: never,
  email = new EmailEmulator(),
  clientIp: () => string = () => "203.0.113.7",
) {
  const app = pluginSubmissionRoutes({
    prisma,
    email,
    env: { adminEmails: ["admin@example.test"], webOrigin: "https://app.example.test" },
    clientIp,
    onEmailError: (error) => {
      throw error;
    },
  });
  const submit = (body: unknown, path = PLUGIN_SUBMISSIONS_PATH) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const open = (url: string) => app.request(url.replace("https://app.example.test", ""));
  const claims = async () =>
    (await (await app.request(INTEGRATION_CLAIMS_PATH)).json()) as { claims: unknown[] };
  const approved = async () =>
    (await (await app.request(APPROVED_PLUGINS_PATH)).json()) as {
      plugins: Array<Record<string, unknown>>;
    };
  return { submit, claims, approved, open, email };
}

// A returned function would run as the test's cleanup, so the mock itself must not be returned.
beforeEach(() => {
  preview.mockReset();
  remoteDetails.mockReset();
});

describe("public plugin submissions", () => {
  it("previews only listing metadata using the anonymous repository fetcher", async () => {
    preview.mockResolvedValue({
      name: "acme-tickets",
      description: "Search Acme tickets.",
      homepage: "https://acme.test",
      mcpServers: [{ headers: { "x-example": "example" } }],
    });
    const { prisma, rows } = fakePrisma();
    const { submit } = routes(prisma);
    const response = await submit({ source: valid.source }, PLUGIN_SUBMISSION_PREVIEW_PATH);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      name: "Acme Tickets",
      description: "Search Acme tickets.",
      website: "https://acme.test",
    });
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({ fetcher: fetchAnonymousGitHubRepo }),
    );
    expect(rows).toHaveLength(0);
  });

  it("caps previews across addresses so installs keep anonymous GitHub quota", async () => {
    preview.mockResolvedValue({ name: "acme-tickets", description: "", homepage: null });
    let nextIp = 1;
    const { submit } = routes(
      fakePrisma().prisma,
      new EmailEmulator(),
      () => `198.51.100.${nextIp++}`,
    );
    for (let index = 0; index < 20; index++) {
      await submit({ source: "https://example.test/acme/plugin" }, PLUGIN_SUBMISSION_PREVIEW_PATH);
    }
    const statuses = [];
    for (let index = 0; index < 16; index++) {
      statuses.push(
        (await submit({ source: valid.source }, PLUGIN_SUBMISSION_PREVIEW_PATH)).status,
      );
    }
    expect(statuses.slice(0, 15).every((status) => status === 200)).toBe(true);
    expect(statuses[15]).toBe(429);
  });

  it("does not fetch an MCP server URL that carries credentials for a public preview", async () => {
    const { prisma } = fakePrisma();
    const response = await routes(prisma).submit(
      { source: "https://user:secret@mcp.example.test/mcp" },
      PLUGIN_SUBMISSION_PREVIEW_PATH,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Use a GitHub repository or an https MCP server URL",
    });
    expect(preview).not.toHaveBeenCalled();
  });

  it("refuses an MCP server URL with a credential in its query before reading or storing it", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit, email } = routes(prisma);
    const source = "https://mcp.example.test/mcp?api_key=sk-test-123";
    const message = "Put api_key in a header instead of the server URL";
    const previewed = await submit({ source }, PLUGIN_SUBMISSION_PREVIEW_PATH);
    expect(previewed.status).toBe(400);
    expect(await previewed.json()).toEqual({ error: message });
    expect(remoteDetails).not.toHaveBeenCalled();

    const submitted = await submit({ ...valid, source });
    expect(submitted.status).toBe(400);
    expect(await submitted.json()).toEqual({
      error: "Invalid submission",
      issues: [{ field: "source", message }],
    });
    expect(rows).toHaveLength(0);
    expect(email.sent).toHaveLength(0);

    remoteDetails.mockResolvedValue({ name: "Acme Tickets" });
    const clean = await submit(
      { source: "https://mcp.example.test/mcp" },
      PLUGIN_SUBMISSION_PREVIEW_PATH,
    );
    expect(clean.status).toBe(200);
    expect(remoteDetails).toHaveBeenCalledWith("https://mcp.example.test/mcp", expect.anything());
  });

  it("accepts a plugin without reviewer notes, a logo or a testing declaration", async () => {
    const { rows, prisma } = fakePrisma();
    const { testing: _notes, logo: _logo, tested: _tested, ...input } = valid;
    expect((await routes(prisma).submit(input)).status).toBe(201);
    expect(rows[0]).toMatchObject({ testing: null, logo: null });
  });

  it("stores an MCP server URL as the submission's endpoint", async () => {
    const { rows, prisma } = fakePrisma();
    expect((await routes(prisma).submit({ ...valid, source: "mcp.acme.test/mcp" })).status).toBe(
      201,
    );
    expect(rows[0]).toMatchObject({ source: null, endpoint: "https://mcp.acme.test/mcp" });
  });

  it("installs an approved MCP server listing as a plugin with one connector", async () => {
    const listing = {
      id: "sub-1",
      name: "Acme Tickets",
      description: "Track tickets.",
      website: "https://acme.test/",
      endpoint: "https://mcp.acme.test/mcp",
    };
    const prisma = { pluginSubmission: { findFirst: async () => listing } };
    const fetch = withListedServers(prisma as never, fetchAnonymousGitHubRepo);
    const repo = await fetch(parsePluginSource("https://rakazo.com/mcp/sub-1"));
    const plugin = parsePluginDirectory({ ...repo, fallbackName: "sub-1" });
    expect(plugin.skills).toEqual([]);
    expect(plugin.mcpServers).toEqual([
      expect.objectContaining({ transport: "streamable_http", endpoint: listing.endpoint }),
    ]);
  });

  it("stores the repository, branch and folder and emails the submitter and admins", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit, email } = routes(prisma);
    const response = await submit(valid);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "sub-1", status: "pending" });
    expect(rows[0]).toMatchObject({
      source: "https://github.com/acme/plugins@main#tickets",
      website: null,
    });
    await vi.waitFor(() => expect(email.sent).toHaveLength(2));
    const submitter = email.sent.find((message) => message.to === valid.email)!;
    // Anyone can type any address, so the confirmation repeats nothing they wrote.
    expect(submitter.text).not.toContain(valid.name);
    const admin = email.sent.find((message) => message.to === "admin@example.test")!;
    expect(admin.subject).toContain(valid.name);
    expect(admin.text).toContain("https://app.example.test/admin/plugins");
  });

  it("updates a pending submission for the same repository instead of queueing it twice", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit, email } = routes(prisma);
    await submit({ ...valid, category: "code" });
    const again = await submit({ ...valid, description: "Better words." });
    expect(again.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ description: "Better words.", category: null });
    // Admins hear about the first one only.
    await vi.waitFor(() => expect(email.sent).toHaveLength(3));
    expect(email.sent.filter((message) => message.to === "admin@example.test")).toHaveLength(1);
  });

  it("never lets someone else replace a pending submission", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit } = routes(prisma);
    await submit(valid);
    const other = await submit({ ...valid, email: "someone@example.test", description: "Mine." });
    expect(other.status).toBe(201);
    expect(rows.map((row) => [row.email, row.description])).toEqual([
      [valid.email, valid.description],
      ["someone@example.test", "Mine."],
    ]);
  });

  it.each([
    [
      "an MCP URL with credentials",
      { source: "https://user:secret@mcp.example.test/mcp" },
      "source",
    ],
    ["an http logo", { logo: "http://example.test/logo.svg" }, "logo"],
    ["an untested plugin", { tested: false }, "tested"],
    ["a missing email", { email: "" }, "email"],
  ])("rejects %s and names the field", async (_name, change, field) => {
    const { rows, prisma } = fakePrisma();
    const response = await routes(prisma).submit({ ...valid, ...change });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { issues: Array<{ field: string }> };
    expect(body.issues.map((issue) => issue.field)).toContain(field);
    expect(rows).toHaveLength(0);
  });

  it("limits submissions per address", async () => {
    const { prisma } = fakePrisma();
    const { submit } = routes(prisma, new EmailEmulator());
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push(
        (await submit({ ...valid, source: `https://github.com/acme/plugin-${i}` })).status,
      );
    }
    expect(statuses.slice(0, 10).every((status) => status === 201)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("stops mailing an admin inbox once a day's notices are spent", async () => {
    const { rows, prisma } = fakePrisma();
    let nextIp = 0;
    const { submit, email } = routes(prisma, new EmailEmulator(), () => `198.51.100.${nextIp++}`);
    // Distinct addresses and repositories: neither the per-IP window nor the per-sender
    // confirmation window is what bounds the operator's mailbox here.
    for (let index = 0; index < 22; index++) {
      const response = await submit({
        ...valid,
        email: `person-${index}@example.test`,
        source: `https://github.com/acme/plugin-${index}`,
      });
      expect(response.status).toBe(201);
    }
    expect(rows).toHaveLength(22);
    await vi.waitFor(() =>
      expect(email.sent.filter((message) => message.to === "admin@example.test")).toHaveLength(20),
    );
  });
});

describe("reviewing submissions", () => {
  async function submitted(category?: string) {
    const { rows, prisma } = fakePrisma();
    await routes(prisma).submit({ ...valid, category });
    const email = new EmailEmulator();
    const deps = {
      prisma,
      email,
      onEmailError: (error: unknown) => {
        throw error;
      },
      env: {} as never,
    };
    return { rows, prisma, email, deps };
  }

  it("rejects with a reason the submitter is emailed", async () => {
    const { deps, email } = await submitted();
    const result = await reviewPluginSubmission(deps, {
      id: "sub-1",
      decision: "reject",
      reason: "The MCP server returned errors.",
    });
    expect(result).toMatchObject({
      status: "rejected",
      reason: "The MCP server returned errors.",
      // Admins open the branch and folder that was submitted.
      source: "https://github.com/acme/plugins/tree/main/tickets",
    });
    await vi.waitFor(() => expect(email.sent).toHaveLength(1));
    expect(email.sent[0]!.text).toContain("The MCP server returned errors.");
    expect(preview).not.toHaveBeenCalled();
  });

  it("rejects silently without emailing the submitter when notify is false", async () => {
    const { deps, email } = await submitted();
    const result = await reviewPluginSubmission(deps, {
      id: "sub-1",
      decision: "reject",
      reason: "Duplicate of approved submission",
      notify: false,
    });
    expect(result).toMatchObject({
      status: "rejected",
      reason: "Duplicate of approved submission",
    });
    expect(email.sent).toHaveLength(0);
  });

  it("approves the previewed commit and lists it in the marketplace", async () => {
    const { deps, prisma } = await submitted();
    preview.mockResolvedValue({
      source: { gitUrl: "https://github.com/acme/plugins", subdir: "tickets" },
      resolvedSha: SHA,
      mcpServers: [],
      skills: [{ name: "a" }, { name: "b" }],
      skipped: [],
    });
    await reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" });
    expect(await approvedPluginEntries(prisma)).toEqual([
      expect.objectContaining({
        name: "acme-tickets",
        displayName: "Acme Tickets",
        registry: "Rakazo",
        source: `https://github.com/acme/plugins@${SHA}#tickets`,
        installedSource: "https://github.com/acme/plugins#tickets",
        hasConnector: false,
        skillCount: 2,
      }),
    ]);
  });

  it("publishes approved plugins by slug without exposing submitter emails", async () => {
    const { deps, prisma, rows } = await submitted("code");
    preview.mockResolvedValue({
      source: { gitUrl: "https://github.com/acme/plugins", subdir: "tickets" },
      resolvedSha: SHA,
      mcpServers: [],
      skills: [{ name: "a", description: "Search tickets" }],
      skipped: [],
    });
    await reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" });
    expect(await approvedPluginEntries(prisma)).toMatchObject([{ category: "code" }]);
    rows.push(
      {
        ...rows[0]!,
        id: "sub-older",
        pinnedSource: `https://github.com/acme/old@${SHA}`,
        reviewedAt: new Date(1),
      },
      {
        ...rows[0]!,
        id: "claim-1",
        claim: "acme-tickets",
        pinnedSource: null,
        source: null,
      },
    );
    const body = await routes(prisma).approved();
    expect(body.plugins).toEqual([
      {
        slug: "acme-tickets",
        name: "Acme Tickets",
        description: valid.description,
        logo: valid.logo,
        website: null,
        category: "code",
        hasConnector: false,
        skillCount: 1,
        actions: [{ name: "a", description: "Search tickets", readOnly: false }],
      },
    ]);
    expect(JSON.stringify(body)).not.toContain(valid.email);
  });

  it.each([
    ["approved", "https://rakazo.com/integrations/acme-tickets/"],
    ["pending", "https://rakazo.com/integrations/"],
  ])(
    "links to the right integration destination when the linked claim is %s",
    async (status, url) => {
      vi.stubEnv("EMAIL_COPY_DIR", writeEmailCopyDir({ "plugin-approved": true }));
      const { deps, email, prisma, rows } = await submitted();
      await routes(prisma).submit(claim);
      rows[1]!.status = "pending";
      rows[0]!.pageSubmissionId = rows[1]!.id;
      preview.mockImplementation(async () => {
        rows[1]!.status = status;
        return {
          source: { gitUrl: "https://github.com/acme/plugins", subdir: "tickets" },
          resolvedSha: SHA,
          mcpServers: [],
          skills: [{ name: "a" }],
        };
      });
      await reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" });
      await vi.waitFor(() =>
        expect(email.sent[0]?.text).toContain(`Test prompt ${valid.name} ${url}`),
      );
    },
  );

  it("approves a plugin that leaves out a skill repeating a built-in one", async () => {
    const { deps, rows } = await submitted();
    preview.mockResolvedValue({
      source: { gitUrl: "https://github.com/acme/plugins" },
      resolvedSha: SHA,
      mcpServers: [],
      skills: [{ name: "a" }],
      skipped: [],
      builtinNames: ["interrogate"],
    });
    await reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" });
    expect(rows[0]!.status).toBe("approved");
  });

  it("approves the parts that install and leaves out the rest", async () => {
    const { deps, rows } = await submitted();
    preview.mockResolvedValue({
      source: { gitUrl: "https://github.com/acme/plugins" },
      resolvedSha: SHA,
      mcpServers: [],
      skills: [{ name: "a" }],
      skipped: [{ kind: "mcp_stdio", name: "local", reason: "Local MCP execution is disabled" }],
    });
    await reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" });
    expect(rows[0]!.status).toBe("approved");
  });

  it("tells the admin when the repository holds no plugin it can preview", async () => {
    const { deps, rows } = await submitted();
    preview.mockRejectedValue(new Error("No plugin manifest found"));
    await expect(
      reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Could not preview a supported plugin from this repository",
    });
    expect(rows[0]!.status).toBe("pending");
  });

  it("tells the admin when the repository cannot be reached", async () => {
    const { deps, rows } = await submitted();
    preview.mockRejectedValue(
      new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 203.0.113.10:443") }),
    );
    await expect(
      reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Could not preview a supported plugin from this repository",
    });
    expect(rows[0]!.status).toBe("pending");
  });

  it("lets a cancelled review and a fault in the loader propagate", async () => {
    const { deps, rows } = await submitted();
    preview.mockRejectedValue(new Error("socket closed"));
    await expect(
      reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" }, AbortSignal.abort()),
    ).rejects.toThrow("socket closed");
    preview.mockRejectedValue(new TypeError("Cannot read properties of undefined"));
    await expect(
      reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" }),
    ).rejects.toThrow("Cannot read properties of undefined");
    expect(rows[0]!.status).toBe("pending");
  });

  it("refuses a plugin with nothing to install", async () => {
    const { deps, rows } = await submitted();
    preview.mockResolvedValue({
      source: { gitUrl: "https://github.com/acme/plugins" },
      resolvedSha: SHA,
      mcpServers: [],
      skills: [],
      skipped: [],
    });
    await expect(
      reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" }),
    ).rejects.toThrow("This plugin has no skills or MCP servers");
    expect(rows[0]!.status).toBe("pending");
  });

  it("keeps the first decision when another admin decides during the preview", async () => {
    const { deps, rows, email } = await submitted();
    preview.mockImplementation(async () => {
      rows[0]!.status = "rejected";
      return {
        source: { gitUrl: "https://github.com/acme/plugins" },
        resolvedSha: SHA,
        mcpServers: [],
        skills: [{ name: "a" }],
        skipped: [],
      };
    });
    await expect(
      reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(rows[0]!.status).toBe("rejected");
    expect(email.sent).toHaveLength(0);
  });

  it("does not approve a listing the author changed during the preview", async () => {
    const { deps, rows } = await submitted();
    preview.mockImplementation(async () => {
      Object.assign(rows[0]!, { name: "Changed", updatedAt: new Date() });
      return {
        source: { gitUrl: "https://github.com/acme/plugins" },
        resolvedSha: SHA,
        mcpServers: [],
        skills: [{ name: "tickets" }],
        skipped: [],
      };
    });
    await expect(
      reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(rows[0]!.status).toBe("pending");
  });

  it("ends a long skill description at a word boundary with an ellipsis", async () => {
    const { deps, prisma } = await submitted();
    const words = Array.from({ length: 80 }, (_, i) => "word" + i);
    preview.mockResolvedValue({
      source: { gitUrl: "https://github.com/acme/plugins", subdir: "tickets" },
      resolvedSha: SHA,
      mcpServers: [],
      skills: [
        { name: "short", description: "Search tickets" },
        { name: "long", description: "\0  " + words.join(" ") + "  " },
      ],
      skipped: [],
    });
    await reviewPluginSubmission(deps, { id: "sub-1", decision: "approve" });
    const [plugin] = (await routes(prisma).approved()).plugins as Array<{
      actions: Array<{ name: string; description: string }>;
    }>;
    expect(plugin!.actions[0]!.description).toBe("Search tickets");
    const stored = plugin!.actions[1]!.description;
    expect([...stored].length).toBeLessThanOrEqual(300);
    expect(stored.endsWith("…")).toBe(true);
    const kept = stored.slice(0, -1);
    expect(words.join(" ").startsWith(kept + " ")).toBe(true);
    expect(words).toContain(kept.split(" ").at(-1));
  });
});

describe("integration page claims", () => {
  function reviewDeps(prisma: never) {
    return {
      prisma,
      email: new EmailEmulator(),
      onEmailError: (error: unknown) => {
        throw error;
      },
      env: {} as never,
    };
  }

  const confirmLink = (message: { text: string }) =>
    /https:\/\/app\.example\.test\/api\/v1\/integration-claims\/confirm\?token=[\w-]+/.exec(
      message.text,
    )![0];

  it("links a plugin submission to its separately verified claim", async () => {
    const { prisma } = fakePrisma();
    const { submit, open, email } = routes(prisma);
    const both = { ...valid, email: claim.email, website: claim.website, claimPage: claim.claim };
    const submitted = await submit(both);
    expect(submitted.status).toBe(201);
    expect(await submitted.json()).toEqual({
      id: "sub-2",
      status: "pending",
      claimStatus: "unconfirmed",
    });
    expect(await listPluginSubmissions(prisma, "pending")).toEqual([
      expect.objectContaining({
        id: "sub-2",
        relatedClaim: { slug: claim.claim, status: "unconfirmed" },
      }),
    ]);
    await vi.waitFor(() => expect(email.sent).toHaveLength(2));
    expect(
      (await open(confirmLink(email.sent.find((message) => message.to === claim.email)!))).status,
    ).toBe(303);
    expect(await listPluginSubmissions(prisma, "pending")).toContainEqual(
      expect.objectContaining({ claim: claim.claim, relatedPlugins: [valid.source] }),
    );
  });

  it("never links a combined submission to a claim someone else confirmed", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit, open, email } = routes(prisma);
    await submit(claim);
    await vi.waitFor(() => expect(email.sent).toHaveLength(1));
    await open(confirmLink(email.sent[0]!));
    const confirmed = rows[0]!;
    expect(confirmed.status).toBe("pending");

    const submitted = await submit({
      ...valid,
      email: claim.email,
      website: claim.website,
      claimPage: claim.claim,
    });
    expect(await submitted.json()).toMatchObject({ claimStatus: "unconfirmed" });
    expect(confirmed.status).toBe("pending");
    const plugin = rows.find((row) => row.source)!;
    expect(plugin.pageSubmissionId).not.toBe(confirmed.id);
  });

  it("keeps a confirmed claim when its plugin is resubmitted", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit, open, email } = routes(prisma);
    const both = { ...valid, email: claim.email, website: claim.website, claimPage: claim.claim };
    await submit(both);
    await vi.waitFor(() => expect(email.sent).toHaveLength(2));
    await open(confirmLink(email.sent.find((message) => message.to === claim.email)!));
    for (let edit = 0; edit < 4; edit++) {
      const retry = await submit({ ...both, description: `Search Acme tickets, edit ${edit}.` });
      expect(await retry.json()).toMatchObject({ claimStatus: "pending" });
    }
    expect(rows).toHaveLength(2);
  });

  it("drops a page claim from a plugin resubmitted without one", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit } = routes(prisma);
    const owner = { ...valid, email: claim.email, website: claim.website };
    await submit({ ...owner, claimPage: claim.claim });
    const plugin = rows.find((row) => row.source)!;
    expect(plugin.pageSubmissionId).toBeTruthy();
    expect((await submit(owner)).status).toBe(200);
    expect(plugin.pageSubmissionId).toBeNull();
  });

  it("does not count plugin receipts against the claim confirmation limit", async () => {
    const { prisma } = fakePrisma();
    const { submit } = routes(prisma);
    for (let attempt = 0; attempt < 4; attempt++) {
      await submit({ ...valid, email: claim.email, name: `Plugin ${attempt}` });
    }
    expect((await submit(claim)).status).toBe(201);
  });

  it("keeps the last confirmation link usable when a repeat claim hits the email limit", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit } = routes(prisma);
    for (let attempt = 0; attempt < 3; attempt++) await submit(claim);
    const token = rows[0]!.confirmToken;
    expect((await submit(claim)).status).toBe(429);
    expect(rows[0]!.confirmToken).toBe(token);
  });

  it("holds a claim out of review until the owner opens the emailed link", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit, open, email } = routes(prisma);
    expect((await submit(claim)).status).toBe(201);
    expect(rows[0]).toMatchObject({
      claim: "acme-tickets",
      status: "unconfirmed",
      source: null,
      testing: null,
      logo: null,
    });
    await vi.waitFor(() => expect(email.sent).toHaveLength(1));
    const [confirm] = email.sent;
    expect(confirm!.to).toBe(claim.email);
    expect(confirm!.text).not.toContain(claim.name);
    // Only the hash is stored, so a database read cannot confirm a claim.
    expect(confirm!.text).not.toContain(String(rows[0]!.confirmToken));
    expect(await listPluginSubmissions(prisma, "pending")).toEqual([]);

    const opened = await open(confirmLink(confirm!));
    expect(opened.status).toBe(303);
    expect(opened.headers.get("location")).toBe(
      "https://rakazo.com/integrations/acme-tickets/claim/?confirmed",
    );
    expect(rows[0]).toMatchObject({ status: "pending", confirmToken: null });
    await vi.waitFor(() => expect(email.sent).toHaveLength(2));
    expect(email.sent[1]).toMatchObject({
      to: "admin@example.test",
      subject: "New page claim: Acme Tickets",
    });
    // The admin RPC validates its output with this schema, so a claim must pass it.
    const pending = await listPluginSubmissions(prisma, "pending");
    expect(PluginSubmissionSchema.safeParse(pending[0]).success).toBe(true);
    // The link works once.
    expect((await open(confirmLink(confirm!))).status).toBe(404);
  });

  it("sends an expired link back to the claim form", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit, open, email } = routes(prisma);
    await submit(claim);
    await vi.waitFor(() => expect(email.sent).toHaveLength(1));
    rows[0]!.confirmExpiresAt = new Date(Date.now() - 1);
    const opened = await open(confirmLink(email.sent[0]!));
    expect(opened.headers.get("location")).toBe(
      "https://rakazo.com/integrations/acme-tickets/claim/?expired",
    );
    expect(rows[0]!.status).toBe("unconfirmed");
  });

  it.each([
    ["a free mail address", "someone@mail.example", claim.website],
    ["a registry suffix", "owner@co.uk", "https://acme.co.uk"],
    ["a shared host", "owner@github.io", "https://acme.github.io"],
    ["a tenant claiming its host", "owner@acme.github.io", "https://github.io"],
    ["a sibling domain", "owner@team.acme.test", "https://docs.acme.test"],
    ["a lookalike domain", "owner@notacme.test", claim.website],
  ])("refuses a claim from %s", async (_name, address, website) => {
    const { rows, prisma } = fakePrisma();
    const response = await routes(prisma).submit({ ...claim, email: address, website });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { issues: Array<{ field: string }> };
    expect(body.issues.map((issue) => issue.field)).toEqual(["email"]);
    expect(rows).toHaveLength(0);
  });

  it("updates the owner's pending claim for the same page", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit } = routes(prisma);
    await submit(claim);
    expect((await submit({ ...claim, website: "https://acme.test" })).status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.website).toBe("https://acme.test");
  });

  it.each([
    ["acme.test", "https://acme.test"],
    ["docs.acme.test", "https://docs.acme.test"],
    ["acme.test:8443", "https://acme.test:8443"],
  ])("accepts the bare domain %s as the website", async (website, stored) => {
    const { rows, prisma } = fakePrisma();
    expect((await routes(prisma).submit({ ...claim, website })).status).toBe(201);
    expect(rows[0]!.website).toBe(stored);
  });

  it("only takes a page's URL slug, which is what the site matches", async () => {
    const { rows, prisma } = fakePrisma();
    const response = await routes(prisma).submit({ ...claim, claim: "acme_tickets" });
    expect(response.status).toBe(400);
    expect(rows).toHaveLength(0);
  });

  it("needs a website to link to", async () => {
    const { rows, prisma } = fakePrisma();
    const { website: _website, ...noWebsite } = claim;
    const response = await routes(prisma).submit(noWebsite);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { issues: Array<{ field: string }> };
    expect(body.issues.map((issue) => issue.field)).toEqual(["website"]);
    expect(rows).toHaveLength(0);
  });

  it("approves without previewing a plugin and publishes the newest claim per page", async () => {
    const { rows, prisma } = fakePrisma();
    const { submit, claims } = routes(prisma);
    await submit(claim);
    await submit({ ...claim, email: "other@acme.test", website: "https://acme.test/app" });
    for (const row of rows) Object.assign(row, { status: "pending" });
    await reviewPluginSubmission(reviewDeps(prisma), { id: "sub-1", decision: "approve" });
    await reviewPluginSubmission(reviewDeps(prisma), { id: "sub-2", decision: "approve" });
    rows[0]!.reviewedAt = new Date(1);
    rows[1]!.reviewedAt = new Date(2);
    expect(preview).not.toHaveBeenCalled();
    expect(await approvedIntegrationClaims(prisma)).toEqual([
      { slug: "acme-tickets", website: "https://acme.test/app" },
    ]);
    expect((await claims()).claims).toHaveLength(1);
    // A claim never becomes an installable plugin.
    expect(await approvedPluginEntries(prisma)).toEqual([]);
  });
});
