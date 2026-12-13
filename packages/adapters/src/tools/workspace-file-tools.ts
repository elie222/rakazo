import path from "node:path";
import type {
  AdapterContext,
  AgentToolExecutionObserver,
  ComputerFileEntry,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { isSandboxProviderOutage, SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import type { ComputerMode, MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES, attachmentSizeLabel } from "@rakazo/contracts";
import { inferAttachmentMimeType, redactSecrets } from "@rakazo/core";
import { PLOT_TOOL_GUIDE, searchChartCatalog } from "@rakazo/core/plot-catalog";
import { getLogger } from "@rakazo/logging";
import {
  displayBotWorkspacePath,
  resolveBotWorkspacePath,
  shellQuote,
  teamBotWorkspaceDirectory,
} from "../computers/screens/computer-support.js";
import { imageToolResult, isToolImage, TOOL_IMAGE_MAX_BYTES } from "../media/tool-result-image.js";
import { publishOrReplaceRunBlock } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../runtime/pi/pi-runtime-limits.js";
import { attachWorkspaceFileToThread } from "../storage/thread-artifacts.js";
import type { PlotSpec } from "./plot-tool.js";
import {
  assertPlotDataWithinLimits,
  parsePlotData,
  plotSvgToPng,
  renderPlotSpecToSvg,
} from "./plot-tool.js";
/** The bot workspace a run reaches on its computer. */
export type RunWorkspace = {
  botId: string;
  computerMode: ComputerMode;
  computer: () => Promise<ComputerRef>;
  markDirty: () => void;
  context: AdapterContext;
  runSecrets: string[];
  /** The group of the chat the run works for, so a file it attaches is that group's. */
  groupId?: string;
};

/** Names the file as the shell sees it: on a Team Computer the shell starts in the bot's home, not the Team root. */
function shellPathOf(computerMode: ComputerMode, botId: string, storedPath: string) {
  return computerMode === "team"
    ? path.posix.relative(teamBotWorkspaceDirectory(botId), storedPath)
    : storedPath;
}

function fileTooLarge(
  computerMode: ComputerMode,
  botId: string,
  storedPath: string,
  maxBytes: number,
) {
  return `file is over ${attachmentSizeLabel(maxBytes)}; read parts of ${shellPathOf(computerMode, botId, storedPath)} with shell (grep, sed -n, tail)`;
}

function imageTooLarge(computerMode: ComputerMode, botId: string, storedPath: string) {
  const source = shellPathOf(computerMode, botId, storedPath);
  const { dir, name } = path.posix.parse(source);
  const copy = path.posix.join(dir, `${name}-small.jpg`);
  return `image is over ${TOOL_IMAGE_MAX_BYTES / 1024 / 1024} MB; save a smaller copy with shell (convert ${shellQuote(source)} -resize 2000x2000 ${shellQuote(copy)}) and read that`;
}

/** An optional argument the model must send as a positive integer; anything else is ignored. */
export function positiveIntegerArg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

type ReadFileRangeResult = {
  path: string;
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  nextOffset?: number;
  note?: string;
};

/**
 * Picks the line range a read_file call returns. The serialized result always stays within
 * TOOL_RESULT_TEXT_LIMIT, so the model reads a large file chunk by chunk through nextOffset
 * and never meets the generic tool-result truncation.
 */
function readFileRangeResult(
  filePath: string,
  text: string,
  args: Record<string, unknown>,
): ReadFileRangeResult | { error: string; path: string; totalLines: number } {
  // A trailing newline ends the last line; it does not start another one.
  const endsWithNewline = text.endsWith("\n");
  const body = endsWithNewline ? text.slice(0, -1) : text;
  const offset = positiveIntegerArg(args.offset) ?? 1;
  const limit = positiveIntegerArg(args.limit);
  // Count lines without splitting, so a long file costs no more memory than one page.
  let totalLines = 1;
  let start = 0;
  for (let at = body.indexOf("\n"); at !== -1; at = body.indexOf("\n", at + 1)) {
    totalLines += 1;
    if (totalLines === offset) start = at + 1;
  }
  if (offset > totalLines) {
    return {
      error: `offset ${offset} is past the end of the file, which has ${totalLines} lines`,
      path: filePath,
      totalLines,
    };
  }
  // A line serializes to at least its own length, so lines past the limit can never fit.
  const lines: string[] = [];
  const cap = Math.min(limit ?? totalLines, totalLines - offset + 1);
  for (let at = start, used = 0; lines.length < cap && used <= TOOL_RESULT_TEXT_LIMIT; ) {
    const end = body.indexOf("\n", at);
    const line = body.slice(at, end === -1 ? body.length : end);
    lines.push(line);
    used += line.length + 1;
    at = end + 1;
  }
  const wanted = lines.length;
  const rangeResult = (count: number): ReadFileRangeResult => {
    const endLine = offset + count - 1;
    const range = lines.slice(0, count).join("\n");
    return {
      path: filePath,
      // A range that reaches the last line keeps the file's trailing newline, so chunks rejoin exactly.
      content: endLine === totalLines && endsWithNewline ? `${range}\n` : range,
      totalLines,
      startLine: offset,
      endLine,
      ...(endLine < totalLines
        ? {
            nextOffset: endLine + 1,
            note: `the file continues; call read_file again with offset: ${endLine + 1}`,
          }
        : {}),
    };
  };
  // The full range with no continuation note can be shorter than one line less, so check it
  // apart; below `wanted` the note is always present and the length grows with every line.
  const requestedRange = rangeResult(wanted);
  if (JSON.stringify(requestedRange).length <= TOOL_RESULT_TEXT_LIMIT) {
    return requestedRange;
  }
  let lo = 0;
  let hi = wanted - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(rangeResult(mid)).length <= TOOL_RESULT_TEXT_LIMIT) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) return rangeResult(lo);
  // Not even one whole line fits: cut the first requested line and say so.
  const cutBase = {
    path: filePath,
    totalLines,
    startLine: offset,
    endLine: offset,
    ...(offset < totalLines ? { nextOffset: offset + 1 } : {}),
    note:
      `line ${offset} is longer than the result limit and is cut` +
      (offset < totalLines ? `; continue with offset: ${offset + 1}` : ""),
  };
  const budget = TOOL_RESULT_TEXT_LIMIT - JSON.stringify({ ...cutBase, content: "" }).length;
  return { ...cutBase, content: jsonEscapedPrefix(lines[0] ?? "", budget) };
}

