import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import {
  imageArtifactPreview,
  peekImageArtifactPreview,
  subscribeImageArtifactPreview,
} from "../../lib/artifacts/artifact-open";
import type { ImageSize } from "../../lib/messages/inline-image";

type SettledPreview =
  | { status: "ready"; uri: string; size: ImageSize }
  | { status: "error"; error: unknown };

const loading = { status: "loading" } as const;

export function useImagePreview(
  threadTarget: MobileArtifactTarget,
  artifactId: string,
  mimeType: string,
) {
  const ownerKind = "botId" in threadTarget ? "bot" : "group";
  const ownerId = "botId" in threadTarget ? threadTarget.botId : threadTarget.groupId;
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const target: MobileArtifactTarget =
        ownerKind === "bot" ? { botId: ownerId } : { groupId: ownerId };
      return (
        subscribeImageArtifactPreview?.(target, artifactId, mimeType, onStoreChange) ??
        (() => undefined)
      );
    },
    [ownerKind, ownerId, artifactId, mimeType],
  );
  const getSnapshot = useCallback(() => {
    const target: MobileArtifactTarget =
      ownerKind === "bot" ? { botId: ownerId } : { groupId: ownerId };
    return peekImageArtifactPreview?.(target, artifactId, mimeType);
  }, [ownerKind, ownerId, artifactId, mimeType]);
  const cached = useSyncExternalStore(subscribe, getSnapshot);
  const key = JSON.stringify([ownerKind, ownerId, artifactId, mimeType, cached?.uri]);
  const [result, setResult] = useState<{ key: string; preview: SettledPreview } | undefined>();

  useEffect(() => {
    if (cached) return;
    let cancelled = false;
    const target: MobileArtifactTarget =
      ownerKind === "bot" ? { botId: ownerId } : { groupId: ownerId };
    void imageArtifactPreview(target, artifactId, mimeType)
      .then(({ uri, size }) => {
        if (!cancelled) setResult({ key, preview: { status: "ready", uri, size } });
      })
      .catch((error: unknown) => {
        if (!cancelled) setResult({ key, preview: { status: "error", error } });
      });
    return () => {
      cancelled = true;
    };
  }, [key, ownerKind, ownerId, artifactId, mimeType, cached]);

  const preview =
    result?.key === key && result.preview.status === "error"
      ? result.preview
      : cached
        ? ({ status: "ready", uri: cached.uri, size: cached.size } as const)
        : result?.key === key
          ? result.preview
          : loading;

  return {
    preview,
    recordError: (error: unknown) => setResult({ key, preview: { status: "error", error } }),
  };
}
