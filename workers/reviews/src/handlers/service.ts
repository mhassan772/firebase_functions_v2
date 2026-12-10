import { requireServiceKey } from "../auth";
import { utcDay } from "../config";
import { Ctx, Reply } from "../context";
import { flaggedReviews, itemsOfUser, prepare, votedReviews } from "../db/queries";
import { reviewerByUid } from "../db/reviewers";
import { recomputeFlagCount, recomputeHelpful, recomputeStats } from "../db/stats";
import { ItemType } from "../ids";
import { logEvent, userTag } from "../log";

/** Statements per batch; each chunk is safe to repeat, so a failed run is finished by a retry. */
const CHUNK = 60;

async function runChunks(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let start = 0; start < statements.length; start += CHUNK) {
    await db.batch(statements.slice(start, start + CHUNK));
  }
}

/**
 * DELETE /service/users/{uid}: removes everything of one user and recomputes what it touched.
 *
 * Order matters for retries: the reviewer row goes last, so a run cut short is found and
 * finished by the next call.
 */
export async function deleteUser(ctx: Ctx): Promise<Reply> {
  await requireServiceKey(ctx.request, ctx.env);
  const uid = decodeURIComponent(ctx.params[0]);
  const db = ctx.db;

  const [reviewer, items, voted, flagged] = await Promise.all([
    reviewerByUid(db, uid),
    prepare(db, itemsOfUser(uid)).all<{ item_id: string; item_type: ItemType; parent_id: string | null }>(),
    prepare(db, votedReviews(uid)).all<{ item_id: string; review_uid: string }>(),
    prepare(db, flaggedReviews(uid)).all<{ item_id: string; review_uid: string }>(),
  ]);

  // Each review goes with the votes and flags on it, and its item's stats, in one batch.
  const reviewStatements = items.results.flatMap((item) => [
    db.prepare("DELETE FROM votes WHERE item_id = ?1 AND review_uid = ?2").bind(item.item_id, uid),
    db.prepare("DELETE FROM flags WHERE item_id = ?1 AND review_uid = ?2").bind(item.item_id, uid),
    db.prepare("DELETE FROM reviews WHERE item_id = ?1 AND uid = ?2").bind(item.item_id, uid),
    recomputeStats(db, { itemId: item.item_id, itemType: item.item_type, parentId: item.parent_id }, ctx.now),
  ]);
  for (let start = 0; start < reviewStatements.length; start += 4 * Math.floor(CHUNK / 4)) {
    await db.batch(reviewStatements.slice(start, start + 4 * Math.floor(CHUNK / 4)));
  }

  const others = <T extends { item_id: string; review_uid: string }>(rows: T[]) => rows.filter((row) => row.review_uid !== uid);
  await runChunks(db, [
    db.prepare("DELETE FROM votes WHERE voter_uid = ?1").bind(uid),
    ...others(voted.results).map((row) => recomputeHelpful(db, row.item_id, row.review_uid)),
    db.prepare("DELETE FROM flags WHERE flagger_uid = ?1").bind(uid),
    ...others(flagged.results).map((row) => recomputeFlagCount(db, row.item_id, row.review_uid)),
  ]);

  const today = utcDay(ctx.now);
  const blocksStatements = [
    db.prepare("DELETE FROM blocks WHERE uid = ?1").bind(uid),
    db.prepare("DELETE FROM daily_counts WHERE day >= ?1 AND uid = ?2").bind(today - 2, uid),
  ];
  if (reviewer) blocksStatements.push(db.prepare("DELETE FROM blocks WHERE reviewer_id = ?1").bind(reviewer.reviewer_id));
  blocksStatements.push(db.prepare("DELETE FROM reviewers WHERE uid = ?1").bind(uid));
  const results = await db.batch(blocksStatements);
  const blocks = results[0].meta.changes + (reviewer ? results[2].meta.changes : 0);

  const deleted = {
    reviews: items.results.length,
    votes: voted.results.length,
    flags: flagged.results.length,
    blocks,
    reviewer: reviewer ? 1 : 0,
  };
  logEvent("service.userDeleted", { user: await userTag(uid), ...deleted });
  return { body: { deleted } };
}

/** The daily cron: drops counter rows no limit or burst check reads any more. */
export async function cleanup(db: D1Database, now: number, baselineDays: number): Promise<void> {
  const today = utcDay(now);
  const results = await db.batch([
    db.prepare("DELETE FROM daily_counts WHERE day < ?1").bind(today - 1),
    db.prepare("DELETE FROM item_day_counts WHERE day < ?1").bind(today - baselineDays - 1),
  ]);
  logEvent("cleanup.done", { dailyCounts: results[0].meta.changes, itemDayCounts: results[1].meta.changes });
}
