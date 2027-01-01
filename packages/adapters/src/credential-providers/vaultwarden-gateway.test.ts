import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProviderPairing } from "./external-credentials.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  providerPairingString,
  sealSaveLogin,
} from "./external-credentials.js";
import { parseProviderCatalog } from "./external-login-use.js";

// The Vaultwarden gateway in examples/vaultwarden-credential-provider, answering Rakazo's real
// ecp1 client against an offline fake `bw` executable.
const gatewayDir = fileURLToPath(
  new URL("../../../../examples/vaultwarden-credential-provider/", import.meta.url),
);
const gatewayScript = path.join(gatewayDir, "gateway.ts");
const dir = mkdtempSync(path.join(tmpdir(), "vaultwarden-gateway-"));
const stateFile = path.join(dir, "bw-state.json");
const invocationsFile = path.join(dir, "bw-invocations.jsonl");
const configFile = path.join(dir, "config.json");
const pairingFile = path.join(dir, "pairing.json");
const replayFile = path.join(dir, "replay.json");
const fakeBw = path.join(dir, "fake-bw");

const INFRA_SESSION = "vw_session_infra_secret_token";
const SHOP_SESSION = "vw_session_shop_secret_token";
const INFRA_COL = "11111111-1111-1111-1111-111111111111";
const SHOP_COL = "22222222-2222-2222-2222-222222222222";
const OTHER_COL = "33333333-3333-3333-3333-333333333333";
const ORG_ID = "99999999-9999-9999-9999-999999999999";

const initialState = {
  [INFRA_SESSION]: [
    {
      id: "aaaa1111-1111-1111-1111-111111111111",
      type: 1,
      name: "Proxmox Panel",
      organizationId: ORG_ID,
      collectionIds: [INFRA_COL],
      login: {
        username: "infra-admin",
        password: "InfraSuperSecretPassword!",
        totp: "JBSWY3DPEHPK3PXP",
        uris: [{ uri: "https://proxmox.example.test/login" }],
      },
      fields: [{ name: "Realm", value: "pam", type: 0 }],
    },
    {
      id: "aaaa2222-2222-2222-2222-222222222222",
      type: 1,
      name: "Unscoped Infra Item",
      organizationId: ORG_ID,
      collectionIds: [OTHER_COL],
      login: {
        username: "hidden-admin",
        password: "ShouldNeverBeListed!",
        uris: [{ uri: "https://hidden.example.test" }],
      },
    },
  ],
  [SHOP_SESSION]: [
    {
      id: "bbbb1111-1111-1111-1111-111111111111",
      type: 1,
      name: "Vendor Portal",
      organizationId: ORG_ID,
      collectionIds: [SHOP_COL],
      login: {
        username: "shop-bot@example.test",
        password: "ShopVendorPassword!",
        totp: "otpauth://totp/Vendor:shop?secret=JBSWY3DPEHPK3PXP&algorithm=SHA256&digits=8&period=30",
        uris: [
          { uri: "https://vendor.example.test/signin" },
          { uri: "https://other-vendor.example.test/signin" },
        ],
      },
    },
  ],
};

const baseConfig = {
  accounts: [
    {
      id: "infra",
      server: "https://vault.example.internal",
      sessionEnv: "VW_SESSION_INFRA",
      dataDir: "./bw-infra",
      caCertFile: "./internal-ca.pem",
    },
    {
      id: "shop",
      server: "https://vault.example.internal",
      sessionEnv: "VW_SESSION_SHOP",
      dataDir: "./bw-shop",
    },
  ],
  rules: [
    {
      account: "infra",
      bots: ["bot_infra"],
      mode: "rw",
      collections: [INFRA_COL],
      saveOrganizationId: ORG_ID,
      saveCollectionId: INFRA_COL,
    },
    {
      account: "shop",
      bots: ["bot_shop"],
      mode: "ro",
      collections: [SHOP_COL],
      sites: ["https://vendor.example.test"],
    },
  ],
};

const pairing: ProviderPairing = {
  connectionId: "conn_vw",
  userId: "user_vw",
  origin: "",
  key: randomBytes(32),
};

let server: ChildProcessWithoutNullStreams | undefined;

function ask(
  endpoint: "/v1/fill" | "/v1/code",
  itemId: string,
  origin: string,
  botId: string,
  target = pairing,
) {
  return callCredentialProvider(target, {
    method: "POST",
    path: endpoint,
    body: JSON.stringify({
      requestId: "req_1",
      userId: target.userId,
      botId,
      runId: "run_1",
      itemId,
      origin,
    }),
    payload: { kind: endpoint === "/v1/fill" ? "fill" : "code", itemId, origin },
  }).then((opened) => JSON.parse(opened ?? ""));
}

