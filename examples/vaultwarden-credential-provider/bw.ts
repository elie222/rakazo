// Vaultwarden / Bitwarden CLI runner, config validation, item mapping, and TOTP generation.
// Keeps every account's BW_SESSION isolated in its own child environment and never puts secrets on argv.

import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export type Field = { label: string; value: string; hidden: boolean };
export type AccountConfig = {
  id: string;
  server: string;
  sessionEnv: string;
  dataDir?: string;
  caCertFile?: string;
};
export type AccessRule = {
  account: string;
  bots: "any" | string[];
  mode: "ro" | "rw";
  collections?: string[];
  /** Guided sharing binds the collection to its organization. */
  organizationId?: string;
  sites?: string[];
  saveOrganizationId?: string;
  saveCollectionId?: string;
};
export type GatewayConfig = {
  accounts: AccountConfig[];
  rules: AccessRule[];
};

type BwUri = { uri?: string | null; match?: number | null };
type BwCustomField = { name?: string | null; value?: string | null; type?: number };
export type BwItem = {
  id: string;
  type: number;
  name?: string | null;
  deletedDate?: string | null;
  archivedDate?: string | null;
  reprompt?: number;
  organizationId?: string | null;
  collectionIds?: string[] | null;
  login?: {
    username?: string | null;
    password?: string | null;
    totp?: string | null;
    uris?: BwUri[] | null;
  } | null;
  fields?: BwCustomField[] | null;
};

export const ID = /^[A-Za-z0-9_-]{1,128}$/;
export const ACCOUNT_ID = /^[A-Za-z0-9-]{1,32}$/;
export const VW_ITEM_ID = /^[A-Za-z0-9_-]{1,92}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const BW_TIMEOUT_MS = 8_000;
const BW_MAX_STDOUT_BYTES = 4 * 1024 * 1024;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

export const siteOrigin = (url: string) => {
  if (!URL.canParse(url)) return "";
  const parsed = new URL(url);
  return parsed.protocol === "https:" ? parsed.origin : "";
};

/** The raw bytes a base32 secret stands for, or undefined when it is not base32. */
function decodeTotpSecret(secret: string): Buffer | undefined {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.toUpperCase().replace(/[\s=]/g, "")) {
    const index = alphabet.indexOf(char);
    if (index < 0) return undefined;
    bits += index.toString(2).padStart(5, "0");
  }
  const bytes = bits.match(/.{8}/g) ?? [];
  return bytes.length ? Buffer.from(bytes.map((byte) => Number.parseInt(byte, 2))) : undefined;
}

export function parseTotpSpec(raw: string):
  | {
      secret: string;
      algorithm: "sha1" | "sha256" | "sha512";
      digits: number;
      period: number;
    }
  | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const supported = (spec: {
    secret: string;
    algorithm: "sha1" | "sha256" | "sha512";
    digits: number;
    period: number;
  }) => (decodeTotpSecret(spec.secret) ? spec : undefined);
  if (trimmed.toLowerCase().startsWith("otpauth://")) {
    if (!URL.canParse(trimmed)) return undefined;
    const parsed = new URL(trimmed);
    if (parsed.hostname.toLowerCase() !== "totp") return undefined;
    const secret = parsed.searchParams.get("secret")?.trim() ?? "";
    if (!secret) return undefined;
    const algParam = (parsed.searchParams.get("algorithm") ?? "SHA1").toUpperCase();
    const algorithm =
      algParam === "SHA1"
        ? "sha1"
        : algParam === "SHA256"
          ? "sha256"
          : algParam === "SHA512"
            ? "sha512"
            : undefined;
    if (!algorithm) return undefined;
    const digits = Number(parsed.searchParams.get("digits") ?? "6");
    const period = Number(parsed.searchParams.get("period") ?? "30");
    if (!Number.isInteger(digits) || digits < 6 || digits > 8) return undefined;
    if (!Number.isInteger(period) || period < 15 || period > 120) return undefined;
    return supported({ secret, algorithm, digits, period });
  }
  return supported({ secret: trimmed, algorithm: "sha1", digits: 6, period: 30 });
}

