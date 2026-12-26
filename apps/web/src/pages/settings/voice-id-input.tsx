import type { VoiceInfo } from "@rakazo/contracts";
import { Input } from "@rakazo/ui-web";
import { isComposingKey } from "../shell/shell-shortcuts";

/** A voice typed by id, with the provider's voices as suggestions. */
export function VoiceIdInput({
  id,
  value,
  voices,
  disabled,
  onChange,
  onBlur,
}: {
  id: string;
  value: string;
  voices: VoiceInfo[];
  disabled: boolean;
  onChange: (voiceId: string) => void;
  onBlur: () => void;
}) {
  return (
    <>
      <Input
        id={id}
        list={`${id}-list`}
        className="w-full"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || isComposingKey(event.nativeEvent)) return;
          event.preventDefault();
          event.currentTarget.blur();
        }}
      />
      <datalist id={`${id}-list`}>
        {voices.map((voice) => (
          <option key={voice.id} value={voice.id}>
            {voice.label}
            {voice.description ? ` (${voice.description})` : ""}
          </option>
        ))}
      </datalist>
    </>
  );
}
