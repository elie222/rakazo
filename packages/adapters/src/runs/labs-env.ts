import type { LabFeature } from "@autobots/contracts";
import { LAB_FEATURES } from "@autobots/contracts";

const BOARD_ENV = "TICKET_BOARD_ENABLED";

/** The setting that turns each Labs feature on for every account; Labs then hides it. */
const DEPLOYMENT_LAB_ENV: Partial<Record<LabFeature, string>> = { board: BOARD_ENV };

export function deploymentLabsFromEnv(source: Record<string, string | undefined>): LabFeature[] {
  return LAB_FEATURES.filter((feature) => {
    const env = DEPLOYMENT_LAB_ENV[feature];
    return env !== undefined && source[env] === "true";
  });
}