export function generateTotp(raw: string, now: number): { code: string; validUntil: number } {
  const spec = parseTotpSpec(raw);
  const key = spec && decodeTotpSecret(spec.secret);
  if (!spec || !key) throw new Error("Unsupported TOTP format.");
  const periodMs = spec.period * 1000;
  const step = Math.floor(now / periodMs);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac(spec.algorithm, key).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0xf;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  const code = String(binary % 10 ** spec.digits).padStart(spec.digits, "0");
  return { code, validUntil: (step + 1) * periodMs };
}

export function readConfig(configPath: string): GatewayConfig {
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const extra = Object.keys(raw).filter((key) => key !== "accounts" && key !== "rules");
  if (!Array.isArray(raw.accounts) || !Array.isArray(raw.rules) || extra.length) {
    throw new Error(`${configPath}: expected only "accounts" and "rules" arrays.`);
  }
  const accounts: AccountConfig[] = [];
  const accountIds = new Set<string>();
  const sessionEnvs = new Set<string>();
  const ACCOUNT_KEYS = ["id", "server", "sessionEnv", "dataDir", "caCertFile"];
  const RULE_KEYS = [
    "account",
    "bots",
    "mode",
    "collections",
    "sites",
    "saveOrganizationId",
    "saveCollectionId",
  ];
  for (const entry of raw.accounts as unknown[]) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(item).filter((key) => !ACCOUNT_KEYS.includes(key));
    if (unknown.length) {
      throw new Error(`${configPath}: account has unknown keys: ${unknown.join(", ")}.`);
    }
    const { id, server, sessionEnv, dataDir, caCertFile } = item;
    if (typeof id !== "string" || !ACCOUNT_ID.test(id) || accountIds.has(id)) {
      throw new Error(`${configPath}: each account needs a unique id matching [A-Za-z0-9-]{1,32}.`);
    }
    if (typeof server !== "string" || !URL.canParse(server)) {
      throw new Error(`${configPath}: account "${id}" needs a valid server URL.`);
    }
    const parsedServer = new URL(server);
    if (parsedServer.protocol !== "https:" && parsedServer.protocol !== "http:") {
      throw new Error(`${configPath}: account "${id}" server must use http:// or https://.`);
    }
    if (
      typeof sessionEnv !== "string" ||
      !ENV_NAME.test(sessionEnv) ||
      sessionEnvs.has(sessionEnv)
    ) {
      throw new Error(
        `${configPath}: account "${id}" needs its own valid sessionEnv variable name.`,
      );
    }
    if (dataDir !== undefined && (typeof dataDir !== "string" || !dataDir.trim())) {
      throw new Error(`${configPath}: account "${id}" dataDir must be a non-empty path.`);
    }
    if (caCertFile !== undefined && (typeof caCertFile !== "string" || !caCertFile.trim())) {
      throw new Error(`${configPath}: account "${id}" caCertFile must be a non-empty path.`);
    }
    accountIds.add(id);
    sessionEnvs.add(sessionEnv);
    accounts.push({
      id,
      server: parsedServer.origin,
      sessionEnv,
      ...(dataDir && { dataDir }),
      ...(caCertFile && { caCertFile }),
    });
  }

  const rules: AccessRule[] = [];
  for (const entry of raw.rules as unknown[]) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(item).filter((key) => !RULE_KEYS.includes(key));
    if (unknown.length) {
      throw new Error(`${configPath}: rule has unknown keys: ${unknown.join(", ")}.`);
    }
    const { account, bots, mode, collections, sites, saveOrganizationId, saveCollectionId } = item;
    if (typeof account !== "string" || !accountIds.has(account)) {
      throw new Error(`${configPath}: rule references unknown account.`);
    }
    if (bots !== "any" && (!isStringArray(bots) || !bots.length || bots.some((b) => !ID.test(b)))) {
      throw new Error(
        `${configPath}: each rule needs bots as "any" or a non-empty list of bot ids.`,
      );
    }
    if (mode !== "ro" && mode !== "rw") {
      throw new Error(`${configPath}: each rule needs mode "ro" or "rw".`);
    }
    if (collections !== undefined && (!isStringArray(collections) || !collections.length)) {
      throw new Error(`${configPath}: rule collections must be a non-empty string array.`);
    }
    let normalizedSites: string[] | undefined;
    if (sites !== undefined) {
      if (!isStringArray(sites) || !sites.length) {
        throw new Error(`${configPath}: rule sites must be a non-empty array of HTTPS URLs.`);
      }
      normalizedSites = sites.map((site) => siteOrigin(site));
      if (normalizedSites.some((origin) => !origin.startsWith("https://"))) {
        throw new Error(`${configPath}: every rule site must be an https:// URL.`);
      }
    }
    if (
      saveOrganizationId !== undefined &&
      (typeof saveOrganizationId !== "string" || !VW_ITEM_ID.test(saveOrganizationId))
    ) {
      throw new Error(`${configPath}: saveOrganizationId must be a valid id.`);
    }
    if (
      saveCollectionId !== undefined &&
      (typeof saveCollectionId !== "string" || !VW_ITEM_ID.test(saveCollectionId))
    ) {
      throw new Error(`${configPath}: saveCollectionId must be a valid id.`);
    }
    if (saveCollectionId && !saveOrganizationId) {
      throw new Error(`${configPath}: saveCollectionId requires saveOrganizationId.`);
    }
    if (saveCollectionId && collections && !collections.includes(saveCollectionId)) {
      throw new Error(
        `${configPath}: saveCollectionId must be one of the rule's collections, or the bot could save a login it cannot fill.`,
      );
    }
    rules.push({
      account,
      bots,
      mode,
      ...(collections && { collections }),
      ...(normalizedSites && { sites: [...new Set(normalizedSites)] }),
      ...(saveOrganizationId && { saveOrganizationId }),
      ...(saveCollectionId && { saveCollectionId }),
    });
  }

  return { accounts, rules };
}

