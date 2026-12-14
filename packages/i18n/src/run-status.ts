import type { RunStatus } from "@autobots/contracts";

export const runStatusMessages = {
  queued: /* i18n */ { id: "Queued", message: "Queued" },
  leased: /* i18n */ { id: "Starting", message: "Starting" },
  running: /* i18n */ { id: "Running", message: "Running" },
  waiting_input: /* i18n */ { id: "Needs input", message: "Needs input" },
  waiting_takeover: /* i18n */ { id: "Needs takeover", message: "Needs takeover" },
  completed: /* i18n */ { id: "Done", message: "Done" },
  failed: /* i18n */ { id: "Failed", message: "Failed" },
  cancelled: /* i18n */ { id: "Cancelled", message: "Cancelled" },
} satisfies Record<RunStatus, { id: string; message: string }>;
