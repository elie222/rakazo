import type { V1Toleration } from "@kubernetes/client-node";

/**
 * How long a computer without a mounted home stays on a node Kubernetes has lost, instead of the
 * default 300 seconds. Its files since the last save go with it, so a short outage is ridden out.
 */
export const LOST_NODE_TOLERATIONS: V1Toleration[] = ["not-ready", "unreachable"].map(
  (condition) => ({
    key: `node.kubernetes.io/${condition}`,
    operator: "Exists",
    effect: "NoExecute",
    tolerationSeconds: 60,
  }),
);
