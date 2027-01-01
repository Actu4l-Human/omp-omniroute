# Repository Guidelines

## Project Overview

This TypeScript extension registers a self-hosted OmniRoute gateway as OMP provider `omniroute`. It supplies dynamic model discovery, chat/tool streaming, embedding/image/speech/transcription/rerank model kinds, diagnostics, and optional usage reporting. It is not a gateway server or an OMP built-in provider; preserve gateway model IDs and avoid provider impersonation.

## Architecture & Data Flow

- Root `index.ts` re-exports the default factory from `src/extension.ts`. Keep this single entry point and `package.json`'s `omp.extensions: ["./index.ts"]`; helpers are not independently loadable extensions.
- `extension.ts` checks the running host before loading `install.ts`, which coordinates registration, commands, session events, and refreshes. Discovery loads validated overrides, fetches `/v1/models`, then calls `catalog.ts`'s `mapCatalog` to produce OMP models plus in-memory raw/mapping metadata. `changes.ts` compares accepted catalogs for the same authority.
- The three native chat lanes are Chat Completions (`openai-completions`), Responses over HTTP/SSE (`openai-responses`), and Messages (`anthropic-messages`). `reported-cost.ts` wraps OMP's native adapters via provider hooks for routing, inspection and cost. Embeddings, images, speech, transcription and rerank retain their native model-kind APIs.
- Preserve the native provider hook ownership in `registration.ts`: OMP's outer dispatcher owns the provider permit and dispatch callback, and the extension registers only native provider hooks (`stream`, `generateImage`, `webSearch`, `usage`, `oauth`, `fetchDynamicModels`) plus a non-dispatching custom API sentinel alias used solely to detect source-clear lifecycle events.
- `gateway.ts` bounds authenticated transport, preserves URL prefixes and allowlists gateway operations by method, path, query and body rules. GET handles supported reads (plus HEAD liveness probes on `/v1/models`), POST handles supported requests and submissions plus opt-in management `api/resilience/reset` with a required provider scope, DELETE is restricted to allowlisted operations (single-resource `batches/<id>`, `files/<id>`, `fal/jobs/<uuid>`, and `quota-recoveries/<uuid>`, plus `batches/delete-completed`, `video-bridge/drilldown`, `providers/fishaudio/voices/<id>`, and opt-in management `api/cache/stats`), and PATCH is limited to quota-pool lending consent (`me/quota/<provider>`) and Fish Audio voice metadata updates (`providers/fishaudio/voices/<id>`). Legacy usage is a sibling `/api/usage/om-usage` route (alongside opt-in management `/api/usage/*`, `/api/cache/stats`, and `/api/resilience/reset` routes), not under `/v1`; preserve friendly 403 handling for keys without `allowUsageCommand`.

## Key Directories

