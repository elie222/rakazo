import type { SandboxProvider } from "@autobots/adapter-kit";
import { NoneSandboxProvider } from "../../providers/computer/none/none-sandbox.js";
import type { SandboxProviderOptions } from "../computer-provider-descriptor.js";
import { envBindings } from "../computer-provider-descriptor.js";
import { computerProviders, isKnownSandboxKind, knownSandboxKinds } from "../computer-providers.js";

export type { SandboxProviderOptions } from "../computer-provider-descriptor.js";

export async function createSandboxProvider(
  kind: string,
  opts: SandboxProviderOptions,
): Promise<SandboxProvider> {
  if (kind === "") return new NoneSandboxProvider();
  if (!isKnownSandboxKind(kind)) {
    throw new Error(`Unknown SANDBOX_PROVIDER "${kind}". Use ${knownSandboxKinds.join(" | ")}.`);
  }
  const provider = computerProviders[kind];
  const signedIn = opts.accessToken ? provider.settings?.signIn?.credential : undefined;
  const missing = envBindings(provider).find(
    ([option, binding]) =>
      binding.required && option !== signedIn && !(opts[option] as string | undefined)?.trim(),
  );
  if (missing) {
    return new NoneSandboxProvider(
      `Computers unavailable: ${missing[1].name} is required for SANDBOX_PROVIDER=${kind}.`,
    );
  }
  return provider.create(opts);
}
