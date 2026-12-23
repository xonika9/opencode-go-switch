const INVALID_KEY_CHARS = /[\x00-\x1f\x7f]|[^\x00-\xff]/;

const ANSI_ESCAPE =
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])|\x9b[0-?]*[ -/]*[@-~]/g;

const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function normalizeKey(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "" || INVALID_KEY_CHARS.test(trimmed)) return undefined;
  return trimmed;
}

export function sanitizeLabel(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE, "")
    .replace(CONTROL_CHARS, "")
    .replace(/\s+/g, " ")
    .trim();
}
