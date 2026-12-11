import { ItemRow, ReviewerRow, ReviewJoinRow } from "./db/rows";

/** The public name: none while a new name waits for an admin. */
export function publicName(row: { name: string | null; name_status: string }): string | null {
  return row.name_status === "held" ? null : row.name;
}

/** A blocked reviewer as the blocker sees it: the public name, or null when there is none. */
export function blockedReviewerView(row: { reviewer_id: string; name: string | null; name_status: string | null }): Record<string, unknown> {
  return {
    reviewerId: row.reviewer_id,
    name: row.name_status === null ? null : publicName({ name: row.name, name_status: row.name_status }),
  };
}

/** The Comment shape of API.md. Never carries a uid or the listening total. */
export function commentView(row: ReviewJoinRow): Record<string, unknown> {
  const view: Record<string, unknown> = {
    itemId: row.item_id,
    itemType: row.item_type,
  };
  if (row.item_type === "episode" && row.parent_id) view.parentId = row.parent_id;
  view.reviewerId = row.reviewer_id;
  view.name = publicName(row);
  if (row.show_level === 1 && Number.isInteger(row.level) && row.level >= 0 && row.level <= 7) view.level = row.level;
  view.rating = row.rating;
  if (row.item_type === "book" && row.narration_rating !== null) view.narrationRating = row.narration_rating;
  if (row.comment !== null) view.comment = row.comment;
  view.listenedSeconds = row.listened_seconds;
  view.finished = row.finished === 1;
  view.helpfulCount = row.helpful_count;
  view.createdAt = row.created_at;
  view.updatedAt = row.updated_at;
  view.edited = row.updated_at > row.created_at;
  return view;
}

export function itemContext(row: ReviewJoinRow): { title: string | null; image: string | null } {
  return { title: row.item_title, image: row.item_image };
}

/** A caller's own review, in any status, with its item. */
export function ownReviewView(row: ReviewJoinRow): Record<string, unknown> {
  const view = commentView(row);
  view.status = row.status;
  if ((row.status === "held" || row.status === "hidden") && row.hold_reason) view.holdReason = row.hold_reason;
  if (row.status === "removed") view.removedReason = row.removed_reason;
  view.item = itemContext(row);
  return view;
}

export function ownReviewerView(row: ReviewerRow): Record<string, unknown> {
  return {
    reviewerId: row.reviewer_id,
    name: row.name,
    pendingName: row.pending_name,
    nameStatus: row.name_status,
    nameChangedAt: row.name_changed_at,
    level: row.level,
    showLevel: row.show_level === 1,
    termsAcceptedAt: row.terms_accepted_at,
    banned: row.banned === 1,
  };
}

/** The reviewer inside a moderation object. */
function moderationReviewer(row: ReviewJoinRow | ReviewerRow): Record<string, unknown> {
  return {
    reviewerId: row.reviewer_id,
    name: row.name,
    pendingName: row.pending_name,
    nameStatus: row.name_status,
    level: row.level,
    showLevel: row.show_level === 1,
    banned: row.banned === 1,
    rejectedFlags: row.rejected_flags,
  };
}

export function adminReviewerView(row: ReviewerRow, reviewCount: number): Record<string, unknown> {
  return {
    ...moderationReviewer(row),
    nameChangedAt: row.name_changed_at,
    termsAcceptedAt: row.terms_accepted_at,
    bannedAt: row.banned_at,
    createdAt: row.created_at,
    reviewCount,
  };
}

export function moderationView(row: ReviewJoinRow, flagReasons: Record<string, number>): Record<string, unknown> {
  return {
    itemId: row.item_id,
    itemType: row.item_type,
    parentId: row.parent_id,
    item: { title: row.item_title, image: row.item_image, reviewsOff: row.item_reviews_off === 1 },
    reviewer: moderationReviewer(row),
    rating: row.rating,
    narrationRating: row.narration_rating,
    comment: row.comment,
    status: row.status,
    holdReason: row.hold_reason,
    removedReason: row.removed_reason,
    flagCount: row.flag_count,
    flagReasons,
    helpfulCount: row.helpful_count,
    listenedSeconds: row.listened_seconds,
    finished: row.finished === 1,
    restoredByAdmin: row.restored_by_admin === 1,
    counted: row.counted === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
  };
}

export function adminItemView(row: ItemRow): Record<string, unknown> {
  return {
    itemId: row.item_id,
    itemType: row.item_type,
    parentId: row.parent_id,
    title: row.title,
    image: row.image,
    reviewsOff: row.reviews_off === 1,
    burstPausedAt: row.burst_paused_at,
  };
}
