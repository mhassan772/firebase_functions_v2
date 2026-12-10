import { ItemRow, ReviewerRow } from "./rows";

/** A random public id: `r_` and 16 hex characters. */
export function newReviewerId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `r_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function reviewerByUid(db: D1Database, uid: string): Promise<ReviewerRow | null> {
  return db.prepare("SELECT * FROM reviewers WHERE uid = ?1").bind(uid).first<ReviewerRow>();
}

export async function reviewerByPublicId(db: D1Database, reviewerId: string): Promise<ReviewerRow | null> {
  return db.prepare("SELECT * FROM reviewers WHERE reviewer_id = ?1").bind(reviewerId).first<ReviewerRow>();
}

/** Creates the user's reviewer row when missing; never changes an existing one. */
export function ensureReviewer(db: D1Database, uid: string, now: number): D1PreparedStatement {
  return db
    .prepare("INSERT OR IGNORE INTO reviewers (uid, reviewer_id, created_at) VALUES (?1, ?2, ?3)")
    .bind(uid, newReviewerId(), now);
}

export function selectReviewer(db: D1Database, uid: string): D1PreparedStatement {
  return db.prepare("SELECT * FROM reviewers WHERE uid = ?1").bind(uid);
}

export async function itemById(db: D1Database, itemId: string): Promise<ItemRow | null> {
  return db.prepare("SELECT * FROM items WHERE item_id = ?1").bind(itemId).first<ItemRow>();
}

/** Writes an item's looked-up title, image and category, creating the row when missing. */
export function upsertItem(
  db: D1Database,
  item: { itemId: string; itemType: string; parentId: string | null; title: string | null; image: string | null; categoryId: string | null },
  now: number
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO items (item_id, item_type, parent_id, title, image, category_id, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       ON CONFLICT (item_id) DO UPDATE SET title = excluded.title, image = excluded.image,
         category_id = excluded.category_id, updated_at = excluded.updated_at`
    )
    .bind(item.itemId, item.itemType, item.parentId, item.title, item.image, item.categoryId, now);
}

/** The admin_log row of one admin action; it goes in the same batch as the action. */
export function adminLog(
  db: D1Database,
  adminUid: string,
  action: string,
  target: string | null,
  details: unknown,
  now: number
): D1PreparedStatement {
  return db
    .prepare("INSERT INTO admin_log (admin_uid, action, target, details, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(adminUid, action, target, details === undefined ? null : JSON.stringify(details), now);
}
