import { renameRoutineSkillMentions, renameRoutineSkills } from "@rakazo/core";
import { expect, it } from "vitest";
import { importedSkillNames } from "./agent-import-skill-names.js";

const skill = (name: string, saved = name) => ({ id: name, title: name, name: saved });

it("follows a reused skill to the user's copy without touching a longer name that starts the same", () => {
  // `garden` is left out of the plan: the user already has it as `garden-2`.
  const added = [skill("garden tools")];
  const names = importedSkillNames(
    ["garden", "garden-2"],
    { skills: added },
    { skills: added },
    ["garden tools"],
    new Map([["garden", "garden-2"]]),
  );

  expect(renameRoutineSkillMentions("Use @garden tools, then @garden.", names)).toBe(
    "Use @garden tools, then @garden-2.",
  );
  expect(renameRoutineSkills("/garden\nThen @garden tools.", names)).toBe(
    "/garden-2\nThen @garden tools.",
  );
});

it("follows a skill renamed on a clash only when it is added", () => {
  const plan = { skills: [skill("garden"), skill("digest")] };
  const resolved = { skills: [skill("garden", "garden-2"), skill("digest", "digest-2")] };
  const names = importedSkillNames(["garden", "digest"], plan, resolved, ["garden"]);

  expect(renameRoutineSkills("Use skill: garden\nThen @digest.", names)).toBe(
    "Use skill: garden-2\nThen @digest.",
  );
});
