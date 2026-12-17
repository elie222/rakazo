// @vitest-environment jsdom

import type { RpcInput, RpcOutput } from "@rakazo/contracts";
import { MODEL_DISCOVERY_DELAY_MS } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useVoiceDiscovery } from "./use-voice-discovery.js";

it("shares one model list until a separate recognizer is set and ignores stale draft replies", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const rootNode = document.body.appendChild(document.createElement("div"));
  const root = createRoot(rootNode);
  const earlier = deferred<RpcOutput<"voice/discover">>();
  const request = vi.fn(async ({ baseUrl, list, ttsModel }: RpcInput<"voice/discover">) => {
    if (baseUrl.includes("first")) return earlier.promise;
    if (list === "voices") return { voices: [{ id: "custom", label: ttsModel ?? "" }], models: [] };
    return { models: [list], voices: [] };
  });
  function Form({ host, stt, model }: { host: string; stt: boolean; model: string }) {
    const result = useVoiceDiscovery(
      {
        baseUrl: `https://${host}.example.test`,
        sttBaseUrl: stt ? "https://other.example.test" : "",
        ttsModel: model,
        sttModel: "",
        speechModel: "",
        transcriptionVocabulary: undefined,
        apiKey: "",
        sttApiKey: "",
      },
      undefined,
      request,
      true,
    );
    return (
      <div>
        {[result.speechModels, result.transcriptionModels, result.voices[0]?.label].join("|")}
      </div>
    );
  }
  const advance = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(MODEL_DISCOVERY_DELAY_MS);
    });
  try {
    await act(async () => root.render(<Form host="first" stt={false} model="one" />));
    await advance();
    await act(async () => root.render(<Form host="next" stt={false} model="two" />));
    await advance();
    expect(rootNode.textContent).toBe("speech|speech|two");
    expect(request).toHaveBeenCalledTimes(4);
    await act(async () =>
      earlier.resolve({ models: ["stale"], voices: [{ id: "old", label: "old" }] }),
    );
    expect(rootNode.textContent).toBe("speech|speech|two");
    await act(async () => root.render(<Form host="next" stt model="three" />));
    expect(rootNode.textContent).toBe("speech||");
    await advance();
    expect(rootNode.textContent).toBe("speech|transcription|three");
    expect(request).toHaveBeenCalledTimes(6);
  } finally {
    await act(async () => root.unmount());
    rootNode.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
