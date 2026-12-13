import { createHash } from "node:crypto";
import path from "node:path";
import type { ComputerFile, MediaSourceImage } from "@rakazo/adapter-kit";
import {
  isSandboxProviderOutage,
  SandboxFileTooLargeError,
  SandboxProviderAccountError,
  SecretStoreUnavailableError,
} from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  isAttachmentImageMimeType,
  ProductItemSchema,
  ProductsInputSchema,
} from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  ClientError,
  cloudAgentHttpsUrl,
  containsSecret,
  flatProductText,
  inferAttachmentMimeType,
  isBackgroundRunTrigger,
  messageBlockForArtifact,
  productTextLines,
  redactSecrets,
  selectableMessageText,
  stripDirectionalControls,
} from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { Artifact, Prisma } from "@rakazo/db";
import { loadRunSourceAttachmentMessages, storedMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import {
  resolveDuplicateEffectGate,
  uncertainEffectResult,
} from "../../approvals/approval-effect.js";
import {
  outsideWorkspaceHome,
  resolveBotWorkspacePath,
  teamBotWorkspaceDirectory,
} from "../../computers/screens/computer-support.js";
import { redactJsonText } from "../../integrations/connector-safety.js";
import { MAX_MCP_SAVED_RESULT_BYTES } from "../../mcp/mcp-saved-result.js";
import { SAVE_TO_SECRET_PATH, saveToTooLarge } from "../../mcp/mcp-saved-result.prompt.js";
import { MAX_INPUT_PIXELS } from "../../media/image-markup.js";
import { GENERATED_IMAGE_MIME_TYPES } from "../../media/media-generation-provider.js";
import {
  generateMediaFromTool,
  IMAGE_EDITS_UNAVAILABLE,
  MEDIA_JOB_KIND,
  MEDIA_UNAVAILABLE,
  VIDEO_JOB_UNAVAILABLE,
} from "../../media/media-generation-tools.js";
import type { MediaSource, ResolvedMediaSource } from "../../media/media-sources.js";
import {
  mediaRecipientDeclined,
  mediaVideoProviderForSource,
  readMediaJobSource,
} from "../../media/media-sources.js";
import { hostedMediaPrice } from "../../media/media-usage.js";
import { mediaDelivery, scheduleMediaPoll } from "../../media/media-video-poll.js";
import { attachWorkspaceFileToThread } from "../../storage/thread-artifacts.js";
import type { RunWorkspace } from "../../tools/workspace-file-tools.js";
import {
  listFilesFromTool,
  readFileFromTool,
  renderPlotFromTool,
} from "../../tools/workspace-file-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { conversationGroupId } from "../assembly/run-context.js";
import {
  persistMessageInTransaction,
  publishMessage,
  runLeaseFor,
} from "../assembly/run-messages.js";
import { textContentArg } from "../turn/tool-text.js";
import { listStoppedRunFiles, readStoppedRunFile } from "./run-stopped-file.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { captureBotScreen, recordComputerAction } from "./run-tools-computer.js";
import {
  attachFileNotFoundError,
  attachFileOutsideHomeError,
  SAVE_FILE_NO_COMPUTER,
  SAVE_FILE_WRITE_OFF,
  saveFileMayExist,
  saveFileNoExtension,
  saveFileOutsideHome,
} from "./run-tools-files.prompt.js";

export type AttachmentBlock = Extract<MessageBlock, { kind: "image" | "file" }>;

/** Rolls back the attachment when another attempt took ownership of its result. */
class AttachmentEffectChangedError extends Error {}

function runWorkspace(ctx: RunContext, call: ToolCall): RunWorkspace {
  return {
    botId: ctx.bot.id,
    computerMode: ctx.computer.mode,
    computer: () => ctx.computer.get("tool", call.name),
    markDirty: () => ctx.computer.checkpoint.markDirty(),
    context: ctx.context,
    runSecrets: ctx.secrets,
    groupId: conversationGroupId(ctx) ?? undefined,
  };
}

async function artifactGroupId(ctx: RunContext): Promise<string | undefined> {
  const threadId = ctx.source.conversationThreadId;
  if (!threadId || threadId === ctx.thread.id) return ctx.thread.groupId ?? undefined;
  const conversation = await ctx.deps.prisma.thread.findFirst({
    where: { id: threadId, spaceId: ctx.run.spaceId },
    select: { groupId: true },
  });
  return conversation?.groupId ?? undefined;
}

/**
 * A video checked by its job id keeps the source that made it, even if the run's has changed;
 * null when the job's saved request is unreadable, so no source is guessed for it.
 */
type SettledMediaJob = { status: "completed"; artifactId: string } | { status: "failed" };

async function savedJobSource(
  ctx: RunContext,
  jobId: unknown,
): Promise<MediaSource | { settled: SettledMediaJob } | null | undefined> {
  if (typeof jobId !== "string") return undefined;
  const { run } = ctx;
  const job = await ctx.deps.prisma.externalEffect.findFirst({
    where: {
      id: jobId,
      kind: MEDIA_JOB_KIND,
      spaceId: run.spaceId,
      run: { userId: run.userId, botId: run.botId, threadId: run.threadId },
    },
    select: { id: true, request: true, status: true, result: true },
  });
  if (!job) return undefined;
  // A settled job needs no provider, so it still answers after its connection is removed.
  const artifactId = settledArtifactId(job.result);
  if (job.status === "media_completed" && artifactId)
    return { settled: { status: "completed", artifactId } };
  if (job.status === "media_failed") return { settled: { status: "failed" } };
  const record = readMediaJobSource(job);
  if (!record) return null;
  const deps = { ...ctx.deps, mediaGeneration: ctx.providers.mediaGeneration };
  return async () => {
    const provider = await mediaVideoProviderForSource(deps, run.userId, record);
    return provider && { record, provider };
  };
}

function settledArtifactId(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || !("artifactId" in result)) return undefined;
  return typeof result.artifactId === "string" ? result.artifactId : undefined;
}

