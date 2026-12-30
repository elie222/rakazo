import { toUSVString } from "node:util";
import { mcpOAuthEnvReferences } from "@rakazo/contracts";
import type { OAuthMaterial } from "./mcp-oauth.js";

export function mcpBearerHeader(secret: string): string {
  return secret.startsWith("Bearer ") ? secret : `Bearer ${secret}`;
}

/** Values that must never appear in model-visible tool results or errors. */
export function oauthMaterialSecrets(material: OAuthMaterial): string[] {
  const values: string[] = [];
  const add = (value: string | undefined) => addSecret(values, value);
  add(material.secret);
  if (material.queryAuth) {
    const { secret } = material.queryAuth;
    add(secret);
    const form = new URLSearchParams({ q: secret }).toString().slice(2);
    const scalar = toUSVString(secret);
    add(scalar);
    const component = encodeURIComponent(scalar);
    // RFC 3986 escapes punctuation that encodeURIComponent leaves literal.
    const strict = component.replace(
      /[!'()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    // Proxies may serialize spaces as either "+" or "%20".
    for (const spelling of [form.replaceAll("+", "%20"), component, strict]) {
      add(spelling);
      add(spelling.replaceAll("%20", "+"));
    }
  }
  add(material.oauth?.tokens?.access_token);
  add(material.oauth?.tokens?.refresh_token);
  add(material.oauthClient?.client_secret);
  const client = material.oauth?.clientInformation;
  if (client && "client_secret" in client && typeof client.client_secret === "string") {
    add(client.client_secret);
  }
  for (const [key, value] of Object.entries(material.headers ?? {})) {
    // Custom key headers can carry credentials even when their values are short.
    if (isAuthHeaderKey(key) || /(?:^|[-_])key$/i.test(key) || isConfiguredSecret(key, value))
      add(value.trim());
  }
  for (const [key, value] of Object.entries(material.env ?? {})) {
    if (isConfiguredSecret(key, value)) add(value);
  }
  // A file without references is a literal credential (for example a service-account key).
  // One that uses references is covered by the grant values it embeds.
  for (const content of Object.values(material.files ?? {})) {
    if (
      mcpOAuthEnvReferences(content).fields.length === 0 &&
      looksLikeSecretValue(content, { allowNumeric: false })
    )
      add(content);
  }
  return [...new Set(values)];
}

/** Registers a credential and, for a Bearer or Basic value, the credential on its own. */
function addSecret(values: string[], value: string | undefined): void {
  if (!value) return;
  values.push(value);
  const bearer = value.match(/^(?:Bearer|Basic)\s+(\S.*)$/i);
  if (bearer?.[1]) values.push(bearer[1]);
}

/** Credentials in stdio launch arguments, which the process can echo in output and errors. */
export function launchArgSecrets(args: string[]): string[] {
  const values: string[] = [];
  const add = (value: string | undefined) => addSecret(values, value);
  const addAssignment = (assignment: string) => {
    const match = assignment.match(/^([A-Za-z_][\w.-]*)=([\s\S]*)$/);
    if (match?.[1] && match[2] && isLaunchSecret(match[1], match[2])) add(match[2]);
  };
  for (const [index, arg] of args.entries()) {
    for (const url of urlsIn(arg)) values.push(...urlSecrets(url));
    const flag = arg.match(/^--?([A-Za-z][\w.-]*)(?:=([\s\S]*))?$/);
    if (!flag?.[1]) {
      addAssignment(arg);
      continue;
    }
    const name = flag[1];
    const next = args[index + 1];
    const value = flag[2] ?? (next?.startsWith("-") ? undefined : next);
    if (!value) continue;
    const normalized = snakeName(name);
    if (name === "H" || normalized === "header") {
      const header = value.match(/^([^:]+):\s*([\s\S]*)$/);
      if (!header?.[1] || !header[2]) continue;
      const [, headerName, headerValue] = header;
      // `--header Authorization:Bearer <token>` splits the token into the next argument, which
      // may itself start with "-"; only an argument shaped like a flag is not the token.
      if (isAuthHeaderKey(headerName) && /^bearer$/i.test(headerValue)) {
        const token = args[index + 2];
        if (flag[2] === undefined && !/^(--|-.$)/.test(token ?? "")) add(token);
      } else if (
        isAuthHeaderKey(headerName) ||
        // Custom auth headers (an API gateway's subscription key) have no standard name, so any
        // header but the content-negotiation ones follows the configured-header rule.
        (!/^(accept|content|user-agent|cache-control|connection|host)/i.test(headerName.trim()) &&
          isLaunchSecret(headerName, headerValue))
      ) {
        add(headerValue);
      }
    } else if (name === "e" || normalized === "env") {
      addAssignment(value);
    } else if (name.length === 1) {
      // `-y` (as in `npx -y <package>`) takes no value; what follows it is the package.
      if (name !== "y" && looksLikeOpaqueToken(value)) add(value);
    } else if (isCredentialArg(name, value)) {
      add(value);
    }
  }
  return [...new Set(values)];
}

/** An assignment or header value: the configured env/header rule, or a credential name. */
function isLaunchSecret(name: string, value: string): boolean {
  return isConfiguredSecret(snakeName(name), value) || isCredentialArg(name, value);
}

/** A flag, query, or header value under a credential name. Only explicit credential names
 * (`api_key`, `password`, `access_key`) take numeric values, so `?key=0` cannot redact every zero. */
function isCredentialArg(name: string, value: string): boolean {
  const normalized = snakeName(name);
  return (
    isCredentialName(normalized) &&
    looksLikeSecretValue(value, {
      allowNumeric: isExplicitCredentialKey(normalized) || NAMED_KEY.test(normalized),
    })
  );
}

/** Key names that say which credential they hold (`access_key`, not a bare `key`). */
const NAMED_KEY = /(?:^|_)(access_key|private_key|secret_key)$/;

/** Flag and query names that carry a credential (`api_key`, `token`, `client_auth`, `pat`). */
function isCredentialName(normalized: string): boolean {
  return (
    isExplicitCredentialKey(normalized) ||
    isAmbiguousCredentialKey(normalized) ||
    NAMED_KEY.test(normalized) ||
    /^(key|pat|auth)$/.test(normalized) ||
    // `--client-auth <token>`, but not a switch such as `--no-auth`, whose next argument is not its value.
    (/_auth$/.test(normalized) && !/^(no|disable|enable|skip|use|require)_/.test(normalized))
  );
}

/** `apiKey`, `APIKey`, `api.key` and `api-key` → `api_key`, so they match the snake_case rules. */
function snakeName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])|([A-Z])([A-Z][a-z])/g, (_, a, b, c, d) =>
      a ? `${a}_${b}` : `${c}_${d}`,
    )
    .toLowerCase()
    .replace(/[-.]/g, "_");
}

