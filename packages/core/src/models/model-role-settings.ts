import type {
  ModelCatalogEntry,
  ModelRole,
  ModelRoleChoice,
  ModelRoleSettings,
  ModelRoleView,
  RpcOutput,
  SettingsScope,
  ThinkingLevel,
} from "@rakazo/contracts";
import { canAddModelRoleChoice, modelRoleChoiceKey, modelSupportsRole } from "@rakazo/contracts";

/** The same model on another connection is another row. */
export function sameModelRoleChoice(left: ModelRoleChoice, right: ModelRoleChoice): boolean {
  return modelRoleChoiceKey(left) === modelRoleChoiceKey(right);
}

/** Account settings lead with connecting a model until the account has a way to run one. */
export function isFirstModelConnection(
  scope: SettingsScope,
  needsModel: boolean | undefined,
  connectionCount: number,
): boolean {
  return scope === "account" && needsModel === true && connectionCount === 0;
}

export interface ModelRoleTransport {
  load(): Promise<ModelRoleView>;
  catalog(): Promise<ModelCatalogEntry[]>;
  save(patch: Partial<ModelRoleSettings>): Promise<ModelRoleView>;
}
export type ModelRoleState = {
  settings: ModelRoleView | null;
  catalog: ModelCatalogEntry[];
  busy: boolean;
  /** The last load failed, so the shown settings may be outdated and cannot be edited. */
  stale: boolean;
  error: string | null;
};

type SaveQueue = { tail: Promise<void>; failures: number };
const pendingWrites = new Map<string, SaveQueue>();

export const MODEL_ROLE_CATALOG_STALE_MS = 5 * 60_000;

/** Approval includes decision models; computer reuses the main catalogue filtered to image models. */
export function modelRoleCatalogRole(role: ModelRole): "approval" | "main" {
  return role === "approval" ? "approval" : "main";
}

function filterModelRoleCatalog(
  role: ModelRole,
  entries: ModelCatalogEntry[],
): ModelCatalogEntry[] {
  return role === "computer"
    ? entries.filter((entry) => !entry.cliSetup && modelSupportsRole(entry, role))
    : entries;
}

/**
 * Wraps `createModelRoleSettings` with shared catalogue reuse, role filtering, and stale-cache
 * fallback so web and mobile stay identical.
 */
export function createCachedModelRoleSettings(options: {
  role: ModelRole;
  scopeKey: string;
  cachedSettings: ModelRoleView | undefined;
  cachedCatalog: ModelCatalogEntry[] | undefined;
  loadSettings: () => Promise<ModelRoleView>;
  loadCatalog: () => Promise<ModelCatalogEntry[]>;
  getCachedCatalog: () => ModelCatalogEntry[] | undefined;
  saveSettings: (patch: Partial<ModelRoleSettings>) => Promise<ModelRoleView>;
}) {
  const { role, scopeKey, cachedSettings, cachedCatalog } = options;
  let catalogFailed = false;
  const forRole = (entries: ModelCatalogEntry[]) => filterModelRoleCatalog(role, entries);
  const controller = createModelRoleSettings(
    {
      load: options.loadSettings,
      catalog: async () => {
        catalogFailed = false;
        try {
          return forRole(await options.loadCatalog());
        } catch (error) {
          const cached = options.getCachedCatalog();
          catalogFailed = !cached;
          if (!cached) throw error;
          return forRole(cached);
        }
      },
      save: options.saveSettings,
    },
    scopeKey,
    cachedSettings && cachedCatalog
      ? { settings: cachedSettings, catalog: forRole(cachedCatalog) }
      : undefined,
  );
  return {
    controller,
    /** Reloads when another role's retry restores a shared catalogue that failed on this row. */
    onCatalogUpdated(updatedAt: number) {
      if (updatedAt && catalogFailed && controller.snapshot().stale) void controller.load();
    },
  };
}

/**
 * Shared web/native lifecycle. Writes finish in their original scope; stale loads cannot win.
 * `initial` is what this scope showed last time, shown while the first load refreshes it.
 */
export function createModelRoleSettings(
  transport: ModelRoleTransport,
  scopeKey: string,
  initial?: { settings: ModelRoleView; catalog: ModelCatalogEntry[] },
) {
  let state: ModelRoleState = {
    settings: initial?.settings ?? null,
    catalog: initial?.catalog ?? [],
    busy: !initial,
    stale: false,
    error: null,
  };
  let generation = 0;
  let confirmed: ModelRoleView | null = initial?.settings ?? null;
  let loading: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<ModelRoleState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  async function fetchSettings(current: number) {
    try {
      await pendingWrites.get(scopeKey)?.tail;
      const [settings, catalog] = await Promise.all([transport.load(), transport.catalog()]);
      if (current === generation) {
        confirmed = settings;
        publish({ settings, catalog, busy: false, stale: false });
      }
    } catch (error) {
      if (current === generation)
        publish({
          busy: false,
          stale: true,
          error: error instanceof Error ? error.message : "Could not load models",
        });
    }
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => state,
    load() {
      const current = ++generation;
      publish({ busy: true, error: null });
      loading = fetchSettings(current);
      return loading;
    },
    /** A function patch reads the settings as they are once any in-flight load settles. */
    async save(
      update:
        | Partial<ModelRoleSettings>
        | ((settings: ModelRoleSettings) => Partial<ModelRoleSettings>),
    ) {
      while (state.busy && loading) {
        const settled = loading;
        await settled;
        if (loading === settled) break;
      }
      if (state.busy || state.stale || !state.settings) return;
      const patch = typeof update === "function" ? update(state.settings) : update;
      if (!Object.keys(patch).length) return;
      const current = generation;
      publish({ settings: { ...state.settings, ...patch }, error: null });
      const queue = pendingWrites.get(scopeKey) ?? { tail: Promise.resolve(), failures: 0 };
      const failures = queue.failures;
      const write = queue.tail.then(async () => {
        if (failures !== queue.failures) return;
        try {
          confirmed = await transport.save(patch);
        } catch (error) {
          queue.failures += 1;
          if (current === generation)
            publish({
              settings: confirmed,
              error: error instanceof Error ? error.message : "Could not save models",
            });
        }
      });
      queue.tail = write;
      pendingWrites.set(scopeKey, queue);
      await write;
      if (queue.tail === write) {
        pendingWrites.delete(scopeKey);
        if (current === generation && failures === queue.failures && confirmed)
          publish({ settings: confirmed });
      }
    },
  };
}