/** The pictures a message offers its bot, leaving out any its sender kept out of model turns. */
function modelPictureIds(blocks: MessageBlock[]): string[] {
  return blocks.flatMap((block) =>
    block.kind === "image" && !block.skipModel ? [block.artifactId] : [],
  );
}

/** A picture to change and up to three that show the change are enough for any edit. */
const SOURCE_IMAGES_MAX = 4;
/** The most bytes of pictures, as they are sent, held in worker memory for one edit call. */
const SOURCE_IMAGES_MAX_BYTES = 20 * 1024 * 1024;
const PICTURES_TOO_LARGE = `The attached pictures are too large to edit: together they are over ${SOURCE_IMAGES_MAX_BYTES / (1024 * 1024)} MB.`;

/**
 * The pictures of the newest message this run took in with any (its source, a reply to its
 * question or one sent while it worked, or what a helper was started with), in the order they
 * were attached.
 */
async function attachedPictureIds(ctx: RunContext): Promise<unknown[]> {
  const { deps, run, thread } = ctx;
  const messages = await loadRunSourceAttachmentMessages(deps.prisma, {
    threadId: thread.id,
    runId: run.id,
    sourceMessageId: run.sourceMessageId,
  });
  // A helper's source is a card in its parent's chat; its pictures came on a message of its own.
  const started =
    run.trigger === BACKGROUND_HELPER_TRIGGER
      ? await deps.prisma.message.findMany({
          where: { threadId: thread.id, role: "user", runId: run.id },
          select: { id: true, blocks: true },
          orderBy: { seq: "asc" },
        })
      : [];
  const ids = [...started, ...messages]
    .map((message) => modelPictureIds(storedMessageBlocks(message)))
    .findLast((attached) => attached.length);
  return (ids ?? []).slice(0, SOURCE_IMAGES_MAX);
}

