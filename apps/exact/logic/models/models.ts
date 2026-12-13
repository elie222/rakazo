import type {
  MediaModelRole,
  ModelCatalogEntry,
  ModelCredential,
  ModelDisconnectPreview,
  ModelRole,
  ModelRoleChoice,
  ModelRoleSettings,
  ModelRoleView,
  SettingsScope,
  ThinkingLevel,
} from "@rakazo/contracts";
import type { ConnectedBackupOption } from "@rakazo/contracts/model-backups";
import {
  backupChoiceKey,
  canAddModelRoleChoice,
  canMoveModelRoleRow,
  connectedBackupOptions,
  modelConnectionNames,
  modelRoleChoiceKey,
  withConnectionName,
} from "@rakazo/contracts/model-backups";
import { MAX_MODEL_BACKUPS, MAX_MODEL_CONNECTION_LABEL } from "@rakazo/contracts/model-connections";
import { connectionForModelChoice } from "@rakazo/core/model-providers";
import {
  isFirstModelConnection,
  modelRoleListPatch,
  organizationChoiceId,
  organizationChoiceKey,
  organizationModelRoleState,
  sameModelRoleChoice,
} from "@rakazo/core/model-role-settings";
import {
  catalogEntryFor,
  modelSettingsEditable,
  modelThinkingLevels,
} from "@rakazo/core/model-settings-form";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rethrowBake, rpc, serverBase } from "../api/client.ts";
import { THINKING_LABELS } from "../bots/bot-model.ts";
import {
  connectableProviders,
  connectionNames,
  modelRef,
  unconnectedProviders,
} from "./providers.ts";

type RoleList = Result<"models">["roles"][number];
type MediaPick = Result<"models">["media"][number];

const CREDITS = "Rakazo credits";
const DEFAULT_KEY = "default";

const ROLES: { role: ModelRole; title: string }[] = [
  { role: "main", title: "Main model" },
  { role: "approval", title: "Approval model" },
  { role: "computer", title: "Computer-use model" },
];

const MEDIA: { role: MediaModelRole; title: string }[] = [
  { role: "image", title: "Image model" },
  { role: "video", title: "Video model" },
];

const NOT_LOADED: Result<"models"> = {
  loaded: false,
  customized: false,
  organizationUnknown: false,
  first: false,
  roles: [],
  media: [],
  connections: [],
  providers: [],
};

type RoleRead = {
  view: ModelRoleView;
  catalog: ModelCatalogEntry[];
  options: ConnectedBackupOption[];
  primaryOptions: ConnectedBackupOption[];
};

function modelSettingsTarget(store: Store, spaceId: string, selectedSpaceId = "") {
  const scope: SettingsScope = spaceId ? "space" : "account";
  const request = {
    space: spaceId || selectedSpaceId || undefined,
    base: serverBase(store),
    token: store.get(KEPT.token),
  };
  return { scope, request };
}

type ModelSettingsTarget = ReturnType<typeof modelSettingsTarget>;

async function readOrganizationChoices(store: Store, { scope, request }: ModelSettingsTarget) {
  if (!request.space) return undefined;
  const overrides =
    scope === "account"
      ? await bestEffort(
          "Read the Space's model settings",
          rpc(store, "spaceSettings/overrides", undefined, request),
        )
      : undefined;
  if (scope === "account" && !overrides) return null;
  if (overrides?.includes("models")) return undefined;
  const available = await bestEffort(
    "Read shared models for the Space",
    rpc(store, "models/organizationConnections/available", undefined, request).catch((error) => {
      if (error instanceof ApiError && error.status === 404)
        return { connections: [], selectedId: null, canManage: false };
      throw error;
    }),
  );
  return available ? organizationModelRoleState("main", scope, overrides, available) : null;
}

async function readRole(
  store: Store,
  role: ModelRole,
  credentials: ModelCredential[],
  { scope, request }: ModelSettingsTarget,
): Promise<RoleRead> {
  const [view, catalog] = await Promise.all([
    rpc(store, "models/role", { role, scope }, request),
    rpc(store, "models/forRole", { role }, request),
  ]);
  const options = connectedBackupOptions(catalog, credentials, role === "computer");
  return {
    view,
    catalog,
    options,
    primaryOptions:
      role === "main" ? connectedBackupOptions(catalog, credentials, false, true) : options,
  };
}

