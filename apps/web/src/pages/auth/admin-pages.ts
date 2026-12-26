import { msg } from "@lingui/core/macro";
import { lazyComponent } from "../../lib/platform/preload-recovery";

/** The pages under /admin, in the order its menu lists them. */
export const adminPages = [
  {
    path: "/admin/access",
    label: msg`Free access`,
    Page: lazyComponent(() => import("./AdminAccessPage").then((module) => module.AdminAccessPage)),
  },
  {
    path: "/admin/plugins",
    label: msg`Plugin submissions`,
    Page: lazyComponent(() =>
      import("../plugins/AdminPluginsPage").then((module) => module.AdminPluginsPage),
    ),
  },
  {
    path: "/admin/templates",
    label: msg`Shared bots`,
    Page: lazyComponent(() =>
      import("../bot-templates/AdminBotTemplatesPage").then(
        (module) => module.AdminBotTemplatesPage,
      ),
    ),
  },
  {
    path: "/admin/defaults",
    label: msg`Server defaults`,
    Page: lazyComponent(() =>
      import("./AdminDefaultsPage").then((module) => module.AdminDefaultsPage),
    ),
  },
];
