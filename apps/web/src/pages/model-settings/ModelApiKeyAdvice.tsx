import { modelApiKeyAdvice } from "@rakazo/i18n/model-provider";
import { FieldDescription } from "@rakazo/ui-web";

export function ModelApiKeyAdvice() {
  return <FieldDescription>{modelApiKeyAdvice()}</FieldDescription>;
}
