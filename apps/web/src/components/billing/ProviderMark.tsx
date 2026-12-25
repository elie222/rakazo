import { modelMark } from "@rakazo/core";
import { ModelMarkIcon } from "../models/ModelMarkIcon";

/** A provider's mark, kept out of the startup bundle because the marks are large. */
export function ProviderMark({ name }: { name: string }) {
  return <ModelMarkIcon mark={modelMark({ provider: name })} className="size-4 text-foreground" />;
}
