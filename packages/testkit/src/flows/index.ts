import { archivist } from "./archivist/archivist.js";
import { blockedSite } from "./blocked-site/blocked-site.js";
import { connectMcp } from "./connect-mcp.js";
import type { Flow } from "./flow.js";
import { honestCompletion } from "./honest-completion/honest-completion.js";
import { inboxTriage } from "./inbox-triage/inbox-triage.js";
import { photoLibrary } from "./photo-library.js";
import { priceWatch } from "./price-watch/price-watch.js";
import { researchToPage } from "./research-to-page/research-to-page.js";
import { spreadsheetAnalysis } from "./spreadsheet-analysis/spreadsheet-analysis.js";
import { standingRules } from "./standing-rules/standing-rules.js";
import { tableBooking } from "./table-booking/table-booking.js";
import { tripPlan } from "./trip-plan/trip-plan.js";
import { weeklyShopping } from "./weekly-shopping.js";

export const FLOWS: Flow[] = [
  weeklyShopping,
  connectMcp,
  photoLibrary,
  blockedSite,
  tableBooking,
  honestCompletion,
  spreadsheetAnalysis,
  researchToPage,
  inboxTriage,
  tripPlan,
  priceWatch,
  standingRules,
  archivist,
];
