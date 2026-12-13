# Worker C — High #5: retained search after provider disablement

**Confirmed and fixed.** OMP 19.5.1 expands `web/hosted` using a retained session model even after `disabledProviders` changes (`packages/coding-agent/src/web/search/index.ts:277–287,452–474`). Worker calls run the same hook on main with the owning registry (`thread/services/model-registry-mirror.ts:152–161,306–311`). The hook previously read `authStorage.keys.get` directly, bypassing the registry’s refusal. A valid key could still send the query to OmniRoute’s `/v1/search` and potentially upstream (`src/app/api/v1/search/route.ts:175–200,441–457`).

**Fix:** `src/web-search.ts` now calls `params.modelRegistry.getApiKey(model,params.sessionId,{signal})` before dispatch. The registry returns no key for a disabled provider (`config/model-registry.ts:5639–5655`), so the hook stops before HTTP.

**Regression cases** in `test/search.integration.ts` use isolated settings, a disposable profile, in-memory auth and loopback HTTP. Each retains the model and a valid stored key while disabling `omniroute` in the live registry after one successful control POST.

- `[H5] a retained hosted search cannot POST after disabledProviders changes on the live registry`
- `[H5] a worker retaining a mirrored hosted model cannot POST after main disables its provider`

**Coordinator-run evidence:**

- Red (`red-sdk.log`): `node test/run-bun.ts test ./test/profile-trust.integration.ts ./test/reported-cost.integration.ts ./test/search.integration.ts -t '^\[H[1-7]\]'` — both H5 cases failed at `test/search.integration.ts:184`: `Expected length: 1`, `Received length: 2`. Each disabled search sent a second POST.
- Joined (`joined-sdk.log`): `node test/run-bun.ts test ./test/profile-trust.integration.ts ./test/reported-cost.integration.ts ./test/search.integration.ts` — 93/93 SDK tests passed. Both disabled searches returned an error and no sources, with no second POST.
