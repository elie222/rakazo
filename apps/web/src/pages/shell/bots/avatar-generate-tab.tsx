import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { BOT_AVATAR_LOOK_MAX_LENGTH } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web/components/ui/button";
import { Textarea } from "@rakazo/ui-web/components/ui/textarea";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { Shimmer } from "../../../components/ai/primitives";
import { useSave } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";

const KEPT_PICTURES = 4;

export function AvatarGenerateTab({
  botId,
  value,
  onChange,
}: {
  botId: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [look, setLook] = useState("");
  const [pictures, setPictures] = useState<string[]>([]);
  const generate = useSave({
    save: (input: string, rpc) => rpc.botAvatars.generate({ botId, look: input }),
    onSaved: ({ image }) => {
      setPictures((now) => [image, ...now].slice(0, KEPT_PICTURES));
      onChange(image);
    },
  });
  const ready = look.trim().length > 0 && !generate.pending;

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) generate.run(look.trim());
      }}
    >
      <Textarea
        aria-label={t`Describe the look`}
        placeholder={t`A cheerful fox in a green hoodie, flat illustration`}
        value={look}
        maxLength={BOT_AVATAR_LOOK_MAX_LENGTH}
        rows={3}
        onChange={(event) => {
          setLook(event.target.value);
          generate.reset();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {pictures.length > 0 ? (
        <div className="grid grid-cols-4 gap-2" data-testid="avatar-generated-pictures">
          {pictures.map((picture, index) => (
            <button
              key={picture}
              type="button"
              aria-label={t`Generated picture ${index + 1}`}
              aria-pressed={picture === value}
              onClick={() => onChange(picture)}
              className={`overflow-hidden rounded-full outline-none ring-offset-2 ring-offset-background transition focus-visible:ring-2 focus-visible:ring-ring ${
                picture === value ? "ring-2 ring-foreground" : "opacity-80 hover:opacity-100"
              }`}
            >
              <img src={picture} alt="" className="aspect-square w-full object-cover" />
            </button>
          ))}
        </div>
      ) : null}
      {generate.error ? (
        <p role="alert" className="text-body-sm text-destructive">
          {errorText(generate.error, t`Couldn't generate a picture`)}
        </p>
      ) : null}
      <Button type="submit" variant="secondary" disabled={!ready} className="w-full">
        <Sparkles size={14} />
        {generate.pending ? (
          <Shimmer>
            <Trans>Generating</Trans>
          </Shimmer>
        ) : pictures.length > 0 ? (
          <Trans>Generate another</Trans>
        ) : (
          <Trans>Generate</Trans>
        )}
      </Button>
    </form>
  );
}
