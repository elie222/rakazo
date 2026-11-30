import type {
  ModelCatalogEntry,
  ModelRoleChoice,
  ModelRoleSettings,
  ModelRoleView,
  SettingsScope,
} from "@rakazo/contracts";
import { modelRoleChoiceKey } from "@rakazo/contracts";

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
      if (queue.tail === write) pendingWrites.delete(scopeKey);
    },
  };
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

/** An organization model among a main model's choices, told apart from connections by its key. */
const ORGANIZATION_CHOICE = "organization:";

export const organizationChoiceKey = (connectionId: string) =>
  `${ORGANIZATION_CHOICE}${connectionId}`;

/** The organization connection a choice key names, or null for any other model. */
export const organizationChoiceId = (key: string | undefined) =>
  key?.startsWith(ORGANIZATION_CHOICE) ? key.slice(ORGANIZATION_CHOICE.length) : null;

/**
 * Selects an organization model for the main model, or clears it. A replacing model is saved
 * first, and the selection changes only once that save is confirmed, so a failed save leaves the
 * organization model running.
 */
export async function switchOrganizationModel(
  pick: { id: string | null; next?: ModelRoleChoice },
  role: {
    setPrimary: (choice: ModelRoleChoice) => Promise<unknown>;
    snapshot: () => ModelRoleState;
    select: (id: string | null) => Promise<unknown>;
  },
) {
  if (pick.next) {
    await role.setPrimary(pick.next);
    const { settings, error } = role.snapshot();
    if (!settings?.primary || !sameModelRoleChoice(settings.primary, pick.next))
      throw new Error(error ?? "Could not save models");
  }
  await role.select(pick.id);
}
