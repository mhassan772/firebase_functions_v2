// Permanent forms of the proofs from the independent review of 2026-12-10: each test failed on
// the Worker as first committed (e9252ff).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidItemId } from "../src/ids";
import { ME_BLOCKS_CAP, ME_REVIEWS_CAP, ME_VOTES_CAP, SUMMARY_PODCAST_CAP } from "../src/db/queries";
import {
  addBook,
  call,
  gatedUser,
  Harness,
  makeAdmin,
  NOW,
  resetHarness,
  reviewerIdOf,
  setSwitches,
  startHarness,
  writer,
} from "./helpers";

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.dispose();
});
beforeEach(async () => {
  await resetHarness(h);
  await setSwitches(h.db);
  addBook(h.world, "book-1", { category: "cat-1" });
  makeAdmin(h.world, "admin-1");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const put = (uid: string, comment?: string, rating = 1) =>
  call(h, "PUT", "/v1/reviews/book-1", { uid, body: { itemType: "book", rating, ...(comment ? { comment } : {}) } });
const remove = (uid: string) => call(h, "DELETE", "/v1/reviews/book-1?type=book", { uid });
const row = () =>
  h.db
    .prepare("SELECT status, hold_reason, comment, restored_by_admin, flag_count, moderated, counted FROM reviews WHERE uid = 'author'")
    .first<any>();
const adminAction = async (action: string, extra: Record<string, unknown> = {}) =>
  call(h, "POST", `/admin/reviews/book-1/${await reviewerIdOf(h.db, "author")}`, { uid: "admin-1", body: { action, ...extra } });
const stars = async () => (await call(h, "GET", "/v1/items/book-1?type=book")).body.stats.stars;

async function flagFrom(uids: string[]) {
  const reviewerId = await reviewerIdOf(h.db, "author");
  for (const uid of uids) {
    gatedUser(h.world, uid);
    await call(h, "POST", "/v1/flags", { uid, body: { itemId: "book-1", reviewerId, reason: "abuse" } });
  }
}

describe("admin tokens and accounts", () => {
  it("refuses an admin whose account is disabled, deleted or revoked", async () => {
    h.world.disabled.add("admin-1");
    expect((await call(h, "GET", "/admin/counts", { uid: "admin-1" })).body.error.code).toBe("unauthenticated");
    h.world.disabled.clear();
    h.world.missing.add("admin-1");
    expect((await call(h, "GET", "/admin/counts", { uid: "admin-1" })).status).toBe(401);
    h.world.missing.clear();
    h.world.validSince["admin-1"] = String(Math.floor(NOW.getTime() / 1000) + 1000);
    expect((await call(h, "GET", "/admin/counts", { uid: "admin-1" })).status).toBe(401);
  });

  it("refuses an expired admin token past 60 seconds of grace; app routes still accept one", async () => {
    const now = Math.floor(NOW.getTime() / 1000);
    const expired = await call(h, "GET", "/admin/counts", { uid: "admin-1", issuedAt: now - 3600 - 61 });
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe("unauthenticated");
    expect((await call(h, "GET", "/admin/counts", { uid: "admin-1", issuedAt: now - 3600 - 30 })).status).toBe(200);
    await writer(h, "author", { "book-1": 900 });
    expect((await call(h, "GET", "/v1/me", { uid: "author", issuedAt: now - 7200 })).status).toBe(200);
  });
});

describe("delete and post again", () => {
  beforeEach(async () => {
    await writer(h, "author", { "book-1": 900 });
  });

  it("holds the new comment after an admin removal (reedit)", async () => {
    await put("author", "abusive text");
    await adminAction("remove", { reason: "abuse" });
    expect(await row()).toMatchObject({ status: "removed", moderated: 1 });
    expect((await remove("author")).body.deleted).toBe(true);
    expect(await row()).toMatchObject({ status: "deleted", comment: null, moderated: 1 });
    const again = await put("author", "abusive text");
    expect(again.body.review).toMatchObject({ status: "held", holdReason: "reedit", comment: "abusive text" });
  });

  it("holds the new comment after flags hid the old one", async () => {
    await put("author", "rude");
    await flagFrom(["f1", "f2", "f3"]);
    expect(await row()).toMatchObject({ status: "hidden", moderated: 1 });
    await remove("author");
    expect((await put("author", "rude again")).body.review.holdReason).toBe("reedit");
  });

  it("keeps a tombstone out of every read, the stats and the admin lists", async () => {
    await put("author", "abusive", 1);
    await adminAction("remove");
    await remove("author");
    const me = await call(h, "GET", "/v1/me", { uid: "author" });
    expect(me.body.reviews).toEqual([]);
    expect(JSON.stringify(me.body)).not.toContain("deleted");
    expect(await stars()).toEqual([0, 0, 0, 0, 0]);
    expect((await call(h, "GET", "/v1/items/book-1?type=book")).body.comments).toEqual([]);
    for (const tab of ["held", "hidden", "recent"]) {
      expect((await call(h, "GET", `/admin/queue?tab=${tab}`, { uid: "admin-1" })).body.items, tab).toEqual([]);
    }
    const reviewer = await call(h, "GET", `/admin/reviewers/${await reviewerIdOf(h.db, "author")}`, { uid: "admin-1" });
    expect(reviewer.body).toMatchObject({ reviews: [], reviewer: { reviewCount: 0 } });
    expect((await adminAction("restore")).status).toBe(404);
    expect((await remove("author")).body.deleted).toBe(false);
  });

  it("publishes and counts a star-only rating on a tombstone, and still holds the next comment", async () => {
    await put("author", "abusive");
    await adminAction("remove");
    await remove("author");
    const starsOnly = await put("author", undefined, 4);
    expect(starsOnly.body.review.status).toBe("published");
    expect(starsOnly.body.stats.stars).toEqual([0, 0, 0, 1, 0]);
    expect(await row()).toMatchObject({ status: "published", moderated: 1, counted: 1 });
    expect((await put("author", "new text", 4)).body.review).toMatchObject({ status: "held", holdReason: "reedit" });
  });

  it("leaves a tombstone for a held review, and deletes an unmoderated published one", async () => {
    await setSwitches(h.db, true, true, "all");
    await put("author", "held text");
    await remove("author");
    expect((await row()).status).toBe("deleted");
    await setSwitches(h.db, true, true, "off");
    expect((await put("author", "again")).body.review.holdReason).toBe("reedit");

    await writer(h, "plain", { "book-1": 900 });
    await put("plain", "fine");
    await remove("plain");
    expect(await h.db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE uid = 'plain'").first<any>()).toEqual({ n: 0 });
  });

  it("lets an admin publish or restore clear the moderation", async () => {
    await put("author", "text");
    await adminAction("remove");
    await adminAction("restore");
    expect(await row()).toMatchObject({ status: "published", moderated: 0 });
    expect((await put("author", "edited")).body.review.status).toBe("published");
  });

  it("deletes tombstones on account deletion", async () => {
    await put("author", "abusive");
    await adminAction("remove");
    await remove("author");
    const deleted = await call(h, "DELETE", "/service/users/author", { uid: null, headers: { "x-service-key": "service-secret" } });
    expect(deleted.body.deleted.reviews).toBe(1);
    expect(await row()).toBeNull();
  });
});

describe("edits after a restore", () => {
  it("clears restoredByAdmin and the old flags when the text changes, so flags can hide the new text", async () => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "fine text");
    await flagFrom(["f1"]);
    await adminAction("restore");
    expect(await row()).toMatchObject({ restored_by_admin: 1 });
    await flagFrom(["f2"]);
    const edited = await put("author", "now abusive text");
    expect(edited.body.review.status).toBe("published");
    expect(await row()).toMatchObject({ restored_by_admin: 0, flag_count: 0 });
    expect(await h.db.prepare("SELECT COUNT(*) AS n FROM flags").first<any>()).toEqual({ n: 0 });
    const flaggers = await h.db.prepare("SELECT uid, rejected_flags FROM reviewers WHERE uid IN ('f1', 'f2') ORDER BY uid").all<any>();
    expect(flaggers.results).toEqual([
      { uid: "f1", rejected_flags: 1 },
      { uid: "f2", rejected_flags: 0 },
    ]);
    await flagFrom(["f1", "f3", "f4"]);
    expect(await row()).toMatchObject({ status: "hidden", hold_reason: "flags", moderated: 1 });
  });

  it("keeps restoredByAdmin when only the stars change", async () => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "fine text");
    await adminAction("restore");
    await put("author", "fine text", 5);
    expect(await row()).toMatchObject({ restored_by_admin: 1 });
  });
});

