// Runs as a classic script before any module script, so static URL methods exist before module code runs.
(() => {
  const url = globalThis.URL;
  if (typeof url.canParse !== "function") {
    url.canParse = (value, base) => {
      try {
        new url(value, base);
        return true;
      } catch {
        return false;
      }
    };
  }
  if (typeof url.parse !== "function") {
    url.parse = (value, base) => {
      try {
        return new url(value, base);
      } catch {
        return null;
      }
    };
  }
})();
