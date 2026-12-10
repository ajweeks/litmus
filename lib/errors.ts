// Which error messages reach the user. A message written for them (a provider's own error, a
// check that couldn't reach a verdict, a bad request) is shown as it is. Anything else, such as a
// database error or a bug, can name files, queries or internals, so it is logged here and the
// user sees a generic message instead.

/** An error whose message is written for the user and safe to show them. */
export class UserError extends Error {}

export const INTERNAL_ERROR = "Something went wrong on the server. Try again, and report it if it keeps happening.";

/** `err`'s message if it was written for the user; otherwise log it and return a generic one. */
export function publicMessage(err: unknown): string {
  if (err instanceof UserError) return err.message;
  if (err instanceof Error && err.name === "TimeoutError") return "The request timed out. Try again.";
  if (err instanceof Error && err.name === "AbortError") return "The request was cancelled.";
  console.error("unexpected error:", err);
  return INTERNAL_ERROR;
}