beforeAll(async () => {
  writeFileSync(stateFile, JSON.stringify(initialState, null, 2));
  writeFileSync(configFile, JSON.stringify(baseConfig, null, 2));
  writeFileSync(
    fakeBw,
    `#!${process.execPath}
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
const logPath = ${JSON.stringify(invocationsFile)};
const args = process.argv.slice(2);
const session = process.env.BW_SESSION || "";
const leakedOtherEnvs = Object.keys(process.env).filter((k) => k.startsWith("VW_SESSION_"));
fs.appendFileSync(
  logPath,
  JSON.stringify({
    args,
    hasSession: Boolean(session),
    appDataDir: process.env.BITWARDENCLI_APPDATA_DIR || null,
    extraCa: process.env.NODE_EXTRA_CA_CERTS || null,
    leakedOtherEnvs,
  }) + "\\n",
);
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args[0] === "status") {
  process.stdout.write(JSON.stringify({ userId: "test-member", status: session && state[session] ? "unlocked" : "locked", serverUrl: "https://vault.example.internal" }));
  process.exit(0);
}
if (!session || !state[session]) {
  process.stderr.write("Vault is locked.");
  process.exit(1);
}
if (args[0] === "sync") {
  process.exit(0);
}
if (args[0] === "list" && args[1] === "collections") {
  process.stdout.write(JSON.stringify([
    {id:${JSON.stringify(INFRA_COL)}, name:"Infra", organizationId:${JSON.stringify(ORG_ID)}},
  ]));
  process.exit(0);
}
if (args[0] === "list" && args[1] === "organizations") {
  process.stdout.write(JSON.stringify([{id:${JSON.stringify(ORG_ID)}, name:"Ops"}]));
  process.exit(0);
}
if (args[0] === "list" && args[1] === "items") {
  process.stdout.write(JSON.stringify(state[session]));
  process.exit(0);
}
if (args[0] === "get" && args[1] === "item") {
  const item = state[session].find((entry) => entry.id === args[2]);
  if (!item) process.exit(1);
  process.stdout.write(JSON.stringify(item));
  process.exit(0);
}
if (args[0] === "create" && args[1] === "item") {
  const encoded = fs.readFileSync(0, "utf8").trim();
  const item = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  const created = { ...item, id: "cccc1111-1111-1111-1111-111111111111" };
  state[session].push(created);
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  process.stdout.write(JSON.stringify(created));
  process.exit(0);
}
process.exit(1);
`,
  );
  chmodSync(fakeBw, 0o755);

  const pair = spawn(process.execPath, [gatewayScript, "pair", "--pairing", pairingFile]);
  pair.stdin.end(`${providerPairingString(pairing)}\n`);
  expect((await once(pair, "exit"))[0]).toBe(0);

  server = spawn(
    process.execPath,
    [
      gatewayScript,
      "serve",
      "--port",
      "0",
      "--config",
      configFile,
      "--pairing",
      pairingFile,
      "--replay",
      replayFile,
      "--bw",
      fakeBw,
      "--sync-interval",
      "300",
    ],
    {
      env: {
        ...process.env,
        VW_SESSION_INFRA: INFRA_SESSION,
        VW_SESSION_SHOP: SHOP_SESSION,
      },
    },
  );
  pairing.origin = await listen(server);
});

async function listen(child: ChildProcessWithoutNullStreams) {
  const lines = createInterface({ input: child.stderr });
  for await (const line of lines) {
    const origin = line.match(/on (http:\/\/127\.0\.0\.1:\d+)\./)?.[1];
    if (origin) return origin;
  }
  throw new Error("Vaultwarden gateway exited before listening");
}

afterAll(() => {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
});

