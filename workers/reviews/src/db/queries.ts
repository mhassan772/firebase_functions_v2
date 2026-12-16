import { REVIEW_COLUMNS, REVIEW_FROM } from "./rows";

/**
 * Every list query, as SQL plus parameters, so test/queryPlans.test.ts can run EXPLAIN QUERY
 * PLAN on each and fail on a full scan. D1 bills rows scanned.
 */
export interface Query {
  sql: string;
  params: (string | number | null)[];
}

export function prepare(db: D1Database, query: Query): D1PreparedStatement {
  return db.prepare(query.sql).bind(...query.params);
}

export type CommentSort = "newest" | "helpful" | "stars_high" | "stars_low";

export const COMMENT_SORTS: readonly CommentSort[] = ["newest", "helpful", "stars_high", "stars_low"];

/**
 * Each comment sort, in ORDER BY order: an optional first key, then published_at and rowid, all in
 * one direction so one index (migrations: reviews_item_status_*, reviews_parent_status_*) serves
 * the order read forwards or backwards.
 */
const SORTS: Record<CommentSort, { first: string | null; descending: boolean }> = {
  newest: { first: null, descending: true },
  helpful: { first: "r.helpful_count", descending: true },
  stars_high: { first: "r.rating", descending: true },
  stars_low: { first: "r.rating", descending: false },
};

function orderOf(sort: CommentSort, rowId = "r.rowid"): string {
  const { first, descending } = SORTS[sort];
  const direction = descending ? "DESC" : "ASC";
  return [first, "r.published_at", rowId]
    .filter((key): key is string => key !== null)
    .map((key) => `${key} ${direction}`)
    .join(", ");
}

/** How many numbers a cursor of [sort] holds. */
export function sortKeyLength(sort: CommentSort): number {
  return SORTS[sort].first ? 3 : 2;
}

/** The cursor key of a row under [sort]. */
export function sortKeyOf(sort: CommentSort, row: { helpful_count: number; rating: number; published_at: number | null; row_id: number }): number[] {
  const tail = [row.published_at ?? 0, row.row_id];
  if (sort === "helpful") return [row.helpful_count, ...tail];
  if (sort === "stars_high" || sort === "stars_low") return [row.rating, ...tail];
  return tail;
}

/**
 * One page of published comments on an item; with [includeEpisodes], also on its episodes.
 * Keyset paging: rows strictly after [after] in the sort order. A merged podcast page reads at
 * most `limit` rows from the podcast's own reviews and `limit` from its episodes', each in index
 * order, and sorts only those; the result is the same as sorting everything.
 */
export function commentPage(options: {
  itemId: string;
  includeEpisodes: boolean;
  sort: CommentSort;
  stars: number | null;
  after: number[] | null;
  limit: number;
}): Query {
  const sort = SORTS[options.sort];
  const op = sort.descending ? "<" : ">";
  const params: (string | number | null)[] = [];
  const conditions = ["r.status = 'published'", "r.comment IS NOT NULL", "v.banned = 0"];
  if (options.stars !== null) {
    conditions.push("r.rating = ?");
    params.push(options.stars);
  }
  if (options.after) {
    const [a, b, c] = options.after;
    const tail = `(r.published_at ${op} ? OR (r.published_at = ? AND r.rowid ${op} ?))`;
    if (sort.first) {
      conditions.push(`(${sort.first} ${op} ? OR (${sort.first} = ? AND ${tail}))`);
      params.push(a, a, b, b, c);
    } else {
      conditions.push(tail);
      params.push(a, a, b);
    }
  }
  const where = conditions.join(" AND ");
  const columns = `${REVIEW_COLUMNS}, p.reviews_off AS parent_reviews_off`;
  const from = `${REVIEW_FROM} LEFT JOIN items p ON p.item_id = r.parent_id`;
  const order = orderOf(options.sort);
  if (!options.includeEpisodes) {
    return {
      sql: `SELECT ${columns} FROM ${from} WHERE r.item_id = ? AND ${where} ORDER BY ${order} LIMIT ?`,
      params: [options.itemId, ...params, options.limit],
    };
  }
  // Two index walks, each stopped at LIMIT, rather than an OR the planner may scan for; only
  // their 2 x limit rows are sorted together.
  return {
    sql: `SELECT * FROM (
        SELECT * FROM (SELECT ${columns} FROM ${from} WHERE r.item_id = ? AND ${where} ORDER BY ${order} LIMIT ?)
        UNION ALL
        SELECT * FROM (SELECT ${columns} FROM ${from} WHERE r.parent_id = ? AND ${where} ORDER BY ${order} LIMIT ?)
      ) r ORDER BY ${orderOf(options.sort, "r.row_id")} LIMIT ?`,
    params: [options.itemId, ...params, options.limit, options.itemId, ...params, options.limit, options.limit],
  };
}

