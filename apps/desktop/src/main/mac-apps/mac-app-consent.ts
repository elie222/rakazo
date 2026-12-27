import { rm } from "node:fs/promises";
import { bestEffort } from "@rakazo/logging";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";

const MAX_FILE_BYTES = 64 * 1024;

type Grants = Map<string, Set<string>>;

async function readGrants(file: string): Promise<Grants> {
  const grants: Grants = new Map();
  const raw = await readPrivateFile(file, MAX_FILE_BYTES);
  try {
    const saved: unknown = raw === null ? null : JSON.parse(raw);
    if (!saved || typeof saved !== "object") return grants;
    for (const [origin, kinds] of Object.entries(saved)) {
      if (!Array.isArray(kinds)) continue;
      grants.set(origin, new Set(kinds.filter((kind) => typeof kind === "string")));
    }
  } catch {
    // An unreadable file grants nothing.
  }
  return grants;
}

/**
 * Which servers may use which of the Mac's own apps. macOS grants Mail, Messages and the rest to
 * the desktop app as a whole, so each server needs its own yes. Only the native prompt adds one;
 * the page can neither read nor set it.
 */
export function createMacAppConsent(deps: {
  file: string;
  /** The native prompt. Resolves true only when the person clicks Allow. */
  confirm: (host: string, kind: string) => Promise<boolean>;
  onChange?: () => void;
}) {
  let grants: Grants | undefined;
  let loading: Promise<Grants> | undefined;
  let writes: Promise<void> = Promise.resolve();
  const prompts = new Map<string, Promise<boolean>>();
  /** Bumped on every revoke, so an Allow answered after one is ignored. */
  const revocations = new Map<string, number>();

  const load = () => {
    loading ??= readGrants(deps.file).then((read) => {
      grants = read;
      deps.onChange?.();
      return read;
    });
    return loading;
  };

  function save(saved: Grants) {
    const contents = JSON.stringify(
      Object.fromEntries([...saved].map(([origin, kinds]) => [origin, [...kinds]])),
    );
    const run = () => writePrivateFile(deps.file, contents);
    // Each write holds the whole set, so it goes ahead whether or not the one before it failed.
    writes = writes.then(run, run);
    return writes;
  }

  function ask(origin: string, kind: string) {
    const key = `${origin} ${kind}`;
    let prompt = prompts.get(key);
    if (!prompt) {
      prompt = bestEffort("ask for Mac app access", deps.confirm(new URL(origin).host, kind))
        .then((allowed) => allowed === true)
        .finally(() => prompts.delete(key));
      prompts.set(key, prompt);
    }
    return prompt;
  }

  return {
    load,
    /** Whether this server may use this app now. False until the saved answers have loaded. */
    allows(origin: string, kind: string) {
      return grants?.get(origin)?.has(kind) === true;
    },
    /** Whether this server may use any of the Mac's apps, for the menu's revoke item. */
    hasAny(origin: string) {
      return (grants?.get(origin)?.size ?? 0) > 0;
    },
    /** Asks with the native prompt unless this server already has this app. */
    async authorize(origin: string, kind: string) {
      const saved = await load();
      if (saved.get(origin)?.has(kind)) return true;
      const seen = revocations.get(origin);
      if (!(await ask(origin, kind)) || revocations.get(origin) !== seen) return false;
      const kinds = saved.get(origin) ?? new Set();
      if (kinds.has(kind)) return true;
      kinds.add(kind);
      saved.set(origin, kinds);
      try {
        await save(saved);
      } catch (error) {
        kinds.delete(kind);
        if (kinds.size === 0) saved.delete(origin);
        throw error;
      }
      deps.onChange?.();
      return true;
    },
    /** Takes back every app this server was allowed. */
    async revoke(origin: string) {
      const saved = await load();
      revocations.set(origin, (revocations.get(origin) ?? 0) + 1);
      if (!saved.delete(origin)) return;
      deps.onChange?.();
      // A grant left on disk would come back on the next launch, so fail closed.
      await save(saved).catch(async (error) => {
        await bestEffort("remove Mac app access", rm(deps.file, { force: true }));
        throw error;
      });
    },
  };
}

export type MacAppConsent = ReturnType<typeof createMacAppConsent>;
