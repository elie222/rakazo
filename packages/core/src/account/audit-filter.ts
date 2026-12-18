import type { AuditEventFilter, AuditOutcome } from "@rakazo/contracts";

export type AuditFilterDraft = {
  actorLabel?: string;
  action?: string;
  outcome?: AuditOutcome;
  from?: string;
  through?: string;
};

/** Calendar days are local and inclusive. The API ends just before the next local midnight. */
export function auditFilter({
  actorLabel,
  action,
  outcome,
  from,
  through,
}: AuditFilterDraft): AuditEventFilter {
  const end = through ? new Date(`${through}T00:00:00`) : null;
  if (end) end.setDate(end.getDate() + 1);
  return {
    ...(actorLabel?.trim() && { actorLabel: actorLabel.trim() }),
    ...(action?.trim() && { action: action.trim() }),
    ...(outcome && { outcome }),
    ...(from && { from: new Date(`${from}T00:00:00`).toISOString() }),
    ...(end && { to: end.toISOString() }),
  };
}

export function auditExportPath(filter: AuditEventFilter) {
  const query = new URLSearchParams(filter).toString();
  return `/api/audit-events/export${query ? `?${query}` : ""}`;
}
