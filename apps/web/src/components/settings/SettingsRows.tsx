import type { SettingsControl } from "@rakazo/contracts";
import type { ReactNode } from "react";

export const SETTINGS_CONTENT_WIDTH = "max-w-2xl";

/** A titled list of settings rows sharing one bordered surface. */
export function SettingsGroup({
  title,
  action,
  children,
  "data-testid": testId,
}: {
  title?: ReactNode;
  /** One control for the whole group, at the end of its title row (shown even without a title). */
  action?: ReactNode;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <section data-testid={testId}>
      {title || action ? (
        <div className="mb-2 flex items-center justify-end gap-3">
          {title ? (
            <h3 className="me-auto text-body font-medium text-foreground">{title}</h3>
          ) : null}
          {action}
        </div>
      ) : null}
      <div className="divide-y divide-border rounded-xl border border-border">{children}</div>
    </section>
  );
}

/**
 * One setting: its label and description in one column, the control beside them. The text wraps
 * inside its column, so the control only moves below it on a narrow screen. Detail goes below.
 */
export function SettingsRow({
  label,
  description,
  control,
  setting,
  children,
}: {
  label: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  /** The id a settings link uses to point at this row. */
  setting?: SettingsControl;
  children?: ReactNode;
}) {
  return (
    <div data-slot="settings-row" data-setting={setting} className="px-4 py-3">
      <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-32">
          <div className="text-body text-foreground">{label}</div>
          {description ? (
            <div className="mt-0.5 text-body-sm text-muted-foreground">{description}</div>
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
