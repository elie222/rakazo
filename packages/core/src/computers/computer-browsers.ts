import type { ComputerBrowser } from "@rakazo/contracts";

export const linuxComputerBrowsers = [
  { id: "camouwolf", name: "Camouwolf", experimental: true },
] as const satisfies readonly { id: ComputerBrowser; name: string; experimental?: boolean }[];
