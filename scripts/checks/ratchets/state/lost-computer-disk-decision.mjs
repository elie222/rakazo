export const message =
  "Do not call needsOriginalDisk(...) to record a lost machine. Use lostComputerDiskUpdate(tx, computer, { control }) from @rakazo/adapters inside the transaction that writes the stopped row: it locks and re-reads the row so a save refused after your read still keeps the disk.";

export const include = ["{apps,packages}/**/*.{ts,tsx,mts}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "packages/adapters/src/computers/computer-recovery.ts",
];

export const pattern = /\bneedsOriginalDisk\(/g;
