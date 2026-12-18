# Development

[README](../README.md) · [Configuration](configuration.md) · [Compatibility and observed results](compatibility.md)

## Layout

```text
index.ts                    Root loader; the only extension entry point
package.json                omp.extensions manifest and pinned development tools
package-lock.json           Locked development dependency graph
tsconfig.json               Strict runtime checking: index.ts and src/**/*.ts
.env.example                Environment reference, not automatically loaded
overrides.example.json      Exact-ID override example
src/
  extension.ts              Factory, registration, feature selection and inspection
  command-router.ts         One /omniroute entry, local help, action dispatch and completion
  command-menu.ts           Launch-time capability gates for actions and tools
  controls.ts               Native settings chooser and registry-wide request controls
  setup.ts                  Provider conflict checks and migration preview
  setup-config.ts           Bounded profile reads, YAML edits and private backup
  operations.ts             Session checks, confirmations and gateway commands
  operation-files.ts        Explicit input and exclusive output handling
  operation-picker.ts       Local search and paging for long operation choices
  report-panel.ts           Keyboard and terminal report viewer
  explorer.ts               Combo, candidate and recent routing views
  roles.ts                  Effective role comparison and reviewed changes
  online-tools.ts           Token preflight, web, moderation and classification
  jobs.ts                   Background Responses job lifecycle
  batches.ts                File-backed batch submission and receipts
  leases.ts                 Fenced exclusive sessions and release
  documents.ts              OCR and image upscaling
  document-formats.ts       Bounded document and still-image checks
  audio-tools.ts            Translation, voices, music and sound
  audio-formats.ts          Audio container checks and inline decoding
  login.ts                  Provider sign-in and key-scope validation
  profiles.ts               Gateway bootstrap and isolated named OMP profiles
  local-store.ts            Private provider preferences and gateway binding
  provider-icon.ts          Tern-compatible mark and profile icon controls
  dashboard-ui.ts           Shared pi-tui controls
  model-inspector.ts        Local search, exact selectors and reasoning diagnostics
  model-browser.ts          Native browsing, comparison and chat selection
  request-tools.ts          Request inspection and passive widget lifecycle
  request-dashboard.ts      Interactive request detail and summaries
  image-edit.ts             Confirmed multi-reference edits and optional PNG masks
  registration.ts           Main and speech providers, discovery and chat dispatch
  registration-owners.ts    Sessionless registration and model ownership
  registry-guard.ts         Source removal and roster updates from OMP mirror batches
  lifecycle.ts              Session events, refresh, selection updates and status
  catalog.ts                Configuration, model filtering, mapping and metadata
  catalog-pages.ts          Bounded cursor pagination for main and judge catalogs
  changes.ts                Meaningful catalog diffs
  commands.ts               Diagnostic, usage, session and spend commands
  attempt.ts                Per-POST usage, replay and discarded-attempt accounting
  cost.ts                   Reported USD parsing and additive accounting
  doctor.ts                 Local override and read-only gateway diagnostics
  doctor-view.ts            Check, model, tool and role evidence for display
  doctor-dashboard.ts       Interactive diagnostics and same-snapshot JSON
  role-diagnostics.ts       Effective roles, presets, stale selections and capability diagnostics
  gateway.ts                Bounded authenticated gateway requests, errors and URLs
  history.ts                Session inspection and bounded registry request history
  judgments.ts              System One and Decisions companion judge providers
  overrides.ts              Bounded file loading, strict validation and ID auditing
  redaction.ts              Credential detection and redaction before clipping
  reported-cost.ts          Scoped chat wrapper delegating to OMP's native adapter
  session-query.ts          Session filters and session/project spend lookups
  session-routing.ts        Match chat requests to registry and session owners
  sessions.ts               Key-scoped agent-session reports (OmniRoute 3.8.54+)
  spend.ts                  Key-scoped usage/cost totals (OmniRoute release/v3.8.55 line)
  telemetry.ts              Request-control headers and sanitized request metadata
  usage.ts                  Optional key-scoped usage fetching and normalization
  usage-insights.ts         Quota observations, aliases and warning policy
  usage-view.ts             Account, limit, spend and session presentation
  usage-dashboard.ts        Interactive usage overlay and per-dialog reads
  usage-pools.ts            Confirmed read-only pool allocation reports
  video.ts                  Video command, confirmation, Fal jobs and receipts
  video-input.ts            Catalog generation options and structured Fal input
  video-output.ts           Gateway media downloads, staging and exclusive publication
  video-container.ts        Bounded MP4 and WebM track and media checks
  web-search.ts             Native provider webSearch hook for gateway queries
test/
  *.test.ts                 Node unit/lifecycle, configuration and safety fixtures
  video-fixtures.ts         Synthetic MP4 and WebM inputs
  reported-cost.integration.ts       SDK chat, controls, accounting and cache upgrades
  primary-wire.integration.ts        Primary attribution, credentials and /fresh
  request-boundaries.integration.ts  Retry costs, sticky IDs and pricing snapshots
  native-replay.integration.ts       Interrupted streams, cancellation and discarded charges
  attempt.integration.ts             Sparse token counters and cache writes across SSE frames
  profile-trust.integration.ts       Disposable project, profile and launcher environments
  role-doctor.integration.ts         Scoped settings and effective role diagnostics
  doctor-dashboard.integration.ts    Diagnostic navigation, evidence and Tern layout
  usage-dashboard.integration.ts     Interactive report navigation on OMP's terminal renderer
  login.integration.ts               Actual provider picker, setup conflicts, sign-in and logout
  setup.integration.ts               OMP's native YAML/JSONC parsers, conflict checks and safe migration
  roles.integration.ts               Scoped roles, editing guards and preset behavior
  report-panel.integration.ts        Table order, compact view and detail scrolling
  served-model.integration.ts        Native attribution, signed reasoning and final attempts
  operation-wire.test.ts             Local HTTP submissions, credential rotation and recovery
  model-browser.integration.ts       Model filtering, inspection and selection
  request-tools.integration.ts       Interactive request inspection and status
  sdk-metadata.ts            Trusted release-metadata update for grouped SDK PRs
  judgment.integration.ts            Native judge loopback cases
  search.integration.ts              Web role, worker RPC and per-model cooldown
  specialty.integration.ts           Chat effort and specialty HTTP transports
  cli-smoke.ts              Actual OMP CLI in disposable profiles
  run-bun.ts                Node launcher isolating Bun before startup
  run-bun.test.ts           Launcher isolation and standalone selection regressions
docs/                       Configuration, compatibility, and this guide
.github/workflows/          CI and release/package publishing automation
release-please-config.json  SemVer policy and generated documentation updates
.release-please-manifest.json  Last release version tracked by Release Please
CHANGELOG.md                Generated, reviewable release notes
```

