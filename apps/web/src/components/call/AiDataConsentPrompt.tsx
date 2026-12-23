import { Suspense, useEffect, useSyncExternalStore } from "react";
import {
  cancelVoiceConsent,
  pendingVoiceConsent,
  subscribeVoiceConsent,
} from "../../lib/calls/voice-consent";
import { lazyOverlay } from "../ErrorBoundary";

const AiDataConsentDialog = lazyOverlay(() =>
  import("./AiDataConsentDialog").then((module) => module.AiDataConsentDialog),
);

export function AiDataConsentPrompt() {
  const request = useSyncExternalStore(subscribeVoiceConsent, pendingVoiceConsent, () => null);
  useEffect(() => cancelVoiceConsent, []);
  return request ? (
    <Suspense fallback={null}>
      <AiDataConsentDialog request={request} onClose={() => request.finish(false)} />
    </Suspense>
  ) : null;
}
