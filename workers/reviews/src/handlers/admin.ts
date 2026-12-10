import { requireAdmin } from "../auth";
import { adminConfig } from "../config";
import { Ctx, Reply } from "../context";
import { decodeCursor, encodeCursor, readLimit } from "../cursor";
import {
  bannedPage,
  burstsPage,
  heldNamesPage,
  itemsOfUser,
  openFlagsOfItems,
  prepare,
  queueCounts,
  queuePage,
  QueueTab,
  reviewByKey,
  reviewCountOf,
  reviewsOfReviewer,
} from "../db/queries";
import { adminLog, itemById, reviewerByPublicId, selectReviewer } from "../db/reviewers";
import { ItemRow, ReviewerRow, ReviewJoinRow } from "../db/rows";
import { isHoldMode, readSettings, Settings, settingStatements } from "../db/settings";
import { recomputeFlagCount, recomputeStats, selectStats, StatsRow, statsView } from "../db/stats";
import { listWords, resetWordCache } from "../db/words";
import { ApiError, readJsonObject } from "../http";
import { checkItem, decodeSegment, ItemType, readItemType, readParentId } from "../ids";
import { logEvent } from "../log";
import { MAX_WORD_CHARS, storedWord } from "../text";
import { adminItemView, adminReviewerView, moderationView } from "../views";

const REMOVE_REASONS = ["abuse", "spam", "off_topic", "personal_info", "other"];
const MAX_WORD_CHANGES = 500;
const MAX_OFF_CATEGORIES = 200;
/** Statements per batch when one action touches many items. */
const BATCH_CHUNK = 50;

/** Flag reasons of undecided flags for each review on a page, keyed `itemId\nuid`. */
async function flagReasonsFor(ctx: Ctx, rows: ReviewJoinRow[]): Promise<Map<string, Record<string, number>>> {
  const byReview = new Map<string, Record<string, number>>();
  const itemIds = [...new Set(rows.map((row) => row.item_id))];
  for (let start = 0; start < itemIds.length; start += 90) {
    const { results } = await prepare(ctx.db, openFlagsOfItems(itemIds.slice(start, start + 90))).all<{
      item_id: string;
      review_uid: string;
      reason: string;
      n: number;
    }>();
    for (const row of results) {
      const key = `${row.item_id}\n${row.review_uid}`;
      const reasons = byReview.get(key) ?? {};
      reasons[row.reason] = row.n;
      byReview.set(key, reasons);
    }
  }
  return byReview;
}

async function moderationViews(ctx: Ctx, rows: ReviewJoinRow[]): Promise<Record<string, unknown>[]> {
  const reasons = await flagReasonsFor(ctx, rows);
  return rows.map((row) => moderationView(row, reasons.get(`${row.item_id}\n${row.uid}`) ?? {}));
}

async function counts(ctx: Ctx): Promise<Record<string, number>> {
  const row = await prepare(ctx.db, queueCounts()).first<Record<string, number>>();
  return { held: row?.held ?? 0, hidden: row?.hidden ?? 0, names: row?.names ?? 0, bursts: row?.bursts ?? 0 };
}

/** GET /admin/counts: the menu badge. */
export async function getCounts(ctx: Ctx): Promise<Reply> {
  await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  return { body: await counts(ctx) };
}

