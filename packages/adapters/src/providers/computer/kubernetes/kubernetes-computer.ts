import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import {
  linuxComputerBrowsers,
  optional,
  positiveInteger,
  stringMap,
} from "../../../computers/computer-provider-descriptor.js";

export const kubernetesComputer: ComputerProviderDefinition = {
  capabilities: {
    browsers: linuxComputerBrowsers,
    terminal: true,
    inPlaceUpdate: true,
    forceRestart: false,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    serverHomeMount: "optional",
    serverOwnsStoredTeamHome: true,
    storedHomeIsBackup: false,
  },
  env: {
    kubernetesNamespace: { name: "KUBERNETES_SANDBOX_NAMESPACE" },
    kubernetesRuntimeClassName: { name: "KUBERNETES_SANDBOX_RUNTIME_CLASS_NAME" },
    kubernetesComputerImage: { name: "KUBERNETES_SANDBOX_COMPUTER_IMAGE" },
    kubernetesCpuLimit: { name: "KUBERNETES_SANDBOX_CPU_LIMIT" },
    kubernetesMemoryLimit: { name: "KUBERNETES_SANDBOX_MEMORY_LIMIT" },
    kubernetesEphemeralStorageLimit: { name: "KUBERNETES_SANDBOX_EPHEMERAL_STORAGE_LIMIT" },
    kubernetesPodAnnotations: stringMap("KUBERNETES_SANDBOX_POD_ANNOTATIONS"),
    kubernetesPodLabels: stringMap("KUBERNETES_SANDBOX_POD_LABELS"),
    kubernetesReadyTimeoutMs: positiveInteger("KUBERNETES_SANDBOX_READY_TIMEOUT_MS"),
    kubernetesNetworkCheck: {
      name: "KUBERNETES_SANDBOX_NETWORK_CHECK",
      read: (value) => {
        const check = optional(value);
        if (check && !/^[^\s:]+:\d+:\d+$/.test(check)) {
          throw new Error(
            "KUBERNETES_SANDBOX_NETWORK_CHECK must be host:allowed port:blocked port",
          );
        }
        return check;
      },
    },
    kubernetesHomeClaim: {
      name: "KUBERNETES_SANDBOX_HOME_CLAIM",
      read: (value, source) =>
        optional(source.OBJECT_STORAGE_BUCKET) ? undefined : optional(value),
    },
    kubernetesHomeColocateNamespace: { name: "KUBERNETES_SANDBOX_HOME_COLOCATE_NAMESPACE" },
    kubernetesHomeColocateLabels: stringMap("KUBERNETES_SANDBOX_HOME_COLOCATE_LABELS"),
  },
  async create(opts) {
    const { KubernetesSandboxProvider } = await import("./kubernetes-sandbox.js");
    return new KubernetesSandboxProvider({
      namespace: opts.kubernetesNamespace,
      runtimeClassName: opts.kubernetesRuntimeClassName,
      computerImage: opts.kubernetesComputerImage,
      cpuLimit: opts.kubernetesCpuLimit,
      memoryLimit: opts.kubernetesMemoryLimit,
      ephemeralStorageLimit: opts.kubernetesEphemeralStorageLimit,
      podAnnotations: opts.kubernetesPodAnnotations,
      podLabels: opts.kubernetesPodLabels,
      readyTimeoutMs: opts.kubernetesReadyTimeoutMs,
      networkCheck: opts.kubernetesNetworkCheck,
      homeClaim: opts.kubernetesHomeClaim,
      homeColocateNamespace: opts.kubernetesHomeColocateNamespace,
      homeColocateLabels: opts.kubernetesHomeColocateLabels,
    });
  },
};
