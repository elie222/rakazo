import { useLingui } from "@lingui/react/macro";
import { Button, CopyTextFallback, useCopyText } from "@rakazo/ui-web";
import { Check, Copy } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

type ButtonProps = ComponentProps<typeof Button>;

/**
 * Shared copy button with temporary confirmation feedback and automatic manual-copy fallback
 * when clipboard access fails (for example on plain-HTTP self-hosted origins).
 */
export function CopyButton({
  text,
  label,
  copiedLabel,
  fallbackTitle,
  iconOnly = false,
  variant = "ghost",
  size,
  className,
  onCopied,
  ...props
}: Omit<ButtonProps, "children" | "onClick"> & {
  text: string;
  label?: ReactNode;
  copiedLabel?: ReactNode;
  fallbackTitle?: string;
  iconOnly?: boolean;
  onCopied?: () => void;
}) {
  const { t } = useLingui();
  const [copied, copy, failed, reset, failedText] = useCopyText();
  const resolvedLabel = label ?? t`Copy`;
  const resolvedCopiedLabel = copiedLabel ?? t`Copied`;
  const resolvedSize = size ?? (iconOnly ? "icon" : "sm");

  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={resolvedSize}
        aria-label={
          props["aria-label"] ??
          (iconOnly
            ? copied
              ? typeof resolvedCopiedLabel === "string"
                ? resolvedCopiedLabel
                : t`Copied`
              : typeof resolvedLabel === "string"
                ? resolvedLabel
                : t`Copy`
            : undefined)
        }
        className={className}
        onClick={() => {
          void copy(text).then((ok) => {
            if (ok) onCopied?.();
          });
        }}
        {...props}
      >
        {copied ? (
          <Check aria-hidden data-icon={iconOnly ? undefined : "inline-start"} />
        ) : (
          <Copy aria-hidden data-icon={iconOnly ? undefined : "inline-start"} />
        )}
        {iconOnly ? null : copied ? resolvedCopiedLabel : resolvedLabel}
      </Button>
      <CopyTextFallback
        open={failed}
        onOpenChange={(open) => {
          if (!open) reset();
        }}
        text={failedText}
        label={fallbackTitle ?? t`Copy text`}
      />
    </>
  );
}
