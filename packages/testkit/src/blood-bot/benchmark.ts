import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "@playwright/test";
import { roundedSummary } from "../performance/performance-report.js";

// macOS proc_pid_rusage v2. Include renderer, GPU and utility processes, but
// exclude the harness, web server, database and API. RSS can count shared pages twice.
export function sampleClient(pid: number | undefined): {
  rssMiB: number;
  footprintMiB: number;
  cpuMs: number;
  processes: number;
} {
  if (!pid) throw Error("Client is not running");
  return JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        `
import ctypes as c, json, subprocess, sys
lib=c.CDLL(None)
timebase=(c.c_uint32*2)()
assert lib.mach_timebase_info(c.byref(timebase)) == 0
rows = subprocess.check_output(["ps","-axo","pid=,ppid=,rss="]).splitlines()
children={}
resident={}
for row in rows:
    pid, parent, rss = map(int,row.split())
    children.setdefault(parent, []).append(pid)
    resident[pid]=rss
pids=[int(sys.argv[1])]
rss=cpu=footprint=0
for pid in pids:
    info=(c.c_uint64*32)()
    assert lib.proc_pid_rusage(pid,2,c.byref(info)) == 0
    rss+=resident[pid]
    footprint+=info[9]
    cpu+=info[2]+info[3]
    pids.extend(children.get(pid,[]))
print(json.dumps(dict(cpuMs=cpu*timebase[0]/timebase[1]/1e6,footprintMiB=footprint/1048576,rssMiB=rss/1024,processes=len(pids))))
`,
        String(pid),
      ],
      { encoding: "utf8" },
    ),
  );
}

export async function measureReopens(
  pid: number | undefined,
  open: (name: "Writer" | "Scout") => Promise<number>,
) {
  // Keep both clients on the same cadence. A tight loop can exhaust
  // Chromium's navigation budget and silently drop a history change.
  const paired = process.argv.includes("--paired") || process.argv.includes("--electron");
  const cycles = paired ? 50 : 500;
  const intervalMs = paired ? 200 : 0;
  const activate = async (name: "Writer" | "Scout") => {
    const start = performance.now();
    const elapsed = await open(name);
    const remaining = intervalMs - (performance.now() - start);
    if (remaining > 0) await delay(remaining);
    return elapsed;
  };
  for (let i = 0; i < 3; i++) {
    await activate("Scout");
    await activate("Writer");
  }
  const changes: number[] = [];
  const measurements = [{ cycle: 0, ...sampleClient(pid) }];
  const switchStart = performance.now();
  for (let cycle = 1; cycle <= cycles; cycle++) {
    await activate("Scout");
    changes.push(await activate("Writer"));
    if (cycle % 10 === 0) measurements.push({ cycle, ...sampleClient(pid) });
  }
  const before = measurements.at(-1)!;
  const idleStart = performance.now();
  await delay(12000);
  const idle = sampleClient(pid);
  const idleCpuPercent = ((idle.cpuMs - before.cpuMs) * 100) / (performance.now() - idleStart);
  return {
    switchWallMs: idleStart - switchStart,
    historySize: 100,
    intervalMs,
    switchMs: { name: "Reopen Writer", ...roundedSummary(changes) },
    measurements,
    changes,
    samples: {
      idleCpuPercent,
      idleRssMiB: idle.rssMiB,
      idleFootprintMiB: idle.footprintMiB,
      switchCpuMs: before.cpuMs - measurements[0]!.cpuMs,
    },
  };
}

export async function measureElectron(page: Page, pid: number | undefined, version: string) {
  const dir = resolve("test-report/blood-bot", new Date().toISOString().replaceAll(":", "-"));
  await mkdir(dir, { recursive: true });
  console.log("Evidence", dir);
  await page.locator("aside").getByText("Writer", { exact: true }).first().click();
  await page
    .getByTestId("transcript")
    .getByText(/stands after turn 50/)
    .first()
    .waitFor();
  // Measure in the renderer from activation to the first frame with the expected
  // conversation. This avoids timing Playwright's locator stability checks.
  const result = await measureReopens(pid, (name) =>
    page.evaluate(async (name) => {
      const row = Array.from(document.querySelectorAll<HTMLElement>("aside *")).find(
        (el) => !el.childElementCount && el.textContent?.trim() === name,
      );
      if (!row) throw Error(`Missing sidebar chat ${name}`);
      const begin = performance.now();
      row.click();
      for (;;) {
        await new Promise<number>((resolve) => requestAnimationFrame(resolve));
        const title = document.querySelector('[data-testid="bot-settings-trigger"]')?.textContent;
        const history = document.querySelector('[data-testid="transcript"]')?.textContent;
        if (
          title?.includes(name) &&
          (name === "Writer"
            ? history?.includes("stands after turn 50")
            : !history?.includes("stands after turn 50"))
        )
          return performance.now() - begin;
        if (performance.now() - begin > 5000)
          throw Error(
            `Chat failed to load ${name} (header ${title}, text length ${history?.length})`,
          );
      }
    }, name),
  );
  console.log(
    "Measured",
    version,
    result.switchMs,
    result.samples,
    result.measurements.at(0),
    result.measurements.at(-1),
  );
  await writeFile(
    resolve(dir, "electron-performance.json"),
    JSON.stringify({ version, ...result }, null, 2),
  );
}
