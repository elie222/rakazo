import { expect, it } from "vitest";
import { groupsOf } from "./collection-groups.js";

it("counts a record once per label when distinct options share a label", () => {
  const groups = groupsOf(
    {
      id: "tags",
      name: "Tags",
      type: "multi_select",
      options: [
        { id: "a", label: "Red" },
        { id: "b", label: "Blue" },
        { id: "c", label: "Red" },
      ],
    },
    ["a", "b", "c"],
  );
  expect(groups).toEqual(["Red", "Blue"]);
});

it("groups a stored empty multi-select with other unset values", () => {
  const field = { id: "tags", name: "Tags", type: "multi_select" } as const;
  expect(groupsOf(field, [])).toEqual(groupsOf(field, null));
});