/** The longest prefix of `text` whose JSON string form fits in `budget` characters. */
function jsonEscapedPrefix(text: string, budget: number): string {
  let used = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    // A valid surrogate pair passes through unescaped; a lone one becomes \uXXXX.
    let cost: number;
    let width = 1;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cost = 2;
        width = 2;
      } else {
        cost = 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      cost = 6;
    } else if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      cost = 2;
    } else if (code < 0x20) {
      cost = 6;
    } else {
      cost = 1;
    }
    if (used + cost > budget) break;
    used += cost;
    index += width;
  }
  return text.slice(0, index);
}

export async function listFilesFromTool(
  sandbox: SandboxProvider,
  workspace: RunWorkspace,
  args: Record<string, unknown>,
  listStoppedFiles?: (storedPath: string) => Promise<ComputerFileEntry[] | undefined>,
) {
  const { botId, computerMode, computer, context, runSecrets } = workspace;
  const requestedPath = String(args.path ?? "");
  const storedPath = resolveBotWorkspacePath(computerMode, botId, requestedPath);
  const entries =
    (await listStoppedFiles?.(storedPath)) ??
    (await sandbox.listFiles(await computer(), storedPath, context));
  return {
    path: requestedPath,
    entries: entries.map((entry) => ({
      ...entry,
      // A file name can carry a value an earlier command or page wrote.
      path: redactSecrets(
        displayBotWorkspacePath(computerMode, botId, requestedPath, entry.path),
        runSecrets,
      ),
    })),
  };
}

