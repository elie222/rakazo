import { t } from "@lingui/core/macro";
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { Image } from "react-native";
import type { ApiRequestContext } from "../api/api";
import { captureApiRequestContext, currentApiBase, rpc, selectedSpaceId } from "../api/api";
import { currentSessionGeneration, loadSessionToken } from "../api/session";
import type { ImageSize } from "../messages/inline-image";
import { createKeyedPromiseCache } from "../messages/inline-image";
import { accountRpcQuery, queryClient, rpcQuery } from "../query/query";
import { downloadArtifactBytes } from "./artifact-bytes";
import { artifactCacheSession } from "./artifact-cache-session";
import { artifactCacheFileName, artifactShareFileName } from "./artifact-file";
import { ARTIFACT_DOWNLOAD_TIMEOUT_MS } from "./artifacts";

export type MobileArtifactTarget = { botId: string } | { groupId: string };

/** Where the Files detail screen keeps an artifact's bytes; its folder exists, the file may not. */
export function artifactDetailFile(
  artifactId: string,
  mimeType: string,
  scope: readonly string[],
): File {
  const directory = new Directory(
    Paths.cache,
    "artifact-details",
    ...scope.map(encodeURIComponent),
  );
  directory.create({ intermediates: true, idempotent: true });
  return new File(directory, artifactCacheFileName(artifactId, mimeType));
}

type ArtifactScope = {
  context: ApiRequestContext;
  generation: number;
  selectionId: string | null;
  namespace: string;
  userId: string;
  downloads: Map<string, Promise<File>>;
};
let identity: { key: string; scope: Promise<ArtifactScope> } | undefined;

function assertCurrent(scope: ArtifactScope): void {
  if (
    scope.generation !== currentSessionGeneration() ||
    scope.context.apiBase !== currentApiBase() ||
    scope.selectionId !== selectedSpaceId()
  ) {
    throw new Error("Artifact session changed");
  }
}

function artifactScope(): Promise<ArtifactScope> {
  const generation = currentSessionGeneration();
  const apiBase = currentApiBase();
  const selectionId = selectedSpaceId();
  const key = JSON.stringify([apiBase, generation, selectionId]);
  if (identity?.key === key) return identity.scope;
  if (identity !== undefined) {
    imageArtifactUris.clear();
    imageArtifactSizes.clear();
    imageArtifactRequests.clear();
    resolvedImagePreviews.clear();
  }
  const scope = (async () => {
    const context = await captureApiRequestContext();
    const token = await loadSessionToken();
    if (
      apiBase !== context.apiBase ||
      generation !== currentSessionGeneration() ||
      selectionId !== selectedSpaceId()
    )
      throw new Error("Artifact session changed");
    const cachedUserId =
      queryClient.getQueryData(rpcQuery("me").queryKey)?.userId ??
      queryClient.getQueryData(accountRpcQuery("me").queryKey)?.userId;
    const userId = cachedUserId || (await rpc("me", {}, { requestContext: context })).userId;
    if (generation !== currentSessionGeneration()) throw new Error("Artifact session changed");
    if (!userId) throw new Error("Missing artifact owner");
    const result: ArtifactScope = {
      context,
      generation,
      selectionId,
      userId,
      namespace: await artifactCacheSession(token),
      downloads: new Map(),
    };
    assertCurrent(result);
    return result;
  })();
  const entry = { key, scope };
  identity = entry;
  void scope.catch(() => {
    if (identity === entry) identity = undefined;
  });
  return scope;
}

function requestKey(target: MobileArtifactTarget, artifactId: string, mimeType: string): string {
  return JSON.stringify([
    "botId" in target ? "bot" : "group",
    "botId" in target ? target.botId : target.groupId,
    artifactId,
    mimeType,
  ]);
}

function currentPreviewKey(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
): string {
  return JSON.stringify([
    currentApiBase(),
    currentSessionGeneration(),
    selectedSpaceId(),
    requestKey(target, artifactId, mimeType),
  ]);
}

function artifactCacheLocation(
  scope: ArtifactScope,
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
) {
  const root = new Directory(
    Paths.cache,
    "artifact-previews",
    scope.namespace,
    `endpoint-${encodeURIComponent(scope.context.apiBase)}`,
    `user-${encodeURIComponent(scope.userId)}`,
    `target-${encodeURIComponent("botId" in target ? `bot:${target.botId}` : `group:${target.groupId}`)}`,
    `artifact-${encodeURIComponent(artifactId)}`,
    `mime-${encodeURIComponent(mimeType)}`,
  );
  if (!root.exists) root.create({ intermediates: true });
  const file = new File(root, artifactCacheFileName(artifactId, mimeType));
  const metadata = new File(root, `${file.name}.json`);
  return { file, metadata };
}