type MoreModelSectionRole = "computer" | "image" | "video";

/**
 * Decides whether Computer-use stays inside "More models" (when the main model can already
 * see images) or promotes up front, and which specialized roles appear in "More models".
 */
export function moreModelsSectionState({
  mainRole,
  hasImageModels,
  hasVideoModels,
}: {
  mainRole: Pick<ModelRoleView, "primary" | "deploymentPrimary" | "seesImages"> | null | undefined;
  hasImageModels: boolean;
  hasVideoModels: boolean;
}): {
  mainSeesImages: boolean;
  roles: MoreModelSectionRole[];
  hasMoreModels: boolean;
} {
  const mainChoice = mainRole?.primary ?? mainRole?.deploymentPrimary ?? null;
  // The server answers as runs do. A model it could not check may not see, so computer-use shows up front.
  const mainSeesImages = !mainChoice || mainRole?.seesImages === true;
  const roles: MoreModelSectionRole[] = [
    ...(mainSeesImages ? (["computer"] as const) : []),
    ...(hasImageModels ? (["image"] as const) : []),
    ...(hasVideoModels ? (["video"] as const) : []),
  ];
  return { mainSeesImages, roles, hasMoreModels: roles.length > 0 };
}

export function modelRolePrimaryPatch(current: ModelRoleSettings, primary: ModelRoleChoice | null) {
  return {
    primary,
    backups: primary
      ? current.backups.filter((item) => !sameModelRoleChoice(item, primary))
      : current.backups,
  };
}

/** Resolve the original fallback against the refreshed list. A stale pick must
 * never replace another row, promote a backup or recreate a removed fallback. */
export function modelRoleFallbackPatch(
  current: ModelRoleSettings,
  target: ModelRoleChoice | "add",
  choice: ModelRoleChoice,
): Partial<ModelRoleSettings> {
  const { primary, backups } = current;
  const index =
    target === "add"
      ? backups.length
      : backups.findIndex((item) => sameModelRoleChoice(item, target));
  if (index < 0 || (target !== "add" && sameModelRoleChoice(target, choice))) return {};
  const others = backups.filter((_, i) => i !== index);
  if (!canAddModelRoleChoice(choice, primary ? [primary, ...others] : others)) return {};
  const next = [...backups];
  next[index] = choice;
  return { backups: next };
}

/**
 * The save for a purpose's reordered list, whose first row runs. With a primary set, the
 * primary is sent only when it changes, so editing fallbacks never rewrites the main model.
 */
export function modelRoleListPatch(
  current: ModelRoleSettings,
  list: ModelRoleChoice[],
): Partial<ModelRoleSettings> {
  if (!current.primary) return { backups: list };
  const primary = list[0] ?? null;
  return primary && modelRoleChoiceKey(primary) === modelRoleChoiceKey(current.primary)
    ? { backups: list.slice(1) }
    : { primary, backups: list.slice(1) };
}

/**
 * The save for one row's thinking effort, in that row's place. The primary is sent only
 * when it is the row, so a fallback's effort never rewrites the main model.
 */
export function modelRoleThinkingPatch(
  current: ModelRoleSettings,
  target: ModelRoleChoice,
  level: ThinkingLevel | null,
): Partial<ModelRoleSettings> {
  const withLevel = (item: ModelRoleChoice): ModelRoleChoice =>
    sameModelRoleChoice(item, target) ? { ...item, thinkingLevel: level } : item;
  return current.primary && sameModelRoleChoice(current.primary, target)
    ? { primary: withLevel(current.primary) }
    : { backups: current.backups.map(withLevel) };
}

/** Shared models are offered in the main list this Space actually runs. */
export function organizationModelRoleState(
  role: ModelRole,
  scope: SettingsScope,
  overrides: RpcOutput<"spaceSettings/overrides"> | undefined,
  available: RpcOutput<"models/organizationConnections/available"> | undefined,
) {
  const applies =
    role === "main" && (scope === "space" || (overrides && !overrides.includes("models")));
  const connections = (applies ? available?.connections : undefined) ?? [];
  const selectedId = (applies ? available?.selectedId : undefined) ?? null;
  return {
    connections,
    selectedId,
    selected: connections.find((connection) => connection.id === selectedId),
    loading: role === "main" && (!available || (scope === "account" && !overrides)),
  };
}

const ORGANIZATION_CHOICE = "organization:";

export const organizationChoiceKey = (connectionId: string) =>
  `${ORGANIZATION_CHOICE}${connectionId}`;

/** The organization connection a choice key names, or null for any other model. */
export const organizationChoiceId = (key: string | undefined) =>
  key?.startsWith(ORGANIZATION_CHOICE) ? key.slice(ORGANIZATION_CHOICE.length) : null;