function childEnvFor(account: AccountConfig, configPath: string): Record<string, string> {
  const session = process.env[account.sessionEnv];
  if (!session) throw new Error(`Missing session environment variable ${account.sessionEnv}.`);
  const env: Record<string, string> = {
    BW_SESSION: session,
    BW_NOINTERACTION: "true",
  };
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "SYSTEMROOT", "USERPROFILE"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  const baseDir = path.dirname(configPath);
  if (account.dataDir) {
    env.BITWARDENCLI_APPDATA_DIR = path.resolve(baseDir, account.dataDir);
  }
  if (account.caCertFile) {
    env.NODE_EXTRA_CA_CERTS = path.resolve(baseDir, account.caCertFile);
  }
  return env;
}

export function runBw(
  bwBin: string,
  configPath: string,
  account: AccountConfig,
  args: string[],
  stdinText?: string,
): Promise<string> {
  const env = childEnvFor(account, configPath);
  return new Promise((resolve, reject) => {
    const child = spawn(bwBin, args, {
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    const finish = (err: Error | null, output = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(output);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`bw ${args[0] ?? ""} timed out for account ${account.id}`));
    }, BW_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > BW_MAX_STDOUT_BYTES) {
        child.kill("SIGKILL");
        finish(new Error(`bw ${args[0] ?? ""} output exceeded limit for account ${account.id}`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();
    // bw can exit before it reads a piped login; its stdin then errors, which is not fatal here.
    child.stdin.on("error", () => {});
    child.on("error", () => {
      finish(new Error(`Failed to launch bw for account ${account.id}`));
    });
    child.on("close", (code) => {
      if (code !== 0) {
        finish(
          new Error(
            `bw ${args[0] ?? ""} exited with code ${code ?? "unknown"} for account ${account.id}`,
          ),
        );
        return;
      }
      finish(null, Buffer.concat(chunks).toString("utf8"));
    });
    if (stdinText !== undefined) {
      child.stdin.end(stdinText);
    } else {
      child.stdin.end();
    }
  });
}

/** Reads the CLI's JSON without letting a parse failure quote what it read. */
export function parseBwJson<T>(raw: string, what: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`bw returned unexpected output for ${what}.`);
  }
}

/** Refuses an account whose CLI profile points at another server than the configured one. */
export async function verifyAccountServer(
  bwBin: string,
  configPath: string,
  account: AccountConfig,
): Promise<string | undefined> {
  const raw = await runBw(bwBin, configPath, account, ["status"]);
  const status = parseBwJson<{ status?: string; serverUrl?: string }>(raw, "status");
  if (status.status !== "unlocked") return `the vault is "${status.status ?? "unknown"}"`;
  const using =
    status.serverUrl && URL.canParse(status.serverUrl) ? new URL(status.serverUrl).origin : "";
  if (using !== account.server)
    return `the CLI profile uses ${using || "no server"}, not ${account.server}`;
  return undefined;
}