async function cacheMobileArtifact(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
  cachedScope?: ArtifactScope,
): Promise<File> {
  const scope = cachedScope ?? (await artifactScope());
  assertCurrent(scope);
  const key = requestKey(target, artifactId, mimeType);
  const pending = scope.downloads.get(key);
  if (pending) {
    const file = await pending;
    assertCurrent(scope);
    return file;
  }
  const { file, metadata } = artifactCacheLocation(scope, target, artifactId, mimeType);
  // Legacy unscoped files and incomplete writes are never authorized cache entries.
  if (file.exists && metadata.exists) {
    try {
      if (JSON.parse(metadata.textSync()).key === key) return file;
    } catch {
      // A corrupt sidecar is a cache miss.
    }
  }
  const download = (async () => {
    // Invalidate first so an interrupted overwrite cannot leave valid metadata for wrong bytes.
    if (metadata.exists) metadata.delete();
    const streamed = await downloadArtifactBytes(scope.context, artifactId, file, {
      target,
      assertCurrent: () => assertCurrent(scope),
    });
    if (!streamed) {
      const artifact = await rpc(
        "artifacts/get",
        { ...target, artifactId },
        { timeoutMs: ARTIFACT_DOWNLOAD_TIMEOUT_MS, requestContext: scope.context },
      );
      assertCurrent(scope);
      file.create({ overwrite: true });
      file.writeSync(artifact.contentBase64, { encoding: "base64" });
    }
    assertCurrent(scope);
    metadata.create({ overwrite: true });
    metadata.writeSync(JSON.stringify({ key }));
    return file;
  })();
  scope.downloads.set(key, download);
  try {
    const downloaded = await download;
    assertCurrent(scope);
    return downloaded;
  } finally {
    scope.downloads.delete(key);
  }
}

/** An artifact's text, read through the same authenticated, session-scoped cache. */
export async function textMobileArtifact(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
): Promise<string> {
  return (await cacheMobileArtifact(target, artifactId, mimeType)).text();
}

/** Local playback URI using the same authenticated, session-scoped artifact cache. */
export async function playableArtifactUri(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
): Promise<string> {
  return (await cacheMobileArtifact(target, artifactId, mimeType)).uri;
}

export async function openMobileArtifact(
  target: MobileArtifactTarget,
  artifactId: string,
  name: string,
  mimeType: string,
): Promise<void> {
  const file = await cacheMobileArtifact(target, artifactId, mimeType);
  await shareNamedFile(file, mimeType, name);
}

const imageArtifactUris = createKeyedPromiseCache<string>(async (key) => {
  const request = imageArtifactRequests.get(key);
  if (!request) throw new Error("unknown image artifact");
  const file = await cacheMobileArtifact(
    request.target,
    request.artifactId,
    request.mimeType,
    request.scope,
  );
  return file.uri;
});
const imageArtifactRequests = new Map<
  string,
  { target: MobileArtifactTarget; artifactId: string; mimeType: string; scope: ArtifactScope }
>();

/**
 * Local file URI of an image artifact, downloaded with the session's authentication and cached on
 * disk. Concurrent callers (every bubble showing the same image) share one download.
 */
export async function imageArtifactUri(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
): Promise<string> {
  const scope = await artifactScope();
  assertCurrent(scope);
  const key = JSON.stringify([
    scope.context.apiBase,
    scope.userId,
    scope.namespace,
    scope.generation,
    requestKey(target, artifactId, mimeType),
  ]);
  imageArtifactRequests.set(key, { target, artifactId, mimeType, scope });
  const entry = imageArtifactUris.get(key);
  const uri = await entry;
  assertCurrent(scope);
  if (new File(uri).exists) return uri;
  imageArtifactUris.forget(key, entry);
  const refreshed = await imageArtifactUris.get(key);
  assertCurrent(scope);
  return refreshed;
}

// Natural dimensions share the URI cache's session lifetime; fitted sizes stay per layout.
const imageArtifactSizes = createKeyedPromiseCache<ImageSize>(
  (uri) =>
    new Promise((resolve, reject) => {
      Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
    }),
);

type ResolvedImagePreview = { uri: string; size: ImageSize };
const resolvedImagePreviews = new Map<string, ResolvedImagePreview>();
const previewListeners = new Map<string, Set<() => void>>();

function setResolvedImagePreview(key: string, preview: ResolvedImagePreview) {
  const prev = resolvedImagePreviews.get(key);
  if (
    prev &&
    prev.uri === preview.uri &&
    prev.size.width === preview.size.width &&
    prev.size.height === preview.size.height
  ) {
    return;
  }
  resolvedImagePreviews.set(key, preview);
  const listeners = previewListeners.get(key);
  if (listeners) for (const listener of listeners) listener();
}

/** Subscribes to in-memory preview updates (e.g. when a seeded temp URI upgrades to its durable cache file). */
export function subscribeImageArtifactPreview(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
  listener: () => void,
): () => void {
  const key = currentPreviewKey(target, artifactId, mimeType);
  let set = previewListeners.get(key);
  if (!set) {
    set = new Set();
    previewListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) previewListeners.delete(key);
  };
}

