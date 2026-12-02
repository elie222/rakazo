import path from "node:path";

/** The computer environment variable start.sh reads to link folders into the home. */
export const COMPUTER_HOME_LINKS_ENV = "RAKAZO_COMPUTER_HOME_LINKS";

/**
 * Links every computer makes in its home at startup, from SANDBOX_COMPUTER_HOME_LINKS:
 * comma-separated `name=target` entries, where name is one path component and target an absolute
 * path, usually a folder from SANDBOX_COMPUTER_MOUNTS. The computer makes them as the bot user, so
 * bots created later get them too and the supervisor never writes into a home. Returns the
 * trimmed list as the computer reads it.
 */
export function resolveComputerHomeLinks(
  value = process.env.SANDBOX_COMPUTER_HOME_LINKS,
): string | undefined {
  const names = new Set<string>();
  const links = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [rawName = "", ...rest] = entry.split("=");
      const name = rawName.trim();
      const target = rest.join("=").trim();
      const fail = (reason: string) =>
        new Error(`Unsupported SANDBOX_COMPUTER_HOME_LINKS entry "${entry}": ${reason}`);
      if (!name || name === "." || name === ".." || name.includes("/"))
        throw fail("name must be a single file name");
      if (!path.posix.isAbsolute(target)) throw fail("target must be an absolute path");
      // start.sh reads the list as one line.
      if (/[\n\r]/.test(entry)) throw fail("entries cannot span lines");
      if (names.has(name)) throw fail(`duplicate name "${name}"`);
      names.add(name);
      return `${name}=${target}`;
    });
  return links.length ? links.join(",") : undefined;
}
