// @vitest-environment ctrl-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useCompatibleModelDiscovery } from "./use-compatible-model-discovery.js";

it("runs discovery again when a reload resets an unchanged endpoint", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const baseUrl = "https://models.example.test/v1";
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      models: ["first-model", "saved"],
      modelLabels: { "first-model": "Public" },
    })
    .mockResolvedValueOnce({
      models: ["reloaded-model"],
      modelLabels: { "reloaded-model": "Draft" },
    });

  function Connection({ apiKey = "", enabled = [] }: { apiKey?: string; enabled?: string[] }) {
    const { probeModels, probeLabels, resetOpenAiCompatibleProbe } = useCompatibleModelDiscovery(
      {
        baseUrl,
        apiKey,
        credential: {
          id: "local",
          baseUrl,
          hasKey: true,
          enabledModelIds: ["saved", "first-model"],
          modelLabels: { saved: "First (saved)", "first-model": "First (first-model)" },
          originalModelNames: { saved: "First", "first-model": "First" },
        },
        apiProtocol: "chat-completions",
        headerRows: null,
        preset: { name: "Fixture", baseUrl, publicModels: true },
      },
      { request, enabledModelIds: enabled, onModels: () => {}, errorMessage: String },
    );
    return (
      <button type="button" onClick={resetOpenAiCompatibleProbe}>
        {probeModels.map((id) => probeLabels?.[id] ?? id).join(", ")} / {probeLabels?.saved}
      </button>
    );
  }

  try {
    await act(async () => root.render(<Connection />));
    await act(async () => vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1)));
    expect(container.textContent).toBe("First (first-model), First (saved) / First (saved)");
    await act(async () => container.querySelector("button")?.click());
    await act(async () => vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2)));
    expect(container.textContent).toBe("Draft / First (saved)");
    await act(async () => root.render(<Connection enabled={["Draft"]} />));
    expect(container.textContent).toBe("Draft (reloaded-model) / First (saved)");
    await act(async () => root.render(<Connection apiKey="changed" />));
    expect(container.textContent).toContain("Draft");
    expect(request).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("First (saved)");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
