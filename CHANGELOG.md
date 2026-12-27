# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases after `1.0.1` use calendar versions (see [Versioning](https://github.com/xonika9/opencode-go-switch/blob/main/CONTRIBUTING.md#versioning)); earlier ones use semantic versions.

## Unreleased

## 26.12.2701 - 2026-12-27

### Fixed

- An account label that accidentally contains the account's API key (8+ characters) is now redacted to the account id (or `account`) in status output, switch history, and notifications once the key is resolved, and stays redacted across subsequent account syncs until renamed.
- A request with many stalled credential lookups now gives up within a bounded shared wait instead of waiting `usageTimeoutMs` once per account: after a stalled lookup exhausts one budget, remaining candidates are probed in parallel under a fresh shared `usageTimeoutMs`, and healthy probes that were not chosen stay available for later retries. A switch whose persist, activate, and notify callbacks all hang now runs them concurrently within one `usageTimeoutMs`, and a late activation puts the host back on the current account instead of leaving a rejected one active.
- An account label or id made only of control or ANSI characters now falls back to `account` instead of leaking raw control characters into status and switch notifications.
- Overlapping Pi state saves now serialize the freshness check and rename, so an older write cannot replace a newer account choice.
- A recovery path that picks the account that is already current no longer records a self-switch (`from` and `to` the same) or repeats activation and notification.
- `onResponse` failover now chooses an already usable account before scanning key rotations on unrelated accounts, so a hanging credential lookup on another account no longer delays a retry.
- Non-string API keys are treated as invalid, including in Pi extra account slots where a non-string stored key now resolves as missing instead of leaving the slot offered as usage unknown, and a non-string `OPENCODE_GO_LABEL` in Pi's `auth.json` falls back to the slot id, instead of throwing while loading status or accounts. Background refresh failures are caught instead of surfacing as unhandled rejections.
- `onRetry` now syncs the account list (bounded by `usageTimeoutMs`) before checking key rotations and declining OpenCode's retry, so a newly connected account or a re-enabled account with a rotated key keeps the retry; a failed or timed-out sync also leaves the retry intact.
- `go_accounts` status no longer waits a second `usageTimeoutMs` on a hanging account list when startup (including an in-flight `start()`) has just tried to load it, while status after startup still discovers newly connected accounts.

### Changed

- Removed the unused `RPC_ID` named export from `opencode-go-switch/rpc` (`Contract` remains the public RPC export).

### Documentation

- The README now notes that pass-through requests without a body can be retried, that `onRetry` checks the account list before declining, and that `Retry-After` waits are capped at 30 days.

## 26.12.2501 - 2026-12-25

### Fixed

- A `401`, `429`, or `402` on a consumed `POST` request that passed through without a retry template now still marks an invalid key or records cooldown/exhaustion and switches the current account for subsequent requests.
- Concurrent `429` or `402` responses on the same account no longer shorten an existing longer cooldown when a later response carries a shorter `Retry-After` or falls back to `fallbackCooldownMs`.
- A hanging account list during startup now waits for a single `usageTimeoutMs` bound on the first request instead of spawning a duplicate load and waiting twice.
- Updated `package.json` `engines.node` to `>=22.19.0` to match Pi peer requirements and updated `prepublishOnly` to validate `test/boundaries.test.ts` against freshly built `dist/`.

## 26.12.2301 - 2026-12-23

### Fixed

- A host call that never answers (listing accounts, reading the stored choice, or resolving a key) no longer hangs requests, account switches, or shutdown: each wait is bounded by `usageTimeoutMs`, and cancelling a request or stopping the plugin ends it at once. A key lookup that times out does not mark the key invalid, and a startup that timed out is retried on the next request.
- In OpenCode, an account list that arrives after a newer one no longer hides a newly connected account's key and marks it `invalid key`.
- A `401` for a request sent with the host's own key, when no account could take it, no longer marks the current account's key invalid unless that key was the one sent.
- Usage and model requests now apply the same check to a credential's `orgID`: both send it or both omit it. A value with control characters or characters outside Latin-1 is omitted.
- A slow save of an earlier account choice can no longer replace a newer choice and come back after a restart.
- A usage read started for a `429` or `402` no longer clears the `invalid key` mark set by a `401` that arrived while the read was in flight.
- `go_accounts` no longer says the current account still has headroom when it was re-enabled with a new key and its usage is not known yet.

### Documentation

- The README now explains the `(limited)` marker in `go_accounts` and that the usage endpoint must return its windows inside a `usage` object.