/** A picture comes back as image input when the run's model can see, and as a short note when not. */
export async function readFileFromTool(
  sandbox: SandboxProvider,
  workspace: RunWorkspace,
  args: Record<string, unknown>,
  readStoppedFile?: (storedPath: string, maxBytes: number) => Promise<Uint8Array | undefined>,
  modelSeesImages = false,
  readMedia?: AgentToolExecutionObserver["readMedia"],
  uploadLimit = ATTACHMENT_MAX_BYTES,
) {
  const { botId, computerMode, computer, context, runSecrets } = workspace;
  const filePath = String(args.path ?? "");
  const storedPath = resolveBotWorkspacePath(computerMode, botId, filePath);
  // Read up to the picture limit whatever the name: the bytes decide.
  const mime = inferAttachmentMimeType(filePath);
  const namedImage = mime?.startsWith("image/") === true;
  const media = mime && /^(audio|video)\//.test(mime) && readMedia;
  const maxBytes = media ? Math.min(ATTACHMENT_MAX_BYTES, uploadLimit) : TOOL_IMAGE_MAX_BYTES;
  const tooLarge = (limit: number) =>
    namedImage
      ? imageTooLarge(computerMode, botId, storedPath)
      : fileTooLarge(computerMode, botId, storedPath, limit);
  let bytes: Uint8Array;
  try {
    bytes =
      (await readStoppedFile?.(storedPath, maxBytes)) ??
      (await sandbox.readFile(await computer(), storedPath, context, { maxBytes }));
  } catch (error) {
    if (error instanceof SandboxFileTooLargeError) {
      // A computer can hand over less than asked; name the limit that stopped the read.
      return { error: tooLarge(Math.min(error.maxBytes, maxBytes)), path: filePath };
    }
    throw error;
  }
  if (bytes.byteLength > maxBytes) {
    return { error: tooLarge(maxBytes), path: filePath, size: bytes.byteLength };
  }
  if (isToolImage(bytes)) return imageToolResult(bytes, { path: filePath }, modelSeesImages);
  if (mime && media) {
    if (args.offset != null || args.limit != null)
      return { error: "Use seconds, not lines, for media." };
    return { path: filePath, ...(await media(bytes, mime)) };
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      error: "file is not UTF-8 text; use open_path to inspect it",
      path: filePath,
    };
  }
  // Redact the whole decoded text before any line is selected, so a secret is never
  // split across a chunk boundary by the range cut.
  return readFileRangeResult(filePath, redactSecrets(decoded, runSecrets), args);
}

const PLOTTED_CHANNELS = ["x", "x1", "x2", "y", "y1", "y2", "fx", "fy"] as const;
const SERIES_CHANNELS = ["fill", "stroke", "z", "r", "symbol"] as const;

function normalizedChartTitle(spec: unknown): string | undefined {
  if (!spec || typeof spec !== "object" || !("title" in spec)) return undefined;
  const title = (spec as { title?: unknown }).title;
  if (typeof title !== "string") return undefined;
  const normalized = title.trim().replace(/\s+/g, " ").toLowerCase();
  return normalized || undefined;
}

function rowColumns(data: unknown): Set<string> {
  const columns = new Set<string>();
  if (!Array.isArray(data)) return columns;
  for (const row of data) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    for (const key of Object.keys(row as Record<string, unknown>)) {
      columns.add(key);
    }
  }
  return columns;
}

function chartPlottedFields(spec: unknown, data?: unknown): string | undefined {
  if (!spec || typeof spec !== "object" || !("marks" in spec)) return undefined;
  const marks = (spec as { marks?: unknown }).marks;
  if (!Array.isArray(marks)) return undefined;
  const columns = rowColumns(data);
  const fields = new Set<string>();
  for (const mark of marks) {
    if (!mark || typeof mark !== "object" || !("options" in mark)) continue;
    const options = (mark as { options?: unknown }).options;
    if (!options || typeof options !== "object") continue;
    for (const channel of PLOTTED_CHANNELS) {
      const value = (options as Record<string, unknown>)[channel];
      if (typeof value === "string" && value.trim()) {
        fields.add(`${channel}:${value.trim()}`);
      }
    }
    // Include series/grouping channels only when bound to a data column, so static color
    // tweaks (e.g. "steelblue" -> "#2563eb") still match as visual redraws.
    for (const channel of SERIES_CHANNELS) {
      const value = (options as Record<string, unknown>)[channel];
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed && columns.has(trimmed)) {
          fields.add(`${channel}:${trimmed}`);
        }
      }
    }
  }
  if (fields.size === 0) return undefined;
  return [...fields].sort().join("|");
}

function chartDataKey(data: unknown): string | undefined {
  if (!Array.isArray(data) || data.length === 0) return undefined;
  return JSON.stringify(data);
}

/**
 * Whether an earlier chart block in the same run represents the same chart being redrawn.
 * Matches only `chart` blocks (never ordinary `image` attachments) by normalized title,
 * explicit filename, or identical non-empty data and plotted axis/facet/series fields.
 */
export function matchesRunChart(
  existing: MessageBlock,
  target: {
    name: string;
    explicitName: boolean;
    title?: string;
    dataKey?: string;
    plottedFields?: string;
  },
): boolean {
  if (existing.kind !== "chart") return false;
  if (target.title !== undefined && normalizedChartTitle(existing.spec) === target.title) {
    return true;
  }
  if (target.explicitName && existing.name === target.name) {
    return true;
  }
  if (
    target.dataKey !== undefined &&
    target.plottedFields !== undefined &&
    chartPlottedFields(existing.spec, existing.data) === target.plottedFields &&
    chartDataKey(existing.data) === target.dataKey
  ) {
    return true;
  }
  return false;
}

