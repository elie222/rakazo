import type { PointSourceBlock } from "@rakazo/contracts";

export function pointSourceNote({
  kind: _kind,
  imageArtifactId,
  ...source
}: PointSourceBlock): string {
  const json = JSON.stringify(imageArtifactId ? { ...source, image: "attached" } : source)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  return `<screen_source>${json}</screen_source>`;
}
