import { AppState, Platform } from "react-native";
import {
  currentApiBase,
  isServerReachable,
  selectedSpaceId,
  spaceSelectionSeq,
} from "../../api/api";
import type { MobileSnapshot } from "../../api/mobile-types";
import type { PhoneOrigin } from "../../api/rpc-fetch";
import { currentSessionGeneration } from "../../api/session";
import { phoneCredentialId, phoneCredentialToken } from "../../devices/paired-phone";
import { currentSendScope } from "./unsent-sends";

/** Sample the pairing before the first await. Queued sends never store a token or this lookup. */
export function capturePhoneOrigin(snapshot: MobileSnapshot): PhoneOrigin | undefined {
  if (Platform.OS !== "android" || AppState.currentState !== "active" || !isServerReachable())
    return;
  const deviceId = phoneCredentialId();
  const selection = selectedSpaceId();
  const spaceId = snapshot.spaceId;
  if (!deviceId || !spaceId || (selection && selection !== spaceId)) return;
  // On the first send after a switch, the outbox may be empty or name the previous Space.
  // Pin the login now and require its prepared outbox at dispatch.
  const apiBase = currentApiBase();
  const generation = currentSessionGeneration();
  const selectionSeq = spaceSelectionSeq();
  const initial = currentSendScope();
  return () => {
    const current = currentSendScope();
    if (
      AppState.currentState !== "active" ||
      !current ||
      current.apiBase !== apiBase ||
      current.generation !== generation ||
      current.spaceId !== spaceId ||
      (initial &&
        (current.userId !== initial.userId || current.cacheSession !== initial.cacheSession)) ||
      selectedSpaceId() !== selection ||
      spaceSelectionSeq() !== selectionSeq ||
      phoneCredentialId() !== deviceId
    )
      return;
    const token = phoneCredentialToken();
    return token && /^[a-f0-9]{64}$/.test(token) ? token : undefined;
  };
}
