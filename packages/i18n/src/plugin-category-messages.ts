import type { PluginMarketplaceEntry } from "@rakazo/contracts";

type PluginCategory = NonNullable<PluginMarketplaceEntry["category"]>;

export const pluginCategoryMessages = {
  productivity: /* i18n */ { id: "Productivity", message: "Productivity" },
  communication: /* i18n */ { id: "Communication", message: "Communication" },
  sales: /* i18n */ { id: "Sales & CRM", message: "Sales & CRM" },
  marketing: /* i18n */ { id: "Marketing", message: "Marketing" },
  finance: /* i18n */ { id: "Finance", message: "Finance" },
  people: /* i18n */ { id: "Recruiting & HR", message: "Recruiting & HR" },
  design: /* i18n */ { id: "Design", message: "Design" },
  code: /* i18n */ { id: "Developer", message: "Developer" },
  data: /* i18n */ { id: "Data", message: "Data" },
  ops: /* i18n */ { id: "Security & Ops", message: "Security & Ops" },
} satisfies Record<PluginCategory, { id: string; message: string }>;
