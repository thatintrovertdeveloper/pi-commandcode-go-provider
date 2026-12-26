# Repository Guidelines

## Project Overview

`pi-commandcode-go-provider` is an extension for **Oh My Pi (OMP)** and **Pi coding agent** exposing **Command Code Go ($1/mo plan)** models. Go-plan keys lack Provider API entitlement, so it implements the CLI's private `POST https://api.commandcode.ai/alpha/generate` NDJSON protocol instead of `/provider/v1/*`.

- Provider/API id: `commandcode-go`
- Commands: `/commandcode-go-status`, `/commandcode-go-models`, `/commandcode-go-quota`, `/commandcode-go-refresh`, `/commandcode-go-update`
- Optional OMP `/usage` override for built-in `commandcode`: `COMMANDCODE_GO_BUILTIN_USAGE=1`

## Architecture & Data Flow

- **Entry/bootstrap:** `index.ts` (`pi.extensions`/`main`) registers the provider, auth, commands, and background sync. `bootstrapExtension()` handles startup; `registerCommandCodeGoExtension()` handles session refresh and host registry updates.
- **Request path:** `createProviderConfig().streamSimple` → `streamCommandCodeGo()` → `normalizeTranscriptContext()` → `buildRequest()` → `POST /alpha/generate` → `parseEventStream()` → `AssistantMessageEventStream` → host events.
- **Catalog/version:** cold-start fetches use a 2.5s budget; catalog and npm CLI-version caches expire after 6h under `~/.omp/agent` or `~/.pi/agent`. Session start refreshes in the background and pushes catalog updates to the host. Host refresh hooks do live refreshes; OMP may consume an already-synced handoff first.
- **Self-healing:** stale CLI versions and unknown models refresh before requests. Gateway rejections retry (max 4 attempts total) for stale CLI version, unknown/renamed model, or lower reported `max_tokens`.
- **Usage/seed:** `src/quota.ts` fetches credits/summaries; `src/usage.ts` adapts them for OMP `/usage` (the main provider config omits `usage` to avoid duplicate reports; the built-in override is opt-in). `src/generated-catalog.ts` is the offline fallback seed.

## Key Directories

| Path | Purpose |
|---|---|
| `src/` | Runtime modules: protocol/streaming, catalog/cache, auth, usage, version, self-update, safe I/O |
| `tests/` | Offline `bun:test` suites |
| `scripts/` | Catalog generator/checker, live dev utilities, `install.sh`/`install.ps1` |
| `.github/workflows/` | CI quality gates |

## Development Commands

```bash
bun install --frozen-lockfile
bun run typecheck
bun test
bun test tests/stream.test.ts
bun run catalog:check
bun run catalog:generate
bun run scripts/test-model.ts [modelId] [prompt]
bun run scripts/benchmark-free-models.ts
```

- No build, bundler, lint, or formatter; hosts load `index.ts` directly. `scripts/` are outside `typecheck`.
- CI runs on Bun **1.4.5**: install → `typecheck` → `bun test` → `catalog:check`.
- `catalog:check` and `catalog:generate` use live upstream. Installers pin the latest semver git tag unless `COMMANDCODE_GO_INSTALL_REF` is set.

## Code Conventions & Common Patterns