/** render_plot: returns the chart guide or catalog, or renders a chart into the workspace and chat. */
export async function renderPlotFromTool(
  deps: ExecutorDeps,
  run: {
    id: string;
    spaceId: string;
    userId: string;
    threadId: string;
    botId: string;
    trigger: string;
  },
  args: Record<string, unknown>,
  executionId: string,
  workspace: RunWorkspace,
  finish: (result: unknown) => Promise<unknown>,
) {
  const { botId, computerMode, computer, context, runSecrets } = workspace;
  if (args.charts !== undefined) {
    const query = typeof args.charts === "string" ? args.charts : undefined;
    return {
      charts: searchChartCatalog(query),
      note: "Each spec is a complete runnable example: substitute your rows and column names, then call render_plot with it.",
    };
  }
  if (args.help === true || !args.spec || typeof args.spec !== "object") {
    return { guide: PLOT_TOOL_GUIDE };
  }
  // Data and spec mistakes are the model's to fix from the returned error;
  // everything else (reading the data file, rasterizing, attaching) is ours.
  let checkingSpec = false;
  try {
    const { JSDOM } = await import("jsdom");
    let rows = Array.isArray(args.data) ? (args.data as unknown[]) : undefined;
    const dataPath =
      typeof args.data_path === "string" && args.data_path ? args.data_path : undefined;
    if (!rows && dataPath) {
      const bytes = await deps.sandbox.readFile(
        await computer(),
        resolveBotWorkspacePath(computerMode, botId, dataPath),
        context,
        { maxBytes: deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES },
      );
      checkingSpec = true;
      rows = parsePlotData(dataPath, new TextDecoder().decode(bytes));
    }
    checkingSpec = true;
    assertPlotDataWithinLimits(args.spec as PlotSpec, rows);
    const svg = renderPlotSpecToSvg(args.spec as PlotSpec, rows, new JSDOM("").window.document);
    checkingSpec = false;
    const png = await plotSvgToPng(svg);
    const explicitPath =
      typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
    const outPath = explicitPath ?? `charts/plot-${Date.now()}.png`;
    workspace.markDirty();
    await deps.sandbox.writeFile(
      await computer(),
      {
        path: resolveBotWorkspacePath(computerMode, botId, outPath),
        content: png,
      },
      context,
    );
    let attached = false;
    const chartName = path.posix.basename(outPath.replace(/\\/g, "/")) || "chart";
    const chartRows = rows ?? (args.spec as { data?: unknown[] }).data ?? [];
    const chartSpec = { ...(args.spec as Record<string, unknown>) };
    delete chartSpec.data;
    const chartTarget = {
      name: chartName,
      explicitName: explicitPath !== undefined,
      title: normalizedChartTitle(chartSpec),
      dataKey: chartDataKey(chartRows),
      plottedFields: chartPlottedFields(chartSpec, chartRows),
    };
    const chartFits =
      Array.isArray(chartRows) &&
      JSON.stringify({ spec: chartSpec, data: chartRows }).length <= 200_000;
    if (args.attach !== false && chartFits) {
      // Live inline chart: the client re-renders the validated spec
      // and the PNG stays on disk as the exportable copy.
      await publishOrReplaceRunBlock(
        deps,
        run,
        {
          kind: "chart",
          name: chartName,
          spec: chartSpec,
          data: chartRows,
        },
        (existing) => matchesRunChart(existing, chartTarget),
      );
      attached = true;
    } else if (args.attach !== false && deps.artifacts) {
      const result = await attachWorkspaceFileToThread(
        {
          prisma: deps.prisma,
          artifacts: deps.artifacts,
          maxUploadSizeBytes: deps.maxUploadSizeBytes,
          events: deps.events,
        },
        {
          spaceId: run.spaceId,
          userId: run.userId,
          botId,
          groupId: workspace.groupId,
          runId: run.id,
          filePath: outPath,
          bytes: png,
          operationId: executionId,
        },
      );
      await publishOrReplaceRunBlock(deps, run, result.block, (existing) =>
        matchesRunChart(existing, chartTarget),
      );
      attached = true;
    }
    return finish({ ok: true, path: outPath, attached });
  } catch (error) {
    const message = redactSecrets(
      error instanceof Error ? error.message : String(error),
      runSecrets,
    );
    if (isSandboxProviderOutage(error)) getLogger().warn("render_plot failed", { reason: message });
    else if (!checkingSpec) getLogger().error(`render_plot failed for bot ${botId}: ${message}`);
    return finish({
      error: message,
      hint: 'Call render_plot with {"charts": true} for runnable example specs, or {"help": true} for the full guide.',
    });
  }
}
