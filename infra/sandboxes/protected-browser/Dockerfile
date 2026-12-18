FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe

WORKDIR /opt/protected-browser
COPY infra/sandboxes/protected-browser/package.json infra/sandboxes/protected-browser/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY infra/sandboxes/protected-browser/browser.mjs infra/sandboxes/protected-browser/egress.mjs ./

USER pwuser
ENTRYPOINT ["timeout", "--signal=KILL", "65s", "node", "browser.mjs"]
