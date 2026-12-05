import { describe, expect, it } from "vitest";
import { PUBLIC_API_OPENAPI as document } from "./openapi.js";

describe("publicApiOpenApi", () => {
  it("describes the task API with JSON Schema bodies", () => {
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(["/tasks", "/tasks/{id}", "/tasks/{id}/messages"]),
    );
    expect(document.components.schemas.CreateTaskInput).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["bot", "input"]),
    });
    expect(document.components.schemas.Task).toMatchObject({
      properties: { status: { enum: expect.arrayContaining(["needs_input"]) } },
    });
    expect(JSON.stringify(document)).not.toContain('"$schema"');
  });
});