/** GET /admin/queue?tab=…: one page of a moderation list. */
export async function getQueue(ctx: Ctx): Promise<Reply> {
  await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  const tab = ctx.url.searchParams.get("tab");
  const limit = readLimit(ctx.url, 50, 100);
  const cursor = ctx.url.searchParams.get("cursor");
  const list = `queue:${tab}`;
  let items: Record<string, unknown>[];
  let nextCursor: string | null = null;

  if (tab === "held" || tab === "hidden" || tab === "recent") {
    const after = cursor ? (decodeCursor(cursor, list, ["number", "number"]) as number[]) : null;
    const { results } = await prepare(ctx.db, queuePage(tab as QueueTab, after, limit + 1)).all<ReviewJoinRow>();
    const rows = results.slice(0, limit);
    items = await moderationViews(ctx, rows);
    if (results.length > limit) {
      const last = rows[rows.length - 1];
      nextCursor = encodeCursor(list, [tab === "recent" ? (last.published_at ?? 0) : last.updated_at, last.row_id]);
    }
  } else if (tab === "names" || tab === "banned") {
    const after = cursor ? (decodeCursor(cursor, list, ["number", "number"]) as number[]) : null;
    const query = tab === "names" ? heldNamesPage(after, limit + 1) : bannedPage(after, limit + 1);
    const { results } = await prepare(ctx.db, query).all<ReviewerRow & { row_id: number; review_count: number }>();
    const rows = results.slice(0, limit);
    items = rows.map((row) => adminReviewerView(row, row.review_count));
    if (results.length > limit) {
      const last = rows[rows.length - 1];
      nextCursor = encodeCursor(list, [(tab === "names" ? last.name_changed_at : last.banned_at) ?? 0, last.row_id]);
    }
  } else if (tab === "bursts") {
    const after = cursor ? (decodeCursor(cursor, list, ["number", "string"]) as [number, string]) : null;
    const { results } = await prepare(ctx.db, burstsPage(after, limit + 1)).all<
      ItemRow & { uncounted: number; held_comments: number }
    >();
    const rows = results.slice(0, limit);
    items = rows.map((row) => ({
      itemId: row.item_id,
      itemType: row.item_type,
      parentId: row.parent_id,
      title: row.title,
      image: row.image,
      pausedAt: row.burst_paused_at,
      uncountedRatings: row.uncounted,
      heldComments: row.held_comments,
    }));
    if (results.length > limit) {
      const last = rows[rows.length - 1];
      nextCursor = encodeCursor(list, [last.burst_paused_at ?? 0, last.item_id]);
    }
  } else {
    throw new ApiError("invalid_request", "tab must be held, hidden, names, recent, bursts or banned.", { field: "tab" });
  }
  return { body: { tab, items, nextCursor, counts: await counts(ctx) } };
}

/** GET /admin/reviewers/{reviewerId}: the reviewer and their latest 100 reviews. */
export async function getReviewer(ctx: Ctx): Promise<Reply> {
  await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  const reviewer = await reviewerByPublicId(ctx.db, ctx.params[0]);
  if (!reviewer) throw new ApiError("not_found", "No such reviewer.");
  const [count, reviews] = await Promise.all([
    prepare(ctx.db, reviewCountOf(reviewer.uid)).first<{ n: number }>(),
    prepare(ctx.db, reviewsOfReviewer(reviewer.uid, 100)).all<ReviewJoinRow>(),
  ]);
  return {
    body: { reviewer: adminReviewerView(reviewer, count?.n ?? 0), reviews: await moderationViews(ctx, reviews.results) },
  };
}

