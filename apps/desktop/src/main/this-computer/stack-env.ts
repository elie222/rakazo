const GENERATED_SECRETS: Record<string, number> = {
  POSTGRES_PASSWORD: 16,
  POSTGRES_APP_PASSWORD: 16,
  BETTER_AUTH_SECRET: 32,
  ENCRYPTION_KEY: 32,
  SCREEN_PROXY_SECRET: 32,
  SANDBOX_SUPERVISOR_TOKEN: 32,
};
const LAUNCH_SUPPLIED = ["RAKAZO_IMAGE_TAG", "RAKAZO_COMPUTER_IMAGE_TAG"];

/**
 * Port of install-images.sh `create_env`: fills the empty secret lines with random
 * hex and keeps everything else verbatim. Image tags are dropped because the app
 * supplies them per launch, so an update never leaves a stale pin behind.
 */
export function renderStackEnv(template: string, randomHex: (bytes: number) => string): string {
  const lines = template.split("\n");
  const rendered: string[] = [];
  for (const line of lines) {
    const separator = line.indexOf("=");
    const name = separator === -1 ? "" : line.slice(0, separator);
    if (line === `${name}=` && Object.hasOwn(GENERATED_SECRETS, name)) {
      rendered.push(`${name}=${randomHex(GENERATED_SECRETS[name]!)}`);
      continue;
    }
    if (LAUNCH_SUPPLIED.includes(name)) continue;
    rendered.push(line);
  }
  return rendered.join("\n");
}

// Secrets a later version added. A stack created before then gets them appended,
// so an update keeps starting (Compose requires them) without touching other lines.
const ADDED_SECRETS = ["POSTGRES_APP_PASSWORD"];

/** The `.env` assignments as Compose reads them: the last assignment of a name wins. */
export function parseStackEnv(env: string): Map<string, string> {
  const values = new Map<string, string>();
  // Consume quoted values across lines so their contents cannot become assignments.
  const assignments = env
    .replace(/^\uFEFF/, "")
    .matchAll(
      /^[\t ]*(?:export[\t ]+)?([^\s=:#]+)[\t ]*[:=]([\t ]*)(?:"((?:\\[\s\S]|[^"\\])*)"(?=[\t ]*(?:#.*)?\r?$)|'((?:\\[\s\S]|[^'\\])*)'(?=[\t ]*(?:#.*)?\r?$)|([^\r\n]*))/gm,
    );
  for (const [, name, gap = "", double, single, bare = ""] of assignments) {
    // An unquoted ` #…` is a comment, but a `#` with no whitespace before it is part of the value.
    const value = double ?? single ?? (gap + bare).replace(/\s+#.*$/, "").trim();
    values.set(name!, value);
  }
  return values;
}

export function missingStackSecrets(
  values: ReadonlyMap<string, string>,
  randomHex: (bytes: number) => string,
): string {
  // Compose uses the last assignment; empty quotes still fail its required-value check.
  return ADDED_SECRETS.filter((name) => (values.get(name) ?? "") === "")
    .map((name) => `${name}=${randomHex(GENERATED_SECRETS[name]!)}\n`)
    .join("");
}

const TEMPLATE_DEFAULT = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/;

/**
 * Template defaults a stack created by an older version lacks, so an update starts it the way a
 * fresh install would. A name the `.env` already assigns, even to nothing, is kept as it is.
 */
export function missingTemplateDefaults(
  values: ReadonlyMap<string, string>,
  template: string,
): string {
  const added = new Set<string>();
  let missing = "";
  for (const line of template.split("\n")) {
    const name = TEMPLATE_DEFAULT.exec(line.trimEnd())?.[1];
    if (!name || values.has(name) || added.has(name) || LAUNCH_SUPPLIED.includes(name)) continue;
    added.add(name);
    missing += `${line.trimEnd()}\n`;
  }
  return missing;
}
