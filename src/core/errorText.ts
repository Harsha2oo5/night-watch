// Short, safe text for a provider error. Providers send their whole error body (Groq's includes
// the organization id and the plan limits): a log line keeps the status, the start of the message
// and the "Please try again in ..." hint, redacted, and drops the rest.
import { redact } from "./redact.js";

export const MAX_ERROR_LENGTH = 200;

// Both patterns are linear: each starts at a fixed word and reads a bounded token.
const ORG_ID = /\borg_\w+/g;
const RETRY_HINT = /\bplease (?:try again|retry) in\s+(?:\d+m)?\d+(?:\.\d+)?(?:ms|s)\b/i;

/** `message` on one line, redacted and without organization ids, cut to about `max` characters; the retry hint is kept. */
export function shortError(message: string, max: number = MAX_ERROR_LENGTH): string {
  const clean = redact(message).replaceAll(/\s+/g, " ").trim().replaceAll(ORG_ID, "[org id]");
  if (clean.length <= max) {
    return clean;
  }
  const head = `${clean.slice(0, max - 1).trimEnd()}…`;
  const hint = RETRY_HINT.exec(clean);
  if (hint === null || hint.index + hint[0].length <= max - 1) {
    return head;
  }
  return `${clean.slice(0, Math.max(0, max - hint[0].length - 3)).trimEnd()}… ${hint[0]}`;
}
