import { homeBots, isServerUnreachable, isUnauthorizedError } from "@rakazo/core";
import { requireOptionalNativeModule } from "expo-modules-core";
import {
  captureApiRequestContext,
  checkAccountSession,
  currentApiBase,
  currentSpaceSelectionGeneration,
  rpc,
  selectedSpaceId,
} from "../api/api";
import { selectSpace } from "../api/api-server";
import type { MobileSpaceNavigation } from "../api/mobile-types";
import { currentSessionGeneration, sessionOnlyInMemory } from "../api/session";
import { selectSpaceAcrossOrganizations } from "../spaces/organizations";

const widgets = requireOptionalNativeModule<{ setHomeBots?(json: string | null): void }>(
  "RakazoNotifications",
);

const inboxSpaces = new Set<string>();
let started = 0;
let published = 0;

/** Inbox loads and widget taps can finish in either order. */
export function beginHomeBotsRead() {
  const order = ++started;
  return (navigation: MobileSpaceNavigation) => {
    if (order > published) publishHomeBots(navigation, order);
  };
}

export function publishHomeBots(navigation: MobileSpaceNavigation | null, order = ++started) {
  if (!widgets?.setHomeBots) return;
  inboxSpaces.clear();
  if (!navigation || sessionOnlyInMemory()) {
    widgets.setHomeBots(null);
    return;
  }
  published = order;
  for (const space of navigation.spaces) {
    if (space.inHomeOrganization) inboxSpaces.add(space.id);
  }
  widgets.setHomeBots(JSON.stringify(homeBots(navigation)));
}

export function invalidateHomeBotsForSpace(spaceId: string | null) {
  if (!spaceId || !inboxSpaces.has(spaceId)) publishHomeBots(null);
}

/** A cold widget tap can arrive before the inbox has loaded or after access was revoked. */
export async function selectWidgetSpace(spaceId: string, botId: string, signal: AbortSignal) {
  const publish = beginHomeBotsRead();
  const selection = currentSpaceSelectionGeneration();
  const requestContext = await captureApiRequestContext(spaceId);
  const sameSession = () =>
    !signal.aborted &&
    requestContext.sessionGeneration === currentSessionGeneration() &&
    requestContext.apiBase === currentApiBase();
  const canCommit = () => sameSession() && selection === currentSpaceSelectionGeneration();
  const alreadySelected = selectedSpaceId() === spaceId;
  const refreshCurrent = async () => {
    if (!canCommit()) return;
    const context = await captureApiRequestContext();
    const current = await rpc("spaces/list", {}, { requestContext: context, signal });
    if (canCommit() && current.current.id === selectedSpaceId()) publish(current);
  };
  let navigation: MobileSpaceNavigation;
  try {
    navigation = await rpc("spaces/list", {}, { requestContext, signal });
  } catch (error) {
    if (!canCommit()) return false;
    if (isUnauthorizedError(error)) {
      await checkAccountSession(signal);
      if (alreadySelected && canCommit()) publishHomeBots(null);
      else await refreshCurrent();
      return false;
    }
    return alreadySelected && isServerUnreachable(error);
  }
  if (!canCommit() || navigation.current.id !== spaceId) return false;
  const available = homeBots(navigation).some((bot) => bot.spaceId === spaceId && bot.id === botId);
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
  return true;
}