## 26.12.1801 - 2026-12-18

### Added

- Tab-completion of connected account labels (with their current state) for `/go-accounts` in Pi.
- Tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on the Pi `go_accounts` tool.

### Changed

- In Pi, inactive sessions now report the specific reason Go Switch is off (another extension's native provider, a custom provider configuration such as `models.json`, a missing `opencode-go` provider, or an unstarted session), and `/go-accounts` notifies with `"warning"` severity when inactive or when a selection is refused.

### Fixed

- Exhausted-window selection now prefers the broader window (`monthly` > `weekly` > `rolling`) when two exhausted windows share a reset time, and account tie-breaking by `id` is pinned to the `"en"` locale for deterministic ordering.
- Usage fetch now rejects userinfo URLs, non-string `server`/`orgID` metadata, invalid UTF-8 payloads, and non-positive `maxBytes`, clamps extreme timeouts, and bounds hanging body cancellation or stalled streams within `timeoutMs`.
- Usage window `resetsAt` values that are zero, negative, outside the valid `Date` range, or non-ISO strings now degrade to an unknown reset time instead of crashing status formatting or clearing a rate-limited window early.
- `Retry-After` parsing now enforces RFC 9110 `delay-seconds` and HTTP-date syntax, ignores zero/negative/past values, and caps extreme waits within a valid `Date` range.
- `go_accounts` status formatting now handles invalid or out-of-range timestamps without throwing, caps sub-100% window percentages at `99.9%`, reports past monthly reset timestamps as `monthly reset unknown`, shows exact ISO time with hours and minutes for sub-24h exhausted resets, and labels windows that are rate-limited below 100% with `(limited)`.
- OpenCode plugin options now guard against missing options objects, reject `0` for `fallbackCooldownMs`, and cap `pollIntervalMs`, `usageTimeoutMs`, and `fallbackCooldownMs` at `2147483647` ms so invalid or overflowing timer values fall back to defaults.
- OpenCode connection loading now swaps the connection map atomically after parsing, handles missing or non-string labels, and treats `status: null` as enabled instead of disabled, preserving prior connections if a reload fails.
- The OpenCode TUI plugin now catches errors from RPC subscription and toast rendering so an unavailable RPC contract or failing toast degrades to a no-op.
- Pi session ownership is now ref-counted across nested and restarted sessions, isolates provider unregistration failures during shutdown, and persists `opencode-go-switch.json` atomically with `0600` file permissions.
- Pi account slot management now prunes excess empty login slots after `/logout`, avoids overwriting or unregistering pre-existing foreign providers, skips unconfigured providers and preserves known labels when `getProviderAuth` throws, loads slot auth in parallel, honors `AbortSignal` during `/login`, and treats empty or whitespace-only stored keys as unconfigured.
- Background usage polls no longer overwrite fresher exhaustion, cooldown, or invalid-key state learned from a `429`/`402`/`401` response while the poll was in flight.
- A transient failure loading accounts during startup now retries full initialization on the next call (restoring the persisted current account instead of caching an empty startup state), and healthy startup no longer loads accounts twice back to back.
- Concurrent account syncs now ignore out-of-order snapshots and deduplicate accounts by ID.
- Usage polls now bound account-list and credential-resolution waits with `usageTimeoutMs` so a stalled lookup cannot wedge future refreshes, skip disabled accounts, and wait for a stalled startup poll at most once per startup wave.
- `go_accounts` now syncs connected accounts before checking staleness, stops treating unavailable usage polls as fresh, and refreshes accounts after backward clock jumps, elapsed window resets, or invalid-key recovery.
- Limit handling now measures cooldowns and window resets from when the limit usage check settles rather than before it started, so a short `Retry-After` no longer expires during a slow usage read.
- A `429` or `402` with `Retry-After: 0` or a past HTTP date now falls back to `fallbackCooldownMs` instead of leaving the limited account immediately selectable again.
- Concurrent `429`/`402` responses on the same account now share one in-flight limit usage read, and the post-limit background refresh skips re-polling the account that was just checked.
- Account switches across `onRequest`, `onResponse`, and explicit `go_accounts` selection are now serialized, preserve the original switch cause captured at failure time, and bound host persistence, activation, and notification side effects with `usageTimeoutMs` so a hung callback cannot wedge switching.
- Evaluate every retry response in `onResponse` even when the connected account list shrinks while a retry is in flight, so a successful final retry is no longer discarded.
- Resolve a candidate's key before committing a switch in `onRequest` and `onResponse`, skipping unresolvable accounts instead of activating/notifying for them or aborting failover.
- Seed the tried-account set with the failing account when `onResponse` runs without recorded `onRequest` state, preventing immediate retries of the same account when `fallbackCooldownMs` is `0`.
- Apply `Retry-After` / `fallbackCooldownMs` cooldown on a `429`/`402` when a transient credential-store error prevents reading usage, without marking the key invalid.
- On a forced switch when no known account is usable, the switcher now syncs the host's account list once per request before giving up, so newly connected accounts are discovered even with `pollIntervalMs: 0` or before the next poll.
- OpenCode's `onRetry` hook now evaluates confirmed exhaustion at the scheduled retry time (`now + delay`), preserving retries scheduled after a window resets.
- Removing the active account now switches with `from: <label>` and cause `<label> removed` without re-running the startup usage wait, and initial startup switch reasons now reflect the chosen account's actual state (`startup: earliest monthly reset`, `startup: eligible`, or `startup: usage unknown`).
- Switching between organization-scoped and personal credentials now updates or removes `x-opencode-org-id` from outgoing and retried requests instead of leaving the previous account's organization header attached.
- Rotating an API key on an existing account (in OpenCode or by re-running `/login` on a Pi slot) now clears that account's prior usage, cooldown, and invalid-key state immediately so the new key becomes selectable without a restart.
- Marking an account's key as invalid now clears its stale usage figures so `go_accounts` shows unknown usage and reset time instead of old percentages.
- Pi `/login` now rejects an account name that equals or contains the API key, without echoing the key, so pasting a key into the name prompt cannot persist or display it.
- Whitespace-only API keys and keys containing ASCII control characters are now marked invalid and fail over to the next usable account instead of failing header construction.
- Account labels now strip ANSI escape sequences and control characters and collapse newlines/tabs into single-line text in status output and switch notifications.
- Usage reads and limit retries now honor request `AbortSignal` cancellation and terminal `stop()` cleanup, and internal timers call `.unref()` so idle processes can exit cleanly.
- Non-limit responses and aborted or failing transport fetches now release buffered request-template bodies promptly without waiting for garbage collection.
- Built `.d.ts` declaration files now use `.js` relative specifiers instead of `.ts`, fixing downstream TypeScript `moduleResolution: "nodenext"` and `"node16"` consumers, and `Options` is exported from `opencode-go-switch/server`.
- Marked `@opencode/plugin` and `effect` as optional peer dependencies for Pi-only installs and exposed `./package.json` in package `exports`.

## 26.11.2201 - 2026-11-22

### Added

- Pi extension in the same package (`pi install npm:opencode-go-switch`): switches OpenCode Go accounts inside the same request in Pi, with extra login slots for further accounts, the `/go-accounts` command, and the `go_accounts` tool.

### Changed

- Releases use calendar versions from here on. The number says nothing about compatibility, and a range such as `^1.0.1` does not include it. Nothing changes for an existing OpenCode setup.

### Fixed

- A request that authenticates with `x-goog-api-key` (Go models on the Google protocol) now carries the chosen account's key there, including on the retry, instead of keeping the previous key next to a new bearer header.

## 1.0.1 - 2026-11-18

### Changed

- When the usage endpoint stops answering during a limit, only the first account in a request waits out the two-second usage budget; later accounts in the same request go straight to the cooldown, so three limited accounts cost about two seconds instead of six.

## 1.0.0 - 2026-11-18

First release.

- Stays on the current OpenCode Go account while it has headroom in the 5-hour, weekly, and monthly windows, so ordinary requests keep the provider prompt cache.
- When that account runs out, switches to the next eligible account inside the same request and re-sends it with the new key; eligible accounts are ordered by earliest monthly reset, then those without a usable reset, then unknown usage.
- Reads usage from the Go usage endpoint and falls back to the provider's own limits: a `429`/`402` that fresh usage does not explain is left alone, and an unreadable limit, or a window still flagged after its reset time, sets the account aside for `Retry-After` or `fallbackCooldownMs`, and a later successful usage read does not shorten that.
- Marks a `401` as an invalid key, leaves `403` untouched, and declines OpenCode's retry only when every account is confirmed unusable.
- Remembers the current account across restarts, marks the active credential on every switch, and shows a toast in the terminal UI.
- Adds the `go_accounts` tool for status and explicit selection, with refusals for accounts that cannot serve a request.
- Keeps keys in OpenCode's credential store and in memory only; keys are never logged, stored, or returned, and there is no telemetry.
