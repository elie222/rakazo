import { lazyComponent } from "../../../../lib/platform/preload-recovery";

export const MoneyCard = lazyComponent(() =>
  import("./money-card").then((module) => module.MoneyCard),
);
