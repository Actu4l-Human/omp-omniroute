# D — High #7: live quota consent

**High #7 — confirmed, configuration-dependent; fixed in the extension.** Doctor, manual usage and automatic polling now skip `GET /v1/me/status` unless `OMNIROUTE_LIVE_QUOTA_REFRESH=true`. The coordinator’s post-migration unit run passed all 11 `[H7]` cases.

## Cause

On the reviewed base, `src/doctor.ts:123,192,236` and `src/usage.ts:168–187,247–249` unconditionally probe self-status. `/omniroute-usage` and `/omniroute-doctor` enter these paths at `src/commands.ts:80,107`; `src/registration.ts:153` supplies the native usage adapter. OMP 19.5.1 schedules status-line refreshes (`packages/coding-agent/src/modes/interactive/status-line.ts:995–1058`) and calls the registered provider with credentials (`packages/ai/src/auth/usage.ts:435,794–805,871–880`).

In OmniRoute 68b36be, a DB key with self-usage and account-quota access can reach a shared account via `src/app/api/v1/me/status/route.ts:27–54` and `src/lib/usage/apiKeySelfService.ts:345–352,416`. A cold/stale unthrottled snapshot triggers scheduled refresh (`apiKeySelfServiceAccounts.ts:291–309,332–355,398,426–432`), not a cache-only option. `src/lib/usage/providerLimits.ts:1066–1081,1314–1318` → `open-sse/services/usage.ts:338–339` → `usage/anthropicApiKey.ts:39–54` can POST a one-token messages probe. Legacy JSON uses stored snapshots (`src/lib/usage/internalUsageCommand.ts:285–316,609–625`).

## Files changed for #7

- `src/catalog.ts` defaults `liveQuotaRefresh` to false. `src/commands.ts` warns both commands that opting in can trigger billable inference.
- `src/doctor.ts` reports skipped self-status as unavailable, not as proof of authorization or denial. `src/usage.ts` keeps stored usage, never falls back to live status after a denial without consent, and separates native report caches by consent mode.
- `test/doctor.test.ts` covers bearer verification with and without self-status. `test/usage.test.ts` checks unset, false, empty and invalid settings, legacy denial and opted-in self-only limits. The injected cold-account fixture counts downstream messages separately from gateway GETs: zero by default, one with opt-in.
- `test/diagnostic-commands.test.ts` covers both manual commands and legacy denial. Three existing caller fixtures across that file and `test/extension.test.ts` now opt in explicitly, retaining their permission, credential, redaction and request assertions.
- `test/cli-smoke.ts` checks that default CLI usage skips `/v1/me/status` while retaining the usage fraction and remaining allowance assertions.

## Coordinator evidence

Logs: `/tmp/omni-impl.Ve2XdS1L/remediation.f1022cd.9CDjXOvc/`.

- Before the fix (`red-unit.log`), 8 of 11 `[H7]` regressions failed; the three opted-in controls passed.
- Before fixture migration (`joined-unit.log`), all 11 `[H7]` cases passed. Three older callers still expected a successful self-status check or an authenticated status GET by default (151 passed, 3 failed).
- After migration (`callers-unit.log`), `node --test test/doctor.test.ts test/usage.test.ts test/diagnostic-commands.test.ts test/extension.test.ts` **passed 154, failed 0, skipped 0**.

The worker reviewed source and coordinator logs only. Packaged CLI results belong in `.remediation/SUMMARY.md`, not the unit-test count.
