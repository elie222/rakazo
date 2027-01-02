export type SyntheticOAuthAccount = {
  id: string;
  email: string;
  plan: string;
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderDocument(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #fafafa;
      --card: #ffffff;
      --ink: #111111;
      --muted: #5c5c5c;
      --border: #e2e2e2;
      --accent: #111111;
      --accent-ink: #ffffff;
      --banner-bg: #fff7ed;
      --banner-border: #fdba74;
      --banner-ink: #9a3412;
      --error: #b91c1c;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111111;
        --card: #181818;
        --ink: #f4f4f5;
        --muted: #a1a1aa;
        --border: #2c2c2e;
        --accent: #f4f4f5;
        --accent-ink: #111111;
        --banner-bg: #2a180a;
        --banner-border: #9a3412;
        --banner-ink: #fdba74;
        --error: #f87171;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px 16px;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      line-height: 1.5;
    }
    main {
      width: 100%;
      max-width: 440px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 24px;
    }
    .banner {
      margin: 0 0 18px;
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--banner-border);
      background: var(--banner-bg);
      color: var(--banner-ink);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    p { margin: 0 0 14px; color: var(--muted); font-size: 14px; }
    label {
      display: block;
      font-size: 13px;
      font-weight: 500;
      margin: 14px 0 6px;
    }
    select, input[type="text"] {
      width: 100%;
      height: 40px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--ink);
      font-size: 14px;
    }
    .code-box {
      width: 100%;
      padding: 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--ink);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      word-break: break-all;
    }
    .scopes {
      margin: 12px 0 18px;
      padding-left: 18px;
      color: var(--muted);
      font-size: 13px;
    }
    .actions {
      display: flex;
      gap: 10px;
      margin-top: 18px;
    }
    button {
      flex: 1;
      height: 40px;
      padding: 0 16px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--ink);
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
    }
    button.primary {
      border-color: var(--accent);
      background: var(--accent);
      color: var(--accent-ink);
    }
    .error {
      margin: 12px 0;
      color: var(--error);
      font-size: 13px;
      font-weight: 500;
    }
  </style>
</head>
<body>
  <main>
    <div class="banner" role="note">TEST EMULATOR · SYNTHETIC ACCOUNT ONLY · No real credentials</div>
    ${body}
  </main>
</body>
</html>`;
}

export function renderAnthropicAuthorizePage(input: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string;
  scopes: readonly string[];
  accounts: readonly SyntheticOAuthAccount[];
}): string {
  const options = input.accounts
    .map(
      (account) =>
        `<option value="${escapeHtml(account.id)}">${escapeHtml(`${account.email} (${account.plan})`)}</option>`,
    )
    .join("");
  const scopeList = input.scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("");
  return renderDocument(
    "Authorize Claude (Test Emulator)",
    `<h1>Authorize Claude</h1>
    <p>Rakazo is requesting synthetic test access to a fake subscription account.</p>
    <form method="POST" action="/oauth/authorize/decision">
      <input type="hidden" name="client_id" value="${escapeHtml(input.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(input.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(input.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(input.codeChallengeMethod)}" />
      <input type="hidden" name="state" value="${escapeHtml(input.state)}" />
      <label for="synthetic-account">Synthetic test account</label>
      <select id="synthetic-account" name="account_id">${options}</select>
      <ul class="scopes">${scopeList}</ul>
      <div class="actions">
        <button type="submit" name="decision" value="deny">Deny</button>
        <button type="submit" name="decision" value="approve" class="primary">Authorize</button>
      </div>
    </form>`,
  );
}

export function renderAnthropicCodePage(input: {
  codeValue: string;
  accountEmail: string;
}): string {
  return renderDocument(
    "Authorization Code (Test Emulator)",
    `<h1>Copy your authorization code</h1>
    <p>Signed in as ${escapeHtml(input.accountEmail)}. Paste this one-time synthetic code back into Rakazo.</p>
    <label for="oauth-code">Authorization code</label>
    <input id="oauth-code" class="code-box" type="text" readonly value="${escapeHtml(input.codeValue)}" />
    <div class="actions">
      <button type="button" id="copy-code" class="primary">Copy code</button>
    </div>
    <p id="copy-status" aria-live="polite" style="margin-top:10px;margin-bottom:0;"></p>
    <script>
      const input = document.getElementById("oauth-code");
      const button = document.getElementById("copy-code");
      const status = document.getElementById("copy-status");
      button.addEventListener("click", async () => {
        const value = input.value;
        try {
          await navigator.clipboard.writeText(value);
        } catch {
          input.focus();
          input.select();
          document.execCommand("copy");
        }
        button.textContent = "Copied";
        status.textContent = "Code copied to clipboard.";
      });
    </script>`,
  );
}

export function renderDeniedPage(providerLabel: string): string {
  return renderDocument(
    `Sign-in Cancelled (${providerLabel} Test Emulator)`,
    `<h1>Sign-in cancelled</h1>
    <p>No synthetic ${escapeHtml(providerLabel)} authorization was granted. You can close this tab and return to Rakazo.</p>`,
  );
}

export function renderDeviceCodePage(input: {
  accounts: readonly SyntheticOAuthAccount[];
  userCode?: string;
  error?: string;
}): string {
  const options = input.accounts
    .map(
      (account) =>
        `<option value="${escapeHtml(account.id)}">${escapeHtml(`${account.email} (${account.plan})`)}</option>`,
    )
    .join("");
  const errorBlock = input.error
    ? `<p class="error" role="alert">${escapeHtml(input.error)}</p>`
    : "";
  return renderDocument(
    "Approve Device (ChatGPT Test Emulator)",
    `<h1>Approve sign-in code</h1>
    <p>Enter the one-time code shown in Rakazo to authorize a synthetic ChatGPT test account.</p>
    ${errorBlock}
    <form method="POST" action="/codex/device/decision">
      <label for="synthetic-account">Synthetic test account</label>
      <select id="synthetic-account" name="account_id">${options}</select>
      <label for="device-code">Device code</label>
      <input
        id="device-code"
        name="user_code"
        type="text"
        value="${escapeHtml(input.userCode ?? "")}"
        placeholder="SYN0-0000"
        autocomplete="off"
        spellcheck="false"
      />
      <div class="actions">
        <button type="submit" name="decision" value="deny">Deny</button>
        <button type="submit" name="decision" value="approve" class="primary">Approve</button>
      </div>
    </form>`,
  );
}

export function renderDeviceApprovedPage(accountEmail: string): string {
  return renderDocument(
    "Device Approved (ChatGPT Test Emulator)",
    `<h1>Device approved</h1>
    <p>Authorized synthetic account ${escapeHtml(accountEmail)}. You can close this tab and return to Rakazo.</p>`,
  );
}