/** Stats of a podcast's episodes that have counted ratings, most ratings first. */
export function episodeStats(podcastId: string, limit: number): Query {
  const total = "(s.stars_1 + s.stars_2 + s.stars_3 + s.stars_4 + s.stars_5)";
  return {
    sql: `SELECT s.*, i.title, i.image FROM item_stats s LEFT JOIN items i ON i.item_id = s.item_id
          WHERE s.parent_id = ? AND s.item_type = 'episode' AND ${total} > 0
          ORDER BY ${total} DESC, s.item_id ASC LIMIT ?`,
    params: [podcastId, limit],
  };
}

/** Most podcasts GET /v1/summary returns: podcasts come from an open catalogue, books do not. */
export const SUMMARY_PODCAST_CAP = 2000;

const RATING_TOTAL = "(s.stars_1 + s.stars_2 + s.stars_3 + s.stars_4 + s.stars_5)";

/**
 * Star counts for GET /v1/summary: every rated book, and the SUMMARY_PODCAST_CAP podcasts with
 * the most counted ratings (ties: most recently updated), read in the order of item_stats_rank.
 */
export function summaryRows(): Query {
  const columns = "s.item_id, s.stars_1, s.stars_2, s.stars_3, s.stars_4, s.stars_5, i.category_id, i.reviews_off";
  return {
    sql: `SELECT ${columns} FROM item_stats s LEFT JOIN items i ON i.item_id = s.item_id
          WHERE s.item_type = 'book' AND ${RATING_TOTAL} > 0
          UNION ALL
          SELECT * FROM (SELECT ${columns} FROM item_stats s LEFT JOIN items i ON i.item_id = s.item_id
            WHERE s.item_type = 'podcast' AND ${RATING_TOTAL} > 0 AND COALESCE(i.reviews_off, 0) = 0
            ORDER BY ${RATING_TOTAL} DESC, s.updated_at DESC LIMIT ?)`,
    params: [SUMMARY_PODCAST_CAP],
  };
}

/**
 * Items by their newest published comment, each with that comment, for GET /v1/latest; [limit]
 * counts items, not rows. The items come from item_stats; a row whose comment no longer matches
 * has null review fields, and an item whose two newest comments share a time has a row for each.
 * `has_other` is 1 when the item has a published comment besides its newest: for a podcast this
 * includes its episodes' comments, except episodes with reviews off, as on the podcast's own page.
 */
export function latestPage(options: { types: string[] | null; after: [number, string] | null; limit: number }): Query {
  const params: (string | number)[] = [];
  const conditions = ["last_comment_at IS NOT NULL"];
  if (options.types) {
    // `+` keeps the planner on the newest-comment index: walking it newest first and skipping
    // other types stops at LIMIT, where the type index would read every rated item of the type.
    conditions.push(`+item_type IN (${options.types.map(() => "?").join(", ")})`);
    params.push(...options.types);
  }
  if (options.after) {
    // The range on last_comment_at alone lets the index walk stop at LIMIT; written as an OR, the
    // planner reads and sorts every older item. Every batch after a page's first has a cursor.
    conditions.push("last_comment_at <= ? AND (last_comment_at < ? OR item_id < ?)");
    params.push(options.after[0], options.after[0], options.after[1]);
  }
  params.push(options.limit);
  // The episode check runs only for a podcast whose own count does not already answer it, and
  // stops at the first episode with a comment.
  const hasOther = `CASE WHEN s.scount > 1 THEN 1 WHEN s.stype <> 'podcast' THEN 0
            ELSE EXISTS (SELECT 1 FROM item_stats es LEFT JOIN items ei ON ei.item_id = es.item_id
              WHERE es.parent_id = s.sid AND es.comment_count > 0 AND COALESCE(ei.reviews_off, 0) = 0) END`;
  return {
    sql: `SELECT s.sid, s.sat, ${hasOther} AS has_other, ${REVIEW_COLUMNS}, p.reviews_off AS parent_reviews_off,
            i.category_id AS item_category_id
          FROM (SELECT item_id AS sid, last_comment_at AS sat, item_type AS stype, comment_count AS scount FROM item_stats
                WHERE ${conditions.join(" AND ")}
                ORDER BY last_comment_at DESC, item_id DESC LIMIT ?) s
          LEFT JOIN reviews r ON r.item_id = s.sid AND r.status = 'published' AND r.published_at = s.sat
            AND r.comment IS NOT NULL
          LEFT JOIN reviewers v ON v.uid = r.uid AND v.banned = 0
          LEFT JOIN items i ON i.item_id = s.sid
          LEFT JOIN items p ON p.item_id = i.parent_id
          ORDER BY s.sat DESC, s.sid DESC, r.rowid ASC`,
    params,
  };
}

