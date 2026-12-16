# Configuration and operation

[Installation](../README.md) · [Compatibility and evidence](compatibility.md) · [Development](development.md)

## Environment

**Minimum host: OMP 19.5.1.** Earlier native transport support does not establish launch-directory dotenv filtering or [sessionless dispatch from a warm catalog](#cache-limitations-and-troubleshooting).

**Set `OMNIROUTE_BASE_URL` and `OMNIROUTE_API_KEY` together in a trusted launch environment or the active profile's `agent/.env`.** For a named profile the default path is `~/.omp/profiles/<name>/agent/.env`; launch with `omp --profile <name>`. Keep both values out of project dotenv files. Start OMP only in a directory you trust: discovery can send a bearer before you start a turn.

OMP resolves variables **one name at a time**, not as a URL/key pair. Nonempty process values win; OMP then checks project, active agent/profile, configuration-root and home `.env` files. Bun can load project dotenv values even earlier. A project URL could therefore be paired with a profile key, or a stale exported key with a profile URL. HTTPS would protect the connection to the wrong server.

The extension stops registration if OMP's launch-directory dotenv filter is unavailable, changes a protected setting or identifies it as project-supplied. Filtering can remove a project value without restoring the profile value it hid, even if the two files agree. Keep all protected settings in trusted launch or profile settings:

- Gateway: `OMNIROUTE_BASE_URL`, `OMNIROUTE_API_KEY`, `OMNIROUTE_ALLOW_INSECURE_HTTP`.
- Chat controls: `OMNIROUTE_NO_LOG`, `OMNIROUTE_INSPECT_REQUESTS`, `OMNIROUTE_STICKY_SESSIONS`, `OMNIROUTE_BYPASS_CACHE`, `OMNIROUTE_BYPASS_MEMORY`.
- Opt-ins: `OMNIROUTE_LIVE_QUOTA_REFRESH`, `OMNIROUTE_WEB_SEARCH`, `OMNIROUTE_JUDGMENTS`, `OMNIROUTE_VIDEO`, `OMNIROUTE_IMAGE_EDIT`.

**An empty export does not block project settings.** OMP can fill it from the project's `.env` even with Bun's `--no-env-file` and a conflicting `.env.local`. The extension refuses that launch. A trusted nonempty export can match `.env.local` without being project-supplied. The filter cannot authenticate what a launcher exports or bind a key to an approved origin. Check the effective OMP provider credential too.

**Quit OMP and relaunch from a clean trusted shell to change launch settings. Do not use `/restart`.** Remove project overrides and check for unintended exports without printing the key. The first source decision survives reloads and child sessions such as `/tan`; a changed URL or key is not accepted on reload. `/restart` inherits the merged environment, even after a branch switch or file removal. On a detected conflict the extension sets a non-secret refusal flag in that environment. It can only disable registration, never authorize it.

The extension does not edit dotenv files or load [.env.example](../.env.example). `/omniroute-controls` changes only in-memory settings shared by sessions using the same model registry; an override file is reread on discovery attempts.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OMNIROUTE_BASE_URL` | required | Reachable HTTPS API root, optionally ending in `/v1`; preserves a proxy prefix |
| `OMNIROUTE_API_KEY` | required | Bearer API key, not a dashboard password |
| `OMNIROUTE_INCLUDE` | all | Comma-separated, case-sensitive ID globs |
| `OMNIROUTE_EXCLUDE` | none | Excluded ID globs; exclusions win |
| `OMNIROUTE_REQUIRE_TOOLS` | `true` | Exclude chat rows explicitly declaring no tools; unknown support stays unknown |
| `OMNIROUTE_REFRESH_MS` | `300000` | Refresh interval, integer 30000–86400000 ms |
| `OMNIROUTE_TIMEOUT_MS` | `12000` | Discovery/diagnostic deadline, integer 100–14000 ms; below OMP's 15-second discovery limit |
| `OMNIROUTE_VARIABLE_PRICE` | none | Additional variable-price ID globs for routing aliases |
| `OMNIROUTE_REPORTED_COST` | `false` | Apply [reported USD costs](#pricing-and-reported-costs) to each chat attempt, including retries OMP discards |
| `OMNIROUTE_LIVE_QUOTA_REFRESH` | `false` | Allow [self-service status](#usage-permission-and-reverse-proxies) in doctor, manual usage and automatic polling. Can trigger upstream inference and charges. |
| `OMNIROUTE_JUDGMENTS` | `false` | Register [native judge providers](#judgments) alongside `omniroute` |
| `OMNIROUTE_WEB_SEARCH` | `false` | Enable the [provider web search hook](#web-search) on eligible `omniroute` chat models |
| `OMNIROUTE_VIDEO` | `false` | Register [`/omniroute-video`](#video) for gateway generation and optional Fal jobs |
| `OMNIROUTE_IMAGE_EDIT` | `false` | Register the interactive [advanced image editor](#advanced-image-editing). It can upload files and incur charges. |
| `OMNIROUTE_INSPECT_REQUESTS` | `true` | Capture chat metadata for the session's `/omniroute-last` and the registry's bounded `/omniroute-requests` history |
| `OMNIROUTE_CATALOG_ALERTS` | `true` | Notify on meaningful catalog changes after the initial baseline |
| `OMNIROUTE_OVERRIDES_FILE` | none | JSON override path; absolute recommended, relative resolved from OMP's working directory |
| `OMNIROUTE_IMAGE_COUNT_BUDGET` | unset | Maximum images per request for vision-capable chat models, integer 1–2000; unset keeps OMP's default of 5, beyond which it drops older images (which also changes the cached prompt prefix). An exact-ID `image_count_budget` override wins. Too high a value makes an upstream reject image-heavy requests; if the gateway routes one model to several upstreams, use the smallest of their limits. For reference, OMP's own budgets are 90 for Claude through `anthropic` (600 on the official host), 200 for OpenAI and Gemini, 90 for OpenRouter, and 60 for xAI |
| `OMNIROUTE_STICKY_SESSIONS` | `false` | Mask [recognized chat session headers, Messages metadata and Responses cache keys](#request-attribution-and-rate-limit-visibility-omniroute-3854) with opaque tags |
| `OMNIROUTE_BYPASS_CACHE` | `false` | Ask the gateway to bypass its semantic cache for chat |
| `OMNIROUTE_BYPASS_MEMORY` | `false` | Skip gateway memory/skills injection for chat |
| `OMNIROUTE_NO_LOG` | `false` | Ask the gateway to omit request/response payloads from call logs while keeping the row (`x-omniroute-no-log`; unsupported servers may ignore it) |
| `OMNIROUTE_ALLOW_INSECURE_HTTP` | `false` | Allow plaintext HTTP on a trusted network; loopback HTTP is already allowed |

Booleans accept literal `true` or `false`; an empty value uses the default. Globs support `*` only. For example, `OMNIROUTE_INCLUDE='openai/*,anthropic/*,auto/*'` filters by full gateway ID, not display name. Filters are not an access-control boundary.

OMP 19.7.0 drops old chat images in batches to protect the cached prompt prefix. `images.evictionStep` is a percentage of the image budget (default `25`, rounded down to at least one image). With a budget of 20, adding a 21st image drops five older images, leaving 16. Set the **OMP** setting `images.evictionStep: 0` for the previous excess-only behavior. Independent request-byte limits still apply. This is unrelated to the number of output images or reference files for edits.

HTTPS is recommended. URLs with embedded credentials, query parameters, or fragments are rejected. The API root gains `/v1` if absent. Discovery and diagnostic GETs reject redirects and bound response bodies to 5 MiB.

Discovery and doctor request `GET /v1/models?limit=500`. When `has_more` is `true`, the next request sends the page's `last_id` as the URL-encoded `after` cursor. A legacy response with `data` and no `has_more` is a complete list. All pages share one `OMNIROUTE_TIMEOUT_MS` deadline, with limits of 5 MiB per page, 20 MiB decoded in total, 50 pages and 10,000 rows.

A missing, repeated or mismatched cursor, a failed page, an explicit error or denial (even on HTTP 200), or an exceeded limit fails the whole fetch. Each nonempty page must have a usable ID, and each continuation must add a usable listing. A genuinely empty catalog or a valid list filtered down to zero can replace the roster.

Unexpected overlap between pages fails discovery even if the next page adds new IDs: the gateway can restart at the beginning if a cursor disappears. Speech and transcription rows with the same ID are distinct listings. When a page ends on the second twin, the gateway resumes after the first. Only the exact intervening sequence through the second twin (same IDs, types and subtypes in order) is skipped as a replay.

The extension rejects catalog IDs and cursors that echo the effective key or `OMNIROUTE_API_KEY` before caching or reuse. It redacts known key echoes in catalog metadata before retention and in usage, session and spend labels before clipping. This does not protect arbitrary secrets or data already sent to the gateway. Never put credentials in model IDs, filters or project names.

## Commands

| Command | Effect |
| --- | --- |
| `/omniroute-refresh` | Refresh enabled `omniroute` and judge catalogs online; leave unrelated providers alone |
| `/omniroute-status` | Show discovery and selected-model status, interception readiness, last doctor checks, skipped/fallback and unmatched override counts, and pricing caveats |
| `/omniroute-model [ID or selector]` | [Browse the catalog](#inspecting-catalog-rows) or inspect one model, including mapping, overrides, rejection reasons and [exact-ID health observations](#doctor-and-health) |
| `/omniroute-usage [overview\|accounts\|budgets\|spend\|sessions]` | Open the [usage dashboard](#usage-dashboard) at Overview or the named tab |
| `/omniroute-usage json` | Show the full normalized quota report, including scoped counters, opaque identifiers and notes |
| `/omniroute-sessions [id\|current]` | Open Sessions or [list, filter or inspect gateway sessions](#gateway-sessions-and-scoped-spend) as JSON |
| `/omniroute-spend [1d\|7d\|30d\|90d]` | Open Spend (default `30d`) or supply a range for [key-wide spend](#key-scoped-spend-omniroute-spend) as JSON |
| `/omniroute-spend session` | Show gateway spend tagged for the exact current provider session |
| `/omniroute-spend project [name]` | Show spend for the named project or the current session's attributed project |
| `/omniroute-doctor` | Validate overrides and use [gateway GETs](#doctor-and-health) to distinguish catalog access, identity and optional report permissions |
| `/omniroute-last` | Show the most recent inspected chat request for this OMP session |
| `/omniroute-requests [last N\|failed\|current]` | Show [recent chat metadata](#inspector-alerts-and-request-controls) from the shared registry, newest first (default 10, maximum 50) |
| `/omniroute-requests summary [current]` | Summarize retained cache, retry and cost evidence, optionally for the current conversation only |
| `/omniroute-changes` | Show the latest meaningful catalog change |
| `/omniroute-controls` | Show registry-wide settings; append a control and `on`/`off` to change it |
| `/omniroute-video` | With `OMNIROUTE_VIDEO=true`, [generate a video or submit/poll a Fal job](#video) |
| `/omniroute-image-edit` | With `OMNIROUTE_IMAGE_EDIT=true`, [edit local references](#advanced-image-editing) with an optional PNG mask |

`/omniroute-usage`, `/omniroute-sessions`, `/omniroute-spend`, `/omniroute-doctor`, model health and video use the effective `omniroute` credential resolved by OMP, not the key of another selected provider. OMP can pin a different credential to the verified primary provider session. Before that identity is known, unscoped operations use provider-wide resolution, not a possibly stale transcript ID. [Current-session lookups](#gateway-sessions-and-scoped-spend) require the verified identity.

If resolution fails, these commands do not retry with an environment key. Blank values, `N/A`, the literal name `OMNIROUTE_API_KEY` and keys containing control characters such as CR or LF are not usable credentials. Remove stray whitespace when configuring the bearer. If reports differ between sessions, check provider authentication and the launch environment without displaying either key.

Controls are `sticky`, `cache-bypass`, `memory-bypass`, `no-log`, `private`, `inspect`, and `alerts`. Change them while idle. They apply to subsequent requests across conversations sharing the model registry, not just the conversation that ran the command. Switching conversations does not reset controls; reloading the extension restores environment defaults. See [request controls](#inspector-alerts-and-request-controls) for what `private` changes.

Tab completion supplies control names with `on`/`off`, and known accepted or rejected model IDs. `/omniroute-model` accepts either a raw gateway ID or a copied `omniroute/<gateway ID>` selector. Exact gateway IDs take precedence if an ID itself starts with `omniroute/`; use the raw ID to resolve an ambiguous selector.

### Reading status and refreshing models

`/omniroute-refresh` updates the gateway catalog. It does not refresh the OMP prompt. In 19.7.0 the obsolete `provider.appendOnlyContext` option is removed. Tool and instruction changes can wait while a prompt is cached. Use OMP's `/refresh` to apply them immediately at the cost of a cache break, or `context.applyToolChangesImmediately` for tool changes. Do not enable incremental `additional_tools` declarations by impersonating an official endpoint: a proxy can drop them without an error.

`/omniroute-status` reports local state, not a new permission probe. Read the results separately:

- **Last doctor checks:** a snapshot for this session, not a guarantee about the key now in use. A missing check is not a denial. Run `/omniroute-doctor` after a key, permission or proxy change. If OMP can no longer resolve a valid key, the new local failure replaces the previous permission results.
- **Catalog freshness:** `unconfirmed` means the gateway can serve an expired snapshot while refreshing it in the background, without marking it stale. The timestamp records the **last successful catalog GET without a reported fallback**, not when the gateway rebuilt the catalog. `X-OmniRoute-Catalog: last-good` or `stale` on any page reports a server fallback and does not advance that timestamp. Retry `/omniroute-refresh` once the gateway recovers.
- **Discovery shadowing:** if OMP finishes an online refresh without calling this provider's discovery, check for an `omniroute` discovery configuration in `models.yml`. This does not establish reachability, key validity, freshness or whether the selected model is missing.
- **Chat interception readiness:** whether the extension can intercept the selected chat transport. This is separate from catalog freshness and from which controls are enabled. If not ready, check the selection and refresh while idle before relying on inspection, attribution, reported-cost accounting or request headers. Readiness does not guarantee that the gateway honors a header.

Switching or branching starts a new session binding: the previous session's last request, doctor results, pending model update and late responses do not carry over. [Registry history](#inspector-alerts-and-request-controls) remains shared.

Startup, periodic and manual refreshes use OMP's provider-scoped discovery. Sessions sharing a registry share one periodic refresh timer. A new session can reuse a recent successful catalog within `OMNIROUTE_REFRESH_MS` only when the discovery source, gateway, resolved credential and request controls still match. `/omniroute-refresh` requests a fresh check. Closing one session leaves the others' refreshes active; closing the last one stops the timer.

When a newer discovery in the same registry, such as picker **F5**, supersedes an older one, obsolete catalog requests stop. Only a matching source and credential can share the new result. OMP's 15-second discovery limit includes reading overrides, not just the gateway GET. A failed or timed-out refresh retains the last accepted catalog; a late result is not a fresh success.

**Disabled providers:** once the session attaches to a registry whose live `disabledProviders` settings OMP exposes, discovery checks each provider before requesting another page and before accepting the result, including on **F5**. Removing a judge stops its discovery. A shared read continues only for another active, enabled judge using the same key. A deliberate skip is not a failed probe. If reading those settings fails, the extension warns and skips the affected authenticated discovery rather than assuming the provider is enabled. Fix the settings or re-enable the provider, then run `/omniroute-refresh`.

Before attachment (including sessionless CLI discovery), OMP can invoke a runtime provider with a key but no registry settings. An authenticated catalog GET is then possible even for a disabled provider. To prevent that traffic, don't load the extension, or leave `OMNIROUTE_JUDGMENTS=false` for the judge catalogs.

Catalog and diagnostic GETs contact the configured gateway, not an external metadata service. [Image generation and edits](#other-specialty-models) require inline results.

After successful discovery, an idle session updates its selected OmniRoute **chat** model only when the configuration differs, including transport, capabilities or prices. The selected model, discovered row and registry entry must agree on the exact provider and ID. If OMP resolves a variant to a different ID (for example, a `-thinking` variant to its base), status shows `alias`. A change to a specialty kind shows `incompatible`. Neither changes your selection. Choose an exact chat model or correct the mapping and refresh.

**Non-default roles and retry fallbacks:** a catalog update does not require reselecting the model. OMP 19.5.1's selection operation records the `default` role and clears the active fallback sequence, even for the same ID. The extension defers selected-model metadata changes for non-default roles and active fallbacks so a price or limit change does not alter retries. A task can keep its previous metadata while the registry shows newer values.

Refresh reads the live selection after discovery, so it respects changes made during discovery. Structurally unchanged refreshes do not trigger model selection. If the session is busy, a managed idle check revisits the pending metadata without another catalog request; it never rebinds during a stream. A changed selection, session switch, failed refresh, or shutdown cancels that pending rebind.

OMP recreates request-time header resolver functions during discovery. Their object identity alone does not constitute a metadata change; resolver presence and all other exposed model fields, including static headers, still participate in comparison. Refresh does not execute resolvers merely to compare credentials.

**Upstream limitation (OMP 19.5.1):** once `setModel` starts, OMP awaits authentication before replacing the selection. A selection or session change during that wait can still be overwritten. The public API has no atomic conditional replacement; restoring a previous selection could overwrite another newer choice.

Catalog freshness and selected-model updates are separate. A rejected or failed model update warns without marking a successfully fetched catalog stale or suppressing catalog change reporting. Status distinguishes metadata waiting for idle (`pending`), unavailable model authentication (`rejected`), update errors (`failed`), and a selected model absent from the latest discovered catalog (`missing`). Resolve authentication or retry `/omniroute-refresh` while idle as directed.

When the selected model disappears or is filtered out, the extension warns but does not switch it automatically. Repeated unchanged refreshes do not repeat that warning. Check the gateway's catalog settings as well as local filters: [OmniRoute 3.8.55](https://github.com/cheaper-inference/OmniRoute/releases/tag/v3.8.55) can hide aliases and effort-suffix IDs with `leanCatalog`, or hide models after failed scheduled health checks. A missing row alone does not prove retirement. Status clears the warning when the model returns (including via F5), selection changes, or a new discovery failure makes the catalog stale.

### Request attribution and rate-limit visibility (OmniRoute 3.8.54+)

With chat interception ready and at least one interception feature enabled, the extension hashes the request's OMP session ID into an opaque `X-OmniRoute-Session-Id`. A side request can have its own tag without becoming the primary session for [current-session reports](#gateway-sessions-and-scoped-spend). With all interception features off, the extension adds no attribution tag.

**Sticky off (default):** OMP 19.5.1 can still send raw IDs in `X-Session-Id` (the parent ID on side requests), Claude's `X-Claude-Code-Session-Id`, Messages `metadata.user_id` and Responses `prompt_cache_key`. An opaque attribution header alone does not mask these fields.

**Sticky on:** set `OMNIROUTE_STICKY_SESSIONS=true` or run `/omniroute-controls sticky on`. For intercepted chat, opaque tags replace those session headers, the session ID in OMP-generated Messages user metadata and the implicit Responses cache key. On `<owner>-step-summary` requests this includes the exact generated `metadata.user_id` containing the unsuffixed owner. An explicit cache key matching the request ID, parent ID or inherited fork key uses the matching ID's tag. For `<owner>:side:<number>` and `<owner>:tan:<number>`, a cache key equal to `<owner>` uses the owner's tag, even after `/fresh` changed it. The child request keeps its own attribution tag. Unrelated custom keys and user IDs, arbitrary payload fields and prompt text are not scrubbed. `private on` does not turn on sticky mode.

Stable tags can still link requests. OmniRoute can use session hints for routing or derive its own cache key. Sticky mode does not guarantee account affinity, a cache hit, cache bypass, anonymity or any gateway or upstream retention policy.

`/omniroute-last` reports upstream `anthropic-ratelimit-*` headers when forwarded by the gateway. `/omniroute-sessions` separately reads [key-scoped gateway reports](#gateway-sessions-and-scoped-spend). It does not reconstruct sessions from local inspection history.

### Native speed controls

Select a Codex model and use `/fast on` (Priority), `/slow on` (Flex), or append `:fast` to its full selector, for example `omp --model omniroute/cx/gpt-6.1-sol:fast` if that exact ID is in your catalog. `/fast off` clears the session’s Fast override; it does not force Standard over a gateway default. Thinking effort is a separate control.

OMP sends the requested tier as `service_tier` without changing the gateway model ID or any server settings. A fixed per-key Codex mode can override the request, and a connection can block client tier fields. The upstream account and route determine whether the tier is served. Check the requested and reported serving modes in `/omniroute-last`.

OpenAI-style speed controls may appear on Copilot GPT rows because OMP classifies the underlying model, but the extension suppresses `service_tier` for GitHub Copilot (`gh/`, `github/`) and GitHub Enterprise Copilot (`ghe-copilot/`), including their `claude/` discovery mirrors. Mirrored Codex rows keep the requested tier. The reviewed catalog does not report per-account Ultrafast eligibility, so the extension does not enable `/ultrafast` by guessing from model names. Native Claude Messages does not enable OMP's first-party Claude Fast controls on this relay.

If you [upgraded from extension 1.8.1](#cache-limitations-and-troubleshooting), refresh cached `omniroute-chat` rows in an interactive session before using a speed selector.

### Native chat protocols

Rows with `api_format: "responses"` or HTTP `responses` without `chat` in `supported_endpoints` use `/v1/responses`. Direct Claude rows with matching gateway ownership (`cc/claude-…` or `claude/claude-…` owned by `claude`, or `anthropic/claude-…` owned by `anthropic`) normally use `/v1/messages`. The extension preserves exact model IDs, the configured proxy path, and gateway authentication. It does not force a long-context beta, enable Responses WebSockets, or use stored-response continuation.

Other chat rows keep `/v1/chat/completions`. Use an exact-ID `api` override to opt a verified route into Responses or Messages when its catalog metadata is missing, or to keep a route on Chat Completions. The extension does not automatically resend a failed turn over another protocol. These transport choices do not change gateway-wide settings.

**Fixed thinking choices.** Recognized Claude effort aliases ending in `-low`, `-medium`, `-high`, `-xhigh` or `-max` stay on Chat Completions even with a chat API override. The gateway can resolve the ID to its base before translation. To preserve the selected tier, the extension sends the fixed `reasoning_effort` as well as the exact ID for generated **direct Claude** variants such as `cc/claude-opus-5-5-high` and for `tabitoken/claude-opus-5-<tier>` when the original, non-custom row is owned by `tabitoken` and lists that tier in `capabilities.effort_tiers`. Other recognized Claude aliases, including the separate `tabitoken/claude-opus-5-thinking-high` variant, leave effort translation to the gateway.

These aliases, `no-think/` IDs and recognized generated DeepSeek V4 and 4.1 selectors such as `ds/deepseek-v4-flash-none`, `ds/deepseek-flash-none` and `opencode-go/deepseek-v4.1-flash-max` have no adjustable thinking level, even when they advertise the base model's tiers. Choose the unsuffixed base model to change effort. A suffix alone does not identify an alias: custom direct Claude rows, combo names and literal tier IDs on Cursor, Devin CLI/Desktop and Antigravity Claude 5.x are not treated as fixed Claude aliases.

## Optional judgments, web search and video

These switches are independent and default to `false`. Quit OMP and relaunch from a clean trusted shell after setting them. They do not assign roles, grant permissions or change gateway settings. The examples below target OMP 19.5.1 and the [reviewed OmniRoute revision](compatibility.md#optional-capability-contracts). Preserve any reverse-proxy prefix on all routes.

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
| `systemone` | `omniroute-systemone/<gateway-id>` | `typesafe` except for the two Drex IDs below | `POST /v1/systemone` |
| `decisions` | `omniroute-decisions/<gateway-id>` | `openai-decisions` | `POST /v1/decisions` |

Use `/model` → **Roles** → **judge** or set `modelRoles.judge` in the active profile's `agent/config.yml`. Copy the full selector, including slashes inside the gateway ID. The provider prefix distinguishes a judge from a chat model with the same ID; the ID sent for inference is unchanged.

**System One requires `state` to be a nonempty string or a JSON object.** OMP's native TypeSafe transport sends a bare array unchanged; the gateway rejects it with HTTP 400. Wrap it as `{"items":[...]}` or choose a Decisions judge, which encodes arrays as JSON input.

**Nace Drex:** only the exact System One IDs `nace/drex-max-v1.2` and `nace/drex-max-finance` use `nace-systemone`. OMP batches up to 512 questions per request and substitutes descriptions for inline media data URLs in state strings. Other System One rows, including mirrored IDs, keep the generic TypeSafe behavior and can send those strings verbatim.

**Decisions accepts up to 400 questions per request.** This limit does not apply to System One. OMP splits larger sets, combines the answers and sums token usage. One judgment can therefore make several billable requests. Neither judge inherits chat pricing; zero-valued placeholders mean unknown cost.

**Multiple SDK registries:** OMP shares the batch limit and reads it when creating a judge. When another registry unloads, the extension restores the limit for new judges if it can identify a surviving Decisions registration, even before session startup. Loading the same source path twice can erase that evidence. In that case, wait for the surviving registry's session to attach, then create a new judge. The final unload removes the limit.

Enabled companions refresh at startup, periodically and with `/omniroute-refresh`. See [disabled providers and pre-session discovery](#reading-status-and-refreshing-models). Include/exclude globs apply to raw IDs. A malformed nonempty judge catalog is not an empty roster. Check `/omniroute-status` for failures by provider: a failed companion can retain cached rows even when chat and the other judge refresh successfully. Confirm a successful refresh after changing filters; restrict access at the gateway.

OMP can send state, questions and supporting inputs to another judge on failure, including for automatic tasks. To avoid unintended fallback judges, use one exact selector, verify it resolves to a compatible native judge and explicitly set `retry.fallbackChains.judge` to `[]` as below. If no compatible native candidate resolves, OMP can still use the session model. Do not submit sensitive inputs unless all possible destinations are acceptable.

### Web search

Set `OMNIROUTE_WEB_SEARCH=true`, then choose an eligible `omniroute/<gateway-chat-id>` under `/model` → **Roles** → **web**. OMP offers chat models with search grounding for this role; the switch does not create a standalone `--kind search` model. If the desired model isn't offered, check the refreshed chat catalog and OMP's role picker.

When OMP selects that model for `web_search`, the native provider `webSearch` hook sends the query, result limit and optional recency to `POST /v1/search` with the OMP-resolved gateway key. Queries must be 1–500 characters after trimming; the result limit defaults to 5 and is bounded to 1–100. The chat selector does **not** force that model or its vendor to run the search. The `openai` label OMP can show on failure is the grounding family, not evidence of the search backend. OmniRoute chooses a backend under its `search` policy and the key's connection scope. The gateway exposes `GET /v1/search` for provider discovery, not for running a query.

**Gateway-side keyless search:** turning off OMP's **Keyless Web Services** (`providers.webKeyless: false`), pinning the web role and setting `retry.fallbackChains.web: []` do **not** restrict OmniRoute's backend selection. OMP sees a credentialed gateway request. With an unrestricted gateway key, the query can still reach DuckDuckGo (`duckduckgo-free`) when no credentialed backend is available or after one fails. To prevent this, restrict the gateway key to approved connections **excluding `noauth`**, or block unwanted search providers on the gateway.

If the gateway echoes the launch key or the key used for this search, the extension redacts it in result text before shortening that text, drops affected links and omits affected backend labels. This protects returned results, not the outgoing query. Leave search disabled if you cannot restrict its destinations.

**Hosted fallback:** OMP can expand `web/hosted` to the same model as your explicit web role after a failure or an unusable result, even in same-provider offline mode.

- Direct searches skip a repeated request to the same model and session with the same credential, query, limit and recency within one parsed query. A new search is independent, even on the same cancellation signal. Hosts providing an invocation ID can correlate retries across copies of those parameters.
- **Worker protection is partial.** Stock OMP 19.7.0's worker RPC passes no per-search ID. The extension can match only a failed **explicit** attempt to one subsequent **automatic** attempt with the same signal, session, model, credential, query, limit and recency, for a short time. A second explicit attempt or a different signal can send another POST. An independent identical automatic search sharing the signal can be mistaken for the fallback.

Set `retry.fallbackChains.web: []` as a workaround to remove the default hosted fallback, not as a provider allowlist. See [role configuration](#role-configuration).

After HTTP 429 or a recognized budget-rule denial, the extension skips that model and credential for five minutes within the same provider registration. This includes worker searches with a session ID, even when `modelRoles.web` or `retry.fallbackChains.web` names the model. Only an **explicit call without a session ID** bypasses this local cooldown. OMP can separately pause a model after a rate limit. A credential-specific budget denial is not a model-wide rate limit. No usable sources means a failed search, not evidence that nothing matches.

To opt out, set `OMNIROUTE_WEB_SEARCH=false`, quit OMP and relaunch from a clean trusted shell with the extension loaded. Even if an old cached model still advertises search, the extension refuses the query rather than letting OMP send it through Responses. Disabling, removing or replacing `omniroute` while a credential resolves also stops the pending search, including on a worker. This does **not** disable other OMP search providers.

### Role configuration

Since OMP 19.6.1, `/modelpreset switch` selects a preset by name and sets the default for new sessions. It no longer rewrites `modelRoles`. A preset overrides the roles it specifies; an omitted role falls back to configuration and `null` clears one. `--config` overrides take precedence. Save intended session edits with `/modelpreset save` or return to configured roles with `/modelpreset clear`. Use `/omniroute-doctor` to investigate stale OmniRoute selectors before changing settings.

**Claude Web migration:** the reviewed gateway's `cw/` and `claude-web/` registry lists `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-sonnet-5` and `claude-3-opus-20240229`. Older Opus 4.x/5, Fable 5/5.1, Sonnet 4.6 and Haiku 4.5 web selectors can return HTTP 400. Web rows advertise no tool support and are normally filtered out. This is not a retirement of `cc/` or `anthropic/` models. Refresh, review `/omniroute-changes` and choose a replacement explicitly.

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

### Video

Set `OMNIROUTE_VIDEO=true`. Generation, queue submission and [optional queue recovery](#queue-receipt-recovery) require **explicit confirmation in the interactive OMP TUI**. RPC, ACP, print and JSON modes are refused even if a client can prompt for approval, because it may not display the receipt. Before the first verified chat request, video uses OMP's provider-wide `omniroute` credential. If you rely on a session-pinned key, establish the intended primary session first.

Keep the same session, credential and working directory through confirmation and the final output checks. A switch or branch admitted during credential lookup or confirmation invalidates the pending approval immediately, even before the old session ID changes. Changing the transcript, verified provider session or working directory (`/move`) before submission also invalidates approval. Each paid submission requires the same enabled provider registration and effective key. Removing or replacing the provider invalidates consent even if the new registration uses the same key. After approval, switching and branching are blocked through the final checks and paid request. Keep the TUI open and copy the receipt. Closing the process or losing the connection can leave a paid request without a local receipt.

**Before paying:** run `/omniroute-video` without arguments for help. A successful upstream job can still leave you without a file:

- Video JSON responses are capped at **64 MiB**. Base64 and JSON overhead leave **less than 48 MiB** for inline video. Binary downloads are capped at **64 MiB**.
- `generate` waits up to **10 minutes**. Each Fal submission or poll uses `OMNIROUTE_TIMEOUT_MS` (default **12 seconds**). Downloading and saving share a separate `OMNIROUTE_TIMEOUT_MS` deadline, not the generation timeout.
- Use a trusted, private working directory and a new filename matching the expected format. Timeouts, output limits and save errors do not cancel upstream charges.
- **A provider can return only an external URL even when `generate` asks for inline video.** The confirmation warns that you may still be charged. The extension refuses the URL without fetching it. Changing filenames cannot help and `poll` cannot recover a `generate` result. **Do not resubmit.** Keep any validated `request_id` shown and contact the gateway operator or provider.

Use the **raw** video model ID from `GET /v1/videos/generations`, not an OMP chat selector. For Fal jobs, use a queue-capable endpoint that accepts a text prompt; the gateway exposes `GET /v1/fal/models` when native Fal is enabled.

```text
/omniroute-video generate <model-id> <filename> <prompt>
/omniroute-video queue <fal-endpoint> <prompt>
/omniroute-video poll <job-id> <filename>
```

- **Generate:** sends the model ID, prompt and `response_format: "b64_json"` to `POST /v1/videos/generations`. The filename is local, not part of the request. OmniRoute handles any upstream job polling within that request. This is not OMP's `openrouter-video` transport. **Do not resubmit** after a lost or unreadable response, timeout, server error or failed save. You may have been charged even if no file appeared. Changing the filename starts another potentially billable generation, not another download. Keep any request reference and contact the gateway operator or provider. `poll` cannot recover a `generate` result or resume a timed-out `generate`.
- **Queue:** sends the endpoint ID, `transport: "queue"` and a prompt-only input to `POST /v1/fal/run`. A tracked job's receipt gives the gateway job `id` to poll, not the upstream `request_id`. This separate workflow requires `FAL_NATIVE_ENABLED` on the gateway and permission to use the Fal connection.
- **Poll:** checks `GET /v1/fal/jobs/<job-id>?result=true` once with the owning key. For a tracked pending job, repeat `poll` later with the same ID. If saving a completed job fails, correct the delivery problem and poll the same job with a new filename. `poll` does not submit another generation. A callback-only `generate` reference is not a Fal job ID.

**Fal budget denials:** for a new submission, the gateway's documented JSON error codes `budget_allowance_exceeded`, `budget_pool_exceeded` or `budget_unpriced_usage` on HTTP 400, and `budget_exceeded` on 429, indicate a budget refusal before dispatch. A refusal during recovery does **not** settle the original submission. The extension checks at most 8 KiB of an error envelope and never displays its raw message or uses it to authorize a retry.

**Uncertain Fal submission:** other HTTP 400 responses, HTTP 408, any 5xx, `SUBMISSION_UNKNOWN` or even HTTP 202 with a missing, invalid, truncated or timed-out receipt can follow a billable dispatch. `SUBMITTED` can mean tracking is missing; repeated polls may return HTTP 202 indefinitely. **Do not resubmit.** Repeating `queue` or `generate` can incur a second charge.

Keep any references shown and ask the gateway operator to reconcile the request and charges. The TUI shows a local summary, not the raw response payload. A valid Fal receipt's `id` identifies a gateway job; the `X-Request-ID` response header alone is only a **request reference**. The gateway can assign it before validating the prompt, even if it never creates a job. If the two IDs disagree, keep both with their labels rather than guessing which to poll. A missing receipt does not establish that the request was free.

#### Queue receipt recovery

**Recovery is a potentially billable POST, not a receipt lookup.** Use this option only after the operator confirms support for [owner-scoped Fal reservations](compatibility.md#optional-capability-contracts), forwarding of `Idempotency-Key`, and the exact Fal connection ID. Use the connection identifier, never a credential. Ordinary `queue` and `generate` requests cannot be recovered this way.

```text
/omniroute-video queue-recoverable <connection-id> <fal-endpoint> <prompt>
/omniroute-video recover <local-reference> <same-prompt>
```

Each new recoverable submission gets a fresh random key. If the TUI gives you a local recovery reference instead of a usable receipt, check with the operator first. The local reference is **not** a job ID. Stay in the same session with the same gateway credential and repeat the exact prompt.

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
| `id` | Preserved unchanged; select as `omniroute/` plus the complete ID, except for [same-ID speech and transcription](#audio-selectors) |
| `name` | Display name; an empty or whitespace-only name after terminal-control removal falls back to the unchanged ID |
| `type: "chat"`, `"text"` or `"completion"` | Chat kind; see [native chat protocols](#native-chat-protocols). |
| `type` absent | Normally chat. A route advertising only `images-generations` in `supported_endpoints` maps to image generation; an additional `chat` or `responses` endpoint keeps the row in chat. |
| `type: "embedding"` | Embedding kind, `openai-embeddings` |
| `type: "image"` | Image kind, `openai-images`. Generation needs a text prompt: `text` plus `image` is supported, but image-only input is skipped. |
| `type: "audio"` with `subtype: "speech"` | Text-to-speech kind `tts`, `openai-speech` (`POST {base}/audio/speech`) |
| `type: "audio"` with `subtype: "transcription"` | Speech-to-text kind `stt`, `openai-transcriptions` (`POST {base}/audio/transcriptions`, multipart); a declared `audio` input modality does not reject the row |
| `type: "rerank"` | Rerank kind, `openrouter-rerank` (`POST {base}/rerank`, Cohere-shaped) |
| Ambiguous `audio` rows (missing or unsupported `subtype`) | Skipped, even when both endpoints are listed on one row. Use an [exact-ID override](#exact-id-overrides) to choose one verified role. Two distinct rows with explicit subtypes are different. |
| Other types (`video`, `music`, `moderation`, `ocr`, `decisions`) or unsupported input-only modalities | Skipped rather than registered as chat. [Video commands and companion judges](#optional-judgments-web-search-and-video) are separate from the main model catalog. |
| `capabilities.reasoning`, `thinking`, `supportsThinking` | Reasoning capability; explicit false preserved |
| `capabilities.effort_tiers` or top-level `effort_tiers` | Selectable levels on adjustable reasoning rows: the advertised subset of `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. `none` is an off switch, not a selectable level. |
| `capabilities.tool_calling` | Explicit `supportsTools`; false can trigger the configured chat filter |
| `input_modalities` | Supported `text`/`image` inputs; vision capability is a fallback |
| `context_length`, `max_input_tokens` | `contextWindow` is the smaller valid limit, or the one available. Raising `context_length` alone cannot bypass a lower input ceiling. |
| `max_output_tokens` | `maxTokens`, capped at the effective `contextWindow` |

**Thinking levels.** On adjustable OpenAI-style routes, Chat Completions uses `reasoning_effort` and Responses uses `reasoning.effort`. Thinking "Off" requests `none` if advertised, otherwise the lowest supported effort. Native Claude Messages uses Claude thinking controls instead. Missing, empty or unsupported effort lists do not create a dial, even for a native Claude model whose name OMP recognizes. A `none`-only list has no selectable level. Unsupported effort names and unknown fields remain in the raw metadata.

**DeepSeek V4 Flash vision.** OMP can strip images despite a model's declared input. The extension lifts that restriction for official, non-custom `ds/deepseek-v4-flash` and `deepseek/deepseek-v4-flash` rows and their recognized generated effort variants only when the original gateway row confirms image support and the mapped input still includes images. A local vision override alone cannot grant this exception to a text-only or third-party route.

**Token limits.** `/omniroute-model` shows the separate limits (`contextLength`, `maxInputTokens`, `maxOutputTokens`) and the mapped OMP values (`contextWindow`, `maxTokens`). For example, a 128,000-token context with a 96,000-token input ceiling and a 4,096-token output limit maps to `contextWindow: 96000` and `maxTokens: 4096`. If neither context nor input limit is valid, the window defaults to 8192 tokens. A missing or invalid output limit defaults to 2048 before clamping. These are placeholders, not model-specific guarantees.

Image, embedding, speech, transcription and rerank models have their own roles or tools, not chat-picker entries. Speech, transcription and rerank rows always report text input and use placeholder limits without recording them in `defaultsUsed` or the fallback counts, because token limits do not apply to them.

### Audio selectors

The `tts` tool reads `modelRoles.speech`; dictation reads `modelRoles.dictation`. Their defaults are provider-qualified local or xAI models. For a gateway ID listed in only one audio role, use `omniroute/<gateway-id>`, for example `speech: omniroute/gtts/default` if listed.

**OpenAI-backed routes:** check both roles, their fallbacks and exact-ID overrides against the [OpenAI retirement schedule](https://developers.openai.com/api/docs/deprecations). The listed `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` models retire January 6, 2027; `gpt-4o-mini-transcribe-2025-03-20` retires January 20; `whisper-1` and the other listed `gpt-4o` transcription models retire February 26. These are model retirements, not removal of the gateway's audio endpoints. Confirm the underlying provider with the operator, refresh discovery and select a supported replacement by its exact gateway ID. A cached listing does not prove availability.

**Transcription-only nodes:** a synced node can list a `speech` twin even when its `supported_endpoints` includes `audio-transcriptions` but neither `audio-speech` nor legacy `audio`. The extension skips that speech row and keeps the transcription selector. A `speech_formats` override alone does not change this. An explicit `{"api":"openai-speech"}` or `{"type":"audio","subtype":"speech"}` override selects speech **instead of** transcription for the entire ID. Use it only after verifying the route.

If **both** `speech` and `transcription` rows for the same ID survive filtering, OMP needs different provider names to select them independently. Only the colliding speech row moves to `omniroute-speech`. For example, if both rows are named `vendor/duplex`, merge these selectors into the [role configuration](#role-configuration):

```yaml
modelRoles:
  speech: omniroute-speech/vendor/duplex
  dictation: omniroute/vendor/duplex
```

Both send `vendor/duplex` unchanged. The companion comes from the main catalog, not another gateway endpoint. After a refresh adds or removes a collision, check the available speech selector with `omp models find omniroute --kind all --json`; `omp models omniroute` hides the companion. `/omniroute-model vendor/duplex` shows the primary transcription mapping. `/omniroute-model omniroute-speech/vendor/duplex` shows the speech mapping and effective `speechFormats`. A vanished companion never silently resolves to transcription. Filters and overrides still use the raw ID, so they cannot address the two rows independently.

If `/omniroute-status` reports an `omniroute-speech` refresh failure, the primary catalog can still be current while the speech selector is missing or cached. Check for a competing `omniroute-speech` discovery entry in `models.yml`: its success does not confirm that the extension updated the speech rows. Retry `/omniroute-refresh` or **F5** and check the speech selector before using it.

**Speech formats.** Fixed-codec routes constrain both the catalog and exact-ID overrides:

- `aws-polly/standard`, `aws-polly/neural`, `aws-polly/long-form` and `aws-polly/generative` support `mp3`, `pcm` and `opus`. A WAV request would return headerless PCM.
- Ollama Phonon (`ollama-local/phonon`), recognized Gemini TTS routes and registered custom Google or Vertex speech rows use `wav` or `pcm`.
- MP3-only routes include `uc/jade`, `hyperbolic/melo-tts`, `minimax/speech-2.8-hd`, registered custom MiniMax and Hyperbolic speech rows, `gtts/default` and `qwen-cloud-token-plan/qwen-audio-3.0-tts-plus`.

Custom routes require `custom: true` and a matching `owned_by` and ID prefix; a name alone is not enough. On constrained routes, a `speech_formats` override can narrow the supported set. If none of its entries match, the fixed set applies. On other routes the override takes precedence but does **not** transcode audio; an incorrect override can leave the filename inconsistent with the bytes. OMP 19.5.1's `tts` tool writes MP3 or WAV and can switch between them when the requested format is unavailable. An absent format list does not mean every format works.

### Other specialty models

Find rerank rows with `omp models omniroute --kind rerank`; use them through pi-ai's `rerank()` or `omp auth-gateway`, not as chat models.

**Images require inline results.** Configure the gateway to return `data[].b64_json` for every image. The extension uses OMP's OpenAI image client, but allows authenticated POSTs only to `images/generations` and `images/edits` under the configured API root. An edit returning HTTP 404 can fall back to the generations route with the input images. Redirects and secondary downloads are refused, including same-origin and signed URLs. The limit is **64 MiB per response** including JSON and base64 overhead, not 64 MiB per decoded image.

Request **1–10 output images** (default 1) for [generation](https://developers.openai.com/api/reference/resources/images/methods/generate) or [edits](https://developers.openai.com/api/reference/resources/images/methods/edit). If the gateway returns more images than requested, the extension rejects the batch before OMP resizes or saves it. This is independent of the chat input setting `OMNIROUTE_IMAGE_COUNT_BUDGET`. Disabling the attached provider stops pending image submissions, including credential retries and edit fallback.

A rejected result can still incur a charge. Check with the operator before repeating the request. Keep outbound network restrictions on the host: the policy applies to calls through the registered OmniRoute image hook, not to unrelated providers, direct SDK adapters or calls made after unloading the extension. Do not reuse a cached model from a different gateway.

### Advanced image editing

Set `OMNIROUTE_IMAGE_EDIT=true` in trusted launch settings and restart from a clean shell. The separate `/omniroute-image-edit` command exposes gateway options that OMP's standard image request does not carry. Run it without arguments for help. Use the interactive TUI, a private writable directory, and a model listed by your gateway. Do not upload confidential images without authorization.

```text
/omniroute-image-edit openai/gpt-image-2 result.png --image source.png --mask mask.png --quality high -- Replace the sky with clouds
/omniroute-image-edit openai/gpt-image-1.5 result.webp --image "refs/first photo.jpg" --image refs/second.png --compression 85 -- Combine the two landscapes
```

Use the raw `openai/` ID, an unused output filename in the working directory, one or more `--image` paths, then `--` and the edit instruction. Reference order matters. Use relative paths with `/`, quoting spaces. The reviewed built-in routes are `gpt-image-1.5`, `gpt-image-1-mini`, `gpt-image-2`, `gpt-image-2.6-flare` and `gpt-image-2.6-sunburst`. Only use options the selected model and deployed gateway support.

| Option | Values |
| --- | --- |
| `--image` | 1–16 local PNG, JPEG or WebP references, at most 20 MiB each |
| `--mask` | Optional PNG with alpha, at most 4 MiB, same dimensions as the first PNG reference |
| `--format` | `png`, `jpeg` or `webp`, matching the output filename (`.jpg` and `.jpeg` are JPEG) |
| `--quality` | `auto`, `low`, `medium`, `high` |
| `--compression` | 0–100, JPEG and WebP only |
| `--size` | `auto` or a supported `WIDTHxHEIGHT` |
| `--background` | `auto`, `opaque`, `transparent` |
| `--input-fidelity` | `low` or `high` for GPT Image 1.5, `low` only for 1 Mini. Omit it for the 2 series. |

Use the canonical working directory, not a symlink. Inputs must be ordinary files, not symlinks or hard links. On POSIX, use directories and files that are not group- or world-writable. Paths use ASCII letters, digits, spaces, `_`, `-` and internal dots. The output must not exist. Publication uses a hard link; Windows needs staging on the same volume as the profile. The command checks image container structure and dimensions, not decoded pixel validity. Export motion photos or multi-picture JPEGs as one still image; trailing media is rejected so it is not uploaded unintentionally.

Check the files, target and cost warning before confirming. The editor requires a successful in-process catalog read and an exact, non-stale OMP listing. An offline cache alone does not authorize an upload. A model, session, credential, input or destination change can invalidate consent. After upload, a refresh failure, last-good catalog or equivalent replacement row alone does not prevent saving the result. The model route, active provider, session, working directory and safe destination must still match.

References and mask share a 32 MiB input limit. Each image is bounded to 16 megapixels. The command makes a single authenticated `POST /v1/images/edits` with a five-minute deadline. It accepts one inline image, up to 32 MiB decoded. There is no secondary download, redirect, automatic retry or fallback to generation. A timeout or failed local save may follow an upstream charge: **do not resubmit without checking**. The chat privacy and reported-cost switches do not cover this upload.

### Inspecting catalog rows

Run `/omniroute-model` with no argument in the TUI. Since OMP 19.6.1, clients that expose `searchSelect` offer a live searchable list. Earlier hosts and clients without that control use paged selection and a search dialog. Browsing uses a snapshot of the last successful discovery. Search and pagination make **no gateway requests**. Choosing a row inspects it without changing the active model. Health uses the original gateway ID and the mapping is rechecked after the lookup. Outside an interactive client, supply the ID directly.

Search is case-insensitive. Combine words and filters with spaces; all must match. A word matches the model name, ID or full selector. Examples:

| Query | Results |
| --- | --- |
| `provider:cc family:sonnet tools:yes vision:yes` | Claude Code vision rows with explicit tool support |
| `kind:chat reasoning:high context:128k price:known` | Adjustable high effort, at least 128,000 mapped context tokens and an estimated price |
| `status:rejected` | IDs excluded by discovery, without retaining rejected payloads |
| `kind:speech` or `kind:transcription` | Speech or dictation, including both sides of shared IDs |
| `change:added` or `change:changed` | Current entries from the most recent meaningful change, not every change since startup |

`provider:` matches the gateway prefix or owner. `family:` matches the ID or family field. `kind:` also accepts `embedding`, `image`, `tts`, `stt` and `rerank`. `tools:` accepts `yes`, `no` and `unknown`; `vision:` accepts `yes` and `no`. `price:` accepts `known`/`estimated`, `unknown` and `variable`. Use `context:1m` for a million tokens, `status:accepted` for mapped rows, or `change:any` for both additions and changes.

For chat rows, `reasoning` distinguishes gateway declarations from the mapped dial. `reasoning:yes` and `reasoning:no` filter mapped support, `reasoning:fixed` finds locked aliases (including `no-think/`), `reasoning:none` finds fixed-off selectors, and `reasoning:always` requires an explicit always-on declaration. An effort such as `reasoning:high` requires an adjustable level. An advertised `none` can map to a wire request without proving the provider honors it. MiniMax M3.1 Flash may have adaptive thinking and a low effort floor forced by `MINIMAX_M31_FORCE_ADAPTIVE_THINKING` on the gateway. Compare `/omniroute-last` with the [health sample](#doctor-and-health), not with an assumed server flag.

The last successful accepted rows and mapping metadata are kept in memory for `/omniroute-model`. Rejected valid IDs retain rejection reasons, not their raw payloads. `/omniroute-status` counts malformed rows/IDs, accepted-ID duplicates, include/exclude filtering, unsupported types/inputs, and explicit lack of required tools. Each skipped row counts under its first rejection; one ID can accumulate distinct reasons, including a discarded duplicate after an accepted row. Malformed IDs contribute only to counts.

Fallback context/output counts are grouped by chat, embedding, and image kind. They count use of the defaults, not input ceilings or output clamping. Inspect a model's `defaultsUsed`, then supply verified `context_length`, `max_input_tokens` or `max_output_tokens` through an [exact-ID override](#exact-id-overrides). OMP's public model schema cannot preserve arbitrary custom fields; these diagnostics are process-local, unavailable after restart until discovery succeeds, and retained on discovery failure.

## Pricing and reported costs

`pricing.input`, `output`, `cached`, and `cache_creation` use USD per million tokens, matching OMP directly. When absent, OpenRouter-shaped `prompt`, `completion`, `input_cache_read`, and `input_cache_write` use USD per token and are multiplied by 1,000,000. Explicit zero is preserved.

- **Estimated:** usable input/output token rates, not a settled bill. Missing cache rates are recorded separately.
- **Unknown:** missing input/output pricing or credit metering, labeled `[price unknown]`.
- **Variable:** routing aliases/combinations, labeled `[price variable]`; a first-target price is not a fixed bill.
- **Reported:** an explicit USD amount for one attempt, including zero, from the signals below.

`auto/*`, `combo/*`, `owned_by: "combo"`, and explicit variable-pricing metadata identify variable routes. OmniRoute's bare `auto` row is covered by its `owned_by: "combo"` metadata. Other aliases need explicit metadata or `OMNIROUTE_VARIABLE_PRICE`; names alone are not reliable.

**Long-context estimates.** For estimated models, `/omniroute-model` shows a valid `pricing.long_context` tier as `cost.longContext`. OMP compares the prompt size, including cache reads and writes, with `inputThreshold`. The tier applies **above** the threshold, or **at or above** it when `inclusive: true` maps to `inputThresholdInclusive: true`. Its rates apply to the whole request, not just the excess tokens. Omitted input and output rates inherit the corresponding flat rates after exact-ID overrides. With extended context off, OMP 19.5.1 can cap the working context window at this pricing threshold.

**Cache rates.** For reads and writes separately, estimates use the active tier's explicit cache rate, then the explicit flat cache rate, then the effective input rate. Zero is an explicit price; a missing rate is not free. For example, at $4 per million input tokens with no cache rates, 200,000 uncached plus 100,000 cached input tokens cost an estimated $1.20 before output. Missing-rate diagnostics still identify the omitted fields.

**Credit metering.** Rows owned by `kiro` or `kr` (`owned_by`) are marked `[price unknown] [credit-metered]`. A nominal token price is not a tariff for a request billed in credits. Even a local rate or `estimated` override cannot turn these rows into token-priced models. `usage.provider_credits` records the measured quantity, not dollars. The extension never converts credits to USD or adds them to a reported cost.

Unknown and variable models use zero-valued numeric placeholders and no long-context tier. **Zero placeholders do not mean free.** OMP 19.5.1's public custom-model configuration lacks `pricingStatus`, so native displays can classify even an explicitly zero-priced row as unknown. Use `/omniroute-model` for the extension's classification.

### Reported chat costs

By default, inspection records reported costs without replacing OMP's estimates. Set `OMNIROUTE_REPORTED_COST=true` to apply the reported total independently to each attempt, even with inspection off. The extension uses the following precedence:

1. **Semantic cache hit with zero incremental cost.** `X-OmniRoute-Cache-Hit: true` or `X-OmniRoute-Cache: HIT` together with `X-OmniRoute-Response-Cost: 0` means this attempt cost $0. Inspection ignores the replayed call's original USD and `provider_credits` rather than showing a new debit. A hit flag alone, a zero header alone, and ordinary prompt-cache reads do not establish this.
2. **USD ticks.** `usage.cost_in_usd_ticks` divided by 10,000,000,000. For example, 25,000,000 ticks is $0.0025.
3. **USD.** `usage.cost` in dollars.

The two usage fields must be finite, nonnegative numbers. Inspection reads streamed Chat Completions, Responses and Claude Messages usage envelopes. A later valid value at the same priority wins, including zero. Without a recognized signal, the estimate or unknown placeholder remains. `X-OmniRoute-Cost-Saved` is the cost avoided, not a charge or a refund. It is recorded separately, including an explicit zero, and never changes OMP totals.

Inspection is on by default. Estimates use the dispatched model's prices, not a newer catalog entry with the same ID. Each retry starts with fresh cost observations, even with inspection off. See [cache limitations](#cache-limitations-and-troubleshooting) for sessionless dispatch and upgrades.

For translated Claude usage in Chat Completions and Responses, inspection and discarded-attempt accounting count `cache_creation_tokens` and `cache_write_tokens` as the same writes, not two charges. `cache_creation_in_prompt: false` means the writes are additional to the prompt count. Otherwise writes are separated from the inclusive input count and priced once.

A valid `cache_creation` breakdown in usage or its token details splits those writes by lifetime. Estimates price one-hour writes at twice the input rate and five-minute or unattributed writes at the normal cache-write rate. An invalid or inconsistent breakdown does not change the aggregate write count or add charges. This applies to inspected estimates and discarded attempts without a reported price; it does not rewrite the delivered reply's usage or total.

On OMP 19.5.1, **all chat requests through the extension's hook or scoped adapter reject redirects**, including Chat Completions, Responses and Claude Messages with inspection and all other controls off. The guard does not name the destination; the host may word the final failure differently. This guard does not cover transports that bypass the hook and adapter, including native specialty requests.

OMP’s outer dispatcher owns the provider concurrency permit and `beforeDispatch` check. The extension does not acquire them a second time. Bounded socket cleanup can outlive a completed logical request by up to 2.5 seconds; the permit does not strictly count still-draining sockets.

No extra billing request is made. OMP's cost buckets receive proportional shares of a positive estimate, scaled to the reported total. With no positive estimate, the total goes in the input bucket. This keeps sums consistent; the split is not a reported breakdown, and token counts do not change. Specialty requests are not intercepted. Use gateway/provider accounting for a complete bill.

**Live cost limit (stock OMP through 19.7.0):** OMP journals discarded attempts separately but its live `session.maxCost` gate meters the final stream result. A $0.004 discard and $0.001 replacement can record $0.005 while the live gate sees only $0.001 and allows another call under a $0.003 cap. The extension does not add the discard to the replacement a second time. Do not rely on the live gate as a hard spending limit.

## Exact-ID overrides

Copy [overrides.example.json](../overrides.example.json), replacing its key with an exact ID already in the gateway catalog. For example, if the catalog contains `fixture-chat`, this overrides only that ID:

```json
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

Relative paths are accepted and resolve from OMP's working directory. There is no absolute-path validator; an absolute path avoids ambiguity when launching from another directory.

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
| `pricing` | Finite nonnegative numbers for `input`, `output`, `cached`, `cache_creation`, in USD per million tokens |
| `pricingStatus` | `estimated`, `unknown`, `variable` |

An `api` alone selects its corresponding kind. For example, `{"api":"openai-speech","speech_formats":["wav"]}` declares a WAV speech route, `{"api":"openai-transcriptions"}` is equivalent to `{"type":"audio","subtype":"transcription"}`, and `{"api":"openrouter-rerank"}` selects `type: "rerank"`. If you supply multiple declarations, `type`, `subtype` and `api` must agree.

Use a regular JSON file of at most 256 KiB. On POSIX, named pipes (FIFOs) are rejected without waiting for a writer. Nonregular files, unknown fields, prototype keys, unsupported values and contradictory declarations fail the refresh, leaving the prior catalog under OMP's cache policy. Overrides cannot insert absent models, rename IDs, change destinations, set credentials/headers, or execute commands.

`/omniroute-doctor` validates a configured file even when catalog access fails. Missing, unreadable, invalid, and oversized files produce actionable errors naming `OMNIROUTE_OVERRIDES_FILE`, without exposing local paths or invalid contents. Correct the file/path (relative paths use OMP's working directory), or unset the variable if overrides are no longer needed.

Override keys are audited against unique **raw catalog IDs before local filtering**. Status and the footer warn about unmatched keys; doctor exposes `overrides.matched` and `overrides.unmatched`, with an optional `suggestedId`. For example, an override key `omniroute/vendor/chat` suggests `vendor/chat` only when the former is absent and the latter exists. An exact raw ID beginning with `omniroute/` always wins. Keys are never rewritten, and missing models are never inserted. If catalog access fails, doctor reports file validity without claiming match counts.

Overrides apply before capability filtering. Explicit reasoning/vision overrides take priority over raw metadata. Native chat API overrides still use the wrapper if its features are enabled. `estimated` cannot turn missing input/output rates into known prices. Overrides are operator assertions, not proof the upstream supports the capability. Run `/omniroute-refresh` after editing; `/omniroute-model` separates the original row from overrides.

## Usage dashboard

OMP's built-in `/usage` summarizes the account readings in Notes. “No quotas reported” means OMP has no actionable key-wide quota rows to display. It does **not** mean the upstream accounts have no limits, or that the key is unlimited.

Run `/omniroute-usage` in the interactive terminal or Tern. Use **Left/Right** or **Tab/Shift+Tab** to switch tabs, **Up/Down** to select a row, **Enter** to inspect it and **Esc** to go back or close. **Page Up/Down** and **Home/End** navigate long lists. **R** refreshes the displayed report.

- **Overview** shows the most-used known window for each upstream provider. **Accounts** lists individual windows and distinguishes multiple connections to the same provider with numbers local to the snapshot. Read these as raw readings, not usable gateway capacity. Missing amounts stay unknown.
- **Budgets** separates key, scoped and metered counters. Inspect a row for reset details, including rolling-window caveats.
- **Spend** defaults to 30 days. Press **1**, **2**, **3** or **4** for 1, 7, 30 or 90 days respectively.
- **Sessions** opens recent gateway sessions. **C** switches between recent sessions and the [verified current session](#gateway-sessions-and-scoped-spend).

Overview, Accounts and Budgets share one snapshot per open dashboard. A refresh of any of those tabs replaces that snapshot. Spend and Sessions load separately on first use, including when opened directly via `/omniroute-spend` and `/omniroute-sessions`. Switching back reuses a loaded report until you refresh or close. A missing permission on one source does not prevent opening the other tabs. [Live quota refresh](#usage-permission-and-reverse-proxies) is off by default and can incur charges when enabled.

For JSON even in the interactive UI, use `/omniroute-usage json`, an explicit spend range such as `/omniroute-spend 30d`, or a session query such as `/omniroute-sessions --limit 20`. Hosts without custom views return the underlying JSON report instead of opening the dashboard.

## Usage permission and reverse proxies

By default, `/omniroute-usage` and OMP's native usage polling query only legacy usage. It reads stored provider quota snapshots. A refusal or missing legacy route does **not** trigger a self-service status request. Doctor also skips `/v1/me/status`; `self-status: unavailable` means its permission is unknown, not denied. Sessions and range-based spend use separate routes and are unaffected.

**Opt in only if you accept possible inference charges.** Set `OMNIROUTE_LIVE_QUOTA_REFRESH=true` in trusted launch settings to allow `/v1/me/status` for doctor, manual usage **and automatic OMP polling**. This GET has no cache-only mode on the reviewed gateway. With shared-account access, a missing or stale snapshot can trigger an upstream quota check, including live inference. For example, the Anthropic API-key check sends a fixed `hi`, not your chat prompt. Polling can incur costs even when you do not run a command.

With that opt-in, the usage reports consult two independent sources with the same effective key. Neither permission is required for inference. The OmniRoute `release/v3.8.56` source defines these access rules:

| GET | Key permission | What it can report |
| --- | --- | --- |
| `/api/usage/om-usage?format=json` (legacy) | `allowUsageCommand` | Personal spend windows. Shared provider snapshots additionally require `self:account-quota` or a management scope. |
| `/v1/me/status` (opt-in self-service) | `self:usage` | Budget-period spend, token totals, list price and key limits. Shared `accountQuotas` additionally require `self:account-quota` and are subject to provider sharing settings. |

A key with `self:usage` can get status even when legacy usage returns 403, and a legacy-only key can still get its snapshot. If one source fails, the report keeps the other source's usable data and notes the gap. If neither yields a usable report, check authentication (401), the relevant permission (403), endpoint availability or forwarding (404), and gateway errors. A valid empty snapshot means no usable data, **not zero usage**. Missing account snapshots can mean no permission or nothing to report. The extension never retries with a different key, grants access or requests management credentials.

For an API root ending in `/prefix/v1`, forward both `/prefix/v1/me/status` and the sibling `/prefix/api/usage/om-usage?format=json`. Inference, catalog and other `/v1/me/*` routes stay under `/prefix/v1/`. Preserve `Authorization`, query strings and SSE; do not redirect API traffic to a dashboard login. There is no separate usage origin. For [video delivery](#video), also forward the returned media and Fal artifact routes, including `/prefix/api/v1/media/<id>` and `/prefix/api/v1/fal/jobs/<job-id>?artifact=<artifact-id>` when used.

### Reading limits and resets

- **Personal spend** uses daily, weekly and rolling five-hour USD windows. If daily readings straddle a rollover, the later reset determines which whole window to use; yesterday's block does not carry into today's counters. Without a configured five-hour limit, OmniRoute skips that spend scan. A zero for this disabled window is unmeasured.
- **Rolling five-hour limit:** `/omniroute-usage` shows when the **oldest charge expires**, not when the key unblocks. With a $5 cap, $1 spent at 09:00 and $5 at 10:00, the 14:00 expiry still leaves $5 blocking the key. Native usage retains the spend and limit status but does not offer that expiry to OMP's reset scheduler. Independent fixed reset times still apply.
- **Weekly enforcement** can differ from a connection-specific legacy measurement. When windows disagree, self-service supplies the spend, cap, block and reset together. A legacy cap that rounds to the same self-service value at six decimal places retains its extra precision. If self-service is skipped, denied or omits the weekly limit, the legacy weekly reading is informational only, not a native block or reset candidate. If the self-service week expires between probes, neither the expired reading nor a newer legacy reading establishes the current week's enforcement. Refresh usage after the reset.
- **Self-service budgets** can enforce daily, weekly and monthly caps at the same time. Read each against its own spend and reset. A matching budget and `usage.cost` summary count as one reading unless their reset times conflict. Different reset times mean separate readings, even for two weekly entries. With no active budget, monthly spend is not itself a cap. Token totals can include input, output, cache reads/writes and reasoning; list price is not an additional charge.
- **Budget rules** (`source: budget_rule`) separate personal allowances from shared group pools. `/omniroute-usage json` shows sanitized labels and distinct opaque identifiers. A lifetime `total` does not reset. These are priced counters, not key-wide permission decisions: a rule can run in shadow mode, an eligible flat-rate route can still work, and a fail-closed unpriced request can block metered calls below the visible cap. Native OMP reports summarize these counters, never using them as reset candidates. They require the existing [self-status opt-in](#usage-permission-and-reverse-proxies).
- **Blocked allowance** takes precedence over arithmetic. For the primary metered budget, the matching enforcement row's `exceeded` flag takes precedence over `usage.cost` for both `true` and `false`. If the gateway flags a window as exceeded, it has no usable headroom even if measured spend is below the limit, for example when pricing fails or unpriced usage blocks the key. Conversely, a rounded USD or request counter can equal its cap while `exceeded: false`. The measured values remain visible, but remaining allowance is unknown rather than an inferred block. Fractions are bounded to 0–1; missing values remain unknown and zero limits are never divisors.
- **Expired readings:** a fixed window whose reset has passed by the time the checks finish is informational only, even if it expired before polling began. Its old counters cannot establish current headroom, exhaustion or a scheduled reset. Refresh usage for the new window.
- **Sliding minute quotas:** the reported time is a bucket edge, not an unblock deadline. The previous minute still contributes with decreasing weight. For example, 3,000 tokens in the previous bucket still count as 1,500 halfway through the next minute, above a 1,000 TPM limit. Native usage can show a key-wide minute limit but does not offer that edge to OMP's reset scheduler.

Use **`/omniroute-usage` for detail**. It separates spend, budgets, token and request limits, scoped limits and shared accounts. A counter without a unit is not a percentage. If requests are unpriced, list price is a **partial subtotal**, even when it reads $0.

**Shared accounts:** a refreshed window can replace a cached reading. If the refresh omits another window on that account, treat its retained reading as unconfirmed, even if it shows exhaustion. An account marked stale can have no usable windows in the refresh; the warning still applies to cached readings. For the same window, a raw overage above 100% remains visible even when another source caps it at 100%. Raw snapshots do not account for gateway cutoff reserves.

**Native usage bars and reset scheduling** use actionable, capped key-wide limits. Uncapped accounting rollovers, shared accounts, provider/model limits and metered budgets are informational notes, not native reset candidates. An exhausted metered budget can still block paid routes while an eligible flat-rate subscription remains usable. OMP can apply a longer exhausted key-wide window's later reset to shorter ones. For `/schedule <when> reset`, check the key-wide resets first; use an explicit time for a particular route.

Usage labels strip terminal controls and redact credential echoes before truncation. Opaque account and quota IDs distinguish raw identities even when labels look alike. Named identities survive response reordering; anonymous snapshots without a connection ID use position-dependent identifiers.

### Key-scoped spend (`/omniroute-spend`)

With no argument or a time range, `/omniroute-spend` reads `GET /v1/me/usage?range=…` under the configured API root. This is a separate endpoint from `/v1/me/status`: it needs the `self:usage` scope **and** the `QUOTA_SELF_PANEL` feature flag. A 404 can mean an unsupported build or disabled flag; it does not establish that status is unavailable.

The report shows request and token counts, billed cost (`costUsd`, $0 for flat-rate subscriptions) and the same usage at list price (`listPriceUsd`). Totals can be partial for unpriced requests or when the range exceeds gateway retention. The report shows at most 20 providers and 10 models. `byModelTruncated` also covers omitted rows such as unsafe path-like labels; visible subtotals may not add up to the total. Daily series are not shown.

The label always shows the requested period. If the gateway returns a conflicting or invalid range, the report warns that the totals may cover another period without displaying the unexpected value. An omitted range does not trigger this warning.

### Gateway sessions and scoped spend

Session and project reports use `GET /v1/me/sessions` (OmniRoute 3.8.54+, `self:usage`) rather than the key-wide spend endpoint. They do not need `allowUsageCommand` or `QUOTA_SELF_PANEL`. For `/omniroute-sessions <id>`, use the gateway's session `id`, not an OMP conversation ID. `GET /v1/me/sessions/<id>` supplies recent request metadata such as cached tokens, latency and time to first token when available. The reviewed gateway returns up to 50 recent requests; these are not a complete billing history.

```text
/omniroute-sessions --limit 10 --offset 0 --sort cost --order desc
/omniroute-sessions --project "Client App" --client omp --from 2026-12-01 --to 2026-12-07T23:59:59.999Z
/omniroute-sessions current
/omniroute-spend session
/omniroute-spend project
/omniroute-spend project "Client App"
```

Use these flags on the **list** form of `/omniroute-sessions`:

| Flag | Meaning |
| --- | --- |
| `--limit` | Rows per page, integer 1–100 (default 20) |
| `--offset` | Rows to skip, nonnegative integer (default 0) |
| `--sort` | `lastSeen` (default), `firstSeen`, `tokens`, `requests` or `cost` |
| `--order` | `asc` or `desc` (default) |
| `--project`, `--client` | Exact gateway project (up to 120 characters) or client (up to 40 characters), not a path. Quote names containing spaces. |
| `--from`, `--to` | Inclusive bounds on **last seen**. Use a date (UTC midnight) or an ISO timestamp with `Z` or an explicit offset. These select sessions, not individual requests within them. |

A list is one page. Keep filters and ordering fixed and increase `--offset` by the page size to continue. A changing roster can move rows between pages. The gateway receives filter values in the query string; use non-sensitive names, never credentials. Reports can include project and client names, gateway IDs, model names and usage for **other conversations sharing the key**.

`/omniroute-sessions current` and `/omniroute-spend session` use the **verified primary provider session's** opaque tag (`clientSessionId`) and its OMP-resolved credential. Side requests, including titles, task labels and advisor calls, can have their own IDs even without a parent ID. They do not replace the primary ID or its credential.

A new or resumed transcript alone does **not** establish the provider session. `/fresh` and `/clear` can rotate its ID without changing the transcript. Reopening the same file does not restore a verified ID. Wait for OMP to dispatch a **foreground OmniRoute chat request with the session's provider state map and main-loop request trace** before asking for current-session or inferred-project spend. This also works for opaque IDs such as `--provider-session-id lineage`; the ID need not be a UUID or match the transcript. Starting a turn, running `/btw`, sharing a map with an advisor or sharing an ID with a judge is not enough.

A verified `/tan` clone uses its own provider map and child attribution without taking over the parent's binding, even before the parent's first turn on resume. Immediately after `/fresh`, a traced clone with a separate map and a cache key matching its rotated parent ID can run when there is exactly one eligible reset parent. Ambiguous clones are refused. The child does not establish the parent's ID or credential pin: current-session reports still need the parent's next foreground request.

After `/fresh`, a mapless `/handoff` can use the current provider ID from the active compaction to distinguish the parent from a retained task. This evidence lasts only for that compaction and does not establish the new primary ID or credential pin.

**Tagged coverage only:** even a complete `/omniroute-spend session` result covers requests tagged for that provider session, not necessarily the full transcript. Requests made with all interception features off lack the extension's tag. Turning interception back on does not recover them.

`/omniroute-spend project` infers a project from that exact session, not your working directory. The gateway must return one matching row, report `total: 1` and not report a nonzero offset. If it omits the total or the match is ambiguous, supply the project's non-sensitive name explicitly. A project name echoing a known key is not reused in a query URL.

**No exact scope, no totals.** If ownership is ambiguous across agents or registries, attribution is unavailable, the gateway ignores the scope filter or there is no exact match, current-session commands do not guess a session, reuse a previous ID or substitute a key-wide total or zero spend.

Scoped spend uses gateway session counters and request-time costs, not a `30d` range, a list-price estimate or a sum of recent request samples. Project spend reads at most 10 pages of 100 sessions in `firstSeen` ascending order. Lookups share the configured timeout and a 5 MiB response budget. Overlapping pages are deduplicated by gateway ID, but pagination is not an atomic snapshot. Treat incomplete coverage, missing counters or unpriced requests as partial data, not settled totals.

## Doctor and health

`/omniroute-doctor` validates the configured endpoint and any local override file. Override-file errors do not suppress the network checks. Doctor sends GETs to the gateway, not a test prompt or management request. With [live quota refresh](#usage-permission-and-reverse-proxies) enabled, the gateway can nevertheless run billable upstream inference.

Starting a new doctor check cancels its predecessor, not independent usage or spend commands. A retired session's checks do not start further pages or optional probes. Cancellation cannot undo a request the gateway has already received.

`gateway` separates the reported deployment version from the catalog schema, freshness and completeness. `declaredTransports` counts distinct IDs for each recognized endpoint or API declaration; an ID can support several. Capability counts distinguish explicit yes, explicit no and unknown per usable row. `inferredChatRows` is separate from a declared protocol. `permissions` records the result of each read, not a list of grants. `bearer: mixed` means a protected read succeeded and another probe rejected the key. No inference route is verified by these checks.

`roles` compares the active selection, effective OmniRoute role selectors and local OMP candidates with the same catalog GET. Check `settings` first: `effective` means session-scoped settings were available, `registry` means only the registry's settings were visible, and `unavailable` is not an empty role assignment. On hosts with session presets, inspect the selected preset and any applied, cleared or shadowed edits. Resolution to another provider is reported without naming that provider's model. The report does not change roles, refresh remote accounts or select a replacement.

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

For a known ID, `/omniroute-model` combines local discovery metadata with a read-only health lookup. After the lookup it reads the latest accepted catalog, so a healthy response cannot restore a row removed or filtered during inspection. The raw row is a bounded preview; `rawMetadataOmitted: true` indicates omitted content, not missing model capabilities. Use the mapped fields for token limits and pricing. Health can be absent even when local mapping is available.

Look for the observation time and, for a cooling model, the suggested retry delay (`retry_after`) in **seconds**. The gateway rounds up to the next whole second, so a remaining delay of 6,001 ms appears as `retry_after: 7`. An absent delay is unknown, not an instruction to retry immediately. Health does not automatically change model selection or retry a turn.

The gateway can also report whether requests for `reasoning_effort=none` appeared to be honored (`none_honored`), with sample size (`none_sample_size`) and window in hours (`none_window_hours`). A negative result means reasoning was observed in the sample; a positive one is not a promise for the next request. Missing or insufficient evidence is **unknown**, not `false`. This is a gateway observation, not an inference test, a per-key guarantee or a change to the [thinking choices](#native-chat-protocols) OMP exposes.

## Inspector, alerts, and request controls

`/omniroute-last` shows the latest inspected chat request in the active OMP session. Switching sessions does not show the previous session's last request. For a longer view, `/omniroute-requests` reads a **shared, in-memory history of up to 50 requests per model registry**, newest first. It is not a gateway report or a persistent audit log.

| Command | Selection |
| --- | --- |
| `/omniroute-requests` | Most recent 10 across the registry |
| `/omniroute-requests last N` | Most recent `N` across the registry, integer 1–50 |
| `/omniroute-requests failed` | Retained errors, aborted requests and HTTP statuses of 400 or higher across the registry |
| `/omniroute-requests current` | Retained requests owned by the current conversation, including side requests that used a different wire tag |
| `/omniroute-requests summary` | Aggregate evidence for the last 50 inspected requests across the registry |
| `/omniroute-requests summary current` | Restrict that same retained window to this conversation |

The summary separates reported USD, estimates and unknown costs for delivered and failed final attempts. Discards are independent, not a surcharge on the replacement. Missing observations are not zeros. Gateway semantic cache hits and misses are different from prompt-cache read/write token counts, and reported savings are not a refund. Partial history cannot establish a complete session bill.

On supported OMP versions, `providerLatches` identifies changes that can affect subsequent requests, such as a strict-tools fallback, disabled cache controls or an image-size limit. These events can explain a changed prompt prefix; they do not prove a miss. `requestedReasoning` describes recognized effort or mode fields in the outgoing JSON, not a server-side verdict. If the serialized body is not a string or exceeds 32 Ki UTF-16 code units, `preparedReasoning` can instead record the SDK's prepared settings. They may differ from what was sent. No request body is retained.

Inspection records metadata such as agent kind, opaque session tag, model and routing identifiers, request ID, status, outcome, timing, tokens and cost provenance. It does not collect prompts, completions, tool arguments, raw OMP session IDs, API keys, cookies or arbitrary headers as history fields. Known environment and effective key echoes are redacted before shortening gateway labels, including streamed identifiers and allowed rate-limit headers. Forwarded rate-limit headers are available in `/omniroute-last`, not the shared history.

**Metadata can still identify activity.** Redaction is not a general secret scanner. Other sessions sharing the registry can see retained metadata, and stable tags allow correlation. `/omniroute-controls inspect off` stops new inspection, not access to previously captured records. It does not erase gateway logs or disable attribution when other interception features are on.

`elapsedMs` covers the request. `ttftMs` measures time from request start to the first delivered nonempty text, thinking or tool-call delta, including prior waits. Headers, keepalives, empty deltas and discarded responses are not first tokens. Without a matching delta, the inspector can use OMP's reported time to first token; missing timing is not zero.

`retries` summarizes OMP retry notifications, including HTTP retries that may not be billed. `count` counts notifications, `delayMs` sums scheduled waits (not measured sleep), and `reasons` groups HTTP statuses and categories such as timeout or overload, not raw error text. This is not a count of all gateway failovers. Do not add `discardedAttempts` to the retry count; the two can describe the same retry.

Compare `estimatedUsd` (when known, before adjustment), `reportedUsd` and `reportedCostSource` (`usage.cost_in_usd_ticks`, `usage.cost` or `cache-hit`) with `ompTotalUsd` (the amount OMP receives). `providerCredits` records credit units; `costSavedUsd` records avoided USD. Neither is added to the charge. See [reported chat costs](#reported-chat-costs) for precedence.

When OMP discards an attempt and retries, `discardedAttempts` records the count, reasons (`empty-completion`, `provider-error`, `other`), discarded tokens and the sum of reported USD when available. With reported-cost accounting on, a billed empty completion can contribute a discarded charge even with **zero tokens**. If it reports $0.004 and its replacement reports $0.001, the replacement carries $0.001, not $0.005. With accounting off, OMP keeps its own estimates. The session can cost more than the final reply.

A retry notification is not a new request. Cancelling during backoff before replay can leave the interrupted attempt's reported charge on the aborted result, not a second discard. Once a new request starts, its status, request ID, usage and reported cost are separate, even if it fails before streaming.

Inspection retains observed usage such as Messages `message_start` counters if an interruption clears the native result. The estimate can be partial. If a stream fails or is cancelled before any counters arrive, missing tokens and `estimatedUsd` mean **unknown**, even if `ompTotalUsd` is zero. Explicit zero counters remain distinct from absent usage.

If the gateway opens a slow stream with a synthetic keepalive, it does not count as the response model or request ID. Routing fields the gateway omits remain absent.

`servedModel` comes from routing headers when available; `responseModel` is the model name the response itself carries (a chat chunk's `model`, a Responses `response.model`, or a Messages `message.model`) and may merely be an alias. `observedResponses` counts OMP response callbacks, not every internal attempt/failover. Some failure metadata is unavailable. `gatewayCostHeaderUsd` alone is diagnostic: it can be an estimate or an unpriced zero. Embedding, image, speech, transcription, rerank, native judge, gateway search and video requests are not inspected.

`requestedTier` reports the outgoing tier or speed (`not-requested` if the observed payload omitted it). `servedTier` is the response-reported tier or speed, not confirmed service. `unknown` means no recognized tier was observed in this response; that can follow an error, an unrecognized value, or a response that carries no tier field, so one `unknown` does not establish how a route behaves. Some Codex responses report `default` even when a different tier was requested. The reported value, the requested value, and a successful reply are not proof of billing, of the tier actually served, or of a downgrade.

Within an attempt, malformed JSON, terminal `[DONE]` events and non-object payloads do not clear previously observed cost or routing identifiers.

After the first successful baseline, catalog changes track additions/removals and changed limits (including the mapped image-count budget), capabilities, transports, or pricing. Speech and transcription rows with the same ID count separately. Unchanged results and raw field ordering do not notify. Alerts contain counts; `/omniroute-changes` identifies affected audio twins by kind and full selector, even when their names match. Both baseline and latest change are process-local, not an audit log. Disable notifications with `OMNIROUTE_CATALOG_ALERTS=false` or `/omniroute-controls alerts off`.

```text
/omniroute-controls sticky on
/omniroute-controls private on
/omniroute-controls
```

`sticky` controls [session affinity](#request-attribution-and-rate-limit-visibility-omniroute-3854) separately. `/omniroute-controls private on` turns on all three chat controls below together. `/omniroute-controls private off` turns all three **off**, not back to their previous values. You can still change each individually.

| Control | Request header when on | What it asks the gateway to do |
| --- | --- | --- |
| `cache-bypass` | `X-OmniRoute-No-Cache: true` | Bypass the semantic cache, not OMP's model catalog cache |
| `memory-bypass` | `x-omniroute-no-memory: true` | Skip memory and skills injection |
| `no-log` | `x-omniroute-no-log: true` | Omit request and response payloads from call logs |

All three default off. Bypassing cache or memory can increase cost or change the context the model sees. **`private` is not a privacy guarantee.** It does not disable inspection, session attribution, or upstream logging, and it does not change server settings. Unsupported gateways may ignore the headers. Even when OmniRoute honors `no-log`, it retains call metadata such as timestamp, model, status, duration, and token counts.

## Cache limitations and troubleshooting

OMP caches extension catalogs by provider name without an extension configuration-specific key or cached-row transform (observed through 19.4.0). The extension requests online discovery at session start, but an outage can restore models from an earlier configuration. New filters, capability requirements, variable-price patterns, or transport settings may not apply until discovery succeeds. `omp models` can use a cached roster without opening a session. Raw metadata, request history, doctor checks and change baselines are not persisted by the extension.

**Warm CLI cache on OMP 19.5.1.** The extension checks the active profile's **standard** model cache for dispatch ownership even without `session_start`. A native-only roster keeps native dispatch. When upgrading from extension 1.8.1, a legacy `omniroute-chat` roster uses the scoped Chat Completions adapter. Both paths can use a warm cache without rediscovery or rewriting its payload, authority or freshness. This does not establish warm-cache support on OMP 19.4.4. Offline listing needs no connection; inference still needs a reachable gateway.

**Mixed caches and selections:** an old selection can outlive a refresh that returns native models. Native requests retain interception or are refused rather than sent unprotected. OMP can reject a stale custom API before dispatch. If legacy and native rows coexist, run `/omniroute-refresh` in an idle interactive session, reselect a current chat model in affected sessions and check interception readiness before relying on controls or native speed settings.

A one-shot host that cannot register hooks after startup can stay on the scoped adapter after online discovery. An SDK registry's custom cache path is not visible to the extension at startup; sessionless `streamSimple` on its legacy rows may require an online refresh first. See [SDK cache and selection limits](compatibility.md#sessionless-upgrades-on-omp-1951).

**Concurrent SDK registries:** a shared path, gateway URL, model ID or OMP-generated session ID does not prove which registry owns a CLI request. The extension refuses ambiguous cached chat and image requests rather than using another registration's controls. A private cache can contain models missing from the standard cache. If overlapping registrations load the same source path, removing one and loading a third does not resolve ownership of a retained row. The conflict can persist until the last overlapping registration unloads. This check does not identify or validate the credential OMP selected. Refresh online and use a newly discovered row, or run independent registries in separate processes.

Let queued and running requests finish before clearing or reloading provider registrations. OMP can look up a native hook only after a concurrency slot opens. A readiness check cannot guarantee later dispatch or inspect a [separate SDK hook table](compatibility.md#session-identity-and-sticky-routing). Use separate processes for strict isolation.

**After changing configuration, confirm a successful `/omniroute-refresh` before selecting a model.** Use separate OMP profiles for separate gateways when cache isolation matters, and gateway API-key permissions for access control.

| Symptom | Check |
| --- | --- |
| No provider/models | Run `/omniroute-doctor`; check the trusted URL/key pair, conflicting project dotenv values and root entry point, then `/omniroute-status` if registered |
| Authentication failure or redirect | OMP's effective `omniroute` credential, unintended inherited environment overriding profile dotenv, proxy `Authorization` forwarding, non-dashboard API URL |
| Old filters/prices/transports | Successful online refresh; cached listing alone is insufficient |
| Catalog current but selected metadata unchanged | Check `/omniroute-status`; non-default roles and active fallbacks defer updates. Otherwise resolve authentication or retry refresh while idle |
| Selected model missing | Choose an available model or check filters and gateway catalog; the extension never switches automatically |
| Overrides have no effect | Doctor's `overrides-file` and `overrides-match` checks; use exact raw IDs and inspect `overrides.unmatched` suggestions |
| Models skipped | `/omniroute-status` reason counts, then `/omniroute-model <ID>` for the retained rejection reason |
| Incorrect limits/capabilities | `/omniroute-model` fallback metadata, gateway metadata, then exact-ID overrides |
| Usage 403 or partial report | Check `allowUsageCommand` for legacy usage, `self:usage` for opted-in status and `self:account-quota` for shared snapshots. Skipped status is not a 403. |
| Usage 404 behind a prefix | Forward both `/v1/me/status` and the sibling `/api/usage/om-usage` under the prefix; `/v1/me/usage` also needs `QUOTA_SELF_PANEL` |
| Version unavailable | Informational when absent; schema headers cannot identify a deployment release |
| Health warns | Inspect actual state or optional-endpoint support; a catalog success is not inference proof |
| Footer says `credentials rejected` / `gateway unreachable` | Discovery got HTTP 401/403, or a timeout, network error, 408, 429 or 5xx. Check the effective provider key and its permissions, or retry later |
| Stale or shadowed discovery | Check [status](#reading-status-and-refreshing-models) for a failed refresh, a gateway-supplied cached catalog or a competing `models.yml` discovery configuration |
| Specialty model lists but does not run live | Verify the corresponding deployed endpoint and model permission; local transport fixtures do not prove deployment availability |
