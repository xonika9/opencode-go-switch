const INVALID_KEY_CHARS = /[\x00-\x1f\x7f]|[^\x00-\xff]/;

const ANSI_ESCAPE =
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])|\x9b[0-?]*[ -/]*[@-~]/g;

const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function normalizeKey(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || INVALID_KEY_CHARS.test(trimmed)) return undefined;
  return trimmed;
}

/** A tab at either end is padding to trim; every other control character makes the value unusable as a header. */
const INVALID_ORG_CHARS = /[\x00-\x08\x0a-\x1f\x7f]|[^\x00-\xff]/;

/** Shared by usage and model requests, so both carry the same organization or none. */
export function normalizeOrgID(raw: unknown): string | undefined {
  if (typeof raw !== "string" || INVALID_ORG_CHARS.test(raw)) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" || trimmed.includes("\t") ? undefined : trimmed;
}

export function sanitizeLabel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(ANSI_ESCAPE, "")
    .replace(CONTROL_CHARS, "")
    .replace(/\s+/g, " ")
    .trim();
}