/** POST /admin/reviews/{itemId}/{reviewerId}: publish, remove or restore one review. */
export async function postReviewAction(ctx: Ctx): Promise<Reply> {
  const admin = await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  const itemId = decodeSegment(ctx.params[0]);
  const body = await readJsonObject(ctx.request);
  const action = body.action;
  if (action !== "publish" && action !== "remove" && action !== "restore") {
    throw new ApiError("invalid_request", "action must be publish, remove or restore.", { field: "action" });
  }
  const reason = body.reason ?? null;
  if (action === "remove" && reason !== null && !REMOVE_REASONS.includes(reason as string)) {
    throw new ApiError("invalid_request", `reason must be one of ${REMOVE_REASONS.join(", ")}.`, { field: "reason" });
  }
  const reviewer = await reviewerByPublicId(ctx.db, ctx.params[1]);
  const review = reviewer ? await prepare(ctx.db, reviewByKey(itemId, reviewer.uid)).first<ReviewJoinRow>() : null;
  // A tombstone (the writer deleted a moderated review) is internal: to admins it does not exist.
  if (!reviewer || !review || review.status === "deleted") throw new ApiError("not_found", "No such review.");
  const allowed = { publish: ["held"], remove: ["held", "published", "hidden"], restore: ["hidden", "removed", "published"] }[action];
  if (!allowed.includes(review.status)) {
    throw new ApiError("invalid_state", `Cannot ${action} a ${review.status} review.`, { status: review.status });
  }

  const key = [itemId, reviewer.uid] as const;
  const statements: D1PreparedStatement[] = [];
  if (action === "publish") {
    statements.push(
      ctx.db
        .prepare(
          `UPDATE reviews SET status = 'published', hold_reason = NULL, moderated = 0,
             published_at = COALESCE(published_at, ?3)
           WHERE item_id = ?1 AND uid = ?2 AND status = 'held'`
        )
        .bind(...key, ctx.now)
    );
  } else if (action === "remove") {
    statements.push(
      ctx.db
        .prepare(
          `UPDATE reviews SET status = 'removed', hold_reason = NULL, removed_reason = ?3, moderated = 1
           WHERE item_id = ?1 AND uid = ?2 AND status IN ('held', 'published', 'hidden')`
        )
        .bind(...key, reason),
      ctx.db.prepare("UPDATE flags SET outcome = 'upheld' WHERE item_id = ?1 AND review_uid = ?2 AND outcome IS NULL").bind(...key)
    );
  } else {
    statements.push(
      ctx.db
        .prepare(
          `UPDATE reviews SET status = 'published', hold_reason = NULL, removed_reason = NULL, restored_by_admin = 1,
             moderated = 0, published_at = COALESCE(published_at, ?3)
           WHERE item_id = ?1 AND uid = ?2 AND status IN ('hidden', 'removed', 'published')`
        )
        .bind(...key, ctx.now),
      // Each flagger's rejected count goes up before their flags are marked rejected.
      ctx.db
        .prepare(
          `UPDATE reviewers SET rejected_flags = rejected_flags + 1 WHERE uid IN
             (SELECT flagger_uid FROM flags WHERE item_id = ?1 AND review_uid = ?2 AND outcome IS NULL)`
        )
        .bind(...key),
      ctx.db.prepare("UPDATE flags SET outcome = 'rejected' WHERE item_id = ?1 AND review_uid = ?2 AND outcome IS NULL").bind(...key)
    );
  }
  statements.push(
    recomputeFlagCount(ctx.db, ...key),
    recomputeStats(ctx.db, { itemId, itemType: review.item_type, parentId: review.parent_id }, ctx.now),
    adminLog(ctx.db, admin.uid, `review.${action}`, `${itemId}/${reviewer.reviewer_id}`, action === "remove" ? { reason } : undefined, ctx.now),
    prepare(ctx.db, reviewByKey(itemId, reviewer.uid))
  );
  const results = await ctx.db.batch(statements);
  const row = (results[results.length - 1].results as ReviewJoinRow[])[0];
  logEvent("admin.review", { action, from: review.status });
  return { body: { review: (await moderationViews(ctx, [row]))[0] } };
}

/** Stats recompute statements for every item a user reviewed, in chunks of BATCH_CHUNK. */
async function recomputeUserItems(ctx: Ctx, uid: string): Promise<D1PreparedStatement[][]> {
  const { results } = await prepare(ctx.db, itemsOfUser(uid)).all<{ item_id: string; item_type: ItemType; parent_id: string | null }>();
  const statements = results.map((row) =>
    recomputeStats(ctx.db, { itemId: row.item_id, itemType: row.item_type, parentId: row.parent_id }, ctx.now)
  );
  const chunks: D1PreparedStatement[][] = [];
  for (let start = 0; start < statements.length; start += BATCH_CHUNK) chunks.push(statements.slice(start, start + BATCH_CHUNK));
  return chunks;
}

