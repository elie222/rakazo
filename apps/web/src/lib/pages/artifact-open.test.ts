// @vitest-environment jsdom
import type { Me } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { applyAccountCapabilities } from "../bootstrap";
import { artifactContentPath, downloadsArtifactAsStream } from "./artifact-open";

it("builds a same-origin download path and streams only files over the JSON limit", () => {
  expect(artifactContentPath({ botId: "bot/1" }, "art 1")).toBe(
    "/api/artifacts/art%201/content?botId=bot%2F1",
  );
  expect(artifactContentPath({ groupId: "group-1" }, "art-1")).toBe(
    "/api/artifacts/art-1/content?groupId=group-1",
  );
  expect(downloadsArtifactAsStream(ATTACHMENT_MAX_BYTES)).toBe(false);
  expect(downloadsArtifactAsStream(ATTACHMENT_MAX_BYTES + 1)).toBe(true);
  applyAccountCapabilities({ labs: [], maxUploadSizeBytes: 1024 } as unknown as Me);
  try {
    expect(downloadsArtifactAsStream(1024)).toBe(false);
    expect(downloadsArtifactAsStream(1025)).toBe(true);
  } finally {
    applyAccountCapabilities({
      labs: [],
      maxUploadSizeBytes: ATTACHMENT_MAX_BYTES,
    } as unknown as Me);
  }
});
