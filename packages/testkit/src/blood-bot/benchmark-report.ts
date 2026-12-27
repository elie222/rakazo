import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { roundedSummary, summarize } from "../performance/performance-report.js";
import type { measureReopens } from "./benchmark.js";

type Trial = Awaited<ReturnType<typeof measureReopens>> & { version?: string };
const dir = process.argv[2] ?? "";
assert(dir, "Expected a directory with three paired benchmark runs.");
const median = (values: number[]) => summarize(values).median;
const command = (program: string, ...args: string[]) =>
  execFileSync(program, args, { encoding: "utf8" }).trim();

async function report(client: "blood" | "electron" | "exact", bundle: string) {
  const trials: Trial[] = [];
  for (let i = 1; i <= 3; i++) {
    const trial: Trial = JSON.parse(await readFile(join(dir, `${client}-${i}.json`), "utf8"));
    assert(trial.intervalMs === 200 && trial.historySize === 100 && trial.changes.length === 50);
    assert(
      trial.measurements.every((item) => item.processes === trial.measurements[0]!.processes),
      "Process count changed during trial",
    );
    assert(trial.samples.switchCpuMs > 0 && trial.measurements.length === 6);
    if (client === "electron")
      assert(trial.version && (!trials.length || trial.version === trials[0]?.version));
    trials.push(trial);
  }
  const values = (read: (trial: Trial) => number) => Number(median(trials.map(read)).toFixed(3));
  const active = (t: Trial) => median(t.measurements.map((m) => m.footprintMiB));
  const idle = (t: Trial) => t.samples.idleFootprintMiB;
  const range = (read: (trial: Trial) => number) => {
    const samples = trials.map(read);
    return [Math.min(...samples), Math.max(...samples)].map((n) => Number(n.toFixed(1)));
  };
  return {
    version: trials[0]?.version,
    bundleMiB: Number((Number.parseInt(command("du", "-Ask", bundle), 10) / 1024).toFixed(2)),
    reopenMs: client === "exact" ? undefined : roundedSummary(trials.flatMap((t) => t.changes)),
    wallSeconds: trials.every((t) => t.switchWallMs > 0)
      ? values((t) => t.switchWallMs / 1000)
      : undefined,
    cpuMsPer100Activations: values((t) => t.samples.switchCpuMs),
    activeFootprintMiB: values(active),
    activeRangeMiB: range(active),
    idleRangeMiB: range(idle),
    idleFootprintMiB: values(idle),
    idleRssMiB: values((t) => t.samples.idleRssMiB),
    idleCpuPercent: values((t) => t.samples.idleCpuPercent),
  };
}

const includeExact = existsSync(join(dir, "exact-1.json"));
const exactBin = process.env.EXACT_MAC_BIN;
if (includeExact) assert(exactBin, "Set EXACT_MAC_BIN to measure the same development bundle");
const result = {
  exact:
    includeExact && exactBin ? await report("exact", resolve(exactBin, "../../..")) : undefined,
  cpu: command("sysctl", "-n", "machdep.cpu.brand_string"),
  macOS: command("sw_vers", "-productVersion"),
  blood: await report("blood", "apps/blood-bot/build/Blood Bot.app"),
  electron: await report("electron", "/Applications/Rakazo.app"),
  methodology: [
    "Three fresh profiles per client, rotating which runs first. Disposable local API. Identical 1120×740 windows and 100-message Writer fixture. The installed Electron app loads its packaged renderer over loopback. Blood uses its verification driver.",
    "Three warm-ups then 50 Scout → Writer cycles with a target minimum of 200 ms between activations, followed by 12 seconds idle. Reopen latency pools 150 Writer observations. Other measurements are medians across trials.",
    "Blood measures activation to the driver's post-present report with the last message and a connected stream. Electron measures DOM activation to the first animation callback with the last message. These proxies measure different points in the rendering cycle. Blood can show cached rows before the timed refresh completes. Electron can serve cached content.",
    ...(includeExact
      ? [
          "Exact alpha uses the optimized development host with --live. The driver closes chat details, taps a sidebar item, then checks the selected title and final Writer message by ID. Its observations include a 75 ms wait and view inspection, so we exclude them from latency reporting. Wall time includes the driver and sampling. Application CPU includes work serving driver requests.",
          "These results describe the tested clients and drivers and cannot isolate language performance.",
        ]
      : []),
    "Client process tree only. CPU is user plus system time over 100 activations. Active footprint is the median of six macOS physical-footprint samples per run. Idle footprint and summed RSS are sampled at the end of idle. RSS can double-count shared pages.",
    "App bundle size is apparent size from du -Ask. Download sizes may differ. The clients have different feature sets. No production data or paid inference.",
  ],
};
await writeFile(join(dir, "summary.json"), `${JSON.stringify(result, null, 2)}\n`);
const { blood, electron, exact } = result;
const rows = [
  ["App bundle (MiB)", "bundleMiB"],
  ["Active footprint (MiB)", "activeFootprintMiB"],
  ["Idle footprint (MiB)", "idleFootprintMiB"],
  ["Idle summed RSS (MiB)", "idleRssMiB"],
  ["Idle CPU (% of one core)", "idleCpuPercent"],
  ["CPU time for 100 activations (ms)", "cpuMsPer100Activations"],
  ["Time for 100 activations with pacing (s)", "wallSeconds"],
] as const;
const markdown = [
  "# Switching chats on macOS",
  "",
  `${result.cpu}, macOS ${result.macOS}, Rakazo ${electron.version}. Synthetic data only.`,
  "",
  exact
    ? "| Measure | Blood Bot | Electron | Exact alpha |"
    : "| Measure | Blood Bot | Electron | Blood change |",
  "| --- | ---: | ---: | ---: |",
  ...rows.map(([label, key]) => {
    const a = blood[key],
      b = electron[key];
    const change = a !== undefined && b ? `${((a / b - 1) * 100).toFixed(1)}%` : "—";
    return `| ${label} | ${a ?? "—"} | ${b ?? "—"} | ${exact ? (exact[key] ?? "—") : change} |`;
  }),
  "",
  "## Physical footprint across the three trials",
  "",
  "| Client | Active range (MiB) | Idle range (MiB) |",
  "| --- | ---: | ---: |",
  ...[blood, electron, exact].flatMap((client, i) =>
    client
      ? [
          `| ${["Blood Bot", "Electron", "Exact alpha"][i]} | ${client.activeRangeMiB.join("–")} | ${client.idleRangeMiB.join("–")} |`,
        ]
      : [],
  ),
  "",
  "## Time to reopen Writer",
  "",
  "The two clients report readiness at different stages. These numbers cannot establish which client paints faster.",
  "",
  "| Client | Samples | Median | p95 | Max |",
  "| --- | ---: | ---: | ---: | ---: |",
  ...[blood.reopenMs!, electron.reopenMs!].map(
    (r, i) =>
      `| ${i === 0 ? "Blood Bot" : "Rakazo"} | ${r.count} | ${r.median} ms | ${r.p95} ms | ${r.max} ms |`,
  ),
  "",
  "## Method",
  "",
  ...result.methodology.map((line) => `- ${line}`),
  "",
  exact
    ? "Reproduce with `pnpm blood-bot:benchmark --exact` after the Exact build steps in apps/blood-bot/README.md. The nine trial JSON files contain raw samples."
    : "Reproduce on macOS with `pnpm blood-bot:benchmark`. Keep port 5173 available. See the six JSON files beside this report for each trial’s raw samples.",
  "",
];
await writeFile(join(dir, "README.md"), markdown.join("\n"));
console.log(result);
console.log("Saved", join(dir, "summary.json"));