/** POST /admin/reviewers/{reviewerId}: ban, unban, approve or reject a held name. */
export async function postReviewerAction(ctx: Ctx): Promise<Reply> {
  const admin = await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  const body = await readJsonObject(ctx.request);
  const action = body.action;
  if (action !== "ban" && action !== "unban" && action !== "approve_name" && action !== "reject_name") {
    throw new ApiError("invalid_request", "action must be ban, unban, approve_name or reject_name.", { field: "action" });
  }
  const reviewer = await reviewerByPublicId(ctx.db, ctx.params[0]);
  if (!reviewer) throw new ApiError("not_found", "No such reviewer.");
  if ((action === "approve_name" || action === "reject_name") && reviewer.name_status !== "held") {
    throw new ApiError("invalid_state", "The reviewer has no held name.", { status: reviewer.name_status });
  }
  const update = {
    ban: ctx.db.prepare("UPDATE reviewers SET banned = 1, banned_at = ?2 WHERE uid = ?1").bind(reviewer.uid, ctx.now),
    unban: ctx.db.prepare("UPDATE reviewers SET banned = 0, banned_at = NULL WHERE uid = ?1").bind(reviewer.uid),
    approve_name: ctx.db
      .prepare("UPDATE reviewers SET name = pending_name, pending_name = NULL, name_status = 'published' WHERE uid = ?1")
      .bind(reviewer.uid),
    reject_name: ctx.db
      .prepare("UPDATE reviewers SET pending_name = NULL, name_status = 'rejected', name_changed_at = NULL WHERE uid = ?1")
      .bind(reviewer.uid),
  }[action];
  const chunks = action === "ban" || action === "unban" ? await recomputeUserItems(ctx, reviewer.uid) : [];
  // The ban, its log row and the first chunk of stats go together; a user with very many items
  // gets the rest in further batches, each of which is safe to repeat.
  const results = await ctx.db.batch([
    update,
    ...(chunks[0] ?? []),
    adminLog(ctx.db, admin.uid, `reviewer.${action}`, reviewer.reviewer_id, undefined, ctx.now),
    selectReviewer(ctx.db, reviewer.uid),
  ]);
  for (const chunk of chunks.slice(1)) await ctx.db.batch(chunk);
  const row = (results[results.length - 1].results as ReviewerRow[])[0];
  const count = await prepare(ctx.db, reviewCountOf(reviewer.uid)).first<{ n: number }>();
  logEvent("admin.reviewer", { action, items: chunks.reduce((sum, chunk) => sum + chunk.length, 0) });
  return { body: { reviewer: adminReviewerView(row, count?.n ?? 0) } };
}

function settingsView(ctx: Ctx, settings: Settings): Record<string, unknown> {
  return { settings, config: adminConfig(ctx.config) };
}

/** GET /admin/settings. */
export async function getSettings(ctx: Ctx): Promise<Reply> {
  await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  return { body: settingsView(ctx, await readSettings(ctx.db)) };
}

/** PUT /admin/settings: any subset of the switches. */
export async function putSettings(ctx: Ctx): Promise<Reply> {
  const admin = await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  const body = await readJsonObject(ctx.request);
  const changes: Partial<Settings> = {};
  for (const field of ["postingEnabled", "readingEnabled"] as const) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== "boolean") throw new ApiError("invalid_request", `${field} must be a boolean.`, { field });
    changes[field] = body[field] as boolean;
  }
  if (body.holdMode !== undefined) {
    if (!isHoldMode(body.holdMode)) throw new ApiError("invalid_request", "holdMode must be off, first or all.", { field: "holdMode" });
    changes.holdMode = body.holdMode;
  }
  if (body.offCategories !== undefined) {
    const list = body.offCategories;
    if (
      !Array.isArray(list) ||
      list.length > MAX_OFF_CATEGORIES ||
      !list.every((entry) => typeof entry === "string" && entry.length >= 1 && entry.length <= 128)
    ) {
      throw new ApiError("invalid_request", "offCategories must be at most 200 strings of 1–128 characters.", {
        field: "offCategories",
      });
    }
    changes.offCategories = [...new Set(list as string[])];
  }
  const statements = settingStatements(ctx.db, changes);
  if (statements.length > 0) {
    await ctx.db.batch([...statements, adminLog(ctx.db, admin.uid, "settings.update", null, changes, ctx.now)]);
  }
  logEvent("admin.settings", { changed: Object.keys(changes) });
  return { body: settingsView(ctx, await readSettings(ctx.db)) };
}

function wordsView(rows: Awaited<ReturnType<typeof listWords>>): Record<string, unknown> {
  return { words: rows.map((row) => ({ word: row.word, kind: row.kind, addedBy: row.added_by, addedAt: row.added_at })) };
}

/** GET /admin/words. */
export async function getWords(ctx: Ctx): Promise<Reply> {
  await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  return { body: wordsView(await listWords(ctx.db)) };
}

function readWordEntries(value: unknown, field: string): { word: string; kind: "word" | "reserved_name" }[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ApiError("invalid_request", `${field} must be a list.`, { field });
  return value.map((entry) => {
    const record = (entry ?? {}) as { word?: unknown; kind?: unknown };
    if (typeof record.word !== "string" || (record.kind !== "word" && record.kind !== "reserved_name")) {
      throw new ApiError("invalid_request", `Each ${field} entry needs word and kind.`, { field });
    }
    const word = storedWord(record.word);
    if (word === null) {
      throw new ApiError("invalid_request", `A word must be 1–${MAX_WORD_CHARS} characters after cleaning.`, { field });
    }
    return { word, kind: record.kind };
  });
}