describe("vaultwarden credential provider gateway", () => {
  it("lists only collection- and site-scoped items across accounts, without values", async () => {
    const opened = await callCredentialProvider(pairing, {
      method: "GET",
      path: "/v1/catalog",
      payload: { kind: "catalog", itemId: "", origin: "" },
    });
    expect(opened).not.toContain("InfraSuperSecretPassword!");
    expect(opened).not.toContain("ShopVendorPassword!");
    expect(opened).not.toContain("ShouldNeverBeListed!");
    const catalog = parseProviderCatalog(opened);
    expect(catalog.saves).toBe(true);
    expect(
      catalog.items.map(({ id, title, urls, fields, code }) => ({ id, title, urls, fields, code })),
    ).toEqual([
      {
        id: "infra__aaaa1111-1111-1111-1111-111111111111",
        title: "Proxmox Panel",
        urls: ["https://proxmox.example.test"],
        fields: [
          { label: "Username", hidden: false },
          { label: "Password", hidden: true },
          { label: "Realm", hidden: false },
        ],
        code: true,
      },
      {
        id: "shop__bbbb1111-1111-1111-1111-111111111111",
        title: "Vendor Portal",
        urls: ["https://vendor.example.test"],
        fields: [
          { label: "Username", hidden: false },
          { label: "Password", hidden: true },
        ],
        code: true,
      },
    ]);
  });

  it("enforces per-bot account, collection, and site isolation on fill and code", async () => {
    await expect(
      ask(
        "/v1/fill",
        "infra__aaaa1111-1111-1111-1111-111111111111",
        "https://proxmox.example.test",
        "bot_infra",
      ),
    ).resolves.toEqual({
      fields: [
        { label: "Username", value: "infra-admin", hidden: false },
        { label: "Password", value: "InfraSuperSecretPassword!", hidden: true },
        { label: "Realm", value: "pam", hidden: false },
      ],
      itemId: "infra__aaaa1111-1111-1111-1111-111111111111",
      origin: "https://proxmox.example.test",
      requestId: "req_1",
    });

    // bot_shop cannot read infra items; bot_infra cannot read shop items.
    await expect(
      ask(
        "/v1/fill",
        "infra__aaaa1111-1111-1111-1111-111111111111",
        "https://proxmox.example.test",
        "bot_shop",
      ),
    ).rejects.toEqual(new CredentialProviderError("refused"));

    // bot_shop cannot fill on a site outside its rule's sites allowlist.
    await expect(
      ask(
        "/v1/fill",
        "shop__bbbb1111-1111-1111-1111-111111111111",
        "https://other-vendor.example.test",
        "bot_shop",
      ),
    ).rejects.toEqual(new CredentialProviderError("refused"));

    // Raw base32 TOTP (6 digits) and otpauth:// SHA256 TOTP (8 digits) both work.
    const infraCode = await ask(
      "/v1/code",
      "infra__aaaa1111-1111-1111-1111-111111111111",
      "https://proxmox.example.test",
      "bot_infra",
    );
    expect(infraCode.code).toMatch(/^\d{6}$/);
    expect(infraCode.validUntil).toBeGreaterThan(Date.now());

    const shopCode = await ask(
      "/v1/code",
      "shop__bbbb1111-1111-1111-1111-111111111111",
      "https://vendor.example.test",
      "bot_shop",
    );
    expect(shopCode.code).toMatch(/^\d{8}$/);
    expect(shopCode.validUntil).toBeGreaterThan(Date.now());
  });

  it("allows rw bots to save new logins into their target collection via stdin, and refuses ro bots", async () => {
    const origin = "https://new-service.example.test";
    const fields = [
      { label: "Username", value: "svc-user", hidden: false },
      { label: "Password", value: "GeneratedSecret99!", hidden: true },
    ];

    // bot_shop is read-only -> refused (403).
    await expect(
      callCredentialProvider(pairing, {
        method: "POST",
        path: "/v1/save",
        body: (nonce) =>
          JSON.stringify({
            botId: "bot_shop",
            login: sealSaveLogin(
              pairing.key,
              {
                connectionId: pairing.connectionId,
                origin: "https://vendor.example.test",
                requestId: "save_ro",
                nonce,
              },
              JSON.stringify({ fields, title: "Blocked" }),
            ),
            origin: "https://vendor.example.test",
            requestId: "save_ro",
            runId: "run_1",
            userId: pairing.userId,
          }),
        payload: { kind: "save", itemId: "", origin: "https://vendor.example.test" },
      }),
    ).rejects.toEqual(new CredentialProviderError("refused"));

    // bot_infra is read-write -> succeeds and can immediately fill the created item.
    const opened = await callCredentialProvider(pairing, {
      method: "POST",
      path: "/v1/save",
      body: (nonce) =>
        JSON.stringify({
          botId: "bot_infra",
          login: sealSaveLogin(
            pairing.key,
            { connectionId: pairing.connectionId, origin, requestId: "save_rw", nonce },
            JSON.stringify({ fields, title: "New Service" }),
          ),
          origin,
          requestId: "save_rw",
          runId: "run_1",
          userId: pairing.userId,
        }),
      payload: { kind: "save", itemId: "", origin },
    });
    const saved = JSON.parse(opened ?? "");
    expect(saved).toEqual({
      itemId: "infra__cccc1111-1111-1111-1111-111111111111",
      requestId: "save_rw",
    });

    await expect(ask("/v1/fill", saved.itemId, origin, "bot_infra")).resolves.toMatchObject({
      fields: [
        { label: "Username", value: "svc-user", hidden: false },
        { label: "Password", value: "GeneratedSecret99!", hidden: true },
      ],
    });

    // Verify zero secrets in argv and strict per-account env isolation.
    const invocations = readFileSync(invocationsFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[];
            appDataDir: string | null;
            extraCa: string | null;
            leakedOtherEnvs: string[];
          },
      );
    expect(invocations.length).toBeGreaterThan(0);
    for (const inv of invocations) {
      expect(inv.leakedOtherEnvs).toEqual([]);
      expect(inv.args.join(" ")).not.toContain("GeneratedSecret99!");
      expect(inv.args.join(" ")).not.toContain(INFRA_SESSION);
      expect(inv.args.join(" ")).not.toContain(SHOP_SESSION);
    }
    expect(invocations.some((inv) => inv.extraCa?.endsWith("internal-ca.pem"))).toBe(true);
    expect(invocations.some((inv) => inv.appDataDir?.endsWith("bw-infra"))).toBe(true);
  });

  it("checks unlocked status with the check command and fails closed on missing session", async () => {
    const okProc = spawn(
      process.execPath,
      [gatewayScript, "check", "--config", configFile, "--bw", fakeBw],
      {
        env: {
          ...process.env,
          VW_SESSION_INFRA: INFRA_SESSION,
          VW_SESSION_SHOP: SHOP_SESSION,
        },
      },
    );
    expect((await once(okProc, "exit"))[0]).toBe(0);

    const failProc = spawn(
      process.execPath,
      [gatewayScript, "check", "--config", configFile, "--bw", fakeBw],
      {
        env: {
          ...process.env,
          VW_SESSION_INFRA: INFRA_SESSION,
          VW_SESSION_SHOP: "",
        },
      },
    );
    expect((await once(failProc, "exit"))[0]).toBe(1);
  });

  it("refuses a rule with a misspelt key instead of treating the restriction as absent", async () => {
    writeFileSync(
      configFile,
      JSON.stringify({
        ...baseConfig,
        rules: [{ account: "infra", bots: ["bot_infra"], mode: "rw", collection: [INFRA_COL] }],
      }),
    );
    try {
      await expect(
        ask(
          "/v1/fill",
          "infra__aaaa1111-1111-1111-1111-111111111111",
          "https://proxmox.example.test",
          "bot_infra",
        ),
      ).rejects.toBeInstanceOf(CredentialProviderError);
    } finally {
      writeFileSync(configFile, JSON.stringify(baseConfig, null, 2));
    }
  });

  it("refuses a save target outside the rule's own collections", async () => {
    writeFileSync(
      configFile,
      JSON.stringify({
        ...baseConfig,
        rules: [
          {
            account: "infra",
            bots: ["bot_infra"],
            mode: "rw",
            collections: [INFRA_COL],
            saveOrganizationId: ORG_ID,
            saveCollectionId: OTHER_COL,
          },
        ],
      }),
    );
    try {
      await expect(
        ask(
          "/v1/fill",
          "infra__aaaa1111-1111-1111-1111-111111111111",
          "https://proxmox.example.test",
          "bot_infra",
        ),
      ).rejects.toBeInstanceOf(CredentialProviderError);
    } finally {
      writeFileSync(configFile, JSON.stringify(baseConfig, null, 2));
    }
  });

  it.each([
    ["an invalid rule", { rules: [{ account: "infra", bots: ["bot_infra"], mode: "admin" }] }],
    [
      "an account changed since serve checked it",
      {
        accounts: baseConfig.accounts.map((account) => ({
          ...account,
          dataDir: "./other-profile",
        })),
      },
    ],
  ])("fails closed while config.json has %s and recovers once restored", async (_, change) => {
    writeFileSync(configFile, JSON.stringify({ ...baseConfig, ...change }));
    try {
      await expect(
        ask(
          "/v1/fill",
          "infra__aaaa1111-1111-1111-1111-111111111111",
          "https://proxmox.example.test",
          "bot_infra",
        ),
      ).rejects.toBeInstanceOf(CredentialProviderError);
    } finally {
      writeFileSync(configFile, JSON.stringify(baseConfig, null, 2));
    }
    await expect(
      ask(
        "/v1/fill",
        "infra__aaaa1111-1111-1111-1111-111111111111",
        "https://proxmox.example.test",
        "bot_infra",
      ),
    ).resolves.toMatchObject({ itemId: "infra__aaaa1111-1111-1111-1111-111111111111" });
  });

  it("does not write through a planted file beside the replay file", async () => {
    const planted = `${replayFile}.tmp.${server?.pid}`;
    writeFileSync(planted, "keep-me");
    try {
      await callCredentialProvider(pairing, {
        method: "GET",
        path: "/v1/catalog",
        payload: { kind: "catalog", itemId: "", origin: "" },
      });
      expect(readFileSync(planted, "utf8")).toBe("keep-me");
      expect(readFileSync(replayFile, "utf8")).toContain("lastTs");
    } finally {
      rmSync(planted, { force: true });
    }
  });
});

