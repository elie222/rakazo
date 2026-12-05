import type { ChildProcess, ExecFileSyncOptions, SpawnOptions } from "node:child_process";

export function runPnpm(args: string[], options?: ExecFileSyncOptions): string | Buffer;
export function spawnPnpm(args: string[], options?: SpawnOptions): ChildProcess;
