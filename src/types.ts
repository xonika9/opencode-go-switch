export type WindowName = "rolling" | "weekly" | "monthly";

export interface UsageWindow {
  readonly percent: number;
  readonly limited: boolean;
  readonly resetsAt: number | null;
}

export interface Usage {
  readonly rolling: UsageWindow;
  readonly weekly: UsageWindow;
  readonly monthly: UsageWindow;
}

export interface AccountInfo {
  readonly id: string;
  readonly label: string;
  readonly disabled: boolean;
}

export interface Account {
  id: string;
  label: string;
  disabled: boolean;
  usage: Usage | null;
  checkedAt: number | null;
  invalidKey: boolean;
  cooldownUntil: number | null;
}

export function createAccount(info: AccountInfo): Account {
  return {
    id: info.id,
    label: info.label,
    disabled: info.disabled,
    usage: null,
    checkedAt: null,
    invalidKey: false,
    cooldownUntil: null,
  };
}
