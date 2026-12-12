# OmniRoute for OMP

Use a self-hosted OmniRoute gateway as an **extension-registered `omniroute` provider** in Oh My Pi. The extension supplies model discovery with your API key, chat streaming and tools, embedding, image, speech, transcription and rerank model kinds, diagnostics, and optional usage reporting. It integrates with OMP's normal provider interfaces; it is not an OMP built-in and does not patch or impersonate another provider.

Development and release verification target the **latest published stable OMP SDK**, including breaking releases. Both development SDKs are pinned to **19.5.1**; this is not a new minimum host version. The gateway contract review includes OmniRoute v3.8.54 and the `release/v3.8.55` and `release/v3.8.56` development lines. See [source revisions and verification limits](docs/compatibility.md).

Package version: **1.8.1**. <!-- x-release-please-version -->

## GitHub Packages

Releases publish `@actu4l-human/omp-omniroute` to `https://npm.pkg.github.com`, linked to this repository. See [release notes](CHANGELOG.md) and [release setup](docs/development.md#releases-and-github-packages). The package becomes available only after the first successful release workflow; the version above is the source version, not proof of publication.

GitHub requires authentication even for public npm packages. After a release is published, authenticate with your GitHub username and a classic token with `read:packages` (enter the token at the password prompt, not in a command):

```sh
npm login --scope=@actu4l-human --auth-type=legacy --registry=https://npm.pkg.github.com
npm install --prefix "$HOME/omp-extensions" --ignore-scripts @actu4l-human/omp-omniroute --registry=https://npm.pkg.github.com
```

With gateway environment variables configured as below, load `$HOME/omp-extensions/node_modules/@actu4l-human/omp-omniroute/index.ts` with `omp --no-extensions -e`. Use `npm.cmd` on Windows. Do not also install a second copy through automatic directory loading.

## Install from this folder

Use a working latest stable OMP installation with the Bun version required by that release. The extension does not upgrade your host or profile. Keep `index.ts`, `package.json`, the complete `src/` directory, `README.md`, and `LICENSE` together. Runtime installation does **not** need `npm ci` or an extension-local `node_modules`.

Place this source folder at a permanent location, such as `$HOME/omp-extensions/omp-omniroute`. Root `index.ts` is the only entry point; do not load files under `src/` individually.

Set the gateway URL and API key on the machine running OMP. Use the reachable HTTPS API root, optionally ending in `/v1`, and an inference API key rather than a dashboard password.

### Bash

```bash
read -rp 'OmniRoute HTTPS API root: ' OMNIROUTE_BASE_URL
read -rsp 'OmniRoute API key: ' OMNIROUTE_API_KEY; echo
export OMNIROUTE_BASE_URL OMNIROUTE_API_KEY
omp models omniroute --kind all --json --no-extensions -e "$HOME/omp-extensions/omp-omniroute/index.ts"
```

### PowerShell 7.1+

```powershell
$env:OMNIROUTE_BASE_URL = Read-Host 'OmniRoute HTTPS API root'
$env:OMNIROUTE_API_KEY = Read-Host 'OmniRoute API key' -MaskInput
omp models omniroute --kind all --json --no-extensions -e "$HOME/omp-extensions/omp-omniroute/index.ts"
```

These prompts keep the key out of shell history, but OMP still receives it in its process environment. Use your secret manager for persistence. The extension does not source dotenv files itself; OMP can load the active profile's `agent/.env`, but an existing nonempty process variable takes precedence. [.env.example](.env.example) is not loaded automatically. See [profile environment precedence](docs/configuration.md#environment). A missing or locally malformed key disables provider registration.

### Automatic loading

Alternatively, copy the complete extension folder to `~/.omp/agent/extensions/omniroute/`, or the active profile's `agent/extensions/omniroute/` directory, and restart OMP. For a named profile, the default location is `~/.omp/profiles/<name>/agent/extensions/omniroute/`.

The manifest declares `omp.extensions: ["./index.ts"]`, and the root loader imports `src/extension.ts`. This exact directory layout was exercised in a fresh isolated profile without local dependencies. Do not install multiple copies or also load a different copy with `-e`.

```bash
omp models omniroute --kind all --json
omp
```

## Select a model and check the connection

Choose a chat model in OMP's picker, or pass the exact `selector` returned by the model listing to `omp --model`. Gateway IDs are unchanged: if an ID contains `/`, retain the entire ID after the `omniroute/` provider prefix. Do not use the display name or its pricing label as an ID. Explicit-only installations must also pass `--no-extensions -e /path/to/index.ts` when starting OMP.

On OMP 19.4.4 or later, use OMP’s native `/fast on`, `/fast off`, or `:fast` selector suffix on eligible Codex routes. `/slow on` requests Flex. See [native speed controls](docs/configuration.md#native-speed-controls) for gateway policy and account limits.

On the same hosts, OmniRoute can use native [Responses and Claude Messages](docs/configuration.md#native-chat-protocols) for eligible routes. `/omniroute-last` distinguishes the tier requested from the tier reported by the response.

In the session:

```text
/omniroute-doctor
/omniroute-status
/omniroute-refresh
```

**A public catalog can list models without verifying your key.** `/omniroute-doctor` validates overrides and uses **GETs only** to check the catalog, model health, sessions, spend, legacy usage and self-service status. It reports identity separately from catalog access. An unavailable range-spend endpoint does not rule out session or project reports. None of these checks tests inference.

`/omniroute-status` distinguishes the last doctor permission checks from catalog freshness, possible discovery shadowing by `models.yml`, selected-model updates and chat interception readiness. A missing model warns without switching your selection. Use `/omniroute-model <ID or selector>` for mapping, retry timing and observations about whether the route honored thinking off. Missing observations are not failures. Tab completes model IDs and request controls.

Upgrading from 1.8.1? OMP 19.5.1's standard profile cache can use legacy Chat Completions during a discovery outage. For [mixed selections or custom caches](docs/configuration.md#cache-limitations-and-troubleshooting), refresh online and reselect a current model before relying on native controls.

### Optional judgments, web search and video

All three are **off by default**. Set only the environment variables you need before starting OMP. On OMP 19.5.1, use `/model` → **Roles** for the first two:

| Enable | Use |
| --- | --- |
| `OMNIROUTE_JUDGMENTS=true` | Assign **judge** to `omniroute-systemone` (nonempty string or object state; wrap arrays as `{"items":[...]}`) or `omniroute-decisions` (accepts arrays). Review fallback judges before sharing inputs. |
| `OMNIROUTE_WEB_SEARCH=true` | Assign **web** to an eligible `omniroute` chat model for `POST /v1/search`. OmniRoute chooses the backend. Even with `web: []` in the fallback chain, OMP can try xAI or Hacker News first for unpinned X/HN searches. |
| `OMNIROUTE_VIDEO=true` | Run `/omniroute-video` for limits **before paying**. `generate` and Fal `queue` require confirmation in the interactive OMP TUI, not RPC, ACP, print or JSON mode. Keep any receipt. A timeout or missing file does not mean there was no charge. |

Discovery is read-only. Actual requests can incur charges and send judgment inputs, search queries or prompts to upstream services. Check [role settings, permissions and video output restrictions](docs/configuration.md#optional-judgments-web-search-and-video) before use.

### Inspect requests and spending

| Command | Scope |
| --- | --- |
| `/omniroute-last` | Latest inspected chat request in this OMP session, including available timing, retries and cost savings |
| `/omniroute-requests [last N\|failed\|current]` | In-memory history shared by sessions using this registry; newest 10 by default, up to 50. Use `current` to restrict it to this conversation |
| `/omniroute-usage` | Key usage and quotas from independently permitted legacy (`allowUsageCommand`) and self-service (`self:usage`) reports |
| `/omniroute-sessions [id\|current]` | Gateway sessions for this key, or one session's details. See [filters and pagination](docs/configuration.md#gateway-sessions-and-scoped-spend) |
| `/omniroute-spend [1d\|7d\|30d\|90d]` | Key-wide spend (default `30d`); requires `self:usage` and `QUOTA_SELF_PANEL` |
| `/omniroute-spend session` or `/omniroute-spend project [name]` | Session-based reports (`self:usage`); no key-wide fallback when the exact scope cannot be established |

Inspection is on by default. It records metadata, not prompts or replies. `/omniroute-controls inspect off` stops future inspection; `private on` alone does not. [Sticky mode](docs/configuration.md#request-attribution-and-rate-limit-visibility-omniroute-3854) separately masks chat session headers and session-derived Responses cache keys, not all identifying data. See [retention and privacy limits](docs/configuration.md#inspector-alerts-and-request-controls).

Current-session spend follows the verified primary provider session, not side requests. After `/fresh` or `/clear`, wait for the next identifiable primary chat request, even within the same transcript. If attribution is ambiguous, the extension does not guess. [Native usage bars and resets](docs/configuration.md#reading-limits-and-resets) use actionable key-wide caps; check `/omniroute-usage` for metered budgets, uncapped spend and scoped quotas.

## Self-hosted gateway requirements

- Expose the API to the OMP machine, not just a container-internal hostname. Forward Bearer `Authorization` and streaming SSE without redirecting to dashboard login.
- Forward `/v1/*` for catalog, health, and supported inference routes. With a proxy prefix, preserve that prefix consistently.
- Optional self-service reports use `/v1/me/*`. Legacy usage is a **sibling route**: `/api/usage/om-usage?format=json`. Forward it separately from `/v1/*`, under the same prefix if configured. The extension does not change proxy rules or server permissions.
- Restart OMP after URL/key changes, then confirm a successful `/omniroute-refresh`. Cached catalogs can retain previous configuration during discovery outages.

## Reference

- [Configuration, commands, overrides, pricing, and troubleshooting](docs/configuration.md)
- [Compatibility findings, immutable sources, and observed verification](docs/compatibility.md)
- [Development layout and test commands](docs/development.md)

The CLI and SDK checks use isolated fixtures. A separate [OMP 19.4.4 live check](docs/compatibility.md#omp-1944-and-omniroute-3855-development-compatibility-2026-12-05) included chat and a `read` tool round trip. It does not verify a live gateway on **19.5.1**. Live specialty inference, settled billing, and native usage UI rendering remain unverified.

## License and contributions

Copyright (C) 2026 omp-omniroute contributors.

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version (**AGPL-3.0-or-later**).

This program is distributed without any warranty, including the implied warranties of merchantability or fitness for a particular purpose. See [LICENSE](LICENSE) for the full terms.

Contributions are welcome under the same license. Covered distributed modifications must preserve the applicable notices and source availability obligations; section 13 also covers modified versions supporting remote network interaction. Compliant fork improvements may be incorporated here with their attribution and license notices preserved, after review and testing. The license does not require upstream pull requests or automatic synchronization.

### Dependency license review

The reviewed lockfile contains 103 development packages: MIT (56), Apache-2.0 (39), ISC (6), BSD-3-Clause (1), and MPL-2.0 (1, `axe-core`). The runtime SDK packages are MIT-licensed and supplied by OMP. The release package ships this extension's source, not `node_modules` or dependency binaries; dependency installation fetches their separately licensed packages. No dependency-license conflict was identified for this packaging arrangement. This is a technical review, not legal certification or proof of authorship.

If dependency code is later copied, bundled, or redistributed, retain its applicable copyright, license and notice files; satisfy any source-disclosure and modification-notice requirements rather than relicensing it by assumption. Apache-2.0 is [compatible with GPLv3-family licensing](https://www.gnu.org/licenses/license-list.html#apache2); MPL-2.0 has [file-level and secondary-license conditions](https://www.mozilla.org/en-US/MPL/2.0/FAQ/), including an exception for files marked incompatible with secondary licenses. Re-review the actual files and distribution when either changes.
