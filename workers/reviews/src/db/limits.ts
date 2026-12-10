import { DAY_MS, utcDay } from "../config";
import { ApiError } from "../http";

export type LimitKind = "comment" | "vote" | "flag";

/**
 * Refuses with daily_limit when [uid] has used [limit] of [kind] today (UTC).
 *
 * The check and the increment are separate statements, so two requests at the same moment can
 * both pass at the last unit; the limit is a brake, not an exact count.
 */
export async function checkDailyLimit(db: D1Database, uid: string, kind: LimitKind, limit: number, now: number): Promise<void> {
  const day = utcDay(now);
  const row = await db
    .prepare("SELECT count FROM daily_counts WHERE day = ?1 AND uid = ?2 AND kind = ?3")
    .bind(day, uid, kind)
    .first<{ count: number }>();
  if ((row?.count ?? 0) >= limit) {
    throw new ApiError("daily_limit", `Daily ${kind} limit reached.`, { kind, limit, resetsAt: (day + 1) * DAY_MS });
  }
}

export function countDaily(db: D1Database, uid: string, kind: LimitKind, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO daily_counts (day, uid, kind, count) VALUES (?1, ?2, ?3, 1)
       ON CONFLICT (day, uid, kind) DO UPDATE SET count = count + 1`
    )
    .bind(utcDay(now), uid, kind);
}
