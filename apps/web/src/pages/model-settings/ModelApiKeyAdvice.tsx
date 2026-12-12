import { modelApiKeyAdvice } from "@rakazo/i18n/model-provider";
import { FieldDescription } from "@rakazo/ui-web";

export function ModelApiKeyAdvice({ id, show = true }: { id: string; show?: boolean }) {
  return (
    <FieldDescription id={id} aria-live="polite" className="empty:sr-only">
      {show ? modelApiKeyAdvice() : null}
    </FieldDescription>
  );
}