/** PUT /admin/words: adds and removes entries, stored cleaned. */
export async function putWords(ctx: Ctx): Promise<Reply> {
  const admin = await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  const body = await readJsonObject(ctx.request);
  const add = readWordEntries(body.add, "add");
  const remove = readWordEntries(body.remove, "remove");
  if (add.length + remove.length > MAX_WORD_CHANGES) {
    throw new ApiError("invalid_request", `At most ${MAX_WORD_CHANGES} entries per request.`, { field: "add" });
  }
  const statements = [
    ...remove.map((entry) => ctx.db.prepare("DELETE FROM words WHERE word = ?1 AND kind = ?2").bind(entry.word, entry.kind)),
    ...add.map((entry) =>
      ctx.db
        .prepare("INSERT OR IGNORE INTO words (word, kind, added_by, added_at) VALUES (?1, ?2, ?3, ?4)")
        .bind(entry.word, entry.kind, admin.uid, ctx.now)
    ),
  ];
  if (statements.length > 0) {
    await ctx.db.batch([
      ...statements,
      adminLog(ctx.db, admin.uid, "words.update", null, { added: add.length, removed: remove.length }, ctx.now),
    ]);
    resetWordCache();
  }
  logEvent("admin.words", { added: add.length, removed: remove.length });
  return { body: wordsView(await listWords(ctx.db)) };
}

/** PUT /admin/items/{itemId}: reviews off or on for one item; ends a burst pause. */
export async function putItem(ctx: Ctx): Promise<Reply> {
  const admin = await requireAdmin(ctx.request, ctx.env, ctx.config.adminRoles, ctx.now);
  const itemId = decodeSegment(ctx.params[0]);
  const body = await readJsonObject(ctx.request);
  const type = readItemType(body.itemType, "itemType");
  const parentId = readParentId(body);
  checkItem(type, itemId, parentId);
  if (body.reviewsOff !== undefined && typeof body.reviewsOff !== "boolean") {
    throw new ApiError("invalid_request", "reviewsOff must be a boolean.", { field: "reviewsOff" });
  }
  if (body.releaseBurst !== undefined && typeof body.releaseBurst !== "boolean") {
    throw new ApiError("invalid_request", "releaseBurst must be a boolean.", { field: "releaseBurst" });
  }
  const item = await itemById(ctx.db, itemId);
  if (item && (item.item_type !== type || item.parent_id !== parentId)) {
    throw new ApiError("type_mismatch", "itemType or parentId differs from the stored item.");
  }
  const itemKey = { itemId, itemType: type as ItemType, parentId };
  const statements: D1PreparedStatement[] = [
    ctx.db
      .prepare(
        `INSERT OR IGNORE INTO items (item_id, item_type, parent_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)`
      )
      .bind(itemId, type, parentId, ctx.now),
  ];
  if (typeof body.reviewsOff === "boolean") {
    statements.push(
      ctx.db.prepare("UPDATE items SET reviews_off = ?2, updated_at = ?3 WHERE item_id = ?1").bind(itemId, body.reviewsOff ? 1 : 0, ctx.now)
    );
  }
  if (body.releaseBurst === true) {
    statements.push(
      ctx.db.prepare("UPDATE reviews SET counted = 1 WHERE item_id = ?1 AND counted = 0 AND status != 'deleted'").bind(itemId),
      ctx.db.prepare("UPDATE items SET burst_paused_at = NULL, updated_at = ?2 WHERE item_id = ?1").bind(itemId, ctx.now)
    );
  }
  const details = { reviewsOff: body.reviewsOff, releaseBurst: body.releaseBurst };
  statements.push(
    recomputeStats(ctx.db, itemKey, ctx.now),
    adminLog(ctx.db, admin.uid, "item.update", itemId, details, ctx.now),
    ctx.db.prepare("SELECT * FROM items WHERE item_id = ?1").bind(itemId),
    selectStats(ctx.db, itemId)
  );
  const results = await ctx.db.batch(statements);
  const row = (results[results.length - 2].results as ItemRow[])[0];
  const stats = (results[results.length - 1].results as StatsRow[])[0];
  logEvent("admin.item", { itemType: type, reviewsOff: body.reviewsOff, releaseBurst: body.releaseBurst === true });
  return { body: { item: adminItemView(row), stats: statsView(stats, type, ctx.config.minRatingsForAverage) } };
}