/** A one-letter flag's value is a credential only when it reads like a generated token,
 * not a word, path, or number. */
function looksLikeOpaqueToken(value: string): boolean {
  return /^[\w+=.-]{16,}$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value);
}

/** Each whitespace- or quote-separated word containing `scheme://`, from the scheme on. A scan,
 * not a global regex, so a long argument cannot make matching quadratic. */
function urlsIn(text: string): string[] {
  const urls: string[] = [];
  for (const word of text.split(/[\s"'<>]+/)) {
    const separator = word.indexOf("://");
    let start = separator;
    while (start > 0 && /[a-z\d+.-]/i.test(word.charAt(start - 1))) start--;
    while (start < separator && !/[a-z]/i.test(word.charAt(start))) start++;
    if (start < separator) urls.push(word.slice(start));
  }
  return urls;
}

/** The userinfo of a URL (`user:password@`, or a bare token as the user) and its
 * credential-named query values. */
function urlSecrets(text: string): string[] {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return [];
  }
  const values: string[] = [];
  const addEncoded = (value: string) => values.push(value, decodeURIComponentSafe(value));
  if (url.password) addEncoded(url.password);
  // An HTTP(S) user name without a password is how a token is passed (`https://<token>@host`);
  // otherwise, as for `ssh://git@host` or `user:password@`, it counts only when it reads like one.
  const username = decodeURIComponentSafe(url.username);
  if (
    !url.password && /^https?:$/.test(url.protocol)
      ? username.length >= MIN_NEUTRAL_SECRET_LENGTH
      : looksLikeOpaqueToken(username)
  )
    addEncoded(url.username);
  for (const pair of url.search.slice(1).split("&")) {
    const [[key, value] = []] = new URLSearchParams(pair);
    if (!key || !value) continue;
    // Both the decoded value and its spelling in the argument, which the server may echo.
    if (isCredentialArg(key, value)) {
      addSecret(values, value);
      values.push(pair.slice(pair.indexOf("=") + 1));
    }
  }
  return values;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Redaction replaces substrings, so a short value under a neutral name would mangle output. */
const MIN_NEUTRAL_SECRET_LENGTH = 8;

/** A user can put a credential under any env or header name, so only short or ordinary
 * config values under names that do not say credential stay visible. */
function isConfiguredSecret(key: string, value: string): boolean {
  if (isExplicitCredentialKey(key)) return looksLikeSecretValue(value, { allowNumeric: true });
  if (!looksLikeSecretValue(value, { allowNumeric: false })) return false;
  return isAmbiguousCredentialKey(key) || value.trim().length >= MIN_NEUTRAL_SECRET_LENGTH;
}

/** Headers whose values are credentials even when short (e.g. Cookie, X-Session). */
function isAuthHeaderKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/-/g, "_");
  return (
    normalized === "authorization" ||
    normalized === "proxy_authorization" ||
    normalized === "cookie" ||
    normalized === "set_cookie" ||
    normalized === "x_session" ||
    normalized === "x_api_key" ||
    normalized === "api_key" ||
    normalized === "x_auth_token"
  );
}

