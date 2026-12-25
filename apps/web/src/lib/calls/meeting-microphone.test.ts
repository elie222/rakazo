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

it("stops waiting when a recording tab cannot respond", async () => {
  vi.stubGlobal("window", {});
  const meeting = new AbortController();
  const call = new AbortController();
  try {
    await claimMeetingMicrophone(meeting.signal, vi.fn());
    vi.useFakeTimers();
    const result = expect(claimVoiceMicrophone(call.signal)).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(5001);
    await result;
  } finally {
    vi.useRealTimers();
    call.abort();
    meeting.abort();
    vi.unstubAllGlobals();
  }
});

it("does not interrupt a failed meeting claimant on a subsequent voice claim", async () => {
  vi.stubGlobal("window", {});
  const holder = new AbortController();
  const failed = new AbortController();
  const call = new AbortController();
  const failedInterrupt = vi.fn();
  try {
    await claimMeetingMicrophone(holder.signal, () => holder.abort());
    await expect(claimMeetingMicrophone(failed.signal, failedInterrupt)).rejects.toMatchObject({
      code: "MICROPHONE_BUSY",
    });
    await claimVoiceMicrophone(call.signal);
    expect(holder.signal.aborted).toBe(true);
    expect(failedInterrupt).not.toHaveBeenCalled();
  } finally {
    call.abort();
    failed.abort();
    holder.abort();
    vi.unstubAllGlobals();
  }
});
