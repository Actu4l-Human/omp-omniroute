# Configuration and operation

[Installation](../README.md) · [Compatibility and evidence](compatibility.md) · [Development](development.md)

## Environment

Settings are read from the OMP process environment at extension load. Restart/reload after changing them. The extension does not load dotenv files itself, and [.env.example](../.env.example) is never loaded automatically. **OMP does load dotenv settings**, including the active profile's `agent/.env`; for a named profile the default path is `~/.omp/profiles/<name>/agent/.env`.

Existing nonempty process variables take precedence over OMP's dotenv loader. OMP checks project, active agent/profile, configuration-root, then home `.env` values for unset variables; Bun may already have loaded project dotenv values before OMP starts. A stale exported `OMNIROUTE_API_KEY` can therefore override the key in a named profile. Check the launching shell's environment without printing credentials, clear unintended overrides there, and launch with `omp --profile <name>`. The extension does not modify these sources. `/omniroute-controls` changes only the listed process-local settings; an override file is reread on discovery attempts.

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
| `OMNIROUTE_REPORTED_COST` | `false` | Apply reported chat costs to OMP totals |
| `OMNIROUTE_INSPECT_REQUESTS` | `true` | Capture chat metadata for `/omniroute-last`; enables the scoped chat adapter |
| `OMNIROUTE_CATALOG_ALERTS` | `true` | Notify on meaningful catalog changes after the initial baseline |
| `OMNIROUTE_OVERRIDES_FILE` | none | JSON override path; absolute recommended, relative resolved from OMP's working directory |
| `OMNIROUTE_IMAGE_COUNT_BUDGET` | unset | Maximum images per request for vision-capable chat models, integer 1–2000; unset keeps OMP's default of 5, beyond which it drops older images (which also changes the cached prompt prefix). An exact-ID `image_count_budget` override wins. Too high a value makes an upstream reject image-heavy requests; if the gateway routes one model to several upstreams, use the smallest of their limits. For reference, OMP's own budgets are 90 for Claude through `anthropic` (600 on the official host), 200 for OpenAI and Gemini, 90 for OpenRouter, and 60 for xAI |
| `OMNIROUTE_STICKY_SESSIONS` | `false` | Send an opaque, stable session-affinity tag on chat requests; it replaces the `x-session-id` the host would otherwise add |
| `OMNIROUTE_BYPASS_CACHE` | `false` | Ask the gateway to bypass its semantic cache for chat |
| `OMNIROUTE_BYPASS_MEMORY` | `false` | Skip gateway memory/skills injection for chat |
| `OMNIROUTE_NO_LOG` | `false` | Ask the gateway to keep the call-log row but store no request/response payloads (`x-omniroute-no-log`; OmniRoute `release/v3.8.55`-line builds, ignored by older servers) |
| `OMNIROUTE_ALLOW_INSECURE_HTTP` | `false` | Allow plaintext HTTP on a trusted network; loopback HTTP is already allowed |

Booleans accept literal `true` or `false`; an empty value uses the default. Globs support `*` only. For example, `OMNIROUTE_INCLUDE='openai/*,anthropic/*,auto/*'` filters by full gateway ID, not display name. Filters are not an access-control boundary.

HTTPS is recommended. URLs with embedded credentials, query parameters, or fragments are rejected. The API root gains `/v1` if absent. Discovery and read-only diagnostic GETs reject redirects and bound response bodies to 5 MiB. The key is not stored in returned configuration or catalog rows.

## Commands

