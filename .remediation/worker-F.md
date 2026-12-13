# B — Inspection and limits (#14–19)

Five extension fixes; **#16 is an OMP live-enforcement limitation, not fixed by the extension**. The coordinator’s offline runs used OMP 19.5.1 (`1260b67459`) and synthetic responses matching OmniRoute `release/v3.8.56` (`68b36bec98`). Against High checkpoint `aa37ebe002`, 15 tagged cases failed and four passed (`red-sdk.log`, `red-unit.log`). All 20 passed in `r11impl.sdk.log:238–247` and `r11impl.unit.log:86,283,301,345–349,358–359`, including one later month-end case. These are not settled billing measurements.

## #14 — Translated Claude cache writes

OmniRoute `open-sse/translator/response/claude-to-openai.ts:389–427` can exclude `cache_creation_tokens` from the prompt. OMP `packages/ai/src/providers/openai-completions.ts:2655–2692` and `openai-shared.ts:4660–4668` read `cache_write_tokens`. `src/attempt.ts` now normalizes the aliases once, adds writes only when explicitly excluded and prices the corrected inspection and discard snapshots. `src/telemetry.ts` keeps `ompTotalUsd` separate from the estimate.

`test/native-replay.integration.ts` **[R14]: five failures, one native-counter control passed → six passed**. Translated Chat went from 110 tokens to 2,110 (100 input, 2,000 writes, 10 output; $0.00612 estimated). Inclusive Responses separates 40 reads and estimates $0.00613 without replacing OMP’s $0.00213. Empty Chat and internally retried Responses each journal one corrected discard, not a surcharge on the replacement.

## #15 — Interrupted attempts

`src/attempt.ts` previously recovered only failed Responses on a cleared abort. It now retains observed Messages counters for inspection and distinguishes missing counters from explicit zero. `src/telemetry.ts` no longer falls back to the empty native total for an unknown estimate.

`test/native-replay.integration.ts` **[R15]: two failures, one explicit-zero control passed → three passed**. Cancelling Messages backoff preserves 2,140 tokens and a $0.00264 estimate instead of zero, with no discard and a zero delivered total. Chat EOF after visible text without usage now reports unknown; explicit zero still estimates $0.

## #16 — Recorded spend versus live admission

**[R16] passed before and after, characterizing the discrepancy.** `test/native-replay.integration.ts:184–211` uses real `SessionManager.inMemory()`, `journalCompletion` and `CostGate` with an injected retry and inspection off. It mirrors OMP `packages/coding-agent/src/sdk.ts:5452–5459`: `src/attempt.ts` forwards the discard to the usage-only journal. `session/session-manager.ts:477–508` counts both `model_usage` and assistant messages. `session/cost-gate.ts:59–65,104–111` meters only the final stream result.

The journal held $0.004 before appending the $0.001 reply and $0.005 afterward. At `session.maxCost=0.003`, the live gate spent only $0.001 and `check()` allowed another request; a new gate seeded from the journal refused it. The test checks admission, not another dispatch. **OMP must meter discards once upstream.** Inflating the delivered reply would double-count the discard in the journal.

## #17 — Primary metered budget

OmniRoute `src/domain/costRules.ts:379–381` compares projected spend strictly above the cap. `src/usage.ts` previously inferred exhaustion from complete `usage.cost` counters and ignored an explicit non-block. It now recomputes allowance from the matching global primary `budget` row. `test/usage.test.ts` **[R17]: false failed, true passed → both passed**. At $10/$10, `exceeded:false` leaves headroom unknown; `true` reports exhausted. Both remain informational in native usage, not key-wide blocks.

## #18 — Rollover and sliding quotas

`src/usage.ts` extends the weekly-only expiry guard to fixed windows expiring during probes, keeps old and current readings separate and demotes expired rows to information. OmniRoute `src/lib/db/keyQuota.ts:226–238` weights the previous minute: 3,000 tokens still contribute 1,500 against 1,000 TPM at OMP’s 30-second scheduling grace. The full report labels the bucket edge; native usage omits that deadline, not the exhausted measurement or unrelated fixed resets.

`test/usage.test.ts` **[R18]: four failures → five passed**. Daily token rollover in full and native reports, stored-only daily expiry and sliding-minute scheduling all failed initially. The additional month-end spend/budget separation case first passed in `joined-unit.log:273`.

## #19 — Replayed credits and tagged spend

**[R19]: three failures → three passed.**

- **Credits:** OmniRoute `open-sse/handlers/chatCore/semanticCache.ts:235–250` can replay original usage with zero incremental cost. `src/telemetry.ts` now checks for a confirmed zero-cost hit before copying credits. `test/telemetry.test.ts` retains 0.2 credits on the miss, suppresses them on replay and preserves $0 incremental and $0.004 saved. This was misleading inspection, not evidence of a second debit.
- **Coverage:** `src/session-query.ts` now labels `/omniroute-spend session` as tagged requests only. `incomplete:false` describes returned pages, counters and pricing, not the transcript. `test/diagnostic-commands.test.ts` verifies only the hashed `clientSessionId` is queried with interception off; `test/spend.test.ts` verifies the warning remains with two complete tagged pages after interception resumes. Neither a raw ID lookup nor a broader query is needed.