/** Explicit credential keys (access_token, api_key, …); numeric values stay redacted. */
function isExplicitCredentialKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/-/g, "_");
  if (isAuthHeaderKey(key)) return true;
  return /(?:^|_)(secret|password|credential|access_token|refresh_token|id_token|auth_token|session_token|session_id|session_key|session_secret|api_key|api_token)$/.test(
    normalized,
  );
}

/** Ambiguous *_token keys where numeric-only values are usually config, not secrets. */
function isAmbiguousCredentialKey(key: string): boolean {
  if (isExplicitCredentialKey(key)) return false;
  const normalized = key.toLowerCase().replace(/-/g, "_");
  if (/(?:^|_)token$/.test(normalized)) {
    return !/(timeout|ttl|max|count|type|mode|name)$/.test(normalized);
  }
  return false;
}

/**
 * Values under credential-shaped keys must look like secrets before entering
 * global substring redaction. Ordinary enums such as "production" or "oauth"
 * would otherwise corrupt unrelated tool output. Numeric-only filtering applies
 * only to ambiguous keys — explicit carriers still register OTP-like tokens.
 */
export function looksLikeSecretValue(
  value: string,
  options: { allowNumeric?: boolean } = {},
): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (COMMON_CONFIG_VALUES.has(trimmed.toLowerCase())) return false;
  if (!options.allowNumeric && /^\d+(\.\d+)?$/.test(trimmed)) return false;
  return true;
}

const COMMON_CONFIG_VALUES = new Set([
  "production",
  "development",
  "staging",
  "test",
  "testing",
  "oauth",
  "openid",
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "none",
  "null",
  "debug",
  "info",
  "warn",
  "error",
  "http",
  "https",
  "local",
  "localhost",
  "enabled",
  "disabled",
  "default",
  "auto",
  "manual",
  "read",
  "write",
  "sync",
  "async",
]);
