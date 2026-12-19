import type { BuildOptions, TemplateClass } from "@e2b/desktop";

/** E2B's stock desktop image, which reserves 8 vCPU and 8 GB for every sandbox. */
export const E2B_DESKTOP_TEMPLATE = "desktop";
/** The same desktop at the size a bot computer needs; see buildE2BComputerTemplate. */
export const E2B_COMPUTER_TEMPLATE = "rakazo-computer";

/**
 * A computer runs one desktop per active bot (Xvfb, fluxbox, x11vnc, Chromium) plus shell
 * work. Two cores keep the desktop and a browser responsive; 4 GB leaves room for a second
 * bot's Chromium on a Team Computer, where 2 GB would start swapping or killing tabs.
 */
const E2B_COMPUTER_RESOURCES = { cpuCount: 2, memoryMB: 4096 } as const;

/**
 * E2B's desktop runs Ubuntu 22.04, whose Python 3.10 is too old for many skills' scripts. Add
 * `uv` (pinned like infra/sandboxes/computer/Dockerfile) and a Python 3.13 on every user's PATH
 * as `python3.13`, leaving the system `python3` alone.
 */
const UV_VERSION = "0.12.19";
const UV_SHA256 = "23bf5552d220e0842b65c862097b2ebaeba0064b74eda5e565e77fd25969d8c8";
const UV_ARCHIVE = "uv-x86_64-unknown-linux-gnu";
const PYTHON_SETUP = [
  `curl -fsSL https://releases.astral.sh/github/uv/releases/download/${UV_VERSION}/${UV_ARCHIVE}.tar.gz -o /tmp/uv.tar.gz`,
  `echo "${UV_SHA256}  /tmp/uv.tar.gz" | sha256sum -c -`,
  `tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --strip-components=1 ${UV_ARCHIVE}/uv ${UV_ARCHIVE}/uvx`,
  "rm -f /tmp/uv.tar.gz",
  "UV_PYTHON_INSTALL_DIR=/opt/uv/python UV_PYTHON_BIN_DIR=/usr/local/bin uv python install 3.13",
  "python3.13 --version",
];

type BuildTemplate = (
  template: TemplateClass,
  name: string,
  options: Omit<BuildOptions, "alias">,
) => Promise<{ name: string }>;

/** Publish the Rakazo computer template to the E2B team that owns this API key. */
export async function buildE2BComputerTemplate(
  apiKey: string,
  options: {
    build?: BuildTemplate;
    onBuildLogs?: (line: string) => void;
  } = {},
) {
  const { Template } = await import("@e2b/desktop");
  const build: BuildTemplate =
    options.build ??
    ((template, name, buildOptions) => Template.build(template, name, buildOptions));
  const template = Template()
    .fromTemplate(E2B_DESKTOP_TEMPLATE)
    .runCmd(PYTHON_SETUP, { user: "root" });
  return build(template, E2B_COMPUTER_TEMPLATE, {
    apiKey,
    ...E2B_COMPUTER_RESOURCES,
    ...(options.onBuildLogs
      ? { onBuildLogs: (entry) => options.onBuildLogs?.(entry.toString()) }
      : {}),
  });
}
