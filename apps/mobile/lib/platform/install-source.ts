import { bestEffort } from "@rakazo/logging/best-effort";

/** Where this Android build came from, or null when the installer is unknown. */
export async function androidInstallSource(): Promise<"play" | "apk" | null> {
  const { requireOptionalNativeModule } = await import("expo-modules-core");
  const native = requireOptionalNativeModule<{
    getInstallSource(): Promise<"play" | "apk" | null>;
  }>("RakazoInstallSource");
  return (await bestEffort("read Android install source", native?.getInstallSource())) ?? null;
}

/** Only a known sideloaded APK can use web checkout on Android. */
export async function sellsPlans(os: string): Promise<boolean> {
  return os !== "android" || (await androidInstallSource()) === "apk";
}
