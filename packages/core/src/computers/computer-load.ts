const GIB = 1024 ** 3;

/** Device setting for the load meters. Nothing saved stays hidden. */
export const COMPUTER_LOAD_STORAGE_KEY = "rakazo.showComputerLoad";

/** Hidden unless the person saved "on". */
export function normalizeComputerLoadVisible(raw: string | null | undefined): boolean {
  return raw?.trim().toLowerCase() === "on";
}

/** `3.1`, `8`, `12`: one decimal, dropped when it would be zero. */
function gigabytes(bytes: number): string {
  const rounded = Math.round((bytes / GIB) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** The pieces of "CPU 23% · RAM 3.1/8 GB", for each app to put in its own words. */
export function computerLoadParts(load: {
  cpuPercent: number;
  memUsedBytes: number;
  memTotalBytes: number;
}): { cpu: number; memPercent: number; used: string; total: string } {
  return {
    cpu: load.cpuPercent,
    memPercent:
      load.memTotalBytes > 0 ? Math.round((load.memUsedBytes / load.memTotalBytes) * 100) : 0,
    used: gigabytes(load.memUsedBytes),
    total: gigabytes(load.memTotalBytes),
  };
}

/** How often an open screen tells the server someone is looking at the load. */
export const COMPUTER_LOAD_HEARTBEAT_MS = 15_000;