- `src/`: provider lifecycle and catalog; chat and inspection; command and tool approvals (`operations.ts`, `native-tools.ts`); usage and quota-pool consent (`usage-pools.ts`); remote jobs and media billing (`media-billing.ts`); native memory and remote compaction. See the [runtime map](docs/development.md#layout) for entry files. Keep transport, mapping and lifecycle responsibilities separate.
- `test/`: `node:test` unit/lifecycle and offline documentation checks, `bun:test` SDK integrations, and actual-CLI smoke with isolated profiles. There is no separate scripts directory.
- `docs/`: operational reference and source-backed compatibility evidence; update relevant documentation when behavior changes.
- `.github/workflows/`: reusable CI and Release Please/GitHub Packages publishing. Keep write permissions confined to release metadata and publishing jobs.

## Development Commands

Run from the repository root. Use `npm.cmd` on Windows (for example, in PowerShell); use `npm` on POSIX.

```sh
npm.cmd ci
npm.cmd test
npm.cmd run typecheck
npm.cmd run test:integration
npm.cmd run test:cli
npm.cmd pack --ignore-scripts --dry-run
```

Focused unit check: `node --test test/doctor.test.ts`.

With authorized gateway settings supplied through the process environment:

```sh
omp models find omniroute --kind all --json --no-extensions -e ./index.ts
omp --no-extensions -e ./index.ts
```

There is no build, lint, or formatter script. TypeScript checking uses `noEmit`; OMP loads source directly. Automatic installation uses the complete folder under the active profile's `agent/extensions/omniroute/`.

## Code Conventions & Common Patterns

- Match surrounding compact TypeScript: single-quoted strings, semicolons, explicit `.ts` relative imports, and `import type` where appropriate. Use camelCase functions/variables, PascalCase types, and lowercase/kebab-case filenames. Avoid unrelated reformatting.
- Preserve dependency injection: `installOmniRoute(pi, env, fetchImpl, adapter)` and helper `fetchImpl` parameters support isolated fixtures; `createOmniRouteStream` receives settings/session/observer callbacks. Validate external data before mapping it.
- State belongs to the extension closure: catalog metadata, last request, change baseline, and settings are process-local. Coalesce refreshes through the pending promise, clear timers on shutdown, and rebind selected models only while idle.
- Discovery failures must throw, not return an empty catalog: OMP retains its last successful roster. Its provider-name cache can retain old configuration during outages; filters are not access control.
- Bound network/file reads, preserve abort/deadline handling and redirect rejection, and report sanitized errors rather than raw response bodies. Observer failures must not break inference; never retain prompts, tool arguments, or secrets in telemetry.
- Preserve explicit false/zero metadata. Unknown/variable price zeros are schema placeholders, not free inference. Catalog schema headers are not deployment versions; absent deployment-version headers are informational in doctor.

## Important Files

- `package.json`, `package-lock.json`: scripts, exact development pins, extension manifest, and Bun installer approval.
- `release-please-config.json`, `.release-please-manifest.json`: SemVer baseline/policy; Release Please updates package/lock versions, `CHANGELOG.md`, and the annotated README version. Use Conventional Commit titles and squash merges; review generated release notes.
- `.npmrc` and `package.json`'s `publishConfig` target GitHub Packages for `@actu4l-human/omp-omniroute`. Preserve the package file allowlist; never include `.env` or local profiles. Publishing happens only after the release tarball passes CI.
- `tsconfig.json`: strict NodeNext/ES2022 checking of `index.ts` and `src/**/*.ts`; tests are excluded.
- `.env.example`, `overrides.example.json`: configuration examples. Override keys are exact existing model IDs; relative file paths resolve from OMP's working directory.
- `README.md`: installation and quickstart. `docs/configuration.md`: defaults, commands, mapping, pricing, and troubleshooting.
- `docs/development.md`: verification workflows. `docs/compatibility.md`: immutable upstream references and observed evidence; do not treat historical pass counts as current results.
- `CLAUDE.md`: Claude Code entry point referencing [AGENTS.md](AGENTS.md) as the shared contributor guide.

## Runtime/Tooling Preferences

Development requires Node **24.15+ (24.x) or 26+** for npm **12.2.2**; npm scripts use package-local Bun **1.4.4** and TypeScript **7.0.2**. The package's runtime Node declaration remains `>=24`, and the minimum OMP host is **19.9.0**. Both OMP SDK development pins must track each published stable npm `latest` release, including breaking releases; the exact pins and lockfile record the validated snapshot, not the host floor. Migrate public API callers rather than adding old-API shims. Preserve unrelated tool pins; update Bun and its version-specific installer approval only when SDK engine requirements require it. Do not substitute an older global Bun or upgrade the user's host/profile.

Runtime installation needs `index.ts`, `package.json`, and `src/`, not extension-local dependencies. OMP supplies SDK imports. Set the gateway URL and key together in a trusted launch environment or the active profile's `agent/.env`. OMP and Bun can load project dotenv, but the extension refuses protected values supplied or shadowed by project files, including gateway credentials and launch controls. Remove project overrides and relaunch from a clean trusted shell rather than using `/restart`. See [Environment](docs/configuration.md#environment) for precedence and the protected settings. Never disclose credentials or private deployment data. Live checks require authorization; live inference needs explicit model/scope authorization, not merely access to `.env`.

## Testing & QA

- `test/*.test.ts`: `node:test` with `node:assert/strict`; injected fetch/lifecycle fixtures plus temporary-file override cases.
- `test/*.integration.ts`: `bun:test` through `test/run-bun.ts`; real SDK streaming/cost/concurrency checks, the thinking-off and image-budget registry check, and authenticated loopback embedding/image/speech/transcription/rerank calls.
- `test/cli-smoke.ts`: real OMP CLI in a disposable profile, without extension-local dependencies. With an optional tarball path, extract and test the packaged extension instead of source copies. Preserve fresh-profile automatic discovery, explicit loading, both real read-tool round trips, controls/overrides, and outage fallback.

For runtime changes, run unit tests and typecheck, then the affected integration/CLI paths. Keep fixtures credential-free, loopback-only, bounded by timeouts, and cleaned up in `finally`/teardown hooks. Assert consumer-visible behavior and failure boundaries; mock registration alone does not prove transport or agent-loop compatibility. Fixtures do not prove live availability, settled billing, or native usage UI rendering. For documentation-only changes, validate referenced commands, paths, and links without contacting the gateway.