const lastSyncedAt = new Map<string, number>();

export async function maybeSyncAccount(
  bwBin: string,
  configPath: string,
  account: AccountConfig,
  syncIntervalMs: number,
) {
  if (syncIntervalMs <= 0) return;
  const now = Date.now();
  const prev = lastSyncedAt.get(account.id) ?? 0;
  if (now - prev < syncIntervalMs) return;
  await runBw(bwBin, configPath, account, ["sync"]);
  lastSyncedAt.set(account.id, Date.now());
}

export function namespaceItemId(accountId: string, vwItemId: string): string {
  return `${accountId}__${vwItemId}`;
}

export function splitItemId(
  namespaced: string,
): { accountId: string; vwItemId: string } | undefined {
  const sep = namespaced.indexOf("__");
  if (sep <= 0) return undefined;
  const accountId = namespaced.slice(0, sep);
  const vwItemId = namespaced.slice(sep + 2);
  if (!ACCOUNT_ID.test(accountId) || !VW_ITEM_ID.test(vwItemId)) return undefined;
  return { accountId, vwItemId };
}

function itemHttpsOrigins(item: BwItem): string[] {
  const uris = item.login?.uris ?? [];
  const origins = uris
    // The protocol can narrow domain (0) and host (1) to an origin. It cannot honor
    // "starts with", "exact", a regular expression or "never".
    .filter((entry) => entry?.match == null || entry.match === 0 || entry.match === 1)
    .map((entry) => (typeof entry?.uri === "string" ? siteOrigin(entry.uri) : ""))
    .filter((origin) => origin.startsWith("https://"));
  return [...new Set(origins)];
}

export function extractFields(item: BwItem, standardOnly = false): Field[] {
  const fields: Field[] = [];
  const seenLabels = new Set<string>();
  const add = (label: string, value: string, hidden: boolean) => {
    const trimmed = label.trim().slice(0, 64);
    // The client refuses an empty value and anything past 4,096 characters, and would drop the
    // whole login for it, so such a field is left out here instead.
    if (!trimmed || !value || value.length > 4096 || fields.length >= 8) return;
    const key = trimmed.toLowerCase();
    if (seenLabels.has(key)) return;
    seenLabels.add(key);
    fields.push({ label: trimmed, value, hidden });
  };
  if (typeof item.login?.username === "string" && item.login.username.length > 0) {
    add("Username", item.login.username, false);
  }
  if (typeof item.login?.password === "string" && item.login.password.length > 0) {
    add("Password", item.login.password, true);
  }
  if (standardOnly) return fields;
  for (const custom of item.fields ?? []) {
    if (custom.type !== 0 && custom.type !== 1) continue;
    if (typeof custom.name !== "string" || typeof custom.value !== "string") continue;
    add(custom.name, custom.value, custom.type === 1);
  }
  return fields;
}

function itemMatchesCollections(item: BwItem, rule: AccessRule): boolean {
  if (
    rule.organizationId &&
    (item.organizationId !== rule.organizationId || item.reprompt || item.archivedDate)
  )
    return false;
  if (!rule.collections) return true;
  const itemCols = item.collectionIds ?? [];
  return Array.isArray(itemCols) && itemCols.some((col) => rule.collections!.includes(col));
}

export function ruleAllowsSite(rule: AccessRule, origin: string): boolean {
  return !rule.sites || rule.sites.includes(origin);
}

export function ruleAllowsBot(rule: AccessRule, botId: string): boolean {
  return rule.bots === "any" || rule.bots.includes(botId);
}

export function canReadItem(
  config: GatewayConfig,
  accountId: string,
  item: BwItem,
  origin: string,
  botId: string,
): boolean {
  if (item.type !== 1 || item.deletedDate) return false;
  if (!itemHttpsOrigins(item).includes(origin)) return false;
  return config.rules.some(
    (rule) =>
      rule.account === accountId &&
      ruleAllowsBot(rule, botId) &&
      itemMatchesCollections(item, rule) &&
      ruleAllowsSite(rule, origin),
  );
}