/** The pictures of the newest message with any, as sent; the bytes are read only here. */
export async function attachedSourceImages(
  ctx: RunContext,
  pictureIds?: unknown[],
): Promise<MediaSourceImage[]> {
  const { deps, run, context } = ctx;
  if (!deps.artifacts) return [];
  const images: MediaSourceImage[] = [];
  let totalBytes = 0;
  for (const id of pictureIds ?? (await attachedPictureIds(ctx))) {
    if (images.length === SOURCE_IMAGES_MAX) break;
    // A stored block's fields are unchecked, and a filter on an undefined id matches any file.
    const row =
      typeof id === "string"
        ? await deps.prisma.artifact.findFirst({
            where: { id, spaceId: run.spaceId },
            select: { mimeType: true, storageKey: true, size: true },
          })
        : null;
    // The first picture is the one to change, so a missing one must not leave a later one in its place.
    if (!row) throw new UnreadablePictureError({});
    if (!isAttachmentImageMimeType(row.mimeType)) continue;
    if (typeof row.size === "number" && totalBytes + row.size > SOURCE_IMAGES_MAX_BYTES)
      throw new UnreadablePictureError({}, PICTURES_TOO_LARGE);
    const bytes = await deps.artifacts.get(row.storageKey, context).catch((cause: unknown) => {
      throw new UnreadablePictureError({ cause });
    });
    if (totalBytes + bytes.byteLength > SOURCE_IMAGES_MAX_BYTES)
      throw new UnreadablePictureError({}, PICTURES_TOO_LARGE);
    // Converting or turning a picture can make it larger, and it is that one that is held and sent.
    const image = await editableImage(bytes, row.mimeType);
    totalBytes += image.bytes.byteLength;
    if (totalBytes > SOURCE_IMAGES_MAX_BYTES)
      throw new UnreadablePictureError({}, PICTURES_TOO_LARGE);
    images.push(image);
  }
  return images;
}

/**
 * Image models edit PNG, JPEG and WebP, turned upright as the marked copy is; a GIF goes as its
 * first frame in PNG.
 */
async function editableImage(bytes: Uint8Array, mimeType: string): Promise<MediaSourceImage> {
  // sharp is a native addon; load it only when a picture needs reading or converting.
  const { default: sharp } = await import("sharp");
  const input = { limitInputPixels: MAX_INPUT_PIXELS };
  try {
    if (!GENERATED_IMAGE_MIME_TYPES.has(mimeType))
      return {
        bytes: await sharp(bytes, { ...input, animated: false })
          .png()
          .toBuffer(),
        mimeType: "image/png",
      };
    const { orientation = 1 } = await sharp(bytes, input).metadata();
    return orientation === 1
      ? { bytes, mimeType }
      : { bytes: await sharp(bytes, input).rotate().toBuffer(), mimeType };
  } catch (error) {
    throw new UnreadablePictureError({ cause: error });
  }
}

/** Attached pictures an edit cannot take, so the bot is told why rather than the tool failing. */
class UnreadablePictureError extends Error {
  constructor(options: ErrorOptions, message = "An attached picture could not be read.") {
    super(message, options);
  }
}

