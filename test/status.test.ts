import { describe, expect, test } from "bun:test";
import {
  describeState,
  formatAmbiguousLabel,
  formatMoment,
  formatRefusal,
  formatStatus,
  formatUnknownLabel,
  formatWhen,
} from "../src/status.ts";
import type { LastSwitch, StatusInput } from "../src/status.ts";
import { createAccount } from "../src/types.ts";
import type { Account, Usage } from "../src/types.ts";
import { DAY, HOUR, MINUTE, T0, usage, win } from "./support.ts";

function account(id: string, label: string, value: Usage | null = null): Account {
  const created = createAccount({ id, label, disabled: false });
  created.usage = value;
  return created;
}

function statusInput(overrides: Partial<StatusInput> = {}): StatusInput {
  return {
    version: "1.0.0",
    connectHint: "Connect one in the test host.",
    accounts: [],
    currentID: null,
    reason: "sticky: still has headroom",
    lastSwitch: null,
    now: T0,
    ...overrides,
  };
}

describe("time formatting", () => {
  test("formatWhen handles null, past/equal, sub-minute, minutes, hours, and days", () => {
    expect(formatWhen(null, T0)).toBe("next poll");
    expect(formatWhen(T0, T0)).toBe("2026-11-18 (now)");
    expect(formatWhen(T0 - 5_000, T0)).toBe("2026-11-18 (now)");
    expect(formatWhen(T0 + 29_000, T0)).toBe("2026-11-18 (in <1m)");
    expect(formatWhen(T0 + 30_000, T0)).toBe("2026-11-18 (in 1m)");
    expect(formatWhen(T0 + 59 * MINUTE, T0)).toBe("2026-11-18 (in 59m)");
    expect(formatWhen(T0 + 60 * MINUTE, T0)).toBe("2026-11-18 (in 1h)");
    expect(formatWhen(T0 + 23 * HOUR, T0)).toBe("2026-11-19 (in 23h)");
    expect(formatWhen(T0 + 24 * HOUR, T0)).toBe("2026-11-19 (in 1d)");
    expect(formatWhen(T0 + 13 * DAY, T0)).toBe("2026-12-01 (in 13d)");
  });

  test("formatMoment renders full ISO timestamp with relative time", () => {
    const soon = T0 + 15 * MINUTE;
    expect(formatMoment(soon, T0)).toBe(`${new Date(soon).toISOString()} (in 15m)`);
    expect(formatMoment(T0 + 10_000, T0)).toBe(`${new Date(T0 + 10_000).toISOString()} (in <1m)`);
    expect(formatMoment(T0, T0)).toBe(`${new Date(T0).toISOString()} (now)`);
  });

  test("formatAgo inside last switch handles just now, minutes, hours, days, and null from", () => {
    const a = account("a", "alpha", usage({ monthly: win(10, T0 + 5 * DAY) }));
    const render = (lastSwitch: LastSwitch | null) =>
      formatStatus(statusInput({ accounts: [a], currentID: "a", lastSwitch }));

    expect(render(null)).toContain("last switch: none");

    const justNow = render({ from: null, to: "alpha", cause: "startup: earliest monthly reset", at: T0 - 59_999 });
    expect(justNow).toContain(
      `last switch: none → alpha, startup: earliest monthly reset, ${new Date(T0 - 59_999).toISOString()} (just now)`,
    );

    const futureClock = render({ from: "beta", to: "alpha", cause: "explicitly selected", at: T0 + 5_000 });
    expect(futureClock).toContain("(just now)");

    const minutesAgo = render({ from: "beta", to: "alpha", cause: "beta monthly limit", at: T0 - 12 * MINUTE });
    expect(minutesAgo).toContain("(12m ago)");

    const hoursAgo = render({ from: "beta", to: "alpha", cause: "beta monthly limit", at: T0 - 5 * HOUR });
    expect(hoursAgo).toContain("(5h ago)");

    const daysAgo = render({ from: "beta", to: "alpha", cause: "beta monthly limit", at: T0 - 2 * DAY });
    expect(daysAgo).toContain("(2d ago)");
  });
});

