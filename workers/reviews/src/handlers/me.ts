import { checkAccountInForce, requireUser } from "../auth";
import { DAY_MS, publicConfig } from "../config";
import { Ctx, Reply } from "../context";
import { blocksOfUser, prepare, reviewsOfUser, votesOfUser } from "../db/queries";
import { ensureReviewer, reviewerByPublicId, selectReviewer } from "../db/reviewers";
import { ReviewerRow, ReviewJoinRow } from "../db/rows";
import { readWords } from "../db/words";
import { passesTotalGate } from "../gate";
import { ApiError, readJsonObject } from "../http";
import { levelFor } from "../level";
import { logEvent, userTag } from "../log";
import { codePoints, hasContact, hasLink, hitsReservedName, hitsWordList } from "../text";
import { readUserFacts } from "../upstream/firestoreReads";
import { blockedReviewerView, ownReviewerView, ownReviewView } from "../views";

/**
 * GET /v1/me: everything the app mirrors. Creates the reviewer row on first call and refreshes
 * the level when it is older than LEVEL_REFRESH_DAYS.
 */
export async function getMe(ctx: Ctx): Promise<Reply> {
  const caller = await requireUser(ctx.request, ctx.env);
  const facts = await readUserFacts(ctx.env, caller.uid, ctx.now);
  const level = levelFor(facts.totalSeconds);
  const staleBefore = ctx.now - ctx.config.levelRefreshDays * DAY_MS;
  const [, , reviewerResult, reviews, votes, blocks] = await ctx.db.batch([
    ensureReviewer(ctx.db, caller.uid, ctx.now),
    ctx.db
      .prepare(
        `UPDATE reviewers SET level = ?2, level_updated_at = ?3
         WHERE uid = ?1 AND (level_updated_at IS NULL OR level_updated_at < ?4)`
      )
      .bind(caller.uid, level, ctx.now, staleBefore),
    selectReviewer(ctx.db, caller.uid),
    prepare(ctx.db, reviewsOfUser(caller.uid)),
    prepare(ctx.db, votesOfUser(caller.uid)),
    prepare(ctx.db, blocksOfUser(caller.uid)),
  ]);
  const reviewer = (reviewerResult.results as ReviewerRow[])[0];
  return {
    body: {
      config: publicConfig(ctx.config),
      reviewer: ownReviewerView(reviewer),
      gate: { passes: passesTotalGate(facts, ctx.config), premium: facts.premium },
      reviews: (reviews.results as ReviewJoinRow[]).map(ownReviewView),
      votes: (votes.results as { item_id: string; reviewer_id: string }[]).map((row) => ({
        itemId: row.item_id,
        reviewerId: row.reviewer_id,
      })),
      blocks: (blocks.results as { reviewer_id: string; name: string | null; name_status: string | null }[]).map(blockedReviewerView),
    },
  };
}

/** Runs [statements] after creating the reviewer row, and returns the row as it ends up. */
async function updateReviewer(ctx: Ctx, uid: string, statements: D1PreparedStatement[]): Promise<ReviewerRow> {
  const results = await ctx.db.batch([ensureReviewer(ctx.db, uid, ctx.now), ...statements, selectReviewer(ctx.db, uid)]);
  return (results[results.length - 1].results as ReviewerRow[])[0];
}