/** Generate an image or video, or with recoverOnly, only resume a job an earlier attempt started. */
export async function callMediaTool(ctx: RunContext, call: ToolCall, recoverOnly = false) {
  const { deps, run, thread, context } = ctx;
  const { name, args, executionId, applied } = call;
  if (
    (name !== "generate_image" && name !== "generate_video") ||
    isBackgroundRunTrigger(run.trigger) ||
    !deps.artifacts
  )
    return { error: MEDIA_UNAVAILABLE };
  // Only a well-formed video check reads its saved job; anything else gets the tool's own refusal.
  const saved =
    name === "generate_video" && args.prompt === undefined
      ? await savedJobSource(ctx, args.jobId)
      : undefined;
  if (saved === null) return { error: VIDEO_JOB_UNAVAILABLE };
  if (saved && "settled" in saved) return saved.settled;
  let source: ResolvedMediaSource | undefined;
  try {
    source = await (
      saved ?? (name === "generate_image" ? ctx.providers.media.image : ctx.providers.media.video)
    )?.();
  } catch (error) {
    if (!(error instanceof SecretStoreUnavailableError)) throw error;
    getLogger().warn("media.connection_secret_unavailable", { "run.id": run.id, error });
  }
  if (!source) return { error: MEDIA_UNAVAILABLE };
  const mediaGeneration = source.provider;
  // A recovery submits nothing, so it reads no pictures.
  let images: MediaSourceImage[] | undefined;
  if (name === "generate_image" && args.use_attached_images === true && !recoverOnly) {
    if (!mediaGeneration.capabilities.imageEdits) return { error: IMAGE_EDITS_UNAVAILABLE };
    // Admission comes first: no picture is read for a service declined or a balance that cannot pay.
    if (await mediaRecipientDeclined(deps.prisma, run, source.record, mediaGeneration.id))
      return { error: MEDIA_UNAVAILABLE };
    const pictureIds = await attachedPictureIds(ctx);
    if (!pictureIds.length) return { error: "No picture is attached to this message." };
    const admitted = await hostedMediaPrice(deps.prisma, source, run.spaceId)?.(
      "image",
      undefined,
      pictureIds.length,
    );
    if (admitted && "error" in admitted) return { error: admitted.error };
    try {
      images = await attachedSourceImages(ctx, pictureIds);
    } catch (error) {
      if (error instanceof UnreadablePictureError) return { error: error.message };
      throw error;
    }
    if (!images.length) return { error: "No picture is attached to this message." };
  }
  const result = await generateMediaFromTool({
    name,
    args,
    executionId: applied?.effect.id ?? executionId,
    recoverOnly,
    images,
    provider: mediaGeneration,
    source: source.record,
    prisma: deps.prisma,
    context,
    run,
    threadGeneration: thread.historyCompactionGeneration,
    price: hostedMediaPrice(deps.prisma, source, run.spaceId),
    ...mediaDelivery({ ...deps, artifacts: deps.artifacts }, run, {
      providerId: mediaGeneration.id,
      groupId: await artifactGroupId(ctx),
      operationId: executionId,
    }),
  });
  // The run may end before the video does, so a background poll posts it when it is ready.
  if (
    result &&
    "jobId" in result &&
    result.jobId &&
    "status" in result &&
    (result.status === "queued" || result.status === "running")
  )
    await scheduleMediaPoll(deps.jobs, result.jobId);
  return result;
}

async function generateMedia(ctx: RunContext, call: ToolCall) {
  return call.finish(await callMediaTool(ctx, call));
}

/**
 * A URL part as written and after each round of percent-decoding (repeated, up to a few rounds).
 * A malformed escape stays as written without stopping the valid ones around it.
 */
function percentDecodings(value: string): string[] {
  const forms = [value];
  for (let round = 0; round < 3; round++) {
    const next = forms[forms.length - 1]!.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
      }
    });
    if (next === forms[forms.length - 1]) break;
    forms.push(next);
  }
  return forms;
}

const MAX_PRODUCT_URL_LENGTH = 2_048;
const INVISIBLE_TEXT = /^[\s\p{Default_Ignorable_Code_Point}]*$/u;

