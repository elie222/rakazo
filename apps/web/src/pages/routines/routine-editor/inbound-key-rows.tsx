import { useLingui } from "@lingui/react/macro";
import { Button, cn } from "@rakazo/ui-web";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import type { ReactNode } from "react";
import { useCopyText } from "../../../lib/copy-text";

/** The URL and key a sender needs, with the key hidden until the person shows it. */
export function InboundKeyRows({
  kind,
  path,
  secret,
  onReveal,
  onHide,
  className,
}: {
  kind: "webhook" | "github";
  path: string;
  secret: string | null;
  onReveal: () => void;
  onHide: () => void;
  className?: string;
}) {
  const { t } = useLingui();
  const hidden = "••••••••";
  const credential =
    kind === "github"
      ? { label: t`Secret`, value: secret ?? hidden }
      : { label: t`Header`, value: `Authorization: Bearer ${secret ?? hidden}` };
  return (
    <div className={cn("space-y-2", className)}>
      <CopyRow label={t`URL`} value={path} />
      <CopyRow label={credential.label} value={credential.value} copyable={Boolean(secret)}>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={secret ? t`Hide key` : t`Show key`}
          onClick={secret ? onHide : onReveal}
          className="text-muted-foreground"
        >
          {secret ? <EyeOff /> : <Eye />}
        </Button>
      </CopyRow>
    </div>
  );
}

/** One labelled value a sender pastes into another service, with a copy button. */
function CopyRow({
  label,
  value,
  copyable = true,
  children,
}: {
  label: string;
  value: string;
  copyable?: boolean;
  /** Extra controls before the copy button. */
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const [copied, copy] = useCopyText();
  return (
    <div className="flex items-center gap-0.5 rounded-lg bg-muted py-0.5 pr-0.5 pl-2.5">
      <span className="w-14 shrink-0 text-label text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-label text-foreground/75">
        {value}
      </span>
      {children}
      {copyable ? (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={copied ? t`Copied` : t`Copy ${label}`}
          onClick={() => copy(value)}
          className="text-muted-foreground"
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      ) : null}
    </div>
  );
}
