import { ItemType } from "../ids";

/** `deleted` is an internal tombstone; no response ever carries it. */
export type ReviewStatus = "published" | "held" | "hidden" | "removed" | "deleted";
export type NameStatus = "none" | "published" | "held" | "rejected";

export interface ReviewerRow {
  uid: string;
  reviewer_id: string;
  name: string | null;
  name_status: NameStatus;
  pending_name: string | null;
  name_changed_at: number | null;
  level: number;
  level_updated_at: number | null;
  show_level: number;
  terms_accepted_at: number | null;
  banned: number;
  banned_at: number | null;
  rejected_flags: number;
  created_at: number;
}

export interface ItemRow {
  item_id: string;
  item_type: ItemType;
  parent_id: string | null;
  title: string | null;
  image: string | null;
  category_id: string | null;
  reviews_off: number;
  burst_paused_at: number | null;
  created_at: number;
  updated_at: number;
}

/** A review joined with its reviewer and item, as every review list selects it. */
export interface ReviewJoinRow {
  row_id: number;
  item_id: string;
  item_type: ItemType;
  parent_id: string | null;
  uid: string;
  rating: number;
  narration_rating: number | null;
  comment: string | null;
  status: ReviewStatus;
  hold_reason: string | null;
  removed_reason: string | null;
  listened_seconds: number;
  finished: number;
  helpful_count: number;
  flag_count: number;
  restored_by_admin: number;
  moderated: number;
  counted: number;
  created_at: number;
  updated_at: number;
  published_at: number | null;
  reviewer_id: string;
  name: string | null;
  name_status: NameStatus;
  pending_name: string | null;
  name_changed_at: number | null;
  level: number;
  show_level: number;
  banned: number;
  rejected_flags: number;
  item_title: string | null;
  item_image: string | null;
  item_reviews_off: number | null;
}

/** The columns of ReviewJoinRow; the query joins `reviewers v` and `LEFT JOIN items i`. */
export const REVIEW_COLUMNS = `r.rowid AS row_id, r.item_id, r.item_type, r.parent_id, r.uid, r.rating,
  r.narration_rating, r.comment, r.status, r.hold_reason, r.removed_reason, r.listened_seconds, r.finished,
  r.helpful_count, r.flag_count, r.restored_by_admin, r.moderated, r.counted, r.created_at, r.updated_at, r.published_at,
  v.reviewer_id, v.name, v.name_status, v.pending_name, v.name_changed_at, v.level, v.show_level, v.banned,
  v.rejected_flags, i.title AS item_title, i.image AS item_image, i.reviews_off AS item_reviews_off`;

export const REVIEW_FROM = `reviews r JOIN reviewers v ON v.uid = r.uid LEFT JOIN items i ON i.item_id = r.item_id`;