Root `index.ts` only re-exports the default factory from `src/extension.ts`. Keep helper modules out of the extension discovery root. The package manifest stays `omp.extensions: ["./index.ts"]`; no `main` or `exports` entry is required. Runtime users need the folder, not development dependencies.

## Prerequisites and commands

Development requires **Node 24.15+ (24.x) or Node 26+**, npm **12.2.2**, and the package-local **Bun 1.4.4**. The extension's runtime declaration remains Node >=24; the stricter development prerequisite comes from [npm 12.2.2's engine range](https://registry.npmjs.org/npm/12.2.2). TypeScript is pinned to **7.0.2**.

`@oh-my-pi/pi-ai` and `@oh-my-pi/pi-coding-agent` are pinned together at **19.8.2**. Both must track the published stable npm `latest` dist-tags, including major/breaking releases. Migrate to changed public APIs rather than downgrading or adding compatibility shims. The **minimum host remains 19.5.1**; a development pin update does not by itself change that contract. Update Bun and its version-specific installer approval only if the SDK engine requirements demand it. Do not use an older globally installed Bun or change the user's host installation/profile.

OMP SDK 19.8.2 specifies Puppeteer Core 25.18.1. When refreshing the lockfile, check its Chromium BiDi and Zod dependencies with `npm ls puppeteer-core chromium-bidi zod --all` against the [earlier advisory findings](compatibility.md#remaining-findings-and-rejected-workarounds). The former SDK-scoped Puppeteer override was removed with the 18.18.6 pin because it could not match another SDK version. Do not add an override that forces a Zod major into a consumer declaring another. npm ignores dependency-owned overrides when users install this extension, and runtime dependencies are supplied by their host, so this does not repair or modify an installed OMP host.

From the repository root on Windows:

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run typecheck
npm.cmd run test:integration
npm.cmd run test:cli
```

Use `npm` instead of `npm.cmd` on POSIX. On the reviewed Windows host the Bash-resolved `npm` launcher failed, so verification used `npm.cmd`. npm scripts resolve package-local executables first.

For focused checks, `node --test test/profiles.test.ts test/login.test.ts` exercises disposable profiles. `node --test test/operations.test.ts test/operation-wire.test.ts test/jobs.test.ts test/batches.test.ts test/leases.test.ts` covers charge boundaries and receipt handling. Use `node test/run-bun.ts test ./test/setup.integration.ts ./test/login.integration.ts ./test/roles.integration.ts ./test/usage-dashboard.integration.ts ./test/report-panel.integration.ts` for native configuration, UI and status reporting. These paths use synthetic credentials and a local fixture or injected transport; do not point the smoke at a real gateway.

CI verifies the [19.5.1 minimum](https://github.com/can1357/oh-my-pi/tree/1260b67459232c47a4bfacc979d95c929f6e3525) separately from the [19.8.2 pin](https://github.com/can1357/oh-my-pi/tree/e3b95344b3f24c7bbe42c9e482b05419cd337a00). To reproduce `minimum-host`, keep the [canonical tarball](#local-packaging-smoke) and use a disposable checkout. After `npm ci`, run `npm install --no-save --package-lock=false @oh-my-pi/pi-ai@19.5.1 @oh-my-pi/pi-coding-agent@19.5.1`, then `npm run test:integration` and `npm run test:cli -- <tarball>` without an external CLI override. Record the installed SDK pair and CLI version. Do not repack or change the development pins.

The CLI smoke drives [native auth-gateway stdio](configuration.md#native-auth-gateway-stdio) with stored, distinct synthetic credentials. It checks both the returned data and which loopback endpoint received each request. For targeted native history, preview and memory checks run `node test/run-bun.ts test ./test/compact-command.integration.ts ./test/remote-compaction.integration.ts ./test/receipts.integration.ts ./test/memory.integration.ts`. These exercise local files and a disposable bank, not an installed profile.

The integration and CLI scripts enter through the Node launcher `test/run-bun.ts`, not a bare Bun command. Before Bun starts, it disables automatic dotenv loading with `--no-env-file`, crash-report uploads with `DO_NOT_TRACK=1`, and the runtime transpiler cache with `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`. These are [native Bun controls](https://bun.com/docs/runtime/environment-variables). The launcher inherits only executable lookup and OS essentials (`PATH`, `SystemRoot`, `WINDIR`, `COMSPEC`, `PATHEXT`, case-insensitively), plus the explicit test-only CLI selection below. It does not forward credentials, proxy settings, `BUN_OPTIONS`, or `NODE_OPTIONS`.

`--no-env-file` alone is not enough: importing OMP's RPC client can load `.env` from the working directory independently of Bun, and RPC children inherit `Bun.env`. The launcher resolves the script, integration test files and optional smoke tarball against the caller's directory, then starts package-local Bun **in a disposable working directory** before any SDK imports. It follows links to identify `test/cli-smoke.ts` even under a linked directory; it does not reinterpret other scripts' arguments as tarball paths. A checkout `.env` therefore cannot supply fixture credentials or select the smoke CLI.

The launcher isolates home, agent, temporary, configuration, data and cache directories and removes them on exit. It preserves script arguments, Bun test mode and exit status, with a ten-minute deadline. The package CLI subprocess also receives `--no-env-file` and an isolated environment. Use the npm scripts rather than invoking Bun directly.

Keep `PI_TEST_RUNTIME=1` and the test-only `PI_AI_CODEX_CLIENT_VERSION` pin in disposable environments, including CLI and RPC children. OMP can refresh built-in providers **before** filtering `models omniroute`, and its [Codex version lookup](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/catalog/src/wire/codex-version.ts) can independently contact npm. The smoke sends proxy-aware HTTP(S) traffic through a rejecting loopback proxy, except for the fixture address. Any proxy connection fails the check, even if OMP swallows the error. Investigate the attempted request rather than disabling the guard. This is not an OS network sandbox or a change to users' environments.

### Standalone CLI smoke

Leave `OMNIROUTE_SMOKE_CLI` unset for the package CLI. To test a trusted standalone OMP binary, select its **absolute path before invoking npm**. The launcher rejects relative paths and bare names such as `omp`, which npm can shadow with `node_modules/.bin/omp`. On Windows, prefer a fully qualified path. The launcher binds a rooted path such as `\tools\omp.exe` to the caller's current drive before switching to the disposable directory, which may be on another volume. Adjust these default installer paths if needed.

PowerShell on Windows:

```powershell
& {
    $cli = Get-Item -LiteralPath "$env:LOCALAPPDATA\omp\omp.exe" -ErrorAction Stop
    if ($cli.PSIsContainer) { throw 'Expected the standalone OMP executable' }
    $previous = $env:OMNIROUTE_SMOKE_CLI
    try {
        $env:OMNIROUTE_SMOKE_CLI = $cli.FullName
        npm.cmd run test:cli
    } finally {
        $env:OMNIROUTE_SMOKE_CLI = $previous
    }
}
```

Bash on Linux or macOS:

```bash
(
  cli="$HOME/.local/bin/omp"
  [[ "$cli" == /* && -f "$cli" && -x "$cli" ]] || {
    printf 'Expected an executable at %s\n' "$cli" >&2
    exit 1
  }
  OMNIROUTE_SMOKE_CLI="$cli" npm run test:cli
)
```

Before executing even `--version`, the smoke resolves links and checks for a regular file with a native executable header (Linux ELF64, Windows PE or macOS Mach-O). It rejects the SDK's `dist/cli.js`, links to it, script shims and Windows Bun launchers with a matching `.bunx` sidecar. The smoke checks the `omp/<version>` output and prints the resolved path and version. These checks distinguish launchers; they do not authenticate a binary.

This selects the executable, not the user's profile: both modes use fixture credentials, disposable agent directories and loopback inference. Both accept `-- <tarball>` after `test:cli`. The smoke checks the selected CLI version against the **staged** manifest's `>=19.5.1` range, not equality with the development SDK. Exercise both matching pairs and each mixed direction (19.5.1 SDK with 19.8.2 standalone, then the reverse) to cover [cache inspection](#warm-cache-checks). Native transport and speed controls in 19.4.4 are not installation support: registration requires the [project dotenv filter](configuration.md#environment), and sessionless dispatch must recognize native rows even when warm discovery never calls the extension.

npm 12 initially blocked Bun's required installer. The manifest now contains a version-specific `allowScripts` entry for `bun@1.4.4`. During setup it was approved with `npm.cmd install-scripts approve bun@1.4.4`, followed by `npm.cmd rebuild bun`. Do not bypass all installation-script checks or silently fall back to a different Bun. If installation fails, report the exact unavailable dependency/check while retaining the pins.

## What the checks exercise

- `test`: Node suites cover catalog paging and mapping, overrides, late discovery, deferred selection updates, gateway bounds, costs, telemetry, usage, doctor evidence, video receipts and file safety. Reject restarted pages but allow the ordered audio-twin suffix replay. Check twin selectors and effective image-budget changes, explicit budget flags at equality, expired readings and sliding bucket edges. Launcher regressions exercise a symlinked entry point, argument and exit-status forwarding, synthetic dotenv isolation, standalone selection and a fetch barrier that records attempted discovery destinations.
- `typecheck`: strict checking of the root loader and runtime modules against the pinned public SDK. Test files are not included in this compiler target.
- `test:integration`: exercises OMP's real SDK with controlled streams and loopback HTTP:
  - Check overlapping sessionless registries and a private chat queued behind a one-request cap while another source is removed. After a same-path neighbor unloads, a third registration must not claim the surviving private warm-cache row. Require protected dispatch or refusal, never an unguarded request. Exercise `streamSimple` and `stream` across a legacy-cache upgrade, plus exact-ID selection when OMP collapses variants.
  - Use disposable named profiles and projects with conflicting synthetic dotenv settings. Check the resolved **destination and credential** through an injected transport. Test `/restart` with project files retained and removed: a project must not enable insecure HTTP, live quota refresh, search, judgments, video or advanced image edits against trusted policy. Check explicit launcher precedence and clean-launch recovery. Do not load a developer's profile.
  - Exercise opaque foreground IDs, legacy and parent-mapped `/handoff` after `/fresh` with a retained child, detached auto-learn capture and sticky step-summary metadata. A traced `/tan` on its own map immediately after `/fresh` must stay private and child-only until the foreground rebinds. Refuse ambiguous parents. Transcript-only, advisor and judge calls must not authorize current-session lookups.
  - Race periodic discovery against the F5 registry refresh in both completion orders. Compare `registry.find`, discovery state, status and inspection after restoring the cache. Check warning recovery and, in the Node lifecycle fixture, removal during a delayed health lookup.
  - For an **attached** registry, disable and re-enable chat and each judge independently; check authenticated GETs and distinguish skipped probes from failures. Before attachment, OMP's discovery callback supplies a key but no registry identity. Do not infer per-registry suppression there.
  - Replay interrupted streams with inspection on and off. Distinguish missing usage from explicit zero and price inclusive and separate cache writes once, including discards. Use mixed five-minute and one-hour receipts on translated Chat as well as native Messages; compare estimates and discarded costs without changing delivered usage. Check sticky body identifiers, redaction and dispatched pricing snapshots.
  - Check fixed low/high Claude efforts through a source-shaped translation simulator, including TabiToken Opus 5 after suffix resolution. Exercise DeepSeek Flash PNG bytes on the Chat wire, mirrored Copilot versus Codex tiers, embeddings, text-to-image, genuine audio twins, transcription-only endpoint restrictions and reranking. The TTS tool writes files against simulated codec responses; compare bytes and extensions, not just request fields.
  - Construct a Decisions judge **after** a neighboring registry unloads, including before `session_start`. Require a 400+1 split and removal of the rule on final clear. Verify the 512+1 split and inline media substitution for Drex, generic System One controls and independent refresh failures.
  - Exercise translated Responses refusals, aborts and a complete translated custom-tool loop. Distinguish protocol changes from upstream retry policy: check `x-should-retry: false`, credit exhaustion and the exact wording of a judge's model rejection. Compare stepped versus exact image eviction on 19.7.0 and retain the minimum host's previous behavior.
  - Use active command settings distinct from the registry's defaults to verify role resolution. Test session edits and runtime precedence where the host supports session presets.
  - Exercise native tool approvals during a busy turn, blocked UI contexts, cancelled requests, credential rotation, actual model-policy projection and speech voice precedence. Check both host versions, narrower terminal layouts and untrusted project options. The CLI fixture also drives a real `omniroute_models` tool round trip. Keep all media and external-agent requests synthetic.
  - Test direct and worker RPC searches with explicit `web` and the default `web/hosted` fallback. Count one POST per independent call in the repeated HTTP 503, empty and out-of-scope fixtures. Check concurrency, separate 429 cooldowns by model and a gateway-selected keyless backend with OMP keyless services off. These are specific cases, not a general exactly-once guarantee.
- `test:cli`: starts the package CLI with package-local Bun (or the selected standalone binary) against an authenticated loopback fixture. The staged profile contains `agent/extensions/omniroute/{index.ts,package.json,src/}` and no extension-local dependencies. Automatic discovery runs before a catalog cache exists. Later commands exercise native personal usage fractions, explicit loading, Chat Completions, Responses and Messages, gateway path prefixes, built-in `read` loops, native Codex speed controls, request controls and overrides. A separate opt-in profile checks both judge providers, the `web_search` tool and video and image-edit command registration.
- CI has five required `verify` lanes: Ubuntu/Node 26/locked, Windows/Node 26/locked, Ubuntu/Node 24/locked, Ubuntu/Node 26/latest, and Windows/Node 26/latest, plus a `host-binary` job that runs after them. Each Node major resolves its latest patch. Every lane starts with `npm ci`; latest lanes then install both SDK `@latest` tags without saving or changing the lockfile and print the installed versions. Windows uses `npm.cmd`; package validation uses explicit Bash on each runner. Every lane runs unit, typecheck, integration, allowlist and packed-CLI checks. Only locked Ubuntu/26 uploads the canonical `npm-package` artifact. `host-binary` downloads the official OMP linux-x64 release binary whose version equals the manifest's SDK pin, verifies it against the release asset digest and `SHA256SUMS.txt`, and runs the packed-extension CLI smoke with it.
- An independent blocking `sdk-policy` job compares public latest metadata against the manifest, root lock pins and resolved lock versions; unavailable metadata fails closed. `test/manifest.test.ts` requires equal, exact SDK pins listed in `omp.compatibility.tested`, coverage of the minimum and no listed versions below `omp.compatibility.host`. See [package.json](../package.json) for the current list. It is declarative, not an OMP runtime gate or proof of live deployment checks. Publication waits for `sdk-policy`, all five `verify` lanes, `host-binary` and `minimum-host`. Local source-folder checks remain available without a tarball argument.

### Stock host boundaries and search cleanup

Keep the normal suites on unmodified OMP. Separate local OMP proposals and their acceptance expectations are not shipped, installed or prerequisites for these checks.

- **Search:** preserve the direct per-invocation guard. [Worker RPC](compatibility.md#optional-capability-contracts) does not carry a search invocation ID. Two additional probes fail on stock OMP: after a failed explicit-only call an independent identical automatic call on a shared signal can be skipped; an explicit-to-explicit retry can POST twice. Keep those probes separate from passing extension regressions. Reliable deduplication needs host-provided invocation identity or deduplication after hosted routes expand.
- **Replay:** compare the actual journal and [live `CostGate`](compatibility.md#wire-and-accounting-boundaries) separately. A $0.004 discard plus a $0.001 replacement journals $0.005 but meters only $0.001 live on stock OMP. The extension must not inflate the delivered result. Metering discarded attempts exactly once is an upstream change.
- **Teardown:** `EBUSY` removing a search fixture is a cleanup failure, not a search assertion. Close the worker's model cache and port before its boot RPC settles. Close the main link and port, await worker termination, release the registry, auth storage and main cache, then restore directories and remove the fixture. Recursive removal allows three retries with a 100 ms backoff step; terminal errors must fail the test. Rerun both native Windows lanes; Linux skips do not establish Windows success.

### Warm-cache checks

The CLI smoke distinguishes failed discovery from cache hits. Count requests **within each invocation**, not across the whole smoke:

- **Outage fallback:** disable reported cost and return HTTP 503 for discovery. The failed-discovery count must increase during that invocation, and cached chat must still succeed without applying the reported charge.
- **Two fresh chat caches:** use the current `openai-completions` roster from automatic discovery and, in a separate profile, a single 1.8.1-style `omniroute-chat` row persisted by OMP's `models` command. Replace the seed loader with the current extension. For each cache, make discovery unavailable and run `auth-gateway stdio` without `session_start`. Require exactly one `POST /v1/chat/completions` **without rediscovery**. Check the reply, exact model ID, masked session tag and cache/memory/log bypass headers.
  - Snapshot the whole [SDK cache entry](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/catalog/src/model-cache.ts#L241-L259) in `agent/models.db` before dispatch when the SDK version matches. A package CLI cache miss fails the smoke. A standalone binary can write a [different materialization policy](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/catalog/src/model-cache.ts#L42-L54) even at the same version because the rules hash is part of the key.
  - For a different standalone version or a standalone SDK miss, open **only the disposable fixture's SQLite database, read-only**. Require one schema-15 `omniroute` payload matching `app-<CLI version>:*`. Snapshot the raw row and join freshness only on the same provider, policy and payload timestamp. Use the matching refresh time and authority when present, otherwise the payload's. Reject missing or ambiguous rows; use a matching SDK for unsupported schemas. This is a smoke reader, not runtime cache migration.
  - With either reader, require the expected model/API, payload identity, freshness within the SDK TTL and both effective and payload authority. Deep-compare the entire snapshot after dispatch, including timestamps. Checking IDs and APIs alone misses freshness-only writes. This tests cache semantics, not SQLite file byte identity, [mixed selections or custom cache paths](configuration.md#cache-limitations-and-troubleshooting).
- **Cached images:** use `auth-gateway stdio` before `session_start` on the fresh catalog. Accept inline generation and reject a URL-only edit. Each call must make exactly one authenticated POST with no discovery or result download. The SDK checks additionally cover edit fallback, streamed limits, cancellation and hook restoration after another registry unloads, including offline rows from a custom cache path.
- **Audio listing:** run `omp models find omniroute --kind all --json` twice in a separate profile. Require both `omniroute/duplex` (STT) and `omniroute-speech/duplex` (TTS) each time, exactly one authenticated `GET /audio/v1/models` on the cold invocation and no fixture requests on the warm one. An exact provider lookup hides the companion.
- **Command routing:** check the single entry and the RPC notifications for gated help, a refused retired action and a local count. Local counting must use the host tokenizer even with no extension-local dependencies. No inference or token-count POST is allowed in this scenario.

Direct CLI invocations have a 45-second timeout. Tool scenarios require two chat requests: the streamed tool call, then the real tool result before final text. Web search also requires exactly one `/v1/search` request. Specialty requests have five-second abort signals. Teardown removes the temporary profiles and stops loopback servers.

### Manual and platform checks

Keep [optional capability](configuration.md#optional-judgments-web-search-and-video) cases offline: start with all switches unset, then enable them explicitly against synthetic loopback routes. Check both native judge wires with a colliding chat ID, the provider search hook through a web-role candidate, and generation versus Fal queue/poll with disposable working-directory files. Never send a real prompt, query or judgment to exercise a fixture.

In a disposable interactive terminal, compare the display with the fixture's request log:

- Check that OMP lists one `omniroute` slash entry before and after sign-in. `/omniroute help` must stay local. In the control center search for a model action with **/**, cancel, then use **I** to put a command into an empty draft without dispatch. Verify an existing draft survives. Complete `usage sessions --sort cost --or` and check that the full path and arguments survive completion.
- Cancel `/omniroute setup controls` at each dialog, then apply one change and compare `/omniroute setup controls json`. A cancelled or stale selection must not refresh. With background watching enabled, match a local monitor to its native `/jobs` ID, cancel the local job, and verify no remote cancellation or further poll occurs.

- Inspect `/omniroute model` on the current and minimum hosts. Filter the cached list, select a speech twin, then cancel another lookup. Only the selected result should need health. Compare `/omniroute requests summary current` with the retained per-session history.
- Exercise `/omniroute media edit` with synthetic references and a disposable PNG mask. Declining must send nothing. For an approved loopback edit, check the exact prefix, model, input order, output file signature and single POST.

- After an unmarked successful catalog GET, `/omniroute status` should show `Catalog freshness: unconfirmed` and the last successful GET without a reported fallback. A repeated response can be stale while the gateway refreshes it. Keep the explicit `last-good` warning distinct. Status itself must not make a request.
- Run `/usage` and `/omniroute usage` on a multi-account fixture. Expect a short summary in the first and a navigable table in the second. Switching among Overview, Accounts and Budgets should not issue additional GETs. Check `/omniroute usage json` for the skipped self-status notice and no `/v1/me/status` GET by default, then a GET with a trusted `OMNIROUTE_LIVE_QUOTA_REFRESH=true` in a new fixture launch. Check that minute and rolling five-hour edges stay out of native reset scheduling while detailed readings and independent fixed resets remain available.
- In a private writable workspace, enter `/omniroute media video generate <fixture-model> clip.mp4 <synthetic-prompt>`. Check the external-URL warning and limits, then cancel at the billable confirmation. Require zero generation POSTs. On POSIX repeat in a group-writable, nonsticky directory: expect refusal **before** confirmation or submission.
- For [queue recovery](configuration.md#queue-receipt-recovery), simulate a lost receipt and an existing reservation on loopback. Decline recovery first: no second POST. Confirm only against the fixture and require the same connection and idempotency key, then poll the returned job once. Never log the key, prompt or authorization header.

For automated video cases, hold a generation or poll open while a competing command targets the same destination. Exercise transitions before the session ID changes, external-URL refusal without retry, and cleanup warnings alongside save failures. Use synthetic media and never contact a foreign download host.

- **POSIX generation:** before and after approval, probe an exclusive hard link from private staging into the protected output directory. Simulate `EXDEV` on that link even with matching device IDs; require zero POSTs. A group- or world-writable nonsticky workspace cannot protect probe cleanup. This generation preflight is not a ban on saving a Fal poll result from protected same-device staging.
- **Windows:** verify the canonical workspace and profile have matching roots and device IDs. Probe links and remove temporary entries only inside profile staging, not in the workspace where ACLs are unknown. This does not prove that final publication will succeed.
- **Delivery race:** create the destination after dispatch. Preserve the existing file. After successful generation but failed delivery, require just one POST, a possible-charge warning and operator guidance, not a suggestion to resubmit with another filename. A failed local save of an existing Fal job can instead be retried by polling that job.

These fixtures check client registration/transport behavior, not a production model's availability, quality, billing, or every provider-specific image option. Native usage UI rendering is not covered. Do not replace actual SDK/CLI checks with mock registration assertions.

## Releases and GitHub Packages

The package is `@actu4l-human/omp-omniroute`; `.npmrc` maps only this scope to GitHub Packages, and `publishConfig.registry` prevents accidental publication to npmjs.org. The `repository` URL links the package to this GitHub repository. TypeScript is shipped directly, with no compilation or bundled OMP SDKs. `files` allows only runtime source, documentation, and safe examples; `.env`, tests, dependencies, workflows, and local profiles are not packaged.

### One-time setup

1. Push the workflow/configuration files to `main` after review. Local files do not activate GitHub Actions.
2. In **Settings → Actions → General → Workflow permissions**, enable **Allow GitHub Actions to create and approve pull requests**. This was disabled when the workflow was prepared. The workflow declares its own narrowly scoped job permissions; do not enable blanket write permissions or add an npm token.
3. Keep Actions enabled and permit the pinned official GitHub and Google Release Please actions. Publishing uses the repository's `GITHUB_TOKEN` with `packages: write`; only the publishing job receives that permission. The release job can write releases, PRs, and their labels but has no package permission.
4. After the first publication, check package access and visibility. GitHub npm packages start private; a public repository does not by itself guarantee a public package. Set package visibility to public if desired. Downloads require authentication even for public packages.

### Version and documentation policy

Use Conventional Commit PR titles and **squash merge** to preserve them in `main` history. The `main` ruleset requires an up-to-date PR with the title check, SDK policy, five verification lanes and both host checks. It blocks direct pushes, force pushes and branch deletion, including for administrators. A separate reviewer is not required. Keep the ruleset's required check names in sync when renaming jobs.

| Change | Example | Version effect |
|---|---|---|
| Backward-compatible feature | `feat: add model filtering` | Minor |
| Bug fix or performance change | `fix: preserve zero cost`, `perf: reduce catalog work` | Patch |
| Breaking contract | `feat!: change override schema`, or a `BREAKING CHANGE:` footer | Major |
| Documentation | `docs: clarify profile setup` | Included in release notes; can produce a patch release |
| Internal maintenance | `ci: update workflow`, `test: cover timeout` | No release on its own |

Release Please opens/updates a release PR with `package.json`, `package-lock.json`, `.release-please-manifest.json`, `CHANGELOG.md`, and the annotated package version in `README.md`. Review the generated notes and add migration instructions for breaking changes. Automation does not infer or rewrite the operational documentation: update affected configuration/compatibility instructions with the change that needs them.

The initial manifest is `1.1.0`, matching the pre-automation source version; the bootstrap SHA excludes the imported history. The first new release advances from that baseline according to subsequent commits. It does not retroactively publish `1.1.0`. Generated release commits use GitHub's automation identity, not a developer's local Git name.

### Workflow execution

- `ci.yml` runs on PRs, manual/reusable invocation and daily at 00:17 UTC (`17 0 * * *`). Ordinary merges do not start another compatibility matrix. It uses npm **12.2.2**, the Node lanes above, and package-local Bun. Unit tests, typechecking, SDK integration tests, package-content checks, and the real CLI against each packed tarball must pass. The verified canonical tarball is retained as the `npm-package` Actions artifact for 14 days. Stale SDK pins or failures against a new breaking release block publication until migration passes; polling is not instantaneous adaptation.
- `.github/dependabot.yml` checks the two OMP SDKs every six hours in UTC, excludes them from cooldown, and groups major/minor/patch updates with the lockfile in one `build(deps-dev)` PR. Review and migrate breaking changes; automatic merging is not configured. An SDK bump must also add the new version to `omp.compatibility.tested` in `package.json` (`test/manifest.test.ts` fails otherwise). See the [Dependabot options reference](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference) for schedule, grouping, and cooldown semantics.
- **SDK release metadata** (`sdk-metadata.yml`) runs at `47 */6 * * *` UTC and can be launched manually on `main`. It only amends a signed Dependabot commit directly based on the default-branch revision, in this repository, changing only the two SDK pins and lockfile. Both pins, both lock entries and both public `latest` tags must agree. The metadata job reads PR blobs as data without checking out or executing PR code. It proposes the version in `omp.compatibility.tested` **on the PR**, with a head-SHA precondition and a [Dependabot rebase marker](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/manage-your-dependency-security/manage-dependabot-prs#allowing-dependabot-to-rebase-and-force-push-over-extra-commits). An outdated base, unsigned commit, unrelated edits or mismatched versions require review. It never merges, publishes or certifies the change. Approve any pending Actions run and require green CI on the latest head before merging.
- The metadata job scans open PRs targeting `main` before proposing any changes. If all five pages of 100 PRs are full, it reports an incomplete scan and makes no proposals. Review the grouped update manually rather than interpreting that result as “no update.”
- `release.yml` runs on pushes to `main`. For an ordinary merge, check the Release Please result rather than waiting for another CI run. Merging a Release Please PR creates `vX.Y.Z` and a GitHub release. It calls the same CI workflow at the **release commit SHA**, checks the tag against the packed version, then publishes that exact tested tarball to GitHub Packages. A GitHub release may exist even if verification or publication fails; check the workflow before announcing package availability.
- The canonical lane records the SHA-256 of the packed `.tgz` separately from the Actions archive digest. Both host checks and publication require a matching, single tarball after download. If either integrity check fails, investigate the producing run and its artifact rather than bypassing the check or repacking for publication.
- Before installing the development npm pin, the read-only `minimum-host` job dry-runs publication offline with the npm bundled with Node 26. The publish job selects that exact Node release and checks both versions before exposing the package token. A mismatch stops publication; do not install a replacement package manager in the write-capable job.
- Under [GitHub's current event rules](https://docs.github.com/en/actions/how-tos/writing-workflows/choosing-when-your-workflow-runs/triggering-a-workflow), `GITHUB_TOKEN`-created or updated PRs generate **approval-required** runs for `opened`, `synchronize`, and `reopened`. A user with write access must select **Approve workflows to run** on the PR before merging. Other bot-triggered PR activity types, including `edited`, do not create runs; bot-created release/tag events also do not trigger a separate publication workflow. Publishing therefore stays in the same workflow. A manual **CI → Run workflow** on the release branch runs verification but **does not run the PR-title job** and is not a substitute for that required PR check. If approval-free automatic PR checks are needed, use an approved GitHub App token as a separately reviewed configuration change; no personal token is required by this setup.
- On a failed publish, rerun **failed jobs** in that release run while its artifact is available. Do not rerun all jobs after a release has already been created: Release Please will no longer emit `release_created`. Never reuse a published version for different contents; ship a new patch release instead.

### Missing grouped SDK update PR

1. Check that **Dependabot version updates** are enabled in repository settings and that `.github/dependabot.yml` is on the default branch. Security alerts and security-fix PRs are separate; a green scheduled CI run does not trigger Dependabot.
2. In **Insights → Dependency graph → Dependabot**, inspect the root npm version-update job logs for configuration or resolution errors, ignored updates and PR limits. Check for an existing `omp-sdk` PR and use **Check for updates** to rerun the job if available.
3. For a manual refresh, compare `npm view '@oh-my-pi/pi-ai@latest' version` and `npm view '@oh-my-pi/pi-coding-agent@latest' version`. If they differ, wait for matching releases. Otherwise run `npm install --save-dev --save-exact '@oh-my-pi/pi-ai@latest' '@oh-my-pi/pi-coding-agent@latest'` (use `npm.cmd` on Windows). Check that both exact pins, the root lock entry and both resolved versions agree. Add the version to `omp.compatibility.tested`; keep only supported, verified entries at or above the host floor. Preserve earlier evidence in [compatibility.md](compatibility.md). Review `package.json` and `package-lock.json` together, then run the clean install, tests, typecheck, integrations and packed CLI smoke before merging.

### Local packaging smoke

These commands require no credentials and do not publish:

```sh
mkdir -p dist
npm pack --ignore-scripts --pack-destination dist
npm run test:cli -- dist/*.tgz
npm publish ./dist/*.tgz --dry-run --ignore-scripts
```

Use the filename printed by `npm pack` after a version bump. On PowerShell, create the directory with `New-Item -ItemType Directory -Force dist` and use `npm.cmd`. Keep registry credentials in the user-level npm login/secret store; never commit tokens or copy the gateway `.env` into a package.

## Authorized read-only deployment check

Only run this against a deployment you are authorized to inspect. Use a trusted file containing **both** the intended gateway URL and its key. Replace `.env` below with that file's path, for example the active profile's `agent/.env`. This standalone script parses the file without shell evaluation and bypasses OMP's dotenv precedence and project filter. It forces live quota refresh off even if the file enables it. The [doctor's checks](configuration.md#doctor-and-health) include key-scoped sessions, spend and legacy usage, but skip `/v1/me/status`. The script prints statuses/counts, not the URL, credential, raw payload, or account details:

```bash
node --input-type=module -e "import {readFileSync} from 'node:fs'; import {parseEnv} from 'node:util'; import {readConfig} from './src/catalog.ts'; import {runDoctor} from './src/doctor.ts'; const env=parseEnv(readFileSync('.env','utf8')); env.OMNIROUTE_LIVE_QUOTA_REFRESH='false'; const report=await runDoctor(readConfig(env),env.OMNIROUTE_API_KEY); console.log(JSON.stringify({checks:report.checks.map(({id,status})=>({id,status})),modelCount:report.modelCount,health:report.health}));"
```

`self-status: unavailable` means the check was skipped, not that permission was denied. A [live status check](configuration.md#usage-permission-and-reverse-proxies) needs separate authorization: even a GET can trigger billable inference to refresh a shared quota. A live inference run also needs authorization for the model and scope. Never copy `.env`, private URLs, API keys, or account/spend data into fixtures or documentation. Do not change server permissions automatically to make a check pass.

## Refreshing the upstream contract review

1. Record published OMP package versions and engine requirements separately from the exact source commit inspected. Record OmniRoute's stable release separately from its development branch/ref; do not call a development branch a release.
2. Inspect provider registration, async factories, loading precedence, dynamic discovery/refresh, model kinds/APIs, usage hooks, tool schema, and custom-stream concurrency ownership. Check chat cost handling, exported specialty interfaces and the [judge, web role and video contracts](compatibility.md#optional-capability-contracts).
3. Inspect OmniRoute catalog pagination/defaults, metadata/capabilities, pricing units, Bearer authentication, health states, optional usage permission, SSE cost, and request-control headers. Compare stable and development files where claims rely on both.
4. Reproduce a suspected incompatibility with a source-shaped fixture. Keep schema identity separate from deployment version, retain path-prefix derivation, and avoid inferred alias rules or provider impersonation.
5. Run the pinned checks above, including the actual CLI and HTTP transports. Any approved live checks must be labeled separately from fixture results.
6. Update [compatibility.md](compatibility.md) with observed commands, versions, results, immutable source links, and untested boundaries. Do not copy historical pass counts, future-dated ledgers, or independent-review claims without new evidence. Update affected configuration/installation instructions in the same change.
