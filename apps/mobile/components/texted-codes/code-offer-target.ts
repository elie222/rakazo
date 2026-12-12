import { createContext } from "react";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";

/** The thread and message a row's code card belongs to, for answering its texted-code offer. */
export const CodeOfferTargetContext = createContext<
  { target: MobileArtifactTarget; messageId: string; runId: string } | undefined
>(undefined);