const listOf = (settings: ModelRoleSettings) =>
  settings.primary ? [settings.primary, ...settings.backups] : settings.backups;

const choiceOf = (option: ConnectedBackupOption): ModelRoleChoice => ({
  provider: option.provider,
  modelId: option.modelId,
  ...(option.creditOfferingId ? { creditOfferingId: option.creditOfferingId } : {}),
  ...(option.credentialId ? { credentialId: option.credentialId } : {}),
});

function canMoveRow(
  rows: ModelRoleChoice[],
  index: number,
  target: number,
  first: number,
  credentials: ModelCredential[],
) {
  return (
    index >= first &&
    canMoveModelRoleRow(
      rows,
      index,
      target,
      first,
      (row) => connectionForModelChoice(credentials, row)?.authKind === "cli",
    )
  );
}

function roleList(
  spec: { role: ModelRole; title: string },
  { view, catalog, options, primaryOptions }: RoleRead,
  credentials: ModelCredential[],
  mainSeesImages: boolean | undefined,
  organization?: ReturnType<typeof organizationModelRoleState>,
): Omit<RoleList, "connectable"> {
  const entryFor = (choice: ModelRoleChoice) =>
    catalogEntryFor(catalog, choice.provider, choice.modelId);
  const optionFor = (choice: ModelRoleChoice) =>
    primaryOptions.find((option) =>
      choice.credentialId
        ? modelRoleChoiceKey(option) === modelRoleChoiceKey(choice)
        : backupChoiceKey(option) === backupChoiceKey(choice),
    );
  const modelLabel = (choice: ModelRoleChoice) =>
    entryFor(choice)?.label ?? optionFor(choice)?.label ?? choice.modelId;
  const connectionFor = (choice: ModelRoleChoice) => connectionForModelChoice(credentials, choice);
  const names = (choice: ModelRoleChoice) =>
    modelConnectionNames(
      entryFor(choice) ?? {
        provider: choice.provider,
        providerName: optionFor(choice)?.providerName ?? choice.provider,
      },
      choice.credentialId ? connectionFor(choice) : undefined,
    );
  const connectionName = (choice: ModelRoleChoice) =>
    choice.creditOfferingId ? CREDITS : names(choice).connectionName;

  const rows = listOf(view);
  const shared = organization?.selected;
  const sharedId = organization?.selectedId;
  const sharedKey = sharedId ? organizationChoiceKey(sharedId) : "";
  const primary = sharedId ? null : view.primary;
  const displayedRows = sharedId ? view.backups : rows;
  const first = sharedId && view.primary ? 1 : 0;
  const levels =
    spec.role === "main" && primary
      ? modelThinkingLevels(connectionFor(primary), entryFor(primary), primary.modelId).filter(
          (level) => level !== "off",
        )
      : [];
  const thinking = primary?.thinkingLevel ?? "";
  const deployment = view.deploymentPrimary ?? null;
  const deploymentName = deployment ? modelLabel(deployment) : "";
  const included = view.deploymentIncluded ? "Included" : "";
  const fallbackLabel =
    spec.role !== "computer" || mainSeesImages === undefined
      ? "Choose a model"
      : mainSeesImages
        ? "Same as main model"
        : "Choose a model that can see the screen";
  const choice = (option: ConnectedBackupOption) => ({
    key: modelRoleChoiceKey(option),
    title: withConnectionName(option.label, option.connectionName),
  });
  return {
    role: spec.role,
    title: spec.title,
    empty: deploymentName || fallbackLabel,
    emptyDetail: deployment ? included || names(deployment).providerName : "",
    primaryKey: sharedKey || (primary ? modelRoleChoiceKey(primary) : ""),
    sharedPrimary: Boolean(sharedId),
    rows: [
      ...(sharedId
        ? [
            {
              key: sharedKey,
              model: shared?.label ?? "Shared model unavailable",
              detail: shared ? "Organization" : "",
              connectionId: "",
              modelRef: "",
              canMoveUp: false,
              canMoveDown: false,
              replacements: [],
            },
          ]
        : []),
      ...displayedRows.map((row, index) => {
        const connection = connectionFor(row);
        const position = index + first;
        const level = index === 0 && primary && thinking && levels.length ? thinking : "";
        const key = modelRoleChoiceKey(row);
        const others = rows.filter((choice) => modelRoleChoiceKey(choice) !== key);
        return {
          key,
          model: modelLabel(row),
          detail: [
            connectionName(row),
            ...(level ? [`Thinking: ${THINKING_LABELS[level as ThinkingLevel]}`] : []),
          ].join(", "),
          connectionId: connection?.id ?? "",
          modelRef:
            connection && modelSettingsEditable(connection, entryFor(row), row.modelId)
              ? modelRef(row.modelId)
              : "",
          canMoveUp: canMoveRow(rows, position, position - 1, first, credentials),
          canMoveDown: canMoveRow(rows, position, position + 1, first, credentials),
          replacements:
            index === 0 && primary
              ? []
              : options
                  .filter(
                    (option) =>
                      modelRoleChoiceKey(option) !== key && canAddModelRoleChoice(option, others),
                  )
                  .map(choice),
        };
      }),
    ],
    options: [
      ...(spec.role !== "main" && deployment
        ? [
            {
              key: DEFAULT_KEY,
              title: included ? withConnectionName(deploymentName, included) : deploymentName,
            },
          ]
        : []),
      ...primaryOptions.map(choice),
      ...(organization?.connections ?? []).map((connection) => ({
        key: organizationChoiceKey(connection.id),
        title: withConnectionName(connection.label, "Organization"),
      })),
    ],
    fallbacks: options.filter((option) => canAddModelRoleChoice(option, rows)).map(choice),
    canAdd: Boolean(sharedId || primary || deployment) && view.backups.length < MAX_MODEL_BACKUPS,
    thinking,
    levels: levels.length
      ? [
          { key: "", title: "Default" },
          ...levels.map((level) => ({ key: level, title: THINKING_LABELS[level] })),
        ]
      : [],
  };
}