| Command | Effect |
| --- | --- |
| `/omniroute-refresh` | Force online discovery for this provider only |
| `/omniroute-status` | Show catalog freshness, skipped/fallback counts, unmatched override counts, selected-model update status, and pricing caveats |
| `/omniroute-model <ID or selector>` | Show accepted-model metadata and override guidance, or explain why the exact gateway ID was skipped |
| `/omniroute-usage` | Fetch key-scoped usage and provider quota snapshots. With the `self:usage` scope, OmniRoute 3.8.54+ can also report spend by budget period, token totals (including cache/reasoning splits), and key limits |
| `/omniroute-sessions [id]` | List agent sessions the gateway attributes to this API key (OmniRoute 3.8.54+, self:usage key scope); with an id, show that session and its recent requests including cached-token breakdowns |
| `/omniroute-spend [1d\|7d\|30d\|90d]` | Show key-scoped request, token, billed-cost (`costUsd`) and list-price (`listPriceUsd`) totals with per-provider and top-model breakdowns (default `30d`). Needs an OmniRoute `release/v3.8.55`-line build with the `QUOTA_SELF_PANEL` feature flag and the self:usage key scope |
| `/omniroute-doctor` | Validate local overrides and perform read-only endpoint, authentication, catalog, version-header, optional health, agent-session attribution, and self-service usage checks |
| `/omniroute-last` | Show the last inspected chat request's routing/cost metadata |
| `/omniroute-changes` | Show the latest meaningful catalog change |
| `/omniroute-controls` | Show local settings; append a control and `on`/`off` to change it |

Controls are `sticky`, `cache-bypass`, `memory-bypass`, `no-log`, `inspect`, and `alerts`. Change them when the current turn is idle. Transport-affecting controls trigger discovery; if a changed control joins an older refresh, the command waits for a trailing pass that includes the new settings. Multiple callers share that pass; unchanged controls retain ordinary coalescing. Discovery failure still warns and retains cached models rather than retrying automatically. Changes apply to subsequent requests, not an active stream. Environment defaults return on reload.

Tab completion supplies control names with `on`/`off`, and known accepted or rejected model IDs. `/omniroute-model` accepts either a raw gateway ID or a copied `omniroute/<gateway ID>` selector. Exact gateway IDs take precedence if an ID itself starts with `omniroute/`; use the raw ID to resolve an ambiguous selector.

Startup and periodic refreshes use OMP's scoped discovery API. Concurrent refreshes are coalesced, shutdown clears timers, and failures retain the last successful catalog. Catalog and diagnostic GETs contact the configured gateway, not an external metadata service. Native image downloads have a separate trust boundary described below.

After successful discovery, an idle session rebinds its selected OmniRoute model only when the model configuration differs, including transport, capabilities, or prices. Refresh reads the live selection after discovery, so it respects changes made during discovery. Structurally unchanged refreshes do not trigger model selection. If the session is busy, a managed idle check applies the pending metadata without another catalog request; it never rebinds during a stream. A changed selection, failed refresh, or shutdown cancels that pending rebind.

OMP recreates request-time header resolver functions during discovery. Their object identity alone does not constitute a metadata change; resolver presence and all other exposed model fields, including static headers, still participate in comparison. Refresh does not execute resolvers merely to compare credentials.

**Upstream limitation (checked against OMP 19.4.0):** `setModel` awaits authentication before unconditionally replacing the selection. A user selection or session change during that authentication await can still be overwritten. The public API has no atomic conditional replacement; a post-call check cannot prevent it. Reliable remediation requires an upstream guard on both the expected current selection and session after authentication. The extension does not attempt restoration that could overwrite another newer choice.

Catalog freshness and selected-model updates are separate. A rejected or failed model update warns without marking a successfully fetched catalog stale or suppressing catalog change reporting. Status distinguishes metadata waiting for idle (`pending`), unavailable model authentication (`rejected`), update errors (`failed`), and a selected model absent from the latest discovered catalog (`missing`). Resolve authentication or retry `/omniroute-refresh` while idle as directed.

When the selected model disappears or is filtered out, the extension warns but does not switch it automatically. Repeated unchanged refreshes do not repeat that warning. Select an available model or correct filters/overrides; the warning clears when the model returns, selection changes, or a new discovery failure makes the catalog stale.

### Request attribution and rate-limit visibility (OmniRoute 3.8.54+)

