import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { expect, it } from "vitest";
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
});