/** Workspace files, attachments, plots and generated media. */
export const fileTools: ToolHandlers = {
  async list_files(ctx, call) {
    const { deps } = ctx;
    const { args } = call;
    const workspace = runWorkspace(ctx, call);
    return listFilesFromTool(deps.sandbox, workspace, args, (path) =>
      listStoppedRunFiles(ctx, path),
    );
  },
  async read_file(ctx, call) {
    const { deps } = ctx;
    const { args } = call;
    const workspace = runWorkspace(ctx, call);
    return readFileFromTool(
      deps.sandbox,
      workspace,
      args,
      (path, maxBytes) => readStoppedRunFile(ctx, path, maxBytes),
      ctx.computer.modelSeesImages,
    );
  },
  async write_file(ctx, call) {
    const { deps, bot, context } = ctx;
    const { name, args } = call;
    const filePath = String(args.path ?? "notes/result.txt");
    const content = new TextEncoder().encode(textContentArg(args.content, ""));
    ctx.computer.checkpoint.markDirty();
    try {
      await deps.sandbox.writeFile(
        await ctx.computer.get("tool", name),
        { path: resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath), content },
        context,
      );
    } catch (error) {
      await recordComputerAction(ctx, call, "write_file", filePath, {
        error: error instanceof Error ? error.message : "could not write file",
      });
      throw error;
    }
    await recordComputerAction(ctx, call, "write_file", filePath, { bytes: content.byteLength });
    return call.finish({ ok: true, path: filePath });
  },
  generate_image: generateMedia,
  generate_video: generateMedia,
  async render_plot(ctx, call) {
    const { deps, run } = ctx;
    const { args, executionId } = call;
    const workspace = runWorkspace(ctx, call);
    return renderPlotFromTool(deps, run, args, executionId, workspace, call.finish);
  },
  async show_products({ deps, run, secrets }, call) {
    const parsed = ProductsInputSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: z.prettifyError(parsed.error) });
    // Readers drop directional controls and collapse whitespace, which can rejoin a secret the
    // supplied text split or change one written verbatim, so redact the text both before and after.
    const clean = (value: string | undefined) => {
      const text = flatProductText(value && redactSecrets(value, secrets));
      // Text of only invisible characters would show as a blank card, so treat it as missing.
      return text && !INVISIBLE_TEXT.test(text) ? redactSecrets(text, secrets) : undefined;
    };
    const redact = (value: string) => redactSecrets(stripDirectionalControls(value), secrets);
    const safeUrl = (raw: string | undefined) => {
      if (!raw || redact(raw) !== raw || !cloudAgentHttpsUrl(raw)) return undefined;
      const url = new URL(raw);
      // Normalization and percent-decoding can expose a secret that wasn't present verbatim in the
      // supplied URL.
      const parts = [url.href, url.host, url.pathname, url.search, url.hash];
      return parts.flatMap(percentDecodings).every((part) => redact(part) === part) &&
        url.href.length <= MAX_PRODUCT_URL_LENGTH
        ? url.href
        : undefined;
    };
    const safeNumber = (value: number | undefined) =>
      value === undefined || containsSecret(value, secrets) ? undefined : value;
    const items = parsed.data.items.map(
      ({ title, price, badge, store, href, images, rating, reviews, inStock, variant }) => ({
        title: clean(title),
        price: clean(price),
        badge: clean(badge),
        store: clean(store),
        href: safeUrl(href),
        images: [...new Set(images.flatMap((image) => safeUrl(image) ?? []))],
        rating: safeNumber(rating),
        reviews: safeNumber(reviews),
        inStock,
        variant: clean(variant),
      }),
    );
    // Drop any item cleaning left unusable (no photo, or a field the item schema no longer accepts),
    // and any whose clean fields still join into a secret in the line text readers show.
    const usable = items.flatMap((item) => {
      const checked = ProductItemSchema.safeParse(item);
      return checked.success &&
        !containsSecret(productTextLines({ kind: "products", items: [checked.data] }), secrets)
        ? [checked.data]
        : [];
    });
    const checked = ProductsInputSchema.safeParse({ items: usable });
    if (!checked.success)
      return call.finish({
        error: usable.length
          ? z.prettifyError(checked.error)
          : "No product can be shown: each needs a title and a photo at an https address.",
      });
    // Readers also join the items (one line each, or titles in a reply preview), which can form
    // a secret no single item holds.
    const block = { kind: "products" as const, ...checked.data };
    if (
      containsSecret(
        [selectableMessageText({ blocks: [block] }), messageReplyPreview([block], "bot").text],
        secrets,
      )
    )
      return call.finish({ error: "These products together contain a secret. Don't show them." });
    const message = await publishMessage(deps, run, "bot", [block]);
    return call.finish({ shown: message === null ? 0 : checked.data.items.length });
  },
  async attach_file(ctx, call) {
    const { deps, run, bot } = ctx;
    const screenshot = call.args.screenshot === true;
    let filePath = String(call.args.path ?? "");
    const pathResult = screenshot ? {} : { path: filePath };
    const fail = async (error: string) => {
      await recordComputerAction(ctx, call, "attach_file", filePath, { error });
      return call.finish({ error: redactSecrets(error, ctx.secrets), ...pathResult });
    };
    let shown: ReturnType<typeof attachedText> = {};
    const result = (artifactId: string) => ({ ok: true, artifactId, ...pathResult, ...shown });
    try {
      let bytes: Uint8Array;
      if (screenshot) {
        filePath = "screenshot";
        const observation = await captureBotScreen(ctx, call.name);
        if ("error" in observation) return fail(observation.error);
        const extension = observation.mimeType === "image/jpeg" ? "jpg" : "png";
        filePath = `screenshot-${new Date().toISOString().replaceAll(":", "-")}.${extension}`;
        bytes = observation.image;
      } else {
        const read = await readWorkspaceFile(ctx, call, filePath);
        if ("error" in read) {
          return fail(
            read.error === FILE_NOT_READABLE ? attachableHomeError(ctx, filePath) : read.error,
          );
        }
        bytes = read.bytes;
        shown = attachedText(filePath, bytes, ctx.secrets);
      }
      // Background runs post no message (publishMessage drops attachment blocks).
      const background = isBackgroundRunTrigger(run.trigger);
      const lease = runLeaseFor(deps, run.id);
      let committed: Awaited<ReturnType<typeof persistMessageInTransaction>> | undefined;
      const saved = await saveWorkspaceFile(
        ctx,
        call,
        filePath,
        bytes,
        { botId: bot.id, groupId: await artifactGroupId(ctx) },
        {
          name: typeof call.args.name === "string" ? call.args.name : undefined,
          description:
            typeof call.args.description === "string" ? call.args.description : undefined,
        },
        // Commit the artifact, message and tool result together so a retry cannot post twice.
        background
          ? undefined
          : async (tx, artifact) => {
              committed = await persistMessageInTransaction(
                tx,
                run,
                "bot",
                [messageBlockForArtifact(artifact)],
                run.trigger === "bot_message" ? false : undefined,
                undefined,
                false,
                lease,
              );
              if (call.applied && !(await call.persistEffectResult(result(artifact.id), tx))) {
                throw new AttachmentEffectChangedError();
              }
            },
      );
      if (committed)
        await deps.events
          .notify(run.threadId, committed.eventSeq, committed.firstResponseRunId)
          .catch((error) => getLogger().error("thread message realtime notification", error));
      await recordComputerAction(ctx, call, "attach_file", filePath);
      return background ? call.finish(result(saved.artifactId)) : result(saved.artifactId);
    } catch (error) {
      ctx.context.signal.throwIfAborted();
      if (error instanceof AttachmentEffectChangedError && call.applied) {
        const effect = await deps.prisma.externalEffect.findUnique({
          where: { id: call.applied.effect.id },
          select: { status: true, result: true },
        });
        const settled = effect && resolveDuplicateEffectGate(effect, call.name);
        return settled?.action === "return"
          ? settled.result
          : uncertainEffectResult(call.name, call.args);
      }
      return fail(error instanceof Error ? error.message : "could not attach file");
    }
  },
};

