# Configuration and operation

[Installation](../README.md) · [Compatibility and evidence](compatibility.md) · [Development](development.md)

**Supported OMP host: `>=19.9.0` (stable releases).** On an older host or when the version cannot be verified, the extension refuses locally before reading its settings or credentials, registering the provider or tools, or contacting the gateway. It does not change the profile or clear cached models. Interactive clients can show the reason; a machine-readable list may simply lack the provider. Upgrade OMP or use a single known-compatible previous build.

## Sign-in, profiles and branding

With the extension loaded, run `/login` and choose **`omniroute`**, or type `/login omniroute`. The provider name in OMP is lowercase; existing selectors, profiles and keys do not need changing. You can find its commands before the first connection. On an empty profile, enter the trusted gateway URL when prompted. Check the **entire** API root, including the port and any reverse-proxy prefix. Native sign-in accepts HTTPS or loopback HTTP. Type `yes` for masked entry in the interactive dialog. With a trusted environment pair, `import` saves that key in OMP instead. Never put a key in a slash command. The standalone `omp login omniroute` readline prompt cannot mask a key on the supported hosts, so use it only to explicitly import an existing pair.

Use a dedicated, least-privilege inference key. Sign-in checks catalog access, then a protected session page or legacy usage. These are bounded GETs, not inference or a live quota refresh. **A public catalog cannot verify a key.** Some valid deployment credentials lack a self-service identity and get HTTP 401 from sessions. Sign-in then checks usage independently. A 401 from the catalog or that independent key check is a rejection, not permission to bypass verification. If reporting is unavailable or forbidden, type `save` only if you intend to store an unverified key. Cancellation or rejection does not save it.

