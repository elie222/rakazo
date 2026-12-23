(() => {
  const bridge = window.rakazoOffline;
  document.documentElement.dataset.platform = bridge?.platform ?? "browser";

  let messages = {};

  function t(message, values) {
    const template = Object.hasOwn(messages, message) ? messages[message] : message;
    if (!values) return template;
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) =>
      Object.hasOwn(values, key) ? String(values[key]) : match,
    );
  }

  const heading = document.getElementById("heading");
  const detail = document.getElementById("detail");
  const status = document.getElementById("status");
  const retryButton = document.getElementById("retry");
  const switchButton = document.getElementById("switch-server");

  function render(state) {
    if (!state) return;
    heading.textContent = state.isCloud
      ? t("Can’t reach Rakazo Cloud")
      : t("Can’t reach {host}", { host: state.host });
    detail.textContent = state.detail;
    status.textContent = state.retrying ? t("Reconnecting…") : "";
    retryButton.disabled = state.retrying;
  }

  retryButton.addEventListener("click", () => {
    void bridge?.retry();
  });

  switchButton.addEventListener("click", () => {
    void bridge?.changeServer();
  });

  window.addEventListener("online", () => {
    void bridge?.retry();
  });

  bridge?.onState((state) => {
    render(state);
  });

  void bridge?.state().then((payload) => {
    if (!payload) return;
    document.documentElement.lang = payload.locale?.lang ?? "en";
    document.documentElement.dir = payload.locale?.dir ?? "ltr";
    messages = payload.locale?.messages ?? {};
    retryButton.textContent = t("Retry");
    switchButton.textContent = t("Switch server");
    render(payload);
  });
})();