describe("state and refusal formatting", () => {
  test("describeState formats every classification kind", () => {
    expect(describeState({ kind: "eligible" }, T0)).toBe("eligible");
    expect(describeState({ kind: "unknown" }, T0)).toBe("usage unknown");
    expect(describeState({ kind: "disabled" }, T0)).toBe("disabled");
    expect(describeState({ kind: "invalid-key" }, T0)).toBe("invalid key");
    expect(describeState({ kind: "exhausted", label: "5h", until: null }, T0)).toBe("exhausted: 5h until next poll");
    expect(describeState({ kind: "exhausted", label: "monthly", until: T0 + 2 * DAY }, T0)).toBe(
      "exhausted: monthly until 2026-11-20 (in 2d)",
    );
    expect(describeState({ kind: "cooldown", until: T0 + 15 * MINUTE }, T0)).toBe(
      `cooling down until ${new Date(T0 + 15 * MINUTE).toISOString()} (in 15m)`,
    );
  });

  test("formatRefusal handles invalid-key phrasing and other blocks", () => {
    expect(formatRefusal("alpha", { kind: "invalid-key" }, T0)).toBe('Refused: "alpha" has an invalid key.');
    expect(formatRefusal("alpha", { kind: "disabled" }, T0)).toBe('Refused: "alpha" is disabled.');
    expect(formatRefusal("alpha", { kind: "exhausted", label: "weekly", until: T0 + DAY }, T0)).toBe(
      'Refused: "alpha" is exhausted: weekly until 2026-11-19 (in 1d).',
    );
    expect(formatRefusal("alpha", { kind: "cooldown", until: T0 + 15 * MINUTE }, T0)).toBe(
      `Refused: "alpha" is cooling down until ${new Date(T0 + 15 * MINUTE).toISOString()} (in 15m).`,
    );
  });

  test("formatUnknownLabel handles an empty list and a populated list", () => {
    expect(formatUnknownLabel("work", [])).toBe(
      'Refused: no connected account is labelled "work". Connected accounts: none.',
    );
    expect(formatUnknownLabel("work", ["alpha", "beta"])).toBe(
      'Refused: no connected account is labelled "work". Connected accounts: alpha, beta.',
    );
  });

  test("formatAmbiguousLabel lists all matching labels", () => {
    expect(formatAmbiguousLabel("work", ["Work", "work"])).toBe(
      'Refused: 2 connected accounts are labelled "work" (Work, work); rename one of them before selecting it.',
    );
  });
});

describe("formatStatus currentReason and percent formatting", () => {
  test("currentReason keeps input reason for usable states and replaces it for every blocked state", () => {
    const eligible = account("a", "alpha", usage({ monthly: win(25, T0 + 5 * DAY) }));
    expect(formatStatus(statusInput({ accounts: [eligible], currentID: "a", reason: "sticky: still has headroom" }))).toContain(
      "current: alpha - sticky: still has headroom",
    );

    const unknown = account("b", "beta");
    expect(formatStatus(statusInput({ accounts: [unknown], currentID: "b", reason: "sticky: usage unknown" }))).toContain(
      "current: beta - sticky: usage unknown",
    );

    const disabled = createAccount({ id: "c", label: "gamma", disabled: true });
    const disabledText = formatStatus(
      statusInput({ accounts: [disabled], currentID: "c", reason: "restored from storage" }),
    );
    expect(disabledText).toContain("current: gamma - disabled");
    expect(disabledText).not.toContain("restored from storage");

    const invalid = account("d", "delta");
    invalid.invalidKey = true;
    const invalidText = formatStatus(
      statusInput({ accounts: [invalid], currentID: "d", reason: "explicitly selected" }),
    );
    expect(invalidText).toContain("current: delta - invalid key");
    expect(invalidText).not.toContain("explicitly selected");

    const cooling = account("e", "echo");
    cooling.cooldownUntil = T0 + 10 * MINUTE;
    const coolingText = formatStatus(
      statusInput({ accounts: [cooling], currentID: "e", reason: "sticky: still has headroom" }),
    );
    expect(coolingText).toContain(`current: echo - cooling down until ${new Date(T0 + 10 * MINUTE).toISOString()} (in 10m)`);
    expect(coolingText).not.toContain("sticky: still has headroom");

    const missingCurrent = formatStatus(
      statusInput({ accounts: [eligible], currentID: "non-existent", reason: "restored from storage" }),
    );
    expect(missingCurrent).toContain("current: none");
  });

  test("percent formatting shows one decimal only in the [99.0, 100) range", () => {
    const boundary = account(
      "a",
      "alpha",
      usage({ rolling: win(98.96), weekly: win(99.94), monthly: win(99.96) }),
    );
    const text = formatStatus(statusInput({ accounts: [boundary], currentID: "a" }));
    expect(text).toContain("5h 99.0% · weekly 99.9% · monthly 100%");
  });
});
