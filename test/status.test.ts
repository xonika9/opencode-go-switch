import { describe, expect, test } from "bun:test";
import { describeState, formatMoment, formatStatus, formatWhen } from "../src/status.ts";
import type { LastSwitch } from "../src/status.ts";
import { createAccount } from "../src/types.ts";
import type { Account, Usage } from "../src/types.ts";
import { DAY, HOUR, MINUTE, T0, usage, win } from "./support.ts";

function account(id: string, label: string, value: Usage | null = null): Account {
  const created = createAccount({ id, label, disabled: false });
  created.usage = value;
  return created;
}

function render(
  accounts: readonly Account[],
  options: { currentID?: string | null; lastSwitch?: LastSwitch | null; now?: number } = {},
): string {
  return formatStatus({
    version: "1.0.0",
    connectHint: "Connect an account.",
    accounts,
    currentID: options.currentID ?? accounts[0]?.id ?? null,
    reason: "sticky: still has headroom",
    lastSwitch: options.lastSwitch ?? null,
    now: options.now ?? T0,
  });
}

describe("timestamp safety", () => {
  const invalidTimestamps = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.64e15 + 1, -8.64e15 - 1, 1e20];

  test("formatWhen and formatMoment degrade invalid or out-of-range timestamps to unknown without throwing", () => {
    for (const ms of invalidTimestamps) {
      expect(formatWhen(ms, T0)).toBe("unknown");
      expect(formatMoment(ms, T0)).toBe("unknown");
    }
  });

  test("formatStatus never throws on out-of-range or NaN timestamps in lastSwitch, exhausted state, or monthly reset", () => {
    for (const ms of invalidTimestamps) {
      const subject = account(
        "a",
        "alpha",
        usage({
          rolling: { percent: 100, limited: true, resetsAt: ms },
          monthly: { percent: 20, limited: false, resetsAt: ms },
        }),
      );
      const text = render([subject], {
        lastSwitch: { from: "beta", to: "alpha", cause: "beta 5h limit", at: ms },
      });

      expect(text).toContain("last switch: beta → alpha, beta 5h limit, unknown");
      expect(text).toContain("monthly reset unknown");
      expect(text).not.toContain("NaN");
    }
  });

  test("describeState degrades an invalid cooldown or exhausted timestamp to unknown", () => {
    expect(describeState({ kind: "cooldown", until: 1e20 }, T0)).toBe("cooling down until unknown");
    expect(describeState({ kind: "exhausted", label: "5h", until: Number.NaN }, T0)).toBe(
      "exhausted: 5h until unknown",
    );
    expect(describeState({ kind: "exhausted", label: "monthly", until: 1e20 }, T0)).toBe(
      "exhausted: monthly until unknown",
    );
  });
});

describe("percentage formatting", () => {
  test("caps sub-100 percentages at 99.9% and shows one decimal only when nearly full", () => {
    const first = account(
      "a",
      "alpha",
      usage({
        rolling: win(98.94),
        weekly: win(99.0),
        monthly: win(99.42),
      }),
    );
    const second = account(
      "b",
      "beta",
      usage({
        rolling: win(99.96),
        weekly: win(100),
        monthly: win(42),
      }),
    );

    const text = render([first, second]);

    expect(text).toContain("5h 99% · weekly 99.0% · monthly 99.4%");
    expect(text).toContain("5h 99.9% · weekly 100% · monthly 42%");
    expect(text).toContain("alpha (current) - eligible");
  });
});

describe("monthly reset line", () => {
  test("prints monthly reset unknown when the reset is in the past or at now", () => {
    const past = account("a", "alpha", usage({ monthly: win(25, T0 - HOUR) }));
    const atNow = account("b", "beta", usage({ monthly: win(25, T0) }));
    const future = account("c", "gamma", usage({ monthly: win(25, T0 + 4 * DAY) }));

    const text = render([past, atNow, future]);

    expect(text).toContain("alpha (current) - eligible\n  5h 0% · weekly 0% · monthly 25%\n  monthly reset unknown");
    expect(text).toContain("beta - eligible\n  5h 0% · weekly 0% · monthly 25%\n  monthly reset unknown");
    expect(text).toContain("gamma - eligible\n  5h 0% · weekly 0% · monthly 25%\n  monthly resets 2026-11-22 (in 4d)");
  });
});

describe("reset time precision and span formatting", () => {
  test("shows full ISO timestamp and hours+minutes for sub-24h exhausted resets, and date-only for 24h+ resets", () => {
    const in3h30m = T0 + 3 * HOUR + 30 * MINUTE;
    const in3h = T0 + 3 * HOUR;
    const in24h = T0 + DAY;
    const in4d = T0 + 4 * DAY;

    expect(describeState({ kind: "exhausted", label: "5h", until: in3h30m }, T0)).toBe(
      `exhausted: 5h until ${new Date(in3h30m).toISOString()} (in 3h 30m)`,
    );
    expect(describeState({ kind: "exhausted", label: "5h", until: in3h }, T0)).toBe(
      `exhausted: 5h until ${new Date(in3h).toISOString()} (in 3h)`,
    );
    expect(describeState({ kind: "exhausted", label: "weekly", until: in24h }, T0)).toBe(
      "exhausted: weekly until 2026-11-19 (in 1d)",
    );
    expect(describeState({ kind: "exhausted", label: "monthly", until: in4d }, T0)).toBe(
      "exhausted: monthly until 2026-11-22 (in 4d)",
    );
  });

  test("formats last switch elapsed hours cleanly with and without remaining minutes", () => {
    const subject = account("a", "alpha", usage({ monthly: win(10, T0 + 5 * DAY) }));

    const withMinutes = render([subject], {
      lastSwitch: { from: "beta", to: "alpha", cause: "beta 5h limit", at: T0 - (HOUR + 30 * MINUTE) },
    });
    expect(withMinutes).toContain("(1h 30m ago)");

    const wholeHours = render([subject], {
      lastSwitch: { from: "beta", to: "alpha", cause: "beta 5h limit", at: T0 - 3 * HOUR },
    });
    expect(wholeHours).toContain("(3h ago)");
  });
});

describe("limited below 100% indicator", () => {
  test("appends (limited) only when a window is limited below 100%", () => {
    const subject = account(
      "a",
      "alpha",
      usage({
        rolling: { percent: 40, limited: true, resetsAt: T0 + 2 * HOUR },
        weekly: { percent: 100, limited: true, resetsAt: T0 + 3 * DAY },
        monthly: { percent: 40, limited: false, resetsAt: T0 + 10 * DAY },
      }),
    );

    const text = render([subject]);

    expect(text).toContain("5h 40% (limited) · weekly 100% · monthly 40%");
  });
});