describe("races with moderation", () => {
  it("an unchanged-text edit does not undo a removal that lands mid-request", async () => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "text", 2);
    const reviewerId = await reviewerIdOf(h.db, "author");
    h.world.onFirestoreRead = async () => {
      h.world.onFirestoreRead = undefined;
      await call(h, "POST", `/admin/reviews/book-1/${reviewerId}`, { uid: "admin-1", body: { action: "remove", reason: "spam" } });
    };
    const response = await put("author", "text", 3);
    expect(response.body.review).toMatchObject({ status: "removed", removedReason: "spam", rating: 3 });
    expect(await row()).toMatchObject({ status: "removed", moderated: 1 });
    expect(await stars()).toEqual([0, 0, 0, 0, 0]);
  });

  it("an unchanged-text edit does not undo a flag hide that lands mid-request", async () => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "text", 2);
    h.world.onFirestoreRead = async () => {
      h.world.onFirestoreRead = undefined;
      await h.db.prepare("UPDATE reviews SET status = 'hidden', hold_reason = 'flags', moderated = 1, flag_count = 3").run();
    };
    const response = await put("author", "text", 4);
    expect(response.body.review).toMatchObject({ status: "hidden", holdReason: "flags" });
    expect(await row()).toMatchObject({ status: "hidden", flag_count: 3 });
  });

  it("a new comment written over a removal that lands mid-request is held reedit", async () => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "text", 2);
    const reviewerId = await reviewerIdOf(h.db, "author");
    h.world.onFirestoreRead = async () => {
      h.world.onFirestoreRead = undefined;
      await call(h, "POST", `/admin/reviews/book-1/${reviewerId}`, { uid: "admin-1", body: { action: "remove" } });
    };
    expect((await put("author", "other text", 2)).body.review).toMatchObject({ status: "held", holdReason: "reedit" });
  });
});

