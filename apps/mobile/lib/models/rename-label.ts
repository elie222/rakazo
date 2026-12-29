import { MAX_MODEL_CONNECTION_LABEL } from "@rakazo/contracts";
import { sliceWellFormed } from "@rakazo/core";

export function renameLabel(value: string | undefined) {
  return value ? sliceWellFormed(value.trim(), MAX_MODEL_CONNECTION_LABEL) : undefined;
}
