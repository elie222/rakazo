import { useEffect, useState } from "react";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { imageArtifactPreview, peekImageArtifactPreview } from "../../lib/artifacts/artifact-open";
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
  const key = JSON.stringify([ownerKind, ownerId, artifactId, mimeType]);
  const cached = peekImageArtifactPreview?.(threadTarget, artifactId, mimeType);
  const [result, setResult] = useState<{ key: string; preview: SettledPreview } | undefined>(() =>
    cached ? { key, preview: { status: "ready", uri: cached.uri, size: cached.size } } : undefined,
  );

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
    result?.key === key
      ? result.preview
      : cached
        ? ({ status: "ready", uri: cached.uri, size: cached.size } as const)
        : loading;

  return {
    preview,
    recordError: (error: unknown) => setResult({ key, preview: { status: "error", error } }),
  };
}
