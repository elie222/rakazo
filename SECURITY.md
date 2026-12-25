# Security

## Reporting vulnerabilities

Email **security@rakazo.com** only. Do not open public GitHub issues for security bugs.

Please include:

- Steps to reproduce
- Impact (what an attacker could do)
- Whether the issue is already public

We will acknowledge your report and work on a fix. Please do not file a public issue for unfixed vulnerabilities.

## Other contact

- General support: **support@rakazo.com**
- Maintainer: **elie@rakazo.com**

## Scope

This policy covers the Rakazo self-hosted product in **this repository**.

Out of scope:

- Third-party AI models and their APIs
- Composio, E2B, and other external services
- Operator misconfiguration (exposed secrets, open databases, weak passwords)

## Prompt injection and outbound data

Pages, search results, files, connector data and inbound messages can carry text written to steer a bot into sending your data somewhere. The backend limits where data can go without a person seeing it:

- **Opening URLs.** `web_fetch` and `browser_navigate` can send private data in a URL. Each call follows the [approval rules](docs/approvals.md), even for a URL in your message or a search result. Unless a saved rule decides the call, Ask shows an approval card, Auto sends the request to the reviewer and asks you if it cannot pass, and Never ask proceeds automatically. Site rules match the registrable domain, so `docs.example.com` and `example.com` share a rule while different tenants of `github.io` do not.
- **Web search.** Queries go only to the search provider the deployment configured, not to a site the text chose, so they are not gated.
- **Connector reads.** A read can send private data in its arguments. Reads with arguments, including searches, ID lookups and batches, follow the same approval rules as writes. Argument-free reads and tool discovery can run automatically.
- **Routines.** Creating a routine or changing its instructions or events follows the approval rules. Auto Review checks the proposed change against the owner's request. Later runs use the saved instructions as the owner's request and check their own actions separately.
- **Link icons.** The server fetches an icon only from a link's registrable domain, never its subdomain or path, so a link cannot leak data through DNS or the request when it is rendered.

Known gaps:

- **Shell and browser.** Commands and pages on a bot computer can reach any public host. `SANDBOX_COMPUTER_EGRESS=restricted` (see [self-hosting](docs/self-host-docker-computers.md#restricted-computer-egress)) blocks private networks and cloud metadata, not public hosts. A bot that runs `curl` or opens a page can send data anywhere the computer can reach, and page scripts can too.
- **Redirects.** Approval covers the requested URL. A site can redirect the request to another host without a separate approval.
- **Saved state.** Memory, skills, routine instructions and earlier conversation can carry outside text into later runs. A URL in saved instructions still follows the rules above.
- **Auto Review.** A reviewer can miss private data in an innocent-looking URL. To review each direct URL visit yourself, use Ask and remove matching Always allow rules.

## Supported versions

We support security fixes on the current `main` branch and the latest release.

There is no bug bounty program at this time.

## Dependency and image security checks

The Dependency security workflow audits the full workspace, including build and release tooling,
on pull requests and daily. High and Critical registry advisories fail the check. A package-count
assertion rejects incomplete audits, including scans of only the package-manager document in the
multi-document lockfile, and audits that omit its package-manager dependencies.

Image validation scans the app, computer and updater built for a pull request. Daily scans also
inspect both published Linux architectures for main and the latest published version release
(including betas), using read-only registry access for private packages. Artifacts retain the full vulnerability inventory,
image identity, scanner/database versions and a CycloneDX SBOM. Image scans are reporting checks:
OS advisories and bundled tools still require applicability review, including findings without
available fixes. A passing build or dependency audit is not a clean image-security verdict.

Keep Node and Debian base images pinned by digest and apply available same-release OS upgrades
when rebuilding. Keep npm available for managed stdio integrations, but update its bundled copy
separately from workspace overrides. Do not suppress a finding solely because it is in tooling.
