# OmniRoute remediation — `feat/omniroute-19-5-1-combined`

## PR #19 — combined review of `5882306..8246906`

The findings below concern the combined branch, not additional numbered findings in the historical checkpoints. References: OMP [19.5.1](https://github.com/can1357/oh-my-pi/tree/1260b67459232c47a4bfacc979d95c929f6e3525) (minimum) and [19.6.0](https://github.com/can1357/oh-my-pi/tree/f8e5b80af1229795be26731e0904864a0090f3de), OmniRoute [release/v3.8.56](https://github.com/cheaper-inference/OmniRoute/tree/68b36bec98bfa031d391f89472a7f9b1d0182e0d). Test filenames are relative to `test/`.

| Finding | Disposition and scope | Evidence |
|---|---|---|
| High · warm-cache ownership | **FIXED** — retain conflict evidence, not dispatch authority, across ambiguous same-path clears. A third CLI cannot claim the surviving private row or its history. | `reported-cost.integration.ts` |
| High · `/restart` policy | **FIXED** — project conflicts over insecure HTTP, search, judgments or video carry a refusal into the replacement process even if the project file disappears. | `profile-trust.integration.ts` |
| Medium · `/tan` immediately after `/fresh` | **FIXED** — require a traced clone, separate map, matching cache affinity and one reset parent. Keep attribution child-only until the parent rebinds. | `primary-wire.integration.ts` |
| Medium · rolling five-hour limit | **FIXED** — label the oldest spend expiry in detail, omit it from native scheduling and retain fixed deadlines. | `usage.test.ts` |
| Medium · translated cache writes | **FIXED** — use valid mixed-TTL tiers in Chat and Responses estimates and unpriced discards without changing delivered usage or overriding reported charges. | `native-replay.integration.ts` |
| Medium · Decisions cap before attachment | **FIXED for identifiable survivors** — a discovered registration retains the 400+1 split across a distinct source unload; final clear removes the rule. If a same-path clear erases both aliases, recovery waits for exact attachment. | `judgment.integration.ts` |
| Medium · disabled runtime discovery | **FIXED for attached registries** — check live chat and individual judge toggles before authenticated discovery. Before attachment OMP supplies a key but no registry identity; the extension cannot enforce per-registry settings there. | `judgment.integration.ts` |
| Medium · synthetic speech twin | **FIXED** — suppress speech on transcription-only endpoints unless explicitly overridden; preserve genuine twins and raw pagination. | `catalog.test.ts`, `specialty.integration.ts` |
| Medium · TabiToken Opus 5 | **FIXED** — pin effort on early-folded Claude aliases; keep the separate thinking base, custom IDs and literal tiers distinct. | `request-boundaries.integration.ts` |
| Medium · video publication and recovery | **FIXED** — probe the actual protected POSIX destination, refuse unsafe shared workspaces and catch same-device `EXDEV` before submission. Windows probes private staging on the verified volume, not workspace ACLs. After a save collision, retry a recoverable poll, not paid generation. | `video.test.ts` |
| Medium · catalog freshness | **FIXED** — record successful GETs, not proof of freshness. An unmarked stale-while-revalidate response shows `unconfirmed`. | `extension.test.ts` |
| Medium · keyless search policy | **DOCUMENTED** — neither OMP's keyless switch nor an empty fallback chain restricts gateway backend selection. Enforce restrictions at the gateway. | `docs/configuration.md`, `search.integration.ts` |
| Compatibility · mixed CLI and SDK | **FIXED** — when cache policies differ, inspect the standalone writer's schema-15 fixture payload and matching freshness row read-only. | `cli-smoke.ts` |
| CI · SDK policy | **FIXED locally** — both development pins and lock entries match npm `latest` at review (19.6.0); retain the 19.5.1 floor. | `manifest.test.ts`, `package.json`, `package-lock.json` |
| CI · Windows search cleanup | **MITIGATION IMPLEMENTED** — close worker and main caches and ports, await termination and bound directory-removal retries. Final cleanup errors still fail the test. Check both Windows lanes on [PR #19](https://github.com/Actu4l-Human/omp-omniroute/pull/19/checks) for the current native result. | `search.integration.ts` |

### Stock OMP 19.5.1 and 19.6.0

- **Medium · #25 PARTIAL** (`search.integration.ts`). Direct search keeps its per-invocation parsed-query guard. Worker RPC copies the query and supplies no tool-call ID. Two separate `[PR19]` probes failed on stock OMP: an independent identical automatic search can consume an explicit failure's retry ticket on a shared signal, and a configured explicit `web/hosted` fallback can POST twice. Reliable separation needs host invocation identity or deduplication after route expansion.
- **#16 BLOCKED upstream** (`native-replay.integration.ts`, `[R16]`). The journal records a $0.004 discard plus a $0.001 replacement. Against a $0.003 cap the live gate meters only $0.001; the restored gate sees $0.005. Inflating the replacement would double-count the journal. Use a gateway-enforced limit.

**LOCAL-ONLY proposals, not stock results.** A separate OMP 19.6.0 test copy deduplicated expanded routes, scoped extension signals per search and charged discards once to the admitting gate while forwarding the journal callback. **91 upstream tests** and **69 extension search/replay tests** passed with local acceptance expectations, including the two worker probes. Neither proposal ships with this extension or was installed globally.

### CI and local evidence

[Original hosted run 49070400139](https://github.com/Actu4l-Human/omp-omniroute/actions/runs/49070400139) **failed** at `8246906`: SDK policy expected 19.6.0, found 19.5.1. Windows Node 26 locked had 268 passes / 5 failures; latest had 272 / 1. All six were `EBUSY` removing search fixtures, not deduplication assertion failures; the logs did not identify the open handle. Title and three Ubuntu jobs passed; release-binary smoke was skipped. No new hosted result is claimed.

Local Linux arm64, Node 26.13.0, Bun 1.4.4: initial regressions produced **9 unit and 29 SDK failures**. After fixes, `npm test` passed **481** with **3 Windows-only skips**, `npm run test:integration` passed **313 on each stock SDK**, and `npm run typecheck` passed. CLI smoke passed for both matching versions and both mixed SDK/standalone directions. Isolated PTY checks covered unconfirmed status, quota opt-in, video cancellation in a private workspace and refusal in a nonsticky group-writable workspace. No live inference or native Windows verification.

---

## Medium and Low findings, #8–35

**Historical checkpoint `aa37ebe..8246906`.** The follow-on scope authorized all 23 Medium and 5 Low findings, including publication of the High checkpoint and the verified follow-on changes to the same branch. Work started from a clean checkout at `aa37ebe002`. The seven High findings and their earlier verification are recorded separately below.

**26 fixed, 1 partial (#25), 1 blocked upstream (#16).** The combined review corrected #25's classification; the verification totals below are the original checkpoint results. The live enforcement gap was reproduced with the actual OMP cost gate, regression-tested and documented. The extension does not control that gate. There were no false positives or already-fixed items. See the [execution plan](remaining-plan.md) and individual evidence for [sessions and discovery](worker-E.md), [accounting and limits](worker-F.md), [protocols and catalog](worker-G.md), and [video and compatibility](worker-H.md).

### Status

The files column lists the primary implementation or documentation paths. The regression column lists files under `test/`, with counts of `[R…]` test cases including controls. The operator references in `README.md`, `docs/configuration.md`, `docs/compatibility.md` and `docs/development.md` describe the combined behavior.

| # | Finding | Status | Files Changed | Regression Test Added |
|---|---|---|---|---|
| 8 | `/tan` with a separate state map | FIXED | `src/session-routing.ts`, `src/registration.ts` | `primary-wire.integration.ts` (3): first on resume, mapped parent and hook handoff |
| 9 | `/fresh` then mapless `/handoff` with a retained child | FIXED | `src/lifecycle.ts`, `src/registration.ts`, `src/session-routing.ts` | `primary-wire.integration.ts` (1): active compaction only, no credential pin |
| 10 | Opaque foreground provider session ID | FIXED | `src/session-routing.ts`, `test/reported-cost.integration.ts` | `primary-wire.integration.ts` (3): real request trace, retained child, advisor and judge isolation |
| 11 | Parent ID in sticky step-summary Messages metadata | FIXED | `src/reported-cost.ts` | `request-boundaries.integration.ts` (1): generated owner masked, caller IDs preserved |
| 12 | Superseded discovery rolled back the picker | FIXED | `src/registration.ts`, `src/lifecycle.ts`, `src/session-routing.ts` | `reported-cost.integration.ts` (4): both completion orders, prepared factory drain and branch during periodic discovery |
| 13 | Stale missing-model warnings and inspection | FIXED | `src/lifecycle.ts`, `src/extension.ts` | `reported-cost.integration.ts`, `extension.test.ts` (2): F5 recovery and delayed health |
| 14 | Translated cache writes omitted or priced as input | FIXED | `src/attempt.ts`, `src/telemetry.ts` | `native-replay.integration.ts` (6): Chat and Responses, inclusive/exclusive counters, two discard paths |
| 15 | Interrupted streams appeared free | FIXED | `src/attempt.ts`, `src/telemetry.ts` | `native-replay.integration.ts` (3): cancelled backoff and missing versus explicit zero usage |
| 16 | Discarded costs not metered by OMP's live gate | BLOCKED | `README.md`, `docs/configuration.md`, `docs/compatibility.md` | `native-replay.integration.ts` (1): real journal and live versus restored `CostGate`; see upstream boundary below |
| 17 | Inferred exhaustion despite a non-blocking budget flag | FIXED | `src/usage.ts` | `usage.test.ts` (2): both flag values at the cap |
| 18 | Expired readings and misleading minute reset deadlines | FIXED | `src/usage.ts` | `usage.test.ts` (5): stored and live rollover, monthly budget and sliding quota |
| 19 | Replayed credits and scope of session spend | FIXED | `src/telemetry.ts`, `src/session-query.ts` | `telemetry.test.ts`, `diagnostic-commands.test.ts`, `spend.test.ts` (3): hit vs miss, tagged rows only |
| 20 | Generated Claude effort selectors collapsed to one default | FIXED | `src/catalog.ts`, `test/reported-cost.integration.ts` | `request-boundaries.integration.ts` (1): real low/high Chat payloads through a synthetic translation boundary |
| 21 | Official DeepSeek Flash images stripped | FIXED | `src/catalog.ts` | `request-boundaries.integration.ts` (1): PNG data URL and negative controls |
| 22 | Fixed speech codecs mislabeled | FIXED | `src/catalog.ts` | `catalog.test.ts`, `specialty.integration.ts` (7): lookalikes, overrides, actual file signatures and extensions |
| 23 | Decisions cap lost after another source unloaded | FIXED | `src/judgments.ts`, `src/registry-guard.ts` | `judgment.integration.ts` (2): new 400+1 judge after unload and disabled same-ID provider after removal |
| 24 | Drex used generic System One | FIXED | `src/judgments.ts` | `judgment.integration.ts` (3): both authorized IDs split 512+1 with media substitution; generic control |
| 25 | Repeated hosted search after candidate expansion | PARTIAL | `src/web-search.ts` | `search.integration.ts` (11): direct invocation guard and selected mirrored sequences; see stock RPC limits above and below |
| 26 | Restarted catalog continuation mixed generations | FIXED | `src/catalog-pages.ts` | `gateway.test.ts` (4): 501-row restart, exact twin suffix, malformed replay, same-page duplicate |
| 27 | Mirrored Copilot sent unsupported tiers | FIXED | `src/reported-cost.ts` | `request-boundaries.integration.ts` (2): Chat and Responses, mirrored Codex control |
| 28 | Audio twins and image budget changes indistinguishable | FIXED | `src/changes.ts`, `README.md` | `changes.test.ts` (2): kind/selector and effective limits; `cli-smoke.ts` verifies both selectors |
| 29 | Concurrent generation and polls targeted one file | FIXED | `src/video.ts`, `src/video-output.ts` | `video.test.ts` (7): aliases, competing polls, cancellation, replacement and release |
| 30 | Session transition admitted before video confirmation | FIXED | `src/video.ts` | `video.test.ts` (4): switch/branch during key lookup or dialog while IDs still match |
| 31 | External video URL led to unsafe retry advice | FIXED | `src/video.ts`, `src/video-output.ts` | `video.test.ts` (4): advance warning, no external fetch, validated reference, no resubmission |
| 32 | Hard-link support and cleanup not checked independently | FIXED | `src/video.ts`, `src/video-output.ts` | `video.test.ts`, `video-output.test.ts` (4): both preflights and failed saves with cleanup warnings |
| 33 | Unsupported minimum host advertised | FIXED | `package.json`, `docs/development.md` | `manifest.test.ts` (1), `cli-smoke.ts`: staged support declaration and actual OMP 19.5.1 |
| 34 | Older native CLI warm-cache support overstated | FIXED | `package.json`, `docs/configuration.md` | `manifest.test.ts` (1), `cli-smoke.ts`: prior versions excluded, current native cache exercised |
| 35 | Smoke assertions and linked script path handling | FIXED | `test/run-bun.ts`, `test/cli-smoke.ts` | `run-bun.test.ts` (1): alias and unrelated script arguments; full cache identity, authority, freshness and one cold audio GET verified in both CLIs |

### Verification results

Linux arm64, Node 26.13.0, Bun 1.4.4, OMP 19.5.1 (`1260b67459`), OmniRoute `release/v3.8.56` source (`68b36bec98`). Native OMP Astra agents worked on isolated, disjoint targets. The coordinator ran all checks with disposable profiles and synthetic gateway responses. No live gateway, provider calls or paid jobs were used in testing.

**743 passed, 0 failed, 2 Windows-only skips** across the two suites. That is **88 net additional cases** over the High checkpoint. All 89 `[R…]` cases passed (42 unit, 47 SDK), including a revised existing twin test. All 45 `[H…]` cases passed. CLI and PTY checks are separate.

- Before production edits: **36 Node failures, 3 passes** (2 controls and 1 file with no matches); **31 SDK failures, 5 passes**. The passing #16 characterization asserts the upstream discrepancy rather than pretending to enforce a cap.
- The first joined run passed 397 affected unit cases with two Windows skips; 244 SDK cases passed and two old foreground fixtures lacked host request instrumentation. After using the SDK trace in the fixture, all 246 affected SDK cases passed without weakening the production guard. Six additional integration failures reproduced across #8, #12, #23 and #25: the focused run went from **14 passed, 6 failed** to **20 passed, 0 failed**.
- `npm test`: **470 passed, 0 failed, 2 skipped**. `npm run test:integration`: **273 passed, 0 failed** across eight files. `npm run typecheck`, the standalone launcher typecheck below, runtime LSP diagnostics (29 files), and `git diff --check` passed. `npm run lint --if-present` skipped: no repository linter or formatter is configured.
- Package manifest and archive agreed on 38 allowlisted entries. Both `npm run test:cli` modes passed; neither connection trace showed any non-loopback IP connection. Both hosted the native and 1.8.1-style cache fixtures on **19.5.1**, not earlier hosts. The isolated terminal exercised `/omniroute-doctor`, `/omniroute-status`, `/omniroute-usage` and cancellation at the external-URL video warning. Startup, doctor and usage made no self-status GETs by default and one each with consent. No terminal POST or output file resulted.
- The supplemental Node-only compilation of `test/*.ts` is outside `tsconfig.json` and is **not green**. It reported the same 34 diagnostics on the High checkpoint and the corrected tree after normalizing line/column locations, including missing Bun globals and test-fixture typing. The project typecheck and the explicit launcher check are green.

Commands used from the extension root (Bash arrays abbreviate repeated file lists; `artifacts`, `logs` and `hostomp` name the disposable output directories and the verified standalone executable):

```bash
units=(test/manifest.test.ts test/run-bun.test.ts test/extension.test.ts test/usage.test.ts test/telemetry.test.ts test/diagnostic-commands.test.ts test/spend.test.ts test/video-output.test.ts test/video.test.ts test/cost.test.ts test/catalog.test.ts test/gateway.test.ts test/changes.test.ts)
sdk=(./test/reported-cost.integration.ts ./test/specialty.integration.ts ./test/judgment.integration.ts ./test/search.integration.ts ./test/request-boundaries.integration.ts ./test/primary-wire.integration.ts ./test/native-replay.integration.ts)
node --test --test-name-pattern='^\[R[0-9]+\]' "${units[@]}"
node test/run-bun.ts test "${sdk[@]}" -t '^\[R[0-9]+\]'
node --test "${units[@]}"
node test/run-bun.ts test "${sdk[@]}"
node test/run-bun.ts test ./test/primary-wire.integration.ts ./test/reported-cost.integration.ts ./test/judgment.integration.ts ./test/search.integration.ts -t '^\[R(8|12|23|25)\]'
npm test
npm run test:integration
npm run typecheck
tsopts=(--ignoreConfig --noEmit --target ES2022 --lib ES2024,DOM --module NodeNext --moduleResolution NodeNext --strict --allowImportingTsExtensions --types node --skipLibCheck)
node_modules/.bin/tsc "${tsopts[@]}" test/run-bun.ts test/run-bun.test.ts
node_modules/.bin/tsc "${tsopts[@]}" test/*.ts
npm run lint --if-present
git diff --check
archive=$(npm pack --ignore-scripts --silent --pack-destination "$artifacts")
npm pack --ignore-scripts --dry-run --json
strace -f -qq -e trace=connect -o "$logs/r11final.package.connect" npm run test:cli -- "$artifacts/$archive"
OMNIROUTE_SMOKE_CLI="$hostomp" strace -f -qq -e trace=connect -o "$logs/r11final.binary.connect" npm run test:cli -- "$artifacts/$archive"
```

### Remaining boundaries

- **#16: live enforcement is upstream.** OMP 19.5.1 can journal $0.004 plus $0.001 but meter only $0.001 against a $0.003 live cap. The extension-side test and warning are complete. OMP must meter the discard exactly once; adding it to the replacement would double-count the journal. Use a gateway-enforced limit.
- **#25: partial on stock OMP 19.5.1 and 19.6.0.** Direct callers share a parsed execution identity. Worker RPC lacks a tool-call ID; matching an explicit failure to an automatic fallback on a shared signal is heuristic. It can suppress an independent identical call or miss an explicit-to-explicit retry. `retry.fallbackChains.web: []` removes the default hosted fallback, not every other search provider.
- **#29–35:** destination reservations are process-local, not cross-process filesystem locks. Windows and earlier OMP binaries were not run. No settlement, live translator, live codec or external delivery claim is made. No other numbered review item was deferred.

---

# Earlier High-severity checkpoint — `fix/remediation-f1022cd`

**7 confirmed, 7 fixed, 0 blocked.** The review of `f1022cd4412e34975e8f46073a26334a3c742b4c` contained no Critical findings. The checkout was clean before `git switch -c fix/remediation-f1022cd`. This report covers the High fixes before the subsequent authorization to push and address the remaining severities.

Target: OMP **19.5.1** (`1260b67459`) and OmniRoute **release/v3.8.56** (`68b36bec98`). Four disjoint native OMP Astra work packages followed the [plan](plan.md). The coordinator ran the pre-fix reproductions and final gates. Tests used disposable profiles, synthetic credentials, injected handlers and loopback servers, not a live gateway or paid inference.

## Status

Paths in the table are repository-relative. Counts refer to distinct new tests, including positive controls, not the number of times each test ran.

| # | Finding | Status | Files Changed | Regression Test Added |
|---|---|---|---|---|
| 1 | `/restart` could authorize a rejected project gateway | FIXED | `src/extension.ts`, `test/profile-trust.integration.ts`, `README.md`, `.env.example`, `docs/configuration.md`, `docs/compatibility.md` | `[H1]` 4: two-process environment handoff with the project file present or removed, profile key alone or a profile pair; fresh-launch recovery. |
| 2 | Project dotenv could override privacy or quota consent | FIXED | `src/extension.ts`, `test/profile-trust.integration.ts`, `README.md`, `.env.example`, `docs/configuration.md`, `docs/compatibility.md` | `[H2]` 13: matching/opposing settings, actual wire and history, project consent, empty exports with conflicting `.env.local`, trusted exports and replacement after removal. |
| 3 | Sessionless native chat lost protection when a second source was removed | FIXED | `src/registration.ts`, `src/registration-owners.ts`, `src/registry-guard.ts`, `src/session-routing.ts`, `test/reported-cost.integration.ts`, `docs/configuration.md`, `docs/compatibility.md` | `[H3]` 7: fresh and queued calls, one-shot and live registrations, repeated same-path drains, distinct sources and last-owner unregister. Assert protected transport and billing or refusal before HTTP, and final teardown. |
| 4 | A mapless CLI call could use another registry's worker controls and history | FIXED | `src/registration.ts`, `src/registration-owners.ts`, `src/registry-guard.ts`, `src/session-routing.ts`, `test/reported-cost.integration.ts`, `docs/configuration.md`, `docs/compatibility.md` | `[H4]` 5: direct and queued calls with shared and independently loaded extension copies, plus queued side-call handoff with exact attribution and histories. |
| 5 | Retained hosted search could bypass provider disablement | FIXED | `src/web-search.ts`, `test/search.integration.ts`, `docs/configuration.md`, `docs/compatibility.md` | `[H5]` 2: direct and mirrored worker searches retain a valid key and model. One enabled POST succeeds; disabling prevents a second POST. |
| 6 | Same-ID metadata refresh could reset the selected role and retry chain | FIXED | `src/lifecycle.ts`, `test/reported-cost.integration.ts`, `README.md`, `docs/configuration.md`, `docs/compatibility.md` | `[H6]` 3: real OMP role journal and retry candidates for idle child and foreground empty chains and an active fallback walk. Catalog pricing still refreshes. |
| 7 | Self-status GET could trigger billable inference on a cold shared quota | FIXED | `src/catalog.ts`, `src/commands.ts`, `src/doctor.ts`, `src/usage.ts`, `src/extension.ts`, `test/doctor.test.ts`, `test/usage.test.ts`, `test/diagnostic-commands.test.ts`, `test/extension.test.ts`, `test/cli-smoke.ts`, `README.md`, `.env.example`, `docs/configuration.md`, `docs/compatibility.md`, `docs/development.md` | `[H7]` 11: manual usage, doctor, native polling, denied legacy access, malformed and explicit settings, mock downstream inference count. Also tightened the existing packaged CLI check. Project-only consent is counted under #2. |

Evidence and source references: [A — launch](worker-A.md), [B — routing and selection](worker-B.md), [C — search](worker-C.md), [D — quota](worker-D.md).

## Verification results

**Final totals: 655 passed, 0 failed, 2 Windows-only skips.** All **45 new cases** passed (11 Node, 34 SDK). The CLI and terminal checks below are additional and not included in this total. Platform: Linux arm64, Node 26.13.0, Bun 1.4.4. Commands ran from the extension root with an isolated home and local tools.

### Reproduction and integration corrections

| Command | Observed results |
|---|---|
| `node --test --test-name-pattern='^\[H[1-7]\]' test/doctor.test.ts test/usage.test.ts test/diagnostic-commands.test.ts test/extension.test.ts` | Before production edits: 8 failures, 4 passes reported by Node (3 positive cases and 1 file with no matching test). |
| `node test/run-bun.ts test ./test/profile-trust.integration.ts ./test/reported-cost.integration.ts ./test/search.integration.ts -t '^\[H[1-7]\]'` | Before production edits: 19 failures, 3 passes, 71 filtered. Combined with Node: 27 failing scenarios covering **every** High finding. |
| `node --test test/doctor.test.ts test/usage.test.ts test/diagnostic-commands.test.ts test/extension.test.ts` | Baseline 143 passed. Initially 151 passed, 3 existing callers failed because they required live self-status. After explicit fixture consent: 154 passed, 0 failed. Existing permission and redaction assertions retained. |
| `node test/run-bun.ts test ./test/profile-trust.integration.ts ./test/reported-cost.integration.ts ./test/search.integration.ts` | Baseline 71 passed; first joined run 93 passed. Expanded cases exposed one same-path removal gap and one incorrect test expectation about attribution versus sticky affinity (95 passed, 2 failed). After correction: 98 passed, 0 failed, before the seven additional boundary cases below. |
| `node test/run-bun.ts test ./test/reported-cost.integration.ts -t '^\[H3\]'` | 5 passed, 2 failed before the explicit unregister correction; **7 passed, 0 failed**, 66 filtered afterward. The SDK intentionally retains aliases on unregister; the extension no longer treats this alone as proof of a native owner. A separate one-owner SDK probe matched the base after repair: provider and native hook absent, custom alias still present. |
| `node test/run-bun.ts test ./test/reported-cost.integration.ts` | 73 passed, 0 failed after teardown repair. Both first-offline-refresh cases seeded the old 1.8.1 `omniroute-chat` roster and passed. |
| `node test/run-bun.ts test ./test/profile-trust.integration.ts` | 17 passed, 4 failed with empty launcher exports and conflicting dotenv layers. The false quota opt-in reached the mocked status endpoint twice. After checking OMP-injected names as well as effective values: **21 passed, 0 failed**. |

### Final gates after all code changes

| Command | Result |
|---|---|
| `npm test` | **429 passed, 0 failed, 2 skipped** (Windows drive-relative path and PE/Bun shim cases). |
| `npm run test:integration` | **226 passed, 0 failed**, 8 files, 2,977 assertions. |
| `npm run typecheck` | Passed (`tsc -p tsconfig.json`). TypeScript language-server diagnostics also found 0 errors across all 29 runtime files. |
| `node_modules/.bin/tsc --ignoreConfig --noEmit --target ES2022 --lib ES2024,DOM --module NodeNext --moduleResolution NodeNext --strict --allowImportingTsExtensions --types node --skipLibCheck test/run-bun.ts test/run-bun.test.ts` | Passed. |
| `npm run lint --if-present` | **Skipped:** the repository defines no lint script or linter configuration. `git diff --check` passed; it checks whitespace, not lint. |
| `npm pack --ignore-scripts --silent --pack-destination /tmp/omni-impl.Ve2XdS1L/artifacts` and `npm pack --ignore-scripts --dry-run --json` | Actual archive and dry-run manifest matched all 38 allowlisted entries, including all runtime files and no remediation files. All 58 local document link targets existed. |
| `strace -f -qq -e trace=connect -o /tmp/omni-impl.Ve2XdS1L/r10final.package.connect npm run test:cli -- /tmp/omni-impl.Ve2XdS1L/artifacts/actu4l-human-omp-omniroute-1.8.1.tgz` | Packaged SDK CLI smoke passed. 21 loopback IP connects, 0 non-loopback. |
| `OMNIROUTE_SMOKE_CLI="$HOME/.local/bin/omp" strace -f -qq -e trace=connect -o /tmp/omni-impl.Ve2XdS1L/r10final.binary.connect npm run test:cli -- /tmp/omni-impl.Ve2XdS1L/artifacts/actu4l-human-omp-omniroute-1.8.1.tgz` | Standalone OMP 19.5.1 smoke passed. 21 loopback IP connects, 0 non-loopback. |

**Terminal check.** The coordinator ran `verify_high_tui('/tmp/omni-impl.Ve2XdS1L/artifacts/actu4l-human-omp-omniroute-1.8.1.tgz')` against the extracted package in two isolated PTYs. The first harness assumption of two stored-usage reads omitted OMP's automatic startup poll. After separately observing startup, `/omniroute-doctor`, `/omniroute-status` and `/omniroute-usage`, both modes passed: three stored reads per run and **zero** `/v1/me/status` GETs by default versus **three** with trusted opt-in. Status showed `unavailable` and `ok` respectively. No POSTs or non-loopback IP connections occurred in either terminal run.

**Supplemental diagnostics, outside the project check.** `tsconfig.json` includes only `index.ts` and `src`. Inferred editor projects for tests varied with Bun's additional `fetch.preconnect` typing. To compare like for like, the coordinator ran the following on both an isolated `f1022cd` snapshot and the final tree. Both returned the **same 16 diagnostics** after normalizing line/column locations, including missing Bun globals/types under Node-only settings and existing fixture types. This ad hoc test compilation is **not** a passing check. There were no new diagnostics in the comparison.

```sh
node_modules/.bin/tsc --ignoreConfig --noEmit --target ES2022 --lib ES2024,DOM --module NodeNext --moduleResolution NodeNext --strict --allowImportingTsExtensions --types node --skipLibCheck test/cli-smoke.ts test/diagnostic-commands.test.ts test/doctor.test.ts test/extension.test.ts test/profile-trust.integration.ts test/reported-cost.integration.ts test/search.integration.ts test/usage.test.ts
```

## Items deferred at the High checkpoint (superseded above)

- **23 Medium:** #8–12, #14–18, #20–26, #29–34. **5 Low:** #13, #19, #27–28, #35. No severity expansion was requested. These findings and the separate operational suggestions were not remediated or marked resolved.
- No in-scope design decisions are blocked. After a project conflict, quit and relaunch OMP from a clean trusted shell; `/restart` intentionally keeps the refusal. Ambiguous chat ownership can cause a local refusal rather than an unprotected request. Role-sensitive selection metadata can remain deferred while the catalog refreshes.
- `OMNIROUTE_LIVE_QUOTA_REFRESH=true` is an explicit opt-in for doctor, manual usage **and automatic polling**. On the reviewed gateway the resulting status check can incur charges. There was no live inference, real account validation or native Windows execution. The restart tests simulate the host environment handoff between separate Bun processes, not an OS-level restart on each platform.