it("shares only a chosen collection with the named bots and rechecks membership on use", async () => {
  const file = path.join(dir, "shared.json");
  const shared = { ...pairing, key: randomBytes(32) };
  const child = spawn(
    process.execPath,
    [gatewayScript, "share", "--port", "0", "--pairing", file, "--bw", fakeBw],
    {
      env: { ...process.env, BW_SESSION: INFRA_SESSION },
    },
  );
  const state = readFileSync(stateFile);
  try {
    writeFileSync(stateFile, JSON.stringify(initialState));
    child.stdin.end(`${providerPairingString(shared)}\n`);
    shared.origin = await listen(child);
    const catalog = async (grant?: { collectionId: string; bots: string[] | "any" }) =>
      parseProviderCatalog(
        await callCredentialProvider(shared, {
          ...(grant
            ? {
                method: "POST" as const,
                path: "/v1/collection" as const,
                body: JSON.stringify(grant),
              }
            : { method: "GET" as const, path: "/v1/catalog" as const }),
          payload: { kind: "catalog", itemId: "", origin: "" },
        }),
      );
    const item = initialState[INFRA_SESSION][0]!;
    const id = `shared__${item.id}`;
    const site = "https://proxmox.example.test";
    const fill = (bot = "bot_infra") => ask("/v1/fill", id, site, bot, shared);
    const refused = new CredentialProviderError("refused");
    const choice = { id: INFRA_COL, name: "Ops / Infra" };
    expect(await catalog()).toMatchObject({ items: [], sharing: { choices: [choice] } });
    await expect(fill()).rejects.toEqual(refused);
    await expect(catalog({ collectionId: OTHER_COL, bots: "any" })).rejects.toEqual(refused);
    const grant = { collectionId: INFRA_COL, bots: ["bot_infra"] };
    const [listed, retried] = await Promise.all([catalog(grant), catalog(grant)]);
    expect(retried).toEqual(listed);
    expect(listed).toMatchObject({
      items: [{ id, code: true }],
      saves: false,
      sharing: { selected: choice, bots: grant.bots },
    });
    expect(await catalog()).toEqual(listed);
    expect(readFileSync(file, "utf8")).not.toContain(INFRA_SESSION);
    await expect(catalog({ ...grant, bots: "any" })).rejects.toEqual(refused);
    await expect(fill("bot_shop")).rejects.toEqual(refused);
    await expect(fill()).resolves.toMatchObject({
      fields: [{ value: item.login.username }, { value: item.login.password }],
    });
    await expect(ask("/v1/code", id, site, "bot_infra", shared)).resolves.toMatchObject({
      code: expect.stringMatching(/^\d{6}$/),
    });
    for (const change of [
      { collectionIds: [OTHER_COL] },
      { organizationId: "other" },
      { reprompt: 1 },
      { login: { ...item.login, uris: [{ uri: `${site}/login`, match: 3 }] } },
      { login: { ...item.login, uris: [{ uri: site, match: 5 }] } },
    ]) {
      writeFileSync(stateFile, JSON.stringify({ [INFRA_SESSION]: [{ ...item, ...change }] }));
      await expect(fill()).rejects.toEqual(refused);
    }
  } finally {
    child.kill();
    writeFileSync(stateFile, state);
  }
}, 30_000);