Intercepted chat requests carry an opaque, stable `X-OmniRoute-Session-Id` derived from the OMP session for gateway spend attribution. With every interception feature off, the extension adds no tag to newly discovered native chat rows. `OMNIROUTE_STICKY_SESSIONS=true` also pins `X-Session-Id` to the hashed tag. `/omniroute-last` reports upstream `anthropic-ratelimit-*` headers when forwarded by the gateway. `/omniroute-sessions` separately reads key-scoped session reports; deployments without attribution or the `self:usage` key scope can report no data or a friendly error.

**Host session header:** since OMP 19.2.0 the host itself adds `x-session-id`, carrying the OMP conversation id (the parent conversation's id on side requests), to OpenAI-protocol requests sent to custom hosts, unless the caller already set that header. The gateway's development line (`open-sse/services/sessionManager.ts` at `90d1950b`; stable not checked) reads `x-session-id` first as its external session id. So with sticky sessions off, requests still carry the host's header with the unhashed conversation id; with sticky sessions on, the extension's hashed tag replaces it. "No raw session id is sent" is true only of the extension's own tag.

### Native speed controls

On OMP 19.4.4 or later, select a Codex model and use `/fast on` (Priority), `/slow on` (Flex), or append `:fast` to its full selector, for example `omp --model omniroute/cx/gpt-6.1-sol:fast` if that exact ID is in your catalog. `/fast off` clears the session’s Fast override; it does not force Standard over a gateway default. Thinking effort is a separate control.

OMP sends the requested tier as `service_tier` without changing the gateway model ID or any server settings. A fixed per-key Codex mode can override the request, and a connection can block client tier fields. The upstream account and route determine whether the tier is served. Check the requested and reported serving modes in `/omniroute-last`. OpenAI-style speed controls may appear on Copilot GPT rows because OMP classifies the underlying model, but the extension does not send those tiers to Copilot. The reviewed catalog does not report per-account Ultrafast eligibility, so the extension does not enable `/ultrafast` by guessing from model names. Native Claude Messages does not enable OMP's first-party Claude Fast controls on this relay.

An older cached catalog can still stream during an outage, but previously cached custom-API rows need a successful `/omniroute-refresh` before you use a speed selector.

### Native chat protocols

On OMP 19.4.4 or later, rows with `api_format: "responses"` or HTTP `responses` without `chat` in `supported_endpoints` use `/v1/responses`. Claude rows with matching gateway ownership (`cc/` or `claude/` owned by `claude`, or `anthropic/` owned by `anthropic`) use `/v1/messages`. The extension preserves exact model IDs, the configured proxy path, and gateway authentication. It does not force a long-context beta, enable Responses WebSockets, or use stored-response continuation.

Other chat rows keep `/v1/chat/completions`, including Claude gateway IDs with built-in effort suffixes such as `-high`, which rely on gateway translation. Use an exact-ID `api` override to opt a verified route into Responses or Messages when its catalog metadata is missing, or to keep a route on Chat Completions. The extension does not automatically resend a failed turn over another protocol. These transport choices do not change gateway-wide settings.

## Catalog-to-OMP mapping

| Gateway field | OMP interpretation |
| --- | --- |
| `id` | Preserved unchanged; select as `omniroute/` plus the complete ID |
| `name` | Display name; an empty or whitespace-only name after terminal-control removal falls back to the unchanged ID |
| `type` absent, `chat`, `text`, or `completion` | Chat kind; see [native chat protocols](#native-chat-protocols). Older OMP hosts keep Chat Completions through `omniroute-chat` when interception features are enabled. |
| `type: "embedding"` | Embedding kind, `openai-embeddings` |
| `type: "image"` | Image kind, `openai-images` |
| `type: "audio"` with `subtype: "speech"` | Text-to-speech kind `tts`, `openai-speech` (`POST {base}/audio/speech`) |
| `type: "audio"` with `subtype: "transcription"` | Speech-to-text kind `stt`, `openai-transcriptions` (`POST {base}/audio/transcriptions`, multipart); a declared `audio` input modality does not reject the row |
| `type: "rerank"` | Rerank kind, `openrouter-rerank` (`POST {base}/rerank`, Cohere-shaped) |
| Other types (an `audio` row with another or no subtype, `video`, `music`, `moderation`, `ocr`, `decisions`) or unsupported input-only modalities | Skipped, not misregistered as chat; one OMP row has one kind, so a row serving both audio endpoints is not guessed |
| `capabilities.reasoning`, `thinking`, `supportsThinking` | Reasoning capability; explicit false preserved |
| `capabilities.effort_tiers` or top-level `effort_tiers` | Supported effort intersection: `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. The selected tier is sent as OpenAI `reasoning_effort` on both chat transports, without OMP dialect probes or first-party effort substitutions. A `none` tier is never selectable; on a reasoning row with a selectable effort it makes thinking "Off" send `reasoning_effort: "none"`. Without a `none` tier, thinking "Off" sends the lowest advertised supported effort |
| `capabilities.tool_calling` | Explicit `supportsTools`; false can trigger the configured chat filter |
| `input_modalities` | Supported `text`/`image` inputs; vision capability is a fallback |
| `context_length` | `contextWindow` |
| `max_output_tokens` | `maxTokens`, bounded by context window |

Missing limits use 8192 context tokens and 2048 output tokens, recorded in `defaultsUsed`; these are placeholders, not model-specific guarantees. Missing/empty effort tiers do not invent a reasoning dial. Unsupported effort names and unknown fields remain in the raw metadata. Image, embedding, speech, transcription and rerank models have their own roles or tools, not chat-picker entries. Speech, transcription and rerank rows always report text input and use the same placeholder limits without recording them in `defaultsUsed` or the fallback counts, because token limits do not apply to them.

**Using speech, transcription and rerank models:** the `tts` tool reads the `speech` role and dictation reads the `dictation` role. Their built-in defaults are provider-qualified local or xAI models, so a gateway model is used only after you assign it, for example `modelRoles.speech: omniroute/<gateway id>`. Nothing in OMP 19.4.0's agent calls a rerank model (read from source, not exercised); rerank rows are listed by `omp models omniroute --kind rerank` and served by pi-ai's `rerank()` and `omp auth-gateway` only.

**Native image download boundary:** OMP 19.4.0 requests base64 images, but its native decoder also accepts a response's `data.url` and downloads that destination, following redirects. That second request does not carry the gateway Bearer token. The extension's bounded, redirect-rejecting gateway GET helper does not govern these image downloads. Use a trusted gateway; a compromised or untrusted response could select another network destination. Since OMP 19.1.0 a provider can register its own `generateImage` hook, so an extension could own image generation and its download policy; this extension does not, because that would replace the native image transport. Enforcement is deferred rather than breaking valid CDN URLs.

The last successful accepted rows and mapping metadata are kept in memory for `/omniroute-model`. Rejected valid IDs retain rejection reasons, not their raw payloads. `/omniroute-status` counts malformed rows/IDs, accepted-ID duplicates, include/exclude filtering, unsupported types/inputs, and explicit lack of required tools. Each skipped row counts under its first rejection; one ID can accumulate distinct reasons, including a discarded duplicate after an accepted row. Malformed IDs contribute only to counts.

Fallback context/output counts are grouped by chat, embedding, and image kind. They count missing or invalid limits, not explicit limits or output clamping. Inspect a model's `defaultsUsed`, then supply verified `context_length`/`max_output_tokens` through an [exact-ID override](#exact-id-overrides). OMP's public model schema cannot preserve arbitrary custom fields; these diagnostics are process-local, unavailable after restart until discovery succeeds, and retained on discovery failure.

## Pricing and reported costs

`pricing.input`, `output`, `cached`, and `cache_creation` use USD per million tokens, matching OMP directly. When absent, OpenRouter-shaped `prompt`, `completion`, `input_cache_read`, and `input_cache_write` use USD per token and are multiplied by 1,000,000. Explicit zero is preserved.

- **Estimated:** known input/output catalog rates, not a settled bill. Missing cache rates are recorded separately.
- **Unknown:** missing input/output pricing, labeled `[price unknown]`.
- **Variable:** routing aliases/combinations, labeled `[price variable]`; a first-target price is not a fixed bill.
- **Reported:** a finite, nonnegative SSE `usage.cost` value observed for that request, including zero; also recognized in native Responses and Messages envelopes.

`auto/*`, `combo/*`, `owned_by: "combo"`, and explicit variable-pricing metadata identify variable routes. OmniRoute's bare `auto` row is covered by its `owned_by: "combo"` metadata. Other aliases need explicit metadata or `OMNIROUTE_VARIABLE_PRICE`; names alone are not reliable.

Unknown and variable rates use zero-valued numeric schema placeholders. **Zero placeholders do not mean free.** Credit/per-request pricing cannot be represented faithfully in token-rate fields.

OMP 19.4.0's public custom-model registration (`ProviderModelConfig`) still does not propagate structured `pricingStatus`. Its native zero-price classification without that field is **unknown**, not free; explicit free, variable and unknown zero-priced rows cannot all be distinguished there. The extension preserves its display-name annotations and inspection metadata. Full native classification awaits upstream field propagation; it does not justify impersonating a built-in provider.

Enable `OMNIROUTE_REPORTED_COST=true` to replace final chat totals with reported USD costs. The extension wraps OMP’s streaming adapters for its own provider, without replacing global transports or impersonating a provider.

Inspection is on by default. OMP 19.4.4+ uses a provider-scoped interception hook; older hosts use the `omniroute-chat` adapter when interception is on. The legacy adapter also remains available to previously cached rows. The hook starts only once the live catalog and selected model no longer use that adapter.

Intercepted chat, native Responses, and native Claude Messages requests refuse redirects without naming the destination. Chat Completions with all interception features off and native specialty requests do not use this guard. The host may word the final failure differently.

OMP’s outer dispatcher owns the provider concurrency permit and `beforeDispatch` check. The extension does not acquire them a second time. Bounded socket cleanup can outlive a completed logical request by up to 2.5 seconds; the permit does not strictly count still-draining sockets.

Reported cost is authoritative only when supplied; otherwise the catalog estimate or unknown placeholder remains. No extra billing request is made. Accounting buckets are allocated by their share of the estimate to keep OMP aggregators additive, including tiny positive estimates; only the reported total is authoritative, not the inferred input/output allocation. Embedding/image costs are not intercepted. Use gateway/provider accounting for a complete bill.

## Exact-ID overrides

Copy [overrides.example.json](../overrides.example.json), replacing its key with an exact ID already in the gateway catalog. For example, if the catalog contains `fixture-chat`, this overrides only that ID:

```json
{
  "fixture-chat": {
    "api": "openai-completions",
    "context_length": 16384,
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
| `type` | `chat`, `text`, `completion`, `embedding`, `image` |
| `api` | `openai-completions`, `openai-responses`, `anthropic-messages`, `openai-embeddings`, `openai-images`; must agree with `type` if both supplied. Responses and Messages require OMP 19.4.4 or later. |
| `context_length`, `max_output_tokens` | Positive safe integers |
| `image_count_budget` | Safe integer 1–2000; applied only to chat rows whose mapped input includes images. Read from the override, never from a same-named gateway field |
| `capabilities` | Boolean `reasoning`, `thinking`, `supportsThinking`, `vision`, `tool_calling`; `effort_tiers` is a unique array of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. It replaces the gateway's list wholesale, so keep `none` there to keep the thinking-off switch |
| `input_modalities` | Unique array containing only `text` and/or `image` |
| `pricing` | Finite nonnegative numbers for `input`, `output`, `cached`, `cache_creation`, in USD per million tokens |
| `pricingStatus` | `estimated`, `unknown`, `variable` |

Files must be regular JSON files of at most 256 KiB. Unknown fields, prototype keys, unsupported values, and contradictory API/type pairs fail the refresh, leaving the prior catalog under OMP's cache policy. Overrides cannot insert absent models, rename IDs, change destinations, set credentials/headers, or execute commands.

`/omniroute-doctor` validates a configured file even when catalog access fails. Missing, unreadable, invalid, and oversized files produce actionable errors naming `OMNIROUTE_OVERRIDES_FILE`, without exposing local paths or invalid contents. Correct the file/path (relative paths use OMP's working directory), or unset the variable if overrides are no longer needed.

Override keys are audited against unique **raw catalog IDs before local filtering**. Status and the footer warn about unmatched keys; doctor exposes `overrides.matched` and `overrides.unmatched`, with an optional `suggestedId`. For example, an override key `omniroute/vendor/chat` suggests `vendor/chat` only when the former is absent and the latter exists. An exact raw ID beginning with `omniroute/` always wins. Keys are never rewritten, and missing models are never inserted. If catalog access fails, doctor reports file validity without claiming match counts.

Overrides apply before capability filtering. Explicit reasoning/vision overrides take priority over raw metadata. Native chat API overrides still use the wrapper if its features are enabled. `estimated` cannot turn missing input/output rates into known prices. Overrides are operator assertions, not proof the upstream supports the capability. Run `/omniroute-refresh` after editing; `/omniroute-model` separates the original row from overrides.

## Usage permission and reverse proxies

The native usage adapter and `/omniroute-usage` read `/api/usage/om-usage?format=json` on the same gateway. The key needs optional **allowUsageCommand**, off by default. HTTP 403 is reported clearly; the extension never grants permission or asks for management credentials.

Personal daily, weekly, and rolling five-hour spend limits use USD. When spending and a positive limit are known, the adapter supplies remaining allowance and bounded fractions for native usage bars. Missing values remain unknown; zero limits are not divided by. An explicit exceeded flag marks a personal or self-service limit as exhausted even if its ratio is below 100%. Self-service status labels identify the source, window, and provider or model scope when supplied, and distinguish USD, token, and request allowances. Explicit provider `usedPercentage` values above 100 remain visible and report exhausted, while normalized fractions cap at 1. Invalid remaining percentages and bare counters without interpretable units remain unknown.

Provider quotas are raw cached upstream snapshots, not cutoff-adjusted usable allowance. Missing, empty, or refused data is not zero; gateway tracking is not a settled provider bill.

Usage labels remove terminal controls, redact normalized credential echoes, then truncate. Account and quota identifiers are opaque hashes of namespaced raw identities rather than display labels, so truncation, control removal and provider-name collisions do not merge unrelated limits. Named identities survive response reordering; snapshots without a connection ID use position-dependent anonymous identifiers. Earlier cached reports are invalidated so the updated self-service labels and identifiers appear on refresh; existing personal limit IDs and catalog caches are unchanged.

**`/schedule <when> reset` (new in OMP 19.4.0; read from source, not exercised):** it takes the reset time from the active provider's usage report: the latest reset among exhausted limits, otherwise the soonest reset of any limit. This extension reports personal windows and every upstream account's raw quota under `omniroute`, and an environment-supplied key has no account identity to filter by, so `reset` can resolve to an unrelated upstream window. Prefer a duration or a clock time.

OmniRoute `release/v3.8.55`-line builds return provider quota snapshots in the legacy usage JSON only to keys holding the `self:account-quota` scope or a management scope. When no snapshot is returned, the report adds a note saying so; the two cases (not permitted, nothing to report) look the same on the wire, so the note is worded conditionally.

For a configured API path `/prefix/v1`, inference/catalog routes stay under `/prefix/v1/*`, but usage resolves to `/prefix/api/usage/om-usage?format=json`. Forward that sibling path separately. Preserve `Authorization` and SSE through the proxy; do not redirect API traffic to a dashboard login. No alternate usage-origin setting is needed or provided.

### Key-scoped spend (`/omniroute-spend`)

`/omniroute-spend` reads `GET /v1/me/usage?range=…` (a sibling of `/v1/me/status` and `/v1/me/sessions`, under the configured API root, so a proxy prefix is preserved). The endpoint exists only on OmniRoute `release/v3.8.55`-line builds with the `QUOTA_SELF_PANEL` feature flag, and the key needs the `self:usage` scope. Stable v3.8.54 answers 404; the command then says which build it needs. `costUsd` is billed cost (flat-rate subscriptions count $0); `listPriceUsd` is the same usage at list price; totals can be partial for unpriced requests. The report is bounded: at most 20 providers and 10 models, with `byModelTruncated` set when more exist; daily series are not shown. The requested range is displayed, not the one the server echoes.

## Doctor and health

Doctor validates the configured endpoint and any local override file, GETs `/v1/models`, and optionally GETs `/v1/models/health`, the agent-session endpoint and the self-service usage endpoint. Override-file errors do not suppress the network checks. It does not perform inference or visit management endpoints.

An absent `x-omniroute-version` produces an informational `ok` check with no `version` value. A present bounded semantic version is reported; malformed or empty values warn without echoing their contents. `X-Model-Catalog-Version`, such as `model-metadata-v1:static`, identifies the metadata schema, **not the deployed server release**.

The `self-usage` check is `ok` when `/v1/me/usage?range=1d` answers, `warning` for HTTP 403 (the key lacks `self:usage`) or another failure, and `ok` with an informational message for HTTP 404 (stable 3.8.54, or the feature flag is off): absence is expected there and does not fail the run.

Health states other than `ok` warn. Unknown states normalize to `unknown`; unsupported health endpoints and empty observations warn without invalidating successful catalog authentication. `health.coverage` reports unique raw-catalog IDs (`catalog`), the exact-ID intersection (`matched`), catalog IDs without observations (`unobserved`), and health IDs outside that catalog (`healthOnly`). These counts are independent of local model filters; row totals/state counts can include duplicates.

Partial or disjoint coverage is informational: unobserved IDs are not evidence of unhealthy models. `ok` describes only the returned observations and means no pause observed by that instance, not guaranteed upstream availability; connection-level pauses may be absent.

## Inspector, alerts, and request controls

`/omniroute-last` keeps only the latest inspected chat request's metadata in memory: requested model, available routing identifiers, request ID, status, elapsed time, tokens, and cost provenance. When the host discards and retries an attempt (an empty completion or a provider error), `discardedAttempts` adds a count, a bounded reason bucket (`empty-completion`, `provider-error`, `other`), the discarded tokens, and any reported USD for those attempts. That cost is not added to the delivered message's cost; the host accounts for discarded attempts itself. It retains no messages, prompts, tool arguments, arbitrary headers, API keys, or cookies.

If the gateway opens a slow stream with a synthetic keepalive, it does not count as the response model or request ID. Routing fields the gateway omits remain absent.

`servedModel` comes from routing headers when available; `responseModel` is the model name the response itself carries (a chat chunk's `model`, a Responses `response.model`, or a Messages `message.model`) and may merely be an alias. `observedResponses` counts OMP response callbacks, not every internal attempt/failover. Some failure metadata is unavailable. `gatewayCostHeaderUsd` stays separate because it can be an estimate or an unpriced zero. `ompTotalUsd` can differ from a reported total when reported-cost accounting is off. Native embedding, image, speech, transcription and rerank requests are not inspected.

`requestedTier` reports the outgoing tier or speed (`not-requested` if the observed payload omitted it). `servedTier` is the response-reported tier or speed, not confirmed service. `unknown` means no recognized tier was observed in this response; that can follow an error, an unrecognized value, or a response that carries no tier field, so one `unknown` does not establish how a route behaves. Some Codex responses report `default` even when a different tier was requested. The reported value, the requested value, and a successful reply are not proof of billing, of the tier actually served, or of a downgrade.

Malformed JSON, terminal `[DONE]` events, and non-object payloads do not clear previously observed cost or routing identifiers. A valid reported zero replaces an earlier reported cost; a new response resets the observation for retries.

After the first successful baseline, catalog changes track additions/removals and changed limits, capabilities, transports, or pricing. Unchanged results and raw field ordering do not notify. Alerts contain counts; `/omniroute-changes` provides details. Both baseline and latest change are process-local, not an audit log. Disable notifications with `OMNIROUTE_CATALOG_ALERTS=false` or `/omniroute-controls alerts off`.

```text
/omniroute-controls sticky on
/omniroute-controls cache-bypass on
/omniroute-controls memory-bypass on
/omniroute-controls no-log on
```

Sticky sessions send a hash of the OMP session ID in `X-Session-Id` and `X-OmniRoute-Session-Id`; subrequests use their own ID when supplied by OMP. No raw session path is sent, and the hashed tag replaces the host's own unhashed `x-session-id` (see [Request attribution](#request-attribution-and-rate-limit-visibility-omniroute-3854)). Affinity is a hint, not an availability guarantee.

Cache bypass sends `X-OmniRoute-No-Cache: true`; memory bypass sends `x-omniroute-no-memory: true`. They are separate from the model catalog cache, can increase cost/change injected context, and default off. They affect chat in this process, not server-global settings. Revert with `off`.

No-log sends `x-omniroute-no-log: true`. On `release/v3.8.55`-line builds the gateway still records the call-log row (timestamp, model, status, duration, tokens) but stores no request or response payloads; the header is stripped before the upstream call and is independent of memory and semantic cache. Older servers ignore it, so it is not a privacy guarantee there.

## Cache limitations and troubleshooting

OMP caches extension catalogs by provider name without an extension configuration-specific key or cached-row transform (observed through 19.4.0). The extension forces online discovery at session start, but an outage can restore models from an earlier configuration. New filters, capability requirements, variable-price patterns, or transport settings may not apply until discovery succeeds. `omp models` can use a cached roster without opening a session. Raw metadata, last-request data, and change baselines are not persisted by the extension.

**After changing configuration, confirm a successful `/omniroute-refresh` before selecting a model.** Use separate OMP profiles for separate gateways when cache isolation matters, and gateway API-key permissions for access control.

| Symptom | Check |
| --- | --- |
| No provider/models | Process environment, root entry point, `/omniroute-doctor`, then `/omniroute-status`; do not assume `.env` was loaded |
| Authentication failure or redirect | Inference API key, unintended inherited environment overriding profile dotenv, proxy `Authorization` forwarding, non-dashboard API URL |
| Old filters/prices/transports | Successful online refresh; cached listing alone is insufficient |
| Catalog current but selected metadata unchanged | Selected-model status in `/omniroute-status`; resolve authentication or retry refresh while idle |
| Selected model missing | Choose an available model or check filters and gateway catalog; the extension never switches automatically |
| Overrides have no effect | Doctor's `overrides-file` and `overrides-match` checks; use exact raw IDs and inspect `overrides.unmatched` suggestions |
| Models skipped | `/omniroute-status` reason counts, then `/omniroute-model <ID>` for the retained rejection reason |
| Incorrect limits/capabilities | `/omniroute-model` fallback metadata, gateway metadata, then exact-ID overrides |
| Usage 403 | Operator-controlled `allowUsageCommand` permission; inference does not require it |
| Usage 404 behind a prefix | Separate forwarding for the sibling `/api/usage/om-usage` route |
| Version unavailable | Informational when absent; schema headers cannot identify a deployment release |
| Health warns | Inspect actual state or optional-endpoint support; a catalog success is not inference proof |
| Footer says `credentials rejected` / `gateway unreachable` | Discovery got HTTP 401/403, or a timeout, network error, 408, 429 or 5xx. Check `OMNIROUTE_API_KEY` and its permissions, or retry later; `catalog stale` means the response was malformed |
| Specialty model lists but does not run live | Verify the corresponding deployed endpoint and model permission; local transport fixtures do not prove deployment availability |
