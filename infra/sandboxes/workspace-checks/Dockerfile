FROM rakazo/computer:local

USER root

COPY usr-local/ /usr/local/

RUN ln -sfn /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -sfn /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

ENV PATH=/usr/local/bin:/usr/bin:/bin \
    LD_PRELOAD= \
    npm_config_offline=true \
    npm_config_update_notifier=false \
    pnpm_config_offline=true \
    pnpm_config_update_notifier=false \
    pnpm_config_pm_on_fail=ignore \
    pnpm_config_manage_package_manager_versions=false \
    pnpm_config_verify_deps_before_run=false \
    RAYON_NUM_THREADS=1 \
    MALLOC_ARENA_MAX=2

USER 65534:65534

ARG NODE_VERSION
ARG PNPM_VERSION
ARG BIOME_VERSION
RUN test "$(node -v)" = "$NODE_VERSION" \
    && npm --version \
    && test "$(pnpm --version)" = "$PNPM_VERSION" \
    && test "$(biome --version | awk '{print $NF}')" = "$BIOME_VERSION"
