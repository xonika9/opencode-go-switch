# Contributing

Thanks for helping make the switch predictable. Focused fixes, reproductions, and clear behavior reports are welcome.

## Development setup

You need Bun 1.2 or newer. OpenCode itself is not required for development; the tests drive the plugin through a fake host. The Pi tests use Pi's own registry and protocol adapters over a fake network.

```bash
git clone https://github.com/xonika9/opencode-go-switch.git
cd opencode-go-switch
bun install
bun run check
bun run build
```

`bun run check` runs the typecheck and the test suite. `bun run build` compiles `src` to `dist`, which is what the package and a locally installed clone load. To run the parts separately, use `bun run typecheck` and `bun test`.

## Where things live

- `src/select.ts` owns the selection rule: eligibility, sticky behavior, exhaustion, and the order candidates are tried in.
- `src/usage.ts` owns the usage request and parsing, including the timeout, the response size cap, and the rule that an unknown shape means unknown usage.
- `src/switcher.ts` owns state, polling, switching, and the request, response, and retry hook handlers.
- `src/status.ts` owns the text the `go_accounts` tool prints.
- `src/server.ts` is thin wiring: options, hooks, the tool, the RPC contract, and timers.
- `src/rpc.ts` and `src/tui.ts` own the switch notification.
- `src/pi.ts` is the Pi extension: provider wrapping, the command, the tool, and the remembered account. `src/pi-accounts.ts` owns where Pi keeps the accounts, and `src/fetch.ts` runs a request through the switcher for a host without request hooks.

Change behavior in its module, not in a caller, and do not duplicate the selection rule or the usage parser. Modules shared by OpenCode and Pi must not import either host's packages (`@opencode/plugin`, `effect`, `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, or `typebox`): an installation for one host does not contain the other's.

## Tests

- Use a fake `fetch` and a fake plugin context. Tests must never need a real key or a real network request.
- Never add key material, key fragments, or personal paths to fixtures, logs, error messages, or tool output.
- A change to when the plugin switches needs a test that shows the current account was, or was not, still a valid choice.
- Keep the usage parser tolerant: unknown fields are fine, and a malformed or partial response becomes unknown usage instead of a failed request.
- Run `bun test` while iterating and `bun run check` before opening a pull request.
- When changing entry points, package exports, or host imports, also run `bun run build` and verify the built package exports (`opencode-go-switch`, `opencode-go-switch/server`, `opencode-go-switch/rpc`, `opencode-go-switch/tui`, and `opencode-go-switch/pi`) load cleanly, as in [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

## Pull requests

Keep each pull request focused on one outcome, and include:

- a short, outcome-focused title;
- the problem and the observable behavior before and after;
- the exact commands you ran and, for behavior changes, the scenario you reproduced;
- known limitations and anything you could not verify;
- sanitized screenshots or recordings only when they help.

Before you open it:

- keep shared modules free of host-specific package imports (an installation for one host does not contain the other's);
- run `bun run check`, plus `bun run build` and the built-export smoke check from [`.github/workflows/ci.yml`](.github/workflows/ci.yml) when touching entry points, exports, or imports;
- update `CHANGELOG.md` under `Unreleased` for every user-visible change;
- update `README.md` when installation, options, the `go_accounts` tool, or limitations change;
- confirm the diff contains no keys, key fragments, or personal paths.

Releases are cut by the maintainer; contributors do not bump the version.

## Versioning

Releases use calendar versions `YY.M.DNN`: the date in `Europe/Moscow`, with the day followed by a two-digit release number that starts at `01` each day. Year, month, and day have no leading zeros, so the second release of 5 December 2026 is `26.12.502`. npm accepts three numbers only, which is why the day and the release number share the last one. Compatibility changes do not determine the number; describe them in `CHANGELOG.md`. The same string goes into `package.json`, `CHANGELOG.md`, and the `v` tag. Releases up to `1.0.1` keep their semantic versions.

## Reporting bugs and vulnerabilities

Use the issue template for ordinary bugs, and include the plugin version from the first line of `go_accounts` output. Remove keys and personal paths from everything you paste. For security findings, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
