import type {
  CredentialProviderConnection,
  CredentialProvidersStatus,
  MediaModelOption,
  MediaModelsView,
  ProviderConnectInput,
  ProviderGrant,
  ProviderSharing,
  RpcOutput,
} from "@rakazo/contracts";
import { itemHttpsSites, parseCreditBudget } from "@rakazo/contracts";
import type { ExistingBotLook } from "@rakazo/core";
import { createMessagingLinkGuard, newBotLook, reseedBotLook } from "@rakazo/core";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTimeout } from "./hooks.js";

/** A server's image model can be absent from its chat catalog. Only save the ID the owner enters. */
export function useImageModelPicker(media: MediaModelsView | undefined, enterLabel: string) {
  const [editing, setEditing] = useState<string>();
  const [modelId, setModelId] = useState("");
  const custom = media?.image.customConnections ?? [];
  const connection = custom.find((entry) => entry.credentialId === editing);
  const trimmed = modelId.trim();
  const choice =
    connection && trimmed ? { ...connection, modelId: trimmed, label: trimmed } : undefined;
  const options: MediaModelOption[] = [
    ...(media?.image.options ?? []),
    ...custom.map((entry) => ({ ...entry, label: enterLabel, modelId: "" })),
  ];
  return {
    options,
    connection,
    modelId,
    setModelId,
    choice,
    edit(credentialId: string) {
      const selected = media?.image.selected;
      setModelId(selected?.credentialId === credentialId ? selected.modelId : "");
      setEditing(credentialId);
    },
    close: () => setEditing(undefined),
  };
}

type MessagingLink = RpcOutput<"messaging/link/start"> & {
  botId: string;
  provider: string;
  /** The row whose action issued the code, where it is shown. */
  row: string;
};

export function useMessagingLink<T = unknown>(scope: object, session: string | number) {
  const linkGuard = useMemo(() => createMessagingLinkGuard(scope, session), [scope, session]);
  const issuingLink = useSyncExternalStore(
    linkGuard.subscribe,
    linkGuard.isPending,
    linkGuard.isPending,
  );
  const [link, setLink] = useState<(MessagingLink & T) | null>(null);
  const untilLinkExpiry = useMemo(
    () => (link ? Math.max(0, Date.parse(link.expiresAt) - Date.now()) : null),
    [link],
  );
  useTimeout(() => setLink(null), untilLinkExpiry, link);
  useEffect(
    () => () => {
      linkGuard.invalidate();
    },
    [linkGuard],
  );
  return { link, setLink, linkGuard, issuingLink };
}

export function useMemberBudget() {
  const [editing, setEditing] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const budgetCents = parseCreditBudget(amount);
  return {
    editing,
    amount,
    setAmount,
    budgetCents,
    edit(userId: string, cents: number | null) {
      setAmount(cents === null ? "" : String(cents / 100));
      setEditing(userId);
    },
    close: () => setEditing(null),
    input:
      editing !== null && budgetCents !== undefined ? { userId: editing, budgetCents } : undefined,
  };
}

/** Reseed when the target changes or finishes loading, until the person chooses a look. */
export function useNewBotLook(spaceId: string | undefined, targetBots: readonly ExistingBotLook[]) {
  const [look, setLook] = useState(() => newBotLook(targetBots));
  const userPickedLook = useRef(false);
  const lookSpace = useRef(spaceId);
  const hadBots = useRef(targetBots.length > 0);
  useEffect(() => {
    if (userPickedLook.current) return;
    const spaceChanged = spaceId !== lookSpace.current;
    const botsArrived = !hadBots.current && targetBots.length > 0;
    if (!spaceChanged && !botsArrived) return;
    lookSpace.current = spaceId;
    hadBots.current = targetBots.length > 0;
    setLook((current) => reseedBotLook(current, targetBots));
  }, [spaceId, targetBots]);
  return {
    look,
    pickLook(color: string, picked?: string) {
      userPickedLook.current = true;
      setLook((current) => ({ ...current, color, identity: picked ?? current.identity }));
    },
  };
}

export function useProviderConnectDraft({
  origins,
  tokenProviders = [],
}: Pick<CredentialProvidersStatus, "origins" | "tokenProviders">) {
  const options = [
    ...tokenProviders.map(({ id, label }) => ({ value: id, label })),
    ...origins.map((value) => ({ value, label: value })),
  ];
  const [picked, setPicked] = useState("");
  const choice = options.find((option) => option.value === picked) ?? options[0];
  const origin = choice?.value ?? "";
  const tokenAuth = tokenProviders.some((entry) => entry.id === origin);
  // A token must never become a gateway name, even if the allowed providers change mid-edit.
  const [draft, setDraft] = useState({ origin, text: "" });
  const text = draft.origin === origin ? draft.text : "";
  const input: ProviderConnectInput | undefined =
    origin && text.trim()
      ? tokenAuth
        ? { origin, token: text.trim() }
        : { origin, label: text.trim() }
      : undefined;
  return {
    options,
    choice,
    tokenAuth,
    input,
    text,
    setText: (text: string) => setDraft({ origin, text }),
    pick(value: string) {
      setPicked(value);
      if (tokenAuth || tokenProviders.some((entry) => entry.id === value))
        setDraft({ origin: value, text: "" });
      else setDraft({ origin: value, text });
    },
  };
}

export function useProviderLoginDraft(connection: CredentialProviderConnection | undefined) {
  const items = (connection?.items ?? []).filter((item) => itemHttpsSites(item.urls).length > 0);
  const [itemId, setItemId] = useState("");
  const item = items.find((entry) => entry.id === itemId) ?? items[0];
  const sites = item ? itemHttpsSites(item.urls) : [];
  const [site, setSite] = useState("");
  const chosenSite = sites.includes(site) ? site : sites[0];
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  return { items, item, sites, chosenSite, setItemId, setSite, title, setTitle, note, setNote };
}

/** A collection and its recipients must both be picked before the first share. */
export function useProviderGrant(sharing: ProviderSharing, roster?: RpcOutput<"vault/bots">) {
  const [picked, setPicked] = useState("");
  const [pickedBots, setAccess] = useState({ allBots: false, botIds: [] as string[] });
  const bots = roster?.filter((bot) => !bot.archived) ?? [];
  const choices = "choices" in sharing ? sharing.choices : [];
  const collectionId = choices.find((entry) => entry.id === picked)?.id;
  const access = {
    ...pickedBots,
    botIds: pickedBots.botIds.filter((id) => bots.some((bot) => bot.id === id)),
  };
  const recipients = access.allBots ? "any" : access.botIds;
  const grant: ProviderGrant | undefined =
    collectionId &&
    bots.length &&
    (recipients === "any" || (recipients.length && recipients.length <= 100))
      ? { collectionId, bots: recipients }
      : undefined;
  const sharedWith = "selected" in sharing ? sharing.bots : [];
  const names =
    sharedWith === "any"
      ? undefined
      : roster
          ?.filter((bot) => sharedWith.includes(bot.id))
          .map((bot) => `${bot.name} (${bot.spaceName})`)
          .join(", ");
  return { collectionId, setPicked, access, setAccess, bots, grant, names };
}
