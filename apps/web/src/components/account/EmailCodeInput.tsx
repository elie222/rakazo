import { useLingui } from "@lingui/react/macro";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@rakazo/ui-web";

export const EMAIL_CODE_LENGTH = 6;
const SLOTS = Array.from({ length: EMAIL_CODE_LENGTH }, (_, index) => index);

/** The six-digit code an email sign-in sends. */
export function EmailCodeInput({
  value,
  disabled,
  onChange,
  onComplete,
}: {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onComplete: (value: string) => void;
}) {
  const { t } = useLingui();
  // A number reads left to right in every language.
  return (
    <div dir="ltr" className="flex w-full justify-center">
      <InputOTP
        aria-label={t({ message: "Code", context: "email sign-in" })}
        maxLength={EMAIL_CODE_LENGTH}
        pattern={"^\\d+$"}
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        disabled={disabled}
        value={value}
        onChange={onChange}
        onComplete={onComplete}
      >
        <InputOTPGroup>
          {SLOTS.map((index) => (
            <InputOTPSlot
              key={index}
              index={index}
              className="size-12 text-heading3 first:rounded-l-xl last:rounded-r-xl"
            />
          ))}
        </InputOTPGroup>
      </InputOTP>
    </div>
  );
}
