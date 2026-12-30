import { homeBots, isUnauthorizedError } from "@rakazo/core";
import { requireOptionalNativeModule } from "expo-modules-core";
import {
  captureApiRequestContext,
  currentApiBase,
  currentSpaceSelectionGeneration,
  rpc,
  selectedSpaceId,
} from "../api/api";
import { checkAccountSession, selectionIsDurable, selectSpace } from "../api/api-server";
import type { MobileSpaceNavigation } from "../api/mobile-types";
import { currentSessionGeneration, sessionOnlyInMemory } from "../api/session";
import { selectSpaceAcrossOrganizations } from "../spaces/organizations";

const widgets = requireOptionalNativeModule<{ setHomeBots?(json: string | null): void }>(
  "RakazoNotifications",
);

const inboxSpaces = new Set<string>();
let started = 0;
let published = 0;
let publishedSelection = -1;

/** Inbox loads and widget taps can finish in either order. */
export function beginHomeBotsRead() {
  const order = ++started;
  return (navigation: MobileSpaceNavigation) => {
    if (publishedSelection !== currentSpaceSelectionGeneration() || order > published)
      publishHomeBots(navigation, order);
  };
}

export function publishHomeBots(navigation: MobileSpaceNavigation | null, order = ++started) {
  if (!widgets?.setHomeBots) return;
  publishedSelection = currentSpaceSelectionGeneration();
  published = order;
  inboxSpaces.clear();
  if (!navigation || sessionOnlyInMemory()) {
    widgets.setHomeBots(null);
    return;
  }
  for (const space of navigation.spaces) {
    if (space.inHomeOrganization) inboxSpaces.add(space.id);
  }
  widgets.setHomeBots(JSON.stringify(homeBots(navigation)));
}

export function invalidateHomeBotsForSpace(spaceId: string | null) {
  // Switching clears the old display without superseding a read for the new selection.
  if (spaceId && inboxSpaces.has(spaceId)) return;
  inboxSpaces.clear();
  widgets?.setHomeBots?.(null);
}

/** A cold widget tap can arrive before the inbox has loaded or after access was revoked. */
export async function selectWidgetSpace(
  spaceId: string,
  botId: string | null,
  signal: AbortSignal,
) {
  const publish = beginHomeBotsRead();
  const selection = currentSpaceSelectionGeneration();
  const requestContext = await captureApiRequestContext(spaceId);
  const sameSession = () =>
    requestContext.sessionGeneration === currentSessionGeneration() &&
    requestContext.apiBase === currentApiBase();
  const canCommit = () =>
    !signal.aborted && sameSession() && selection === currentSpaceSelectionGeneration();
  if (!(await selectionIsDurable(selection)) || !canCommit()) return false;
  const alreadySelected = selectedSpaceId() === spaceId;
  const refreshCurrent = async () => {
    if (!canCommit()) return;
    const context = await captureApiRequestContext();
    const current = await rpc(
      "spaces/list",
      {},
      { requestContext: context, signal, skipSpaceAuthRecovery: true },
    );
    if (canCommit() && current.current.id === selectedSpaceId()) publish(current);
  };
  let navigation: MobileSpaceNavigation;
  try {
    navigation = await rpc(
      "spaces/list",
      {},
      { requestContext, signal, skipSpaceAuthRecovery: true },
    );
  } catch (error) {
    if (!canCommit()) return false;
    if (isUnauthorizedError(error)) {
      if (alreadySelected) publishHomeBots(null);
      await checkAccountSession(signal);
      if (!alreadySelected) await refreshCurrent();
      return false;
    }
    throw error;
  }
  if (!canCommit() || navigation.current.id !== spaceId) return false;
  // Page widgets have no bot pick. pages/get checks ownership after the switch.
  const available =
    botId === null ||
    homeBots(navigation).some((bot) => bot.spaceId === spaceId && bot.id === botId);
  if (alreadySelected) {
    publish(navigation);
    return available;
  }
  if (!available) {
    await refreshCurrent();
    return false;
  }
  const switched = await selectSpaceAcrossOrganizations(spaceId, (id) =>
    canCommit() ? selectSpace(id, canCommit) : Promise.resolve(false),
  );
  if (
    !switched ||
    !sameSession() ||
    selectedSpaceId() !== spaceId ||
    currentSpaceSelectionGeneration() !== selection + 1
  )
    return false;
  publish(navigation);
  return !signal.aborted;
}
