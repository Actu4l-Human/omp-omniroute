# OmniRoute for OMP

Use a self-hosted OmniRoute gateway as an **extension-registered `omniroute` provider** in Oh My Pi. The extension supplies model discovery with your API key, chat streaming and tools, embedding, image, speech, transcription and rerank model kinds, diagnostics, and optional usage reporting. It integrates with OMP's normal provider interfaces; it is not an OMP built-in and does not patch or impersonate another provider.

**This checkout requires OMP 19.8.10 or a newer stable release.** Both development SDKs are pinned to **19.8.16**. On an older or unverified host, `/omniroute` gives upgrade guidance instead of registering a provider or contacting the gateway. A noninteractive model listing can simply be empty.

Development and release verification target the **latest published stable OMP SDK**, including breaking releases. The gateway contract review includes OmniRoute v3.8.54, v3.8.55, v3.8.56, and the `release/v3.8.57` development line through `e524850681bc`. See [source revisions and verification limits](docs/compatibility.md).

Package version: **7.8.3**. <!-- x-release-please-version -->

**Upgrading from 6.x or earlier?** Upgrade OMP to **19.8.10** or newer first and keep one extension install. This release retires the legacy v1.8.1 `omniroute-chat` custom API lane and routes all chat traffic through OMP's native `openai-completions`, `openai-responses`, and `anthropic-messages` provider hooks. If you have a stale cached `omniroute-chat` selection, run `/omniroute status refresh` and reselect a current chat model. If you must stay on an older host, keep your compatible v6 install or follow [upgrade and rollback](docs/configuration.md#upgrade-and-rollback). After a clean relaunch, run `/omniroute setup check`, `/omniroute status refresh` and `/omniroute route roles validate`. This does not require clearing the model cache or replacing credentials.

Role comparison is now read-only. To change assignments, use **`/model` → Roles**. Changing the default there can also switch your active model. Preview a saved preset with `/omniroute route roles preview <name>` or preview clearing it with `preview clear`; apply it deliberately with `/modelpreset`. The preview shows configured candidates, not the active retry sequence or session `--models` restrictions.