- OMP owns the credential in its active profile's credential store. Its encryption depends on host configuration and keychain availability. The extension does not write a key to its preferences or dotenv files. It does not enroll new logins into a shared auth broker.
- A successful login pins the normalized gateway root in `agent/omniroute/gateway.json`. A conflicting launch URL disables the extension instead of forwarding a stored credential. `/logout omniroute` removes stored authentication, **not** that binding or environment settings. A saved login outranks the extension's environment fallback. To disconnect completely, also remove any exported/profile pair and relaunch.
- The primary login covers ordinary OmniRoute models. Shared-ID speech and optional judgment companions have separate OMP provider IDs. Without an environment key, use `/login omniroute-speech`, `/login omniroute-systemone` or `/login omniroute-decisions` for the corresponding companion, and log each out separately. The extension does not duplicate the primary login into another credential pool.
- Use `/omniroute setup profile add work` to create a **new** named OMP profile. Confirm its own API root. A manually installed extension links its directory. For a marketplace install, follow the [profile-specific installation steps](#switch-to-the-marketplace) rather than linking a versioned cache. This does not copy credentials or change the running session. From a clean shell with no inherited OmniRoute pair, run `omp --profile work`, then `/login omniroute`. Repeat with `personal` or `development` as needed. Each native profile has separate credentials, catalog cache and preferences. `/omniroute setup profile list` lists the active profile and other configured named profiles. Existing names are never overwritten.
- In Tern, `/omniroute setup icon` offers to set the provider mark in the profile's `models.yml`; `/omniroute setup icon reset` removes it. `/omniroute setup icon export` saves just the PNG. If the host does not expose the icon writer, use `/model` → `omniroute` → **F7** to choose the exported picture. OMP's built-in labels, including the heading in `/usage`, can still display the lowercase provider ID. Installing this extension does not change the bundled catalog.

### Switch to the marketplace

1. In the profile you want to migrate, run `/omniroute setup check`. Quit OMP and make a private backup. Move only the manual `agent/extensions/omniroute` copy or link **outside** the extension discovery directories. If you load it with `-e`, remove that argument. Check `/plugins list` for another copy. Moving a link must not move or delete its target.
2. Leave `agent/omniroute`, OMP's credential store, role configuration, overrides and trusted environment files intact. No credential export or conversion is required. Do not mix this with a gateway-managed provider migration.
3. Run the [marketplace installation commands](../README.md#install-from-the-omp-marketplace) in the same profile. For a named profile, put the global flag **before** `plugin`:

   ```sh
   omp --profile work plugin marketplace add Actu4l-Human/omp-marketplace
   omp --profile work plugin install omniroute@actu4l-human
   omp --profile work
   ```

4. After a full restart, use `/omniroute setup check` and `/omniroute status` to confirm a single source. Sign in with `/login omniroute` if this is a new profile. If migration fails, uninstall the marketplace copy in that scope before restoring the old folder or launcher.

Each profile must track its own plugin. Version 4.2.0 of `/omniroute setup profile add` can leave a profile linked to a fixed marketplace cache version. To migrate it, follow the steps above **inside that profile**, keeping the approved gateway binding. Refresh the catalog with `omp plugin marketplace update actu4l-human` in that profile. For a project install, use `--scope project` on `plugin install`, the named `plugin upgrade` (including `--dry-run`) and `plugin uninstall`, not on the catalog refresh. A named upgrade reinstalls the catalog version even if it is older. Removing a marketplace source alone does not uninstall its plugins.

### Upgrade and rollback

1. Upgrade OMP first. Back up the profile privately and keep one extension install. Preserve the gateway binding, credentials, model cache, roles, overrides, consent settings and receipts. Do not combine this install with `setup-omp` discovery.
2. Quit and relaunch from a trusted shell. Run `/omniroute setup check`, `/omniroute status refresh`, then `/omniroute route roles validate`. Check the intended provider source and any unresolved role before sending work. Upgrading does not migrate memory, clear shared caches or replay remote operations.
3. To roll back, stop local watches, keep the original remote references and quit OMP. Restore one verified compatible build in the original profile and scope; do not automatically downgrade OMP. Check the gateway before resubmitting anything. Rollback cannot undo a charge, remote consent, role edit or memory reindex.

The marketplace lists one version, not a version per host. If the listing has been reverted to the intended build, run `omp plugin marketplace update actu4l-human` and preview `omp plugin upgrade --scope user --dry-run omniroute@actu4l-human`. Match the actual profile and install scope; remove `--dry-run` only if both scope and version are correct.

If the listing has not reverted, disable or remove only the incompatible copy. For OMP 19.8.10 through 19.8.16, use the [7.8.3 source snapshot](https://github.com/Actu4l-Human/omp-omniroute/tree/f8cfd975a56766717db96b2b51fcc283d976b8f4) as a complete extension folder, or use `@actu4l-human/omp-omniroute@7.8.3` from GitHub Packages if available. For older hosts, check the minimum version of an earlier build such as [v5.0.0](https://github.com/Actu4l-Human/omp-omniroute/tree/bd1cec75dcaed267ca6bbe9b33b1b8ad17bf6424). Verify that build with your host before relying on it. Never load both copies.

### Choosing one provider source

OmniRoute's `setup-omp` and dashboard role editor can write their own `providers.omniroute` discovery configuration. OMP prefers configured discovery over extension discovery. Do not load two copies of the extension, or combine this extension with a generated provider for the same ID.

1. Run `/omniroute setup check` to inspect the active profile, credential sources and conflicts. The extension does not infer a trusted endpoint from another provider's configuration or send your key there. A key-only export is not a URL/key pair.
2. To keep the generated provider, leave that configuration intact and disable this extension. To use the extension instead, review `/omniroute setup migrate`. Confirm only if the preview matches your intended gateway. Ambiguous or customized provider definitions can require manual editing. Role assignments and unrelated configuration should stay in place.
3. Quit OMP. Start a fresh process with a trusted URL/key pair, or remove **both** exports and use `/login omniroute`. Run `/omniroute status refresh`, then `/omniroute route roles validate` and `/omniroute doctor`. A migration is not a credential import.

Automatic migration requires ordinary, owner-controlled block YAML and an exact match to the approved root (including the proxy prefix). If no profile root is pinned, enter the trusted address independently. On supported POSIX filesystems the original is saved beside the model file as a private `models.yml.omniroute-*.bak` or `models.yaml.omniroute-*.bak`. Quit OMP before restoring a backup. On Windows the host cannot verify or preserve the required private ACLs. For Windows and legacy JSON, follow the redacted preview and make a private backup and manual edit instead. Configurations outside the profile, linked files, static model definitions and custom routing are not automatically rewritten.

The check sees current registrations, not a history of every extension OMP replaced. Check `/extensions` for duplicates. Do not run `setup-omp` or reapply the dashboard's generated provider after migrating: it can restore configured discovery.

Gateway-managed launches with temporary tokens or a no-auth placeholder already have a provider. This extension steps aside and refuses to store those values as permanent logins. Launch OMP directly to use a dedicated key.

## Environment

**For environment authentication**, set `OMNIROUTE_BASE_URL` and `OMNIROUTE_API_KEY` together in a trusted launch environment or the active profile's `agent/.env`. For a named profile the default path is `~/.omp/profiles/<name>/agent/.env`; launch with `omp --profile <name>`. Keep both values out of project dotenv files. Start OMP only in a directory you trust: discovery can send a bearer before you start a turn.

OMP resolves variables **one name at a time**, not as a URL/key pair. Nonempty process values win; OMP then checks project, active agent/profile, configuration-root and home `.env` files. Bun can load project dotenv values even earlier. A project URL could therefore be paired with a profile key, or a stale exported key with a profile URL. HTTPS would protect the connection to the wrong server.

The extension stops registration if OMP's launch-directory dotenv filter is unavailable, changes a protected setting or identifies it as project-supplied. Filtering can remove a project value without restoring the profile value it hid, even if the two files agree. Non-protected settings (such as `OMNIROUTE_INCLUDE` or `OMNIROUTE_REFRESH_MS`) placed in a project dotenv file are silently ignored rather than blocking registration; place them in trusted launch or profile settings too. Keep all protected settings in trusted launch or profile settings:

<!-- protected-settings -->

- Gateway: `OMNIROUTE_BASE_URL`, `OMNIROUTE_API_KEY`, `OMNIROUTE_ALLOW_INSECURE_HTTP`, `OMNIROUTE_OVERRIDES_FILE`.
- OMP proxies: `PI_PROXY_OMNIROUTE`, `PI_PROXY`.
- Chat controls: `OMNIROUTE_NO_LOG`, `OMNIROUTE_INSPECT_REQUESTS`, `OMNIROUTE_STICKY_SESSIONS`, `OMNIROUTE_BYPASS_CACHE`, `OMNIROUTE_BYPASS_MEMORY`, `OMNIROUTE_COMPRESSION`, `OMNIROUTE_CACHE_WARMING`, `OMNIROUTE_CODEX_WEBSOCKETS`, `OMNIROUTE_BACKGROUND_PRIORITY`.
- Interactive operations: `OMNIROUTE_MEDIA`, `OMNIROUTE_ONLINE_TOOLS`, `OMNIROUTE_JOBS`, `OMNIROUTE_BATCHES`, `OMNIROUTE_LEASES`, `OMNIROUTE_MANAGEMENT_API`.
- Native integration controls: `OMNIROUTE_AGENT_TOOLS`, `OMNIROUTE_BACKGROUND_JOBS`, `OMNIROUTE_MONITOR_MODE`, `OMNIROUTE_REMOTE_AGENTS`, `OMNIROUTE_SESSION_RECOVERY`, `OMNIROUTE_COMPOSER`, `OMNIROUTE_RETRIEVAL`, `OMNIROUTE_MEMORY_SETUP`, `OMNIROUTE_REMOTE_COMPACTION`. Keep the dedicated `OMNIROUTE_MNEMOPI_API_KEY` out of project dotenv too.
- Opt-ins: `OMNIROUTE_LIVE_QUOTA_REFRESH`, `OMNIROUTE_WEB_SEARCH`, `OMNIROUTE_JUDGMENTS`, `OMNIROUTE_VIDEO`, `OMNIROUTE_IMAGE_EDIT`.
- Model routing and attachments: `OMNIROUTE_ROUTING_POLICY`, `OMNIROUTE_ROUTING_MODELS`, `OMNIROUTE_SUBSCRIPTION_MODELS`, `OMNIROUTE_MULTIMODAL`.
- Usage and spending: `OMNIROUTE_USAGE_SCOPE`, `OMNIROUTE_USAGE_IDENTITY`, `OMNIROUTE_USAGE_SHARES`, `OMNIROUTE_SESSION_BUDGET_USD`, `OMNIROUTE_DAILY_BUDGET_USD`, `OMNIROUTE_BUDGET_GUARD`.
- Local display and history: `OMNIROUTE_USAGE_HISTORY`, `OMNIROUTE_QUOTA_ALERTS`, `OMNIROUTE_QUOTA_WARNING_PERCENT`, `OMNIROUTE_STATUS_WIDGET`, `OMNIROUTE_WIDGET_MODE`, `OMNIROUTE_RESULT_CARDS`, `OMNIROUTE_SESSION_SUMMARY`.
- OMP profile and credential locations: `PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, `OMP_PROFILE`, `PI_PROFILE`, `OMP_AUTH_BROKER_URL`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`.

<!-- /protected-settings -->

**Proxy migration:** The extension now refuses registration when a project `.env` or `.env.local` supplies or shadows `PI_PROXY` or `PI_PROXY_OMNIROUTE`. This prevents a checkout from choosing the proxy for authenticated gateway traffic. Startup and `/omniroute doctor` identify the blocked settings without displaying their values. Move the proxy settings to the trusted launch environment or the active profile's `agent/.env`, remove the project definitions, then quit and relaunch OMP. `/restart` retains the refusal.

For extension-owned gateway requests (including login checks, discovery, usage and jobs), OMP's provider proxy `PI_PROXY_OMNIROUTE` takes precedence over `PI_PROXY`. The host bypasses these proxies for local/private network addresses and `NO_PROXY` matches. A proxy changes the network path, not the gateway URL, path prefix or credential. Configure it in a trusted launch environment, not the project. Native model transports remain under OMP's control.

**An empty export does not block project settings.** OMP can fill it from the project's `.env` even with Bun's `--no-env-file` and a conflicting `.env.local`. The extension refuses that launch. A trusted nonempty export can match `.env.local` without being project-supplied. The filter cannot authenticate what a launcher exports or bind a key to an approved origin. Check the effective OMP provider credential too.

**Quit OMP and relaunch from a clean trusted shell to change launch settings. Do not use `/restart`.** Remove project overrides and check for unintended exports without printing the key. The first source decision survives reloads and child sessions such as `/tan`; a changed URL or key is not accepted on reload. `/restart` inherits the merged environment, even after a branch switch or file removal. On a detected conflict the extension sets a non-secret refusal flag in that environment. It can only disable registration, never authorize it.

The extension does not edit dotenv files or load [.env.example](../.env.example). `/omniroute setup controls` changes only in-memory settings shared by sessions using the same model registry; an override file is reread on discovery attempts.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OMNIROUTE_BASE_URL` | profile binding | Reachable HTTPS API root, optionally ending in `/v1`; preserves a proxy prefix |
| `OMNIROUTE_API_KEY` | native login | Bearer API key, not a dashboard password. If exported, supply the base URL too |
| `OMNIROUTE_INCLUDE` | all | Comma-separated, case-sensitive ID globs |
| `OMNIROUTE_EXCLUDE` | none | Excluded ID globs; exclusions win |
| `OMNIROUTE_HIDE_ROUTERS` | `false` | Exclude router catalog entries (`auto`, `auto/*`, `openrouter/openrouter/auto-*`, non-leading path segments `auto`, `auto-cost`, `auto-balance`, `auto-intelligence`, `kilo-auto`, `free`, `pareto-code`, `bodybuilder`, `auto:*`, plus `openrouter/typesafe/jev-router` and `openrouter/nvidia/switchyard`) while keeping direct models and `combo/*` |
| `OMNIROUTE_REQUIRE_TOOLS` | `true` | Exclude chat rows explicitly declaring no tools; unknown support stays unknown |
| `OMNIROUTE_REFRESH_MS` | `300000` | Refresh interval, integer 30000–86400000 ms |
| `OMNIROUTE_TIMEOUT_MS` | `12000` | Discovery/diagnostic deadline, integer 100–14000 ms; below OMP's 15-second discovery limit |
| `OMNIROUTE_VARIABLE_PRICE` | none | Additional variable-price ID globs for routing aliases |
| `OMNIROUTE_REPORTED_COST` | `false` | Apply [reported USD costs](#pricing-and-reported-costs) to each chat attempt, including retries OMP discards |
| `OMNIROUTE_LIVE_QUOTA_REFRESH` | `false` | Allow [self-service status](#usage-permission-and-reverse-proxies) on explicit checks. Can trigger upstream inference and charges. |
| `OMNIROUTE_USAGE_HISTORY` | `false` | Keep bounded history of actual quota observations in the active profile |
| `OMNIROUTE_QUOTA_ALERTS` | `false` | Notify about high upstream usage based on observed, current windows |
| `OMNIROUTE_QUOTA_WARNING_PERCENT` | `80` | Warning threshold for upstream usage, whole percent from 1 to 100 |
| `OMNIROUTE_STATUS_WIDGET` | `false` | Enable the passive OmniRoute composer widget on startup |
| `OMNIROUTE_WIDGET_MODE` | `standard` | `compact`, `standard` or `expanded` when the widget is enabled |
| `OMNIROUTE_AGENT_TOOLS` | `off` | `read` for three inspection tools, `approved` to also offer [individually enabled operations](#native-omp-integrations) |
| `OMNIROUTE_BACKGROUND_JOBS` | `false` | Allow explicit `watch` and eligible `--background` operations |
| `OMNIROUTE_MONITOR_MODE` | `native` | `native` delivers watch results to OMP, `silent` notifies the terminal only, `ask` lets you choose before each watch |
| `OMNIROUTE_RESULT_CARDS` | `off` | Set `on` for [display-only command results](#session-recovery-and-receipts) in OMP history |
| `OMNIROUTE_SESSION_RECOVERY` | `false` | Restore [signed observations](#session-recovery-and-receipts) in the active branch, not permission or work |
| `OMNIROUTE_COMPOSER` | `false` | Offer the `omniroute` editor shape and contextual command completions |
| `OMNIROUTE_REMOTE_COMPACTION` | `false` | Allow [manual compaction](#manual-remote-compaction) only for individually verified Responses routes |
| `OMNIROUTE_RETRIEVAL` | `false` | Enable the private temporary collection, including local text search; agent actions separately require `approved` |
| `OMNIROUTE_MEMORY_SETUP` | `false` | Enable the [Mnemopi wizard and local configuration check](#semantic-search-and-memory), not automatic memory uploads |
| `OMNIROUTE_REMOTE_AGENTS` | `false` | Allow Agent Hub assignments with `OMNIROUTE_JOBS=true` |
| `OMNIROUTE_USAGE_SCOPE` | `all` | `request` to restrict native `/usage` to OMP's request-key selection for this provider |
| `OMNIROUTE_USAGE_IDENTITY` | `false` | Publish a pseudonymous account label only when a permitted self-status response identifies the key |
| `OMNIROUTE_USAGE_SHARES` | `false` | Show comparable per-model shares on Spend and include them in native reports |
| `OMNIROUTE_ROUTING_POLICY` | `manual` | Opt into [role-derived routing](#native-omp-integrations) for permitted pools |
| `OMNIROUTE_ROUTING_MODELS` | none | JSON object of role names to ordered arrays of exact gateway IDs |
| `OMNIROUTE_SUBSCRIPTION_MODELS` | none | Comma-separated exact IDs the operator has confirmed are subscription-backed |
| `OMNIROUTE_MULTIMODAL` | `false` | Permit verified audio and native video reading on eligible native Responses routes, and attested inline Chat video input (`verified_video_input`) on eligible direct Chat Completions routes |
| `OMNIROUTE_SESSION_BUDGET_USD` / `OMNIROUTE_DAILY_BUDGET_USD` | unset | Positive USD thresholds for [observed spend](#usage-and-accounting). Session charges accumulate only with inspection on. |
| `OMNIROUTE_BUDGET_GUARD` | `warn` | `block` to refuse new extension-owned paid actions at observed thresholds |
| `OMNIROUTE_CACHE_WARMING` | `inherit` | Leave warming to OMP, apply the stop-only `economical` policy, or request `off` |
| `OMNIROUTE_SESSION_SUMMARY` | `false` | Show a short accounting notice when an inspected main turn settles |
| `OMNIROUTE_JUDGMENTS` | `false` | Register [native judge providers](#judgments) alongside `omniroute` |
| `OMNIROUTE_WEB_SEARCH` | `false` | Enable the [provider web search hook](#web-search) on eligible `omniroute` chat models |
| `OMNIROUTE_VIDEO` | `false` | Register [`/omniroute media video`](#video) for gateway generation and optional Fal jobs |
| `OMNIROUTE_IMAGE_EDIT` | `false` | Register the interactive [advanced image editor](#advanced-image-editing). It can upload files and incur charges. |
| `OMNIROUTE_MEDIA` | `false` | [Media and document commands](#optional-operations), including OCR and upscaling |
| `OMNIROUTE_ONLINE_TOOLS` | `false` | Web extraction and mapping, moderation, classification, segmentation and upstream token counting |
| `OMNIROUTE_JOBS` | `false` | Explicit background Responses jobs, receipts and standalone [quota recovery](#quota-recovery) |
| `OMNIROUTE_BATCHES` | `false` | File-backed batches, monitoring and output retrieval |
| `OMNIROUTE_LEASES` | `false` | Exclusive upstream connection reservations for the current chat session |
| `OMNIROUTE_CODEX_WEBSOCKETS` | `false` | Register OMP's `supports-websockets` capability rule and opt eligible Codex Responses routes (`codex/*`, `cx/*`, and bare Codex Responses rows) into `preferWebsockets: true`; doctor probes `/v1/ws?handshake=1` when enabled. Manual compaction remains on HTTP SSE; WebSocket turns bypass per-turn HTTP response headers (`X-OmniRoute-Cost`, `X-OmniRoute-*`) while keeping handshake headers and media payload authorization. |
| `OMNIROUTE_MANAGEMENT_API` | `false` | Enable management-key commands (`usage run`, `usage cache-health`, `usage combo-health`, `usage session-reports`, `usage cache-stats`, `route explain`, `route reset`, `online analytics`) |
| `OMNIROUTE_BACKGROUND_PRIORITY` | `false` | Emit `x-omniroute-priority: background` on background jobs and subagent requests |
| `OMNIROUTE_COMPRESSION` | `inherit` | `inherit`, `default`, `off`, `safe`, `allow-lossy` or `engine:<id>`; independent of cache bypass |
| `OMNIROUTE_INSPECT_REQUESTS` | `true` | Capture chat metadata for the session's `/omniroute requests latest` and the registry's bounded `/omniroute requests` history |
| `OMNIROUTE_CATALOG_ALERTS` | `true` | Notify on meaningful catalog changes after the initial baseline |
| `OMNIROUTE_OVERRIDES_FILE` | none | Use an absolute path (required in `--untrusted-project` sessions and by trusted [exact-ID overrides](#exact-id-overrides)). |
| `OMNIROUTE_IMAGE_COUNT_BUDGET` | unset | Maximum images per request for vision-capable chat models, integer 1–2000; unset keeps OMP's default of 5, beyond which it drops older images (which also changes the cached prompt prefix). An exact-ID `image_count_budget` override wins. Too high a value makes an upstream reject image-heavy requests; if the gateway routes one model to several upstreams, use the smallest of their limits. First-party OMP budgets are not limits for this relay. |
| `OMNIROUTE_STICKY_SESSIONS` | `false` | Mask [recognized chat session headers, Messages metadata and Responses cache keys](#request-attribution-and-rate-limit-visibility-omniroute-3854) with opaque tags |
| `OMNIROUTE_BYPASS_CACHE` | `false` | Ask the gateway to bypass its semantic cache for chat |
| `OMNIROUTE_BYPASS_MEMORY` | `false` | Skip gateway memory/skills injection for chat |
| `OMNIROUTE_NO_LOG` | `false` | Ask the gateway to omit request/response payloads from call logs while keeping the row (`x-omniroute-no-log`; unsupported servers may ignore it) |
| `OMNIROUTE_ALLOW_INSECURE_HTTP` | `false` | Allow plaintext HTTP on a trusted network; loopback HTTP is already allowed |

Booleans accept literal `true` or `false`; an empty value uses the default. Globs support `*` only. For example, `OMNIROUTE_INCLUDE='openai/*,anthropic/*,auto/*'` filters by full gateway ID, not display name. Filters are not an access-control boundary.

OMP drops old chat images in batches to protect the cached prompt prefix. `images.evictionStep` is a percentage of the image budget (default `25`, rounded down to at least one image). With a budget of 20, adding a 21st image drops five older images, leaving 16. Set the **OMP** setting `images.evictionStep: 0` to drop only excess images. Independent request-byte limits still apply. This is unrelated to the number of output images or reference files for edits.

HTTPS is recommended. URLs with embedded credentials, query parameters, or fragments are rejected. The API root gains `/v1` if absent. Discovery and diagnostic GETs reject redirects and bound response bodies to 5 MiB.

Discovery and doctor request `GET /v1/models?limit=500`. When `has_more` is `true`, the next request sends the page's `last_id` as the URL-encoded `after` cursor. A legacy response with `data` and no `has_more` is a complete list. All pages share one `OMNIROUTE_TIMEOUT_MS` deadline, with limits of 5 MiB per page, 20 MiB decoded in total, 50 pages and 10,000 rows.

A missing, repeated or mismatched cursor, a failed page, an explicit error or denial (even on HTTP 200), or an exceeded limit fails the whole fetch. The same applies if **any** page reports `X-OmniRoute-Catalog-Status: partial` or `unavailable`, or `X-OmniRoute-Catalog: build-timeout`. These responses do not replace a working roster or establish that a selected model disappeared. Doctor can still describe a partial response. A cached `last-good` or `stale` roster is identified separately.

Each nonempty page must have a usable ID, and each continuation must add a usable listing. A genuinely empty complete catalog or a valid list filtered down to zero can replace the roster.

Unexpected overlap between pages fails discovery even if the next page adds new IDs: the gateway can restart at the beginning if a cursor disappears. Speech and transcription rows with the same ID are distinct listings. When a page ends on the second twin, the gateway resumes after the first. Only the exact intervening sequence through the second twin (same IDs, types and subtypes in order) is skipped as a replay.

The extension rejects catalog IDs and cursors that echo the effective key or `OMNIROUTE_API_KEY` before caching or reuse. It redacts known key echoes in catalog metadata before retention and in usage, session and spend labels before clipping. This does not protect arbitrary secrets or data already sent to the gateway. Never put credentials in model IDs, filters or project names.

## Commands

The extension registers **one slash command**. Open `/omniroute` in the main terminal, type `/omniroute ` for topic completion, or use `/omniroute help <topic>` for enabled actions. Help is local and can be used before signing in. The same command gains the configured actions after a successful `/login omniroute`.

For long choices such as eligible models, saved batches and voice IDs, type to filter OMP's native picker. Clients without the searchable picker can offer paging and a local filter for large lists. Filtering the displayed list does not look up a model, voice or receipt on the network.

In collaborative sessions, OMP can mirror ordinary choices, forms and native tool approvals to guests with write access. Invite only trusted operators. The extension uses host-local pickers for saved batch IDs, voice IDs and the monitor-stop list. If no local picker is available, these selections fail closed. Clearing a local account alias requires confirmation on the host.

**Migration from 3.x is a breaking change.** Replace old commands in shortcuts, prompts, saved examples and automation. There are no aliases. For example, `/omniroute-refresh` becomes `/omniroute status refresh`, `/omniroute-last` becomes `/omniroute requests latest`, and `/omniroute-tokens local` becomes `/omniroute context local`. The old usage-pool shortcuts both become `/omniroute usage pools`. Use literal spaces. Clients that deliver OMP input events can reject retired names locally and suggest the enabled replacement without copying arguments. **Do not try old names with `omp -p`, queued prompts or clients that bypass command dispatch.** Unknown slash text can be sent to a model, including its arguments.

Use native `/login`, `/logout`, `/model`, `/switch`, `/modelpreset`, `/fast`, `/slow`, `/usage`, `/jobs`, `/context`, `/compact` and `/memory` for OMP functions. Provider IDs, model selectors, settings, native tool names, storage and receipts do not need renaming. The table shows what to type **after `/omniroute`**. Not all features are enabled by default.

| Topic | Actions and examples |
| --- | --- |
| `status` | Local provider status and last checks. `status refresh` refreshes only this provider and its enabled companions; `status changes` shows the latest comparable difference and affected roles. |
| `doctor` | [Check access](#doctor-and-health), overrides, health, configured roles and report permissions. Use `doctor probe` for a fast `HEAD /v1/models` liveness check without building the catalog. |
| `setup` | `setup check` or `setup migrate` for [provider conflicts](#choosing-one-provider-source). `setup profile list`, `setup profile add <name>` and `setup icon set\|export\|reset` manage the [profile](#sign-in-profiles-and-branding). `setup controls` reviews request settings. `setup widget compact\|standard\|expanded\|off` changes the session display. |
| `model` | [Browse or inspect mappings](#inspecting-catalog-rows). `model <ID or selector>` checks a known row locally. `model -- <literal-id>` takes a literal gateway ID; `model --health <id>` requests health. `model query --vision --tools` requests a [gateway shortlist](#gateway-model-queries). |
| `usage` | Open the [dashboard](#usage-dashboard) or start on `accounts`, `budgets`, `history` or `resets`. `usage json` shows the full snapshot. `usage alias` edits a local label. `usage live` and `usage pools [provider]` require billing confirmation. `usage pools lend` and `usage pools withdraw` change [lending consent](#usage-permission-and-reverse-proxies). With `OMNIROUTE_MANAGEMENT_API=true`, `usage run [run-id]`, `usage cache-health`, `usage combo-health`, `usage cache-stats [clear]` and `usage session-reports` (`--sort`, `--order`, `--limit`, `--offset`, `--provider`, `--model`, `--outcome`, `--from`, `--to`, `--search`) query management diagnostics. |
| `usage spend`, `usage sessions` | Open the corresponding view. Supply a [range](#key-scoped-spend) for JSON or use `usage spend session`, `usage spend project [name]`, `usage sessions current` or [session filters](#gateway-sessions-and-scoped-spend). `usage sessions messages` opens the private transcript viewer. `usage guard` shows thresholds; `usage reconcile` compares the tagged session. |
| `requests` | [Inspect requests](#inspector-alerts-and-request-controls), or add `latest`, `current`, `json`, `failed`, `last N`, `summary [current]`, `cache`, `timeline`, `performance`, `receipts` or `recovery`. No gateway lookup is needed. |
| `route` | Recent routing events or `route auto/<channel>` candidates. `route combos [name]`, `route roles [validate\|compare\|preview]`, `route subagents [role]`, and `route lease [status\|acquire\|renew\|release]`. With `OMNIROUTE_MANAGEMENT_API=true`, use `route explain [request-id]` or `route reset <provider> [--connection <id>] [--model <id>]`. |
| `context` | `context local [model]` estimates the next request locally. `context count` uses [OMP’s local tokenizer](#text-preflight-web-and-classification) on supplied text. `context compact` reviews [manual remote compaction](#manual-remote-compaction). |
| `jobs` | [Persistent Responses](#persistent-jobs), `jobs recoveries` and `jobs recovery` for [quota recovery](#quota-recovery), `jobs batches` (including `delete-completed`) for [file submissions](#file-backed-batches), `jobs monitors [list\|stop [local-id]]` for [local monitoring](#native-background-work-and-agent-hub). |
| `media` | `media edit form` for [editing](#advanced-image-editing), `media video models`, `endpoints`, `endpoint`, `drilldown` and `cancel` for [video and Fal jobs](#video), or `media ocr`, `upscale`, `voices` (including Fish Audio `get\|create\|update\|delete`), `translate`, `music`, `sound` and `elevenlabs` for [documents and audio](#documents-voices-and-audio). |
| `online` | `online search stats`, `providers` and `query` use [web search](#web-search) (`OMNIROUTE_WEB_SEARCH`). `online fetch`, `map`, `classify`, `moderate` and `segment` require [online tools](#text-preflight-web-and-classification) (`OMNIROUTE_ONLINE_TOOLS`). `online analytics` requires `OMNIROUTE_MANAGEMENT_API=true`. |
| `memory` | `memory setup [reindex] [model]` and `memory check` for native Mnemopi. `memory index`, `search`, `search local`, `reindex`, `forget` and `multimodal` work with `OMNIROUTE_RETRIEVAL=true`. |

`/omniroute usage`, `/omniroute usage sessions`, `/omniroute usage spend`, `/omniroute doctor`, model health and video use the effective `omniroute` credential resolved by OMP, not the key of another selected provider. OMP can pin a different credential to the verified primary provider session. Before that identity is known, unscoped operations use provider-wide resolution, not a possibly stale transcript ID. [Current-session lookups](#gateway-sessions-and-scoped-spend) require the verified identity.

If resolution fails, these commands do not retry with an environment key. Blank values, `N/A`, the literal name `OMNIROUTE_API_KEY` and keys containing control characters such as CR or LF are not usable credentials. Remove stray whitespace when configuring the bearer. If reports differ between sessions, check provider authentication and the launch environment without displaying either key.

`/omniroute setup controls` opens a native chooser in an idle, authenticated main terminal. Pick a setting, choose a value, then review the change. Cancel or keep the current value to leave everything unchanged. **Mixed** means only some of the three privacy requests are on. The chooser enables them together but asks you to turn protections off individually. `/omniroute setup controls json` is the read-only report in any mode; hosts without the dialogs also use this report for the bare action.

Boolean controls are `sticky`, `cache-bypass`, `memory-bypass`, `no-log`, `private`, `inspect`, `alerts`, and `background-priority`. For example, `/omniroute setup controls inspect off` applies a change directly while idle. Changes apply to subsequent chat requests across conversations sharing the model registry. Switching conversations or reloading resources with `/reload` or `/refresh` does not restore launch defaults. Change a control explicitly or quit and relaunch from a clean trusted shell. Verify the effective controls with `/omniroute setup controls json`.

`/omniroute setup controls compression inherit` removes the override (the initial default); `off` asks for no gateway compression, and `default` asks for the gateway's default policy. Use `safe` to request non-lossy handling. `allow-lossy` and specific engines require confirmation in the main terminal even when typed directly. For noninteractive use, set `OMNIROUTE_COMPRESSION` in trusted launch settings. `/omniroute requests cache` uses only retained inspection data; it cannot guarantee cache reuse or a particular compression outcome.

Tab completion supplies control names with `on`/`off` and up to 30 safe, matching accepted or skipped model IDs. The selector list is unavailable without a current authorized catalog. Model suggestions can show the kind, reported context window and reasoning choices, never a prompt or raw gateway label. Reserved or ambiguous IDs use the `model -- <literal-id>` form.

Tables such as role validation, quota pools and routing show a snapshot. Use **Up/Down**, **Page Up/Down**, **Home/End**, **Left/Right** to select a sort column, **S** to sort, and **Enter** for the selected row's details. Single results open directly with all fields and notes. **Esc** backs out or closes. Sorting and scrolling do not make gateway requests.

### Reading status and refreshing models

`/omniroute status refresh` updates the gateway catalog, not the OMP prompt. `/reload` reloads OMP resources; `/reload keep` can defer prompt/tool changes to protect the cache. For immediate tool updates see `context.applyToolChangesImmediately`. Never enable incremental `additional_tools` declarations by impersonating an official endpoint: a proxy can drop them without an error.

`/omniroute status` reports local state, not a new permission probe. Read the results separately:

- **Last doctor checks:** a snapshot for this session, not a guarantee about the key now in use. A missing check is not a denial. Run `/omniroute doctor` after a key, permission or proxy change. If OMP can no longer resolve a valid key, the new local failure replaces the previous permission results.
- **Catalog freshness:** `unconfirmed` means the gateway can serve an expired snapshot while refreshing it in the background, without marking it stale. The timestamp records the **last successful catalog GET without a reported fallback**, not when the gateway rebuilt the catalog. `X-OmniRoute-Catalog: last-good` or `stale` on any page reports a server fallback and does not advance that timestamp. Retry `/omniroute status refresh` once the gateway recovers.
- **Discovery shadowing:** if OMP finishes an online refresh without calling this provider's discovery, check for an `omniroute` discovery configuration in `models.yml`. This does not establish reachability, key validity, freshness or whether the selected model is missing.
- **Model unavailable on this gateway route (model_not_supported):** the inspected primary chat request ended with that exact gateway code and HTTP 400, or a committed stream carried the code with an inner status of 400. Check the selected model and route. This is not evidence of invalid credentials or a failed catalog refresh. The hint is scoped to this model, credential and session and clears at the next turn. HTTP 406 alone does not qualify.
- **Chat interception readiness:** whether the extension can intercept the selected chat transport. This is separate from catalog freshness and from which controls are enabled. If not ready, check the selection and refresh while idle before relying on inspection, attribution, reported-cost accounting or request headers. Readiness does not guarantee that the gateway honors a header.

Switching or branching starts a new session binding: the previous session's last request, doctor results, pending model update and late responses do not carry over. A verified child may share the registry without borrowing the parent's operation authority. Closing such a child does not require a new login in the surviving parent. Replacing or disabling the provider, changing credentials or losing the session scope invalidates pending reviews. [Registry history](#inspector-alerts-and-request-controls) remains shared.

Startup, periodic and manual refreshes use OMP's provider-scoped discovery. Sessions sharing a registry share one periodic refresh timer. A new session can reuse a recent successful catalog within `OMNIROUTE_REFRESH_MS` only when the discovery source, gateway, resolved credential and request controls still match. `/omniroute status refresh` requests a fresh check. Closing one session leaves the others' refreshes active; closing the last one stops the timer.

When a newer discovery in the same registry, such as picker **F5**, supersedes an older one, obsolete catalog requests stop. Only a matching source and credential can share the new result. OMP's 15-second discovery limit includes reading overrides, not just the gateway GET. A failed or timed-out refresh retains the last accepted catalog; a late result is not a fresh success.

**Disabled providers:** once the session attaches to a registry whose live `disabledProviders` settings OMP exposes, discovery checks each provider before requesting another page and before accepting the result, including on **F5**. Removing a judge stops its discovery. A shared read continues only for another active, enabled judge using the same key. A deliberate skip is not a failed probe. If reading those settings fails, the extension warns and skips the affected authenticated discovery rather than assuming the provider is enabled. Fix the settings or re-enable the provider, then run `/omniroute status refresh`.

Before attachment, a known disable in initialized settings for standalone discovery can veto an authenticated read; a global enable does not prove another scope is enabled. OMP can still invoke a runtime provider without authoritative settings. `disabledProviders` is not a network firewall: to guarantee no extension discovery, do not load the extension; to omit judge catalogs, leave `OMNIROUTE_JUDGMENTS=false`.

Catalog and diagnostic GETs contact the configured gateway, not an external metadata service. [Image generation and edits](#other-specialty-models) require inline results.

After successful discovery, an idle session updates its selected OmniRoute **chat** model only when the configuration differs, including transport, capabilities or prices. The selected model, discovered row and registry entry must agree on the exact provider and ID. If OMP resolves a variant to a different ID (for example, a `-thinking` variant to its base), status shows `alias`. A change to a specialty kind shows `incompatible`. Neither changes your selection. Choose an exact chat model or correct the mapping and refresh.

**Non-default roles, retry fallbacks and cooldowns:** OMP selection can reset the role or fallback, even for the same ID. The extension defers rebinds for non-default roles, active retry fallbacks and selectors suppressed by OMP's rate-limit cooldown. The registry may show newer metadata without changing the current selection. Passive refresh, including `status refresh`, does not clear cooldowns or schedule a retry. A later eligible refresh can apply metadata; explicit OMP selection and **F5** remain host decisions.

Refresh reads the live selection after discovery, so it respects changes made during discovery. Structurally unchanged refreshes do not trigger model selection. If the session is busy, a managed idle check revisits the pending metadata without another catalog request; it never rebinds during a stream. A changed selection, session switch, failed refresh, or shutdown cancels that pending rebind.

OMP recreates request-time header resolver functions during discovery. Their object identity alone does not constitute a metadata change; resolver presence and all other exposed model fields, including static headers, still participate in comparison. Refresh does not execute resolvers merely to compare credentials.

**Upstream limitation:** once `setModel` starts, OMP awaits authentication before replacing the selection. A selection or session change during that wait can still be overwritten. The public API has no atomic conditional replacement; restoring a previous selection could overwrite another newer choice.

Catalog freshness and selected-model updates are separate. A rejected or failed model update does not mark a successfully fetched catalog stale. A stale, last-good or unconfirmed projection cannot passively rebind the selected model or establish a removal; capabilities requiring fresh evidence stay unverified. Status distinguishes waiting for idle (`pending`), cooldown or deferred selection, unavailable authentication (`rejected`), an update error (`failed`) and absence from a usable catalog (`missing`). Resolve authentication or retry `/omniroute status refresh` while idle as directed.

When the selected model disappears or is filtered out, the extension warns but does not switch it automatically. Repeated unchanged refreshes do not repeat that warning. Check the gateway's catalog settings as well as local filters: [OmniRoute 3.8.55](https://github.com/cheaper-inference/OmniRoute/releases/tag/v3.8.55) can hide aliases and effort-suffix IDs with `leanCatalog`, or hide models after failed scheduled health checks. A missing row alone does not prove retirement. Status clears the warning when the model returns (including via F5), selection changes, or a new discovery failure makes the catalog stale.

### Request attribution and rate-limit visibility (OmniRoute 3.8.54+)

With chat interception ready and at least one interception feature enabled, the extension hashes the request's OMP session ID into an opaque `X-OmniRoute-Session-Id`. A side request can have its own tag without becoming the primary session for [current-session reports](#gateway-sessions-and-scoped-spend). With all interception features off, the extension adds no attribution tag.

**Sticky off (default):** OMP can still send raw IDs in `X-Session-Id` (the parent ID on side requests), Claude's `X-Claude-Code-Session-Id`, Messages `metadata.user_id` and Responses `prompt_cache_key`. An opaque attribution header alone does not mask these fields.

**Sticky on:** set `OMNIROUTE_STICKY_SESSIONS=true` or run `/omniroute setup controls sticky on`. For intercepted chat, opaque tags replace those session headers, the session ID in OMP-generated Messages user metadata and the implicit Responses cache key. On `<owner>-step-summary` requests this includes the exact generated `metadata.user_id` containing the unsuffixed owner. An explicit cache key matching the request ID, parent ID or inherited fork key uses the matching ID's tag. For `<owner>:side:<number>` and `<owner>:tan:<number>`, a cache key equal to `<owner>` uses the owner's tag, even after `/fresh` changed it. The child request keeps its own attribution tag. Unrelated custom keys and user IDs, arbitrary payload fields and prompt text are not scrubbed. `private on` does not turn on sticky mode.

Stable tags can still link requests. OmniRoute can use session hints for routing or derive its own cache key; for example, its Command Code executor can forward a UUID-shaped native session hint to that upstream. Sticky mode does not guarantee account affinity, a cache hit, cache bypass, anonymity or any gateway or upstream retention policy.

`/omniroute requests latest` reports upstream `anthropic-ratelimit-*` headers when forwarded by the gateway. For Codex, the request inspector's Route panel separates recognized upstream account limits from OmniRoute key usage. It can show the active limit, used percentages and a recognized reason for reaching a limit, including on HTTP 429. Missing evidence is not a zero balance. Promotional text, account identifiers and arbitrary limit names are not collected. These observations do not affect credential rotation, retries or the key's spending allowance. `/omniroute usage sessions` separately reads [key-scoped gateway reports](#gateway-sessions-and-scoped-spend). It does not reconstruct sessions from local inspection history.

### Native speed controls

In `/omniroute model`, press **S** on a selectable chat model. On the review screen, **E** cycles supported thinking efforts and **T** cycles eligible Codex tiers, including clearing the override. **Esc** cancels; **Enter** applies the reviewed selection. Choose “unchanged” to let OMP handle the current preference. Controls are omitted when eligibility cannot be established. Tier changes apply to OMP's **OpenAI family in this session**, not just the selected route. A successful switch can change role/fallback selection. If a later preference fails, inspect the reported partial result before changing it again.

Select a Codex model and use `/fast on` (Priority), `/slow on` (Flex), or append `:fast` to its full selector, for example `omp --model omniroute/cx/gpt-6.1-sol:fast` if that exact ID is in your catalog. `/fast off` clears the session’s Fast override; it does not force Standard over a gateway default. Thinking effort is a separate control.

OMP sends the requested tier as `service_tier` without changing the gateway model ID or any server settings. A fixed per-key Codex mode can override the request, and a connection can block client tier fields. The upstream account and route determine whether the tier is served. Check the requested and reported serving modes in `/omniroute requests latest`.

OpenAI-style speed controls may appear on Copilot GPT rows because OMP classifies the underlying model, but the extension suppresses `service_tier` for GitHub Copilot (`gh/`, `github/`) and GitHub Enterprise Copilot (`ghe-copilot/`), including their `claude/` discovery mirrors. Mirrored Codex rows keep the requested tier. The reviewed catalog does not report per-account Ultrafast eligibility, so the extension does not enable `/ultrafast` by guessing from model names. Native Claude Messages does not enable OMP's first-party Claude Fast controls on this relay.

When OMP interactive link clicks are available (`ui.getLinkClicksAvailable()`), the extension also registers the read-only `omniroute:` link scheme (`omniroute:model/<id>`, `omniroute:requests`, `omniroute:requests/latest`, `omniroute:requests/cache`, `omniroute:receipts`, and `omniroute:usage`) and emits validated links on transcript result cards. Every activated `omniroute:` URL is strictly validated as untrusted input and can only open local read-only inspectors — never billable or mutating actions.

If a stale v6 cached `omniroute-chat` selection remains, run `/omniroute status refresh` and reselect a current native chat model before using a speed selector.

OMP reports Fast capability (`fastModeSupported` in RPC `get_state`) separately from the session preference (`fastModeEnabled`) and active state (`fastModeActive`). Model details project the next applicable request tier when the route is verified. For example, an OpenAI-family Ultrafast preference can project to Priority when the relay row lacks per-model Ultrafast support; the Copilot relay policy can withhold the field. Compare that projection with the tier actually sent and the gateway's reply. **A selected tier is not proof of delivery.** A missing report is unknown; a different reported tier does not confirm Priority or Flex.

### Native chat protocols

Messages requests use the resolved Bearer key, not a Claude Code login. The extension removes the client-specific `x-app` and `anthropic-dangerous-direct-browser-access` headers from the gateway Messages POST. Loopback OpenAI-compatible gateways also have OMP's first-event watchdog, separate from `OMNIROUTE_TIMEOUT_MS` for discovery and diagnostics.

OMP protects tool syntax quoted in messages, files and web results before sending it to models that can write tool calls as text. All chat rows use OMP's native provider hooks (`openai-completions`, `openai-responses`, and `anthropic-messages`). This protection cannot tell every quotation from an intended call. To refuse text-based calls, turn off **Run Tool Calls Written As Text** (`tools.textToolCalls`) in OMP. Native structured calls still work. A model that relies on text for tool calling may then be unable to use tools.

For intercepted Chat, Responses and Messages requests, HTTP 403 `blocked_by_key_policy` means OmniRoute or an upstream gateway found no eligible connection for this request. Check the key's connection allowlist and quota scopes. The extension stops the request without rotating credentials. A generic 403 or a revoked credential still follows OMP's normal authentication handling.

Two prompt refusals also end the request without rotation or server-error retries: HTTP 403 with `invalid_request_error` / `cyber_policy`, and NewAPI HTTP 500 with `sensitive_words_detected` and type `server_error` or `invalid_request_error`. Inspection preserves the gateway status; OMP receives a local 422 with a fixed safety-policy message. On Chat Completions, an in-stream `server_error` with the exact code `sensitive_words_detected` and no choices is also a terminal refusal. A separately configured model fallback may still run.

For HTTP 503 `no_eligible_targets`, a gateway instruction not to retry takes precedence over a delay in operation diagnostics. After streaming starts, a gateway error can arrive inside HTTP 200 without the original retry headers. Do not assume that an in-stream delay means the gateway recommends retrying.

Rows with `api_format: "responses"` or HTTP `responses` without `chat` in `supported_endpoints` use `/v1/responses`. Direct Claude rows with matching gateway ownership (`cc/claude-…` or `claude/claude-…` owned by `claude`, or `anthropic/claude-…` owned by `anthropic`) normally use `/v1/messages`. The extension preserves exact model IDs, the configured proxy path, and gateway authentication. It does not force a long-context beta or use stored-response continuation; Responses WebSockets stay disabled by default unless `OMNIROUTE_CODEX_WEBSOCKETS=true` (covering `codex/*`, `cx/*`, and bare Codex Responses rows) or a trusted `prefer_websockets` exact-ID override is set.

Other chat rows keep `/v1/chat/completions`. For example, the gateway can translate Chat requests for `openai/gpt-6.3-astra` into Responses upstream. This alone does not tell OMP to switch endpoints or enable remote compaction. Use an exact-ID `api` override to opt a verified route into Responses or Messages when its catalog metadata is missing, or to keep a route on Chat Completions. The extension does not automatically resend a failed turn over another protocol. These transport choices do not change gateway-wide settings.

**Fixed thinking choices.** Recognized Claude effort aliases ending in `-low`, `-medium`, `-high`, `-xhigh` or `-max` stay on Chat Completions even with a chat API override. The gateway can resolve the ID to its base before translation. To preserve the selected tier, the extension sends the fixed `reasoning_effort` as well as the exact ID for generated **direct Claude** variants such as `cc/claude-opus-5-5-high` and for `tabitoken/claude-opus-5-<tier>` when the original, non-custom row is owned by `tabitoken` and lists that tier in `capabilities.effort_tiers`. Other recognized Claude aliases, including the separate `tabitoken/claude-opus-5-thinking-high` variant, leave effort translation to the gateway.

These aliases, `no-think/` IDs and recognized generated DeepSeek V4 and 4.1 selectors such as `ds/deepseek-v4-flash-none`, `ds/deepseek-flash-none` and `opencode-go/deepseek-v4.1-flash-max` have no adjustable thinking level, even when they advertise the base model's tiers. Choose the unsuffixed base model to change effort. A suffix alone does not identify an alias. Custom direct Claude rows, combo names and literal tier IDs on Cursor and Devin CLI/Desktop are not fixed Claude aliases. For Antigravity Claude 5.x, the reviewed gateway recognizes `-low`, `-medium` and `-high` as literal upstream tiers. The extension treats a recognized `-xhigh` selector as fixed and sends the ID unchanged without a competing effort setting. That does not establish which ID the provider receives.

## Optional judgments, web search and video

These switches are independent and default to `false`. Quit OMP and relaunch from a clean trusted shell after setting them. They do not assign roles, grant permissions or change gateway settings. See the [reviewed gateway contracts](compatibility.md#optional-capability-contracts). Preserve any reverse-proxy prefix on all routes.

**Before sending inputs:** discovery uses GETs, not inference. A listing or successful doctor check does not prove that a key can use a model, a connection or a search backend. Actual judgments, searches and video submissions can cost money. The gateway and its upstreams may receive or retain the submitted data. Don't send secrets. Chat inspection, `private` controls and reported chat costs do not cover these operations; check gateway and upstream accounting separately.

### Judgments

Set `OMNIROUTE_JUDGMENTS=true`. List the companion providers independently (append `--no-extensions -e /path/to/index.ts` to each command for explicit loading):

```sh
omp models omniroute-systemone --kind judge --json
omp models omniroute-decisions --kind judge --json
```

Both use the key-scoped, paged `GET /v1/systemone/models` catalog. The gateway's `api_format` determines the provider and native OMP wire format:

| `api_format` | OMP selector | API | Inference |
| --- | --- | --- | --- |
| `systemone` | `omniroute-systemone/<gateway-id>` | `typesafe`, `stencil-systemone` (`openrouter/*`), `nace-systemone` (Drex models), or `ollama-systemone` (Ollama Local/Cloud models) | `POST /v1/systemone` |
| `decisions` | `omniroute-decisions/<gateway-id>` | `openai-decisions` | `POST /v1/decisions` |

Use `/model` → **Roles** → **judge** or set `modelRoles.judge` in the active profile's `agent/config.yml`. Copy the full selector, including slashes inside the gateway ID. The provider prefix distinguishes a judge from a chat model with the same ID; the ID sent for inference is unchanged.

**System One requires `state` to be a nonempty string or a JSON object.** OMP's native TypeSafe transport sends a bare array unchanged; the gateway rejects it with HTTP 400. Wrap it as `{"items":[...]}` or choose a Decisions judge, which encodes arrays as JSON input.

For Liquid AI and TypeSafe Jev, choose the exact `omniroute-systemone/<gateway-id>` returned by discovery. A System One entry is not an ordinary chat selector, even when the gateway separately lists a chat model from that vendor.

**AI SENSE:** Send at most four questions with eight options each to `aisenseapi/clef`, `aisenseapi/nimble` or `aisenseapi/tev1`. Each question allows 1,024 UTF-8 bytes of instructions and 512 bytes per criterion. The gateway limits the entire serialized request to 8 KiB (3 KiB for Tev1), including state and JSON framing. Split larger requests before submission. The picker warning is advisory. OMP does not automatically split these models at four questions.

**EU-Jev:** For `eu-jev/eu-jeff-latest` and `eu-jev/eu-jeff-1.0.0`, the gateway disables its own transport replay. OMP's native client can still retry network errors and some 408, 429 and 5xx responses. An earlier attempt may already have incurred a charge. If you require a single submission, avoid these selectors. To hide them from discovery, add `eu-jev/*` to `OMNIROUTE_EXCLUDE`.

OpenRouter decision models can appear as `omniroute-systemone/openrouter/typesafe/jev-1.13`. Keep the entire nested selector. `openrouter/*` System One rows route through OMP's native `stencil-systemone` wire (supporting portable question-key remapping and OpenRouter refusal decoding while remaining text-only because OmniRoute's `v1SystemOneSchema` rejects top-level array `state`), not the OpenAI Decisions endpoint. OMP rejects yes/no probabilities outside 0–1; rejected answers can still incur charges.

**Nace Drex & Ollama System One:** recognized Nace Drex IDs (`nace/drex-max-v1.2`, `nace/drex-max-finance`, `nace/drex-v2.0`, `nace/drex-max-v1.1`) use `nace-systemone` (batching up to 512 questions and substituting descriptions for inline media data URLs). Ollama Local (`ollama-local/*`) and Ollama Cloud (`clef`, `nimble`, `clef-2:*`) rows use `ollama-systemone` (up to 64 questions). `openrouter/*` rows use `stencil-systemone`; other System One rows keep `typesafe`.

**Image judgments.** Image inputs are enabled on eligible OpenAI Decisions rows (`openai/gpt-6-luna` / `gpt-6-luna`), `ollama-systemone` rows, `lunaroute/*`, and `gemini/gemini-decision-{1,2}` System One rows (`openrouter/*` System One rows stay text-only because OmniRoute's `v1SystemOneSchema` rejects top-level array `state`). There is no separate image endpoint. OMP can send PNG, JPEG or WebP images as inline data URLs alongside text. The native policy limits each call to eight images, 1.5 MiB decoded per image and 2 MiB decoded in total. The gateway enforces the **4 MiB total JSON limit** including base64, state and questions. Large text can still cause a 413. Review possible fallback judges before sharing images.

**Decisions accepts up to 400 questions per request.** This limit does not apply to System One. OMP splits larger sets, combines the answers and sums token usage. One judgment can therefore make several billable requests. Neither judge inherits chat pricing; zero-valued placeholders mean unknown cost.

**Multiple SDK registries:** OMP shares the batch limit and reads it when creating a judge. When another registry unloads, the extension restores the limit for new judges if it can identify a surviving Decisions registration, even before session startup. Loading the same source path twice can erase that evidence. In that case, wait for the surviving registry's session to attach, then create a new judge. The final unload removes the limit.

Enabled companions refresh at startup, periodically and with `/omniroute status refresh`. See [disabled providers and pre-session discovery](#reading-status-and-refreshing-models). Include/exclude globs apply to raw IDs. A malformed nonempty judge catalog is not an empty roster. Check `/omniroute status` for failures by provider: a failed companion can retain cached rows even when chat and the other judge refresh successfully. Confirm a successful refresh after changing filters; restrict access at the gateway.

OMP can send state, questions and supporting inputs to another judge on failure, including for automatic tasks. To avoid unintended fallback judges, use one exact selector, verify it resolves to a compatible native judge and explicitly set `retry.fallbackChains.judge` to `[]` as below. If no compatible native candidate resolves, OMP can still use the session model. Do not submit sensitive inputs unless all possible destinations are acceptable.

### Web search

Set `OMNIROUTE_WEB_SEARCH=true`, then choose an eligible `omniroute/<gateway-chat-id>` under `/model` → **Roles** → **web**. OMP offers chat models with search grounding for this role; the switch does not create a standalone `--kind search` model. If the desired model isn't offered, check the refreshed chat catalog and OMP's role picker.

When OMP selects that model for `web_search`, the native provider `webSearch` hook sends the query, result limit and optional recency to `POST /v1/search` with the OMP-resolved gateway key. Queries must be 1–500 characters after trimming; the result limit defaults to 5 and is bounded to 1–100. The chat selector does **not** force that model or its vendor to run the search. The `openai` label OMP can show on failure is the grounding family, not evidence of the search backend. OmniRoute chooses a backend under its `search` policy and the key's connection scope. Run `/omniroute online search providers` to list up to 200 gateway-wide provider names, IDs and search types (`GET /v1/search`). This does not run a search or prove that your key has access, credentials or quota.

For a **one-shot search** in the main OMP terminal, use `OMNIROUTE_WEB_SEARCH=true` and run:

```text
/omniroute online search query -- latest TypeScript releases
/omniroute online search query --provider deepseek-search -- latest TypeScript releases
/omniroute online search query --provider brave-search -- Bun release notes
```

Use a provider ID from `online search providers` or omit `--provider` for automatic selection. DeepSeek Search and Mojeek (`--provider mojeek-search`) require explicit selection. Mojeek is paid in GBP. A zero registry estimate for Mojeek means no USD conversion is available and counts as missing in search stats. An explicit provider-reported zero still counts as reported. After confirmation the extension submits one request for up to five results. Text after `--` is the query, not flags or a file reference. Do not paste secrets; OMP can retain command history. Titles, links and snippets are untrusted. The extension does not visit the links or retry the command through OMP's web role. Nothing changes the provider used for the next search. `online search stats` includes these queries as well as native searches.

For native `web_search`, the extension also forwards supported language and domain filters. The original query and OMP's result filters remain in effect. A negative path does not exclude its entire domain; an oversized list is not silently narrowed to 20 hosts. Backends can ignore filters. `/omniroute online search stats` reports in-memory response, query and token observations and separate known provider-reported and list-price cost subtotals for this gateway and key. Cached or coalesced responses count separately; a repeated original price is not a new charge. A response with no matches can still contain usage. The report does not issue a search, retain its query or results, or treat a missing amount as zero.

**Gateway-side keyless search:** turning off OMP's **Keyless Web Services** (`providers.webKeyless: false`), pinning the web role and setting `retry.fallbackChains.web: []` do **not** restrict OmniRoute's backend selection. OMP sees a credentialed gateway request. With an unrestricted gateway key, the query can still reach DuckDuckGo (`duckduckgo-free`) when no credentialed backend is available or after one fails. To prevent this, restrict the gateway key to approved connections **excluding `noauth`**, or block unwanted search providers on the gateway.

If the gateway echoes the launch key or the key used for this search, the extension redacts it in result text before shortening that text, drops affected links and omits affected backend labels. This protects returned results, not the outgoing query. Leave search disabled if you cannot restrict its destinations.

**Hosted fallback:** OMP can expand `web/hosted` to the same model as your explicit web role after a failure or an unusable result, even in same-provider offline mode.

- Direct searches skip a repeated request to the same model and session with the same credential, query, limit and recency within one parsed query. A new search is independent, even on the same cancellation signal. Hosts providing an invocation ID can correlate retries across copies of those parameters.
- **Worker protection is partial.** Without a per-search invocation ID, the extension can match only a failed **explicit** attempt to one subsequent **automatic** attempt with the same signal, session, model, credential, query, limit and recency, for a short time. A second explicit attempt or a different signal can send another POST. An independent identical automatic search sharing the signal can be mistaken for the fallback.

Set `retry.fallbackChains.web: []` as a workaround to remove the default hosted fallback, not as a provider allowlist. See [role configuration](#role-configuration).

After HTTP 429 or a recognized budget-rule denial, the extension skips that model and credential for five minutes within the same provider registration. This includes worker searches with a session ID, even when `modelRoles.web` or `retry.fallbackChains.web` names the model. Only an **explicit call without a session ID** bypasses this local cooldown. OMP can separately pause a model after a rate limit. A credential-specific budget denial is not a model-wide rate limit. An empty result list without provider errors is reported as no matching results. A nonempty list with no usable links is a source error. Neither supplies an answer to OMP, so a configured fallback may still run. A reported zero-cost search can still count as a query in `/omniroute online search stats`.

To opt out, set `OMNIROUTE_WEB_SEARCH=false`, quit OMP and relaunch from a clean trusted shell with the extension loaded. Even if an old cached model still advertises search, the extension refuses the query rather than letting OMP send it through Responses. Disabling, removing or replacing `omniroute` while a credential resolves also stops the pending search, including on a worker. This does **not** disable other OMP search providers.

### Role configuration

Run `/omniroute route roles validate` for effective selectors and their sources, or `/omniroute route roles compare` to compare role models, capabilities and estimated prices. These views hand off edits to native `/model` → **Roles**; they do not write assignments. Unlike the old settings-only edit, changing the native **default** role can immediately switch the active model. With an active preset, edits stay in the session until you explicitly save them with `/modelpreset save`, even if that preset omits the role. Use `/switch` for a temporary model change.

Run `/omniroute route roles preview [clear|<name>|preset <name>]` to compare configured resolution before and after switching a saved preset or clearing it. Omit the argument to choose in the interactive picker; use `preview preset clear` for a preset named `clear`. The preview uses the current scoped OMP settings and OMP's actual retry resolver, including configured order and exact effort. It shows changes and concerns, not another provider's private selector. **Session `--models` restrictions are not visible here.** Configured candidates do not predict the active retry walk, a sticky key, successful inference or the actual serving provider. Preview changes no model, settings, files or history and sends no inference request. Where native resolution or current authority is unavailable, use `/modelpreset` and `/model` directly.

`wire-id-overridden` means OMP can serialize a different model ID, including an effort-specific backing model, a wire-name transformation or a body override. The extension does not show the replacement value or treat that row as a verified literal gateway destination. Its verified switch choices and automatic subagent selection skip such targets. This does not disable OMP’s own `/model` command or modify the gateway.

For a missing `moonshot/<id>` API selector, look for the corresponding `kimi/<id>` suggestion from a successful, usable catalog. Recheck the model before changing a role or override. The extension does not rewrite your settings, and does not substitute Kimi Code or Kimi Web.

**After a gateway upgrade**, refresh and check `/omniroute route roles validate` and `/omniroute doctor` before editing saved selectors or exact-ID overrides. The development Copilot catalog retires `gh/mai-code-1.1-flash` in favor of `gh/mai-code-2-flash` and adds `gh/gpt-6-luna`. A Copilot chat row is not the OpenAI Decisions route. Retired routes include Tencent AI Studio Web (`tasw/`, `tencent-aistudio-web/`), TinyCMS Web (`tcw/`, `tinycms-web/`), Felo (`felo/`, `felo-web/`), Gemini CLI (`gemini-cli/`), Qwen Web (`qw/`, `qwen-web/`), Logfare (`logfare/`), CGPT Web (`cgpt-web/`), Microsoft Designer Web (`msdesigner/`, `microsoft-designer-web/`), MegaBrain (`mb/`, `megabrain/`), RenderHour (`renderhour/`), Clarifai (`clarifai/`), Lambda AI (`lambda-ai/`, `lambda/`), Galadriel (`galadriel/`), Crof (`crof/`), PlayHT (`playht/`) and GitLawb GMI (`gitlawb-gmi/`, `glb-gmi/`). No selector is replaced automatically. `gitlawb/`, `glb/`, `gmi-serving/` and `freebuff/crof/` are distinct routes.

Older custom entries can lose a repeated public prefix, for example `cc/cc/…` becoming `cc/…`. A merged custom row may no longer qualify for a verified tokenizer, cache setting or remote compaction. Check the exact visible row before migrating. Do not remove prefixes by pattern: names such as `nvidia/nvidia/…` and `fta/fta/…` can be legitimate. Suggestions are informational and never change a selection or restore a trust exception.

`/modelpreset switch <name>` selects a preset and sets it for new sessions without rewriting `modelRoles`. A preset overrides the roles it specifies; an omitted role falls back to configuration and `null` clears one. `--config` overrides take precedence. Switching or clearing a preset drops runtime role overrides and session edits and may switch the active model and thinking level. Use `/modelpreset clear` to return to configured roles and `/omniroute doctor` to investigate stale selectors.

**Claude Web migration:** the reviewed gateway's `cw/` and `claude-web/` registry lists `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-sonnet-5` and `claude-3-opus-20240229`. Older Opus 4.x/5, Fable 5/5.1, Sonnet 4.6 and Haiku 4.5 web selectors can return HTTP 400. Web rows advertise no tool support and are normally filtered out. This is not a retirement of `cc/` or `anthropic/` models. Refresh, review `/omniroute status changes` and choose a replacement explicitly.

Merge these sections into the active profile's `agent/config.yml`. Replace the example selectors with entries from your catalog and omit unused roles from both sections. For Decisions use `omniroute-decisions/<gateway-id>`.

```yaml
modelRoles:
  judge: omniroute-systemone/typesafe/jev-latest
  web: omniroute/cx/gpt-6.1-sol
retry:
  fallbackChains:
    judge: []
    web: []
```

An empty list disables that role's fallback chain; an unset chain uses OMP defaults. **`web: []` is not an allowlist.** For unpinned searches, OMP can automatically prepend an eligible xAI engine for X-only queries or Hacker News search for queries restricted to `site:news.ycombinator.com`, even ahead of an explicit web role. Pin an exact search model where supported. If search must stay on one service, enforce that restriction outside role settings before sharing conversation or project text.

## Native OMP integrations

During approved foreground video generation, OCR, upscaling, music generation, image editing or remote compaction, the main terminal shows a temporary working label and a footer status. A layout that hides the footer may show no label while idle. The extension does not start a model turn to show progress. Background jobs and tool calls use their own progress displays.

Open `/omniroute` in an idle main terminal or use **Ctrl+Alt+O** when the chord is free. The work surface puts current issues first when local authorized evidence is available, such as a setup conflict, catalog change, role concern, expiring or unknown budget evidence, or uncertain work. An invitation to check is not a permission probe. Native destinations are instructions for using OMP, not actions the extension has run. In clients without the work surface, use `/omniroute help` or the typed actions; a private picker is not replaced by a guest-visible one.

Use **Left/Right** or **Tab/Shift+Tab** for groups and **Up/Down**, **Page Up/Down** or **Home/End** for actions. **/** opens the searchable selector when available. **Enter** opens the action; **I** drafts its command in an empty supported editor without running it. A draft is never overwritten or sent. These shortcuts and handoffs are for the focused main view. **Esc** closes the surface.

The center labels the effect of each action. **Local** reads local information. **Read** can query the gateway. **Review** asks before a paid operation or a settings change. A configured live quota lookup can be billed even when it uses HTTP GET. Opening or searching the center does not perform these actions or start polling.

Place the switches below in the trusted launcher or active profile, **never in a project dotenv file**. A project cannot enable tools, set routing destinations, change budgets or supply the override path. Quit and relaunch after changing startup settings. The [command menu](#commands) is independent of agent tools.

### Discovery and approval

`OMNIROUTE_AGENT_TOOLS=read` exposes `omniroute_models` (cached public IDs by default or an explicit [gateway shortlist](#gateway-model-queries)), `omniroute_preflight` (local context and estimated prices) and `omniroute_route` (a configured role or an authenticated Auto Router candidate read). These are discoverable tools: check OMP's available and active tool sets, not just the initial prompt. Tool results can enter the calling model's history.

`omniroute_models` returns the raw gateway ID and OMP provider separately. Combine them as `provider/id` when selecting in OMP. The speech side of a shared audio ID uses `omniroute-speech`, while transcription uses `omniroute`. For example, `{"kind":"chat","capability":"structured","minContext":128000,"minOutput":4096,"pricing":"estimated","limit":12}` excludes models with fallback-only limits. Prices are estimates per million tokens, not a billing guarantee. `query` searches IDs, not private display names. The tool returns up to 25 complete rows (12 by default). For more results, pass the **next offset** shown with the same filters. Long IDs can shorten a page. Paging makes no gateway request; begin again after a catalog change.

For cached results, `contextMode` selects the window shown and tested by `minContext`: `standard` (default), `extended` (a distinct larger tier), or `effective` (the active or projected usable window). For example, `{"kind":"chat","contextMode":"effective","minContext":400000}` finds models that can fit that input under current settings. Unknown limits do not pass a size filter. With `source: "gateway"`, omit `contextMode`; the gateway filters by advertised capacity, not your session settings.

`OMNIROUTE_AGENT_TOOLS=approved` includes those three and permits the following groups **only** with their own launch switches:

| Switch | Additional tools |
| --- | --- |
| `OMNIROUTE_MEDIA` | `omniroute_ocr`, `omniroute_upscale`, `omniroute_translate`, `omniroute_music`, `omniroute_sound` |
| `OMNIROUTE_IMAGE_EDIT` | `omniroute_image_edit` |
| `OMNIROUTE_VIDEO` | `omniroute_video` (`generate` or Fal `queue`) |
| `OMNIROUTE_ONLINE_TOOLS` | `omniroute_fetch`, `omniroute_map`, `omniroute_moderate`, `omniroute_classify`, `omniroute_segment` |
| `OMNIROUTE_RETRIEVAL` | `omniroute_embed`, `omniroute_rerank`, `omniroute_semantic_search`, `omniroute_compare_models`, `omniroute_health` |

Where the host supports active-tool changes, the extension hides paid tools from plan mode, subagents, noninteractive callers and sessions with a confirmed spending block. It hides unavailable tools when the catalog or credential cannot be verified or the active model explicitly lacks tools. It only restores tools it hid. OMP can retain a previous prompt until the next fold; visibility is not permission. `/omniroute doctor` distinguishes the registered and active sets.

The metadata-only `omniroute_health` tool reads gateway health without a paid-action prompt. For paid tools, the agent proposes structured arguments and the main operator reviews the action in the interactive TUI, separately from OMP's own permission tier. A remembered grant, an unanswered prompt, an RPC UI or a subagent cannot authorize a paid tool. Proposed local input reads require separate permission before upload. Review the prompt, endpoint, files, output and data scope. Tool arguments may already be in OMP's transcript; **do not put secrets in them**. Documents, translations and generated media stay in the selected local files. Web tools return summaries rather than silently adding downloaded pages to conversation context.

If you enable OMP's optional transcript presenters and the client supports them, an owned, successful local metadata tool can have a compact display. Warnings and paid, queued, partial, failed or unknown results retain their ordinary presentation. This does not change the saved transcript, exports, model context or the number of turns. OMP leaves presenters off by default.

### Native background work and Agent Hub

Enable `OMNIROUTE_BACKGROUND_JOBS=true` and the corresponding operation switch. Use `watch <id>` with `/omniroute jobs`, `/omniroute jobs batches` or `/omniroute media video` (the gateway's Fal job UUID, not a provider request ID). Persistent monitors need a matching local receipt; batch monitors can also use an exact gateway batch ID. Watch by the remote resource and the current authority, not a label shown in `/jobs`. Status reads back off to 30 seconds and respect a longer validated `Retry-After` on HTTP 429. A watch stops rather than reading before that delay if it would exceed the 30-minute deadline. Three consecutive transient failures also stop a watch. This rule applies only to status reads, never to submissions, mutations or downloads.

- **Notify only:** `OMNIROUTE_MONITOR_MODE=silent` uses the main terminal's timers and notifications. No result is sent to the model. It is not an OMP job and is unavailable to `wait`. If the surface is unavailable, no native job is started instead.
- **Agent delivery:** `native` (default) uses `/jobs`, `proc://`, `wait` and `cancel`. `ask` offers only the delivery modes supported by this terminal. Picking a mode does not approve the monitor.
- **Stop watching:** `/omniroute jobs monitors` lists up to eight watches with separate local IDs, OMP job state and remote status. `/omniroute jobs monitors stop` lets you pick one; `stop m1` uses the displayed local ID. Match native watches by OMP job ID in `/jobs`. A confirmed terminal outcome stops the matching watch only; `cancelling` is still pending. A missing entry in a bounded snapshot does not prove completion. Main-terminal `/reload` and `/refresh` can stop local watches without canceling remote work or resetting request controls. After a timeout, reload or scope change, check status or watch again deliberately; there is no automatic restart.

Use `--background` **first** on OCR, upscale, translation, music, sound, image-edit or video generation/queue commands. For example `/omniroute media music --background elevenlabs/music_v1` asks for the prompt and destination before starting. Eligible agent tools also accept `background: true`. `/omniroute media edit form` and `/omniroute media video form` open native forms; submission still requires billing approval.

**OMP can automatically start another paid model turn to deliver a native job's result or error.** This includes native status watches and Agent Hub. Review the confirmation even for GETs. Use `silent` or one-time status instead. `--background` and Agent Hub always use host delivery, regardless of the watch preference.

**Read the operation outcome before trying again.** Not admitted or **not submitted** means there is affirmative evidence no paid send took place for that step, for example an expired approval or an unsafe destination rejected before dispatch. A lost response after dispatch is **unconfirmed**; check with the gateway or reattach using the original reference. An acknowledged job and a failed local save are different outcomes: retrieve the existing result if available. Neither an expired approval nor a failed save authorizes another paid action. Shutdown, restart and credential changes never resubmit work.

**Local cancellation only stops local work.** The gateway may continue and charge. To request remote cancellation, confirm `cancel <id>` on Responses or batches, or `/omniroute media video cancel <job-id>` for Fal. Acknowledgment can still mean pending cancellation, and an already completed job was not canceled. Cancellation is not a refund. Retain the original IDs.

For an external agent, turn on both `OMNIROUTE_JOBS` and `OMNIROUTE_REMOTE_AGENTS`. `/omniroute jobs agent [provider/model] [--share] [--follow-up]` sends only the entered assignment, not OMP history, files or local tools. Gateway controls govern its own tools and retention. Default delivery is status only; the native Persistent selector is unchanged.

- `--share` permits up to 16 KiB of untrusted assistant text and available usage evidence in the native transcript and main-agent result. Review for sensitive content before allowing disclosure. No raw provider events or hidden reasoning are needed.
- A direct operator message can steer a live, eligible Codex app-server turn after confirmation. With `--follow-up`, a message after success asks to submit **one new, separately billed job**, not to continue the remote thread. Only the newly approved instruction is sent. Broadcasts, peer messages and automatic submissions are refused.
- If an Agent Hub attachment times out or is lost, close or stop the local view and use `/omniroute jobs reattach <id> [--share] [--follow-up]` with the original ID. This verifies an owned receipt and opens a new local view, not a new submission. If follow-up submission is unconfirmed, check remote status before sending more. Sharing a previously detached result is limited to available accounting, because the original prompt was not retained to screen echoes. Read it privately with `result <id>`.

### Session recovery and receipts

Set `OMNIROUTE_RESULT_CARDS=on` to put a completion card in the main terminal’s current conversation branch for supported media, document, batch and persistent job commands, including terminal watches. Cards may show a model, short receipt tag, local output filename, byte count and elapsed time. **These details can persist in the OMP session file and exports.** Choose non-sensitive filenames. Cards do not contain prompts, result text, full remote IDs or file contents.

The card itself never starts a turn and is excluded from provider context. Native job delivery is separate and can still start a turn. Successful saves can replace a notification; warnings, recovery instructions and job results remain. Tool calls do not add cards. No-log suppresses new cards, not previously stored ones. Request inspection and session recovery are not required. Turning cards off leaves previously saved cards readable; in-memory sessions have no durable history.

`/omniroute requests receipts` is local. Where inspection is enabled, review reported charges, routing evidence and verified operation outputs in the current session. An unknown charge is not zero. Select an artifact to preview an eligible still, video metadata or short safe text. **I** reviews insertion into an empty composer; media inserts an inert local reference, not an upload. A form, output card or preview is not permission to read or send a file. A changed file, expired scope or nonempty draft prevents insertion. No text is sent automatically.

For extension-owned operations, including web, classification and remote token counts, a receipt can show numeric hints from the gateway's cost and token headers. Hints are separate from `usage.cost` or USD ticks and do not raise the session ledger or fill in missing token totals. A header-only zero can mean **unpriced**. For direct video generation, a reply receipt can survive a failed download or save. It does not prove delivery. A computed cost header is only a hint; it does not replace a reported body amount or add a second charge. For image generation, image edits and music generation, `X-OmniRoute-Cost-Status: known` with a valid `X-OmniRoute-Response-Cost` supplies a single USD amount, including explicit zero. It replaces, rather than adds to, provider usage cost. This also applies when an edit falls back to the generation endpoint. `unknown` means no confirmed charge: a numeric zero in OMP's native image result is a placeholder, not proof of free service. Older gateways without the status retain body-based accounting. The **Cache hit · $0** label is reserved for verified zero-incremental chat hits, not ordinary prompt-cache reads. Turning inspection off or requesting no-log stops new receipts in `/omniroute requests receipts`. Neither setting deletes earlier records.

**Job tracking is separate from inspection.** A verified terminal job or batch outcome can appear once in the current scope's inspection receipts, whether it arrived by status read or watch. It is not another charge, and a result card is not an accounting source. [Batch tracking receipts](#file-backed-batches) can still be saved with inspection off or no-log on. [Background Responses](#persistent-jobs) can still update tracking records for existing jobs, although local no-log blocks starting and steering. No-log is not a switch for all local storage.

`OMNIROUTE_COMPOSER=true` adds a selectable `omniroute` shape, not a forced theme. It extends tab completion to structured arguments such as eligible video sizes, image options and context models. Where supported, the composer styles a recognized leading action in place without rewriting the text or reading the paid payload; help and completion label relevant costs. Basic suggestions work without this switch. The extension checks catalog ownership on session, refresh and turn events and hides model suggestions while that check is pending or if the keys differ. Typing does not resolve a credential, fetch a roster or suggest private job handles. Large OMP pastes can appear as `local://` references; command presentation does not open or upload them.

Opening a usage report, running doctor or using a menu does not pin a stored login as the key that served a chat. Provider-key lookups honor OMP’s disabled-provider list, time out and discard late results. An expired lookup does not authorize a gateway request. This does not change how OMP selects an account for actual inference.

`OMNIROUTE_SESSION_RECOVERY=true` records bounded, signed observations in OMP's session history, outside the prompt. `/omniroute requests recovery` shows last-known status, opaque tags, layout and budget evidence for this branch, gateway and credential. Keep the actual remote IDs elsewhere. A tag cannot fetch a result. Reopening never grants tool permissions, resumes polling, renews a lease, changes the launch routing policy or resubmits a job. `/clear` retires live operations without refunding observed spend. Inspection off or local no-log suppresses checkpoint capture. Existing checkpoints follow OMP's session retention.

### Manual remote compaction

`/omniroute context compact` uses OMP's native Responses history rewrite, not the separate `compaction_model` summarizer. Enable `OMNIROUTE_REMOTE_COMPACTION=true` and add `remote_compaction` to an [absolute, trusted exact-ID override](#exact-id-overrides) only after verifying the protocol end to end. For example, `{"openai/gpt-5.5":{"remote_compaction":"v1"}}` requires that exact, uniquely discovered direct Responses route with matching endpoint metadata and fixed pricing. A combo, stale catalog, active lease feature, privacy bypass, no-log or explicit compression setting prevents the operation.

- `v1` makes one approved POST to `/v1/responses/compact`. `v2` requires a verified `/v1/responses` route supporting streaming `compaction_trigger`. A Chat translator is not sufficient. There is no automatic protocol fallback or client retry.
- Compaction can transmit **conversation history, tool output and attachments** and cost money. Only approve material safe for that endpoint. The command refuses protected secret histories it can identify and unavailable privacy settings. It cannot substitute for OMP's private obfuscator or guarantee removal of arbitrary secrets. The gateway is asked not to log or use memory.
- OMP persists native replacement history, not a portable summary. Replay requires the same gateway, model, key and transcript owner. Do not plan on moving a compacted session between credentials or forks. Enabling this optional hook can prevent OMP from doing speculative background compaction. Ordinary `/compact` is not an authorization for the extension to run its remote operation.
- Where the host supports usage journaling, the compaction's native token counts are recorded without prompt or result text. Catalog prices are estimates unless the gateway reports a bill and reported-cost accounting is enabled.

### Semantic search and memory

These are separate workflows. Neither starts merely because the catalog lists embeddings.

**Temporary collection.** Enable `OMNIROUTE_RETRIEVAL=true`. Run `/omniroute memory index`, select an embedding ID, and paste a JSON array of up to 16 text strings (each at most 1,024 characters, 12 KiB total). Review the entire collection before sending. `/omniroute memory search` sends a separately approved embedding query and ranks matches locally. `memory reindex` replaces or re-embeds the collection after review; `memory forget` discards it. The index lasts up to 30 minutes and cannot be reused across a session, branch or credential change. No directories are scanned.

`/omniroute memory search local` filters the **full text** already in that collection using case-insensitive literal matching. Enter the term in the private main-terminal picker, not in the command; inline text is not accepted. Empty input lists numbered documents. Only the selected document opens in the private viewer. Searching does not send another embedding, reranking or inference request, fall back to semantic search, extend retention or expose the collection to Mnemopi, guests or the model. The picker closes when the collection expires or is retired. If a private picker is unavailable, the command does not show those texts in a shared or noninteractive surface.

With agent tools set to `approved`, `omniroute_semantic_search` can also return selected excerpts to the calling model. `omniroute_embed` returns a bounded vector, `omniroute_rerank` returns ranked positions, and `omniroute_compare_models` asks two or three exact chat models for independent replies with separate approvals, not a quality ranking. A model echo alone is not serving proof. `omniroute_health` reads scoped metadata without inference. Privacy headers are requests, not assurances about gateway or upstream retention.

`/omniroute memory multimodal models` lists multimodal embedding models reported by `GET /v1/multimodal-embeddings` (`OMNIROUTE_RETRIEVAL=true`). `/omniroute memory multimodal embed <model> [--image <file.png|.jpg|.webp>] -- <text>` sends one separately approved `POST /v1/multimodal-embeddings` request with inline text and/or a local still PNG, JPEG or WebP image (at most 8 MiB for the image, 16 MiB total inline input).

**Native Mnemopi.** `OMNIROUTE_MEMORY_SETUP=true` enables `/omniroute memory setup [reindex] [embedding-id]` where the required native settings interface is available. One confirmation sends a fixed synthetic dimension probe through the active key. A second publishes a private, non-secret launch overlay. It does not rewrite `config.yml`, copy a key, open an existing bank for writing or start another process. A fresh setup uses a separate store. `reindex` requires a reviewable primary bank, a changed model stamp and compatible index shape. Same-ID migrations cannot be verified; use a fresh store.

Review the exact `omp --profile … --cwd … --config …` command shown after saving. Launch only from the reviewed trusted workspace and shell, with a restricted embedding-only `OMNIROUTE_MNEMOPI_API_KEY` securely exported for that process. On opening the bank, native Mnemopi can **send stored memory text to rebuild vectors**, retry and follow redirects outside the extension's cost controls. Use a trusted, non-redirecting gateway. Automatic turn recall and retention are off in the overlay; explicit native memory tools can still send data. `/memory rebuild` is not the vector reindex command.

With the same opt-in, `/omniroute memory check` checks the effective native setup locally after launch — settings and overlay provenance, gateway/model and bank alignment, recall/retention policy, the expected credential reference, presence of dedicated and ambient embedding settings, and live read-only Mnemopi status via `ctx.memory.status()` (which returns `{ active: false }` without starting a worker if uninitialized). It does not print keys, paths, bank names or memory text, contact the gateway, embed or search, or write anything. A matching configuration does not prove a reviewed file, a valid key, usable dimensions or a successful embedding.

A blank query prefix does not clear `MNEMOPI_EMBEDDING_QUERY_PREFIX`. Ambient `MNEMOPI_EMBEDDING_MAX_INPUT_CHARS`, `MNEMOPI_EMBEDDING_BATCH_SIZE` and `MNEMOPI_DENSE_MIN_COSINE` can also affect later native operations. The check reports presence, not values. Setup refuses an active `--config` overlay: launch without it to prepare another one. Leave `OMNIROUTE_MEMORY_SETUP` enabled only if you also want the separate, consented setup probe available; the overlay does not set it. With the flag off, inspect settings in OMP (`/settings`) or deliberately request native `/memory` status.

### Native auth-gateway stdio

Trusted applications can launch `omp auth-gateway stdio` in an isolated profile with this extension installed. The child resolves its own credentials; do not pass a bearer in the input frames. This is an inference channel with spending authority, not a credential export or broker snapshot. For example, a single JSON line requesting embeddings is:

```json
{"id":"query","path":"/v1/embeddings","body":{"model":"omniroute/vendor/embedding-model","input":"Example text"}}
```

Replace the selector with one in that profile's catalog. Read the initial ready frame, then match replies by `id`. The host also handles chat, image, reranking, speech (base64 output), transcription (base64 JSON `input_audio`) and judgments. Judgment ingress uses the System One request shape on `/v1/systemone` or `/alpha/decisions`; the selected provider determines the upstream format. `/v1/decisions` is not the native stdio ingress. These are native transports, not interactive plugin tools: restrict who can launch this process.

### Subagent policies

A provider scope such as `omniroute/*` includes nested IDs like `omniroute/cx/gpt-6.1-sol`. Scope membership and role selection are different: a wildcard in a role does not prove OMP selected any particular model. A later exact fallback can still resolve. Use exact IDs for automatic routing pools; the extension does not expand a wildcard into permission to use other models.

To inspect a role without changing it, use `/omniroute route subagents @task` or the read-only `omniroute_route` tool with `{"role":"task"}`. With no automatic pool for that role, the preview uses OMP’s local role resolver, including ordered fallbacks. Only a verified, available `omniroute` chat target from the current catalog is shown. A missing host resolver, another provider, an incompatible model or an unverified mapping does not expose the original setting. There is no model call, health check or role change.

A role’s `:high` suffix is a configured preference, not proof of runtime effort. OMP normally caps automatic child effort at the parent’s current effort, including the resolved level under `auto`. An `off` parent disables automatic child thinking. A child can use its lowest effort if that exceeds the ceiling. OMP also resolves model-specific aliases: DeepSeek V4 can serve `medium` as `high`. A user-tagged `^model:level` keeps its explicit effort. Manual changes can exceed the parent and task ceilings and survive task revival. Check the actual task result rather than inferring the dispatched effort from the preset preview.

When a configured target disappears or would send a different wire ID, non-strict policies can still choose another eligible member of the permitted pool. `strict` refuses the assignment instead. This applies whether or not the unavailable target carried an effort suffix.

`manual` leaves OMP selection alone. For automatic routing, use exact raw IDs from the same gateway, without `omniroute/`, effort suffixes or wildcards:

```dotenv
OMNIROUTE_ROUTING_POLICY=economy
OMNIROUTE_ROUTING_MODELS={"task":["vendor/primary","vendor/alternative"],"reviewer":["vendor/primary"]}
```

The role's existing expanded selectors must belong to that permitted pool. Explicit user selectors are never rewritten. Distinct effort choices on the same model remain in order. A suffix that names a literal gateway ID is not permission to substitute its apparent base model. `balanced` preserves configured order before permitted alternatives; `economy` compares known input and output rates; `performance` prefers measured median latency with at least three successful observations. `quota-aware` filters confirmed exhaustion, not raw account percentages. `context-aware` checks reported capacity against estimated parent occupancy, not a guarantee of child tokenization. `subscription-first` prefers the operator's explicit list. `strict` refuses unverified or unapproved role destinations rather than guessing. OMP still owns retries and selection; use gateway access controls for hard limits.

`/omniroute route subagents <role>` previews the calling session's windows. At spawn, a named agent's compaction setting can suppress a per-model extended window. The global Extended Context toggle still applies. `/omniroute requests performance` compares verified usable windows and excludes alternatives that would reduce capacity or cannot fit the estimated session.

If every eligible model is known to be too small for the parent, `context-aware` reports the mismatch. The spawn event does not say whether the child receives the conversation, so a fresh child can still start. If a child actually exceeds the gateway's limit, the gateway rejects it and OMP recovers normally. An unknown window is not proof of overflow.

### Usage and accounting

`OMNIROUTE_USAGE_SCOPE=request` selects OMP's provider-level request key for native aggregation, which need not be a particular chat's sticky key. Manual operations resolve their own session credential. `OMNIROUTE_USAGE_IDENTITY=true` uses a gateway-specific pseudonym only when authorized live self-status already returned a key ID. It does not enable live polling. With `OMNIROUTE_USAGE_SHARES=true`, read Spend first. Complete, comparable provider/model rows get share bars in the extension dashboard and recent informational `modelUsages` in native reports. The stock Google-only share chart is not an extension surface. Rolling spend is not a monthly quota, a remaining allowance or a reset time.

`/omniroute requests performance` uses recent inspected samples for this key. It includes valid unmarked output and cache-read counts as observations, not verified measurements. Estimated or unknown counts do not establish throughput or cache reads. A missing counter is not an explicit zero. [Context calibration](#exact-id-overrides) requires reported evidence for every contributing input counter.

Recommendations are observational, not model switches. The timeline distinguishes OMP fallback from upstream account retries. `OMNIROUTE_CACHE_WARMING=economical` can stop warming if the projected refresh plus prior spend is not below the probability-weighted cost of losing the cache, or if costs are unknown. It cannot force a warm request.

**Session budgets need request inspection.** With inspection on, the extension counts verified reported charges, including separately reported discarded attempts, for the current binding and key. Turning inspection off stops new charges from accumulating without clearing earlier observations. The total is process-local unless [session recovery](#session-recovery-and-receipts) is enabled and recording checkpoints.

`/omniroute usage guard` explains the current budget evidence for this key: observed session charges and the daily measurement, source and freshness. Daily spend comes from a current personal window or, separately, billed UTC day-to-date from a recent explicit spend read. A stored refresh does not renew or clear a still-valid live key-wide or model block it did not measure. Live evidence expires at its reset or the five-minute freshness ceiling, whichever comes first. `block` refuses new paid extension operations only on measured exhaustion. **Missing or unpriced use is not zero, but does not by itself block.** No funds are reserved, no new polling is enabled and existing jobs are not cancelled. This is not a gateway-wide limit for chat, native media or other providers; use server-side limits.

## Optional operations

These are extension commands, not new OMP model kinds. Enabling a command does not grant gateway permissions or automatically enable its agent tool. Run manual uploads, submissions and other actions requiring approval in the **idle main OMP terminal**. Review the data and cost description before confirming; submitted material can be stored and relayed to third parties. Never include secrets. An explicit command argument can remain in local history; use the input prompts for text.

Use a private working directory. Choose an explicit relative input file inside it, never a hidden file or link. Outputs use a new, plain filename in that directory and are published without replacing files. Use a filesystem supporting hard links. A canceled waiter, network error or failed save does **not** guarantee that remote work stopped. Avoid resubmitting an uncertain request. Chat controls and chat cost reports are not general policies for uploads, searches or other operations.

### Text preflight, web and classification

| Command | Data and result |
| --- | --- |
| `/omniroute context local [model]` | No network request. Inspect current occupancy, compaction threshold and reserve, a next-input estimate, the effective or projected OMP window and the last observed routed window. |
| `/omniroute context count [--model ID] [--reserve N] [--out count.json]` | **Local by default.** Enter text in the prompt to estimate it with OMP’s native tokenizer. No gateway request, upload, or automatic fallback. Saving a numeric report requires separate confirmation. |
| `/omniroute context count gateway [--model ID]` | The former Responses estimator. After confirmation, sends the supplied text to the configured gateway, not to the model provider. |
| `/omniroute context count messages [--model ID]` | The gateway may forward the supplied text to the model provider. This command and the following five require `OMNIROUTE_ONLINE_TOOLS=true`. |
| `/omniroute online fetch URL [--provider ID \| --model COMBO] [--format FORMAT] [--depth 0\|1\|2] [--wait-for-selector CSS] [--out FILE]` | Fetch a public URL. Defaults to automatic selection, `markdown`, and `--depth 0`. Pass `--provider` or `--model <combo>` (not both). A truncation warning means the gateway clipped the result, including any saved copy. |
| `/omniroute online map URL [--limit N] [--out links.txt]` | Request up to 1,000 links; the extension does not visit returned URLs. |
| `/omniroute online moderate [--model ID] [--out result.json]` | Check explicit text against the provider's supported categories. |
| `/omniroute online classify --labels A,B [--model ID] [--out result.json]` | Supply 2–20 distinct labels. Needs a working gateway and provider classification route. |
| `/omniroute online segment [--length 100-10000] [--out result.json] [-- text]` | Send explicit text to Jina through the gateway to count tokens. Add `--length` to request chunks. Requires permission for `jina-ai/segment`. |

A combo can serve a request with a smaller window than its declared context. If you supply `outputTokens` to `omniroute_preflight`, it warns when that output would not fit beside the estimated input on the last observed route. Replays do not establish a new routed window. The gateway can trim the output allowance; the next request can route differently. Preflight does not change OMP’s model limits.

For a single fetch, put flags after the public URL. The gateway's fetch providers differ from its search providers. An explicit provider request does not silently switch to another provider on failure.

```text
/omniroute online fetch https://example.com --provider deepseek-search
/omniroute online fetch https://example.com --provider jina-reader --out page.md
/omniroute online fetch https://example.com --format links --out links.txt
/omniroute online fetch https://example.com --format html --out page.txt
/omniroute online fetch https://example.com --model fetch-combo --format screenshot --depth 1 --wait-for-selector ".article" --out shot.png
```

Use `--model <combo>` to target a named gateway web-fetch combo instead of `--provider <id>` (never both), `--depth 0|1|2` (default `0`) to set extraction depth, and `--wait-for-selector <css>` (1–256 credential-free characters) to wait for a selector on providers that render pages. `markdown` accepts `.md` or `.txt`; `links` saves distinct public links to `.txt` without visiting them. DeepSeek Fetch (`deepseek-search`) and Epochal Fetch (`epochal-search`) support Markdown only. `html` previews source as text and saves only to `.txt` files. **Untrusted HTML can run scripts or contact other sites if rendered in a browser.** Inspect the file as text. OMP does not render or open the file. `screenshot` decodes inline PNG, JPEG or WebP data (up to 16 MiB) and saves `.png`, `.jpg`/`.jpeg` or `.webp`; if a provider returns only a remote `screenshot_url`, OMP never visits or downloads that URL (and withholds it from agent tool output).

Segmentation asks for approval before sending text; charges may apply. The report and approved agent tool return counts and lengths, not chunk contents. **A JSON export includes the requested chunk text.** This does not change how retrieval embeds documents.

`context local` and `omniroute_preflight` distinguish gateway declarations, mapped limits, OMP's fitted active window or another selectable model's projected window, and independent input/output ceilings. The last routed window is historical, not the next limit. Standard or extended context settings can change the effective window without changing the catalog. A fallback value is not a verified ceiling. Occupancy and local compaction savings are estimates for the current session, not metered input; an alternate model can tokenize differently. Model detail also shows available context promotion, compactor and native `snapcompactShape` evidence; these are not remote operations.

All three count modes accept the same model, reserve and output options. Choose a chat model from the current catalog. A literal gateway ID wins over a copied `omniroute/…` selector. Input headroom uses the active or projected window, bounded by verified limits. Without a matching host row it uses the verified standard window. Output reserve is subtracted from a known total context, not from an input-only cap. Use `--reserve` to try a different allowance. Only the supplied text counts, not chat history, system instructions, tools or images.

An unknown tokenizer uses OMP's default `o200k` family. Local counts can differ from the provider or fall back to a conservative estimate. If the host cannot supply the tokenizer, no text leaves OMP. Use `gateway` or `messages` explicitly if you want a remote count.

Token, moderation, classification and segmentation inputs can also follow `--` as literal text, up to 64 KiB. Use one space after `--` as the separator. Additional indentation, line breaks and trailing whitespace passed to the extension are part of the text. For fetch/map the full path and query leave OMP. Do not send signed or private URLs. Treat every result, including downloaded Markdown, as untrusted data rather than instructions.

### Documents, voices and audio

Enable `OMNIROUTE_MEDIA=true` for these commands. **No generation, translation or document upload runs just by enabling this flag.**

Choose **Speech voices** or run `/omniroute media voices` in the idle main terminal to browse a provider, pick a voice ID, or manage local favourites and speech defaults. Viewing saved preferences is local. Fetching a provider list does not generate speech. Setting a speech default requires a matching speech model in the current catalog; an unsupported selection does not request a voice list. Changes to saved IDs are reviewed separately.

| Command | Operation |
| --- | --- |
| `/omniroute media ocr models` | List supported OCR models and input formats. This is a compatibility list, not a permission check. |
| `/omniroute media ocr <provider/model\|combo/<name>> <input> <output.md\|.txt>` | Extract page text from one local file (or target a named OCR combo via `combo/<name>` or `--combo <name>`). PNG, JPEG, WebP, PDF, DOCX, PPTX and XLSX support varies by model. Mistral PDF requests can add `--pages 0,2-5` (zero-based). **The entire file is uploaded**, even for a page selection. |
| `/omniroute media upscale models` | List the gateway's supported inline upscalers, valid factors and prompt requirements. URL-only Firefly routes are not offered. |
| `/omniroute media upscale <provider/model> <input> <output.png\|.jpg\|.webp>` | Enlarge a local still image. Use the listed `--factor N`, `--creativity 0-100`, `--format png\|jpeg\|webp` and `-- guidance text` only where supported. |
| `/omniroute media translate [model\|combo/<name>\|--combo <name>]` | Choose OpenAI Whisper (`openai/whisper-1`), Groq Whisper (`groq/whisper-large-v3`), or a named combo and a local MP3, WAV, FLAC, Ogg or Opus file. The full audio is uploaded under a generic filename; English text is saved as `.txt`. |
| `/omniroute media voices [pick] [elevenlabs\|fishaudio [page]]` | Browse voice names and IDs without synthesis. `pick` selects the `voice_id` field for OMP's `media.speech.speak` (in `eval`) and inserts it into a supported composer, or displays it for copying. It does not send a message or change the default speech model. |
| `/omniroute media voices default` or `favourite` followed by the same provider and optional page | Save a confirmed provider voice for one matching speech model or keep a private favourite. `defaults` and `favourites` show saved IDs; `clear` removes a default and `remove` removes a favourite. Explicit speech voice arguments win. Choose only **shared, public voice IDs** as defaults: OMP can retain the selected model and its voice across key changes and outages. |
| `/omniroute media voices fishaudio <get\|create\|update\|delete> …` | Manage Fish Audio cloned voices via `/v1/providers/fishaudio/voices`: `get <voiceId>`, `create <title> --audio <file> [--description <text>] [--visibility private\|public] [--train-mode <mode>]`, `update <voiceId> [--title <text>] [--description <text>] [--visibility private\|public]`, or `delete <voiceId>` (idle main terminal confirmation required). |
| `/omniroute media music [model\|combo/<name>\|--combo <name>]` | Choose a compatible inline model (ElevenLabs, Vertex/Gemini Lyria, MiniMax including `-free`, Udio, Syntx/Suno) or named combo, enter a prompt and save its first inline MP3 or WAV result. MiniMax requests instrumental output. |
| `/omniroute media sound [model\|combo/<name>\|--combo <name>]` | Generate one sound effect (`eleven_text_to_sound_v2`, `eleven_text_to_sound_v3`, or a named combo) as MP3. |
| `/omniroute media elevenlabs <tts\|stt\|music> …` | Call native ElevenLabs proxy routes directly: `tts <voiceId> <output.mp3> [--model <id>] -- <text>` (`POST /v1/text-to-speech/<voiceId>`), `stt <input-audio> <output.txt> [--model <id>]` (`POST /v1/speech-to-text`, defaulting to `scribe_v1`), or `music <plan\|detailed\|stream\|detailed/stream> <output.json\|.mp3> -- <prompt>` (`POST /v1/music/<variant>`, unpacking `multipart/mixed` detailed MP3 results). |

OCR, translation, music, and sound commands accept stored combo names containing `/`, such as `combo/studio/voice` or `--combo studio/voice`. The corresponding native tools accept `combo/studio/voice` in the `model` field. The extension accepts names up to 128 characters, with no leading, trailing, or consecutive slashes.

For a slashed name, the extension checks the gateway's stored combo list for an exact match before asking for confirmation. If the name is absent or the list cannot be read, the extension does not send a media request. Plain combo names do not require a list request. On these routes, a stored combo whose name equals a `provider/model` ID runs in place of that model.

Omit file arguments to use the prompts. File inputs are capped at 16 MiB and individual providers may set lower limits. The extension checks file structure and reported format, not fidelity, safety of document content or media playability. Image and audio commands never follow returned URLs. A provider can charge even if it returns only a URL or an invalid file.

On newer gateways, an operator can enable `OMNIROUTE_ELEVENLABS_ACCOUNTING=1` **on the gateway**. In that mode a sound effect can count against the API key's budget without returning a USD amount to OMP. The extension does not turn `character-cost` into dollars. Use gateway usage reports to reconcile that spend.

### Persistent jobs

`OMNIROUTE_JOBS=true` enables `/omniroute jobs`. This uses gateway **background Responses**, not OMP's Persistent selector, and does not give the job your OMP tools, history or local files. Start with `/omniroute jobs start` or append the exact gateway model ID. Enter a prompt (up to 32 KiB) and confirm the route. A direct, eligible Codex app-server connection must offer Persistent effort; the public OpenAI Responses variant uses experimental 24-hour reasoning, a provider clock tool and response storage. Ordinary Codex OAuth, combo routes and effort aliases are not substitutes.

- Keep the response ID. In the idle main terminal, `/omniroute jobs` offers **Local receipts** first, then available actions. Use the input dialog for the original ID rather than putting it in command history. Opening the menu does not poll, submit or attach a job. Outside the interactive menu, the bare command still lists local receipts, not all remote work.
- `/omniroute jobs status <id>` checks once. `/omniroute jobs recover <id>` asks the gateway to confirm ownership by reading that ID, never by starting again.
- `/omniroute jobs steer <id>` sends a new instruction only to a live, eligible app-server turn. `/omniroute jobs cancel <id>` requests cancellation, not a refund. A disconnected turn can expose only stored metadata.
- `/omniroute jobs result <id> [answer.txt]` explicitly previews or saves assistant text. No-log keys, restarts or retention can make the output unrecoverable. Local no-log blocks start and steer. The profile tracks up to 100 credential-bound receipt digests, not raw response IDs, prompts or output. The extension ignores records older than 26 hours when reading the list and drops expired entries on the next successful rewrite. There is no timed deletion.

### Quota recovery

With `OMNIROUTE_JOBS=true`, run `/omniroute jobs recovery start <gateway-model-id>` in an idle main terminal outside plan mode. Enter the prompt in the dialog, **not** in the command. This sends one separately approved, non-streaming text request. It does not retry a previous OMP turn, upload conversation history, pass tools or attach a previous response ID.

**The gateway may retain the request and API key encrypted and retry later, incurring charges without another prompt.** The reviewed gateway requires encrypted storage, a logging-enabled key and an eligible quota failure. Local no-log blocks new recovery submissions. A normal answer can arrive immediately. A 202 response means the gateway accepted a ticket, not that inference succeeded. Keep the ticket ID from the private viewer. If the outcome is unclear, check with the gateway before resubmitting.

For status, watch, result or cancellation, **omit the ID to enter it in the terminal dialog** instead of saving it in slash-command history. The ID is not a model selector; a receipt fingerprint is not enough to retrieve a ticket.

| Command after `/omniroute jobs` | Effect |
| --- | --- |
| `recoveries` | Show this credential's local receipts, not an inventory of all gateway requests. |
| `recovery status [id]` | Read the current gateway state once. A completed lookup also transfers the answer; status does not display it. |
| `recovery watch [id]` | With `OMNIROUTE_BACKGROUND_JOBS=true`, use the existing [monitor delivery settings](#native-background-work-and-agent-hub). The monitor reports only status, not the answer. Native delivery can start a paid turn. |
| `recovery result [id]` | Confirm retrieval of the answer for private viewing. It is not added to model context. |
| `recovery cancel [id]` | Confirm a cancellation request. The gateway accepts pending or confirmation-required tickets only. This does not refund an earlier charge. |

Use a fixed, explicitly listed text Chat or Responses ID (not a combo, custom alias, fixed effort or Messages model). Input and private previews are each limited to 16,384 characters. Tracking is scoped to the original gateway, profile and credential. Local receipts use digests, not prompts, answers or raw ticket IDs. The reviewed gateway issues tickets with a 24-hour lifetime. Stopping a local monitor does not cancel remote execution. `jobs recover <id>` remains a separate command for Persistent Responses.

### File-backed batches

`OMNIROUTE_BATCHES=true` enables `/omniroute jobs batches submit work.jsonl`. Use UTF-8 JSON Lines (up to 16 MiB and 100,000 requests). Each nonempty line needs a distinct `custom_id`, `method: "POST"`, the same supported `/v1/…` URL and an object body with the **same exact discovered model**. The gateway can process and bill every line.

```json
{"custom_id":"example-1","method":"POST","url":"/v1/responses","body":{"model":"openai/example","input":"Summarize this sample."}}
```

Substitute a real model ID. The gateway's selected route must accept batch work. Responses, Chat Completions, Completions, embeddings, moderation, image and video generation are supported request families. One approval covers uploading this file **and** creating the batch. The completion window is `24h`; optional `--output-expires-after` takes 3,600–2,592,000 seconds from creation, which can expire before completion.

Open `/omniroute jobs batches` in the idle main terminal to choose a local receipt or review a new file submission. Use a verified receipt to select an existing batch rather than copying its ID. A pending upload has no confirmed batch ID and cannot be used as a batch receipt. Opening the menu or cancelling the picker does not contact the gateway.

`/omniroute jobs batches list` shows up to 100 local receipts. The menu uses only these receipts. You can also type an exact remote batch ID for `status`, `watch`, `cancel` or `result` without a local receipt. The gateway checks ownership; if a receipt exists for this key, its file and endpoint must still match. Use `status <id>` to check once, `cancel <id>` to request cancellation, or `result <id> results.jsonl` to save output. Add `--errors` for an error file. The profile stores the endpoint, file/batch IDs and a credential-bound proof, not the inputs or results.

**Recover an uploaded file without submitting it again.** After a restart, a receipt with no batch ID shows **creation unconfirmed**. It proves upload, not whether creation was attempted. Use the original file ID and endpoint:

```text
/omniroute jobs batches recover <file-id> <endpoint> [--limit <n>] [--after <batch-id>]
/omniroute jobs batches link <file-id> <endpoint> <batch-id>
```

`recover` reads one page for the active key and looks for exact file and endpoint matches to an owned pending receipt. No match on one page is not proof of absence, and one match is not proof of uniqueness across pages. Continue using the reported cursor or verify the exact ID with the gateway operator. `link` requires confirmation and re-checks fresh batch details, the pending receipt, exact file and endpoint, credential and scope before saving a local link. Neither command uploads, creates, cancels or retries remote work. If the result remains uncertain, check the gateway before considering another submission.

To find a lost batch or file, request one page of metadata for the active key. `remote` and `files` do not download content, save new receipts or submit work.

```text
/omniroute jobs batches remote [--limit <n>] [--after <id>]
/omniroute jobs batches files [--limit <n>] [--after <id>] [--purpose <p>]
```

Lists default to 20 rows (maximum 100). Continue with the displayed `--after` ID and the same filters. `tracked` means a matching local receipt exists, not that the batch is ready. A missing route on an older gateway may return 404.

To delete a remote resource and remove its matching local receipt, or sweep completed batches for the active key, use one of these commands:

```text
/omniroute jobs batches delete <batch-id>
/omniroute jobs batches delete-file <file-id>
/omniroute jobs batches delete-completed
```

Deletion requires separate confirmation in the idle main terminal outside plan mode. Only terminal batches can be deleted. The gateway may also remove their unshared input, output and error files. **Deleting a file directly can break active batches or remove their results.** `delete-completed` sweeps completed batches and unreferenced files owned by the active API key (`DELETE /v1/batches/delete-completed`) without touching active or pending batches; if the report indicates more remain, run `delete-completed` again (local receipts remain until inspected or removed). After an uncertain response, check the inventory before retrying.

### Exclusive session leases

`OMNIROUTE_LEASES=true` exposes `/omniroute route lease acquire` for the selected chat model. The gateway must grant `lease:exclusive` and explicitly allow suitable connections. This reserves capacity, unlike a sticky-session hint, and can involve a billable quota preflight. Use `/omniroute route lease status`, `renew` or `release`. There is no background renewal. Release before switching models or sessions. The reservation is private to this session and credential; the extension attempts release on orderly shutdown. After a reset, loss of ownership or an uncertain shutdown, the gateway's expiration policy applies.

### Video

Set `OMNIROUTE_VIDEO=true`. Generation, queue submission and [optional queue recovery](#queue-receipt-recovery) require **explicit confirmation in the interactive OMP TUI**. RPC, ACP, print and JSON modes are refused even if a client can prompt for approval, because it may not display the receipt. Before the first verified chat request, video uses OMP's provider-wide `omniroute` credential. If you rely on a session-pinned key, establish the intended primary session first.

Keep the same session, credential and working directory through confirmation and the final output checks. A switch or branch admitted during credential lookup or confirmation invalidates the pending approval immediately, even before the old session ID changes. Changing the transcript, verified provider session or working directory (`/move`) before submission also invalidates approval. Each paid submission requires the same enabled provider registration and effective key. Removing or replacing the provider invalidates consent even if the new registration uses the same key. After approval, switching and branching are blocked through the final checks and paid request. Keep the TUI open and copy the receipt. Closing the process or losing the connection can leave a paid request without a local receipt.

**Before paying:** run `/omniroute media video models` to inspect the video catalog and available options for your credential. A successful upstream job can still leave you without a file:

- Video JSON responses are capped at **64 MiB**. Base64 and JSON overhead leave **less than 48 MiB** for inline video. Binary downloads are capped at **64 MiB**.
- `generate` waits up to **10 minutes**. Each Fal submission or poll uses `OMNIROUTE_TIMEOUT_MS` (default **12 seconds**). Downloading and saving share a separate `OMNIROUTE_TIMEOUT_MS` deadline, not the generation timeout.
- Use a trusted, private working directory and a new filename matching the expected format. Timeouts, output limits and save errors do not cancel upstream charges.
- **A provider can return only an external URL even when `generate` asks for inline video.** The confirmation warns that you may still be charged. The extension refuses the URL without fetching it. Changing filenames cannot help and `poll` cannot recover a `generate` result. **Do not resubmit.** Keep any validated `request_id` shown and contact the gateway operator or provider.

Gemini Omni (`gemini/gemini-omni-*`) accepts `--duration` from 3 to 15 seconds (default 5), `--aspect-ratio` of `16:9` or `9:16`, and `--resolution` of `360p`, `720p`, `1080p` or `4k`. Use aspect ratio and resolution instead of `--size`. The gateway starts a background job and waits for an inline MP4 for 360 seconds by default, up to 600 seconds. Generation and billing can continue after a timeout or disconnect.

Cheaper Inference (`cheaperinference/` and `cinf/`) can wait 800 seconds or more and prefers a URL even when inline output was requested. MiniMax CN (`minimax-cn/`), Pixel Router (`pixelrouter/`), and ImagineArt (`imagineart/`) can also return only a download URL. The extension cannot retrieve a provider's external URL. A batch is not a recovery mechanism: the reviewed gateway can time out a batch item after 120 seconds without cancelling the generation. Use only the options listed for your exact model.

Use a **raw** video model ID, not an OMP chat selector. `/omniroute media video` and `/omniroute media video models` use the current discovery data. For Fal jobs, use a queue-capable endpoint; the gateway exposes `GET /v1/fal/models` when native Fal is enabled.

Search Fal separately before submitting a job. These foreground metadata reads need a Fal connection and an authorized gateway key, not a generation approval or an active catalog. Older gateways or those with native Fal disabled may return 404.

```text
/omniroute media video endpoints [--category <c>] [--limit <n>] [--cursor <c>] [query...]
/omniroute media video endpoint <endpoint_id>
```

Put flags before the query, or use `--` before a query starting with `--`. The extension requests 20 rows by default (maximum 50); repeat the same filters and limit with the displayed cursor for another page. Copy the exact qualified ID into `endpoint` to check transports and input field types. Only the first 20 safe names per group are shown, not schema examples or defaults. Check for `queue` before submitting; a listing does not guarantee access.

```text
/omniroute media video generate <model-id> <filename> [options] -- <prompt>
/omniroute media video queue <fal-endpoint> <prompt>
/omniroute media video queue <fal-endpoint> --input <relative.json>
/omniroute media video poll <job-id> <filename>
/omniroute media video watch <job-id>
/omniroute media video cancel <job-id>
```

`watch` monitors status only. To request remote cancellation, use `cancel` with the lowercase gateway queue UUID, not an upstream request ID, recovery handle or local monitor ID. Confirm in the idle main terminal outside plan mode. Cancellation is not a refund. Only a confirmed cancellation stops its matching local watch. If the request is pending or its outcome is unknown, check status before trying again.

The prompt-only `generate <model-id> <filename> <prompt>` form still works. Use only the selected model's supported `--size WxH`, `--duration seconds`, `--aspect-ratio W:H`, `--resolution 720p`, `--seed N` or `--negative-prompt "text"` options. Keep `--` before prompt text that could be mistaken for flags.

For structured Fal input choose a local flat JSON object up to 32 KiB with a `prompt`. Supported optional fields are `negative_prompt`, `duration`, `aspect_ratio`, `resolution`, `seed`, `generate_audio`, `sound`, `fps` and `num_frames`. Media references, nested objects and remote input URLs are not supported. The chosen endpoint must accept the fields; validating an input locally does not guarantee provider support.

- **Generate:** sends the model ID, prompt and `response_format: "b64_json"` to `POST /v1/videos/generations`. The filename is local, not part of the request. OmniRoute handles any upstream job polling within that request. This is not OMP's `openrouter-video` transport. **Do not resubmit** after a lost or unreadable response, timeout, server error or failed save. You may have been charged even if no file appeared. Changing the filename starts another potentially billable generation, not another download. Keep any request reference and contact the gateway operator or provider. `poll` cannot recover a `generate` result or resume a timed-out `generate`.
- **Queue:** sends the endpoint ID, `transport: "queue"` and the selected input to `POST /v1/fal/run`. A tracked job's receipt gives the gateway job `id` to poll, not the upstream `request_id`. This separate workflow requires `FAL_NATIVE_ENABLED` on the gateway and permission to use the Fal connection.
- **Poll:** checks `GET /v1/fal/jobs/<job-id>?result=true` once with the owning key. For a tracked pending job, repeat `poll` later with the same ID. If saving a completed job fails, correct the delivery problem and poll the same job with a new filename. `poll` does not submit another generation. A callback-only `generate` reference is not a Fal job ID.

**Fal budget denials:** for a new submission, the gateway's documented JSON error codes `budget_allowance_exceeded`, `budget_pool_exceeded` or `budget_unpriced_usage` on HTTP 400, and `budget_exceeded` on 429, indicate a budget refusal before dispatch. A refusal during recovery does **not** settle the original submission. The extension checks at most 8 KiB of an error envelope and never displays its raw message or uses it to authorize a retry.

**Uncertain Fal submission:** other HTTP 400 responses, HTTP 408, any 5xx, `SUBMISSION_UNKNOWN` or even HTTP 202 with a missing, invalid, truncated or timed-out receipt can follow a billable dispatch. `SUBMITTED` can mean tracking is missing; repeated polls may return HTTP 202 indefinitely. **Do not resubmit.** Repeating `queue` or `generate` can incur a second charge.

Keep any references shown and ask the gateway operator to reconcile the request and charges. The TUI shows a local summary, not the raw response payload. A valid Fal receipt's `id` identifies a gateway job; the `X-Request-ID` response header alone is only a **request reference**. The gateway can assign it before validating the prompt, even if it never creates a job. If the two IDs disagree, keep both with their labels rather than guessing which to poll. A missing receipt does not establish that the request was free.

#### Queue receipt recovery

**Recovery is a potentially billable POST, not a receipt lookup.** Use this option only after the operator confirms support for [owner-scoped Fal reservations](compatibility.md#optional-capability-contracts), forwarding of `Idempotency-Key`, and the exact Fal connection ID. Use the connection identifier, never a credential. Ordinary `queue` and `generate` requests cannot be recovered this way.

```text
/omniroute media video queue-recoverable <connection-id> <fal-endpoint> <prompt>
/omniroute media video recover <local-reference> <same-prompt>
/omniroute media video queue-recoverable <connection-id> <fal-endpoint> --input <relative.json>
/omniroute media video recover <local-reference> --input <relative.json>
```

Each new recoverable submission gets a fresh random key. If the TUI gives you a local recovery reference instead of a usable receipt, check with the operator first. The local reference is **not** a job ID. Stay in the same session with the same gateway credential and repeat the exact prompt or the same validated JSON input. JSON whitespace and property order do not change the input.

You can confirm recovery once, within **10 minutes**. This local limit is not a promise that the gateway still has the reservation. Only the 16 most recent pending references are held in memory; restarting OMP or reloading the extension loses them. The extension does not save the prompt or key to disk. Protect command history as you would for an ordinary queue request.

`recover` asks for fresh confirmation before sending the original queue request with the same connection and idempotency key. A missing or expired reservation, a proxy stripping the header or a gateway ignoring it can create a second job. Decline if you cannot accept another charge. There is no automatic retry. If a tracked receipt is available, use `poll` instead. If references conflict, stop and ask the operator to reconcile them.

#### Video output

For `generate` and `poll`, choose a **new, plain filename** in OMP's working directory, such as `clip.mp4` or `clip.webm`. The filename must end in `.mp4` or `.webm` and match the returned format. The command does not convert video. Paths, hidden names and reserved device names are rejected. If the output already exists, `generate` stops before sending the billable request. Saving never overwrites an existing file or symlink.

**Concurrent commands:** `generate` and `poll` reserve the resolved working directory plus filename before checking the destination and keep the reservation through confirmation, download and save. Competing commands in the same OMP runtime, even across registrations, cannot dispatch to that destination until the command finishes or is cancelled. This is not a filesystem lock. Another process can still create the destination; the final hard link then fails rather than overwriting it.

**Safe staging:** `generate` probes hard-link support before and after confirmation. It checks for an existing file or symlink again after the final credential lookup, before sending the paid request. These checks cannot guarantee the final save. `queue` has no output filename and does not run these checks. Saving a `generate` or `poll` result requires protected staging on the same filesystem as the output. A cleanup warning can accompany either a saved receipt or the original save error. Only a saved receipt confirms publication. Protect any leftover temporary data; do not repeat a paid request to fix cleanup.

- **Windows:** use a writable directory on the same volume and drive root as your user profile. The command checks the volume and tests links only inside private profile staging, not across into the workspace. Workspace permissions can still prevent publication.
- **POSIX:** the resolved working directory and its ancestors must belong to you or root. Group- or world-writable ancestors must have the sticky bit set. `generate` also refuses a group- or world-writable working directory without the sticky bit **before submission**, even if private temporary storage is available. In an eligible directory it tests a link from a private staging subdirectory into the actual output directory, not just within staging. A completed `poll` can still save in a nonsticky shared directory if protected temporary storage is available and the final hard link succeeds.

The command decodes inline video locally, either as raw base64 in `b64_json` or as a data URL (`data:video/mp4;base64,…` or `data:video/webm;base64,…`). For inline and downloaded files it checks bounded MP4 or WebM container structure, a video track and nonempty media data. It does not decode every frame, verify playback or guarantee support for every valid container variant.

**Reverse-proxy result routes:** downloads carry the bearer only to the configured gateway origin. With `OMNIROUTE_BASE_URL=https://gateway.example/proxy/v1`, forward the applicable GET routes below, preserving `Authorization` and the artifact query:

| Result | Accepted GET paths behind the proxy |
| --- | --- |
| Media | `/proxy/api/v1/media/<id>` or `/proxy/v1/media/<id>` (optionally ending in a matching `.mp4` or `.webm`) |
| Fal artifact | `/proxy/api/v1/fal/jobs/<job-id>?artifact=<artifact-id>` or `/proxy/v1/fal/jobs/<job-id>?artifact=<artifact-id>` |

The returned link may include or omit `/proxy`; the command applies it exactly once. For example, `/api/v1/media/clip.mp4` downloads from `https://gateway.example/proxy/api/v1/media/clip.mp4`, not `/proxy/v1/media/clip.mp4`. The polling route `/proxy/v1/fal/jobs/<job-id>?result=true` is **not** an artifact link. Redirects, extra query parameters and third-party URLs are refused. Even a completed Fal job can return only a signed CDN URL. Ask the gateway operator about delivery rather than forwarding the gateway bearer to the CDN or buying another generation.

## Catalog-to-OMP mapping

| Gateway field | OMP interpretation |
| --- | --- |
| `id` | Preserved unchanged. Blank IDs, IDs over 512 UTF-16 units and IDs with controls, Unicode formatting characters, unpaired surrogates or line/paragraph separators are rejected, not rewritten. Use `omniroute/` plus the complete ID, except for [audio twins](#audio-selectors). |
| `name` | Display only. Unsafe characters are removed from the first 240 UTF-16 units. An empty or blank result falls back to the gateway ID. |
| `type: "chat"`, `"text"` or `"completion"` | Chat kind; see [native chat protocols](#native-chat-protocols). |
| `type` absent | Bare legacy rows default to chat. A conversation endpoint such as `chat` or `responses` keeps a mixed row in chat. One unambiguous specialty in `supported_endpoints` (or `api_format` when the list is absent) maps `embeddings`, `rerank`, `images`/`images-generations`, `audio-speech` or `audio-transcriptions` to the corresponding native transport. Conflicting specialties are skipped, not sent to chat. |
| `type: "embedding"` | Embedding kind, `openai-embeddings` |
| `type: "image"` | Image kind, `openai-images`. Generation needs a text prompt: `text` plus `image` is supported, but image-only input is skipped. |
| `type: "audio"` with `subtype: "speech"` | Text-to-speech kind `tts`, `openai-speech` (`POST {base}/audio/speech`) |
| `type: "audio"` with `subtype: "transcription"` | Speech-to-text kind `stt`, `openai-transcriptions` (`POST {base}/audio/transcriptions`, multipart); a declared `audio` input modality does not reject the row |
| `type: "rerank"` | Rerank kind, `openrouter-rerank` (`POST {base}/rerank`, Cohere-shaped) |
| `audio` without a subtype | A sole speech or transcription endpoint selects that role. A single row listing both routes is ambiguous and skipped. An explicit subtype contradicting a single advertised direction is also skipped. Use an [exact-ID override](#exact-id-overrides) to choose a verified role. |
| Other types (`video`, `music`, `moderation`, `ocr`, `decisions`) or unsupported input-only modalities | Skipped rather than registered as chat. [Video commands and companion judges](#optional-judgments-web-search-and-video) are separate from the main model catalog. |
| `capabilities.reasoning`, `thinking`, `supportsThinking` | Reasoning capability; explicit false preserved |
| `capabilities.effort_tiers` or top-level `effort_tiers` | Selectable levels on adjustable reasoning rows: the advertised subset of `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. `none` is an off switch, not a selectable level. |
| `capabilities.tool_calling` | Explicit `supportsTools`; false can trigger the configured chat filter. Built-in `iask/question` and Coze CN bot routes do not accept caller-defined tools, even if the catalog suggests otherwise. |
| `capabilities.structured_output` | Chat-only `structuredOutput` evidence. A boolean is shown as reported; missing and malformed values stay unknown. It does not enable strict tools, force a response format or guarantee schema enforcement. |
| `input_modalities` | Supported `text`/`image` inputs; vision capability is a fallback |
| `context_length`, `max_input_tokens` | The smaller valid limit bounds the standard window. Raising `context_length` alone cannot bypass a lower input ceiling. |
| `context_window`, `max_context_window` | For chat models, `context_window` sets the standard window. OMP can select a larger `max_context_window` up to the gateway input cap. A matching parent alias can supply the pair when both fields are missing. |
| `max_output_tokens` | The catalog preserves the output allowance up to the largest verified tier. The selected input window bounds the request, and OMP can further reduce the allowance to fit the remaining space. |

**Thinking levels.** On adjustable OpenAI-style routes, Chat Completions uses `reasoning_effort` and Responses uses `reasoning.effort`. Thinking "Off" requests `none` if advertised, otherwise the lowest supported effort. Native Claude Messages uses Claude thinking controls instead. Missing, empty or unsupported effort lists do not create a dial, even for a native Claude model whose name OMP recognizes. A `none`-only list has no selectable level. Unsupported effort names and unknown fields remain in the raw metadata.

On an adjustable DeepSeek V4 route offering `low/high/max`, OMP resolves a `medium` request to `high` instead of `low`. An explicitly offered `medium` stays `medium`. For Gemini Helium, the gateway translates the advertised effort into a native thinking level. Check the actual request under `/omniroute requests` → **G**; it is not evidence of the downstream provider’s final choice.

**DeepSeek V4 Flash vision.** OMP can strip images despite a model's declared input. The extension lifts that restriction for official, non-custom `ds/deepseek-v4-flash` and `deepseek/deepseek-v4-flash` rows and their recognized generated effort variants only when the original gateway row confirms image support and the mapped input still includes images. A local vision override alone cannot grant this exception to a text-only or third-party route.

Check the **input** modalities of Command Code models, including `:free` variants. Image or video output alone does not mean the model can read a screenshot. OMP keeps evicted images out while the same model’s prompt prefix stays warm, even if a later turn has room for them. Snapcompact uses at most half the model's image budget for archive frames (at least one), leaving space for live images.

**Token limits.** `/omniroute model` shows the separate limits (`contextLength`, `maxInputTokens`, `maxOutputTokens`) and the mapped OMP values (`contextWindow`, `maxTokens`). For example, a 128,000-token context with a 96,000-token input ceiling and a 4,096-token output limit maps to `contextWindow: 96000` and `maxTokens: 4096`. If neither context nor input limit is valid, the window defaults to 8192 tokens. A missing or invalid output limit defaults to 2048 before clamping. These are placeholders, not model-specific guarantees.

If a chat model reports a 272,000-token standard window and an 872,000-token maximum, raising the gateway input cap to 872,000 leaves the standard window at 272,000. Use `/extended-context on` to select the larger window and `/context` to check the active budget. If the gateway still caps input at 272,000, the extension offers no larger window. An [exact-ID override](#exact-id-overrides) for `context_length` takes precedence over the reported standard window. An override cannot raise a lower gateway `max_input_tokens` value.

Some Codex rows report an input cap but no standard window. For recognized direct IDs, OMP's bundled Codex catalog can supply a smaller standard window. It cannot increase the gateway capacity. Custom routes, combos and ambiguous IDs do not inherit another provider's defaults. OMP can also opt a model into extended context when its `compaction.modelThresholds` token setting exceeds the standard window. Long-context prices and maximum output tokens remain separate from the input window.

A larger `models.yml` override changes OMP's local budget, not gateway capacity. `/omniroute context local` flags a mismatch. On an exact route with matching credentials, the extension clamps the request's context window and output cap to the verified gateway ceiling without refusing requests on local estimates. If the prompt exceeds the gateway's limit, the gateway rejects it and OMP handles promotion, compaction or fallback natively.

Image, embedding, speech, transcription and rerank models have their own roles or tools, not chat-picker entries. Speech, transcription and rerank rows always report text input and use placeholder limits without recording them in `defaultsUsed` or the fallback counts, because token limits do not apply to them.

### Audio selectors

For speech and image generation, enable `media.enabled` and make sure `eval` is active in the session. Check both with `/omniroute doctor`.

OMP `media.speech.speak` (in `eval`) reads `modelRoles.speech`; dictation reads `modelRoles.dictation`. Their defaults are provider-qualified local or xAI models. For a gateway ID listed in only one audio role, use `omniroute/<gateway-id>`, for example `speech: omniroute/gtts/default` if listed.

**OpenAI-backed routes:** check both roles, their fallbacks and exact-ID overrides against the [OpenAI retirement schedule](https://developers.openai.com/api/docs/deprecations). The listed `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` models retire January 6, 2027; `gpt-4o-mini-transcribe-2025-03-20` retires January 20; `whisper-1` and the other listed `gpt-4o` transcription models retire February 26. These are model retirements, not removal of the gateway's audio endpoints. Confirm the underlying provider with the operator, refresh discovery and select a supported replacement by its exact gateway ID. A cached listing does not prove availability.

**Transcription-only nodes:** a synced node can list a `speech` twin even when its `supported_endpoints` includes `audio-transcriptions` but neither `audio-speech` nor legacy `audio`. The extension skips that speech row and keeps the transcription selector. A `speech_formats` override alone does not change this. An explicit `{"api":"openai-speech"}` or `{"type":"audio","subtype":"speech"}` override selects speech **instead of** transcription for the entire ID. Use it only after verifying the route.

If **both** `speech` and `transcription` rows for the same ID survive filtering, OMP needs different provider names to select them independently. Only the colliding speech row moves to `omniroute-speech`. For example, if both rows are named `vendor/duplex`, merge these selectors into the [role configuration](#role-configuration):

```yaml
modelRoles:
  speech: omniroute-speech/vendor/duplex
  dictation: omniroute/vendor/duplex
```

Both send `vendor/duplex` unchanged. The companion comes from the main catalog, not another gateway endpoint. After a refresh adds or removes a collision, check the available speech selector with `omp models find omniroute --kind all --json`; `omp models omniroute` hides the companion. `/omniroute model vendor/duplex` shows the primary transcription mapping. `/omniroute model omniroute-speech/vendor/duplex` shows the speech mapping and effective `speechFormats`. A vanished companion never silently resolves to transcription. Filters and overrides still use the raw ID, so they cannot address the two rows independently.

If `/omniroute status` reports an `omniroute-speech` refresh failure, the primary catalog can still be current while the speech selector is missing or cached. Check for a competing `omniroute-speech` discovery entry in `models.yml`: its success does not confirm that the extension updated the speech rows. Retry `/omniroute status refresh` or **F5** and check the speech selector before using it.

**Speech formats and combos.** Discovered speech combos (`omniroute/combo/<name>`, or `omniroute-speech/combo/<name>` when paired with a transcription twin) can be assigned to `modelRoles.speech`, and media audio/OCR commands accept `combo/<name>` or `--combo <name>`. Fixed-codec routes constrain both the catalog and exact-ID overrides:

- `tts-ai/kokoro`, `tts-ai/piper`, `tts-ai/vits` and `tts-ai/melotts` support `mp3`, `wav` and `flac` through OMP. OGG is not an OMP codec. Only Kokoro defaults to `af_bella`; supply an explicit provider voice for the other three. OMP can time out after 60 seconds while the gateway waits up to five minutes. Check the job before repeating the request.
- `aws-polly/standard`, `aws-polly/neural`, `aws-polly/long-form` and `aws-polly/generative` support `mp3`, `pcm` and `opus`. A WAV request would return headerless PCM.
- `azure-speech/neural` and `inworld/inworld-tts-{2,1.5-mini}` support `mp3`, `wav`, `pcm` and `opus`; `cartesia/sonic-{2,3}` and `xiaomi-mimo`/`mimo` `mimo-v2.5-tts*` support `mp3` and `wav`. Nested gateway IDs such as Vercel's keep their full prefix.
- Ollama Phonon (`ollama-local/phonon`), recognized `google/gemini-*-tts` and `vertex/gemini-*-tts` speech routes (including `gemini-2.5-{flash,pro}-preview-tts`, `gemini-3.1-flash-tts-preview` and `gemini-3.8-flash{-lite,}-tts`), and registered custom `google` or `vertex` speech rows use `wav` or `pcm`.
- WAV-only routes include `flexai/Kokoro-82M` (`flexai`), `coqui/tts_models/en/ljspeech/tacotron2-DDC`, `nvidia/fastpitch`, `nvidia/tacotron2`, `tortoise/tortoise-v2` and registered custom `nvidia/*` speech rows.
- MP3-only routes include `hcnsec/stepaudio-2.5-tts` (and custom `hcnsec/*` speech rows), the four fixed deAPI routes (`deapi/Kokoro`, `deapi/Chatterbox`, `deapi/Qwen3_TTS_12Hz_1_7B_CustomVoice`, `deapi/Qwen3_TTS_12Hz_1_7B_VoiceDesign`), `uc/jade`, `hyperbolic/melo-tts`, `minimax/speech-2.8-{hd,turbo}`, `minimax-cn/speech-2.8-{hd,turbo}`, registered custom MiniMax and Hyperbolic speech rows, `gtts/default` and `qwen-cloud-token-plan/qwen-audio-3.0-tts-plus` (`qct/qwen-audio-3.0-tts-plus`).
- Owner-based fixed codec sets apply to any row whose `owned_by` matches its ID prefix for `speechify` (`mp3`, `wav`, `aac`, `pcm`), `lemonfox` (`mp3`, `opus`, `aac`, `flac`, `pcm`, `wav`), `unreal-speech` (`mp3`, `pcm`), `rime` (`mp3`, `wav`, `opus`, `pcm`), `typecast` (`mp3`, `wav`), `camb-ai` (`mp3`, `wav`, `flac`, `aac`, `pcm`), `smallest-ai` (`mp3`, `wav`, `pcm`) and `google-cloud-tts` (`mp3`, `opus`, `wav`, `pcm`).

Custom routes require `custom: true` and a matching `owned_by` and ID prefix; a name alone is not enough. On constrained routes, a `speech_formats` override can narrow the supported set. If none of its entries match, the fixed set applies. On other routes the override takes precedence but does **not** transcode audio; an incorrect override can leave the filename inconsistent with the bytes. OMP speech writes MP3 or WAV (switching when the requested format is unavailable) and names the output file using the returned audio container extension. An absent format list does not mean every format works.

### Other specialty models

Find rerank rows with `omp models omniroute --kind rerank`; use them through pi-ai's `rerank()` or `omp auth-gateway`, not as chat models.

**Images require inline results.** Configure the gateway to return `data[].b64_json` for every image. The extension uses OMP's OpenAI image client, but allows authenticated POSTs only to `images/generations` and `images/edits` under the configured API root. An edit returning HTTP 404 can fall back to the generations route with the input images. Redirects and secondary downloads are refused, including same-origin and signed URLs. The limit is **64 MiB per response** including JSON and base64 overhead, not 64 MiB per decoded image.

Request **1–10 output images** (default 1) for [generation](https://developers.openai.com/api/reference/resources/images/methods/generate) or [edits](https://developers.openai.com/api/reference/resources/images/methods/edit). If the gateway returns more images than requested, the extension rejects the batch before OMP resizes or saves it. This is independent of the chat input setting `OMNIROUTE_IMAGE_COUNT_BUDGET`. Disabling the attached provider stops pending image submissions, including credential retries and edit fallback.

A rejected result can still incur a charge. Check with the operator before repeating the request. Keep outbound network restrictions on the host: the policy applies to calls through the registered OmniRoute image hook, not to unrelated providers, direct SDK adapters or calls made after unloading the extension. Do not reuse a cached model from a different gateway.

### Advanced image editing

OpenRouter requires a reference image for `openrouter/krea/k3-edit`, `openrouter/recraft/remove-background` and `openrouter/recraft/recraft-v4-styles` (including `-pro`, `-vector` and `-pro-vector`). Use image editing, not prompt-only generation or a generation batch. An edit-only route does not fall back to generation after a 404. Models that explicitly list only text input can generate images but cannot edit them. An image-only row such as Remove Background cannot be selected through the text-based image catalog. A listing in the gateway alone does not authorize an upload.

Set `OMNIROUTE_IMAGE_EDIT=true` in trusted launch settings and restart from a clean shell. The separate `/omniroute media edit` command exposes gateway options that OMP's standard image request does not carry. Run it without arguments for help. Use the interactive TUI, a private writable directory, and a model listed by your gateway. Do not upload confidential images without authorization.

```text
/omniroute media edit openai/gpt-image-2 result.png --image source.png --mask mask.png --quality high -- Replace the sky with clouds
/omniroute media edit openai/gpt-image-2.6-sunburst result.webp --image "refs/first photo.jpg" --image refs/second.png --compression 85 -- Combine the two landscapes
/omniroute media edit agnes/agnes-image-2.5-flash relit.png --image source.png -- Relight as golden hour
/omniroute media edit leonardo/lucid-origin remix.png --image-ref leonardo:<token> -- Shift to twilight lighting
```

Use the raw `<provider>/<model>` gateway ID, an unused output filename in the working directory, one or more `--image` paths, then `--` and the edit instruction. Reference order matters. Use relative paths with `/`, quoting spaces. Supported edit families include built-in OpenAI GPT Image (`openai/gpt-image-1.5`, `gpt-image-1-mini`, `gpt-image-2`, `gpt-image-2.6-flare`, `gpt-image-2.6-sunburst`), Codex (`codex/*`, `cx/*`), Antigravity (`antigravity/*`, `ag/*`, `agy/*`), Agnes (`agnes/agnes-image-2.5-flash`; generation-only `agnes-image-2.0-flash` and `agnes-image-2.1-flash` stay excluded unless explicitly declaring edit endpoints), OpenRouter (for example `openrouter/krea/k3-edit`), LunaRoute (`lunaroute/*`, `lr/*`), Fal (`fal/*`, `fal-ai/*`), Leonardo (`leonardo/*`), Adobe Firefly (`adobe-firefly/*`, `firefly/*`), Syntx (`syntx/*`, `stx/*`), Muse Code (`muse-code/*`), and custom OpenAI-compatible image-edit nodes (`custom: true` or explicit `image-edits`/`images-edits` in `supported_endpoints`; built-in AI Studio rows stay excluded unless they explicitly declare `image-edits`/`images-edits`). The gateway formats `gemini-image` and `gemini-ai-image` are not OMP image APIs. Only use options the selected model and deployed gateway support.

| Option | Values |
| --- | --- |
| `--image` | 1–16 local PNG, JPEG or WebP references, at most 20 MiB each (lower per-provider reference and byte caps apply below); omit when using `--image-ref` |
| `--image-ref` | Leonardo (`leonardo/*`) only. Opaque `leonardo:…` handle returned by a prior Leonardo generation/edit; reuses the image on its original account without uploading local files (mutually exclusive with `--image` and `--mask`). |
| `--mask` | Built-in OpenAI GPT Image only. Use a PNG with alpha, at most 4 MiB, with the same dimensions as the first PNG reference. Other routes, including OpenRouter and `codex/gpt-6.1-sol-image`, can drop or reject masks. The extension refuses them before reading the files. |
| `--format` | `png`, `jpeg` or `webp`, matching the output filename (`.jpg` and `.jpeg` are JPEG; `codex/*` and `cx/*` require `png`) |
| `--quality` | `auto`, `low`, `medium`, `high` |
| `--compression` | 0–100, JPEG and WebP only (unsupported on `codex/*` and `cx/*`) |
| `--size` | `auto` or a supported `WIDTHxHEIGHT` |
| `--background` | `auto`, `opaque`, `transparent` (PNG or WebP output only) |
| `--input-fidelity` | `low` or `high` for GPT Image 1.5, `low` only for 1 Mini. Omit it for the 2 series and non-OpenAI providers. |

**Per-provider reference and byte limits:** OpenAI GPT Image accepts up to **16** references (32 MiB total input including mask); Antigravity (`antigravity/*`, `ag/*`, `agy/*`) accepts up to **14** references without `--mask`; legacy Fal FLUX.2 edit routes accept up to **10** references; Adobe Firefly (`adobe-firefly/*`, `firefly/*`) accepts up to **4** references; Agnes (`agnes/agnes-image-2.5-flash`) accepts up to **2** references without `--mask`; and OpenRouter (`openrouter/*`), Leonardo (`leonardo/*`), direct LunaRoute (`lunaroute/*`, `lr/*`), Syntx (`syntx/*`, `stx/*`), Muse Code (`muse-code/*`), and custom OpenAI-compatible edit nodes accept **1** reference image. Codex (`codex/*`, `cx/*`) enforces a **20 MiB total decoded reference-image byte limit** across references and PNG-only output.

Use the canonical working directory, not a symlink. Inputs must be ordinary files, not symlinks or hard links. On POSIX, use directories and files that are not group- or world-writable. Paths use ASCII letters, digits, spaces, `_`, `-` and internal dots. The output must not exist. Publication uses a hard link; Windows needs staging on the same volume as the profile. The command checks image container structure and dimensions, not decoded pixel validity. Export motion photos or multi-picture JPEGs as one still image; trailing media is rejected so it is not uploaded unintentionally.

Check the files, target and cost warning before confirming. The editor requires a successful in-process catalog read and an exact, non-stale OMP listing. An offline cache alone does not authorize an upload. A model, session, credential, input or destination change can invalidate consent. After upload, a refresh failure, last-good catalog or equivalent replacement row alone does not prevent saving the result. The model route, active provider, session, working directory and safe destination must still match.

References and mask share a 32 MiB input limit. Each image is bounded to 16 megapixels. The command makes a single authenticated `POST /v1/images/edits` with a five-minute deadline. It accepts one inline image, up to 32 MiB decoded. There is no secondary download, redirect, automatic retry or fallback to generation. A timeout or failed local save may follow an upstream charge: **do not resubmit without checking**. The chat privacy and reported-cost switches do not cover this upload.

### Inspecting catalog rows

The browser and `mapping.capabilitySupport` in the exact-model report distinguish native mappings from gateway advertisements. **Native mapped** is a local mapping, not proof of a successful request. **Gateway advertised only** means the row reports support without a corresponding active OMP mapping. **Override required** calls for trusted deployment evidence, while **Host supported if verified** means a configured override still lacks a required gate. **Unsupported** is different from **Not reported**. Tool support, vision, reasoning, structured output, audio and video can differ for the same model.

For **Vision**, details, comparisons and role validation use OMP's image-wire policy on the exact effective row. The row can advertise images while OMP omits them; “OMP would send” still leaves gateway acceptance untested. An unverified row is not a verified Vision alternative. A gateway vision-only override does not bypass the host's guard, and validation does not upload a probe. An explicit native role choice remains visible with its warning rather than being silently replaced.

For chat models, compare **Native tier toggle**, **Gateway tier evidence**, **Tier preference** and **Projected request tier**. The last request tier is shown only for the matching model. See [native speed controls](#native-speed-controls) to distinguish a preference or prediction from observed wire and reported response values.

**Video input evidence** means the catalog advertises a video input modality. By default it does not enable Chat `video_url` uploads from OMP; direct Chat Completions routes require `OMNIROUTE_MULTIMODAL=true` and an explicit `"verified_video_input": true` attestation in a trusted absolute override file before `"video"` is mapped onto `input`. Separately, verified native Responses routes show `video_read` for client-side frame and audio extraction.

A direct Gemini 1.x or 2.x row can advertise structured output even when the gateway omits the schema for requests that include tools. **Structured output caution** flags that combination in details and comparison. It does not mean a particular request lost its schema.

`/omniroute model <id-or-selector>` shows a known accepted or skipped row locally, without a gateway lookup. For a reserved name such as `query`, use `/omniroute model -- query`. After `--` the entire argument is the raw ID: `/omniroute model -- omniroute/query` is a different literal ID and does not strip `omniroute/`. For an ordinary token without `--`, an exact local ID takes precedence over interpreting it as a copied selector.

An intentional exact lookup absent from both accepted and skipped catalog rows can still issue one `GET /v1/models/{id}`. This may find a hidden row or a different capitalization; it never registers the model or refreshes discovery. Speech companions, unsafe path segments and the reserved `health` path are not looked up. If the lookup finds a visible model, try `/omniroute status refresh`. A gateway may not implement exact lookup.

Run `/omniroute model` with no argument to browse the last successful catalog. Use **/** to search, **G** for filters, **Enter** to inspect, **F** to toggle a favourite and **B** for favourites only. Press **C** on each of two rows, then **V** to compare. In a model's details, **H** explicitly requests health for the exact gateway ID. **S** offers a reviewed switch to an available chat model; ordinary selection remains native `/model` or temporary `/switch`. Inspection and comparison never change your model or roles.

When the current session estimate exceeds the destination's usable input, the switch review warns you. You can still switch. OMP may need to compact or reject the next request. If the estimate or destination window changes before confirmation, review the switch again.

In the local browser, search, comparison and pagination make **no gateway requests**. Favourites are stored as hashed selectors scoped to this profile and gateway. Clients without a custom view use `searchSelect` where supported, or a paged selector and search dialog. Outside an interactive client, supply the ID directly.

Search is case-insensitive. Combine words and filters with spaces; all must match. A word matches the model name, ID or full selector. Examples:

| Query | Results |
| --- | --- |
| `provider:cc family:sonnet tools:yes vision:yes` | Claude Code vision rows with explicit tool support |
| `kind:chat reasoning:high context:128k price:known` | Adjustable high effort, at least 128,000 verified standard context tokens and an estimated price |
| `extended:500k` | Models with a distinct extended window of at least 500,000 tokens, whether or not it is active |
| `effective:500k` | Models with at least 500,000 usable input tokens under current OMP settings |
| `structured:yes tools:yes` | Chat rows advertising structured output and tool support. `structured:no` requires explicit false; `structured:unknown` finds missing evidence. The native `omniroute_models` tool accepts `capability: "structured"` for the positive filter. |
| `status:rejected` | IDs excluded by discovery, without retaining rejected payloads |
| `kind:speech` or `kind:transcription` | Speech or dictation, including both sides of shared IDs |
| `change:added` or `change:changed` | Current entries from the most recent meaningful change, not every change since startup |

`provider:` matches the gateway prefix or owner. `family:` matches the ID or family field. `kind:` also accepts `embedding`, `image`, `tts`, `stt` and `rerank`. `tools:` accepts `yes`, `no` and `unknown`; `vision:` accepts `yes` and `no`. `price:` accepts `known`/`estimated`, `unknown` and `variable`. Use `context:1m` for a million tokens, `status:accepted` for mapped rows, or `change:any` for both additions and changes.

For chat rows, `reasoning` distinguishes gateway declarations from the mapped dial. `reasoning:yes` and `reasoning:no` filter mapped support, `reasoning:fixed` finds locked aliases (including `no-think/`), `reasoning:none` finds fixed-off selectors, and `reasoning:always` requires an explicit always-on declaration. An effort such as `reasoning:high` requires an adjustable level. An advertised `none` can map to a wire request without proving the provider honors it. MiniMax M3.1 Flash may have adaptive thinking and a low effort floor forced by `MINIMAX_M31_FORCE_ADAPTIVE_THINKING` on the gateway. Compare `/omniroute requests latest` with the [health sample](#doctor-and-health), not with an assumed server flag.

The last successful accepted rows and mapping metadata are kept in memory for `/omniroute model`. Rejected valid IDs retain rejection reasons, not their raw payloads. `/omniroute status` counts malformed rows/IDs, accepted-ID duplicates, include/exclude filtering, unsupported types/inputs, and explicit lack of required tools. Each skipped row counts under its first rejection; one ID can accumulate distinct reasons, including a discarded duplicate after an accepted row. Malformed IDs contribute only to counts.

Fallback context/output counts are grouped by chat, embedding, and image kind. They count use of the defaults, not input ceilings or output clamping. Inspect a model's `defaultsUsed`, then supply verified `context_length`, `max_input_tokens` or `max_output_tokens` through an [exact-ID override](#exact-id-overrides). OMP's public model schema cannot preserve arbitrary custom fields; these diagnostics are process-local, unavailable after restart until discovery succeeds, and retained on discovery failure.

### Gateway model queries

`/omniroute model query --vision --tools --context 128k --limit 5` sends one `POST /v1/models/query` with filters, not a prompt. Results keep the gateway's order and distinguish mapped, locally skipped, gateway-only and unverified rows. The private interactive picker opens local details only for a safely mapped exact row in the same current roster and credential scope. A cached, partial or otherwise unverified shortlist cannot open details; an ambiguous speech/transcription twin cannot be selected as an exact match. Opening a detail sends no second request, does not register a model and offers no switch. An unmarked reply does not prove freshness or completeness, and no match does not prove absence. Use `/omniroute status refresh` for full discovery.

The CLI also accepts `--capability`, `--kind`, `--q`, `--owned-by`, `--exclude`, `--min-context` and `--max-output`. The last two are lower bounds on the advertised context and maximum output respectively. Use comma-separated values for `--exclude` and `--capability`. Capabilities are `attachment`, `reasoning`, `structured_output`, `temperature`, `thinking`, `tool_calling` and `vision`. Gateway kinds are `chat`, `audio`, `embedding`, `image`, `moderation`, `music`, `rerank` and `video`. The default shortlist limit is 20; choose 1–100 with `--limit`. Avoid including secrets in filters or command history.

For an agent, use `omniroute_models` with an explicit `source: "gateway"`, for example `{"source":"gateway","capabilities":["vision","tool_calling"],"minContext":128000,"limit":5}`. The tool returns up to 25 locally mapped IDs from that shortlist. It accepts only `capabilities`, `kind`, `minContext`, `maxOutput` and `limit` in gateway mode. Use cached mode for free-text ID searches and pagination; gateway mode does not silently fall back to a cache search on error.

## Pricing and reported costs

`pricing.input`, `output`, `cached`, and `cache_creation` use USD per million tokens, matching OMP directly. When absent, OpenRouter-shaped `prompt`, `completion`, `input_cache_read`, and `input_cache_write` use USD per token and are multiplied by 1,000,000. Explicit zero is preserved.

- **Estimated:** usable input/output token rates, not a settled bill. Missing cache rates are recorded separately.
- **Unknown:** missing input/output pricing or credit metering, labeled `[price unknown]`.
- **Variable:** routing aliases/combinations, labeled `[price variable]`; a first-target price is not a fixed bill.
- **Reported:** an explicit USD amount for one attempt, including zero, from the signals below.

`auto/*`, `combo/*`, `owned_by: "combo"`, and explicit variable-pricing metadata identify variable routes. OmniRoute's bare `auto` row is covered by its `owned_by: "combo"` metadata. Other aliases need explicit metadata or `OMNIROUTE_VARIABLE_PRICE`; names alone are not reliable.

**Long-context estimates.** For estimated models, `/omniroute model` shows a valid `pricing.long_context` tier as `cost.longContext`. OMP compares the prompt size, including cache reads and writes, with `inputThreshold`. The tier applies **above** the threshold, or **at or above** it when `inclusive: true` maps to `inputThresholdInclusive: true`. Its rates apply to the whole request, not just the excess tokens. Omitted input and output rates inherit the corresponding flat rates after exact-ID overrides. With extended context off, OMP can cap the working context window at this pricing threshold. Pricing and compaction thresholds are separate.

**Cache rates.** For reads and writes separately, estimates use the active tier's explicit cache rate, then the explicit flat cache rate, then the effective input rate. Zero is an explicit price; a missing rate is not free. For example, at $4 per million input tokens with no cache rates, 200,000 uncached plus 100,000 cached input tokens cost an estimated $1.20 before output. Missing-rate diagnostics still identify the omitted fields.

The browser shows cache read and write rates for the long-context tier separately. If three comparable prompts on the same route exceed the local estimate by more than 5%, preflight also shows a cautious estimate. It warns if that estimate reaches the input or compaction threshold and shows both cost projections if it crosses a price boundary. The advisory does not change OMP's automatic compaction settings or reported charges.

**Credit metering.** Rows owned by `kiro` or `kr` (`owned_by`) are marked `[price unknown] [credit-metered]`. A nominal token price is not a tariff for a request billed in credits. Even a local rate or `estimated` override cannot turn these rows into token-priced models. `usage.provider_credits` records the measured quantity, not dollars. The extension never converts credits to USD or adds them to a reported cost.

Unknown and variable models use zero-valued numeric placeholders and no long-context tier. **Zero placeholders do not mean free.** OMP's native picker can show a free badge when it sees only those numbers. Check the `[price unknown]` or `[price variable]` label and use `/omniroute model` for the extension's pricing classification, including explicit zero rates.

### Reported chat costs

By default, inspection records reported costs without replacing OMP's estimates. Set `OMNIROUTE_REPORTED_COST=true` to apply the reported total independently to each attempt, even with inspection off. The extension uses the following precedence:

1. **Semantic cache hit with zero incremental cost.** `X-OmniRoute-Cache-Hit: true` or `X-OmniRoute-Cache: HIT` together with `X-OmniRoute-Response-Cost: 0` means this attempt cost $0. Inspection ignores the replayed call's original USD and `provider_credits` rather than showing a new debit. A hit flag alone, a zero header alone, and ordinary prompt-cache reads do not establish this.
2. **USD ticks.** `usage.cost_in_usd_ticks` divided by 10,000,000,000. For example, 25,000,000 ticks is $0.0025.
3. **USD.** `usage.cost` in dollars.

The two usage fields must be finite, nonnegative numbers. Inspection reads streamed Chat Completions, Responses and Claude Messages usage envelopes. A later valid value at the same priority wins, including zero. Without a recognized signal, the estimate or unknown placeholder remains. `X-OmniRoute-Cost-Saved` is the cost avoided, not a charge or a refund. It is recorded separately, including an explicit zero, and never changes OMP totals.

Inspection is on by default. Estimates use the dispatched model's prices, not a newer catalog entry with the same ID. Each dispatched retry starts a separate attempt. With reported-cost accounting off, inspection can observe internal replays locally but does not add synthetic entries to OMP's journal; genuine OMP discard callbacks still apply. With reported-cost accounting on, a reported discard is accounted separately even with inspection off. Older journals can differ; toggling inspection is not a pricing change. See [cache limitations](#cache-limitations-and-troubleshooting) for sessionless dispatch and upgrades.

For translated Claude usage in Chat Completions and Responses, inspection and discarded-attempt accounting count `cache_creation_tokens` and `cache_write_tokens` as the same writes, not two charges. The delivered Responses message also separates these writes from uncached input. `cache_creation_in_prompt: false` means the writes are additional to the prompt count. Otherwise writes are separated from the inclusive input count and priced once.

A valid `cache_creation` breakdown in usage or its token details splits those writes by lifetime. Estimates price one-hour writes at twice the input rate and five-minute or unattributed writes at the normal cache-write rate. An invalid or inconsistent breakdown does not change the aggregate write count or add charges. This lifetime adjustment applies to inspected estimates and discarded attempts without a reported price. It does not change the delivered reply's native flat write rate.

`/omniroute requests cache` shows one-hour tokens **within** total writes. With verified counters and known rates, compare the OMP write estimate with the same writes at the flat rate. Net savings use the OMP estimate. A mixed or partial lifetime breakdown does not give a single expiry. On the reviewed gateway, `OMNIROUTE_BILL_CACHE_WRITE_1H` is a **server setting**, off by default. When enabled, a configured `cache_creation_1h` price can override the native Claude 2× rate. The extension does not read this setting, assume a policy or replace a reported amount with either estimate.

**All chat requests through the extension's native provider hook reject redirects**, including Chat Completions, Responses and Claude Messages with inspection and all other controls off. The guard does not name the destination; the host may word the final failure differently. This guard does not cover transports that bypass the hook, including native specialty requests.

OMP’s outer dispatcher owns the provider concurrency permit and `beforeDispatch` check. The extension does not acquire them a second time. Bounded socket cleanup can outlive a completed logical request by up to 2.5 seconds; the permit does not strictly count still-draining sockets.

No extra billing request is made. OMP's cost buckets receive proportional shares of a positive estimate, scaled to the reported total. With no positive estimate, the total goes in the input bucket. This keeps sums consistent; the split is not a reported breakdown, and token counts do not change. Specialty requests are not intercepted. Use gateway/provider accounting for a complete bill.

**Live cost limit:** OMP journals discarded attempts separately, but its live `session.maxCost` gate can meter only the final stream result. A $0.004 discard and $0.001 replacement can record $0.005 while the live gate sees only $0.001 and allows another call under a $0.003 cap. The extension does not add the discard to the replacement a second time. Do not rely on the live gate as a hard spending limit.

## Exact-ID overrides

OMP accepts `*` in `providers.omniroute.modelOverrides` in `models.yml`. It applies matching entries in file order, then the exact ID. For example, `"cx/*"` can affect multiple Codex rows, and an exact entry can override just one field. Inspect the effective OMP row after upgrading. This does **not** expand `OMNIROUTE_OVERRIDES_FILE`, automatic routing pools or trusted per-model permissions.

Copy [overrides.example.json](../overrides.example.json), replacing its key with an exact ID already in the gateway catalog. For example, if the catalog contains `fixture-chat`, this overrides only that ID:

```json overrides
{
  "fixture-chat": {
    "api": "openai-completions",
    "context_length": 16384,
    "max_input_tokens": 12288,
    "max_output_tokens": 4096,
    "capabilities": {"tool_calling": true, "vision": false},
    "input_modalities": ["text"],
    "pricingStatus": "unknown"
  }
}
```

`fixture-chat` is a local-test ID, not a promised live model. Set the path, for example in Bash:

```bash
export OMNIROUTE_OVERRIDES_FILE="$HOME/omp-extensions/omniroute-overrides.json"
```

Ordinary relative paths resolve from OMP's working directory (and are refused altogether when OMP runs in `--untrusted-project` mode / `OMP_UNTRUSTED_PROJECT=1`). **Use a trusted absolute path** if any entry sets `tokenizer`, `prompt_cache`, `remote_compaction`, `server_compaction`, `snapcompact_shape`, `premium_multiplier`, `encrypted_reasoning_trace`, `signing_endpoint`, `prefer_websockets`, `side_turn_cache`, `omit_max_output_tokens`, `max_context_window`, `context_promotion_target` or `compaction_model`, or enables `verified_audio_input`, `verified_video_read` or `verified_video_input`. A relative path in those cases fails the entire refresh.

Allowed fields and constraints:

| Field | Accepted values |
| --- | --- |
| Object keys | Exact IDs, nonempty, at most 512 characters, no control characters |
| `name` | Nonblank string, at most 240 characters, no control characters |
| `type` | `chat`, `text`, `completion`, `embedding`, `image`, `audio`, `rerank`. `audio` requires a `subtype` or a matching audio `api`. |
| `subtype` | `speech` or `transcription`; requires `type: "audio"` or the matching audio `api` |
| `api` | `openai-completions`, `openai-responses`, `anthropic-messages`, `openai-embeddings`, `openai-images`, `openai-speech`, `openai-transcriptions`, `openrouter-rerank`. [Fixed effort aliases](#native-chat-protocols) keep Chat Completions. |
| `speech_formats` | Nonempty array of distinct values from `mp3`, `wav`, `pcm`, `opus`, `aac`, `flac`, subject to [fixed codec constraints](#audio-selectors). Use alone on an existing speech row or with a speech declaration. It does not turn a model into a speech model. |
| `context_length`, `max_input_tokens`, `max_output_tokens` | Positive safe integers |
| `image_count_budget` | Safe integer 1–2000; applied only to chat rows whose mapped input includes images. Read from the override, never from a same-named gateway field |
| `capabilities` | Boolean `reasoning`, `thinking`, `supportsThinking`, `vision`, `tool_calling`; `effort_tiers` is a unique array of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. It replaces the gateway's list wholesale, so keep `none` there to keep the thinking-off switch |
| `input_modalities` | Unique array containing only `text` and/or `image` |
| `max_context_window` | Verified larger context size within any reported input ceiling. OMP's extended-context setting decides whether to use it. |
| `context_promotion_target`, `compaction_model` | Exact `omniroute/<gateway-id>` chat selectors from this catalog. Promotion needs a larger compatible target; cycles are not activated. |
| `verified_audio_input`, `verified_video_read` | Explicit booleans attesting a tested direct Responses route. Neither flag alone grants support. |
| `verified_video_input` | Explicit boolean (`openai-completions` chat models only, requires a trusted absolute path); attests inline Chat `video_url` input under `OMNIROUTE_MULTIMODAL=true` on a fresh direct Chat Completions route advertising `video` in `input_modalities` |
| `tokenizer` | An OMP family such as `o200k`, `cl100k`, `claude-v5`, `claude-v5-sonnet`, `qwen3`, `glm5`, `kimi-k2` or `deepseek-v3`. Use only a verified local encoding. |
| `prompt_cache` | Object with optional `short` and `long` lifetimes in seconds, integers from 0 to 2,147,483. For example `{"short":300,"long":3600}` only on a route verified to support both. |
| `remote_compaction` | `v1` or `v2`, explicit attestation for [manual remote compaction](#manual-remote-compaction), not an automatic endpoint switch |
| `server_compaction` | Boolean (`anthropic-messages` chat models only, requires a trusted absolute path); `true` opts fresh, fixed-price direct Claude routes into OMP's native on-demand compaction. Enable only if the configured gateway endpoint supports the Anthropic compaction beta. |
| `snapcompact_shape` | Object `{"variant": "<shape>", "frameSize"?: <1-8192>}` (or `"frame_size"`, not both; chat models only, requires a trusted absolute path), for example `{"variant":"8x8u-bw","frameSize":768}` |
| `premium_multiplier` | Finite number `> 0` and `<= 1000` (chat models only, requires a trusted absolute path); overrides the gateway's `premium_multiplier` / `pricing.premium_multiplier` onto `premiumMultiplier` |
| `encrypted_reasoning_trace` | Boolean (non-`anthropic-messages` chat models only, requires a trusted absolute path); enables or disables `compat.encryptedReasoningTrace` (enabled by default on non-custom SubQ chat rows) |
| `signing_endpoint` | Boolean (`anthropic-messages` chat models only, requires a trusted absolute path); enables or disables `compat.signingEndpoint` for signed Anthropic thinking replay (enabled by default on reviewed direct Claude Messages routes) |
| `prefer_websockets` | Boolean (`openai-responses` chat models only, requires a trusted absolute path); sets `preferWebsockets` on that Responses model, overriding `OMNIROUTE_CODEX_WEBSOCKETS` (trusted absolute override files also declare OMP's `supports-websockets` capability rule; manual compaction stays on HTTP SSE, and WebSocket turns omit per-turn HTTP response headers) |
| `side_turn_cache` | `always`, `turn-end`, or `never` (chat models only, requires a trusted absolute path); forwarded as `sideTurnCache` so OMP can restrict or suppress forked automatic side turns on non-sticky, combo, or proxied routes |
| `omit_max_output_tokens` | Boolean (chat models only, requires a trusted absolute path); forwarded as `omitMaxOutputTokens` so OMP omits or retains the output-token cap override on proxies with unknown upstream caps |
| `pricing` | Finite nonnegative numbers for `input`, `output`, `cached`, `cache_creation`, in USD per million tokens |
| `pricingStatus` | `estimated`, `unknown`, `variable` |

For `tokenizer`, `prompt_cache`, `remote_compaction`, `server_compaction`, `snapcompact_shape`, `premium_multiplier`, `encrypted_reasoning_trace`, `signing_endpoint`, `prefer_websockets`, `side_turn_cache` and `omit_max_output_tokens`, use a chat model's raw ID without an `omniroute/` or `omniroute-speech/` prefix. Each slash-separated segment must start with an ASCII letter or digit and contain only letters, digits, dots, underscores or hyphens. If you specify `api`, use `anthropic-messages` for `prompt_cache`, `server_compaction` and `signing_endpoint`, use `openai-responses` for `remote_compaction` and `prefer_websockets`, and do not use `anthropic-messages` with `encrypted_reasoning_trace`.

The extension assigns native tokenizers to reviewed exact, unambiguous direct chat routes with fresh evidence (both estimated and unknown pricing; variable/router rows stay excluded). `glm/` and `zai/` are distinct routes. They can share a tokenizer without sharing ownership or inheriting one another's model metadata. OMP can still infer a tokenizer on other rows. With inspection enabled, three consecutive comparable main-turn estimates that undercount by more than 5% on the same confirmed, non-replayed route can produce extra headroom advice. Gateway estimates, unmarked or unknown prompt evidence, and cache replays do not establish a measurement. If verified route or comparable prompt evidence changes, the advice does not carry across the break. This does not change pricing or OMP's context limits.

Verified lifetime overrides apply to reviewed direct Anthropic Messages routes. The expanded widget and cache inspector estimate expiry from an observed cache read or write, not a gateway response-cache hit. `/omniroute requests cache` distinguishes estimated read/write economics from gateway-reported savings. A tier lifetime does not force a long cache write, prove cache affinity or make the relay eligible for OMP warming.

Select a model in `/omniroute model` and press **P** in Details to review and save a context policy in the active profile. A valid file maximum takes precedence over a saved maximum, then the discovered maximum. The extension checks these preferences against gateway limits on refresh. A lower cap can invalidate a saved preference. Clearing the preference restores the discovered tier unless a file override applies.

When the gateway returns a `last-good` catalog, a trusted file or a preference verified for this gateway and key can narrow the window. A stale response cannot grant a larger window or enable a new promotion or compaction target.

Confirm only destinations allowed to receive the conversation. A promotion target may need its extended tier to qualify. OMP checks the target's actual window at promotion time, controls compaction and fallback, and can restore cached metadata during outages. Check the refreshed model and your host's Auto-Promote Context setting.

Audio and video understanding also require `OMNIROUTE_MULTIMODAL=true` and fresh discovery. For native Responses audio and `video_read`, the row must preserve original gateway evidence (`api_format: "responses"`, `responses` endpoint and `audio` input), and native `video_read` additionally needs verified image, tool and video-read capability (OMP handles local frame and audio extraction). Direct Codex Responses routes (`codex/*`, `cx/*`, and bare Codex Responses rows with non-empty `owned_by`) are eligible when attested. Separately, direct Chat Completions routes advertising `video` in `input_modalities` can opt into inline `video_url` delivery with `verified_video_input: true`. Combos, `auto/*`, `no-think/*`, `codex-app-server` (`cxa/*`), rows without `owned_by`, and unverified translators are excluded. Confirm your deployment preserves each attachment type end to end before attesting it. A model name, audio output, or success with text alone is insufficient. `/omniroute doctor` reports the current declaration, not a live media probe.

An `api` alone selects its corresponding kind. For example, `{"api":"openai-speech","speech_formats":["wav"]}` declares a WAV speech route, `{"api":"openai-transcriptions"}` is equivalent to `{"type":"audio","subtype":"transcription"}`, and `{"api":"openrouter-rerank"}` selects `type: "rerank"`. If you supply multiple declarations, `type`, `subtype` and `api` must agree.

Use a regular JSON file of at most 256 KiB. On POSIX, named pipes (FIFOs) are rejected without waiting for a writer. Nonregular files, unknown fields, prototype keys, unsupported values and contradictory declarations fail the refresh, leaving the prior catalog under OMP's cache policy. Overrides cannot insert absent models, rename IDs, change destinations, set credentials/headers, or execute commands.

`/omniroute doctor` validates a configured file even when catalog access fails. Missing, unreadable, invalid, and oversized files produce actionable errors naming `OMNIROUTE_OVERRIDES_FILE`, without exposing local paths or invalid contents. Correct the file/path (relative paths use OMP's working directory), or unset the variable if overrides are no longer needed.

Override keys are audited against unique **raw catalog IDs before local filtering**. Status and the footer warn about unmatched keys; doctor exposes `overrides.matched` and `overrides.unmatched`, with an optional `suggestedId`. For example, an override key `omniroute/vendor/chat` suggests `vendor/chat` only when the former is absent and the latter exists. An exact raw ID beginning with `omniroute/` always wins. Keys are never rewritten, and missing models are never inserted. If catalog access fails, doctor reports file validity without claiming match counts.

Overrides apply before capability filtering. Explicit reasoning/vision overrides take priority over raw metadata. Native chat API overrides still use the wrapper if its features are enabled. `estimated` cannot turn missing input/output rates into known prices. Overrides are operator assertions, not proof the upstream supports the capability. Run `/omniroute status refresh` after editing; `/omniroute model` separates the original row from overrides.

## Usage dashboard

OMP's built-in `/usage` puts raw account warnings and stale readings near the start of Notes. “No quotas reported” does **not** mean upstream accounts have no limits or that the key is unlimited. Use `/omniroute usage` for individual windows.

A dollar amount marked **used** without a bar is recorded spend, not a balance. OMP can show current personal daily spend or a metered period when the gateway explicitly reports no cap. Those periods can overlap; do not add them. These rows have no percentage or reset and cannot block routing. To see a positive amount too small to show at OMP’s two-decimal precision, use `/omniroute usage json`.

Run `/omniroute usage` in the interactive terminal or Tern. Use **Left/Right** or **Tab/Shift+Tab** to switch tabs, **Up/Down** to select a row, **Enter** to inspect it and **Esc** to go back or close. **Page Up/Down** and **Home/End** navigate long lists. Inside terminal details these keys scroll the current row and its notes without selecting another row or reloading data. **R** refreshes the displayed report.

- **Overview** shows the most-used known window for each upstream provider. **Accounts** lists individual windows and distinguishes multiple connections to the same provider with numbers local to the snapshot. Read these as raw readings, not usable gateway capacity. Missing amounts stay unknown.
- In **Overview** or **Accounts**, press **F** on a row to isolate the windows for that exact account, even if two accounts share a provider name. **F** again shows all accounts with the same window selected. **Esc** backs out to the original row. **N** closes the dashboard and lets you [name an identifiable account locally](#local-usage-preferences). These actions use the open snapshot; they do not fetch quotas. Refreshing or leaving the tab clears the filter.
- **Budgets** separates key, scoped and metered counters. Inspect the limiting metric, source, measurement time and reset when available, including rolling-window caveats. Monthly and unclassified caps stay visible here even when the native footer cannot display them.
- **Spend** defaults to 30 days. Press **1**, **2**, **3** or **4** for 1, 7, 30 or 90 days. **B** returns to the breakdown, **D** shows daily totals and **M** shows daily totals by model. **G** switches the chart between tokens, billed cost and list price. In the model series press **F** to isolate the selected model or clear the filter. Dates are UTC; the first and last can be partial.
- **Pools** (**P**) closes the snapshot and asks which upstream provider to inspect, then asks for billing approval. There is no pool lookup while browsing other views.
- **Sessions** opens recent gateway sessions. **C** switches between the recent list and the [verified current session](#gateway-sessions-and-scoped-spend). **N** loads an older page, **B** a newer page, and **A** loads the selected session’s recent requests. Those are separate authenticated reads. **Enter** only expands the highlighted row locally. **Esc** cancels a pending page or activity read, backs out of details, or returns to the selected session. **R** reloads the latest page for this scope.
- **History** (**H**) charts observed windows, not interpolated usage or invoices. **Resets** (**T**) orders upcoming windows and distinguishes sliding and rolling events from fixed resets.
- The Spend view's cache information covers only retained inspected requests in the current OMP conversation (up to 50), not the selected gateway date range. Reported savings are not refunds.

Overview, Accounts and Budgets share one snapshot per open dashboard. A refresh of any of those tabs replaces that snapshot. Spend and Sessions load separately on first use, including when opened directly via `/omniroute usage spend` and `/omniroute usage sessions`. Switching back reuses a loaded report until you refresh or close. A missing permission on one source does not prevent opening the other tabs. [Live quota refresh](#usage-permission-and-reverse-proxies) is off by default and can incur charges when enabled.

For JSON even in the interactive UI, use `/omniroute usage json`, an explicit spend range such as `/omniroute usage spend 30d`, or a session query such as `/omniroute usage sessions --limit 20`. Hosts without custom views return the underlying JSON report instead of opening the dashboard.

### Local usage preferences

Choose **N Alias** on a stable account in the dashboard, or use `/omniroute usage alias` to choose from a fresh read of the stored snapshot. Enter a label (up to 32 letters, numbers, spaces or hyphens) or clear it. Use a non-sensitive nickname. The next dashboard shows the new label. Labels are local to the credential and gateway, not sent upstream or added to the normalized JSON. Anonymous snapshot-only rows can be inspected, but not named.

Set `OMNIROUTE_USAGE_HISTORY=true` to keep local observations of windows with stable identities. Normal OMP usage reads and manual checks feed the same History tab without extra polling. Each upstream account has its own series. **Personal key** shows recorded spend as a percentage of a positive daily, rolling five-hour or confirmed weekly cap. Values at or above the cap show 100%; a pricing block below the cap is not a 100% spend sample. Changing the cap separates the series. This is not billing history or a prediction of available headroom.

History is limited to 32 samples per window, 128 windows across credentials and 30 days. The extension keeps timestamps, fractions and sampling flags under keyed digests, not raw account IDs or dollar amounts. Unchanged polls of a personal counter or undated cache do not displace earlier changes. A dated upstream snapshot retains its measurement time, while an undated cache change records the time of the local check. A pricing block below a cap leaves earlier spend observations visible without creating a new one. Stale or unconfirmed readings can leave gaps.

Set `OMNIROUTE_QUOTA_ALERTS=true` for threshold-crossing notifications on observed upstream quotas, personal spend windows and the primary metered budget. `OMNIROUTE_QUOTA_WARNING_PERCENT` defaults to 80. A valid gateway warning threshold for the matching primary budget takes precedence there. An initial high reading is not a crossing. Repeat crossings of the same window are muted for five minutes without muting other windows. Neither alerts nor history initiates extra gateway polls.

**One-time live read:** `/omniroute usage live` asks for interactive billing approval each time. Before a primary chat establishes a wire session, the confirmation refers to the provider-wide credential. The approval expires after 60 seconds. This action does not change the launch setting. Subsequent normal refreshes follow the trusted launch policy. If you cannot accept upstream inference charges, decline.

## Usage permission and reverse proxies

By default, `/omniroute usage` and OMP's native usage polling query only legacy usage. It reads stored provider quota snapshots. A refusal or missing legacy route does **not** trigger a self-service status request. Doctor also skips `/v1/me/status`; `self-status: unavailable` means its permission is unknown, not denied. Sessions and range-based spend use separate routes and are unaffected.

**Opt in only if you accept possible inference charges.** Set `OMNIROUTE_LIVE_QUOTA_REFRESH=true` in trusted launch settings to allow `/v1/me/status` on explicit checks. This GET has no cache-only mode on the reviewed gateway. With shared-account access, a missing or stale snapshot can trigger an upstream quota check, including live inference. For example, the Anthropic API-key check sends a fixed `hi`, not your chat prompt. The separate `/omniroute usage live` action asks before making a one-time live check.

`/omniroute usage pools claude` requests a provider-specific allocation, not an account's raw consumption. Check your fair share, available borrowing, time restrictions, key expiry and per-model conditions before assuming a route is usable. This requires `self:usage` and the gateway's `QUOTA_SELF_PANEL` feature; shared readings can require further permissions. Pool reads are separately confirmed because they may refresh upstream quotas. No automatic retry or polling is needed to open the other tabs.

For a consent pool, open its details and copy the **Reference** (`qpr_…`), not the display number. In the idle main terminal outside plan mode, use:

```text
/omniroute usage pools lend <provider> <reference> <percent> [--until <ISO date-time>]
/omniroute usage pools withdraw <provider> <reference>
```

Lending 1–100% lets other keys in the pool borrow against your share. Use a future time with a zone, such as `2099-01-01T00:00:00Z`. Without an end time, consent lasts until withdrawal. Withdrawal sets 0% and does not require consent mode. Each confirmed change is saved and audited on the gateway. Refreshing the returned snapshot can trigger billable inference. A failed response can follow a successful write: read the pools again before retrying. The extension does not retry or block withdrawal on a local spending threshold.

**Native OMP policy:** with the live launch option, OMP can request provider usage on demand or after turns, not during ordinary idle polls or credential selection. The extension requests a five-minute refresh floor and failure backoff. If you do not accept post-turn charges, leave the launch option off and use a separately approved one-time check if needed.

Live usage consults two independent sources with the same effective key. Neither permission is required for inference. The OmniRoute `release/v3.8.57` source defines these access rules:

| GET | Key permission | What it can report |
| --- | --- | --- |
| `/api/usage/om-usage?format=json` (legacy) | `allowUsageCommand` | Personal spend windows. Shared provider snapshots additionally require `self:account-quota` or a management scope. |
| `/v1/me/status` (opt-in self-service) | `self:usage` | Budget-period spend, token totals, list price and key limits. Shared `accountQuotas` additionally require `self:account-quota` and are subject to provider sharing settings. |

A key with `self:usage` can get status even when legacy usage returns 403, and a legacy-only key can still get its snapshot. If one source fails, the report keeps the other source's usable data and notes the gap. If neither yields a usable report, check authentication (401), the relevant permission (403), endpoint availability or forwarding (404), and gateway errors. A valid empty snapshot means no usable data, **not zero usage**. Missing account snapshots can mean no permission or nothing to report. The extension never retries with a different key, grants access or requests management credentials.

For an API root ending in `/prefix/v1`, forward both `/prefix/v1/me/status` and the sibling `/prefix/api/usage/om-usage?format=json`. Inference, catalog and other `/v1/me/*` routes stay under `/prefix/v1/`. Preserve `Authorization`, query strings and SSE; do not redirect API traffic to a dashboard login. There is no separate usage origin. For [video delivery](#video), also forward the returned media and Fal artifact routes, including `/prefix/api/v1/media/<id>` and `/prefix/api/v1/fal/jobs/<job-id>?artifact=<artifact-id>` when used.

### Reading limits and resets

- **Personal spend** uses daily, weekly and rolling five-hour USD windows. If daily readings straddle a rollover, the later reset determines which whole window to use; yesterday's block does not carry into today's counters. Without a configured five-hour limit, OmniRoute skips that spend scan. A zero for this disabled window is unmeasured.
- **Rolling five-hour limit:** `/omniroute usage` shows when the **oldest charge expires**, not when the key unblocks. With a $5 cap, $1 spent at 09:00 and $5 at 10:00, the 14:00 expiry still leaves $5 blocking the key. Native usage retains the spend and limit status but does not offer that expiry to OMP's reset scheduler. Independent fixed reset times still apply.
- The native footer shows the most constrained eligible whole-key used fraction for each recognized class: **five hours**, **daily** and **seven days**. For example, a confirmed daily token cap at 95% used takes the daily slot ahead of a daily USD cap at 10% used. OMP shows the percentage and available reset, not the metric name; use **Budgets** to identify it. Units are not added together. Fixed periods use the reported start and end, not a guessed reset. Unconfirmed or expired readings, monthly and unclassified periods, shared accounts, model caps and metered-only budgets do not take these slots. Missing permission is not a zero balance.
- **Weekly enforcement** can differ from a connection-specific legacy measurement. When windows disagree, self-service supplies the spend, cap, block and reset together. A legacy cap that rounds to the same self-service value at six decimal places retains its extra precision. If self-service is skipped, denied or omits the weekly limit, the legacy weekly reading is informational only, not a native block or reset candidate. If the self-service week expires between probes, neither the expired reading nor a newer legacy reading establishes the current week's enforcement. Refresh usage after the reset.
- **Self-service budgets** can enforce daily, weekly and monthly caps at the same time. Read each against its own spend and reset. A matching budget and `usage.cost` summary count as one reading unless their reset times conflict. Different reset times mean separate readings, even for two weekly entries. With no active budget, monthly spend is not itself a cap. Token totals can include input, output, cache reads/writes and reasoning; list price is not an additional charge.
- **Budget rules** (`source: budget_rule`) separate personal allowances from shared group pools. `/omniroute usage json` shows sanitized labels and distinct opaque identifiers. A lifetime `total` does not reset. These are priced counters, not key-wide permission decisions: a rule can run in shadow mode, an eligible flat-rate route can still work, and a fail-closed unpriced request can block metered calls below the visible cap. Native OMP reports summarize these counters, never using them as reset candidates. They require the existing [self-status opt-in](#usage-permission-and-reverse-proxies).
- **Blocked allowance** takes precedence over arithmetic. For the primary metered budget, the matching enforcement row's `exceeded` flag takes precedence over `usage.cost` for both `true` and `false`. If the gateway flags a window as exceeded, it has no usable headroom even if measured spend is below the limit, for example when pricing fails or unpriced usage blocks the key. Conversely, a rounded USD or request counter can equal its cap while `exceeded: false`. The measured values remain visible, but remaining allowance is unknown rather than an inferred block. Fractions are bounded to 0–1; missing values remain unknown and zero limits are never divisors.
- **Expired readings:** a fixed window whose reset has passed by the time the checks finish is informational only, even if it expired before polling began. Its old counters cannot establish current headroom, exhaustion or a scheduled reset. Refresh usage for the new window.
- **Sliding minute quotas:** the reported time is a bucket edge, not an unblock deadline. The previous minute still contributes with decreasing weight. For example, 3,000 tokens in the previous bucket still count as 1,500 halfway through the next minute, above a 1,000 TPM limit. Native usage can show a key-wide minute limit but does not offer that edge to OMP's reset scheduler.

Use **`/omniroute usage` for detail**. It separates spend, budgets, token and request limits, scoped limits and shared accounts. A counter without a unit is not a percentage. If requests are unpriced, list price is a **partial subtotal**, even when it reads $0.

**Shared accounts:** a refreshed window can replace a cached reading. If the refresh omits another window on that account, treat its retained reading as unconfirmed, even if it shows exhaustion. An account marked stale can have no usable windows in the refresh; the warning still applies to cached readings. For the same window, a raw overage above 100% remains visible even when another source caps it at 100%. Raw snapshots do not account for gateway cutoff reserves.

**Native usage bars and reset scheduling** use actionable, capped key-wide limits. Uncapped accounting rollovers, shared accounts, provider/model limits and metered budgets are informational only, not native reset candidates. An exhausted metered budget can still block paid routes while an eligible flat-rate subscription remains usable. OMP can apply a longer exhausted key-wide window's later reset to shorter ones. For `/schedule <when> reset`, check the key-wide resets first; use an explicit time for a particular route.

Usage labels strip terminal controls and redact credential echoes before truncation. Opaque account and quota IDs distinguish raw identities even when labels look alike. Named identities survive response reordering; anonymous snapshots without a connection ID use position-dependent identifiers.

### Key-scoped spend

With no argument or a time range, `/omniroute usage spend` reads `GET /v1/me/usage?range=…` under the configured API root. This is a separate endpoint from `/v1/me/status`: it needs the `self:usage` scope **and** the `QUOTA_SELF_PANEL` feature flag. A 404 can mean an unsupported build or disabled flag; it does not establish that status is unavailable.

The report distinguishes billed cost (`costUsd`, potentially $0 for flat-rate subscriptions) from the same usage at list price (`listPriceUsd`). When the gateway supplies them, inspect daily trends, per-model series, request and token counts, success, latency, and first and last activity.

Provider, model, daily and daily-by-model lists have separate coverage. The extension shows up to 20 providers, 50 provider/model pairs and 91 UTC dates per series. When it omits rows, including unsafe or ambiguous labels, it flags the affected view as partial (`byProviderTruncated`, `byModelTruncated`, `dailyTruncated` or `dailyByModelTruncated` in JSON). Use the returned summary, not the sum of visible rows. Retention and unpriced requests can also limit that summary. Missing days are not evidence of zero spend.

The label always shows the requested period. If the gateway returns a conflicting or invalid range, the report warns that the totals may cover another period without displaying the unexpected value. An omitted range does not trigger this warning.

### Gateway sessions and scoped spend

Session and project reports use `GET /v1/me/sessions` (OmniRoute 3.8.54+, `self:usage`) rather than the key-wide spend endpoint. They do not need `allowUsageCommand` or `QUOTA_SELF_PANEL`. For `/omniroute usage sessions <id>`, use the gateway's session `id`, not an OMP conversation ID. `GET /v1/me/sessions/<id>` supplies recent request metadata such as cached tokens, latency and time to first token when available. The reviewed gateway returns up to 50 recent requests; these are not a complete billing history.

The [dashboard](#usage-dashboard) keeps one loaded page for each of Recent and Current, not a combined history of all pages. **N** and **B** are available when the gateway reports a complete page with a usable offset, limit and total. If a response overlaps, changes the total or cannot establish its position, keep the previous page and use **R** to restart. Scrolling locally, opening details with **Enter**, and returning from a request list do not query the gateway.

**A** reads only the selected gateway session. The view shows recent model, status, timing and token breakdowns, not prompts or individual prices. In Current, the detail must also match the active provider session tag. A changed credential closes the old view rather than mixing accounts. The gateway can return zero for a missing latency or time to first token; it does not prove instantaneous delivery.

```text
/omniroute usage sessions --limit 10 --offset 0 --sort cost --order desc
/omniroute usage sessions --project "Client App" --client omp --from 2026-12-01 --to 2026-12-07T23:59:59.999Z
/omniroute usage sessions current
/omniroute usage spend session
/omniroute usage spend project
/omniroute usage spend project "Client App"
```

To troubleshoot captured turns, use the following **only in a private OMP terminal**:

```text
/omniroute usage sessions messages <session-id|current> [--limit 1-100] [--cursor n] [--order asc|desc]
```

This is separate from metadata reports. It requires a persisted key with `self:usage`. `current` first looks up a unique session by its primary tag. After confirmation the viewer reads prompt and reply text from `GET /v1/me/sessions/{id}/messages`. The default is 50 turns, oldest first. Use arrows to scroll, **N** for the next page, **B** for a cached page and **Esc** to close. At ten pages, reopen with the suggested cursor. A page displays up to 256 KiB of turn text, at most 4,000 characters per field.

Gateway redaction is optional. Anyone who can see your screen can see the text. The extension keeps it only in the local viewer, not in notifications, receipts, model context or OMP history. Closing drops the cached pages. If capture is off, older turns can still be present. A 404 can mean this key does not own the session or the gateway lacks the route.

Use these flags on the **list** form of `/omniroute usage sessions`:

| Flag | Meaning |
| --- | --- |
| `--limit` | Rows per page, integer 1–100 (default 20) |
| `--offset` | Rows to skip, nonnegative integer (default 0) |
| `--sort` | `lastSeen` (default), `firstSeen`, `tokens`, `requests` or `cost` |
| `--order` | `asc` or `desc` (default) |
| `--project`, `--client` | Exact gateway project (up to 120 characters) or client (up to 40 characters), not a path. Quote names containing spaces. |
| `--from`, `--to` | Inclusive bounds on **last seen**. Use a date (UTC midnight) or an ISO timestamp with `Z` or an explicit offset. These select sessions, not individual requests within them. |

Each JSON list is one page. Keep filters and ordering fixed and increase `--offset` by the page size to continue. A changing roster can move rows between pages. The gateway receives filter values in the query string; use non-sensitive names, never credentials. Reports can include project and client names, gateway IDs, model names and usage for **other conversations sharing the key**.

`/omniroute usage sessions current` and `/omniroute usage spend session` use the **verified primary provider session's** opaque tag (`clientSessionId`) and its OMP-resolved credential. Side requests, including titles, task labels and advisor calls, can have their own IDs even without a parent ID. They do not replace the primary ID or its credential.

A new or resumed transcript alone does **not** establish the provider session. `/fresh` and `/clear` can rotate its ID without changing the transcript. Reopening the same file does not restore a verified ID. Wait for OMP to dispatch a **foreground OmniRoute chat request with the session's provider state map and main-loop request trace** before asking for current-session or inferred-project spend. This also works for opaque IDs such as `--provider-session-id lineage`; the ID need not be a UUID or match the transcript. Starting a turn, running `/btw`, sharing a map with an advisor or sharing an ID with a judge is not enough.

A verified `/tan` clone uses its own provider map and child attribution without taking over the parent's binding, even before the parent's first turn on resume. Immediately after `/fresh`, a traced clone with a separate map and a cache key matching its rotated parent ID can run when there is exactly one eligible reset parent. Ambiguous clones are refused. The child does not establish the parent's ID or credential pin: current-session reports still need the parent's next foreground request.

A warm `/tan` can run without a new catalog request. When it exits, the parent can keep its verified catalog and open new operations. A review that began before the handoff does **not** carry over, even if the same provider is back. If the catalog or credential no longer matches, run `/omniroute status refresh` before relying on model availability. After moving to another working directory, relaunch from the trusted destination if the old session binding is no longer valid.

After `/fresh`, a mapless `/handoff` can use the current provider ID from the active compaction to distinguish the parent from a retained task. This evidence lasts only for that compaction and does not establish the new primary ID or credential pin.

**Tagged coverage only:** even a complete `/omniroute usage spend session` result covers requests tagged for that provider session, not necessarily the full transcript. Requests made with all interception features off lack the extension's tag. Turning interception back on does not recover them.

`/omniroute usage spend project` infers a project from that exact session, not your working directory. The gateway must return one matching row, report `total: 1` and not report a nonzero offset. If it omits the total or the match is ambiguous, supply the project's non-sensitive name explicitly. A project name echoing a known key is not reused in a query URL.

**No exact scope, no totals.** If ownership is ambiguous across agents or registries, attribution is unavailable, the gateway ignores the scope filter or there is no exact match, current-session commands do not guess a session, reuse a previous ID or substitute a key-wide total or zero spend.

Scoped spend uses gateway session counters and request-time costs, not a `30d` range, a list-price estimate or a sum of recent request samples. Project spend reads at most 10 pages of 100 sessions in `firstSeen` ascending order. Lookups share the configured timeout and a 5 MiB response budget. Overlapping pages are deduplicated by gateway ID, but pagination is not an atomic snapshot. Treat incomplete coverage, missing counters or unpriced requests as partial data, not settled totals.

## Doctor and health

`/omniroute doctor` validates the configured endpoint and any local override file. Override-file errors do not suppress the network checks. Doctor sends GETs to the gateway, not a test prompt or management request. With [live quota refresh](#usage-permission-and-reverse-proxies) enabled, the gateway can nevertheless run billable upstream inference. For a fast reachability and auth check that avoids building the catalog or querying optional endpoints, run `/omniroute doctor probe` (`HEAD /v1/models`). When `OMNIROUTE_CODEX_WEBSOCKETS=true`, `/omniroute doctor` also includes a `codex-ws` check probing `GET /v1/ws?handshake=1`.

Use `/omniroute doctor share` before pasting a report into an issue. It runs the same checks and hides the configured gateway address and base path in both the panel and JSON. The report keeps the transport type, versions, counts, permissions, and warnings. Review the remaining details before posting.

In the main interactive terminal or Tern, **Checks** shows errors and warnings first. Use **Left/Right** or **Tab/Shift+Tab** to inspect **Catalog**, **Tools** and **Roles** when available. Use **Up/Down** to choose a row, **Enter** for the evidence and **Esc** to return or close. **J** closes the sheet and prints the full redacted JSON. Noninteractive clients continue to receive the JSON report directly. All views use one completed check; navigating or printing the snapshot does not contact the gateway again.

Starting a new doctor check cancels its predecessor, not independent usage or spend commands. A retired session's checks do not start further pages or optional probes. Cancellation cannot undo a request the gateway has already received.

`gateway` separates the reported deployment version from the catalog schema, freshness and completeness. `declaredTransports` counts distinct IDs for each recognized endpoint or API declaration; an ID can support several. Capability counts distinguish explicit yes, explicit no and unknown per usable row. `inferredChatRows` is separate from a declared protocol. `permissions` records the result of each read, not a list of grants. `bearer: mixed` means a protected read succeeded and another probe rejected the key. No inference route is verified by these checks.

`roles` compares the active selection, effective OmniRoute role selectors and local OMP candidates with the same catalog GET. Check `settings` first: `effective` means session-scoped settings were available, `registry` means only the registry's settings were visible, and `unavailable` is not an empty role assignment. On hosts with session presets, inspect the selected preset and any applied, cleared or shadowed edits. Resolution to another provider is reported without naming that provider's model. The role report does not change roles, refresh remote accounts or select a replacement; other doctor checks can query live usage when enabled.

- `cached-not-listed` means the host still knows a selector absent from this key's catalog response. `catalog-absence-unconfirmed` means that the response, its freshness or the separate judge catalog does not establish absence. `retired-claude-web` identifies a known [web-route change](#role-configuration), not all Claude providers.
- Check `discovery-rejected` reasons and `overrides.unmatched` before modifying filters. A mismatched kind, missing speech companion, unsupported tools or effort can make a listed model unsuitable for its role. Refresh and check the exact selector, including the provider prefix.
- Output is limited to 24 assignments, eight selectors per assignment and 24 unmatched override details. Omitted counts and unavailable evidence are not successful validations.

| GET | What it checks |
| --- | --- |
| `/v1/models?limit=500` | [Paged catalog](#environment), version header and override matches |
| `/v1/models/health` | Pause states and exact-ID coverage |
| `/v1/me/sessions` | Key-scoped session reporting, not whether this conversation was attributed |
| `/v1/me/usage?range=1d` | Key-wide spend; requires `self:usage` and `QUOTA_SELF_PANEL` |
| `/api/usage/om-usage?format=json` | Legacy usage (`allowUsageCommand`) |
| `/v1/me/status` | Self-service status (`self:usage`); skipped as unavailable unless `OMNIROUTE_LIVE_QUOTA_REFRESH=true` |

**Catalog access does not verify identity.** Models and health can be public. Doctor looks for recognizable key-scoped data, not merely HTTP 200, `allowed: true` or malformed usage fields. A session ID alone is not proof: the returned rows must agree with the page's `limit`, `offset` and `total`. An unverified identity does not establish that the key works or that it is invalid. The sessions check describes attribution based on current controls and interception readiness; it cannot prove the gateway recorded a turn.

For a 401 check the effective key and proxy forwarding; for a 403 check the endpoint's permission. A 404 can mean missing proxy routes, an unsupported gateway or a disabled feature. A 404 on `/v1/me/usage` appears as `self-usage: unavailable` in status. This is informational: it affects **range-based spend**, not session/project spend, self-service status or inference.

An absent `x-omniroute-version` produces an informational `ok` check with no `version` value. A present bounded semantic version is reported; malformed or empty values warn without echoing their contents. `X-Model-Catalog-Version`, such as `model-metadata-v1:static`, identifies the metadata schema, **not the deployed server release**.

Health states other than `ok` warn. Unknown states normalize to `unknown`; unsupported health endpoints and empty observations warn without invalidating a successful catalog read. `health.coverage` reports unique raw-catalog IDs (`catalog`), the exact-ID intersection (`matched`), catalog IDs without observations (`unobserved`), and health IDs outside that catalog (`healthOnly`). These counts are independent of local model filters; row totals/state counts can include duplicates.

Partial or disjoint coverage is informational: unobserved IDs are not evidence of unhealthy models. `ok` describes only the returned observations and means no pause observed by that instance, not guaranteed upstream availability; connection-level pauses may be absent.

For a known ID, use `/omniroute model --health <id>` or **H** in model details for a single explicit `GET /v1/models/health` when the active scope is verified. Ordinary known-row inspection has no health request. A health observation cannot restore a row removed or filtered in the meantime. The raw row is a bounded preview; `rawMetadataOmitted: true` indicates omitted content, not missing capabilities. Use mapped fields for limits and pricing. Health can be absent even when local mapping is available.

Look for the observation time and, for a cooling model, the suggested retry delay (`retry_after`) in **seconds**. The gateway rounds up to the next whole second, so a remaining delay of 6,001 ms appears as `retry_after: 7`. An absent delay is unknown, not an instruction to retry immediately. Health does not automatically change model selection or retry a turn.

The gateway can also report whether requests for `reasoning_effort=none` appeared to be honored (`none_honored`), with sample size (`none_sample_size`) and window in hours (`none_window_hours`). A negative result means reasoning was observed in the sample; a positive one is not a promise for the next request. Missing or insufficient evidence is **unknown**, not `false`. This is a gateway observation, not an inference test, a per-key guarantee or a change to the [thinking choices](#native-chat-protocols) OMP exposes.

## Inspector, alerts, and request controls

`/omniroute requests latest` shows the latest inspected chat request in the active OMP session. Switching sessions does not show the previous session's last request. For a longer view, `/omniroute requests` reads a **shared, in-memory history of up to 50 requests per model registry**, newest first. It is not a gateway report or a persistent audit log.

In the interactive inspector, use **Left/Right** to switch between Recent, Current and Failed, **Enter** for details and **S** for the selected scope's summary. Press **R** for routing, **G** for reasoning and **C** for caching. Gateway fallback attempts are shown only when explicitly reported, not inferred from differing model names. Reasoning tokens are a breakdown, not a charge to add to total tokens. Requested and reported service tiers remain separate.

**Gateway effort remap** in the reasoning panel shows what OmniRoute reports translating for a Claude target: `max → high`, `xhigh → high` or `minimal → none`. The original request remains visible separately. Only the final response's `X-OmniRoute-Effort-Applied` header supplies this evidence; its absence does not prove that the provider honored the requested effort. This is not a session setting or a change to the model's supported effort levels.

**Error · in-stream (HTTP 200)** means the connection opened successfully but the final attempt carried an error frame and OMP ended the turn as an error. The inspector keeps the actual HTTP status and, when recognized, a public error code. It does not copy error messages or infer codes from prose. An aborted turn, a successful replacement attempt or an error frame drained after success does not get this label.

When a gateway reports `X-OmniRoute-Dropped-Fields`, routing and reasoning details show recognized field **names** from the translated upstream request. The gateway may, for example, have removed `reasoning_effort`. The extension shows no values and counts unrecognized names as withheld. An absent header is not proof that nothing was removed: a streaming keepalive or an intermediary can hide it. After a retry, the displayed fields describe only the final response.

**Prompt compacted** means the final response carried `X-OmniRoute-Prompt-Compacted: true`. ChatGPT Web can trim or omit messages independently of the compression setting. This does not rewrite your OMP history. The inspector preserves this evidence in `promptCompacted` and excludes those requests from prompt calibration. A missing marker proves nothing: streaming keepalives may already have sent the headers. Cached markers describe the old response, not a new trim.

Use `/omniroute setup controls compression <value>` or set `OMNIROUTE_COMPRESSION` in your trusted launch environment. `inherit` leaves any caller header intact. `safe` asks for non-lossy handling without enabling an engine. `allow-lossy` permits the gateway’s lossy plan. An explicit engine, even `engine:lite`, also permits lossy changes to tool results and conversation history. New lossy choices require confirmation in the main terminal; trusted launch settings apply without a prompt.

The supported engine IDs are `session-dedup`, `ccr`, `lite`, `rtk`, `codex-responses`, `headroom`, `relevance`, `caveman`, `aggressive`, `llmlingua`, `lean-ctx`, `ultra` and `omniglyph`. Named profiles are not supported. The gateway can ignore an override, apply exclusions or choose a different mode. Compare **Compression requested** with **Compression reported** in Caching. A `request-header` source can echo the requested mode without applying it. Missing evidence is not proof that compression was off.

Usage can arrive in pieces. Later counters replace only the fields supplied, including explicit zeroes. Input, output, cache reads and cache writes can independently be **reported**, **estimated**, **unknown** or **unmarked**. A reported zero is distinct from an unknown placeholder. Older unmarked counters are observations, not certified measurements; a gateway estimate is not a tokenizer measurement. A cache-write lifetime breakdown partitions writes already counted. Evidence is attempt-scoped, and a valid USD amount is independent of whether the token counts were estimated.

`/omniroute setup widget` opens a layout chooser in the idle main terminal. Cancel to keep the current layout. The widget appears above the main editor when an omniroute model is selected and inspection is on. `compact` is one line; `standard` adds costs, timing and context; `expanded` adds route, cache, fallback and available quota meters. Append a layout directly, use `off` to hide it or `on` to show the selected layout. These are passive observations, not new gateway polling. `OMNIROUTE_STATUS_WIDGET=true` enables it at startup. Quota alerts can be enabled independently.

| Command | Selection |
| --- | --- |
| `/omniroute requests` | Interactive request inspector; without a custom view, most recent 10 across the registry as JSON |
| `/omniroute requests json` | Most recent 10 as JSON even in an interactive session |
| `/omniroute requests last N` | Most recent `N` across the registry, integer 1–50 |
| `/omniroute requests failed` | Retained errors, aborted requests and HTTP statuses of 400 or higher across the registry |
| `/omniroute requests current` | Retained requests owned by the current conversation, including side requests that used a different wire tag |
| `/omniroute requests summary` | Aggregate evidence for the last 50 inspected requests across the registry |
| `/omniroute requests summary current` | Restrict that same retained window to this conversation |

The summary separates reported USD, estimates and unknown costs for delivered and failed final attempts. Discards are independent, not a surcharge on the replacement. Missing observations are not zeros. Gateway semantic cache hits and misses are different from prompt-cache read/write token counts, and reported savings are not a refund. Partial history cannot establish a complete session bill.

A generic `MISS` or `cache-hit: false` can be emitted even when lookup was skipped. Check request eligibility and explicit bypass evidence. A zero streaming cost header alone is provisional, not a final $0 charge. The widget reports a rolling window within the registry's last 50 requests, not lifetime spend. With inspection enabled, available routing details include the reported attempt and fallback evidence, prepared versus transmitted reasoning, compression, context and semantic-cache signals. A verified served model can inform native attribution without changing the requested selector.

`/omniroute route` queries recent key-scoped routing events; they are temporary and may not match a local request exactly. `/omniroute route auto/best-coding` requests candidates for that channel. `/omniroute route combos` lists visible combinations; supply a name to inspect one. A candidate that is eligible now is not a promise of future selection or price. None of these reports changes routing, invokes a model to test reachability or establishes a billing ledger.

`/omniroute route reset <provider> [--connection <id>] [--model <id>]` clears circuit-breaker and model lockout state on the gateway for one provider. Add `--connection` to limit the reset to one connection. Add `--model` to clear model lockouts for that model without resetting circuit breakers. The extension refuses a reset without a provider.

Reset requires `OMNIROUTE_MANAGEMENT_API=true`, a management-scoped API key, and confirmation in the idle main OMP terminal outside plan mode. The current catalog response for that key must advertise a stable OmniRoute version of 3.8.58 or newer via `X-OmniRoute-Version`. Older builds can ignore the requested scope and reset every breaker and lockout. If the deployment version is missing, unrecognized, or too old, the extension refuses the reset without sending a request.

A combination may advertise images or native tools that a visible member explicitly does not support. Check the warning in the combination details before relying on that capability. Hidden or unresolved members are not proof of a conflict. The report never changes the route or disables the model.

For example, Mistral Vibe over ACP relays text only. Newer gateways can mark both `mvibe/` and `mistral-vibe/` rows as text-only when any active connection uses ACP. `OMNIROUTE_REQUIRE_TOOLS=true` (the default) hides chat rows explicitly marked as lacking native tools. Set it to `false` to include those rows; this does not enable images or native tools on the upstream connection.

When OMP reports them, `providerLatches` identifies changes that can affect subsequent requests, such as a strict-tools fallback, disabled cache controls or an image-size limit. These events can explain a changed prompt prefix; they do not prove a miss. `requestedReasoning` describes recognized effort or mode fields in the outgoing JSON, not a server-side verdict. If the serialized body is not a string or exceeds 32 Ki UTF-16 code units, `preparedReasoning` can instead record the SDK's prepared settings. They may differ from what was sent. No request body is retained.

Inspection records metadata such as agent kind, opaque session tag, model and routing identifiers, request ID, status, outcome, timing, tokens and cost provenance. It does not collect prompts, completions, tool arguments, raw OMP session IDs, API keys, cookies or arbitrary headers as history fields. Known environment and effective key echoes are redacted before shortening gateway labels, including streamed identifiers and allowed rate-limit headers. Only `/omniroute requests latest` includes the forwarded rate-limit header map. Shared history retains recognized Codex upstream quota evidence derived from those headers, including the active limit, used percentages and reason for reaching a limit. Other sessions sharing the registry can see these values.

**Metadata can still identify activity.** Redaction is not a general secret scanner. Other sessions sharing the registry can see retained metadata, and stable tags allow correlation. `/omniroute setup controls inspect off` stops new inspection, not access to previously captured records. It does not erase gateway logs or disable attribution when other interception features are on.

`elapsedMs` covers the request. `ttftMs` measures time from request start to the first delivered nonempty text, thinking or tool-call delta, including prior waits. Headers, keepalives, empty deltas and discarded responses are not first tokens. Without a matching delta, the inspector can use OMP's reported time to first token; missing timing is not zero.

`retries` summarizes OMP retry notifications, including HTTP retries that may not be billed. `count` counts notifications, `delayMs` sums scheduled waits (not measured sleep), and `reasons` groups HTTP statuses and categories such as timeout or overload, not raw error text. This is not a count of all gateway failovers. Do not add `discardedAttempts` to the retry count; the two can describe the same retry.

Compare `estimatedUsd` (when known, before adjustment), `reportedUsd` and `reportedCostSource` (`usage.cost_in_usd_ticks`, `usage.cost` or `cache-hit`) with `ompTotalUsd` (the amount OMP receives). `providerCredits` records credit units; `costSavedUsd` records avoided USD. Neither is added to the charge. See [reported chat costs](#reported-chat-costs) for precedence.

When OMP discards an attempt and retries, `discardedAttempts` records the count, reasons (`empty-completion`, `provider-error`, `other`), observed tokens and known USD. With reported-cost accounting on, even a billed **zero-token** completion can have a charge. A $0.004 discard and $0.001 reply mean $0.005 observed but only $0.001 delivered to OMP for the reply. If any discard lacks a price, including when **every** discard is unpriced, the inspector, `usage guard` and `usage reconcile` show missing amounts rather than a complete total. A zero-incremental hit does not erase preceding charges. Old summary-only checkpoints cannot recover missing evidence.

A retry notification is not a new request. Cancelling during backoff before replay can leave the interrupted attempt's reported charge on the aborted result, not a second discard. Once a new request starts, its status, request ID, usage and reported cost are separate, even if it fails before streaming.

An extra successful chat after a completed interactive turn can be OMP’s **Composer Predictions** request, not a retry. In OMP, `composer.predictions` is on by default and can send the conversation to the active model to predict the next message. Turn it off in OMP settings if you do not want that extra request. This is separate from the extension's `OMNIROUTE_COMPOSER` setting.

Inspection retains observed usage such as Messages `message_start` counters if an interruption clears the native result. The estimate can be partial. If a stream fails or is cancelled before any counters arrive, missing tokens and `estimatedUsd` mean **unknown**, even if `ompTotalUsd` is zero. Explicit zero counters remain distinct from absent usage.

If the gateway opens a slow stream with a synthetic keepalive, it does not count as the response model or request ID. Routing fields the gateway omits remain absent.

OMP can classify an in-stream Chat `server_error` such as `stream_interrupted` as transient. Whether a retry is safe depends on output already delivered. The extension does not replay the turn itself. A discarded attempt can still be billed; an unpriced attempt is not a free attempt.
A failure before streaming starts can carry a JSON error and retry hint. After HTTP 200, the gateway can instead report an interrupted stream. OMP decides whether a retry is safe. The extension does not schedule another retry or treat `Retry-After` as proof of a charge.

With mid-stream continuation enabled, the gateway can recover a reasoning-only Chat cut by re-sending once and stitching a complete plain answer. It will not stitch a tool call or another cut into that answer. Responses is different. The inspector recognizes `upstream_http2_stream_error` and `upstream_stream_truncated` on a final failed stream, but an internal gateway retry may be invisible to the client. Do not infer a second charge from the code or a retry count.

`gatewayTokenHeaders` holds optional `X-OmniRoute-Tokens-In` and `X-OmniRoute-Tokens-Out` hints from the final response. The inspector keeps them separate from body usage. Zero placeholders on an uncached stream are omitted. These values are not used for billing, cache savings, context estimates or compaction.

The inspector and scoped receipts distinguish the request's exact model, gateway-reported routing headers and body-only model or provider labels. A body label can simply echo the requested alias. On a cache replay, retained route labels describe the replay, not a new upstream call. A marked idempotent replay is distinct from a semantic cache hit; replayed amounts prove neither a new charge nor zero incremental cost. `observedResponses` counts OMP response callbacks, not every internal attempt. An OMP fallback, an internal replay or discard, and a gateway failover are separate observations; only a matching OMP-confirmed success marks the first fallback reply. A canceled retry or manual reselection is not that confirmation. `gatewayCostHeaderUsd` alone can be an estimate or an unpriced zero. Embedding, image, speech, transcription, rerank, native judge, gateway search and video requests are not part of chat inspection.

`requestedTier` reports the outgoing tier or speed (`not-requested` if the observed payload omitted it). `servedTier` is the response-reported tier or speed, not confirmed service. `unknown` means no recognized tier was observed in this response; that can follow an error, an unrecognized value, or a response that carries no tier field, so one `unknown` does not establish how a route behaves. Some Codex responses report `default` even when a different tier was requested. The reported value, the requested value, and a successful reply are not proof of billing, of the tier actually served, or of a downgrade.

Within an attempt, malformed JSON, terminal `[DONE]` events and non-object payloads do not clear previously observed cost or routing identifiers.

`/omniroute status changes` compares accepted, complete, unmarked discoveries in the same source and credential scope. It reports added and removed rows, changed limits (including gateway-only changes to the extended maximum), capabilities (including verified `video_read`), transport and pricing. Speech and transcription twins count separately. Local policy edits such as a saved context maximum or a changed video attestation are not gateway changes. Last-good, stale or partial replies do not advance the baseline or assert removals. The last comparable diff can remain visible with its timestamp in the same verified scope; a different credential starts a new baseline and unknown scope hides the old diff.

When current catalog and settings authority are available, **Affected roles** shows the current roles that reference changed IDs, not a reconstruction of old assignments. An unavailable role view does not prove that no roles are affected. Alerts contain counts, not a persistent audit log. Disable them with `OMNIROUTE_CATALOG_ALERTS=false` or `/omniroute setup controls alerts off`.

```text
/omniroute setup controls sticky on
/omniroute setup controls private on
/omniroute setup controls
```

`sticky` controls [session affinity](#request-attribution-and-rate-limit-visibility-omniroute-3854) separately. `/omniroute setup controls private on` turns on all three chat controls below together. `/omniroute setup controls private off` turns all three **off**, not back to their previous values. You can still change each individually.

| Control | Request header when on | What it asks the gateway to do |
| --- | --- | --- |
| `cache-bypass` | `X-OmniRoute-No-Cache: true` | Bypass the semantic cache, not OMP's model catalog cache |
| `memory-bypass` | `x-omniroute-no-memory: true` | Skip memory and skills injection |
| `no-log` | `x-omniroute-no-log: true` | Omit request and response payloads from call logs |

All three default off. Bypassing cache or memory can increase cost or change the context the model sees. **`private` is not a privacy guarantee.** It does not disable inspection, session attribution, or upstream logging, and it does not change server settings. Unsupported gateways may ignore the headers. Even when OmniRoute honors `no-log`, it retains call metadata such as timestamp, model, status, duration, and token counts.

## Cache limitations and troubleshooting

OMP caches extension catalogs by provider name. The extension requests online discovery at session start, but an outage can restore models from an earlier configuration. New filters, capability requirements, variable-price patterns or transport settings may not apply until discovery succeeds. `omp models` can use a cached roster without opening a session. Raw metadata, request history, doctor checks and change baselines are not persisted by the extension.

**Warm CLI cache.** The extension checks the active profile's **standard** model cache for dispatch ownership even without `session_start`. Native chat rosters keep native hook dispatch and can use a warm cache without rediscovery or rewriting its payload, authority or freshness. Offline listing needs no connection; inference still needs a reachable gateway.

**Mixed caches and selections:** an old v6 `omniroute-chat` selection can outlive a refresh that returns native models. The legacy `omniroute-chat` custom API lane has been retired; native requests retain interception or are refused rather than sent unprotected. If a stale v6 `omniroute-chat` row remains, run `/omniroute status refresh` in an idle interactive session, reselect a current native chat model in affected sessions, and check interception readiness before relying on controls or native speed settings.

An SDK registry's custom cache path is not visible to the extension at startup; refresh online before dispatching from a custom cache path. See the [historical SDK cache evidence](compatibility.md#sessionless-upgrades-on-omp-1951).

**Concurrent SDK registries:** a shared path, gateway URL, model ID or OMP-generated session ID does not prove which registry owns a CLI request. The extension refuses ambiguous cached chat and image requests rather than using another registration's controls. A private cache can contain models missing from the standard cache. If overlapping registrations load the same source path, removing one and loading a third does not resolve ownership of a retained row. The conflict can persist until the last overlapping registration unloads. This check does not identify or validate the credential OMP selected. Refresh online and use a newly discovered row, or run independent registries in separate processes.

Let queued and running requests finish before clearing or reloading provider registrations. OMP can look up a native hook only after a concurrency slot opens. A readiness check cannot guarantee later dispatch or inspect a [separate SDK hook table](compatibility.md#session-identity-and-sticky-routing). Use separate processes for strict isolation.

**After changing configuration, confirm a successful `/omniroute status refresh` before selecting a model.** Use separate OMP profiles for separate gateways when cache isolation matters, and gateway API-key permissions for access control.

| Symptom | Check |
| --- | --- |
| No provider/models | Check that the extension is loaded once. Run `/login omniroute` or configure the trusted URL/key pair. Check `/omniroute doctor` for conflicting project dotenv settings and `/omniroute status` for discovery results |
| Authentication failure or redirect | OMP's effective `omniroute` credential, unintended inherited environment overriding profile dotenv, proxy `Authorization` forwarding, non-dashboard API URL |
| Old filters/prices/transports | Successful online refresh; cached listing alone is insufficient |
| Catalog current but selected metadata unchanged | Check `/omniroute status`; non-default roles, active fallbacks and OMP rate-limit cooldown defer updates. Otherwise resolve authentication or retry refresh while idle |
| Selected model missing | Choose an available model or check filters and gateway catalog; the extension never switches automatically |
| Overrides have no effect | Doctor's `overrides-file` and `overrides-match` checks; use exact raw IDs and inspect `overrides.unmatched` suggestions |
| Models skipped | `/omniroute status` reason counts, then `/omniroute model <ID>` for the retained rejection reason |
| Incorrect limits/capabilities | `/omniroute model` fallback metadata, gateway metadata, then exact-ID overrides |
| Usage 403 or partial report | Check `allowUsageCommand` for legacy usage, `self:usage` for opted-in status and `self:account-quota` for shared snapshots. Skipped status is not a 403. |
| Usage 404 behind a prefix | Forward both `/v1/me/status` and the sibling `/api/usage/om-usage` under the prefix; `/v1/me/usage` also needs `QUOTA_SELF_PANEL` |
| Version unavailable | Informational when absent; schema headers cannot identify a deployment release |
| Health warns | Inspect actual state or optional-endpoint support; a catalog success is not inference proof |
| Footer says `credentials rejected` / `gateway unreachable` | Discovery got HTTP 401/403, or a timeout, network error, 408, 429 or 5xx. Check the effective provider key and its permissions, or retry later |
| Stale or shadowed discovery | Check [status](#reading-status-and-refreshing-models) for a failed refresh, a gateway-supplied cached catalog or a competing `models.yml` discovery configuration |
| Specialty model lists but does not run live | For HTTP 401 check the effective key. For HTTP 403 check endpoint permissions and the exact model or combo grant. Media routes, embeddings and web search do not all accept the same combo forms. A chat mapping does not grant direct dispatch; a generic denial does not identify the blocked rule. |
