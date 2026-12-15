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

export function publishHomeBots(navigation: MobileSpaceNavigation | null) {
  if (!widgets?.setHomeBots) return;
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
  if (!spaceId || !inboxSpaces.has(spaceId)) publishHomeBots(null);
}

/** A cold widget tap can arrive before the inbox has loaded or after access was revoked. */
export async function selectWidgetSpace(spaceId: string, botId: string, signal: AbortSignal) {
  const selection = currentSpaceSelectionGeneration();
  const requestContext = await captureApiRequestContext(spaceId);
  const sameSession = () =>
    !signal.aborted &&
    requestContext.sessionGeneration === currentSessionGeneration() &&
    requestContext.apiBase === currentApiBase();
  const canCommit = () => sameSession() && selection === currentSpaceSelectionGeneration();
  const alreadySelected = selectedSpaceId() === spaceId;
  let navigation: MobileSpaceNavigation;
  try {
    navigation = await rpc("spaces/list", {}, { requestContext, signal });
  } catch (error) {
    if (!canCommit()) return false;
    if (isUnauthorizedError(error)) await checkAccountSession(signal);
    return alreadySelected && isServerUnreachable(error);
  }
  if (!canCommit() || navigation.current.id !== spaceId) return false;
  const target = navigation.spaces.find((space) => space.id === spaceId);
  const available = Boolean(
    target && !target.paused && navigation.current.bots.some((bot) => bot.id === botId),
  );
  if (alreadySelected) {
    publishHomeBots(navigation);
    return available;
  }
  if (!available) return false;
  const switched = await selectSpaceAcrossOrganizations(spaceId, (id) =>
    canCommit() ? selectSpace(id, canCommit) : Promise.resolve(false),
  );
  if (!switched || !sameSession() || selectedSpaceId() !== spaceId) return false;
  publishHomeBots(navigation);
  return true;
}