/** Caps on the lists of GET /v1/me (API.md). */
export const ME_REVIEWS_CAP = 2000;
export const ME_VOTES_CAP = 2000;
export const ME_BLOCKS_CAP = 1000;

/** One user's most recent reviews, with their items, for GET /v1/me; tombstones left out. */
export function reviewsOfUser(uid: string): Query {
  return {
    sql: `SELECT ${REVIEW_COLUMNS} FROM ${REVIEW_FROM} WHERE r.uid = ? AND r.status <> 'deleted'
          ORDER BY r.updated_at DESC LIMIT ?`,
    params: [uid, ME_REVIEWS_CAP],
  };
}

/** One user's most recent helpful votes on comments still published, as reviewer ids. */
export function votesOfUser(uid: string): Query {
  return {
    sql: `SELECT t.item_id, v.reviewer_id FROM votes t
          JOIN reviews r ON r.item_id = t.item_id AND r.uid = t.review_uid
            AND r.status = 'published' AND r.comment IS NOT NULL
          JOIN reviewers v ON v.uid = t.review_uid
          WHERE t.voter_uid = ? ORDER BY t.created_at DESC LIMIT ?`,
    params: [uid, ME_VOTES_CAP],
  };
}

/** One user's most recent blocks, each with the blocked reviewer's name columns (null when the row is gone). */
export function blocksOfUser(uid: string): Query {
  return {
    sql: `SELECT b.reviewer_id, v.name, v.name_status FROM blocks b LEFT JOIN reviewers v ON v.reviewer_id = b.reviewer_id
          WHERE b.uid = ? ORDER BY b.created_at DESC LIMIT ?`,
    params: [uid, ME_BLOCKS_CAP],
  };
}

/** Whether a user has a published comment now: decides hold mode `first`. */
export function hasPublishedComment(uid: string): Query {
  return {
    sql: "SELECT 1 AS known FROM reviews WHERE uid = ? AND status = 'published' AND comment IS NOT NULL LIMIT 1",
    params: [uid],
  };
}

/** New ratings on an item per day from [fromDay] on, for the burst pause. */
export function itemDayCounts(itemId: string, fromDay: number): Query {
  return {
    sql: "SELECT day, ratings FROM item_day_counts WHERE item_id = ? AND day >= ?",
    params: [itemId, fromDay],
  };
}

export type QueueTab = "held" | "hidden" | "recent";

/** Admin queue of comments: held and hidden oldest first, recent newest first. */
export function queuePage(tab: QueueTab, after: number[] | null, limit: number): Query {
  const params: (string | number)[] = [];
  let sql: string;
  if (tab === "recent") {
    const keyset = after ? " AND (r.published_at < ? OR (r.published_at = ? AND r.rowid < ?))" : "";
    if (after) params.push(after[0], after[0], after[1]);
    sql = `SELECT ${REVIEW_COLUMNS} FROM ${REVIEW_FROM}
           WHERE r.status = 'published' AND r.comment IS NOT NULL${keyset}
           ORDER BY r.published_at DESC, r.rowid DESC LIMIT ?`;
  } else {
    const keyset = after ? " AND (r.updated_at > ? OR (r.updated_at = ? AND r.rowid > ?))" : "";
    params.push(tab);
    if (after) params.push(after[0], after[0], after[1]);
    sql = `SELECT ${REVIEW_COLUMNS} FROM ${REVIEW_FROM}
           WHERE r.status = ? AND r.comment IS NOT NULL${keyset}
           ORDER BY r.updated_at ASC, r.rowid ASC LIMIT ?`;
  }
  params.push(limit);
  return { sql, params };
}

/** Undecided flags on the reviews of the given items, for the flag reasons of a page. */
export function openFlagsOfItems(itemIds: string[]): Query {
  return {
    sql: `SELECT item_id, review_uid, reason, COUNT(*) AS n FROM flags
          WHERE item_id IN (${itemIds.map(() => "?").join(", ")}) AND outcome IS NULL
          GROUP BY item_id, review_uid, reason`,
    params: itemIds,
  };
}