/** Synchronous lookup for an already-cached or just-uploaded image preview so it renders on frame 0. */
export function peekImageArtifactPreview(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
): ResolvedImagePreview | undefined {
  const key = currentPreviewKey(target, artifactId, mimeType);
  const cached = resolvedImagePreviews.get(key);
  if (!cached) return undefined;
  if (!cached.uri.startsWith("data:") && !new File(cached.uri).exists) {
    resolvedImagePreviews.delete(key);
    return undefined;
  }
  return cached;
}

type ExpectedArtifactScope = {
  apiBase: string;
  selectionId: string | null;
  userId: string;
  cacheSession: string;
  generation: number;
};

/**
 * Seeds the local artifact cache immediately after uploading an image so the sent chat message
 * renders from the bytes already on device instead of downloading them back from the server.
 */
export async function seedImageArtifactPreview(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
  source: {
    previewUri?: string;
    contentBase64?: string;
    size?: ImageSize;
    expectedScope?: ExpectedArtifactScope;
  },
): Promise<void> {
  if (!mimeType.startsWith("image/")) return;
  const expected = source.expectedScope;
  const matchesCurrent = () =>
    !expected ||
    (currentApiBase() === expected.apiBase &&
      currentSessionGeneration() === expected.generation &&
      selectedSpaceId() === expected.selectionId);
  if (!matchesCurrent()) return;
  const previewKey = currentPreviewKey(target, artifactId, mimeType);
  const knownSize =
    source.size && source.size.width > 0 && source.size.height > 0 ? source.size : undefined;
  if (
    source.previewUri &&
    knownSize &&
    (source.previewUri.startsWith("data:") || new File(source.previewUri).exists)
  ) {
    setResolvedImagePreview(previewKey, { uri: source.previewUri, size: knownSize });
  }
  const scope = await artifactScope();
  assertCurrent(scope);
  if (
    expected &&
    (scope.context.apiBase !== expected.apiBase ||
      scope.generation !== expected.generation ||
      scope.selectionId !== expected.selectionId ||
      scope.userId !== expected.userId ||
      scope.namespace !== expected.cacheSession)
  ) {
    if (resolvedImagePreviews.delete(previewKey)) {
      const listeners = previewListeners.get(previewKey);
      if (listeners) for (const listener of listeners) listener();
    }
    return;
  }
  const key = requestKey(target, artifactId, mimeType);
  if (scope.downloads.has(key)) return;
  const { file, metadata } = artifactCacheLocation(scope, target, artifactId, mimeType);
  let seeded = false;
  if (source.previewUri && !source.previewUri.startsWith("data:")) {
    try {
      const local = new File(source.previewUri);
      if (local.exists) {
        if (metadata.exists) metadata.delete();
        local.copySync(file, { overwrite: true });
        seeded = true;
      }
    } catch {
      // Fall back to base64 bytes if the temporary picker file was already cleaned up.
    }
  }
  if (!seeded && source.contentBase64) {
    if (metadata.exists) metadata.delete();
    file.create({ overwrite: true });
    file.writeSync(source.contentBase64, { encoding: "base64" });
    seeded = true;
  }
  if (!seeded) return;
  assertCurrent(scope);
  metadata.create({ overwrite: true });
  metadata.writeSync(JSON.stringify({ key }));
  const size = knownSize ?? (await imageArtifactSizes.get(file.uri));
  assertCurrent(scope);
  setResolvedImagePreview(previewKey, { uri: file.uri, size });
}

export async function imageArtifactPreview(
  target: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
): Promise<ResolvedImagePreview> {
  const previewKey = currentPreviewKey(target, artifactId, mimeType);
  const cached = resolvedImagePreviews.get(previewKey);
  if (cached && (cached.uri.startsWith("data:") || new File(cached.uri).exists)) {
    return cached;
  }
  const scope = await artifactScope();
  const uri = await imageArtifactUri(target, artifactId, mimeType);
  assertCurrent(scope);
  const size = await imageArtifactSizes.get(uri);
  assertCurrent(scope);
  const resolved = { uri, size };
  setResolvedImagePreview(previewKey, resolved);
  return resolved;
}

/** Share a file already on disk (for example an image the viewer is showing) without downloading it again. */
export async function shareLocalFile(uri: string, mimeType: string, name: string): Promise<void> {
  await shareNamedFile(new File(uri), mimeType, name);
}

/** A cache copy named for the destination, which takes its filename from the path. */
export function namedArtifactFile(source: File, mimeType: string, name: string): File {
  const dir = new Directory(source.parentDirectory, "shares", source.name || "attachment");
  dir.create({ intermediates: true, idempotent: true });
  const named = new File(dir, artifactShareFileName(name, mimeType));
  source.copySync(named, { overwrite: true });
  return named;
}

async function shareNamedFile(source: File, mimeType: string, name: string): Promise<void> {
  const shared = namedArtifactFile(source, mimeType, name);
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(shared.uri, { mimeType });
    return;
  }
  throw new Error(t`Saved ${name} locally`);
}