function mediaPicks(view: Awaited<ReturnType<typeof readMedia>>): MediaPick[] {
  if (!view) return [];
  return MEDIA.flatMap(({ role, title }) => {
    const { options, selected } = view[role];
    if (!options.length) return [];
    const shown = options.find(
      (option) =>
        option.credentialId === selected?.credentialId && option.modelId === selected.modelId,
    );
    return [
      {
        role,
        title,
        selectedKey: shown ? mediaKey(shown) : "",
        selectedTitle: shown ? withConnectionName(shown.label, shown.connectionLabel) : "",
        options: options.map((option) => ({
          key: mediaKey(option),
          title: withConnectionName(option.label, option.connectionLabel),
        })),
      },
    ];
  });
}

const mediaKey = (choice: { credentialId: string; modelId: string }) =>
  JSON.stringify([choice.credentialId, choice.modelId]);

async function readMedia(store: Store, { scope, request }: ModelSettingsTarget) {
  try {
    return await rpc(store, "models/media", { scope }, request);
  } catch (error) {
    rethrowBake(error);
    // Without it only the image and video rows are missing.
    console.warn("Could not read the media models.", error);
    return null;
  }
}

/** The disconnect question's warning, worded as the other clients word it. */
function disconnectWarning(preview: ModelDisconnectPreview | null): string {
  if (!preview) return "";
  const parts: string[] = [];
  if (preview.mainModel && preview.otherChoice)
    parts.push(
      "Reconnecting will not restore the main model choice or other choices that use this connection.",
    );
  else if (preview.mainModel)
    parts.push("Reconnecting will not restore the main model choice that uses this connection.");
  else if (preview.otherChoice)
    parts.push("Reconnecting will not restore saved model choices that use this connection.");
  if (preview.usedBy.length) {
    const names = preview.usedBy.join(", ");
    const more = preview.usedByTotal - preview.usedBy.length;
    parts.push(
      more > 0
        ? `${names} and ${more} more may stop until you reconnect.`
        : `${names} may stop until you reconnect.`,
    );
  } else if (preview.usedByTotal > 0) {
    parts.push("Bots and routines that rely on this connection may stop.");
  }
  return parts.join(" ");
}