/** Read a file from this bot's computer that can become an attachment, without saving it. */
const ATTACHED_TEXT_SHOWN_CHARS = 1_000;

/** What a text file holds, so the bot has seen what it sent instead of guessing from its size. */
function attachedText(
  filePath: string,
  bytes: Uint8Array,
  secrets: readonly string[],
): { content?: string; contentStart?: string } {
  const mimeType = inferAttachmentMimeType(filePath);
  if (!mimeType?.startsWith("text/") && mimeType !== "application/json") return {};
  let text: string;
  try {
    text = redactSecrets(new TextDecoder("utf-8", { fatal: true }).decode(bytes), secrets);
  } catch {
    return {};
  }
  return text.length <= ATTACHED_TEXT_SHOWN_CHARS
    ? { content: text }
    : { contentStart: text.slice(0, ATTACHED_TEXT_SHOWN_CHARS) };
}

export const FILE_NOT_READABLE = "file not found or unreadable";
export const FILE_TOO_LARGE = "file is too large to attach";
const COMPUTER_UNREACHABLE = "the computer could not be reached to read the file; try again later";

export async function readWorkspaceFile(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
): Promise<{ error: string } | { bytes: Uint8Array }> {
  const { deps, bot, context } = ctx;
  if (ctx.computer.available === false) return { error: "no computer is configured for this bot" };
  if (!deps.artifacts) return { error: "artifact storage unavailable" };
  let bytes: Uint8Array;
  try {
    bytes = await deps.sandbox.readFile(
      await ctx.computer.get("tool", call.name),
      resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath),
      context,
      { maxBytes: deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES },
    );
  } catch (error) {
    if (isSandboxProviderOutage(error) || error instanceof SandboxProviderAccountError) {
      return { error: COMPUTER_UNREACHABLE };
    }
    if (error instanceof SandboxFileTooLargeError) return { error: FILE_TOO_LARGE };
    return { error: FILE_NOT_READABLE };
  }
  if (!inferAttachmentMimeType(filePath)) return { error: "unsupported attachment type" };
  return { bytes };
}

