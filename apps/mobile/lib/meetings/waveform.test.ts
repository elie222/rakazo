import { describe, expect, it } from "vitest";
import {
  emptyWaveform,
  formatRecordingClock,
  pushWaveformSample,
  recorderStageState,
  WAVEFORM_BAR_COUNT,
  waveformBarHeight,
} from "./waveform";

describe("meeting waveform and recorder stage", () => {
  it("starts flat at zero and shifts in only real clamped levels", () => {
    const idle = emptyWaveform(4);
    expect(idle).toEqual([0, 0, 0, 0]);

    const afterSpeech = pushWaveformSample(idle, 0.45, 4);
    expect(afterSpeech).toEqual([0, 0, 0, 0.45]);

    const afterClamping = pushWaveformSample(
      pushWaveformSample(pushWaveformSample(afterSpeech, 1.8, 4), -0.3, 4),
      Number.NaN,
      4,
    );
    expect(afterClamping).toEqual([0.45, 1, 0, 0]);
    expect(emptyWaveform()).toHaveLength(WAVEFORM_BAR_COUNT);
  });

  it("keeps zero audio strictly at the flat baseline height", () => {
    expect(waveformBarHeight(0, 3, 68)).toBe(3);
    expect(waveformBarHeight(-1, 3, 68)).toBe(3);
    expect(waveformBarHeight(0.5, 3, 68)).toBe(36);
    expect(waveformBarHeight(1, 3, 68)).toBe(68);
  });

  it("formats confirmed elapsed audio time with leading zero minutes", () => {
    expect(formatRecordingClock(-500)).toBe("00:00");
    expect(formatRecordingClock(0)).toBe("00:00");
    expect(formatRecordingClock(950)).toBe("00:00");
    expect(formatRecordingClock(5_000)).toBe("00:05");
    expect(formatRecordingClock(754_000)).toBe("12:34");
    expect(formatRecordingClock(3_723_000)).toBe("1:02:03");
  });

  it("derives stage visibility, control mode, waveform state, and saved-recordings header action", () => {
    expect(recorderStageState({ hasBot: true, phase: "ready", recordCount: 0 })).toEqual({
      showsRecorderStage: true,
      showsSavedHeaderAction: false,
      controlMode: "idle",
      waveformActive: false,
    });
    expect(recorderStageState({ hasBot: true, phase: "ready", recordCount: 2 })).toEqual({
      showsRecorderStage: true,
      showsSavedHeaderAction: true,
      controlMode: "idle",
      waveformActive: false,
    });
    expect(recorderStageState({ hasBot: true, phase: "starting", recordCount: 2 })).toEqual({
      showsRecorderStage: true,
      showsSavedHeaderAction: false,
      controlMode: "recording",
      waveformActive: false,
    });
    expect(recorderStageState({ hasBot: true, phase: "recording", recordCount: 2 })).toEqual({
      showsRecorderStage: true,
      showsSavedHeaderAction: false,
      controlMode: "recording",
      waveformActive: true,
    });
    expect(recorderStageState({ hasBot: true, phase: "saving", recordCount: 2 })).toEqual({
      showsRecorderStage: true,
      showsSavedHeaderAction: false,
      controlMode: "saving",
      waveformActive: false,
    });
    expect(recorderStageState({ hasBot: true, phase: "stopped", recordCount: 2 })).toEqual({
      showsRecorderStage: false,
      showsSavedHeaderAction: false,
      controlMode: "idle",
      waveformActive: false,
    });
    expect(recorderStageState({ hasBot: false, phase: "ready", recordCount: 2 })).toEqual({
      showsRecorderStage: false,
      showsSavedHeaderAction: false,
      controlMode: "idle",
      waveformActive: false,
    });
  });
});