describe("star-only over a removed comment", () => {
  it("publishes a counted star-only rating, drops the text, keeps moderated", async () => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "abusive");
    await adminAction("remove");
    expect(await stars()).toEqual([0, 0, 0, 0, 0]);
    const response = await put("author", undefined, 1);
    expect(response.body.review.status).toBe("published");
    expect(response.body.review.comment).toBeUndefined();
    expect(response.body.stats.stars).toEqual([1, 0, 0, 0, 0]);
    expect(await row()).toMatchObject({ comment: null, moderated: 1 });
    expect((await put("author", "abusive", 1)).body.review.holdReason).toBe("reedit");
  });
});

describe("flags and reviews off", () => {
  it.each([
    ["the item", "UPDATE items SET reviews_off = 1 WHERE item_id = 'book-1'"],
    ["its category", "UPDATE settings SET value = '[\"cat-1\"]' WHERE key = 'off_categories'"],
  ])("refuses a flag when reviews are off for %s", async (_name, sql) => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "text");
    await h.db.prepare(sql).run();
    gatedUser(h.world, "f1");
    const response = await call(h, "POST", "/v1/flags", {
      uid: "f1",
      body: { itemId: "book-1", reviewerId: await reviewerIdOf(h.db, "author"), reason: "spam" },
    });
    expect(response.body.error.code).toBe("reviews_off_for_item");
  });

  it("refuses a flag on an episode whose podcast has reviews off", async () => {
    h.world.podcasts[100] = { title: "P" };
    h.world.episodes[500] = { feedId: 100, title: "E" };
    await writer(h, "author", { "p-100": 900 });
    await call(h, "PUT", "/v1/reviews/e-500", { uid: "author", body: { itemType: "episode", parentId: "p-100", rating: 3, comment: "x" } });
    await call(h, "PUT", "/admin/items/p-100", { uid: "admin-1", body: { itemType: "podcast", reviewsOff: true } });
    gatedUser(h.world, "f1");
    const response = await call(h, "POST", "/v1/flags", {
      uid: "f1",
      body: { itemId: "e-500", reviewerId: await reviewerIdOf(h.db, "author"), reason: "spam" },
    });
    expect(response.body.error.code).toBe("reviews_off_for_item");
  });
});

