import { bestEffort } from "@rakazo/logging/best-effort";
import { requireOptionalNativeModule } from "expo-modules-core";

/** Where this Android build came from, or null when the installer is unknown. */
export async function androidInstallSource(): Promise<"play" | "apk" | null> {
  const native = requireOptionalNativeModule<{
    getInstallSource(): Promise<"play" | "apk" | null>;
  }>("RakazoInstallSource");
  return (await bestEffort("read Android install source", native?.getInstallSource())) ?? null;
}
