import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";

export const clusterbaseComputer: ComputerProviderDefinition = {
  capabilities: {
    terminal: true,
    inPlaceUpdate: true,
    forceRestart: false,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: { width: 1440, height: 900 },
    serverHomeMount: "never",
    serverOwnsStoredTeamHome: false,
    storedHomeIsBackup: false,
    refNamesLatestDisk: true,
  },
  env: {
    clusterbaseToken: { name: "CLUSTERBASE_ACCESS_TOKEN", required: true },
    clusterbaseOrganizationId: { name: "CLUSTERBASE_ORGANIZATION_ID" },
  },
  settings: {
    displayName: "Clusterbase",
    fields: [
      { key: "token", option: "clusterbaseToken", label: "Access token", kind: "secret" },
      {
        key: "organizationId",
        option: "clusterbaseOrganizationId",
        label: "Organization ID (for multiple organizations)",
        kind: "text",
      },
    ],
    async verifyConnection(values, signal) {
      const { SandboxClient } = await import("@clusterbase/sdk");
      const client = new SandboxClient({
        token: values.token!.trim(),
        organizationId: values.organizationId?.trim() || undefined,
      });
      try {
        await client.listPage({ pageSize: 1, signal });
      } finally {
        client.close();
      }
    },
  },
  async create(options) {
    const [{ SandboxClient }, { ClusterbaseSandbox }] = await Promise.all([
      import("@clusterbase/sdk"),
      import("./clusterbase-sandbox.js"),
    ]);
    return new ClusterbaseSandbox(
      new SandboxClient({
        token: options.clusterbaseToken!,
        organizationId: options.clusterbaseOrganizationId,
      }),
      options.unreferencedMachines,
    );
  },
};
