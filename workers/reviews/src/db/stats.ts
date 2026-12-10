import { ItemType } from "../ids";

/**
 * Which reviews count in the stars: not removed or deleted (a tombstone), not left out by a burst pause, and not by a
 * banned reviewer (API.md, decision 2). Assumes `r` is reviews and `v` is reviewers.
 */
const COUNTS = "r.counted = 1 AND r.status NOT IN ('removed', 'deleted') AND COALESCE(v.banned, 0) = 0";
/** Which reviews are shown as comments. */
const SHOWN = "r.status = 'published' AND r.comment IS NOT NULL AND COALESCE(v.banned, 0) = 0";

/**
 * Recomputes one item's stats from `reviews`, in SQL, so it can run in the same batch as the
 * write that changed them and the numbers cannot drift.
 */
export function recomputeStats(
  db: D1Database,
  item: { itemId: string; itemType: ItemType; parentId: string | null },
  now: number
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO item_stats (item_id, item_type, parent_id, stars_1, stars_2, stars_3, stars_4, stars_5,
         narration_sum, narration_count, comment_count, last_comment_at, updated_at)
       SELECT ?1, ?2, ?3,
         COALESCE(SUM(CASE WHEN ${COUNTS} AND r.rating = 1 THEN 1 ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN ${COUNTS} AND r.rating = 2 THEN 1 ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN ${COUNTS} AND r.rating = 3 THEN 1 ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN ${COUNTS} AND r.rating = 4 THEN 1 ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN ${COUNTS} AND r.rating = 5 THEN 1 ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN ${COUNTS} AND r.narration_rating IS NOT NULL THEN r.narration_rating ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN ${COUNTS} AND r.narration_rating IS NOT NULL THEN 1 ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN ${SHOWN} THEN 1 ELSE 0 END), 0),
         MAX(CASE WHEN ${SHOWN} THEN r.published_at END),
         ?4
       FROM reviews r LEFT JOIN reviewers v ON v.uid = r.uid
       WHERE r.item_id = ?1
       ON CONFLICT (item_id) DO UPDATE SET
         stars_1 = excluded.stars_1, stars_2 = excluded.stars_2, stars_3 = excluded.stars_3,
         stars_4 = excluded.stars_4, stars_5 = excluded.stars_5,
         narration_sum = excluded.narration_sum, narration_count = excluded.narration_count,
         comment_count = excluded.comment_count, last_comment_at = excluded.last_comment_at,
         updated_at = excluded.updated_at`
    )
    .bind(item.itemId, item.itemType, item.parentId, now);
}

export interface StatsRow {
  item_id: string;
  item_type: ItemType;
  parent_id: string | null;
  stars_1: number;
  stars_2: number;
  stars_3: number;
  stars_4: number;
  stars_5: number;
  narration_sum: number;
  narration_count: number;
  comment_count: number;
  last_comment_at: number | null;
}

export function selectStats(db: D1Database, itemId: string): D1PreparedStatement {
  return db.prepare("SELECT * FROM item_stats WHERE item_id = ?1").bind(itemId);
}

export interface StatsView {
  stars: number[];
  ratingCount: number;
  average: number | null;
  narration?: { average: number | null; count: number };
  commentCount: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The Stats shape of API.md; zeros when the item has no row yet. */
export function statsView(row: StatsRow | null | undefined, type: ItemType, minRatingsForAverage: number): StatsView {
  const stars = row ? [row.stars_1, row.stars_2, row.stars_3, row.stars_4, row.stars_5] : [0, 0, 0, 0, 0];
  const ratingCount = stars.reduce((sum, count) => sum + count, 0);
  const total = stars.reduce((sum, count, index) => sum + count * (index + 1), 0);
  const view: StatsView = {
    stars,
    ratingCount,
    average: ratingCount > 0 && ratingCount >= minRatingsForAverage ? round2(total / ratingCount) : null,
    commentCount: row?.comment_count ?? 0,
  };
  if (type === "book") {
    const count = row?.narration_count ?? 0;
    view.narration = {
      average: count > 0 && count >= minRatingsForAverage ? round2(row!.narration_sum / count) : null,
      count,
    };
  }
  return view;
}

/** Sets a review's helpful count from its votes. */
export function recomputeHelpful(db: D1Database, itemId: string, reviewUid: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE reviews SET helpful_count =
         (SELECT COUNT(*) FROM votes WHERE item_id = ?1 AND review_uid = ?2)
       WHERE item_id = ?1 AND uid = ?2`
    )
    .bind(itemId, reviewUid);
}

/** Sets a review's flag count: counted flags no admin has decided yet. */
export function recomputeFlagCount(db: D1Database, itemId: string, reviewUid: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE reviews SET flag_count =
         (SELECT COUNT(*) FROM flags WHERE item_id = ?1 AND review_uid = ?2 AND counted = 1 AND outcome IS NULL)
       WHERE item_id = ?1 AND uid = ?2`
    )
    .bind(itemId, reviewUid);
}
