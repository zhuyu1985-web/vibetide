/**
 * Postgres SQLSTATE error code helpers, so callers can branch on specific
 * conditions (unique violation, foreign key violation, …) without parsing
 * message strings.
 *
 * drizzle-orm 0.44+ wraps every failed query in a `DrizzleQueryError`; the
 * `postgres-js` error carrying the SQLSTATE is on its `.cause`, not on the
 * thrown error itself.
 *
 * Reference: https://www.postgresql.org/docs/current/errcodes-appendix.html
 */
export const PG_UNIQUE_VIOLATION = "23505";

export function isUniqueViolation(err: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = err; typeof current === "object" && current !== null; ) {
    if (seen.has(current)) return false;
    seen.add(current);
    if ("code" in current && current.code === PG_UNIQUE_VIOLATION) return true;
    current = "cause" in current ? current.cause : null;
  }
  return false;
}