async function credentialOf(store: Store, id: string): Promise<ModelCredential> {
  const credentials = await rpc(store, "models/credentials", undefined);
  const credential = credentials.find((entry) => entry.id === id);
  if (!credential) throw new Refusal("This connection is gone.");
  return credential;
}

export const modelsSources: Pick<
  Sources,
  | "models"
  | "setModelRole"
  | "setMediaModel"
  | "renameModelConnection"
  | "askDisconnectModel"
  | "disconnectModel"
> = {
  models: async ([signedIn, spaceId, selectedSpaceId], store) => {
    if (!signedIn) return NOT_LOADED;
    const target = modelSettingsTarget(store, spaceId, selectedSpaceId);
    if (
      spaceId &&
      !(await rpc(store, "spaceSettings/overrides", undefined, target.request)).includes("models")
    )
      return { ...NOT_LOADED, loaded: true };
    const [me, catalog, credentials, media, organization] = await Promise.all([
      spaceId ? null : rpc(store, "me", {}, target.request),
      spaceId ? [] : rpc(store, "models/list", undefined, target.request),
      rpc(store, "models/credentials", undefined, target.request),
      readMedia(store, target),
      readOrganizationChoices(store, target),
    ]);
    const all = connectableProviders(catalog);
    const providers = all.map((provider) => ({ key: provider.key, title: provider.name }));
    if (
      me &&
      organization !== null &&
      !organization?.connections.length &&
      isFirstModelConnection("account", me.needsModel, credentials.length)
    )
      return { ...NOT_LOADED, loaded: true, customized: true, first: true, providers };
    const reads = await Promise.all(
      ROLES.map(({ role }) => readRole(store, role, credentials, target)),
    );
    const main = reads[0]?.view;
    const mainSeesImages =
      organization === null
        ? undefined
        : organization?.selectedId
          ? organization.selected?.supportsImages
          : !main?.primary || main.seesImages === true;
    const connectable = unconnectedProviders(all, credentials).map((provider) => ({
      key: provider.key,
      title: provider.name,
    }));
    return {
      loaded: true,
      customized: true,
      organizationUnknown: organization === null,
      first: false,
      roles: ROLES.map((spec, index) => ({
        ...roleList(
          spec,
          reads[index] as RoleRead,
          credentials,
          mainSeesImages,
          spec.role === "main" ? (organization ?? undefined) : undefined,
        ),
        connectable,
      })),
      media: mediaPicks(media),
      connections: (spaceId ? [] : credentials)
        .map((credential) => {
          const { providerName, connectionName } = connectionNames(catalog, credential);
          return {
            id: credential.id,
            name: connectionName,
            detail: credential.reconnectRequired
              ? "Sign in again"
              : connectionName.startsWith(providerName)
                ? ""
                : providerName,
            label: credential.label,
            oauth: credential.authKind === "oauth",
            reconnect: credential.reconnectRequired === true,
          };
        })
        .sort((left, right) => left.name.localeCompare(right.name)),
      providers,
    };
  },

  // Apply the change to the server’s current list so a refresh cannot change the row it targets.
  setModelRole: ([spaceId, selectedSpaceId, role, op, key, fallbackKey, sharedPrimary], store) =>
    reply(async () => {
      const target = modelSettingsTarget(store, spaceId, selectedSpaceId);
      const organizationId = organizationChoiceId(key);
      if (
        organizationId &&
        target.request.space &&
        role === "main" &&
        (op === "primary" || op === "remove")
      ) {
        await rpc(
          store,
          "models/organizationConnections/select",
          op === "primary" ? { id: organizationId } : { id: null, expectedId: organizationId },
          target.request,
        );
        return;
      }
      const credentials = await rpc(store, "models/credentials", undefined, target.request);
      const { view, options, primaryOptions } = await readRole(
        store,
        role as ModelRole,
        credentials,
        target,
      );
      const rows = listOf(view);
      const option = (op === "primary" ? primaryOptions : options).find(
        (entry) => modelRoleChoiceKey(entry) === key,
      );
      const picked = option ? choiceOf(option) : null;
      const settingsScope = {
        role: role as ModelRole,
        scope: target.scope,
        requireActiveOverride: target.scope === "space" ? (true as const) : undefined,
      };
      if (op === "replace") {
        if (!picked) throw new Refusal("This model is no longer offered.");
        await rpc(
          store,
          "models/replaceFallback",
          { ...settingsScope, key: fallbackKey, choice: picked },
          target.request,
        );
        return;
      }
      let patch: Partial<ModelRoleSettings>;
      if (op === "primary") {
        if (key !== DEFAULT_KEY && !picked) throw new Refusal("This model is no longer offered.");
        if (!sharedPrimary && picked && view.primary && sameModelRoleChoice(view.primary, picked))
          return;
        patch = {
          primary: picked,
          backups: picked
            ? view.backups.filter((row) => !sameModelRoleChoice(row, picked))
            : view.backups,
        };
      } else if (op === "add") {
        if (!picked) throw new Refusal("This model is no longer offered.");
        patch = modelRoleListPatch(view, [
          ...rows.filter((row) => !sameModelRoleChoice(row, picked)),
          picked,
        ]);
      } else if (op === "remove") {
        patch = modelRoleListPatch(
          view,
          rows.filter((row) => modelRoleChoiceKey(row) !== key),
        );
      } else if (op === "up" || op === "down") {
        const index = rows.findIndex((row) => modelRoleChoiceKey(row) === key);
        const target = index + (op === "up" ? -1 : 1);
        const first = sharedPrimary && view.primary ? 1 : 0;
        if (!canMoveRow(rows, index, target, first, credentials)) return;
        const next = [...rows];
        next.splice(target, 0, ...next.splice(index, 1));
        patch = modelRoleListPatch(view, next);
      } else {
        if (!view.primary) return;
        patch = {
          primary: { ...view.primary, thinkingLevel: (key || null) as ThinkingLevel | null },
        };
      }
      await rpc(store, "models/setRole", { ...settingsScope, ...patch }, target.request);
    }),

  setMediaModel: ([spaceId, role, key], store) =>
    reply(async () => {
      const { scope, request } = modelSettingsTarget(store, spaceId);
      const [credentialId, modelId] = JSON.parse(key) as [string, string];
      await rpc(
        store,
        "models/setMedia",
        {
          role: role as MediaModelRole,
          credentialId,
          modelId,
          scope,
          requireActiveOverride: scope === "space" ? true : undefined,
        },
        request,
      );
    }),

  renameModelConnection: ([id, label], store) =>
    reply(async () => {
      const next = label.trim().slice(0, MAX_MODEL_CONNECTION_LABEL);
      if (!next) throw new Refusal("Enter a name.");
      await rpc(store, "models/rename", { credentialId: id, label: next });
    }),

  // What disconnecting takes with it, asked before it goes. Without the preview, the question
  // still asks.
  askDisconnectModel: async ([id], store) => {
    let question = { id, title: "", message: "" };
    const result = await reply(async () => {
      const [credential, catalog] = await Promise.all([
        credentialOf(store, id),
        rpc(store, "models/list", undefined),
      ]);
      let preview: ModelDisconnectPreview | null = null;
      try {
        preview = await rpc(store, "models/disconnectPreview", {
          provider: credential.provider,
          credentialId: id,
        });
      } catch (error) {
        rethrowBake(error);
        console.warn("Could not read what disconnecting takes with it.", error);
      }
      question = {
        id,
        title: `Disconnect ${connectionNames(catalog, credential).connectionName}?`,
        message: ["This removes the connection from every space.", disconnectWarning(preview)]
          .filter(Boolean)
          .join(" "),
      };
    });
    return { ...question, ...result };
  },

  disconnectModel: ([id], store) =>
    reply(async () => {
      const credential = await credentialOf(store, id);
      await rpc(store, "models/disconnect", { provider: credential.provider, credentialId: id });
    }),
};