- **Modules/style:** ESM-only strict TS with `NodeNext`; relative imports use `.js` (`./src/stream.js`). Match existing style (2-space indent, double quotes, semicolons, trailing commas; `src/usage.ts` uses tabs).
- **Host boundary:** Never import `@oh-my-pi/*` or Pi host packages; mirror minimal structural types in `src/types.ts`.
- **Naming/DI:** `camelCase` functions, `PascalCase` types, `SCREAMING_SNAKE` constants; suffix helpers `*Like`, `*Options`, `*Deps`, `*Result`. Prefer injected `cachePath`, `fetchImpl`/`fetch`, or extension deps; skip live auto-refresh with injected fetch.
- **Async/state:** Use abort/timeout helpers and in-flight promise maps for refresh coalescing; catalog registration rebuilds/freezes registry entries, and host model configs are cloned. `fetchDynamicModels`/`refreshModels` must never return empty.
- **Errors/IO:** Expected failures fall back or emit an `error` event. Sanitize display errors (`sanitizeErrorText()`), never log raw keys/upstream errors, and use capped reads plus `writeFileAtomicNoFollow()` for atomic symlink-safe writes. Never overwrite cache from malformed/empty upstream; bump cache-version constants on schema changes.
- **Protocol invariants:** Keep inference on `/alpha/generate` with CLI headers; run `normalizeTranscriptContext()` before `buildRequest()`; keep system prompts non-empty (`" "` fallback) and send tool schemas as `input_schema`; set `usage.contextTokens = inputTokens` and `usage.input = inputTokens - cacheRead - cacheWrite`; map `length`/`max_*` finish reasons to `"length"`; preserve byte caps and cancel readers in `finally`.
- **Security:** `command-code-go-api-keys` is read only from the plugin directory, never cwd. `COMMANDCODE_GO_URL` allows HTTPS `api.commandcode.ai` or HTTP(S) loopback only. Self-update is opt-in, fast-forward-only, restricted to the expected GitHub remote, skips dirty trees, and strips `GIT_*`/disables hooks and fsmonitor. `COMMANDCODE_GO_AUTO_UPDATE` accepts only `1`/`true`; `COMMANDCODE_GO_BUILTIN_USAGE` only `1`.
- **Generated file:** Never hand-edit `src/generated-catalog.ts`; change parsing in `src/upstream-catalog.ts` and run `bun run catalog:generate`.

## Important Files

| Path | Role |
|---|---|
| `index.ts` | Extension entry, provider config, OAuth, commands, bootstrap/session sync |
| `src/stream.ts`, `src/protocol.ts`, `src/event-stream.ts` | Request execution/retries, wire translation/NDJSON parsing, queued event stream |
| `src/catalog.ts`, `src/dynamic-catalog.ts`, `src/upstream-catalog.ts`, `src/generated-catalog.ts` | Registry/aliases/compaction, cache/refresh, upstream parsing, seed |
| `src/auth.ts`, `src/pi-transcript.ts`, `src/quota.ts`, `src/usage.ts`, `src/version.ts`, `src/self-update.ts` | Auth, Pi 1.9+ transcript normalization, usage, CLI version, opt-in updater |
| `src/fs-safe.ts`, `src/http.ts`, `src/cache-dir.ts`, `src/types.ts` | Safe/capped I/O, agent cache dir, structural host types |
| `tests/*.test.ts`, `scripts/*`, `package.json`, `tsconfig.json`, `bunfig.toml`, `bun.lock`, `.github/workflows/ci.yml`, `README.md` | Tests, tooling/config, CI, user contract |

## Runtime/Tooling Preferences

- **Bun** (CI: **1.4.5**) runs tests/scripts; runtime uses Node-compatible APIs (avoid `Bun.*` in `src/`). No runtime deps, `bin`, or `exports`; hosts load `index.ts`.
- `tsconfig.json`: strict, ES2022/NodeNext, libs `ES2024`+`DOM`, types `node`+`bun`, `noEmit`; includes `src/**/*`, `index.ts`, `tests/**/*`.
- Key order: explicit option → `COMMANDCODE_API_KEY` → `COMMAND_CODE_API_KEY` → plugin-dir `command-code-go-api-keys` → `~/.commandcode/auth.json` → `~/.pi/agent/auth.json` → `~/.omp/agent/auth.json`.
- Env: `COMMANDCODE_GO_URL`, `COMMANDCODE_GO_BUILTIN_USAGE`, `COMMANDCODE_GO_AUTO_UPDATE`, `COMMANDCODE_GO_INSTALL_REF`.
- Only catalog generation/check and the live dev scripts hit the network; tests stay offline and credential-free.

## Testing & QA

- Uses `bun:test` (`describe`, `test`, `expect`, `afterEach`).
- Prefer injected `fetchImpl`/`fetch`, `cachePath`, or extension deps; global-`fetch` modules use route stubs restored in `afterEach`. Stream tests use chunked `createMockStream()` bodies and assert captured requests; `tests/index.test.ts` has `createHarness()`/`waitForBackground()`.
- Isolate temp dirs, `process.env`, `process.cwd()`, `globalThis.fetch`, and call `resetCatalogRegistry()` after registration tests. Keep real-time timing tests few and tolerant; no fake timers.
- Keep tests offline and preserve coverage of parser sanitization, malformed tool args, stream variants, retry/self-heal, cache validation, usage accounting, and extension commands. `tests/catalog.test.ts` pins seed invariants.
- QA gates: `bun run typecheck`, `bun test`, `bun run catalog:check`.
