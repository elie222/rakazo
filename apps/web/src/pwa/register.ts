type ServiceWorkerHost = Pick<Window, "addEventListener" | "navigator" | "rakazoDesktop">;

/**
 * Production browsers only. Dev must always reach Vite, and Electron serves the
 * renderer itself, so a worker there would shadow the bundled assets.
 */
export function registerServiceWorker(
  target: ServiceWorkerHost = window,
  production: boolean = import.meta.env.PROD,
): void {
  if (
    !production ||
    target.rakazoDesktop ||
    typeof target.navigator?.serviceWorker?.register !== "function"
  ) {
    return;
  }
  target.addEventListener(
    "load",
    () => {
      const serviceWorker = target.navigator?.serviceWorker;
      if (typeof serviceWorker?.register !== "function") return;
      serviceWorker.register("/sw.js").catch(() => undefined);
    },
    { once: true },
  );
}
