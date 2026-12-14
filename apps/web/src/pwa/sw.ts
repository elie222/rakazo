import type { ServiceWorkerScope } from "./service-worker";
import { installServiceWorker } from "./service-worker";

declare const self: ServiceWorkerScope;
// Replaced with the built shell and its versioned cache name by the PWA build plugin.
declare const __AUTOBOTS_SW_PRECACHE__: string[];
declare const __AUTOBOTS_SW_CACHE__: string;

installServiceWorker(self, __AUTOBOTS_SW_PRECACHE__, __AUTOBOTS_SW_CACHE__);