const CONNECTOR_FILE_MAX_BYTES = 50 * 1024 * 1024;

/** Reads a file from this bot's computer that a connector tool takes as a file input. */
export function connectorFileReader(ctx: RunContext, call: ToolCall) {
  return async (filePath: string): Promise<ComputerFile> => {
    const { deps, bot, context } = ctx;
    if (ctx.computer.available === false) {
      throw new Error("no computer is configured for this bot");
    }
    const computer = await ctx.computer.get("tool", call.name);
    let content: Uint8Array;
    try {
      content = await deps.sandbox.readFile(
        computer,
        resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath),
        context,
        { maxBytes: CONNECTOR_FILE_MAX_BYTES },
      );
    } catch (error) {
      if (error instanceof SandboxFileTooLargeError) throw error;
      throw new Error(`${filePath} was not found on your computer or could not be read`, {
        cause: error,
      });
    }
    const name = path.posix.basename(filePath.replace(/\\/g, "/")) || filePath;
    return { name, mimeType: inferAttachmentMimeType(name) ?? "application/octet-stream", content };
  };
}

/** A save the bot asked for that cannot be done as asked, so it can change the call. */
export class ComputerFileRefusedError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
    this.name = "ComputerFileRefusedError";
  }
}

/**
 * Checks that a connector tool's text output may go to a new file on this bot's computer, as
 * `write_file` would allow, and returns the write, which redacts the run's secrets as they are
 * redacted from what the bot reads.
 */
