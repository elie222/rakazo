# Run Rakazo lint in Projects

Build this image on a trusted Linux checkout with Docker, Node 24 from the official distribution, its bundled npm and the pnpm version pinned in `package.json`. Use the same architecture as the Docker host. The image provides Biome for lint. It does not include the full dependency tree for tests or type checks.

## Prepare the host

From the repository root, install the locked dependencies and build the computer image. These steps can require network access.

```sh
pnpm install --frozen-lockfile
pnpm sandbox:build
```

## Build and verify offline

```sh
bash infra/sandboxes/workspace-checks/build.sh
REQUIRE_WORKSPACE_CHECK_DOCKER=1 pnpm exec vitest run packages/adapters/src/dev-workspace/workspace-checks.test.ts
```

The build uses the local `rakazo/computer:local` image and copies the installed tools into a temporary build directory. It checks the Node, pnpm and Biome versions inside the image. The default tag is `rakazo/projects-checks:local`. Pass another tag as the first argument to leave an existing image untouched. The test command checks the default tag.

The tests require both local images. They run a clean candidate through pnpm and the saved npm command, introduce a lint error, and check that the report identifies the changed file. They also check container isolation and timeout cleanup.

## Enable checks

Set this variable on the API and worker, then restart both services.

```dotenv
RAKAZO_WORKSPACE_CHECK_IMAGE=rakazo/projects-checks:local
```

Choose **lint** in the plan and approve checks separately. The runner streams a snapshot into an offline container with a read-only root and no host mounts. The wrapper splits `biome check .` into batches of up to 800 files to fit the 512 MiB memory limit. It stops at the first failing batch. Fix those errors and rerun to check the remaining files. Other Biome commands run directly. Checks that exceed the time or memory limits need a separate build environment.

Run the full suite on the [exported patch](../../../docs/self-host-configuration.md#projects-for-local-git-repositories) before merging. Rebuild the image after a toolchain update.
