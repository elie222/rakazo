import { expect, vi } from "vitest";

/** What a process the test kills looks like to Node's own `kill`. */
export interface KillWatch {
  /** The real signals that reached a pid, probes with signal 0 left out. */
  kills: { pid: number; signal: string | number | undefined }[];
  /** Waits until every pid in `pids` has taken a real signal. */
  settled: (pids: number[]) => Promise<void>;
  restore: () => void;
}

const esrch = () => Object.assign(new Error("No such process"), { code: "ESRCH" });
const eperm = () => Object.assign(new Error("Operation not permitted"), { code: "EPERM" });

/**
 * Answers `process.kill` for the fake pids of a test the way the system would: signal 0 asks
 * whether a pid is still there, a refused pid answers EPERM to every signal, a stubborn one
 * takes the signal and stays, and any other signal settles its pid. Nothing real is touched.
 */
export function watchKills(options: { stubborn?: number[]; refused?: number[] } = {}): KillWatch {
  const dead = new Set<number>();
  const stubborn = new Set(options.stubborn ?? []);
  const refused = new Set(options.refused ?? []);
  const kills: { pid: number; signal: string | number | undefined }[] = [];
  const spy = vi
    .spyOn(process, "kill")
    .mockImplementation((pid: number, signal?: string | number | undefined) => {
      if (signal === undefined || signal === 0) {
        if (dead.has(pid)) throw esrch();
        return true;
      }
      kills.push({ pid, signal });
      if (refused.has(pid)) throw eperm();
      // A stubborn pid takes the signal and stays; SIGKILL is what finally settles it.
      if (!stubborn.has(pid) || signal === "SIGKILL") dead.add(pid);
      return true;
    });
  return {
    kills,
    settled: async (pids) =>
      vi.waitFor(() => {
        const seen = new Set(kills.map((kill) => kill.pid));
        for (const pid of pids) expect(seen.has(pid)).toBe(true);
      }),
    restore: () => spy.mockRestore(),
  };
}