describe("upstream errors and book ids", () => {
  it("never puts upstream error text in a message", async () => {
    await writer(h, "author", {});
    h.world.firestoreDown = true;
    const down = await put("author");
    expect(down.status).toBe(503);
    expect(down.body.error.message).toBe("Could not read Firestore. Try again.");
    h.world.firestoreDown = false;
    h.world.podcastStatus = 502;
    gatedUser(h.world, "author", { "p-100": 900 });
    const podcast = await call(h, "PUT", "/v1/reviews/p-100", { uid: "author", body: { itemType: "podcast", rating: 3 } });
    expect(podcast.body.error.message).toBe("The podcast service did not answer. Try again.");
  });

  it("maps a Firestore 400 on a book to item_not_found without echoing it", async () => {
    await writer(h, "author", {});
    h.world.firestoreStatus = 400;
    const response = await put("author");
    expect(response.status).toBe(404);
    expect(response.body.error).toMatchObject({ code: "item_not_found", message: "No such book." });
  });

  it("refuses the book ids Firestore refuses", () => {
    for (const itemId of [".", "..", "__x__", "____"]) expect(isValidItemId("book", itemId), itemId).toBe(false);
    for (const itemId of ["__x", "a.b", "...", "x__"]) expect(isValidItemId("book", itemId), itemId).toBe(true);
  });

  it.each(["__x__", "__name__"])("refuses the book id %s on the route", async (itemId) => {
    await writer(h, "author", {});
    const response = await call(h, "PUT", `/v1/reviews/${encodeURIComponent(itemId)}`, { uid: "author", body: { itemType: "book", rating: 3 } });
    expect(response.body.error.code).toBe("invalid_item_id");
  });
});

describe("caps", () => {
  it(`GET /v1/me returns at most ${ME_REVIEWS_CAP} reviews, ${ME_VOTES_CAP} votes on published comments and ${ME_BLOCKS_CAP} blocks`, async () => {
    await writer(h, "me", {});
    await writer(h, "other", {});
    const count = ME_REVIEWS_CAP + 5;
    await h.db.batch([
      h.db.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO reviews (item_id, uid, item_type, rating, comment, status, created_at, updated_at, published_at)
         SELECT 'b' || i, 'me', 'book', 3, NULL, 'published', i, i, i FROM n`
      ).bind(count),
      // The other user's comments: all published but the last five, which are held.
      h.db.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO reviews (item_id, uid, item_type, rating, comment, status, created_at, updated_at, published_at)
         SELECT 'b' || i, 'other', 'book', 3, 'c', CASE WHEN i > ?1 - 5 THEN 'held' ELSE 'published' END, i, i, i FROM n`
      ).bind(count),
      h.db.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO votes (item_id, review_uid, voter_uid, created_at) SELECT 'b' || i, 'other', 'me', i FROM n`
      ).bind(count),
      h.db.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO blocks (uid, reviewer_id, created_at) SELECT 'me', 'r_' || i, i FROM n`
      ).bind(ME_BLOCKS_CAP + 5),
    ]);
    const me = await call(h, "GET", "/v1/me", { uid: "me" });
    expect(me.body.reviews).toHaveLength(ME_REVIEWS_CAP);
    expect(me.body.reviews[0].itemId).toBe(`b${count}`);
    expect(me.body.votes).toHaveLength(ME_VOTES_CAP);
    expect(me.body.votes[0].itemId).toBe(`b${count - 5}`);
    expect(me.body.blocks).toHaveLength(ME_BLOCKS_CAP);
    expect(me.body.blocks[0]).toEqual({ reviewerId: `r_${ME_BLOCKS_CAP + 5}`, name: null });
  });

  it(`GET /v1/summary returns every rated book and the ${SUMMARY_PODCAST_CAP} most rated podcasts`, async () => {
    const podcasts = SUMMARY_PODCAST_CAP + 1;
    await h.db.batch([
      // Podcast i has i ratings, except p-1 and p-2 with one each; p-9999999 also has one and is oldest.
      h.db.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO item_stats (item_id, item_type, stars_5, updated_at)
         SELECT 'p-' || i, 'podcast', CASE WHEN i <= 2 THEN 1 ELSE i END, 100 + i FROM n`
      ).bind(podcasts),
      h.db.prepare("INSERT INTO item_stats (item_id, item_type, stars_5, updated_at) VALUES ('p-9999999', 'podcast', 1, 1)"),
      h.db.prepare("INSERT INTO item_stats (item_id, item_type, stars_1, updated_at) VALUES ('book-z', 'book', 1, 1)"),
    ]);
    const items = (await call(h, "GET", "/v1/summary")).body.items as Record<string, number[]>;
    const ids = Object.keys(items);
    expect(ids.filter((id) => id.startsWith("p-"))).toHaveLength(SUMMARY_PODCAST_CAP);
    expect(items["book-z"]).toEqual([1, 0, 0, 0, 0]);
    // Ratings decide first; among the one-rating podcasts the most recently updated stay.
    expect(ids).toContain(`p-${podcasts}`);
    expect(ids).not.toContain("p-9999999");
    expect(ids).toContain("p-2");
    expect(ids).not.toContain("p-1");
  });
});
