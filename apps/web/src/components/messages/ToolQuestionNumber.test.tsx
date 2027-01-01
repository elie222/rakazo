// @vitest-environment ctrl-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ToolQuestionCard } from "./ToolQuestionCard";

it("allows the only whole answer inside fractional bounds", () => {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ToolQuestionCard
        messageId="message"
        target={{ botId: "bot" }}
        canAnswer
        block={{
          kind: "tool_question",
          status: "pending",
          expiresAt: "2030-01-01T00:00:00Z",
          publicKey: "",
          question: {
            source: "Example",
            message: "How many?",
            fields: [
              {
                name: "count",
                label: "Count",
                type: "number",
                required: true,
                integer: true,
                minimum: 0.5,
                maximum: 1.5,
              },
            ],
          },
        }}
      />
    </QueryClientProvider>,
  );
  const input = container.querySelector("input")!;
  input.value = "1";
  expect(input.checkValidity()).toBe(true);
  input.value = "1.5";
  expect(input.checkValidity()).toBe(false);
});
