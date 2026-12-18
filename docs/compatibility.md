# Compatibility and verification

[README](../README.md) · [Configuration](configuration.md) · [Development commands](development.md)

The [minimum host](#omp-1951-development-baseline) is **19.5.1**; the [development SDKs](#omp-1982) are **19.8.2**. The installed-host checks on **19.4.4** included live chat and a `read` tool round trip. They are not evidence of live operation on newer versions.

## OMP 19.8.2

The [19.8.2 release](https://github.com/can1357/oh-my-pi/tree/e3b95344b3f24c7bbe42c9e482b05419cd337a00) aligns [pi-ai](https://registry.npmjs.org/@oh-my-pi/pi-ai/19.8.2) and [pi-coding-agent](https://registry.npmjs.org/@oh-my-pi/pi-coding-agent/19.8.2) on the same `pi-catalog` version. Mixing these SDKs across releases can load incompatible `Effort` types. The minimum host remains 19.5.1 and both SDKs still support Bun 1.4.4.

## OMP 19.8.1

The [19.8.1 host release](https://github.com/can1357/oh-my-pi/releases/tag/v19.8.1) matches the published [pi-ai](https://registry.npmjs.org/@oh-my-pi/pi-ai/19.8.1) and [pi-coding-agent](https://registry.npmjs.org/@oh-my-pi/pi-coding-agent/19.8.1) pins. Both retain the Bun 1.4.4 minimum. The [source delta from 19.8.0](https://github.com/can1357/oh-my-pi/compare/2fdb99749e7c4d1a913f8b60a883197af464c559...9c981a2d0d023a6fc9abff7429312e840db3f43c) leaves the extension registration, discovery, usage and provider dispatch contracts intact. The [native judge](https://github.com/can1357/oh-my-pi/blob/9c981a2d0d023a6fc9abff7429312e840db3f43c/packages/ai/src/judgment/native.ts) now rejects probabilities outside 0–1 and can report billed usage from rejected replies. The [new Chat Completions cost policy](https://github.com/can1357/oh-my-pi/blob/9c981a2d0d023a6fc9abff7429312e840db3f43c/packages/catalog/src/compat/rules/providers/litellm.kdl) applies to LiteLLM, not `omniroute`. Keep the extension's reported-cost handling for all chat transports, including USD ticks, cache hits and discarded attempts.

## OmniRoute 3.8.56 development review (0e65fbe)

The development branch [`release/v3.8.56` at `0e65fbe`](https://github.com/cheaper-inference/OmniRoute/tree/0e65fbe29df2b32c8dacc0a77051324409062cef) is distinct from the [stable v3.8.55 release](https://github.com/cheaper-inference/OmniRoute/releases/tag/v3.8.55). Comparing the complete trees across [426 commits since `db8bfd5`](https://github.com/cheaper-inference/OmniRoute/compare/db8bfd558e6b82f682b4d55a893692c88c267b03...0e65fbe29df2b32c8dacc0a77051324409062cef) found the same 159 route entry points under `src/app/api/v1` and `src/app/api/usage`. Three changed: image edits, Messages and web fetch. Shared handlers also changed without adding routes.

- Exact [OpenAI IDs](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/open-sse/config/providers/registry/openai/index.ts#L29-L74) include `gpt-6.3-astra` and `gpt-5.6`. Preserve the distinction between the [gateway's upstream Responses routing](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/tests/unit/openai-gpt-family-responses-22705.test.ts#L128-L173) and the client API. Both the [Anthropic](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/open-sse/config/providers/registry/anthropic/index.ts#L77-L152) and [Claude](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/open-sse/config/providers/registry/claude/index.ts#L89-L166) registries use hyphenated 4.x model IDs. The earlier Anthropic spellings remain recognized for older gateways.
- Successful [image edits](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/src/lib/images/editCost.ts#L12-L33) distinguish a known bill, including zero, from an unknown charge. Untagged price headers alone are not bills. Native and command edits use this rule without changing the inline-only image policy.
- [OpenRouter decision rows](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/src/app/api/v1/models/catalogOpenrouter.ts#L18-L20) are [tagged `systemone` in judge discovery](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/src/app/api/v1/_shared/decisionCatalog.ts#L26-L34). Use that catalog and preserve the full nested ID. The [web fetch selector](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/src/app/api/v1/web/fetch/route.ts#L260-L315) now considers output format when choosing a provider. No client-side vendor substitution is needed.
- [Web fetch metadata](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/open-sse/executors/deepseek-fetch.ts#L43-L61) can mark returned content as truncated. [Search results](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/open-sse/handlers/search/searchProxy.ts#L329-L371) can be empty with valid usage. Neither case implies that the full page was received or that another provider cannot find a match.
- The [Claude effort translator](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/open-sse/translator/request/openai-to-claude/thinkingConfig.ts#L86-L111) reports a change via [streaming](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/open-sse/handlers/chatCore/streamingResponseHeaders.ts#L68-L70) and [non-streaming](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/open-sse/handlers/chatCore/nonStreamingResponseHeaders.ts#L75-L77) response headers. This is gateway translation evidence, not an upstream acknowledgment.
- [Messages errors](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/src/shared/utils/anthropicErrorEnvelope.ts#L69-L96) can include `type: "error"` alongside the nested error. The [NewAPI HTTP 500 refusal](https://github.com/cheaper-inference/OmniRoute/blob/0e65fbe29df2b32c8dacc0a77051324409062cef/tests/unit/provider-error-classification-gaps.test.ts#L107-L150) is a request failure, not a transient outage. Only exact structured evidence qualifies; message text does not.

**Verification:** On Linux arm64 with Node 26.15.1, npm 12.2.2 and Bun 1.4.4, `npm ci`, `npm run typecheck`, `npm test` and `npm run test:integration` passed with the 19.8.1 SDKs. `npm run test:cli -- <tarball>` passed for the packed extension using both the SDK CLI and the [official 19.8.1 Linux arm64 executable](https://github.com/can1357/oh-my-pi/releases/download/v19.8.1/omp-linux-arm64) verified against its release SHA-256. These checks used disposable profiles and loopback fixtures, including nested OpenRouter judge discovery. They do not establish live account access, settled costs or Windows behavior.

## OmniRoute 3.8.56 tip review (db8bfd5)

**No host or gateway migration required.** The reviewed `release/v3.8.56` tip [`db8bfd558e6b82f682b4d55a893692c88c267b03`](https://github.com/cheaper-inference/OmniRoute/tree/db8bfd558e6b82f682b4d55a893692c88c267b03) was an unreleased development snapshot, not evidence of what a live gateway serves. The [400-commit delta from `a6f1a4d`](https://github.com/cheaper-inference/OmniRoute/compare/a6f1a4d648d8c5c934060a488b0124ac17509203...db8bfd558e6b82f682b4d55a893692c88c267b03) covered 159 route files under `src/app/api/v1` and `src/app/api/usage`: **0 new / 0 removed / 1 changed**. Only the management route `/api/usage/analytics` changed. The client-facing differences were in stream handling, translation and model metadata. The review used OMP 19.7.1 and extension 4.0.0 (`697e475`); the minimum host remains 19.5.1.

The [configuration reference](configuration.md) covers the existing gateway routes now used for Fal discovery and cancellation, batch and file inventory and cleanup, search providers, private session transcripts, segmentation, quota consent and exact model lookup. Compression directives are requests, not evidence of the applied plan. Late stream failures, model rejection and request-scoped refusals are distinct from discovery and credential failures. The Gemini schema caution and advertised video inputs are diagnostic facts, not new serialization capabilities. Cached catalog queries still use local rows. No bulk batch deletion, management calls or duplicate vendor adapters are needed.

**N1 — native rate-limit headers.** On all four chat lanes OMP can observe HTTP headers, but [usage ingestion](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/auth/usage.ts#L731-L761) invokes the parser only after resolving an active OAuth credential. The OmniRoute login returns a string, which [OMP stores as `api_key`](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/auth/oauth.ts#L107-L114). Even a pinned connection’s [forwarded Anthropic limits](https://github.com/cheaper-inference/OmniRoute/blob/db8bfd558e6b82f682b4d55a893692c88c267b03/open-sse/handlers/chatCore/upstreamAccountHeaders.ts#L7-L20) describe the serving upstream account, not the gateway key. They stay in private inspection. Native `fetchUsage` keeps key-wide limits from [self-service status](https://github.com/cheaper-inference/OmniRoute/blob/db8bfd558e6b82f682b4d55a893692c88c267b03/src/app/api/v1/me/status/route.ts#L42-L73) separate from account readings.

**N3 — service tiers beyond OpenAI.** OMP [assigns Messages to the Anthropic family](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/types.ts#L212-L227) but [does not realize priority](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/types.ts#L347-L360) for `omniroute` Messages. The [serializer](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/providers/anthropic.ts#L3984-L3987) requires first-party priority or a dedicated Fast SKU. Neither applies, even though the [native Claude passthrough](https://github.com/cheaper-inference/OmniRoute/blob/db8bfd558e6b82f682b4d55a893692c88c267b03/open-sse/config/anthropicHeaders.ts#L348-L386) can forward speed. None of the four lanes resolves a Google or Devin tier family. Model lineage does not change provider identity. Keep the eligible Codex `openai` controls and distinguish requested from reported tiers; do not inject beta headers, suffixes or first-party flags.

## Gateway workflows on OMP 19.5.1–19.7.1

Use the [current command map](configuration.md#commands). Historical observations below retain the command names used at the time; those spellings are not aliases.

- The [extension command interface](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/extensibility/extensions/types.ts#L2113-L2120) accepts argument completions. [Dispatch](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/session/agent-session.ts#L12422-L12448) separates the command name at a space. The extension keeps the same `/omniroute` entry through sign-in. [Interactive input handling](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/extensibility/extensions/types.ts#L1708-L1719) is not a universal safeguard for automation.
- Native [jobs and their owner](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/extensibility/extensions/runner.ts#L2185-L2198) are local to OMP. A confirmed terminal state stops a matching extension monitor. An absent snapshot entry does not prove the status of a remote job.
- The following gateway contracts are from the **development snapshot** [`a6f1a4d` on `release/v3.8.56`](https://github.com/cheaper-inference/OmniRoute/tree/a6f1a4d648d8c5c934060a488b0124ac17509203), not a claim about every deployment. [Endpoint declarations](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/src/shared/constants/modelSupportedEndpoints.ts#L42-L76) distinguish conversation, audio and other kinds. The extension requires unambiguous evidence before inferring a specialty. [Combo capabilities](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/src/app/api/v1/models/catalogHelpers.ts#L288-L308) can omit `structured_output` when members disagree. Absence is not false.
- OmniRoute can report [translated fields removed upstream](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/open-sse/utils/droppedRequestFields.ts#L40-L46) on [streaming](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/open-sse/handlers/chatCore/streamingTail.ts#L430-L437) or [nonstreaming](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/open-sse/handlers/chatCore/nonStreamingResponse.ts#L1299-L1308) responses. The inspector treats `X-OmniRoute-Dropped-Fields` as affirmative evidence only, not as a complete list of unsupported options. [Catalog timeouts](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/src/app/api/v1/models/catalogCache.ts#L503-L540) distinguish a cached snapshot from an unavailable build.

The gateway [computes personal usage separately from cached account readings](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/src/lib/usage/internalUsageCommand.ts#L604-L626). OMP’s [usage history query](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/usage.ts#L212-L236) has no gateway or credential filter. The opt-in [History view](configuration.md#local-usage-preferences) takes observations from the credential-bound usage fetch, not a scan of other credentials’ history.

OmniRoute's [session list and detail implementation](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/src/lib/usage/apiKeySelfService.ts#L467-L544) binds both calls to the requesting key. Pagination is by offset, not a frozen snapshot. The [recent request query](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/src/lib/db/agentSessions.ts#L355-L397) sorts by time and ID and can substitute zero for missing timing data. The dashboard does not use these rows to reconstruct a bill.

OMP's [model-aware tokenizer](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/agent/src/tokenizer.ts#L341-L439) uses a model family or a default encoding. The [strict counting path](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/agent/src/tokenizer.ts#L289-L313) can fall back to a byte bound. A local count is an estimate, not metering evidence.

OMP distinguishes the [original role alias and expanded patterns](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/task/structured-subagent.ts#L601-L608) from a [replacement supplied by an extension](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/task/structured-subagent.ts#L659-L684). The displayed ID need not be the wire ID: [effort routing](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/catalog/src/model-thinking.ts#L188-L194), [OpenAI transformations](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/providers/openai-shared.ts#L779-L796) and [extra request fields](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/providers/openai-shared.ts#L949-L956) can change it. The [native role preview](configuration.md#subagent-policies) is not proof of which upstream eventually served a turn.

The interactive controller [mirrors ordinary selectors](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/modes/controllers/extension-ui-controller.ts#L588-L607) to [writable collaboration guests](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/collab/host.ts#L426-L448). The [live search selector, hook confirmation and hook input](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/modes/controllers/extension-ui-controller.ts#L1560-L1631) are local. Sensitive choice lists use local search or an OMP overlay, not a mirrored selector. This does not change how OMP delegates tool approvals.

The gateway [documents response-cost, token and cache-hit headers](https://github.com/cheaper-inference/OmniRoute/blob/a6f1a4d648d8c5c934060a488b0124ac17509203/docs/reference/API_REFERENCE.md#L153-L157) for non-streaming chat and several media routes. A zero cost header alone does not distinguish an unpriced request from free service. Local receipt details do not promote those hints into `usage.cost`.

The [19.7.1 model registry](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/config/model-registry.ts#L5703-L5725) does not forward `recordAffinity` to the credential resolver. The extension uses OMP’s [non-pinning API-key lookup](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/ai/src/auth/cascade.ts#L465-L483) for stored login rows when asking for a provider key outside chat. An active key’s source kind alone cannot distinguish a configured override from an extension fallback.

OMP supports [amount-only usage rows](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/slash-commands/helpers/usage-amounts.ts#L4-L28). These show spend rather than headroom. Omitting the window keeps them out of [cross-window quota binding](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/session/usage-display.ts#L176-L200); omitting a fraction keeps them out of the [status-line quota](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/modes/interactive/status-quota.ts#L118-L126).

## OMP 19.8.0

The [19.8.0 release](https://github.com/can1357/oh-my-pi/tree/2fdb99749e7c4d1a913f8b60a883197af464c559) updates both development SDKs. [pi-ai](https://registry.npmjs.org/@oh-my-pi/pi-ai/19.8.0) and [pi-coding-agent](https://registry.npmjs.org/@oh-my-pi/pi-coding-agent/19.8.0) still require Bun 1.4.4 or newer. The minimum supported host remains 19.5.1.

## OMP 19.7.1

Both [published SDKs](https://github.com/can1357/oh-my-pi/tree/e79d8af59aee0a1b441c2d7f725d0681f1780918) accept Bun 1.4.4. The [release notes](https://github.com/can1357/oh-my-pi/releases/tag/v19.7.1) rename `/refresh` to `/reload` and replace `/reload-plugins` with `/reload keep`. They also cover terminal attachment handling, retry policy and side-request settings. This does not make a gateway model a built-in service or a new native TTS route.

- [19.7.1 applies the configured output ceiling](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/config/model-patch.ts#L209-L219) to extension models instead of a silent 64K clamp. A restored model can therefore have additional compatibility metadata. A pending switch accepts only the matching host projection, not an arbitrary cached row.
- [Native tool selection, session entries and service tiers](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/extensibility/extensions/types.ts#L2527-L2573) are separate from [wire tool declarations](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/session/session-tools.ts#L1860-L1892). Native [job and external-agent results](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/extensibility/extensions/types.ts#L1144-L1190) go to the agent, so terminal-only monitoring does not use these delivery channels.
- OMP distinguishes [cache lifetimes and reported writes](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/session/cache-warmer.ts#L179-L212) from eligibility for warming. The [registry](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/catalog/src/build.ts#L454-L468) can also infer a tokenizer if the extension does not assign one.
- [OmniRoute’s Responses subpath handler](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/app/api/v1/responses/%5B...path%5D/route.ts#L49-L85) documents native `compact` passthrough. [Chat translation](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/tests/unit/responses-compaction-chat-translation-19730.test.ts#L118-L132) is not V2 support. OMP's [compaction transport](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/agent/src/compaction/openai.ts#L419-L457) need not traverse the chat wrapper. The [manual operation](configuration.md#manual-remote-compaction) uses an explicitly approved, bounded request and OMP's [custom result boundary](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/session/session-maintenance.ts#L2096-L2108). OMP [restores replacement history by provider](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/session/session-context.ts#L403-L418); provider identity alone is insufficient to authorize relay replay.
- [Native Mnemopi settings](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/mnemopi/settings.ts#L204-L247) do not imply inheritance of an extension login. [Native stdio](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/cli/auth-gateway-stdio.ts) resolves credentials in the child profile instead. Neither workflow is a guarantee about live gateway availability, retention, actual pricing or Tern rendering.

## OMP 19.7.0 and OmniRoute 3.8.56

The [19.7.0 SDKs](https://github.com/can1357/oh-my-pi/tree/3f8bb10314a384db288cd724e52bcb93b590217c) retain the [extension provider contract](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/extensibility/extensions/types.ts#L2646-L2733). Both accept Bun 1.4.4. The gateway reference is the [development branch snapshot](https://github.com/cheaper-inference/OmniRoute/tree/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7), not a released or identified deployment.

- **Session ownership.** On newer hosts, [handoff](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/session/compaction/handoff.ts#L132-L151) uses the main [side-request options](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/session/agent-session.ts#L16752-L16771). Older hosts can send the mapless shape documented below. A detached [auto-learn capture](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/sdk.ts#L6994-L7003) has a separate provider state map. The parent map supplied since 19.6.1 can corroborate the live owner. A matching model or a claimed parent ID alone cannot authorize an unfamiliar map.
- **Model and tool changes.** [19.6.1](https://github.com/can1357/oh-my-pi/releases/tag/v19.6.1) changed preset persistence and introduced [optional searchable selectors](https://github.com/can1357/oh-my-pi/blob/5ab17fa19e9128932c8cf8a923704e82870fd913/packages/coding-agent/src/extensibility/extensions/types.ts#L436-L446). Clients without that control use paged dialogs. [19.7.0](https://github.com/can1357/oh-my-pi/releases/tag/v19.7.0) pins prompt and tool definitions and adds [stepped image eviction](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/session/provider-image-budget.ts#L238-L274) and [provider-change notifications](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/ai/src/types.ts#L876-L885). [Incremental tool declarations](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/ai/src/utils/tool-carry.ts#L4-L19) remain gated to verified endpoints.
- **Gateway compatibility.** Refresh retired [Claude Web selectors](https://github.com/cheaper-inference/OmniRoute/blob/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7/open-sse/config/providers/registry/claude/web/index.ts#L9-L58). [Responses translation](https://github.com/cheaper-inference/OmniRoute/pull/22154) includes refusals and custom calls; `RESPONSES_FAIL_ON_ABORT_FINISH` is a gateway opt-in. [MiniMax M3.1 Flash](https://github.com/cheaper-inference/OmniRoute/blob/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7/open-sse/executors/base/reasoningEffort.ts#L671-L693) can clamp low efforts. [OpenAI edits](https://github.com/cheaper-inference/OmniRoute/blob/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7/src/app/api/v1/images/edits/openAIEdit.ts#L37-L73) support multiple references and an inline PNG mask. Verify the deployed route before uploading files.
- **Budgets and cost.** [Group pools and personal allowances](https://github.com/cheaper-inference/OmniRoute/blob/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7/src/lib/budget/selfService.ts#L29-L100) do not establish [key-wide exhaustion](https://github.com/cheaper-inference/OmniRoute/blob/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7/src/lib/usage/meteredBudgetPolicy.ts#L109-L129). Keep their resets out of [native scheduling](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/session/scheduled-prompts.ts#L321-L348). The [discard journal](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/sdk.ts#L5567-L5575) and [live cost gate](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/session/cost-gate.ts#L58-L65) still measure different totals. See [request summaries](configuration.md#inspector-alerts-and-request-controls).

- **Judgments.** The [19.7.0 cooldown](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/judgment/index.ts#L1167-L1219) requires both a recognized model rejection and the requested ID. The gateway's [“Unknown Decisions model”](https://github.com/cheaper-inference/OmniRoute/blob/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7/src/app/api/v1/_shared/decisionsRoute.ts#L93-L99) wording differs from “Unknown model”. A subsequent call can try that candidate again. Refresh missing selectors rather than relying on a pause.
- **Fal and search.** The extension sends a bearer to [Fal submission](https://github.com/cheaper-inference/OmniRoute/blob/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7/src/app/api/v1/fal/run/route.ts#L20-L65) and polling. Only documented [budget rejection codes](https://github.com/cheaper-inference/OmniRoute/blob/0fb41d211dedc22ffb30fcd8a6b704435fcddcb7/src/lib/usage/budgetRuleLimits.ts#L16-L55) receive special treatment. [Stock worker RPC](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/thread/services/model-registry-mirror.ts#L306-L311) still has no unique search invocation ID. See the [deduplication limits](configuration.md#web-search).

### Native extension integrations

- The [19.5.1 host](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/extensibility/extensions/types.ts#L1120-L1147) and [19.7.0 host](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/extensibility/extensions/types.ts#L1142-L1168) expose optional native job and external-agent hosts. The [agent contract](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/extensibility/extensions/types.ts#L724-L802) publishes a result to OMP, not a private terminal. Local cancellation does not call a remote cancellation endpoint.
- [Native model mapping](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/config/custom-models.ts#L99-L115) and [default speech dispatch](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/ai/src/speech/index.ts#L27-L42) are runtime contracts. [Promotion and compaction](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/session/session-maintenance.ts#L4710-L4778) depend on available exact targets and host policy. These settings do not grant model access.
- [Responses audio and video serialization](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/ai/src/providers/openai-shared.ts#L2104-L2172) and [per-model usage shares](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/ai/src/usage.ts#L68-L87) are gated to 19.7+. Recognizing local fields does not prove a deployed translator forwards them or [the native dashboard](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/ui/overlays/panels/usage-dashboard.tsx#L764-L780) draws provider-specific charts.

### Provider, usage and operations contract update

The later [OmniRoute `release/v3.8.56` snapshot](https://github.com/cheaper-inference/OmniRoute/tree/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df) is a source reference, not a claim about a deployed gateway. That review used 19.7.0 development SDKs and a 19.5.1 minimum. There is no upstream patch or change to the provider ID.

- [Generated OMP configuration](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/lib/cli-helper/config-generator/omp.ts) uses a configured discovery manager. [OMP prefers configured discovery](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/config/model-registry.ts#L4354-L4361) to an extension for the same ID. A [temporary launcher](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/bin/cli/launch/adapters/omp.mjs#L81-L121) is also a separate provider source. A [sessions 401](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/app/api/v1/me/sessions/route.ts#L40-L54) alone cannot reject every deployment key.
- OMP's [usage contract](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/ai/src/usage.ts#L458-L472) controls on-demand probes separately from [status window recognition](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/modes/interactive/status-quota.ts#L68-L82). Gateway [daily and model usage](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/lib/usage/apiKeySelfServiceUsage.ts) is key-scoped. Shared account snapshots, lending allocations and metered budgets must not be treated as key-wide reset times.
- [Combo descriptions](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/app/api/v1/combos/projectCombo.ts), [auto candidates](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/app/api/v1/auto-combo/%5Bchannel%5D/candidates/route.ts) and [recent routing events](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/app/api/v1/explain/routing/route.ts) have different visibility and retention. A gateway trace ID need not equal the request ID exposed to the client. [OMP's served-model marker](https://github.com/can1357/oh-my-pi/blob/3f8bb10314a384db288cd724e52bcb93b590217c/packages/coding-agent/src/session/transcript/served-model-marker.ts#L17-L47) is attribution, not a reason to rewrite replay identity.
- [Persistent Responses](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/open-sse/executors/codex/persistentMode.ts#L204-L325) and [background lifecycle](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/lib/responses/persistentLifecycle.ts) do not turn a relay into an eligible native OMP Persistent provider. [Exclusive connections](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/src/sse/services/leaseContext.ts) require an explicitly scoped key, a restricted connection set and a per-request owner and generation.
- [Kimi API consolidation](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/open-sse/config/kimiProvider.ts) does not fold Web or Coding into the API product. The [Liquid judgment route](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/changelog.d/features/liquid-systemone-decisions.md) and [AssetFeed models](https://github.com/cheaper-inference/OmniRoute/blob/b9d35ae98e3fdf4ab84ef2dea6736531fd4d18df/tests/unit/provider-assetfeed-registry.test.ts) use gateway selectors rather than hardcoded discovery lists.

See [installation diagnostics](configuration.md#choosing-one-provider-source) and [optional operations](configuration.md#optional-operations) for failure and recovery behavior. Loopback fixtures cannot establish upstream account eligibility, whether a particular provider still accepts a route, actual charges, or native Tern rendering.

## Historical scope and baseline

This review covers the supplied extension source snapshot, not a Git diff: the initial `git status --short --branch` reported that the directory was not a Git repository. No LSP was configured. The goal is an extension-registered provider using OMP's normal discovery, model kinds, streaming, tool loop, and usage interfaces, not an upstream patch or an OMP built-in provider.

| Component | Reviewed baseline |
| --- | --- |
| Published `@oh-my-pi/pi-ai` | 18.18.1, Bun >=1.4.4 |
| Published `@oh-my-pi/pi-coding-agent` | 18.18.1, Bun >=1.4.4 |
| OMP `main` source | `24439066040e006eb08da7b204f0ac41c79d2de9` |
| Latest published OmniRoute release at review | v3.8.53, `191dce8d534ceb56c28a08e71381284a9a87838f` |
| OmniRoute development source | `release/v3.8.54`, `a952f49838625656a3341feceb6e8a60c962b150` |

These are fixed historical review baselines, not current dependency policy. Pins were retained during that review; development and release verification now require each SDK's latest published stable npm release, including breaking releases. The development branch is not described as a published 3.8.54 server. The deployment's exact release cannot be inferred from its catalog schema header.

The read-only upstream comparison found byte-identical stable/development versions of `src/lib/modelMetadataRegistry.ts`, `src/app/api/v1/models/catalogPricing.ts`, `src/app/api/v1/models/health/route.ts`, and `src/lib/usage/internalUsageCommand.ts`. The reviewed metadata, pricing, health, and usage contracts therefore apply to both inspected revisions.

## Findings and resolutions

| Finding | Resolution or boundary |
| --- | --- |
| OMP supports `registerProvider`, `fetchDynamicModels`, scoped `refreshDiscoverableProviders([PROVIDER], 'online')`, usage hooks, async factories, tools, reasoning efforts, and kind/API pairs | Retain registration and transport design; no host patch or impersonation |
| Manifest/index precedence supports a single root entry | Root `index.ts` re-exports `src/extension.ts`; runtime helpers moved into `src/`; manifest stays `./index.ts` |
| Custom-stream dispatcher owns the outer provider permit | Retain inner delegation guard in `src/reported-cost.ts`; integration checks confirm one dispatch and no nested-permit stall under a cap of one |
| Native OpenAI chat applies reported cost only for built-in `openrouter`/`cline-pass` names | Keep native chat when interception is off; use provider-owned `omniroute-chat` for inspector, controls, or reported accounting |
| OmniRoute pricing, capabilities, Bearer authentication, SSE `usage.cost`, optional usage permission, health states, and control headers match mapping | Retain units, metadata interpretation, URL derivation, and friendly usage-denial handling |
| **Low-severity defect:** absent deployment-version header incorrectly warned | Fixed only the version branch in `src/doctor.ts`: absent is informational `ok`; valid semver populates `version`; malformed/empty values warn without echoing them |
| `X-Model-Catalog-Version` is a schema identity, not deployment semver | Never read it into `DoctorReport.version`; doctor remains GET-only and does not probe inference or management endpoints |
| Previous CLI cases disabled tools and only discovered specialty models | Added real built-in read-tool loops in native/scoped modes and actual SDK embedding/image HTTP invocation |
| Existing verification ledger included unsupported historical pass/date claims | Replaced it with the observed results and explicit limits on this page; development instructions live in `development.md` |

Deployment contingencies are not extension defects. Bare `auto` is already variable because OmniRoute emits `owned_by: "combo"`. A configured proxy prefix is preserved; operators must separately expose the optional sibling usage route. No guessed bare-combo pattern, usage-origin override, `main`/`exports` field, configuration-default change, or runtime dependency was added.

## Observed local verification

Host tools observed during implementation: Windows x64, Node **26.13.0**, npm **12.2.2**, package-local Bun **1.4.4**, TypeScript **7.0.2**, and actual CLI **omp/18.18.1**. The older global Bun 1.4.2 was not used for npm-script verification.

| Command or scenario | Observed outcome |
| --- | --- |
| `npm.cmd ci` | Installed 70 packages; first run blocked Bun's postinstall, final clean install succeeded with the pinned approval and no blocked-script warning |
| `npm.cmd install-scripts approve bun@1.4.4` then `npm.cmd rebuild bun` | Approved only the pinned Bun installer, rebuilt successfully; package-local `bun --version` returned 1.4.4 |
| `node --test test/doctor.test.ts` | 7 passed, including schema-only catalog and malformed/empty deployment headers |
| Direct `runDoctor` smoke with schema header and healthy fixture | All four checks `ok`, no deployment version, and explicit inference-not-tested limitation |
| `npm.cmd test` | 55 unit/lifecycle tests passed, 0 failed |
| `npm.cmd run typecheck` | Strict runtime-source check passed |
| `npm.cmd run test:integration` | 9 passed across 2 files, 0 failed; 48 Bun expect calls |
| `npm.cmd run test:cli` | Passed automatic/explicit loading, all three model kinds, native/scoped chat and read-tool loops, controls/overrides, and cached custom-API fallback |
| Documentation validation | Local links resolved across 4 documents, code fences balanced, upstream source links immutable, all example environment variables documented |

The original pre-implementation read-only fixture runs passed 24 catalog/change/cost/telemetry cases and 24 extension/doctor/gateway/usage cases. They were not real SDK, CLI, or live inference proof; the current complete-suite result above supersedes those partial counts.

The final sequence reran `npm.cmd ci && npm.cmd test && npm.cmd run typecheck && npm.cmd run test:integration && npm.cmd run test:cli` successfully with the completed layout and coverage. npm reported deprecation notices for two OpenTelemetry dependencies; no version pins were changed.

### What the executable checks prove

- The CLI's first invocation discovers exactly `fixture-chat` (chat), `fixture-embedding` (embedding), and `fixture-image` (image) automatically in a fresh profile. Its staged `agent/extensions/omniroute` contains root `index.ts`, `package.json`, and `src/`, without dependencies. Explicit `--no-extensions -e <entrypoint>` cases also pass.
- Both native and scoped chat modes execute OMP's built-in `read` against a real temporary UTF-8 file. The fixture sends split SSE tool arguments for `call_read_1`, validates the returned tool message and file marker, then emits `File contents verified.`. Each mode observed exactly two chat requests and delivered the final text. Invalid bearer, tools, tool results, or extra requests fail the scenario.
- Existing chat integration cases use the real SDK adapter with synthetic SSE/fetch responses, covering reported zero/nonzero/absent cost, streamed content and terminal events, controls, sanitized telemetry, and single dispatch under a provider cap of one. Actual CLI cases additionally exercise chat over loopback HTTP.
- Specialty cases obtain descriptors through `readConfig` and `mapCatalog` without changing mapped API/kind. Exported `embed` POSTs to authenticated `/v1/embeddings`, returning indexed vector `[0.0123,-0.0456,0.0789]` and input/total usage 4. Exported `generateImage` POSTs to `/v1/images/generations`, returning the exact fixture PNG data and `image/png`. This covers text-to-image, not edits or every media option.

All inference fixtures use `fixture-key`, isolated state, bounded requests/subprocesses, and teardown. No real gateway key is passed to these suites. Runtime registration mocks alone are not the basis for the CLI/transport findings.

## Functionality and QoL follow-up

The later remediation pass retained SDK pins at **18.18.1** and also exercised the installed **OMP 18.18.2** binary. The earlier tables remain historical observations, not current catalog counts.

- Refresh uses the live model selection rather than a command-context snapshot. Changed metadata waits for idle; selection changes, refresh failures, and shutdown cancel deferred rebinding.
- Discovery retains sanitized rejection reasons, reports skipped counts and fallback limits by kind, and supports raw or provider-qualified inspection with command argument completion.
- Personal USD limits expose consumed and remaining fractions. Explicit percentage overages remain visible as raw amounts while normalized fractions stay within the SDK's 0–1 range and report exhaustion.
- Doctor reports exact-ID health coverage separately from observed health states; an empty observation set warns rather than implying health.
- Configuration documentation distinguishes OMP profile dotenv loading from the extension's environment-only configuration and explains inherited-variable precedence.

| Local check | Observed outcome |
| --- | --- |
| `npm.cmd test` | 72 passed, 0 failed |
| `npm.cmd run typecheck` | Passed |
| `npm.cmd run test:integration` | 9 passed, 0 failed; 48 expect calls |
| `npm.cmd run test:cli` | Passed against pinned SDK 18.18.1, including native usage fractions and existing read-tool/outage cases |
| `OMNIROUTE_SMOKE_CLI=omp` with the CLI smoke command | Same scenarios passed against installed OMP 18.18.2 in a disposable profile |
| Actual SDK autocomplete provider | Control arguments and qualified skipped-model IDs completed and replaced the intended argument text |
| Actual SDK usage text renderer | Fixture spending of 1.25 USD against 5 USD rendered a 25% bar and 75.0% remaining |

These follow-up checks used local fixtures only. The text-renderer check does not establish interactive overlay appearance, live availability, or settled billing. No dependency pins, user profile settings, gateway permissions, or live inference were changed.

## Post-1.3.0 diagnostic and CI hardening

The next local pass added override-file preflight and exact-ID match diagnostics, preserved catalog errors across failed cancellation cleanup, separated catalog freshness from selected-model update outcomes, and warned without switching when a selected model disappeared.

| Local check | Observed outcome |
| --- | --- |
| `npm.cmd test` | 83 of 84 passed initially; the sole failure was an incidental wording assertion in a new test, which was removed without changing runtime behavior |
| `node --test test/overrides.test.ts test/doctor.test.ts` | All 22 affected tests passed after the test-only correction |
| `npm.cmd run typecheck` | Passed |
| `npm.cmd run test:integration` | 9 passed; 48 expect calls |
| Workflow package step through Windows Git Bash | Passed real `npm.cmd pack`, keyed JSON parsing, allowlist checks, and the `v1.3.0` tag/version check; output paths redirected to a disposable directory |
| `npm.cmd run test:cli -- <validated tarball>` | Passed automatic discovery, native/scoped chat and read-tool round trips, usage, controls/overrides, and outage fallback |
| Workflow YAML and artifact contract checks | Three required lanes configured; one canonical artifact and all-lane publication gating retained |

The new hosted Ubuntu/Node 24 and Windows/Node 24 jobs have not run locally. Local execution used Windows with Node 26.13.0 and the existing pinned Bun/SDK tools; `actionlint` was unavailable. No live gateway, profile changes, dependency updates, publication, or remote workflow execution was involved.

## Post-1.4.0 SDK policy and control-refresh correction

Both SDK development pins were updated from 18.18.1 to the execution-time stable `latest`, **18.18.2**. Bun **1.4.4** satisfies their published engine requirements; TypeScript remains **7.0.2**. CI independently rejects stale manifest/root-lock/resolved-lock versions and runs locked plus latest-install compatibility lanes. SDK freshness and all five lanes gate publication; the Ubuntu/Node 24 lane covers the declared minimum major. Hosted results remain unverified by local execution.

Transport-control revisions now request a shared trailing refresh when joining a pass that did not include them. Focused local checks passed 20 lifecycle cases, including both native/scoped transitions, multiple waiters, unchanged controls and shutdown, plus the real-adapter regression confirming no initial bypass header and `X-OmniRoute-No-Cache: true` after the changed control completes.

The completed runtime changes passed `npm.cmd test` (**88 passed**), `npm.cmd run typecheck`, and `npm.cmd run test:integration` (**10 passed**, 57 expect calls) locally on Windows/Node 26.13.0 with both SDKs at 18.18.2. These are fixture results, not hosted Ubuntu/Windows/Node 24 or live gateway evidence.

**Unresolved upstream dependency:** the reviewed [OMP selection controller](https://github.com/can1357/oh-my-pi/blob/cb4801a7d6db666946a1b65fce5cdf50d2947b96/packages/coding-agent/src/modes/controllers/extension-ui-controller.ts#L254-L258), also present in published 18.18.2, awaits authentication before unconditional replacement. The public `setModel(model): Promise<boolean>` contract has no conditional parameter. Fixing selection/session changes during that await requires atomic replacement guarded by the expected selection and session after authentication. This local correction does not fix that separate race, patch the host, or restore a potentially stale selection.

## Audit remediation (2026-11-08)

Findings were revalidated against SDK **18.18.2**, Bun **1.4.4**, TypeScript **7.0.2**, and the current source before implementation. The initial batch needed no dependency overrides, host/profile edits or live gateway requests. The subsequent development-only security override is described below.

| Batch | Acceptance and observed local evidence |
| --- | --- |
| Release and fixture isolation | Release Please v4.4.1 resolves to `5c625bfb5d1ff62eadeeb3772007f7f66fdcf071`. Three actual spawned-Bun regressions pass: dotenv and inherited credential/proxy/preload markers are absent, temporary paths are isolated and removed, and script/test modes, arguments and nonzero status are preserved. |
| Usage privacy and identity | Direct and native usage paths pass control-normalization/redaction, truncated/control/provider label collision, exact duplicate, named reorder and anonymous namespace cases. Personal IDs and values remain unchanged; each fetch makes one GET. |
| Catalog and selection | Sanitized-empty names retain the exact gateway ID. A real owner registry retains that row and makes zero selections across two unchanged authenticated refreshes, then updates changed limits, prices and transport. Resolver comparison does not resolve credentials. |
| Licensing | Owner selected AGPL-3.0-or-later. The official license accompanies the source package; CI now requires it. Dependency scope and redistribution obligations are documented in the README. |

Local validation passed **100 unit/lifecycle tests**, strict typechecking and **11 SDK integrations (67 assertions)** on Windows/Node 26.13.0. Integration startup uses the new Node launcher and Bun's native `--no-env-file`, `DO_NOT_TRACK=1`, and `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0` controls. Earlier checks launched with bare Bun do not establish dotenv isolation and may have inherited the working directory's `.env`; the new regressions use only synthetic markers. Hosted Actions, POSIX execution, live inference, settled billing and native usage UI rendering are not established by these results.

### Remaining findings and rejected workarounds

- **Native image policy (F07):** SDK response-selected URL downloads remain outside the bounded gateway GET helper. The installed public image API has no provider-scoped policy hook. The trust boundary is documented; destination/redirect/size enforcement is deferred rather than silently breaking CDN image responses or patching host internals.
- **Structured pricing (F10):** SDK custom-model registration drops `pricingStatus`. Native zero-price classification is unknown, not free, absent that field. Name/inspection distinctions remain; full native classification is blocked on upstream propagation.
- **Transitive Zod advisory — remediated in this development graph:** [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) names **4.6.6** as fixed. A scoped npm override upgrades SDK 18.18.2's Puppeteer to **25.16.0**, whose supported BiDi dependency accepts Zod 4; the lockfile resolves **4.6.7**. Forcing Zod 4 into the old BiDi 16 consumer remains rejected. This does not update users' host-supplied SDK/browser dependencies.
- **Existing upstream limits:** the authentication-await selection race described above and bounded socket-drain behavior described in configuration remain. No unsupported conditional-selection shim or duplicate concurrency permit was added.
- **GET consolidation — implemented after reproduction:** an injected fetch ignoring cancellation left catalog discovery pending after its timeout signal fired. Discovery now reuses the shared bounded GET helper, retaining model-envelope validation and sanitized model-specific errors. A fake-clock regression covers stalled fetch and stalled body/cancellation cleanup. Broader performance rewrites remain speculative and unimplemented.

### Follow-up verification

The follow-up passed **101 unit/lifecycle tests**, strict typechecking and **11 SDK integrations (67 assertions)**. A disposable dependency probe exercised OMP's real Puppeteer loader/error identity, BiDi valid/invalid command parsing, and Zod's constrained-array early rejection: 1,000 invalid elements over a length limit produced one `too_big` issue rather than per-element issues. `npm ls` confirms the overridden parent → supported BiDi → Zod 4.6.7 chain. Eight transitive packages changed; direct SDK/Bun/TypeScript pins and the dependency license distribution are unchanged.

No full Chromium browser session was exercised, so browser launch/interaction compatibility beyond the loader/parser checks remains unverified. Hosted Actions, POSIX/Node 24, live gateway/inference and native UI checks remain unverified. The override is development-root-only, not a runtime security guarantee for separately installed hosts.

## Live deployment evidence

The supplied root `.env` was an explicit validation input, parsed with Node `parseEnv(readFileSync('.env','utf8'))`, not shell evaluation or extension dotenv loading. Only authenticated GET requests were authorized and sent. No private URL, credential, raw remote payload, spend, or account detail is recorded here.

The following observations were collected in the approved pre-implementation review:

| Read-only check | Observed result |
| --- | --- |
| `/v1/models` | 1,957 catalog rows |
| `mapCatalog` with supplied configuration | 1,828 accepted, 129 skipped |
| Accepted kinds | 1,610 chat, 13 embedding, 205 image |
| Pricing interpretation | 1,238 estimated, 544 unknown, 46 variable |
| Tool/reasoning metadata | 1,610 explicitly tool-capable; 1,419 reasoning models |
| Missing limits | 457 accepted models use at least one existing fallback |
| `/v1/models/health` | 766 rows, all `ok` |
| Old doctor version branch | Missing deployment-version warning reproduced live |
| Native `createUsageProvider(config).fetchUsage(...)` | Succeeded after the user enabled `allowUsageCommand`; provider `omniroute`, 30 normalized percent-based quotas: 29 `ok`, 1 `warning` |

Usage initially returned HTTP 403 before the user enabled the optional permission. The extension did not change permissions, and friendly denial handling remains for other keys. No include/exclude filters or override file were configured in this validation input.

### Post-fix read-only doctor

After the diagnostic correction and source move, the exact [read-only doctor command](development.md#authorized-read-only-deployment-check) was run against the supplied `.env`.

| Check | Observed result |
| --- | --- |
| Endpoint, authenticated models, version, health | All four statuses `ok`; no warnings |
| Catalog count | 1,958 rows |
| Health | 766 rows, all `ok` |

The catalog changed from the earlier 1,957-row observation. Mapping and usage were not rerun in this final check, so their earlier counts are not asserted for the new roster. Only catalog and health GETs were sent; no inference or setting change occurred.

These observations prove live authentication, catalog parsing/mapping, read-only health connectivity, and usage-adapter fetching/normalization. They do **not** prove live chat/tool execution, embeddings, image generation, native usage UI rendering, settled billing, or the server's exact release. Healthy rows only mean no pause observed by that instance. Any live inference requires separate authorization for its model and scope.

## Immutable primary sources

### OMP at `24439066040e006eb08da7b204f0ac41c79d2de9`

- [Extension/provider contracts](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/docs/extensions.md)
- [Extension loading and manifest/index precedence](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/docs/extension-loading.md)
- [Model kinds and APIs](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/docs/models.md)
- [Stream dispatch and provider permits](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/packages/ai/src/stream.ts)
- [Native chat reported-cost whitelist](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/packages/ai/src/providers/openai-shared.ts)
- [Built-in read tool schema](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/packages/coding-agent/src/tools/read.ts)
- [Embedding public API](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/packages/ai/src/embeddings/index.ts) and [types](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/packages/ai/src/embeddings/types.ts)
- [Image public API](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/packages/ai/src/images/index.ts) and [types](https://github.com/can1357/oh-my-pi/blob/24439066040e006eb08da7b204f0ac41c79d2de9/packages/ai/src/images/types.ts)

### OmniRoute stable v3.8.53 at `191dce8d534ceb56c28a08e71381284a9a87838f`

- [API reference: authentication, usage, session/bypass headers](https://github.com/cheaper-inference/OmniRoute/blob/191dce8d534ceb56c28a08e71381284a9a87838f/docs/reference/API_REFERENCE.md)
- [Catalog paging defaults](https://github.com/cheaper-inference/OmniRoute/blob/191dce8d534ceb56c28a08e71381284a9a87838f/src/app/api/v1/models/catalogPagination.ts)
- [Health response](https://github.com/cheaper-inference/OmniRoute/blob/191dce8d534ceb56c28a08e71381284a9a87838f/src/app/api/v1/models/health/route.ts)

### OmniRoute development at `a952f49838625656a3341feceb6e8a60c962b150`

- [Metadata and diagnostic headers](https://github.com/cheaper-inference/OmniRoute/blob/a952f49838625656a3341feceb6e8a60c962b150/src/lib/modelMetadataRegistry.ts)
- [Catalog pricing](https://github.com/cheaper-inference/OmniRoute/blob/a952f49838625656a3341feceb6e8a60c962b150/src/app/api/v1/models/catalogPricing.ts)
- [Catalog construction](https://github.com/cheaper-inference/OmniRoute/blob/a952f49838625656a3341feceb6e8a60c962b150/src/app/api/v1/models/catalog.ts)
- [Usage implementation and permission](https://github.com/cheaper-inference/OmniRoute/blob/a952f49838625656a3341feceb6e8a60c962b150/src/lib/usage/internalUsageCommand.ts)
- [Reported-cost behavior](https://github.com/cheaper-inference/OmniRoute/blob/a952f49838625656a3341feceb6e8a60c962b150/tests/unit/usage-openrouter-cost-4074.test.ts)

## SDK 18.18.6 refresh (2026-11-10)

Both SDK development pins were updated from 18.18.2 to the stable `latest`, **18.18.6** (published 2026-11-09), per the track-latest policy. The upstream delta 18.18.2 → 18.18.6 was reviewed from OMP `main` commits: the credential-scoped idle-cache classification fix, wait-delivered result labeling, GTK4/AT-SPI natives fix, and the new optional `session_before_shutdown` extension gate. None change a surface this extension uses; `session_shutdown` remains a notification-only teardown event, and this extension has no pre-close state needing the new gate, so no handler was added.

| Local check | Observed outcome |
| --- | --- |
| `npm.cmd ls @oh-my-pi/pi-ai @oh-my-pi/pi-coding-agent` | Both resolve to 18.18.6 with all `@oh-my-pi/*` transitives deduped at 18.18.6 |
| `npm.cmd run typecheck` | Passed |
| `npm.cmd test` | 101 passed, 0 failed |
| `npm.cmd run test:integration` | 11 passed, 0 failed; 67 expect calls |
| `npm.cmd run test:cli` | Passed automatic/explicit loading, three model kinds, native/scoped chat and read-tool round trips, controls, reported cost, and cached fallback |

OmniRoute remains at stable v3.8.53; no new server release or API change was found. Bun stays 1.4.4, satisfying the 18.18.6 engine requirement. These are local Windows fixture results; hosted Actions and live gateway behavior remain unverified by this pass.

**Override scope correction:** the Zod advisory override had been exact-scoped to `@oh-my-pi/pi-coding-agent@18.18.2` and silently stopped applying after the pin bump, resolving vulnerable Zod 3.25.76 through Puppeteer 25.3.0. It is now scoped to `@^18.18.6`, and `npm ls` confirms puppeteer-core **25.16.0 (overridden)** → Chromium BiDi 157.0.8090-0 → Zod **4.6.7**. All suites above were rerun after this correction.

## OmniRoute 3.8.54 feature adoption (2026-11-10)

The deployment under review runs OmniRoute 3.8.54 (its release branch tip is now `8e72dbf546f2674da4e1ae9073ad4d4b65b836f0`, 142 commits past the previously reviewed `a952f498`). Four reviewed upstream features are now used by the extension; all degrade gracefully on older deployments.

| Upstream feature | Extension change |
| --- | --- |
| Agent-session attribution (#14833) | Chat requests through the `omniroute-chat` wrapper send an opaque `X-OmniRoute-Session-Id` tag (same derivation as sticky affinity); sticky mode additionally pins `X-Session-Id` |
| `GET /v1/me/sessions` (#14840) | New `/omniroute-sessions [id]` command lists key-scoped agent sessions; detail shows recent requests with cached-token breakdowns. Requires the key's self:usage scope; 401/403/404 get friendly errors |
| Cached input token reporting (#16452) | Session rows map `cacheRead`/`cacheCreation`/`uncachedInput`; per-request inspection already recorded `cacheRead`/`cacheWrite` |
| Personal exceeded flags (#14771 self-service) | `dailyExceeded`/`weeklyExceeded: true` marks the matching limit `exhausted` even when raw ratios read lower |
| Anthropic rate-limit header forwarding (#14862) | `/omniroute-last` captures forwarded `anthropic-ratelimit-*` headers, redacted; absent on `auto`/`strip` policies or non-Anthropic routes |

| Local check | Observed outcome |
| --- | --- |
| `npm.cmd run typecheck` | Passed |
| `npm.cmd test` | 108 passed, 0 failed (new sessions suite, exceeded-flag and rate-limit-header cases; updated session-header pins) |
| `npm.cmd run test:integration` | 11 passed, 0 failed; 67 expect calls |
| `npm.cmd run test:cli` | Passed all scenarios including native/scoped chat round trips; the smoke asserts the session tag only in the sticky-controls case |

These are local fixture results against SDK 18.18.6. Live 3.8.54 gateway behavior for the new endpoints was not exercised in this pass.

## SDK 19.3.0 migration (2026-11-29)

Both SDK development pins moved from 18.18.6 to the npm `latest`, **19.3.0** (OMP tag `v19.3.0`, commit [`828ffec8b1250c7da95df78d6ce27857ae9a8df7`](https://github.com/can1357/oh-my-pi/tree/828ffec8b1250c7da95df78d6ce27857ae9a8df7)); `engines.bun >=1.4.4` is still satisfied by the Bun 1.4.4 pin. The two SDK sources were compared at both tags for every symbol this extension uses.

| Surface | 19.3.0 status |
| --- | --- |
| `ProviderConfig` | Unchanged body; additionally extends optional `stream`, `generateImage`, `webSearch`, `discoverModels`, `rules` |
| `ProviderModelConfig` | `reasoning` optional; new optional `snapcompactShape`, `maxContextWindow`; still no `pricingStatus` |
| Extension context/API members used (`ui.notify`, `ui.setStatus`, `models.current()`, `modelRegistry`, `isIdle`, timers, `sessionManager`, `setModel`, `registerCommand`, `session_start`/`session_shutdown`) | Signatures unchanged |
| `streamSimple` options | Unchanged. Custom-API dispatch still passes `waitForTerminalDrain` and owns the permit and `beforeDispatch`, so the inner delegation guard stays correct |
| `onDiscardedAttempt(message, reason)` | Present; the OpenAI-completions transport retries an empty completion or one provider error and reports the discarded attempt. Adopted for `/omniroute-last` |
| `__providerInFlightForTesting` | `setRoot` removed (19.2.0 dropped the cross-process lease directory); only `setWaitObserver` remains. The one-request-cap regression test now relies on `maxInFlightRequests` alone |
| Usage types, `embed`, custom-API registry, `AuthStorage`, `ModelRegistry` | Present with the fields used here unchanged |
| `generateImage` | A provider hook is consulted first; otherwise the native `openai-images` transport as before |
| CLI `--no-tools` | Since 19.2.0 a `--no-tools` session loads no extensions and combining it with `-e` is a usage error (`--no-tools cannot be combined with --extension, -e, --hook, or --trusted-extension`). `test/cli-smoke.ts` now passes `--tools=`. 19.3.0 still sends the host-managed `report_issue` tool, so the tool-name assertion ignores it |
| `omp models <provider> --kind all --json`, `omp usage`, `PI_CODING_AGENT_DIR`, `omp.extensions` | Unchanged |

Also observed: 19.3.0 adds its own generic `x-session-id` header (a random UUID when the caller supplies none), so the test that asserted the header's absence now asserts only that this extension adds none of its own tag or control headers.

The root `overrides` block (scoped to `@oh-my-pi/pi-coding-agent@18.18.6`) was deleted. `npm.cmd ls zod --all` shows the only Zod reached from the SDK is `chromium-bidi@157.0.8090-0` → `zod@4.6.7` via the SDK's own `puppeteer-core@25.18.1`, which is at or above the advisory fix (4.6.6).

Status of the three upstream limitations recorded earlier, rechecked against 19.3.0:

1. **Selection race:** unchanged; `extension-ui-controller.ts` `setModel` still awaits authentication and then replaces the selection unconditionally.
2. **`pricingStatus` propagation:** unchanged; extension rows (`ProviderModelConfig`) do not carry it.
3. **Image-download policy:** a provider-owned `generateImage` hook exists since 19.1.0, so an extension could own image generation; not adopted here because it would replace the native image transport.

| Local check (Windows x64, package-local Bun 1.4.4, after the last code edit) | Observed outcome |
| --- | --- |
| `npm.cmd ls @oh-my-pi/pi-ai @oh-my-pi/pi-coding-agent` | Both 19.3.0, transitives deduped |
| `npm.cmd run typecheck` | Passed |
| `npm.cmd test` | 125 passed, 0 failed |
| `npm.cmd run test:integration` | 14 passed, 0 failed |
| `npm.cmd run test:cli` (package CLI) | Passed all scenarios |
| `npm.cmd pack --ignore-scripts`, then `test:cli -- <tarball>` (package CLI) | Passed |
| Same tarball with `OMNIROUTE_SMOKE_CLI=omp` (installed `omp/19.3.0`) | Passed |

The Actions `host-binary` job (official linux-x64 release binary, digest-verified) and the five `verify` lanes were not run; they need a hosted runner after the branch is pushed. Live gateway behavior was not exercised.

## OmniRoute `release/v3.8.55` development review (2026-11-29)

OmniRoute 3.8.55 is **unreleased**: no tag, GitHub release, or npm version exists. It exists only as the default branch `release/v3.8.55`, tip [`90d1950b8e974891e8937ab0ed10b9f4e05a3947`](https://github.com/cheaper-inference/OmniRoute/tree/90d1950b8e974891e8937ab0ed10b9f4e05a3947) when read; stable remains v3.8.54 (`1c880c5c95b3f0240d5e4c6c8f0947ec46b5d25e`). The deployment image `ghcr.io/cheaper-inference/omniroute:next-web-bun` is the mutable `next` channel built from that default branch and carries no source-revision label, so its exact commit cannot be derived from the tag. This is a review of a development line, not of a released server.

| Upstream file (v3.8.54 → tip) | Result | Client impact |
| --- | --- | --- |
| `src/app/api/v1/models/catalogPricing.ts`, `catalogPagination.ts` | Byte-identical | None |
| `src/app/api/usage/om-usage/route.ts` | Byte-identical | None |
| `src/app/api/v1/me/status/route.ts`, `me/sessions/route.ts`, `me/sessions/[id]/route.ts` | Byte-identical | None |
| `src/lib/modelMetadataRegistry.ts` | Image rows force `tool_calling`/`reasoning` false; Antigravity `-low/-medium/-high` IDs no longer synthesize `effort_tiers`; schema id still `model-metadata-v1` | None (the tools-required filter applies to chat kind only) |
| `src/app/api/v1/models/catalog.ts`, `catalogRequest.ts`, `catalogResponse.ts`, `catalogCache.ts` | Bare `x-api-key` catalog scoping, launch-view plumbing | None (the extension sends `Authorization: Bearer`) |
| `src/app/api/v1/models/health/route.ts` | Rows may add `attempted_at` | None (doctor reads `id`/`state`) |
| `src/lib/usage/internalUsageCommand.ts` | JSON om-usage returns `provider: null, providers: []` unless the key holds `self:account-quota` or a management scope | No parse break; provider quota rows disappear for other keys. Usage now adds an explanatory note |

**Not exhaustively diffed:** the GitHub compare API caps at 300 files of a roughly 12.5k-commit range, so the chat SSE pipeline that emits `x-omniroute-*` response headers and `usage.cost` was not diffed in full; no change was observed in the files read.

Four 3.8.55-line capabilities were adopted; each degrades on stable 3.8.54:

| Capability | Extension change | On stable 3.8.54 |
| --- | --- | --- |
| `GET /v1/me/usage?range=1d\|7d\|30d\|90d` (gate order: `QUOTA_SELF_PANEL` flag off → 404, bad key → 401, no `self:usage` → 403, bad range → 400) | `/omniroute-spend` and the doctor `self-usage` check | 404: the command names the build it needs; doctor reports informational `ok` |
| Request header `x-omniroute-no-log` (PR #20096): call-log row kept, payloads not stored | `OMNIROUTE_NO_LOG` and `/omniroute-controls no-log` | Header ignored; not a privacy guarantee |
| Hidden provider quotas for keys without `self:account-quota` | Conditional note in usage reports; native usage cache version 5 | No note change in behavior; note appears whenever no snapshot is returned |
| `costUsd` billed vs `listPriceUsd` list price | Both shown by `/omniroute-spend` | Not available |

Sources at the pinned tip: [`modelMetadataRegistry.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/src/lib/modelMetadataRegistry.ts), [`catalog.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/src/app/api/v1/models/catalog.ts), [`health/route.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/src/app/api/v1/models/health/route.ts), [`internalUsageCommand.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/src/lib/usage/internalUsageCommand.ts), [`me/usage/route.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/src/app/api/v1/me/usage/route.ts), [`usageHandler.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/src/server/selfService/usageHandler.ts), [`auth.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/src/server/selfService/auth.ts), [`selfUsage.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/src/shared/schemas/selfUsage.ts), [`headers.ts`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/open-sse/handlers/chatCore/headers.ts), [`API_REFERENCE.md`](https://github.com/cheaper-inference/OmniRoute/blob/90d1950b8e974891e8937ab0ed10b9f4e05a3947/docs/reference/API_REFERENCE.md). If the deployment later behaves differently, re-read these at the new tip before changing parsers. Live gateway behavior was not exercised.

## OMP-OmniRoute-Provider review (2026-11-29)

Reviewed `Actu4l-Human/OMP-OmniRoute-Provider` at `7e644cb5deccf90f63b7325c5e2a7cb76d0c3412`: a fork of `CruxExperts/OMP-OmniRoute-Provider` (`@cruxexperts/cruxomni-omp-client` 1.0.5), MIT © 2026 Crux Experts LLC, with brand `assets/` all-rights-reserved. Its design differs from this extension's (native `/login` and setup wizard, private `config.json`, static model re-registration, a buffering reconnect wrapper, optional external catalogs, an admin runtime). Its own OMP 19 evidence is weak: its `standalone-package` workflow, which owns the 19.x host-smoke matrix, concluded `failure` at that commit, and its dev SDK pins were still 18.12.5.

| Sibling idea | Verdict here |
| --- | --- |
| `onDiscardedAttempt` reporting | Adapted: `discardedAttempts` in `/omniroute-last` |
| Host-smoke CI against real OMP release binaries | Adapted: `host-binary` job |
| Typed transport error codes, JSON depth bound, health classification | Adapted: `GatewayError.code`, a 64-level iterative depth bound, `classifyGatewayError` and footer/status hints |
| Single-dispatch fetch with redirect rejection | Adapted: `rejectRedirects` on scoped-adapter chat requests |
| `omp.compatibility {host, tested}` and its test | Adapted; declarative, no OMP host reader was found |
| Catalog mapping, readiness, identity | Already covered by `extension.ts`, `catalog.ts`, `overrides.ts`, `changes.ts` |
| Native login, setup wizard, private config, credential store | Not applicable: this extension is environment-only and its diagnostics are GET-only |
| External catalogs (models.dev/OpenRouter), seller pricing file | Not applicable: only the configured gateway is contacted |
| Buffered reconnect, stale-row re-publication | Not applicable: drops live streaming, and discovery failures must throw |
| Admin runtime, contracts, provenance, marketplace metadata, sandbox CI, brand assets | Not applicable; assets are not MIT |

Everything adopted is re-implemented from the idea; no sibling source text was copied, so no MIT notice is required.

## SDK 19.4.0 migration and integration improvements (2026-11-30)

Both SDK development pins moved from 19.3.0 to the npm `latest`, **19.4.0** (OMP tag `v19.4.0`, commit [`b28a3d938dfc2dc51a94c4e068e7f5041f77379a`](https://github.com/can1357/oh-my-pi/tree/b28a3d938dfc2dc51a94c4e068e7f5041f77379a)); `engines.bun >=1.4.4` is still satisfied by the Bun 1.4.4 pin. `omp.compatibility.tested` now lists 19.3.0 and 19.4.0. Scheduled CI on `main` had already passed typecheck, unit tests, SDK integrations and the packed CLI smoke against 19.4.0 in its `sdk:latest` lanes; only `sdk-policy` failed, on the stale pin, so no runtime source change was needed for the migration itself. Gateway references: stable v3.8.54 is `1c880c5c95b3f0240d5e4c6c8f0947ec46b5d25e`; the development tip read is `90d1950b8e974891e8937ab0ed10b9f4e05a3947`.

| Surface the extension uses | 19.3.0 → 19.4.0 |
| --- | --- |
| `ProviderConfig`, `ProviderModelConfig`, `registerProvider`, `registerCommand`, `on`, `setModel` | Unchanged. `extensions/types.ts` only moved the `ToolResultEvent` types to `shared-events.ts` (re-exported) and factored `SessionControlContext` out of `ExtensionCommandContext` |
| `ctx.models.current()`, managed timers | `extensions/model-api.ts` identical |
| `refreshDiscoverableProviders`, `find` | Unchanged. Discovery now passes an abort signal into the model-cache write, so a timed-out pass no longer overwrites the cached roster; `fetchDynamicModels(apiKey)` is unchanged and receives no signal |
| `streamSimple`, `SimpleStreamOptions`, event stream | Unchanged; `types.ts` only adds `messageImageBlocks` |
| Custom-API dispatch | Still passes `waitForTerminalDrain` and owns the permit and `beforeDispatch`; the inner delegation guard stays correct |
| `onResponse`, `onSseEvent`, `onDiscardedAttempt` | Same payloads; the SSE observer moved into `openAIRawSseObserver` with identical behavior |
| Native reported cost | Still only `openrouter` and `cline-pass` |
| Usage types, `embed`, `generateImage`, speech, transcription, rerank modules | Identical between the tags |
| Host `x-session-id` | `inference-headers.ts` identical |
| CLI `--no-tools` with `-e` | Still a usage error; `--tools=` stays valid |
| 19.4.0 breaking changes | Jinja-style prompt templates and `task.maxRecursionDepth` default 1 do not touch this extension |

These comparisons were read from source at both tags, not exercised beyond the checks below.

Behavior added in the same change, each checked against source:

- **Thinking "Off".** OmniRoute's effort vocabulary is `none|low|medium|high|xhigh|max` (stable v3.8.54 and the `release/v3.8.55` line). The mapper used to drop `none`, so OMP resolved its lowest-effort disable mode and a session with thinking off still sent `reasoning_effort: "low"`. A `none` tier now sets `reasoningDisableMode: 'none-effort'` on reasoning rows that also have an effort, so OMP sends `reasoning_effort: "none"`. `none` is never offered as a selectable effort, is accepted in override `effort_tiers`, and a change in it is reported by `/omniroute-changes` as a capability change.
- **Image limit.** OMP's image limit is rule data keyed by provider; `omniroute` has none, so every model gets the fallback of 5 images per request. A row field `imageCountBudget` overrides it and is copied through extension rows, although the public `ProviderModelConfig` type omits it. It is set from the exact-ID override `image_count_budget`, then `OMNIROUTE_IMAGE_COUNT_BUDGET` (integers 1 to 2000; 2000 is the highest budget seen in OMP's catalog rules, which were sampled, not read exhaustively), only for chat rows that accept images. It is local configuration and is deliberately not part of catalog-change detection.
- **Speech, transcription and rerank rows.** `type: "audio"` with `subtype: "speech"` maps to kind `tts` (`openai-speech`), `subtype: "transcription"` to `stt` (`openai-transcriptions`), and `type: "rerank"` to `rerank` (`openrouter-rerank`). OMP's request shapes were matched against the gateway's `/v1/audio/speech`, `/v1/audio/transcriptions` and `/v1/rerank` contracts. An `audio` row with another or no subtype stays rejected as `unsupported-type`.

Observed locally on Windows x64 with Node 26.13.0, host npm **12.2.3** (CI and `development.md` use 12.2.2), package-local Bun 1.4.4 and TypeScript 7.0.2, in a `git worktree` checkout on `D:` after `ovnfs new` was abandoned: `npm install` on the `O:` mount failed with `ENOTEMPTY` while removing `node_modules/@oh-my-pi/pi-utils/src`, and the same install succeeded on `D:`.

| Local check (after the last edit) | Observed outcome |
| --- | --- |
| `npm.cmd ci` | Installed 68 packages |
| `npm.cmd ls @oh-my-pi/pi-ai @oh-my-pi/pi-coding-agent` | Both 19.4.0, transitives deduped; every `@oh-my-pi/*` lock entry reads 19.4.0 and `yaml` 2.9.1 is present |
| `npm.cmd test` | 141 passed, 0 failed |
| `npm.cmd run typecheck` | Passed |
| `npm.cmd run test:integration` | 19 passed, 0 failed; 110 expect calls. Includes, for both `omniroute-chat` and `openai-completions` rows built by the real extension in a real `ModelRegistry`, `reasoning_effort` equal to `"none"` for the row advertising a `none` tier and `"low"` for the row that does not, and `imageCountBudget` 40 on the vision row and absent on the text row; plus loopback speech, transcription and rerank transports |
| `npm.cmd pack --ignore-scripts --pack-destination dist`, then `npm.cmd run test:cli -- dist/<tarball>` | Passed ("CLI smoke test passed") |
| Same tarball with `OMNIROUTE_SMOKE_CLI=omp` (installed `omp/19.4.0`) | Passed |

Dependency facts re-read from the new lock: Puppeteer 25.18.1, Chromium BiDi 157.0.8090-0, Zod 4.6.7, `yaml` 2.9.1 (new in 19.4.0's coding agent). The lock holds 103 development packages (MIT 56, Apache-2.0 39, ISC 6, BSD-3-Clause 1, MPL-2.0 1); the one additional package is ISC, so no new license class appears.

Limits, not verified: no live gateway request was made; whether a given upstream honors `reasoning_effort: "none"` rests on the row's own advertised tier; the `tts` tool and dictation were not driven through OMP's interface, only their transports; per-upstream speech formats and voices were not checked; rerank has no consumer inside OMP's agent (2,197 coding-agent source files and the memory package were searched), so it is served only by pi-ai's `rerank()` and `omp auth-gateway`; `/schedule … reset` behavior was read from source; the hosted CI lanes (`title`, `sdk-policy`, five `Verify` lanes, `Host binary smoke`) are reported from the pull request, not run locally.

## OMP 19.4.4 and OmniRoute 3.8.55 development compatibility (2026-12-05)

The SDK snapshot is **19.4.4** ([OMP source](https://github.com/can1357/oh-my-pi/tree/a9fcb2a51bc7fc9f35796d872ade47c9298e114e)); the Bun 1.4.4 pin is unchanged. OmniRoute’s `release/v3.8.55` was reviewed at [`9071d2ca`](https://github.com/cheaper-inference/OmniRoute/tree/9071d2ca7be5b3611e0d4856384d57c0597ce82d). The [delta to `757eb334`](https://github.com/cheaper-inference/OmniRoute/compare/9071d2ca7be5b3611e0d4856384d57c0597ce82d...757eb334059558a1c6eac3df339934b9fc9cca2a) did not change the public catalog, self-service usage, or keepalive paths checked here. The live deployment provides no version header, so its results do not identify a server commit.

- The packed baseline on installed `omp/19.4.4` passed doctor, automatic discovery of all six mapped kinds, native usage reporting, live chat, and a live `read` round trip. It opened the live chat stream with a synthetic keepalive. In loopback shape checks using the live catalog, native OMP made extra reasoning and thinking-off probes; several Grok, Qwen, and MiMo rows omitted or downgraded the selected effort.
- The SDK fixtures reproduce duplicate loop continuations (four wrapper requests versus two native) and verify parity with one guard. Native and wrapped chat preserve advertised efforts on the wire instead of probing for a dialect or applying first-party substitutions. Inspection no longer uses the keepalive’s synthetic identifiers.
- Five-hour personal spend and typed self-service limits are verified by fixtures: the live key returned provider quota snapshots, but neither a `personal` object nor self-status limit entries. Neither these fixtures nor the packed chat checks establish settled billing or live specialty-model inference.

The fixed pack passed both the package CLI smoke and the installed Windows `omp/19.4.4` smoke, plus the same live doctor, discovery, usage, chat, and `read` checks as the baseline. The installed binary matched the v19.4.4 Windows x64 release SHA-256 `1d45dcd283fb75bff3582f1d7b0bfc3a9ceaa8da67a8ca3c8999342e3a1dfd78`. The live-catalog shape checks went from 13 failures to zero: each sampled effort on both transports reached the proxy in exactly one request, and both thinking-off cases sent one request (`none` where advertised, otherwise the lowest tier). The fixed live chat did not open with the synthetic keepalive; the inspection fix was verified by the observer regression. Local checks passed with 143 unit/lifecycle and 22 SDK integration tests, and strict typechecking passed. The hosted Actions lanes and Linux release binary were not run in this pass.


## Native speed controls and OmniRoute 3.8.56 development review

- OMP [19.4.4 tier classification and wire eligibility](https://github.com/can1357/oh-my-pi/blob/v19.4.4/packages/ai/src/types.ts) recognizes an OpenAI-family model on a native OpenAI API, including an extension-registered relay. Its provider stream hook receives options already mapped for that API; the hook must not intercept old custom-API rows, because OMP maps options before calling it. Development pins at that review were 19.4.5; the existing host floor was unchanged.
- OmniRoute `release/v3.8.56` at [`309cdb2`](https://github.com/cheaper-inference/OmniRoute/commit/309cdb21f4c595e84d58f2884a0a48ab63c27ccc) accepts client-requested tiers in the [chat pipeline](https://github.com/cheaper-inference/OmniRoute/blob/309cdb21f4c595e84d58f2884a0a48ab63c27ccc/open-sse/handlers/chatCore.ts) and [Codex executor](https://github.com/cheaper-inference/OmniRoute/blob/309cdb21f4c595e84d58f2884a0a48ab63c27ccc/open-sse/executors/codex.ts). The [client-field policy](https://github.com/cheaper-inference/OmniRoute/blob/309cdb21f4c595e84d58f2884a0a48ab63c27ccc/open-sse/handlers/chatCore/clientTierFieldStrip.ts) and [per-key Codex mode](https://github.com/cheaper-inference/OmniRoute/blob/309cdb21f4c595e84d58f2884a0a48ab63c27ccc/src/lib/providers/codexApiKeyServiceMode.ts) can supersede client selection. The reviewed catalog is not an entitlement feed. Loopback checks exercise the request contract, not upstream tier fulfillment, latency or billing.

## OMP 19.5.1 development baseline

**Minimum supported host: [OMP 19.5.1](https://github.com/can1357/oh-my-pi/tree/1260b67459232c47a4bfacc979d95c929f6e3525).** The [manifest](../package.json) declares `host: ">=19.5.1"` and lists tested releases separately. Native chat and speed-control support in 19.4.4 did not establish that the current extension could verify [project dotenv provenance](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/utils/src/dotenv-pin.ts) or identify a sessionless native cache hit. The original [pi-ai](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/package.json) and [pi-coding-agent](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/package.json) pins remain the minimum-version test baseline.

## OMP 19.6.0 development pins

Both development SDKs, [@oh-my-pi/pi-ai](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/ai/package.json) and [@oh-my-pi/pi-coding-agent](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/coding-agent/package.json), are pinned to the npm `latest` at review, **[19.6.0](https://github.com/can1357/oh-my-pi/tree/f8e5b80af1229795be26731e0904864a0090f3de)**. Both require Bun `>=1.4.4`, satisfied by the 1.4.4 pin. The gateway source reference is OmniRoute [`release/v3.8.56` at `68b36bec98bfa031d391f89472a7f9b1d0182e0d`](https://github.com/cheaper-inference/OmniRoute/commit/68b36bec98bfa031d391f89472a7f9b1d0182e0d), not a deployment version.

The [standalone CLI smoke](development.md#standalone-cli-smoke) uses an absolute executable path selected outside npm's script `PATH`. Earlier rows recording a bare executable name are historical commands, not instructions for selecting a host today. Both CLI modes use loopback fixtures. Live discovery, usage, chat, tool execution and specialty inference on 19.5.1 and 19.6.0 remain unverified, as do settled billing and native usage UI rendering.

**Host runtime:** [Bun 1.4.5](https://bun.com/blog/release-notes/bun-v1.4.5) includes HTTP/3, TLS and DNS security fixes and stricter custom root certificate checks. Review the runtime used by the installed OMP distribution, especially with private certificate authorities. The package-local 1.4.4 test pin meets the SDK engine floor; changing it does not patch an installed CLI.

### Gateway contract comparison (2026-12-13)

The [v3.8.55 release](https://github.com/cheaper-inference/OmniRoute/commit/07315b10ac3293c54187b125a8041b097937bd19) and [reviewed development snapshot](https://github.com/cheaper-inference/OmniRoute/commit/68b36bec98bfa031d391f89472a7f9b1d0182e0d) differ in six of 49 selected files covering route entry points, catalog, chat, usage, sessions, judgments, search and media. Those same 49 files have identical Git blob IDs at the reviewed snapshot and the [later `release/v3.8.56` revision](https://github.com/cheaper-inference/OmniRoute/commit/a81becaaddde374d56e5a65bbd4383c30a57a8d3). This comparison does not cover every dependency or establish a deployment version.

- Development [builds a shared catalog base](https://github.com/cheaper-inference/OmniRoute/blob/a81becaaddde374d56e5a65bbd4383c30a57a8d3/src/app/api/v1/models/catalog.ts#L2559-L2592), [rechecks key scope](https://github.com/cheaper-inference/OmniRoute/blob/a81becaaddde374d56e5a65bbd4383c30a57a8d3/src/app/api/v1/models/catalog.ts#L2690-L2713) and can [label names by provider](https://github.com/cheaper-inference/OmniRoute/blob/a81becaaddde374d56e5a65bbd4383c30a57a8d3/src/app/api/v1/models/catalogResponse.ts#L573-L583) with a [distinct cache key](https://github.com/cheaper-inference/OmniRoute/blob/a81becaaddde374d56e5a65bbd4383c30a57a8d3/src/app/api/v1/models/catalogCache.ts#L319-L325). Use exact gateway IDs rather than display names.
- [Budget enforcement](https://github.com/cheaper-inference/OmniRoute/blob/a81becaaddde374d56e5a65bbd4383c30a57a8d3/src/domain/costRules.ts#L393-L426) can consider multiple periods; keep their counters and deadlines separate. [Live model aliases](https://github.com/cheaper-inference/OmniRoute/blob/a81becaaddde374d56e5a65bbd4383c30a57a8d3/src/sse/services/model.ts#L277-L318) and [interrupted-stream handling](https://github.com/cheaper-inference/OmniRoute/blob/a81becaaddde374d56e5a65bbd4383c30a57a8d3/src/sse/handlers/chatHelpers.ts#L673-L694) also changed. Neither establishes the serving account or billing outcome from a request ID.

### Registration, discovery and selection

- **Gateway trust.** OMP and Bun merge dotenv values per name, not as a URL/key pair. [OMP's launch-directory filter](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/utils/src/env.ts#L155-L250) cannot authenticate launcher exports or recover shadowed profile values. Set both values in one [trusted environment or profile](configuration.md#environment). Registration stops if the filter is unavailable, the key is blank or a placeholder, or project dotenv supplies or shadows the URL, key, chat privacy controls, live quota refresh, insecure HTTP opt-in, web search, judgments or video. Explicit trusted launcher exports take precedence.
- **Recovery.** The first source decision survives factory rebinds and reloads. [OMP's `/restart`](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/modes/interactive-mode.ts#L6695-L6715) and the [Windows supervisor](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/cli/restart-supervisor.ts#L52-L88) forward the merged environment. A detected project conflict sets a refusal-only flag there, not a trusted origin or credential. Remove project overrides, quit OMP and relaunch from a clean trusted shell, not `/restart`.
- **Discovery.** OMP's 15-second timeout includes override I/O and does not cancel `fetchDynamicModels`. The extension checks registration and discovery generation before publishing. Refresh checks OMP's discovery state because the host can return cached rows on failure. Even a successful GET leaves freshness **unconfirmed**: OmniRoute can [serve an expired snapshot during background refresh](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/models/catalogCache.ts#L577-L604) without marking it stale. The status timestamp records a successful GET without a reported fallback, not the server's build time.
  - **Provider enablement.** Once a registry is attached and its settings are available, discovery checks chat, System One and Decisions independently, including host-initiated refreshes. Disabled providers are skipped, not reported as failed probes. Before attachment, [OMP passes only a key to the callback](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/coding-agent/src/config/model-registry.ts#L6137-L6142), not the registry. Its [runtime discovery managers](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/coding-agent/src/config/model-registry.ts#L4354-L4363) can still issue authenticated discovery GETs for a disabled provider. Do not treat `disabledProviders` as a network boundary.
  - OMP can [restore rows read before discovery](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/catalog/src/model-manager.ts#L286-L300) and [replace the picker roster](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/config/model-registry.ts#L3594-L3627). Within one owner, a superseded periodic fetch follows the newer F5 result rather than failing back to older rows. Status rechecks missing-model warnings against the restored selection; inspection looks up the latest accepted metadata after awaiting health.
  - OmniRoute [restarts at zero for an unknown cursor](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/models/catalogPagination.ts#L51-L66). Unexpected cross-page overlap invalidates discovery, even if a new ID appears. Same-ID speech/transcription twins are allowed; when the cursor lands on the second twin, the replay after the first must match the prior suffix in order by ID, type and subtype. This detects inconsistent overlap, not every possible catalog mutation.
- **Selection.** Refresh waits for an already-started idle update, then compares the live selection with the refreshed chat row. An [OMP-collapsed variant](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/catalog/src/compat/collapse.ts#L516-L566) resolving to a different ID reports `alias` instead of switching models. OMP's public [`setModel`](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/modes/controllers/extension-ui-controller.ts#L394-L399) still awaits authentication without an atomic selection or session precondition. A user change during that await can race the host's write.
  - [OMP model selection](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/session/model-controls.ts#L292-L311) can record `default` and clear active retry state even when the ID stays the same. [Retry routing](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/session/turn-recovery.ts#L2194-L2200) uses the recorded role. Non-default roles and active fallbacks defer selected-model metadata updates rather than changing the retry chain.

### Sessionless upgrades on OMP 19.5.1

With a provider stream hook installed, [OMP's `streamSimple`](https://github.com/can1357/oh-my-pi/blob/v19.5.1/packages/ai/src/stream.ts#L1154-L1164) maps options **before** calling the hook and [rejects unknown APIs](https://github.com/can1357/oh-my-pi/blob/v19.5.1/packages/ai/src/stream.ts#L2079). [Registration](../src/registration.ts) reads the active profile's standard `omniroute` cache without rewriting it.

- **Native cache hit:** [OMP's `auth-gateway stdio`](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/cli/auth-gateway-stdio.ts#L95-L106) loads providers without `session_start`. A fresh cache can also bypass discovery. The [CLI owner](../src/registration-owners.ts) can match a cached chat ID and API to a unique live registration. If a same-path removal leaves ownership ambiguous, the affected endpoint remains grounds for refusal, not permission to dispatch. A later registration cannot claim the ambiguous row just by matching it. The conflict clears when the last overlapping installation retires.
- **Legacy chat only:** if no active registry needs native chat, cached 1.8.1 `omniroute-chat` rows use the scoped Chat Completions adapter even without `session_start`. Discovery keeps publishing scoped chat rows until the native hook is installed. A one-shot CLI can queue a new registration without ever applying it.
- **Native or mixed chat:** a native row or selection in an active registry keeps the provider-wide hook in place. A stale legacy selection can then fail in `streamSimple` before inference rather than disabling interception for other sessions. Raw `stream` can still dispatch a legacy row through the hook. For [recovery](configuration.md#cache-limitations-and-troubleshooting), run `/omniroute-refresh` while idle, reselect a current chat model and check `/omniroute-status`.
- **Custom SDK cache path:** the extension cannot see it before `session_start`. When another registry unloads, a surviving native stream hook still protects these rows or refuses dispatch. Sessionless chat on an unseen roster may require an online refresh first.

### Session identity and sticky routing

[Request routing](../src/session-routing.ts) requires evidence of live ownership, not registration order. Two CLI registries can load the same extension path and lose a source alias without either registry retiring. An identical cached row without independent evidence of ownership can be refused. [OMP supplies an inference UUID](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/stream.ts#L824-L826) even for sessionless calls. Neither that ID nor a matching model proves a worker invocation. Only an identifiable mirror can use its originating registration as a worker without becoming the primary session. Controls and history are registry-wide; `/omniroute-last` is session-local. Switching or branching discards the previous binding and ignores late completions.

**Shared hook limit.** OMP can [queue behind a provider permit](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/stream.ts#L388-L394) before [looking up the hook](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/stream.ts#L582-L596). Registries using the same [SDK hook table](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/provider-hooks.ts) share one stream hook per provider. The [registry mirror](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/config/model-registry.ts#L1054-L1064) reports changes in a later microtask, so it cannot by itself protect a queued request at dispatch.

[Clearing a source](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/config/model-registry.ts#L5797-L5839) can remove the shared hook while another registry still holds native rows. Only a provably live registration can supply replacement interception. A surviving model alone is not proof of ownership.

The standalone CLI can omit the hook-table export, and a separately loaded SDK can expose a different table from the host's. The extension cannot inspect or restore a different table directly. An absent entry in the extension's SDK is not proof the host lost its hook; readiness is not a guarantee against later removal or replacement. Drain queued and active requests before changing registrations. Use separate processes for strict isolation.

A transcript alone does not establish the primary provider ID, even on resume. `/fresh` and `/clear` can rotate that ID without changing the transcript. Current-session queries require an identifiable **foreground OmniRoute chat dispatch**. The foreground turn, provider state map and main-loop stall signal can corroborate an opaque [`--provider-session-id`](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/docs/cli-reference.md#L114); the ID need not be a UUID. A mapless judge or an advisor sharing the map cannot establish that binding. Other operations, including video, can use provider-wide credentials until that identity is known.

A verified [`/tan` clone](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/modes/controllers/tan-command-controller.ts#L281-L307) uses its own map and child inspection without displacing the parent. Immediately after `/fresh`, a traced clone with a separate map and the rotated parent UUID as its cache key can run if exactly one reset parent matches. Ambiguous ownership is refused. A mapless [`/handoff`](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/session/compaction/handoff.ts#L129-L140) can use the active compaction's wire ID to distinguish the parent from a retained child. Neither operation authorizes current-session queries before the next identifiable foreground dispatch.

[Sticky mode](../src/reported-cost.ts) masks native session headers, the implicit Responses `prompt_cache_key`, recognized session, parent and inherited fork cache keys, and OMP's session-only Messages `metadata.user_id`. This includes the unsuffixed owner in metadata on [step-summary calls](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/step-summary/step-summarizer.ts#L98-L127). For `<owner>:side:<number>` and `<owner>:tan:<number>`, a cache key equal to the owner uses the owner's tag, not the child's. Inspection also redacts recognized owner IDs from gateway metadata. Sticky mode does not sanitize arbitrary caller keys, user IDs or payload text. `private on` does not enable sticky mode.

### Wire and accounting boundaries

- Chat Completions, Responses and Claude Messages reject redirects when sent through the extension's stream hook or scoped adapter, even with all inspection and request controls off. Other transports do not inherit this guard.
- **Images.** The [provider hook](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/ai/src/images/index.ts#L29-L43) delegates to [OpenAI image serialization](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/ai/src/images/openai-images.ts), not back to the dispatcher. The [native decoder](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/images/shared.ts#L133-L175) can request a secondary URL. The extension [requires inline data](configuration.md#other-specialty-models) and refuses that request. Shared hook restoration must preserve this restriction even when an older cached chat row uses the scoped adapter.
- A new chat POST, not a retry notification, separates attempts. Interrupted Messages and Responses streams can replay without another payload callback. A prior charge, including a charged zero-token completion, is recorded once as discarded when replay begins; it is not the replacement's cost. Cancellation during backoff can instead leave the charge on the aborted result. Inspection redacts known effective and environment keys before storing metadata.
- **Live cost cap limitation.** Stock OMP [journals discarded attempts](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/sdk.ts#L5452-L5459), but its live gate meters only the final result on both [19.5.1](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/session/cost-gate.ts#L59-L65) and [19.6.0](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/coding-agent/src/session/cost-gate.ts#L59-L65). In `test/native-replay.integration.ts`, a $0.004 discard and $0.001 replacement recorded $0.005. At `session.maxCost: 0.003` the running gate saw $0.001 and would allow another request; a gate initialized from the ledger would refuse it. Do not rely on this setting as a hard spending limit. Adding the discard to the replacement would double-count it in the journal.
- [Estimates](configuration.md#pricing-and-reported-costs) use the dispatched pricing snapshot. Missing cache rates fall back to the explicit flat cache rate, then effective input; explicit zero survives. Inspection and discard accounting count [translated cache writes](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/open-sse/translator/response/claude-to-openai.ts#L389-L427) once, whether included in the prompt or reported separately. A valid five-minute/one-hour breakdown uses [OMP's tiered pricing](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/catalog/src/models.ts#L305-L313) without changing delivered usage. Interrupted streams retain observed counters; no counters means an unknown estimate, not zero. `ompTotalUsd` remains the delivered result's total. Semantic cache hits do not report replayed provider credits as a new debit. Complete session spend covers tagged requests only, not necessarily the whole transcript.
- [Usage limits](configuration.md#reading-limits-and-resets) respect the matching primary budget's `exceeded` flag. [Equality alone](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/domain/costRules.ts#L379-L381) does not prove exhaustion or remaining headroom. Fixed windows expiring during probes and unconfirmed legacy weekly windows are informational. Neither a [sliding minute bucket edge](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/lib/db/keyQuota.ts#L226-L238) nor the [oldest five-hour spend expiry](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/lib/usage/apiKeyUsageLimits.ts#L591-L624) guarantees unblocking. Detailed readings retain these times; native reset scheduling omits them but keeps independent fixed deadlines.
- [Doctor](configuration.md#doctor-and-health) requires coherent authentication evidence, not just a session ID in a malformed page. A failed credential lookup invalidates previous permission results. Model inspection bounds the raw metadata preview separately from mapped fields; omitted spend labels count toward truncation.
- **Quota refresh.** Doctor, manual usage and [automatic OMP polling](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/modes/interactive/status-line.ts#L995-L1058) use [stored quota snapshots](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/lib/usage/internalUsageCommand.ts#L272-L313) by default. Skipped self-status is unavailable, not a permission result. Only trusted `OMNIROUTE_LIVE_QUOTA_REFRESH=true` enables `GET /v1/me/status` for these paths. With shared-account access the gateway can [refresh stale or missing quotas](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/lib/usage/apiKeySelfServiceAccounts.ts#L332-L355) via [upstream inference](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/open-sse/services/usage/anthropicApiKey.ts#L39-L54), potentially consuming quota or incurring charges. This is a source contract, not evidence of a live charge.
- For generated direct Claude effort selectors, the gateway can [resolve the suffix](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/sse/services/model.ts#L553-L575) and [replace the body model](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/sse/handlers/chatHelpers.ts#L578-L591) before translation. Chat sends the fixed `reasoning_effort` without an adjustable dial. This also applies to non-custom [TabiToken Opus 5](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/open-sse/config/providers/registry/tabitoken/index.ts#L34-L59) aliases `tabitoken/claude-opus-5-<effort>` when the owner and advertised tier match, not the separate `-thinking` base or literal provider IDs.
- Recognized generated DeepSeek V4 and 4.1 effort selectors on native and Go routes do not send a competing effort. Only verified official vision-enabled V4 Flash rows and their recognized tiers bypass OMP's [image strip](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/providers/vision-guard.ts#L39-L42). Copilot routes, including `claude/` mirrors, suppress incompatible service tiers; mirrored Codex retains them. These rules do not establish upstream entitlement.
- OmniRoute [can list speech and transcription under one ID](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/models/catalogResponse.ts#L403-L407), even across pages. OMP identifies models by provider and ID. The extension registers `omniroute-speech` up front so one-shot discovery can expose both: only colliding speech moves there, while transcription stays on `omniroute`. Both send the unchanged gateway ID. Check [audio selectors and format restrictions](configuration.md#audio-selectors) before choosing a voice or codec.
  - [Synced nodes can emit a speech twin](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/models/catalog.ts#L1682-L1699) even when `supported_endpoints` advertises `audio-transcriptions` but neither `audio-speech` nor `audio`. The mapper skips that speech row unless an exact override explicitly selects speech.
  - Catalog changes identify twins by kind and selector and include changes to the effective image-count budget under `limits`. Format overrides can narrow, not widen, fixed codecs: reviewed [Polly engines](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/open-sse/executors/awsPollyTts.ts#L50-L67) allow MP3, PCM or Opus (WAV requests yield raw PCM); `uc/jade` allows MP3; recognized Google/Vertex speech rows, including matching custom registrations, allow WAV or PCM.

### Optional capability contracts

These are source contracts for [three opt-in features](configuration.md#optional-judgments-web-search-and-video), not live verification or a promise that older hosts expose the same APIs. The development checks use synthetic inputs and loopback HTTP only.

- **Judgments.** OmniRoute's [decision catalog](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/_shared/decisionCatalog.ts) pages both `api_format` values through `GET /v1/systemone/models`. OMP's [native judge](https://github.com/can1357/oh-my-pi/blob/v19.5.1/packages/ai/src/judgment/native.ts) has distinct wires for [System One](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/systemone/route.ts) (`typesafe`) and [OpenAI Decisions](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/decisions/route.ts) (`openai-decisions`). Separate `omniroute-systemone` and `omniroute-decisions` providers let a chat row and a judge share a gateway ID without renaming either.
  - The [System One schema](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/shared/validation/schemas/apiV1.ts#L531-L540) requires a nonempty string or object for `state`. Wrap arrays as `{"items":[...]}` or use Decisions. OMP can send inputs to a fallback judge on failure or use the session model if no compatible native judge resolves.
  - A failed or malformed refresh can leave cached rows selectable; failures are reported separately and filters are not access controls. Decisions sets the [gateway limit of 400 questions](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/open-sse/services/decision/native/openaiDecisions.ts#L105-L112). When another registry unloads, the extension can restore that shared SDK rule for new judges if the table is accessible and the exact registration survives. Before `session_start`, a discovered provider with a distinct live source alias can establish this. A same-path collision can erase both aliases; recovery then waits for an exact registry attachment. A retained model alone is not proof.
  - Exact System One rows `nace/drex-max-v1.2` and `nace/drex-max-finance` use `nace-systemone`, not `typesafe`. OMP [splits at 512 questions](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/catalog/src/compat/rules/providers/judgment-questions.kdl#L59-L65) and substitutes descriptions for inline media data URLs. Generic and mirrored System One rows retain the ordinary wire.
- **Search.** With `OMNIROUTE_WEB_SEARCH=true`, an eligible OmniRoute chat model in OMP's [web role](https://github.com/can1357/oh-my-pi/blob/v19.5.1/packages/coding-agent/src/config/model-roles.ts) uses `POST /v1/search`. [OmniRoute](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/search/route.ts) chooses the backend independently of the chat ID. Worker RPC can lose the typed HTTP 429 error. The hook keeps a bounded five-minute cooldown per model within that registration, including session-bound worker searches with configured roles and fallbacks. OMP marks those entries as well as one-shot selectors `explicit`; the hook cannot distinguish them. Only an explicit call **without a session ID** bypasses this local cooldown. Other models can still try.
  - Retained and worker-mirrored search candidates use [the live registry's credential check](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/config/model-registry.ts#L5639-L5655) at dispatch. A disabled provider gets no search credential.
  - OMP can [expand `web/hosted`](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/web/search/index.ts#L277-L287) back to the explicit `web` model. The direct guard uses the invocation's parsed query to skip a repeated route after failure or unusable results. A failure labeled `openai` can name OMP's grounding family, not the gateway's backend.
  - The proposed host contract assigns an opaque `invocationId` to each search and deduplicates routes **after** expansion within that invocation. With that contract the mirrored hook does not correlate calls by cancellation signal. Neither stock SDK supplies the ID. The extension does not forward it to the gateway.
  - **Worker deduplication is partial on stock 19.5.1 and 19.6.0.** [Worker RPC](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/thread/services/model-registry-mirror.ts#L153-L161) copies the query and supplies no tool-call ID. The guard briefly matches one explicit failure to an automatic fallback by signal, session, model and request fingerprint. An independent identical automatic call sharing the signal can be skipped; two explicit attempts can POST twice. Reliable deduplication needs host-provided invocation identity or deduplication after [route expansion](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/coding-agent/src/web/search/index.ts#L277-L287).
  - With search disabled and the extension loaded, [the hook](../src/web-search.ts) rejects even cached search-capable rows instead of letting OMP send the query through Responses. `retry.fallbackChains.web: []` is a workaround to remove the default hosted fallback, **not a provider allowlist**: for unpinned X-only or Hacker News-only queries, [OMP can try xAI or Hacker News first](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/web/search/index.ts#L370-L375).
  - Neither an empty OMP fallback list nor disabling **Keyless Web Services** restricts gateway-side selection. Subject to gateway and key policy, OmniRoute can use [a keyless backend such as DuckDuckGo](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/search/route.ts#L317-L350) directly or on [failover](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/search/route.ts#L390-L407).
- **Video.** OMP's [native video dispatcher](https://github.com/can1357/oh-my-pi/blob/v19.5.1/packages/ai/src/video/index.ts) supports only `openrouter-video`. OmniRoute's [generations endpoint](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/videos/generations/route.ts) handles [upstream polling](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/open-sse/handlers/videoGeneration.ts) itself. `/omniroute-video` uses that endpoint or the separate [Fal queue](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/fal/run/route.ts) and [job lookup](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/fal/jobs/%5Bid%5D/route.ts), not a native video model. The command accepts base64 or [gateway media](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/media/%5Bid%5D/route.ts), not arbitrary provider downloads.

  - Paid generation and queue submissions require TUI confirmation. A working-directory change or an admitted session switch or branch invalidates pending consent, even [before teardown changes the ID](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/session/agent-session.ts#L14432-L14475). Switches and branches are blocked while an approved request is outstanding, but process exit can still lose a receipt.
  - Generation and polls reserve the canonical destination through save within one runtime, not across processes. Before confirmation and again after approval, POSIX generation probes a hard link from staging into the actual output directory and refuses nonsticky group- or world-writable destinations. Windows probes within private profile staging on the same volume, not the workspace ACL. Preflight cannot guarantee delivery; publication never replaces an existing file.
  - If another process creates the file during submission, repeat a completed Fal `poll` with a new filename. **Do not repeat `generate`** to recover a failed save: it starts a new potentially billable job.
  - The Fal receipt's `id` identifies the gateway job, not the upstream `request_id`. A header-only `X-Request-ID` is a recovery reference, not proof of a job: [input validation precedes dispatch](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/app/api/v1/fal/run/route.ts#L48-L59). If body and header IDs conflict, keep both for the operator and **do not resubmit**.
  - The [queue route](https://github.com/cheaper-inference/OmniRoute/blob/07315b10ac3293c54187b125a8041b097937bd19/src/app/api/v1/fal/run/route.ts#L22-L66) checks an `Idempotency-Key` before dispatch. [Reservations](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/lib/db/fal.ts#L80-L137) are owner-scoped and compare the endpoint and input. [Receipt recovery](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/lib/fal/runtime.ts#L121-L151) checks a supplied connection ID. A miss can continue to a new submission. The reviewed code gives no guaranteed retention period for this reservation; the [one-hour cache](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/src/lib/db/fal.ts#L34-L48) is for endpoint definitions, not receipts.
  - [Delivery](configuration.md#video) requires inline data or an allowed same-origin media or Fal artifact route. Even with `b64_json`, [xAI can return an external URL](https://github.com/cheaper-inference/OmniRoute/blob/68b36bec98bfa031d391f89472a7f9b1d0182e0d/open-sse/handlers/videoGeneration/xaiGrokImagineHandler.ts#L382-L402). The dialog warns before approval. The extension does not fetch the URL; generation has no Fal recovery poll. A charge is possible: **do not resubmit**. Contact the operator or provider with the validated `request_id` if shown. MP4/WebM checks validate structure and video data, not playback. Incomplete staging cleanup is reported alongside the save result, not instead of it.

### Local verification at `daa7241a55`

These results predate the changes above. See [current verification guidance](development.md#what-the-checks-exercise) for the additional scenarios; the historical counts are not results for the current tree.

Linux arm64, OMP **19.5.1**, synthetic fixtures only. No live deployment or Windows checks were run in this pass.

| Local check | Observed outcome |
| --- | --- |
| `npm test` | 332 passed |
| `npm run typecheck` | Passed |
| `npm run test:integration` | 90 passed |
| `npm run test:cli -- <tarball>` | Passed with both the package CLI and the digest-verified standalone CLI. Sessionless `auth-gateway stdio` made one private chat request from a cached 1.8.1-style `omniroute-chat` row without rediscovery or cache rewriting. |
| Interactive video command in a PTY | The confirmation prompt showed size and timeout limits before submission to the loopback fixture. |

### Local verification (2026-12-13)

These pre-remediation results cover Linux arm64 with synthetic fixtures and OMP **19.5.1**, not hosted CI, a live gateway or billing.

| Local check | Observed outcome |
| --- | --- |
| `npm test` | 470 passed, 0 failed; two Windows-only launcher checks skipped. The no-hard-link cases injected filesystem errors rather than using a separate volume. |
| `npm run test:integration` | 273 passed, 0 failed. Real SDK registries, transports, journal, cost gate and worker RPC; the Claude translation and speech handlers were simulated, not a running OmniRoute server. |
| `npm run test:cli -- <tarball>` | Passed with both package and standalone CLIs. Each [warm-cache case](development.md#what-the-checks-exercise) (`openai-completions` and seeded `omniroute-chat`) made one protected chat POST, no rediscovery and no change to the materialized cache entry, including payload identity, authority and freshness. Both audio selectors survived exactly one authenticated cold catalog GET and zero warm requests. No non-loopback IP connections were observed. |
| Interactive PTY | Checked quota-refresh consent off and on. The video confirmation showed the external-URL warning and was cancelled before submission. |

### OMP 19.5.1 and 19.6.0 fixture verification (2026-12-13)

Linux arm64, Node 26.13.0, Bun 1.4.4, synthetic fixtures only. No live inference or native Windows run.

| Local check | Observed outcome |
| --- | --- |
| `npm test` and `npm run typecheck` | 481 passed, 3 Windows-only skips; typecheck passed. |
| `npm run test:integration` | 313 passed on each stock SDK version. The cost-gate test characterizes the shortfall above; it does not establish enforcement. |
| CLI smoke | Passed with matching versions and both mixed SDK/standalone combinations. When SDK cache policy differs, the smoke reads the standalone host's schema 15 fixture cache read-only. This is not a runtime cache migration. |
| Interactive PTY | Checked unconfirmed catalog freshness, quota opt-in and video cancellation in a private workspace. Generation was refused in a nonsticky group-writable workspace. |

Two additional worker probes failed on stock OMP: independent automatic search after an identical explicit failure, and explicit `web` plus explicit `web/hosted` expansion. They are separate from the passing suites. A local test copy of OMP 19.6.0 with proposed host changes to search expansion and discarded-cost metering passed 91 upstream tests and 69 extension search/replay tests with separate acceptance expectations. Neither proposal ships in the extension or was installed globally.

The earlier [Windows CI failures](https://github.com/Actu4l-Human/omp-omniroute/actions/runs/49070400139) were `EBUSY` during worker fixture cleanup, not failed search assertions. The fixture now closes the worker cache and retries directory removal a bounded number of times. Native Windows results for that change remain unverified.