/** PUT /v1/me/name. A blank name clears it at any time; otherwise the name rules apply. */
export async function putName(ctx: Ctx): Promise<Reply> {
  const body = await readJsonObject(ctx.request);
  if (body.name !== undefined && body.name !== null && typeof body.name !== "string") {
    throw new ApiError("invalid_request", "name must be a string or null.", { field: "name" });
  }
  const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
  if (name !== "" && !ctx.settings.postingEnabled) throw new ApiError("posting_off", "Posting is switched off.");
  const caller = await requireUser(ctx.request, ctx.env);
  await checkAccountInForce(caller, ctx.env);
  const tag = await userTag(caller.uid);

  if (name === "") {
    const reviewer = await updateReviewer(ctx, caller.uid, [
      ctx.db
        .prepare("UPDATE reviewers SET name = NULL, pending_name = NULL, name_status = 'none' WHERE uid = ?1")
        .bind(caller.uid),
    ]);
    logEvent("name.cleared", { user: tag });
    return { body: { reviewer: ownReviewerView(reviewer) } };
  }

  const existing = await ctx.db.prepare("SELECT * FROM reviewers WHERE uid = ?1").bind(caller.uid).first<ReviewerRow>();
  if (existing?.banned === 1) throw new ApiError("banned", "This reviewer is banned.");
  if (!existing?.terms_accepted_at) throw new ApiError("terms_required", "Review terms not accepted.");
  if (existing && existing.name === name && existing.name_status === "published") {
    return { body: { reviewer: ownReviewerView(existing) } };
  }
  if (existing?.name_changed_at != null) {
    const availableAt = existing.name_changed_at + ctx.config.nameChangeDays * DAY_MS;
    if (ctx.now < availableAt) throw new ApiError("name_too_soon", "Name changed too recently.", { availableAt });
  }
  if (codePoints(name) > ctx.config.maxNameChars) {
    throw new ApiError("too_long", "Name is too long.", { field: "name", limit: ctx.config.maxNameChars });
  }
  if (hasLink(name)) throw new ApiError("text_refused_link", "Name holds a link.", { field: "name" });
  if (hasContact(name)) throw new ApiError("text_refused_contact", "Name holds contact details.", { field: "name" });

  const words = await readWords(ctx.db, ctx.now);
  const held = ctx.settings.holdMode === "all" || hitsWordList(name, words) || hitsReservedName(name, words);
  const reviewer = await updateReviewer(ctx, caller.uid, [
    held
      ? ctx.db
          .prepare("UPDATE reviewers SET pending_name = ?2, name_status = 'held', name_changed_at = ?3 WHERE uid = ?1")
          .bind(caller.uid, name, ctx.now)
      : ctx.db
          .prepare(
            "UPDATE reviewers SET name = ?2, pending_name = NULL, name_status = 'published', name_changed_at = ?3 WHERE uid = ?1"
          )
          .bind(caller.uid, name, ctx.now),
  ]);
  logEvent("name.set", { user: tag, status: held ? "held" : "published" });
  return { body: { reviewer: ownReviewerView(reviewer) } };
}

/** POST /v1/me/terms: the first acceptance time is kept. */
export async function postTerms(ctx: Ctx): Promise<Reply> {
  const caller = await requireUser(ctx.request, ctx.env);
  await readJsonObject(ctx.request);
  await checkAccountInForce(caller, ctx.env);
  const reviewer = await updateReviewer(ctx, caller.uid, [
    ctx.db
      .prepare("UPDATE reviewers SET terms_accepted_at = COALESCE(terms_accepted_at, ?2) WHERE uid = ?1")
      .bind(caller.uid, ctx.now),
  ]);
  logEvent("terms.accepted", { user: await userTag(caller.uid) });
  return { body: { reviewer: ownReviewerView(reviewer) } };
}

/** PUT /v1/me/show-level. */
export async function putShowLevel(ctx: Ctx): Promise<Reply> {
  const caller = await requireUser(ctx.request, ctx.env);
  const body = await readJsonObject(ctx.request);
  if (typeof body.show !== "boolean") throw new ApiError("invalid_request", "show must be a boolean.", { field: "show" });
  await checkAccountInForce(caller, ctx.env);
  const reviewer = await updateReviewer(ctx, caller.uid, [
    ctx.db.prepare("UPDATE reviewers SET show_level = ?2 WHERE uid = ?1").bind(caller.uid, body.show ? 1 : 0),
  ]);
  logEvent("showLevel.set", { user: await userTag(caller.uid), show: body.show });
  return { body: { reviewer: ownReviewerView(reviewer) } };
}

/** PUT and DELETE /v1/blocks/{reviewerId}. Always allowed; idempotent. */
export async function putOrDeleteBlock(ctx: Ctx): Promise<Reply> {
  const caller = await requireUser(ctx.request, ctx.env);
  const reviewerId = ctx.params[0];
  const block = ctx.request.method === "PUT";
  await checkAccountInForce(caller, ctx.env);
  let target: ReviewerRow | null = null;
  if (block) {
    target = await reviewerByPublicId(ctx.db, reviewerId);
    if (!target) throw new ApiError("not_found", "No such reviewer.");
    if (target.uid === caller.uid) {
      throw new ApiError("invalid_request", "A reviewer cannot block themselves.", { field: "reviewerId" });
    }
    await ctx.db
      .prepare("INSERT OR IGNORE INTO blocks (uid, reviewer_id, created_at) VALUES (?1, ?2, ?3)")
      .bind(caller.uid, reviewerId, ctx.now)
      .run();
  } else {
    await ctx.db.prepare("DELETE FROM blocks WHERE uid = ?1 AND reviewer_id = ?2").bind(caller.uid, reviewerId).run();
  }
  logEvent(block ? "block.added" : "block.removed", { user: await userTag(caller.uid) });
  if (!block) return { body: { reviewerId, blocked: false } };
  return { body: { reviewerId, blocked: true, reviewer: blockedReviewerView(target!) } };
}
