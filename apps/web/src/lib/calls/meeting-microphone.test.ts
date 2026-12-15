import { expect, it, vi } from "vitest";
import { claimMeetingMicrophone, claimVoiceMicrophone } from "./meeting-microphone";

it("hands the microphone to a different tab before call audio starts and excludes new meetings", async () => {
  vi.stubGlobal("window", {});
  const meeting = new AbortController();
  const call = new AbortController();
  const other = new AbortController();
  try {
    await claimMeetingMicrophone(meeting.signal, () => meeting.abort());
    await claimVoiceMicrophone(call.signal);
    expect(meeting.signal.aborted).toBe(true);
    await expect(claimMeetingMicrophone(other.signal, vi.fn())).rejects.toMatchObject({
      code: "MICROPHONE_BUSY",
    });
  } finally {
    call.abort();
    meeting.abort();
    other.abort();
    vi.unstubAllGlobals();
  }
});
