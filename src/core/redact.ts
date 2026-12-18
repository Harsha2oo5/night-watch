// Removes secrets from text before it reaches a log. Environment variables and
// anything that looks like an API key must never be written to disk.

export const REDACTED = "[REDACTED]";

// Names that mark a `name=value` or `name: value` pair as secret.
const SENSITIVE_NAME = /key|token|secret|passw(?:or)?d|credential|auth/i;

// `\b` keeps the scan linear: a match can only start at the beginning of a word.
const ASSIGNMENT = /\b(\w+)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/g;

interface Rule {
  pattern: RegExp;
  replacement: string;
}

// Token shapes: Bearer headers, Groq (gsk_), Google (AIza), OpenAI-style (sk-),
// SonarQube (sqp_/squ_/sqa_) and GitHub (ghp_ and friends).
const TOKEN_RULES: readonly Rule[] = [
  { pattern: /\bBearer\s+[\w.~+/=-]{8,}/gi, replacement: `Bearer ${REDACTED}` },
  { pattern: /\bgsk_\w{16,}/g, replacement: REDACTED },
  { pattern: /\bAIza[\w-]{20,}/g, replacement: REDACTED },
  { pattern: /\bsk-[\w-]{16,}/g, replacement: REDACTED },
  { pattern: /\bsq[pua]_\w{20,}/g, replacement: REDACTED },
  { pattern: /\bgh[pousr]_\w{30,}/g, replacement: REDACTED },
];

/** Returns `text` with every secret-looking value replaced by `[REDACTED]`. */
export function redact(text: string): string {
  let result = text;
  for (const { pattern, replacement } of TOKEN_RULES) {
    result = result.replaceAll(pattern, replacement);
  }
  return result.replaceAll(ASSIGNMENT, (match, name: string, separator: string) =>
    SENSITIVE_NAME.test(name) ? `${name}${separator}${REDACTED}` : match,
  );
}