export function connectorFileWriter(ctx: RunContext, call: ToolCall) {
  return async (filePath: string, options?: { overwrite?: boolean }) => {
    const { deps, bot, context } = ctx;
    if (ctx.computer.available === false) throw new ComputerFileRefusedError(SAVE_FILE_NO_COMPUTER);
    // Saving is a file write, so a bot that may not write files may not save results either.
    if (!ctx.tools.builtins.some((tool) => tool.name === "write_file")) {
      throw new ComputerFileRefusedError(SAVE_FILE_WRITE_OFF);
    }
    const portable = filePath.trim().replace(/\\/g, "/");
    // The path is shown in the run's activity and in the refusals below, so one that holds a
    // secret is refused first.
    if (redactSecrets(portable, ctx.secrets) !== portable) {
      throw new ComputerFileRefusedError(SAVE_TO_SECRET_PATH);
    }
    if (!portable || outsideWorkspaceHome(portable) || portable.split("/").includes("..")) {
      throw new ComputerFileRefusedError(saveFileOutsideHome(filePath));
    }
    if (!path.posix.extname(portable)) {
      throw new ComputerFileRefusedError(saveFileNoExtension(filePath));
    }
    const resolved = resolveBotWorkspacePath(ctx.computer.mode, bot.id, portable);
    const computer = await ctx.computer.get("tool", call.name);
    if (!options?.overwrite && (await mayExist(ctx, computer, resolved))) {
      throw new ComputerFileRefusedError(saveFileMayExist(filePath));
    }
    return async (text: string, secrets: string[] = []) => {
      // In one pass, so a credential that overlaps a run secret cannot cut it and leave part of it.
      const written = redactJsonText(text, [...ctx.secrets, ...secrets]);
      const content = new TextEncoder().encode(written);
      // Redaction can lengthen the text, so the limit holds for what is written.
      if (content.byteLength > MAX_MCP_SAVED_RESULT_BYTES) {
        throw new ComputerFileRefusedError(
          saveToTooLarge(content.byteLength, MAX_MCP_SAVED_RESULT_BYTES),
        );
      }
      // Checked again, since the call may have taken long enough for a file to appear there.
      if (!options?.overwrite && (await mayExist(ctx, computer, resolved))) {
        throw new ComputerFileRefusedError(saveFileMayExist(filePath));
      }
      ctx.computer.checkpoint.markDirty();
      try {
        await deps.sandbox.writeFile(computer, { path: resolved, content }, context);
      } catch (error) {
        await recordComputerAction(ctx, call, "write_file", portable, {
          error: error instanceof Error ? error.message : "could not write file",
        });
        throw error;
      }
      await recordComputerAction(ctx, call, "write_file", portable, { bytes: content.byteLength });
      return {
        path: portable,
        bytes: content.byteLength,
        sha256: createHash("sha256").update(content).digest("hex"),
        text: written,
      };
    };
  };
}

/**
 * Whether a file may be at `resolved`. Listing a folder that does not exist yet fails, so a failed
 * listing moves up to the nearest folder that lists: the file is absent only when that folder
 * lacks the next step of the path. A computer that cannot list anything counts as "may exist".
 */
async function mayExist(
  ctx: RunContext,
  computer: Awaited<ReturnType<RunContext["computer"]["get"]>>,
  resolved: string,
): Promise<boolean> {
  let child = resolved;
  while (true) {
    const parent = path.posix.dirname(child);
    const directory = parent === "." || parent === "/" ? "" : parent;
    try {
      const entries = await ctx.deps.sandbox.listFiles(computer, directory, ctx.context);
      // Case is ignored, as a Windows computer's files ignore it.
      const name = path.posix.basename(child).toLowerCase();
      return entries.some((entry) => path.posix.basename(entry.path).toLowerCase() === name);
    } catch {
      // This folder may not exist yet; its parent's listing says whether it does.
      if (!directory) return true;
      child = parent;
    }
  }
}

/**
 * Save a file read from this bot's computer as an attachment of the chat that will show it:
 * a bot's own chat, or a group's.
 */
export async function saveWorkspaceFile(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
  bytes: Uint8Array,
  owner: { botId: string; groupId?: string },
  meta: { name?: string; description?: string } = {},
  onAttached?: (tx: Prisma.TransactionClient, artifact: Artifact) => Promise<void>,
): Promise<{ artifactId: string; block: AttachmentBlock }> {
  const { deps, run } = ctx;
  if (!deps.artifacts) throw new Error("artifact storage unavailable");
  return attachWorkspaceFileToThread(
    {
      prisma: deps.prisma,
      artifacts: deps.artifacts,
      maxUploadSizeBytes: deps.maxUploadSizeBytes,
      events: deps.events,
    },
    {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: owner.botId,
      groupId: owner.groupId,
      runId: run.id,
      filePath,
      bytes,
      operationId: call.executionId,
      name: meta.name,
      description: meta.description,
      onAttached,
    },
  );
}

function attachableHomeError(ctx: RunContext, filePath: string): string {
  const shown = redactSecrets(filePath, ctx.secrets);
  if (ctx.computer.hostEnvironment) return `${shown}: ${FILE_NOT_READABLE}`;
  if (outsideWorkspaceHome(filePath)) return attachFileOutsideHomeError(shown);
  return attachFileNotFoundError(
    shown,
    ctx.computer.mode === "team" ? teamBotWorkspaceDirectory(ctx.bot.id) : undefined,
  );
}
