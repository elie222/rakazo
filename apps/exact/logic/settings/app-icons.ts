import type { Sources } from "../../app.contract.d.ts";
import manifest from "../../app.json";

export const appIconChoices: Sources["appIconChoices"] = () => [
  { name: "", label: "Original", source: manifest.icons[0].src },
  ...manifest.alternate_icons.map(({ name, icons }) => ({
    name,
    label: name === "bowtie" ? "Bow tie" : name[0].toUpperCase() + name.slice(1),
    source: icons[0].src,
  })),
];
