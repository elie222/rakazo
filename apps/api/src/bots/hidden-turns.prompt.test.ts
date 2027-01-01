import { describe, expect, it } from "vitest";
import { botIntroPrompt, mcpConnectedPrompt } from "./hidden-turns.prompt.js";

describe("hidden turn prompts", () => {
  it("includes ask_user and update_bot guidance unless disabled", () => {
    const enabled = botIntroPrompt({ userName: "Ada", spaceName: "Ops", disabledBuiltinTools: [] });
    expect(enabled).toContain("Ada made you.");
    expect(enabled).toContain('team space is called "Ops"');
    expect(enabled).toContain("ask_user");
    expect(enabled).toContain("update_bot");

    const disabled = botIntroPrompt({
      userName: "",
      spaceName: null,
      disabledBuiltinTools: ["ask_user", "update_bot"],
    });
    expect(disabled).not.toContain("ask_user");
    expect(disabled).not.toContain("update_bot");
  });

  it("includes signup survey context when provided", () => {
    const prompt = botIntroPrompt({
      userName: "Ada",
      spaceName: null,
      disabledBuiltinTools: [],
      signupSurvey: {
        use: "work",
        teamSize: "2-10",
        reason: "Triage client emails every morning",
      },
    });
    expect(prompt).toContain("They signed up for work (team of 2-10).");
    expect(prompt).toContain('They said they signed up to: "Triage client emails every morning".');
    expect(prompt).toContain("Build directly on what they said they signed up for");
  });

  it("does not ask for a first name it does not have", () => {
    const withName = botIntroPrompt({ userName: "Ada", spaceName: null, disabledBuiltinTools: [] });
    const noName = botIntroPrompt({ userName: "", spaceName: null, disabledBuiltinTools: [] });
    expect(withName).toContain("greets them by first name");
    expect(noName).toContain("Its question greets them in a few words");
    expect(noName).not.toContain("first name");
  });

  it("anchors options in apps connected during onboarding", () => {
    const prompt = botIntroPrompt({
      userName: "Ada",
      spaceName: null,
      disabledBuiltinTools: [],
      connectedApps: ["Gmail", "Google Calendar"],
    });
    expect(prompt).toContain('They already connected "Gmail", "Google Calendar".');
    expect(prompt).toContain("Anchor your options in the apps they connected");
  });

  it("escapes quotes in connected MCP server names", () => {
    expect(mcpConnectedPrompt('Docs "beta"')).toContain('"Docs \\"beta\\""');
  });
});