export function findSaveRule(
  config: GatewayConfig,
  botId: string,
  origin: string,
): { account: AccountConfig; rule: AccessRule } | undefined {
  for (const rule of config.rules) {
    if (rule.mode !== "rw") continue;
    if (!ruleAllowsBot(rule, botId)) continue;
    if (!ruleAllowsSite(rule, origin)) continue;
    const account = config.accounts.find((entry) => entry.id === rule.account);
    if (account) return { account, rule };
  }
  return undefined;
}

export async function buildCatalog(
  bwBin: string,
  configPath: string,
  config: GatewayConfig,
  syncIntervalMs: number,
) {
  type CatalogItem = {
    id: string;
    title: string;
    urls: string[];
    fields: Array<{ label: string; hidden: boolean }>;
    revision: number;
    code?: true;
  };
  // All accounts share the catalog request deadline.
  const perAccount = await Promise.all(
    config.accounts.map(async (account): Promise<CatalogItem[]> => {
      const accountRules = config.rules.filter((rule) => rule.account === account.id);
      if (!accountRules.length) return [];
      await maybeSyncAccount(bwBin, configPath, account, syncIntervalMs);
      const collection = accountRules[0]?.organizationId
        ? accountRules[0].collections?.[0]
        : undefined;
      const raw = await runBw(bwBin, configPath, account, [
        "list",
        "items",
        ...(collection ? ["--collectionid", collection] : []),
      ]);
      const items = parseBwJson<BwItem[]>(raw, `${account.id}'s items`);
      // An empty catalog makes Rakazo drop the account's mirrored logins, so odd output must fail.
      if (!Array.isArray(items))
        throw new Error(`bw returned unexpected output for ${account.id}.`);
      const listed: CatalogItem[] = [];
      for (const item of items) {
        if (item.type !== 1 || item.deletedDate || !VW_ITEM_ID.test(item.id)) continue;
        const matchingRules = accountRules.filter((rule) => itemMatchesCollections(item, rule));
        if (!matchingRules.length) continue;
        const itemOrigins = itemHttpsOrigins(item);
        const allowedOrigins = itemOrigins.filter((origin) =>
          matchingRules.some((rule) => ruleAllowsSite(rule, origin)),
        );
        if (!allowedOrigins.length) continue;
        const fields = extractFields(item, Boolean(matchingRules[0]?.organizationId)).map(
          ({ label, hidden }) => ({ label, hidden }),
        );
        if (!fields.length) continue;
        const id = namespaceItemId(account.id, item.id);
        if (!ID.test(id)) continue;
        const title = (item.name ?? "").trim().slice(0, 200) || allowedOrigins[0]!;
        const hasCode =
          typeof item.login?.totp === "string" && Boolean(parseTotpSpec(item.login.totp));
        const revision = createHash("sha256")
          .update(JSON.stringify([title, allowedOrigins, fields, hasCode]))
          .digest()
          .readUInt32BE(0);
        listed.push({
          id,
          title,
          urls: allowedOrigins.slice(0, 20),
          fields,
          revision,
          ...(hasCode && { code: true as const }),
        });
      }
      return listed;
    }),
  );
  const hasSaves = config.rules.some((rule) => rule.mode === "rw");
  return { items: perAccount.flat(), saves: hasSaves };
}

export function buildBwLoginPayload(
  login: { title: string; fields: Field[] },
  origin: string,
  rule: AccessRule,
) {
  let username: string | null = null;
  let password: string | null = null;
  const customFields: Array<{ name: string; value: string; type: 0 | 1 }> = [];
  for (const field of login.fields) {
    const label = field.label.trim();
    if (username === null && !field.hidden && label === "Username") {
      username = field.value;
    } else if (password === null && field.hidden && label === "Password") {
      password = field.value;
    } else {
      customFields.push({ name: label, value: field.value, type: field.hidden ? 1 : 0 });
    }
  }
  return {
    type: 1,
    name: login.title.trim() || origin,
    ...(rule.saveOrganizationId && { organizationId: rule.saveOrganizationId }),
    ...(rule.saveCollectionId && { collectionIds: [rule.saveCollectionId] }),
    login: {
      uris: [{ match: null, uri: origin }],
      username,
      password,
      totp: null,
    },
    ...(customFields.length && { fields: customFields }),
  };
}