/** Reviewers with a held name, oldest request first. */
export function heldNamesPage(after: number[] | null, limit: number): Query {
  const keyset = after ? " AND (name_changed_at > ? OR (name_changed_at = ? AND rowid > ?))" : "";
  return {
    sql: `SELECT rowid AS row_id, *, (SELECT COUNT(*) FROM reviews r WHERE r.uid = reviewers.uid AND r.status <> 'deleted') AS review_count
          FROM reviewers WHERE name_status = 'held'${keyset}
          ORDER BY name_changed_at ASC, rowid ASC LIMIT ?`,
    params: after ? [after[0], after[0], after[1], limit] : [limit],
  };
}

/** Banned reviewers, newest ban first. */
export function bannedPage(after: number[] | null, limit: number): Query {
  const keyset = after ? " AND (banned_at < ? OR (banned_at = ? AND rowid < ?))" : "";
  return {
    sql: `SELECT rowid AS row_id, *, (SELECT COUNT(*) FROM reviews r WHERE r.uid = reviewers.uid AND r.status <> 'deleted') AS review_count
          FROM reviewers WHERE banned = 1${keyset}
          ORDER BY banned_at DESC, rowid DESC LIMIT ?`,
    params: after ? [after[0], after[0], after[1], limit] : [limit],
  };
}

/** Items under a burst pause, oldest pause first, with what waits on each. */
export function burstsPage(after: [number, string] | null, limit: number): Query {
  const keyset = after ? " AND (i.burst_paused_at > ? OR (i.burst_paused_at = ? AND i.item_id > ?))" : "";
  return {
    sql: `SELECT i.*,
            (SELECT COUNT(*) FROM reviews r WHERE r.item_id = i.item_id AND r.counted = 0
               AND r.status != 'deleted') AS uncounted,
            (SELECT COUNT(*) FROM reviews r WHERE r.item_id = i.item_id AND r.status = 'held'
               AND r.hold_reason = 'burst') AS held_comments
          FROM items i WHERE i.burst_paused_at IS NOT NULL${keyset}
          ORDER BY i.burst_paused_at ASC, i.item_id ASC LIMIT ?`,
    params: after ? [after[0], after[0], after[1], limit] : [limit],
  };
}

export function queueCounts(): Query {
  return {
    sql: `SELECT
            (SELECT COUNT(*) FROM reviews WHERE status = 'held') AS held,
            (SELECT COUNT(*) FROM reviews WHERE status = 'hidden') AS hidden,
            (SELECT COUNT(*) FROM reviewers WHERE name_status = 'held') AS names,
            (SELECT COUNT(*) FROM items WHERE burst_paused_at IS NOT NULL) AS bursts`,
    params: [],
  };
}

/** One reviewer's reviews for the portal, newest first. */
export function reviewsOfReviewer(uid: string, limit: number): Query {
  return {
    sql: `SELECT ${REVIEW_COLUMNS} FROM ${REVIEW_FROM} WHERE r.uid = ? AND r.status <> 'deleted'
          ORDER BY r.updated_at DESC LIMIT ?`,
    params: [uid, limit],
  };
}

export function reviewCountOf(uid: string): Query {
  return { sql: "SELECT COUNT(*) AS n FROM reviews WHERE uid = ? AND status <> 'deleted'", params: [uid] };
}

/** The distinct items a user reviewed, for recomputing their stats. */
export function itemsOfUser(uid: string): Query {
  return { sql: "SELECT DISTINCT item_id, item_type, parent_id FROM reviews WHERE uid = ?", params: [uid] };
}

/** The reviews a user's votes point at. */
export function votedReviews(uid: string): Query {
  return { sql: "SELECT item_id, review_uid FROM votes WHERE voter_uid = ?", params: [uid] };
}

/** The reviews a user's flags point at. */
export function flaggedReviews(uid: string): Query {
  return { sql: "SELECT item_id, review_uid FROM flags WHERE flagger_uid = ?", params: [uid] };
}

/** One review with its reviewer and item. */
export function reviewByKey(itemId: string, uid: string): Query {
  return { sql: `SELECT ${REVIEW_COLUMNS} FROM ${REVIEW_FROM} WHERE r.item_id = ? AND r.uid = ?`, params: [itemId, uid] };
}
