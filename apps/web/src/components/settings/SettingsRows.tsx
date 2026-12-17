import { cn, Label, SectionHeading, Switch } from "@rakazo/ui-web";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useId } from "react";

export const SETTINGS_CONTENT_WIDTH = "max-w-2xl";

/**
 * A titled list of settings rows sharing one bordered surface. Pass `as="ul"` or `as="ol"` when
 * the children are `li` items.
 */
export function SettingsGroup({
  title,
  action,
  as: List = "div",
  className,
  children,
  "data-testid": testId,
}: {
  title?: ReactNode;
  /** One control for the whole group, at the end of its title row (shown even without a title). */
  action?: ReactNode;
  as?: "div" | "ul" | "ol";
  className?: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <section data-testid={testId} className={className}>
      {title || action ? (
        <div className="mb-2.5 flex min-h-7 items-center justify-end gap-3">
          {title ? (
            <SectionHeading data-setting-label variant="heading" className="me-auto">
              {title}
            </SectionHeading>
          ) : null}
          {action}
        </div>
      ) : null}
      <List className="divide-y divide-border rounded-xl border border-border">{children}</List>
    </section>
  );
}

/** A bordered block of content that is not a list of rows, such as a plan or a usage summary. */
export function SettingsCard({
  className,
  children,
  "data-testid": testId,
}: {
  className?: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <div data-testid={testId} className={cn("rounded-xl border border-border p-4", className)}>
      {children}
    </div>
  );
}

/**
 * One setting: its label and description in one column, the control beside them. The text wraps
 * inside its column, so the control only moves below it on a narrow screen. Detail goes below.
 * With `labelFor`, the label names the control with that id, and the label and description have
 * the ids `${labelFor}-label` and `${labelFor}-description` for its `aria-labelledby` and
 * `aria-describedby`.
 */
export function SettingsRow({
  label,
  labelFor,
  description,
  control,
  children,
}: {
  label: ReactNode;
  labelFor?: string;
  description?: ReactNode;
  control?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div data-slot="settings-row" className="px-4 py-3">
      <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-32">
          {labelFor ? (
            <Label
              data-setting-label
              id={`${labelFor}-label`}
              htmlFor={labelFor}
              className="text-body font-normal text-foreground"
            >
              {label}
            </Label>
          ) : (
            <div data-setting-label className="text-body text-foreground">
              {label}
            </div>
          )}
          {description ? (
            <div
              id={labelFor ? `${labelFor}-description` : undefined}
              className="mt-0.5 text-body-sm text-muted-foreground"
            >
              {description}
            </div>
          ) : null}
        </div>
        {control ? (
          <div className="flex max-w-full shrink-0 items-center gap-2">{control}</div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/** A setting that is on or off and applies at once. */
export function SettingsSwitchRow({
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
  children,
  "data-testid": testId,
}: {
  label: ReactNode;
  description?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
  children?: ReactNode;
  "data-testid"?: string;
}) {
  const id = useId();
  return (
    <SettingsRow
      label={label}
      labelFor={id}
      description={description}
      control={
        <Switch
          id={id}
          // Named from the label explicitly: Base UI only finds it after hydration otherwise.
          aria-labelledby={`${id}-label`}
          aria-describedby={description ? `${id}-description` : undefined}
          data-testid={testId}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onCheckedChange}
        />
      }
    >
      {children}
    </SettingsRow>
  );
}

/** A row that opens a page of its own, inside a `SettingsGroup` list. */
export function SettingsListRow({
  leading,
  label,
  labelTestId,
  disabled,
  onClick,
  className,
  children,
}: {
  leading?: ReactNode;
  label: ReactNode;
  labelTestId?: string;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex min-h-[52px] w-full items-center gap-2.5 py-2 ps-3 pe-3 text-start outline-none first:rounded-t-xl hover:bg-accent/50 focus-visible:ring-3 focus-visible:ring-ring/50",
        className,
      )}
    >
      {leading}
      <span
        data-testid={labelTestId}
        className="min-w-0 flex-1 truncate text-body-lg text-foreground"
      >
        {label}
      </span>
      {children}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
    </button>
  );
}
