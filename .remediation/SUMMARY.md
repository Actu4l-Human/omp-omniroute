# High-severity remediation — `fix/remediation-f1022cd`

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

## Remaining / deferred items

- **23 Medium:** #8–12, #14–18, #20–26, #29–34. **5 Low:** #13, #19, #27–28, #35. No severity expansion was requested. These findings and the separate operational suggestions were not remediated or marked resolved.
- No in-scope design decisions are blocked. After a project conflict, quit and relaunch OMP from a clean trusted shell; `/restart` intentionally keeps the refusal. Ambiguous chat ownership can cause a local refusal rather than an unprotected request. Role-sensitive selection metadata can remain deferred while the catalog refreshes.
- `OMNIROUTE_LIVE_QUOTA_REFRESH=true` is an explicit opt-in for doctor, manual usage **and automatic polling**. On the reviewed gateway the resulting status check can incur charges. There was no live inference, real account validation or native Windows execution. The restart tests simulate the host environment handoff between separate Bun processes, not an OS-level restart on each platform.
