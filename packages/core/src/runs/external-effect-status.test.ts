import { describe, expect, it } from "vitest";
import { approvalEffectStatusSources, mediaJobStatusSources } from "./external-effect-status.js";

describe("external effect status machines", () => {
  it("decides an approval only while it is still intended", () => {
    expect(approvalEffectStatusSources("approved").in).toEqual(["intended"]);
    expect(approvalEffectStatusSources("denied").in).toEqual(["intended"]);
  });

  it("completes a media job only from a poll", () => {
    expect(mediaJobStatusSources("media_completed").in).toEqual(["media_polling"]);
  });
});