**Upgrading from 3.x?** This checkout replaces the separate `/omniroute-*` commands with one entry, `/omniroute`. Update shortcuts and automation **before** upgrading. Use `/omniroute help` for enabled topics or see the [migration guide](docs/configuration.md#commands). Old names are not aliases; a client that skips input hooks can send an unknown slash command to a model.

## Install from the OMP marketplace

Use Git and a supported OMP release. The [Actu4l-Human marketplace](https://github.com/Actu4l-Human/omp-marketplace) points to a reviewed release tag and commit, not the tip of this repository. No npm login is needed. **Already loading this extension?** Follow the [migration steps](docs/configuration.md#switch-to-the-marketplace) first to avoid registering the provider twice.

```sh
omp plugin marketplace add Actu4l-Human/omp-marketplace
omp plugin install omniroute@actu4l-human
```

Quit and relaunch `omp`, then run `/login omniroute` and `/omniroute status`. Use the [sign-in guide](#sign-in-from-omp) for credential and gateway details. To browse inside OMP instead, run `/marketplace add Actu4l-Human/omp-marketplace`, then `/marketplace`.

To update, refresh the **marketplace catalog**, then preview and apply the change for the same plugin and install scope. Restart OMP to load the new code.

```sh
omp plugin marketplace update actu4l-human
omp plugin upgrade --scope user --dry-run omniroute@actu4l-human
omp plugin upgrade --scope user omniroute@actu4l-human
```

`marketplace update` refreshes marketplace listings; it does not install code and takes no install scope. A named `plugin upgrade` forces installation of the version pinned by the refreshed listing: it can upgrade, reinstall the same version or downgrade. If the preview shows a downgrade you don't want, stop there. Omitting `--scope` from a named upgrade targets every scope where that plugin is installed in the active profile and project. Omitting the plugin ID instead previews or upgrades outdated marketplace installs, and ignores `--scope`.

`--scope user` is the default for install. Use `--scope project` from the intended trusted project for a project install, preview, upgrade or removal. Each [named profile](docs/configuration.md#switch-to-the-marketplace) manages its own user install; put `--profile <name>` before `plugin`. `omp plugin uninstall --scope user omniroute@actu4l-human` removes the user install, not your gateway credentials. The [marketplace test](https://github.com/Actu4l-Human/omp-marketplace/blob/main/scripts/smoke-install.mjs) exercises real installation, an authenticated loopback gateway, a tool call, upgrades and removal.

`/omniroute status refresh` is separate: it refreshes the gateway's **model catalog**, not the marketplace catalog or plugin code.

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

### Sign in from OMP

Start `omp` with the marketplace plugin or [automatic loading](#automatic-loading), or run `omp --no-extensions -e /path/to/omp-omniroute/index.ts`. Open **`/login` → `omniroute`**, or enter `/login omniroute`. No environment key is required. The command menu is available on first sign-in.

Confirm the gateway's HTTPS API root, including any proxy prefix, and enter an inference key in the masked prompt. OMP stores the credential; the extension remembers the approved API root in this profile. A catalog can be public. If a protected report can't verify the key, OMP asks before saving it unverified. Use `/logout omniroute` to remove a stored login. An explicitly configured environment pair can still authenticate after logout.

Use `/omniroute setup profile add work` to create a separate gateway profile and `/omniroute setup icon` to set a Tern provider icon. See [sign-in, profiles and branding](docs/configuration.md#sign-in-profiles-and-branding) for security and storage details.

**Already used the gateway's `setup-omp` or dashboard role editor?** Run `/omniroute setup check` first. OMP gives configured discovery precedence. Use only one integration for this provider. `/omniroute setup migrate` previews eligible changes and requires confirmation; it does not import keys. A gateway-managed temporary launch is not a permanent login.

### Environment authentication

Alternatively, **set `OMNIROUTE_BASE_URL` and `OMNIROUTE_API_KEY` together in a trusted launcher** on the machine running OMP. Use the reachable HTTPS API root, optionally ending in `/v1`, and an inference API key rather than a dashboard password. Discovery can send the bearer before you run any command.

OMP and Bun load dotenv values **per variable**. A project's `.env` can pair its URL with your profile key, even over HTTPS, or hide profile privacy settings. The extension refuses registration if project filtering changes [protected launch settings](docs/configuration.md#environment), including credentials, privacy, compression and paid-feature switches; project-dotenv values for non-protected settings (such as `OMNIROUTE_INCLUDE` or `OMNIROUTE_REFRESH_MS`) are silently ignored and belong in trusted launch or profile settings. A launcher that exports project values can make them look trusted. Do not start OMP in an untrusted project with secrets available.

**Upgrading from 4.4.1 or earlier?** `PI_PROXY` and `PI_PROXY_OMNIROUTE` are now [protected launch settings](docs/configuration.md#environment). If a project dotenv file supplies or shadows either proxy, the extension refuses registration. Move required proxies to your trusted shell or active profile’s `agent/.env`.

**After a project conflict, remove project overrides, quit OMP and relaunch from a clean trusted shell. Do not use `/restart`.** It inherits the merged environment and the refusal, even after the project file disappears. Reloading the extension or switching branches does not reset the decision.

### Bash

```bash
read -rp 'OmniRoute HTTPS API root: ' OMNIROUTE_BASE_URL
read -rsp 'OmniRoute API key: ' OMNIROUTE_API_KEY; echo
export OMNIROUTE_BASE_URL OMNIROUTE_API_KEY
omp models find omniroute --kind all --json --no-extensions -e "$HOME/omp-extensions/omp-omniroute/index.ts"
```

### PowerShell 7.1+

```powershell
$env:OMNIROUTE_BASE_URL = Read-Host 'OmniRoute HTTPS API root'
$env:OMNIROUTE_API_KEY = Read-Host 'OmniRoute API key' -MaskInput
omp models find omniroute --kind all --json --no-extensions -e "$HOME/omp-extensions/omp-omniroute/index.ts"
```

These prompts keep the key out of shell history, not the process environment. For persistence, use a secret manager or put **both** settings in the trusted active profile's `agent/.env`. Remove conflicting shell exports and project dotenv entries before launching. Existing nonempty process variables take precedence. Boolean settings accept literal `true` or `false`; unset or empty uses the default. Mode settings use their own values: for example, `OMNIROUTE_AGENT_TOOLS=off`, `OMNIROUTE_RESULT_CARDS=off` or `OMNIROUTE_COMPRESSION=inherit`. [.env.example](.env.example) is a reference, not a project `.env` to copy. See [environment precedence](docs/configuration.md#environment).

Set `OMNIROUTE_OVERRIDES_FILE` only in trusted launch settings. Ordinary [exact-ID overrides](docs/configuration.md#exact-id-overrides), such as prices, can use a relative path resolved from OMP's working directory. Native tokenizer and prompt-cache metadata, context policy, verified media attachments and remote compaction require a trusted absolute path.

An omitted key allows native sign-in. Blank keys, `N/A`, the literal `OMNIROUTE_API_KEY` and keys containing ASCII controls or invisible formatting are rejected. `/omniroute doctor` explains local configuration failures. Passing these checks does not prove that the gateway accepts the key.

### Automatic loading

Alternatively, copy the complete extension folder to `~/.omp/agent/extensions/omniroute/`, or the active profile's `agent/extensions/omniroute/` directory, and launch OMP from a clean trusted shell. For a named profile, the default location is `~/.omp/profiles/<name>/agent/extensions/omniroute/`.

The manifest declares `omp.extensions: ["./index.ts"]`, and the root loader imports `src/extension.ts`. This exact directory layout was exercised in a fresh isolated profile without local dependencies. Do not install multiple copies or also load a different copy with `-e`.

```bash
omp models find omniroute --kind all --json
omp
```

## Select a model and check the connection

Choose a chat model in OMP's picker, or pass the exact `selector` returned by the model listing to `omp --model`. Gateway IDs are unchanged: if an ID contains `/`, retain the entire ID after the `omniroute/` provider prefix. Do not use the display name or its pricing label as an ID. Explicit-only installations must also pass `--no-extensions -e /path/to/index.ts` when starting OMP.

- **Audio:** Use `models find omniroute` as shown above. The exact provider lookup `models omniroute` hides the speech companion. If the catalog lists both transcription and speech for the same ID, select `omniroute/<gateway-id>` for transcription (`stt`) and `omniroute-speech/<gateway-id>` for speech (`tts`). Only these speech twins use the extra provider. Both send the original gateway ID. Check [speech formats](docs/configuration.md#audio-selectors) before choosing a codec: Hyperbolic Melo and recognized MiniMax speech routes return MP3 even if you request WAV.
- **Images:** Image generation requires **text input**, even for edits. A route accepting text and images can qualify; an image-only route cannot.
- **Chat:** Eligible routes can use native [Responses and Claude Messages](docs/configuration.md#native-chat-protocols). For eligible Codex routes, `/fast on`, `/fast off` and `:fast` control priority; `/slow on` requests Flex. `/omniroute requests latest` distinguishes requested and reported tiers. [Account and gateway restrictions](docs/configuration.md#native-speed-controls) apply. For a recognized fixed-effort alias, including generated DeepSeek variants, select the base model instead if you want to adjust thinking.

### One command, or use OMP directly

Use OMP’s **`/login`**, **`/model`**, **`/usage`** and **`/jobs`** as usual. Open **`/omniroute`** in the idle main terminal for gateway-specific actions. **Ctrl+Alt+O** is available when the shortcut is free. Press **/** to search, **Enter** to open, or **I** to put a command in an empty composer for editing without running it. Press **Esc** to close.

| I want to… | Start here |
| --- | --- |
| Check the connection | `/omniroute status` is local. `/omniroute doctor` checks the gateway; `/omniroute status refresh` updates discovery. |
| Find a model | `/model` selects; `/switch` is temporary. `/omniroute model` compares declared and effective capabilities without a health call. |
| Inspect an exact ID | `/omniroute model -- query` inspects an ID literally named `query`. `model query` requests a gateway shortlist. `model --health <id>` explicitly requests health. A typed missing ID can still trigger a single metadata lookup. |
| Understand a response | `/omniroute requests latest` separates the requested model, reported route, replay, discarded attempts and token evidence. |
| See what a refresh affects | `/omniroute status changes` shows changes for the current credential and the roles that reference them. |
| Check context or cost without sending text | `/omniroute context local` for the session, `/omniroute context count` for a snippet counted locally by OMP |
| See per-account windows and spend | `/usage` for OMP's quota view; `/omniroute usage` for the limiting metric and `/omniroute usage guard` for local spend thresholds and evidence expiry. |
| Review privacy settings | `/omniroute setup controls` |
| Find other actions | Type `/omniroute ` and complete a topic, or use `/omniroute help usage`. Help makes no gateway request. |

`/omniroute setup widget` lets you choose the layout or hide it. Select **Expanded** to see available context, routing, cache and quota observations above the composer.

Use `/omniroute requests receipts` to review recent operations and preview verified output files. For status updates **without waking the model**, use `OMNIROUTE_MONITOR_MODE=silent` with `OMNIROUTE_BACKGROUND_JOBS=true` and the relevant job service. This changes `watch`, not the delivery of `--background` jobs or Agent Hub results.

**Lost the reply after a batch upload?** Do not resubmit it. With `OMNIROUTE_BATCHES=true`, open `/omniroute jobs batches` → **Recover a pending upload**. Review the exact file, endpoint and batch ID. Linking updates the local receipt only. Stopping an OMP job or watch is not a remote cancellation or a refund.

For [native agent tools and job tracking](docs/configuration.md#native-omp-integrations), start with `OMNIROUTE_AGENT_TOOLS=read`. It exposes cached model discovery, explicit [gateway shortlists](docs/configuration.md#gateway-model-queries), local context preflight and route inspection, not paid inference. `approved` adds tools for the features you enable individually. With `OMNIROUTE_RETRIEVAL=true`, that includes `omniroute_health`, an authenticated, metadata-only read for an exact model; it neither runs inference nor needs paid-action approval. Paid tools still require one-time operator confirmation in the main TUI. Set `OMNIROUTE_BACKGROUND_JOBS=true` for `/jobs` tracking, or `OMNIROUTE_REMOTE_AGENTS=true` with `OMNIROUTE_JOBS=true` to start a confirmed remote assignment in Agent Hub.

**A public catalog can list models without verifying your key.** `/omniroute doctor` checks credentials, models, health, overrides and usage permissions. The [diagnostics panel](docs/configuration.md#doctor-and-health) puts issues first; press **J** to print the same report as JSON without repeating the checks. Use `/omniroute doctor share` to hide the gateway address and base path before posting a report. An unavailable range-spend endpoint does not rule out session or project reports. These checks do not establish that your selected model works.

**Live quota refresh can cost money.** By default, doctor, `/omniroute usage` and native OMP polling use stored snapshots. For one confirmed read, use `/omniroute usage live`. `OMNIROUTE_LIVE_QUOTA_REFRESH=true` allows doctor and manual usage to check `/v1/me/status`; native checks can also run on demand or after turns, not on idle polls. On the [reviewed gateway](docs/configuration.md#usage-permission-and-reverse-proxies), a stale shared quota can trigger upstream inference.

`/omniroute status` shows the last doctor checks, possible discovery shadowing by `models.yml`, selected-model updates and chat interception readiness. The [catalog timestamp](docs/configuration.md#reading-status-and-refreshing-models) records the last successful GET without a reported fallback. **Upstream cache age is unconfirmed:** the gateway can serve an expired snapshot while refreshing it.

Refresh updates a selection only for the **same provider and exact ID**. It defers metadata changes for non-default roles and active fallbacks to preserve retry routing. If a model disappears or OMP resolves a variant to a different ID, review the warning and reselect explicitly. Enabled judge providers refresh separately; a judge failure does not mean chat discovery failed. Cached rows can survive discovery errors, so filters are not access controls.

Run `/omniroute model` in the TUI to [search the cached catalog](docs/configuration.md#inspecting-catalog-rows), including skipped rows. Try `kind:chat vision:yes tools:yes context:128k`. Inspect, favourite or compare models without switching. Press **S** to review a switch, **E** for eligible thinking efforts, **T** for eligible service tiers, then **Enter** to apply or **Esc** to cancel. These are OMP's native controls. Use `/omniroute model <gateway-id>` for a direct lookup, or `omniroute-speech/<gateway-id>` to inspect the speech side of a shared audio ID.

Upgrading from 6.x or earlier? The legacy `omniroute-chat` custom API lane has been retired; all chat traffic runs through OMP's native `openai-completions`, `openai-responses`, and `anthropic-messages` provider hooks. If a stale cached `omniroute-chat` row remains, run `/omniroute status refresh` and reselect a current chat model before relying on native controls. See [cache limitations and troubleshooting](docs/configuration.md#cache-limitations-and-troubleshooting).

### Optional gateway features

These features are **off by default**. Set only the environment variables you need before starting OMP. Use `/model` → **Roles** for the first two:

| Enable | Use |
| --- | --- |
| `OMNIROUTE_JUDGMENTS=true` | Assign **judge** to `omniroute-systemone` (`typesafe`, `stencil-systemone` for `openrouter/*` with portable question-key remapping and refusal decoding, `nace-systemone` for Drex including `drex-v2.0`/`drex-max-v1.1`, and native `ollama-systemone` for Ollama Local/Cloud with image support and a 64-question cap; non-Ollama System One requires nonempty string or object state—wrap arrays as `{"items":[...]}`) or `omniroute-decisions` (accepts arrays; OMP splits batches above 400 questions). Image inputs are supported on eligible Luna, Ollama, `lunaroute/*`, and `gemini/gemini-decision-*` judges. Review [image judgment limits](docs/configuration.md#judgments) before sharing images. |
| `OMNIROUTE_WEB_SEARCH=true` | Assign **web** to an eligible `omniroute` chat model for `POST /v1/search`. OmniRoute chooses the backend for native search. For [one search](docs/configuration.md#web-search), use `/omniroute online search query [--provider ID | --model COMBO] [--search-type TYPE] [--country CC] [--strict-filters] [--provider-options JSON] -- search text`. After a 429 or recognized budget denial, session-bound searches skip that model and credential for five minutes. |
| `OMNIROUTE_VIDEO=true` | Run `/omniroute media video models` to browse models, or `drilldown <handle>` to inspect/delete video bridge handles. [Generation and structured Fal submissions](docs/configuration.md#video) require TUI confirmation. [Queue receipt recovery](docs/configuration.md#queue-receipt-recovery) can submit a new paid job. Keep any receipt. |
| `OMNIROUTE_IMAGE_EDIT=true` | Run [`/omniroute media edit`](docs/configuration.md#advanced-image-editing) for multi-provider local image edits (OpenAI GPT Image, Codex, Antigravity, Agnes `agnes/agnes-image-2.5-flash`, OpenRouter e.g. `openrouter/krea/k3-edit`, LunaRoute, Fal, Leonardo, Adobe Firefly, Syntx, Muse Code, or custom OpenAI-compat nodes) and output options. Only built-in OpenAI GPT Image edits support PNG masks. Review the upload and cost warning before confirming. Native image generation does not require this switch. |
| `OMNIROUTE_MEDIA=true` | OCR (including named combos), image upscaling, audio translation, voice selection & Fish Audio voice CRUD, music (including MiniMax free inline routes & combos), sound effects, and native ElevenLabs TTS/STT/Music routes |
| `OMNIROUTE_ONLINE_TOOLS=true` | Gateway web fetch (markdown, HTML, links, screenshot, depth, wait-for-selector, combos) and mapping, moderation (OpenAI, Mistral, FlexAI Llama Guard S1–S14), classification, upstream token counting and [Jina segmentation](docs/configuration.md#text-preflight-web-and-classification) |
| `OMNIROUTE_JOBS=true` | Manage background Responses jobs or separately approve [quota recovery](docs/configuration.md#quota-recovery) for one text request. The gateway can store and execute it later. Neither feature enables OMP's Persistent mode. |
| `OMNIROUTE_BATCHES=true` | Submit a reviewed JSONL file, monitor a batch, sweep completed batches (`delete-completed`), and retrieve results |
| `OMNIROUTE_LEASES=true` | Reserve an upstream connection for the active session using a key with `lease:exclusive` |
| `OMNIROUTE_COMPOSER=true` | Add an optional editor shape and contextual command suggestions |
| `OMNIROUTE_SESSION_RECOVERY=true` | Restore [observed spending and operation references](docs/configuration.md#session-recovery-and-receipts) from the active branch |
| `OMNIROUTE_REMOTE_COMPACTION=true` | Review a [manual native Responses compaction](docs/configuration.md#manual-remote-compaction) on an individually verified route |
| `OMNIROUTE_RETRIEVAL=true` | [Index selected documents](docs/configuration.md#semantic-search-and-memory) with approval or run `/omniroute memory multimodal`. `/omniroute memory search local` finds literal text privately without another embedding. Bare `memory search` is a separate, billable semantic query. |
| `OMNIROUTE_MEMORY_SETUP=true` | Prepare a native Mnemopi overlay or use `/omniroute memory check` to verify settings and live read-only Mnemopi status without opening an uninitialized worker. |
| `OMNIROUTE_CODEX_WEBSOCKETS=true` | Register OMP's `supports-websockets` capability rule and opt eligible Codex Responses routes into WebSocket transport (`preferWebsockets: true`); `/omniroute doctor` checks `/v1/ws?handshake=1` when enabled (manual compaction stays on HTTP; WS turns omit per-turn HTTP response headers). |
| `OMNIROUTE_MANAGEMENT_API=true` | Enable management-key commands (`/omniroute usage run`, `usage cache-health`, `usage combo-health`, `usage cache-stats`, `route explain`, `route reset`, `online analytics`). Scoped reset also requires OmniRoute 3.8.58 or newer. |
| `OMNIROUTE_BACKGROUND_PRIORITY=true` | Emit `x-omniroute-priority: background` on background jobs and subagent requests for graceful resource-pressure shedding. |

See [optional operations](docs/configuration.md#optional-operations) for the commands and their data, cost and recovery boundaries. **Do not repeat an uncertain submission** just because a request timed out or a local save failed.

`/omniroute online segment -- sample text` sends only the supplied text to Jina through the gateway after confirmation. It counts tokens by default; add `--length 1000` before `--` to request chunks. The report shows counts and lengths, not chunk text; add `--out result.json` to save the result locally. The `omniroute_segment` tool requires `OMNIROUTE_AGENT_TOOLS=approved` and separate approval for each call.

Discovery is read-only. Actual requests can incur charges and send judgment inputs, search queries or prompts to upstream services. Chat controls do not cover these operations. Check [role settings, permissions and video output restrictions](docs/configuration.md#optional-judgments-web-search-and-video) before use.

**Web search:** [Worker retry detection](docs/configuration.md#web-search) is partial: a retry can send a duplicate request, or an independent identical search can be skipped. Set [`retry.fallbackChains.web: []`](docs/configuration.md#role-configuration) to avoid retrying through `web/hosted`. OMP can still try xAI or Hacker News first for unpinned X/HN searches.

**Restrict search backends at the gateway.** Neither an empty OMP fallback list nor disabling **Keyless Web Services** prevents OmniRoute from independently choosing a [keyless fallback](docs/configuration.md#web-search) such as DuckDuckGo.

**Paid video:** Check the [proxy routes](#self-hosted-gateway-requirements) first. For `generate` and `poll`, choose a new `.mp4` or `.webm` filename in the working directory. The command checks container structure and a video track, not playability. Keep the TUI open in the same session and directory until the receipt arrives. An HTTP error, unreadable receipt or failed download can still mean a charge.

**Do not resubmit if a save fails after generation, you get only an external URL or the submission outcome is uncertain.** The [video command](docs/configuration.md#video) will not fetch external URLs. Running `generate` with a new filename starts another potentially billable request. Keep any references and contact the operator: a Fal `X-Request-ID` alone does not prove a job exists. Only a tracked Fal job can be polled again to retry a save. A cleanup warning after a successful save does not mean generation failed.

### Inspect requests and spending

- **This conversation:** `/omniroute requests latest` shows the last inspected request. `/omniroute requests summary current` summarizes only this conversation within the last 50 registry requests. Without `current` you can see observations from other sessions sharing the registry.
- **This key:** `/omniroute usage spend` opens Spend. Add `1d`, `7d`, `30d` or `90d` for JSON. It needs `self:usage` and `QUOTA_SELF_PANEL`. Provider and model rows overlap; use the gateway total, especially when a breakdown is marked partial.
- **This session or project:** `/omniroute usage sessions current` and `/omniroute usage spend project [name]` use session attribution. See [session filters](docs/configuration.md#gateway-sessions-and-scoped-spend).
- **Account detail:** `/omniroute usage accounts` opens individual windows. `/omniroute usage pools [provider]` requires separate billing confirmation. See the [dashboard guide](docs/configuration.md#usage-dashboard).

Run `/omniroute setup controls` while idle to review a change, or append `json` to inspect current settings. Changes apply to subsequent chat requests across conversations sharing the **same registry**. `/reload` and `/refresh` do not restore launch defaults. Change a control explicitly or quit and relaunch OMP from a trusted shell. Even with all controls off, chat through the extension rejects redirects. [Sessionless CLI and worker requests](docs/configuration.md#cache-limitations-and-troubleshooting) can be refused if the extension cannot verify which registry owns the request.

- `/omniroute setup controls private on` requests `no-log`, `memory-bypass` and `cache-bypass` together. The gateway may ignore these headers. This does **not** enable sticky mode or turn off local inspection. Local no-log suppresses new inspection receipts, result cards and session recovery checkpoints; it does not erase existing records or suppress separate lifecycle receipts such as batch tracking. It blocks starting or steering Persistent jobs and attaching to Agent Hub.
- `/omniroute setup controls compression off` requests no gateway compression. `default` requests the gateway default; `inherit` removes the override. These settings do not force a prompt-cache hit.
- `/omniroute setup controls inspect off` stops future inspection. Inspection is on by default and records metadata, not prompts or replies. It does not erase existing history. Use `/omniroute setup controls alerts off` to silence catalog alerts.
- `/omniroute setup controls sticky on` masks recognized OMP session headers, session-derived Responses cache keys (including inherited affinity) and session identifiers in automatic Messages metadata. With sticky off, raw IDs can travel in those fields. Opaque tags remain linkable; unrelated caller keys and prompt text are not scrubbed. See [retention and privacy limits](docs/configuration.md#inspector-alerts-and-request-controls).

`/omniroute usage sessions current`, `/omniroute usage spend session` and `/omniroute usage spend project` without a name require a **verified primary provider session**. After opening or resuming a session, `/fresh` or `/clear`, wait for OMP to dispatch a foreground OmniRoute chat request with the session's provider state map. A transcript ID, starting a turn or sending a side request is not enough. Without that identity, unscoped commands such as video can use the provider-wide credential rather than a session-pinned key. Check which key you intend to charge.

OMP's `/usage` summarizes upstream quotas. Its [native bars and resets](docs/configuration.md#reading-limits-and-resets) use actionable key-wide caps only. For individual windows, run `/omniroute usage accounts` and press Enter on a row. Without an interactive dashboard, the commands return JSON. [Chat estimates](docs/configuration.md#pricing-and-reported-costs) use the effective input rate when no cache rate is supplied; explicit zero is preserved. Neither estimates nor inspection are a settled bill.

The extension's [`OMNIROUTE_SESSION_BUDGET_USD` threshold](docs/configuration.md#usage-and-accounting) needs request inspection on to accumulate observed charges. `OMNIROUTE_BUDGET_GUARD=block` refuses new paid extension operations only on measured exhaustion; it does not cap chat or enforce a gateway budget.

**`session.maxCost` is not a hard spending limit.** With [`OMNIROUTE_REPORTED_COST=true`](docs/configuration.md#reported-chat-costs), stock OMP can journal a $0.004 discarded attempt and a $0.001 replacement separately ($0.005 total). The live cost gate sees only the $0.001 replacement and can allow another call despite a $0.003 cap. The extension does not add the discarded charge to the replacement because that would count it twice in the journal. Use server-enforced spending limits.

## Self-hosted gateway requirements

- Expose the API to the OMP machine, not just a container-internal hostname. Forward Bearer `Authorization` and streaming SSE without redirecting to dashboard login.
- Forward `/v1/*` for catalog, health, and supported inference routes. With a proxy prefix, preserve that prefix consistently.
- For images, require inline `data[].b64_json` from a trusted gateway. The [image hook](docs/configuration.md#other-specialty-models) rejects redirects and URL-only results, even from the gateway itself. A rejected result may still be billable.
- Optional self-service reports use `/v1/me/*`. Legacy usage is a **sibling route**: `/api/usage/om-usage?format=json`. Forward it separately from `/v1/*`, under the same prefix if configured. The extension does not change proxy rules or server permissions.
- For video downloads, also forward authenticated **`GET /api/v1/media/<id>`** and, when the gateway supplies a Fal artifact, **`GET /api/v1/fal/jobs/<job-id>?artifact=<artifact-id>`**. Preserve the query string. The corresponding `/v1/media/…` and `/v1/fal/jobs/…` forms are also supported. Fal polling uses `?result=true`, not `?artifact=…`.
- Keep the proxy prefix **once** on result routes: for `https://gateway.example/proxy/v1`, forward `/proxy/api/v1/media/…` and `/proxy/api/v1/fal/jobs/…` as well as `/proxy/v1/*`. Serve video directly with HTTP 200 and the matching `video/mp4` or `video/webm` content type. The command does not follow redirects or signed third-party URLs. A Fal job can succeed upstream yet return only an external URL and no downloadable local file.
- After URL/key changes, quit OMP and relaunch from a clean trusted shell, then confirm a successful `/omniroute status refresh`. Cached catalogs can retain previous configuration during discovery outages.

## Reference

- [Configuration, commands, overrides, pricing, and troubleshooting](docs/configuration.md)
- [Compatibility findings, immutable sources, and observed verification](docs/compatibility.md)
- [Development layout and test commands](docs/development.md)

The CLI and SDK checks use isolated fixtures. A separate [OMP 19.4.4 live check](docs/compatibility.md#omp-1944-and-omniroute-3855-development-compatibility-2026-12-05) included chat and a `read` tool round trip. It does not verify live gateway or provider behavior on newer hosts. Live specialty inference, settled billing, and native usage UI rendering remain unverified.

## License and contributions

Copyright (C) 2026 omp-omniroute contributors.

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version (**AGPL-3.0-or-later**).

This program is distributed without any warranty, including the implied warranties of merchantability or fitness for a particular purpose. See [LICENSE](LICENSE) for the full terms.

Contributions are welcome under the same license. Covered distributed modifications must preserve the applicable notices and source availability obligations; section 13 also covers modified versions supporting remote network interaction. Compliant fork improvements may be incorporated here with their attribution and license notices preserved, after review and testing. The license does not require upstream pull requests or automatic synchronization.

### Dependency license review

The reviewed lockfile contains 103 development packages: MIT (56), Apache-2.0 (39), ISC (6), BSD-3-Clause (1), and MPL-2.0 (1, `axe-core`). The runtime SDK packages are MIT-licensed and supplied by OMP. The release package ships this extension's source, not `node_modules` or dependency binaries; dependency installation fetches their separately licensed packages. No dependency-license conflict was identified for this packaging arrangement. This is a technical review, not legal certification or proof of authorship.

If dependency code is later copied, bundled, or redistributed, retain its applicable copyright, license and notice files; satisfy any source-disclosure and modification-notice requirements rather than relicensing it by assumption. Apache-2.0 is [compatible with GPLv3-family licensing](https://www.gnu.org/licenses/license-list.html#apache2); MPL-2.0 has [file-level and secondary-license conditions](https://www.mozilla.org/en-US/MPL/2.0/FAQ/), including an exception for files marked incompatible with secondary licenses. Re-review the actual files and distribution when either changes.
