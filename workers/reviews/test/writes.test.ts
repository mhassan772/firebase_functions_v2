import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readConfig } from "../src/config";
import { decideStatus, isBurst } from "../src/handlers/reviews";
import {
  addBook,
  call,
  gatedUser,
  Harness,
  NOW,
  resetHarness,
  reviewerIdOf,
  setDoc,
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
  addBook(h.world, "book-2", { category: "cat-2" });
  h.world.podcasts[100] = { title: "Podcast 100", artwork: "https://img.test/p100.jpg" };
  h.world.episodes[500] = { feedId: 100, title: "Episode 500", feedImage: "https://img.test/p100.jpg" };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const book = (rating: number, comment?: string, extra: Record<string, unknown> = {}) => ({
  itemType: "book",
  rating,
  ...(comment !== undefined ? { comment } : {}),
  ...extra,
});

function put(uid: string, itemId: string, body: unknown, options: { appCheck?: boolean | string } = {}) {
  return call(h, "PUT", `/v1/reviews/${encodeURIComponent(itemId)}`, { uid, body, ...options });
}

async function stats(itemId: string) {
  return h.db.prepare("SELECT * FROM item_stats WHERE item_id = ?1").bind(itemId).first<any>();
}

async function reviewRow(itemId: string, uid: string) {
  return h.db.prepare("SELECT * FROM reviews WHERE item_id = ?1 AND uid = ?2").bind(itemId, uid).first<any>();
}

describe("auth and switches on writes", () => {
  it("refuses a missing or bad token, with switches", async () => {
    const missing = await call(h, "PUT", "/v1/reviews/book-1", { uid: null, body: book(5) });
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe("unauthenticated");
    expect(missing.body.switches).toEqual({ posting: true, reading: true, holdMode: "off" });
    const bad = await call(h, "PUT", "/v1/reviews/book-1", { auth: "Bearer not.a.token", body: book(5) });
    expect(bad.body.error.code).toBe("unauthenticated");
  });

  it("refuses guests on writes and on GET /v1/me", async () => {
    gatedUser(h.world, "guest", { "book-1": 900 });
    for (const [method, path, body] of [
      ["PUT", "/v1/reviews/book-1", book(5)],
      ["GET", "/v1/me", undefined],
      ["PUT", "/v1/me/name", { name: "x" }],
      ["POST", "/v1/me/terms", {}],
      ["PUT", "/v1/blocks/r_x", undefined],
    ] as const) {
      const response = await call(h, method, path, { uid: "guest", anonymous: true, body });
      expect(response.status, path).toBe(403);
      expect(response.body.error.code, path).toBe("guest_not_allowed");
    }
  });

  it("refuses a disabled, deleted or revoked account", async () => {
    gatedUser(h.world, "user-1", { "book-1": 900 });
    h.world.disabled.add("user-1");
    expect((await put("user-1", "book-1", book(5))).body.error.code).toBe("unauthenticated");
    h.world.disabled.clear();
    h.world.missing.add("user-1");
    expect((await put("user-1", "book-1", book(5))).body.error.code).toBe("unauthenticated");
    h.world.missing.clear();
    h.world.validSince["user-1"] = String(Math.floor(NOW.getTime() / 1000));
    expect((await put("user-1", "book-1", book(5))).body.error.code).toBe("unauthenticated");
  });

  it("refuses with posting_off before anything else", async () => {
    await setSwitches(h.db, false, true);
    const response = await call(h, "PUT", "/v1/reviews/book-1", { uid: null, body: book(5) });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("posting_off");
    expect(response.body.switches.posting).toBe(false);
  });

  it("validates the body and the id", async () => {
    gatedUser(h.world, "user-1", { "book-1": 900 });
    expect((await put("user-1", "book-1", { itemType: "book", rating: 6 })).body.error).toMatchObject({
      code: "invalid_request",
      details: { field: "rating" },
    });
    expect((await put("user-1", "book-1", { itemType: "film", rating: 5 })).body.error.details.field).toBe("itemType");
    expect((await put("user-1", "p-abc", { itemType: "podcast", rating: 5 })).body.error.code).toBe("invalid_item_id");
    expect((await put("user-1", "p-1", { itemType: "book", rating: 5 })).body.error.code).toBe("invalid_item_id");
    expect((await put("user-1", "e-5", { itemType: "episode", rating: 5 })).body.error.details.field).toBe("parentId");
    expect((await put("user-1", "p-100", { itemType: "podcast", rating: 5, narrationRating: 3 })).body.error.details.field).toBe(
      "narrationRating"
    );
    expect((await put("user-1", "book-1", "{oops")).body.error.code).toBe("invalid_request");
    const big = await put("user-1", "book-1", { itemType: "book", rating: 5, comment: "x".repeat(20_000) });
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe("payload_too_large");
  });

  it("accepts a null or absent parentId for a book and a podcast", async () => {
    gatedUser(h.world, "user-1", { "book-1": 900, "p-100": 900 });
    expect((await put("user-1", "book-1", { itemType: "book", rating: 5, parentId: null })).status).toBe(200);
    expect((await put("user-1", "p-100", { itemType: "podcast", rating: 5 })).status).toBe(200);
    expect((await put("user-1", "book-2", { itemType: "book", rating: 5, parentId: "p-100" })).body.error.code).toBe(
      "invalid_request"
    );
  });
});

describe("the gate", () => {
  it("refuses under the total gate, and lets premium through", async () => {
    gatedUser(h.world, "user-1", { "book-1": 900 }, 35_999);
    const refused = await put("user-1", "book-1", book(5));
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "not_enough_listening_total", details: { requiredSeconds: 36000 } });
    setDoc(h.world, "subscription_master/user-1", { active: true, expiresAt: new Date(NOW.getTime() + 86400_000) });
    expect((await put("user-1", "book-1", book(5))).status).toBe(200);
  });

  it("does not count an expired or inactive subscription", async () => {
    gatedUser(h.world, "user-1", { "book-1": 900 }, 0);
    setDoc(h.world, "subscription_master/user-1", { active: true, expiresAt: new Date(NOW.getTime() - 1000) });
    expect((await put("user-1", "book-1", book(5))).body.error.code).toBe("not_enough_listening_total");
    setDoc(h.world, "subscription_master/user-1", { active: false });
    expect((await put("user-1", "book-1", book(5))).body.error.code).toBe("not_enough_listening_total");
  });

  it("refuses under the item gate; an episode uses its podcast's listening", async () => {
    gatedUser(h.world, "user-1", { "book-1": 599, "p-100": 600 });
    const refused = await put("user-1", "book-1", book(5));
    expect(refused.body.error).toMatchObject({ code: "not_enough_listening_item", details: { requiredSeconds: 600 } });
    const episode = await put("user-1", "e-500", { itemType: "episode", parentId: "p-100", rating: 4 });
    expect(episode.status).toBe(200);
    expect(episode.body.review.listenedSeconds).toBe(600);
  });

  it("returns upstream_unavailable when Firestore fails", async () => {
    h.world.firestoreDown = true;
    const response = await put("user-1", "book-1", book(5));
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("upstream_unavailable");
  });

  it("needs terms for a comment but not for stars only", async () => {
    gatedUser(h.world, "user-1", { "book-1": 900 });
    expect((await put("user-1", "book-1", book(5, "جميل"))).body.error.code).toBe("terms_required");
    expect((await put("user-1", "book-1", book(5))).status).toBe(200);
  });

  it("refuses a banned reviewer", async () => {
    await writer(h, "user-1", { "book-1": 900 });
    await h.db.prepare("UPDATE reviewers SET banned = 1 WHERE uid = 'user-1'").run();
    expect((await put("user-1", "book-1", book(5))).body.error.code).toBe("banned");
  });
});

describe("items", () => {
  it("stores the item from Firestore on the first review and fills the badge fields", async () => {
    await writer(h, "user-1", { "book-1": 1234 });
    setDoc(h.world, "completed_books_v2/user-1", { books: [{ bookGuid: "book-1", deleted: false }] });
    const response = await put("user-1", "book-1", book(4, "  كتاب نافع  ", { narrationRating: 5 }));
    expect(response.status).toBe(200);
    expect(response.body.review).toMatchObject({
      itemId: "book-1",
      itemType: "book",
      rating: 4,
      narrationRating: 5,
      comment: "كتاب نافع",
      listenedSeconds: 1234,
      finished: true,
      status: "published",
      item: { title: "Book book-1", image: "https://img.test/book-1.jpg" },
    });
    expect(response.body.review.uid).toBeUndefined();
    const item = await h.db.prepare("SELECT * FROM items WHERE item_id = 'book-1'").first<any>();
    expect(item).toMatchObject({ title: "Book book-1", category_id: "cat-1", item_type: "book" });
  });

  it("refuses a book that is not in the catalogue", async () => {
    gatedUser(h.world, "user-1", { "converted-9": 900 });
    expect((await put("user-1", "converted-9", book(5))).body.error.code).toBe("item_not_found");
  });

  it("looks up a podcast and an episode once, forwarding the caller's token", async () => {
    gatedUser(h.world, "user-1", { "p-100": 900 });
    gatedUser(h.world, "user-2", { "p-100": 900 });
    expect((await put("user-1", "p-100", { itemType: "podcast", rating: 5 })).body.review.item).toEqual({
      title: "Podcast 100",
      image: "https://img.test/p100.jpg",
    });
    await put("user-2", "p-100", { itemType: "podcast", rating: 3 });
    expect(h.world.podcastCalls).toEqual(["/v1/podcasts/100"]);
    expect(h.world.podcastAuth[0]).toMatch(/^Bearer /);
    const episode = await put("user-1", "e-500", { itemType: "episode", parentId: "p-100", rating: 5 });
    expect(episode.body.review).toMatchObject({ parentId: "p-100", item: { title: "Episode 500", image: "https://img.test/p100.jpg" } });
  });

  it("refuses an episode of another podcast, a missing one, and an unreachable API", async () => {
    gatedUser(h.world, "user-1", { "p-200": 900, "p-100": 900 });
    expect((await put("user-1", "e-500", { itemType: "episode", parentId: "p-200", rating: 5 })).body.error.code).toBe(
      "parent_mismatch"
    );
    expect((await put("user-1", "e-999", { itemType: "episode", parentId: "p-100", rating: 5 })).body.error.code).toBe(
      "item_not_found"
    );
    h.world.podcastStatus = 500;
    const down = await put("user-1", "p-100", { itemType: "podcast", rating: 5 });
    expect(down.status).toBe(503);
    expect(down.body.error.code).toBe("upstream_unavailable");
  });

  it("refuses a type or parent different from the stored item", async () => {
    gatedUser(h.world, "user-1", { "p-100": 900, "p-101": 900 });
    h.world.podcasts[101] = { title: "Other" };
    await put("user-1", "e-500", { itemType: "episode", parentId: "p-100", rating: 5 });
    await h.db.prepare("UPDATE items SET parent_id = 'p-101' WHERE item_id = 'e-500'").run();
    expect((await put("user-1", "e-500", { itemType: "episode", parentId: "p-100", rating: 4 })).body.error.code).toBe(
      "type_mismatch"
    );
  });

  it("refuses when reviews are off for the item, its podcast or its category", async () => {
    gatedUser(h.world, "user-1", { "book-1": 900, "book-2": 900, "p-100": 900 });
    await h.db
      .prepare("INSERT INTO items (item_id, item_type, reviews_off, created_at, updated_at) VALUES ('book-1', 'book', 1, 1, 1)")
      .run();
    expect((await put("user-1", "book-1", book(5))).body.error.code).toBe("reviews_off_for_item");
    await h.db
      .prepare("INSERT INTO items (item_id, item_type, reviews_off, created_at, updated_at) VALUES ('p-100', 'podcast', 1, 1, 1)")
      .run();
    expect((await put("user-1", "e-500", { itemType: "episode", parentId: "p-100", rating: 5 })).body.error.code).toBe(
      "reviews_off_for_item"
    );
    await h.db.prepare("UPDATE settings SET value = '[\"cat-2\"]' WHERE key = 'off_categories'").run();
    expect((await put("user-1", "book-2", book(5))).body.error.code).toBe("reviews_off_for_item");
  });
});

describe("text rules", () => {
  beforeEach(async () => {
    await writer(h, "user-1", { "book-1": 900 });
  });

  it("refuses links, contacts and long comments", async () => {
    expect((await put("user-1", "book-1", book(5, "زوروا www.site.com"))).body.error).toMatchObject({
      code: "text_refused_link",
      details: { field: "comment" },
    });
    expect((await put("user-1", "book-1", book(5, "رقمي ٠١٠ ١٢٣ ٤٥٦٧٨"))).body.error.code).toBe("text_refused_contact");
    expect((await put("user-1", "book-1", book(5, "a@b.co"))).body.error.code).toBe("text_refused_contact");
    const long = await put("user-1", "book-1", book(5, "ك".repeat(1001)));
    expect(long.status).toBe(422);
    expect(long.body.error).toMatchObject({ code: "too_long", details: { field: "comment", limit: 1000 } });
    expect((await put("user-1", "book-1", book(5, "ك".repeat(1000)))).status).toBe(200);
  });
});

describe("status decision", () => {
  const base = {
    comment: "x",
    commentChanged: true,
    existing: null,
    wordHit: false,
    holdMode: "off" as const,
    known: true,
    attested: true,
    burstPaused: false,
  };

  it("applies the hold reasons in order", () => {
    const all = { ...base, wordHit: true, existing: { status: "hidden" as const, hold_reason: "flags", removed_reason: null, moderated: 1 }, holdMode: "all" as const, known: false, attested: false, burstPaused: true };
    expect(decideStatus(all).holdReason).toBe("word_list");
    expect(decideStatus({ ...all, wordHit: false }).holdReason).toBe("reedit");
    expect(decideStatus({ ...all, wordHit: false, existing: null }).holdReason).toBe("hold_all");
    expect(decideStatus({ ...all, wordHit: false, existing: null, holdMode: "first" }).holdReason).toBe("first_comment");
    expect(decideStatus({ ...all, wordHit: false, existing: null, holdMode: "first", known: true }).holdReason).toBe("app_check");
    expect(decideStatus({ ...all, wordHit: false, existing: null, holdMode: "off", attested: true }).holdReason).toBe("burst");
    expect(decideStatus(base)).toEqual({ status: "published", holdReason: null, removedReason: null });
  });

  it("never holds a star-only rating", () => {
    expect(
      decideStatus({ ...base, comment: null, commentChanged: false, wordHit: true, holdMode: "all", known: false, attested: false, burstPaused: true })
    ).toEqual({ status: "published", holdReason: null, removedReason: null });
  });

  it("keeps the status of an unchanged comment", () => {
    const existing = { status: "removed" as const, hold_reason: null, removed_reason: "spam", moderated: 1 };
    expect(decideStatus({ ...base, commentChanged: false, existing })).toEqual({
      status: "removed",
      holdReason: null,
      removedReason: "spam",
    });
  });

  it("detects a burst against the item's normal", () => {
    const config = { ...readConfig({} as any), burstMinRatings: 20, burstFactor: 5, burstBaselineDays: 14 };
    expect(isBurst(19, 0, config)).toBe(false);
    expect(isBurst(20, 0, config)).toBe(true);
    expect(isBurst(20, 14 * 5, config)).toBe(false);
    expect(isBurst(25, 14 * 5, config)).toBe(true);
  });
});

describe("holding comments end to end", () => {
  beforeEach(async () => {
    await writer(h, "user-1", { "book-1": 900, "book-2": 900 });
  });

  it("holds a word-list hit", async () => {
    await h.db.prepare("INSERT INTO words (word, kind, added_by, added_at) VALUES ('كلمه', 'word', 'a', 1)").run();
    const response = await put("user-1", "book-1", book(2, "هذه كَلِمَة"));
    expect(response.body.review).toMatchObject({ status: "held", holdReason: "word_list" });
  });

  it("holds every comment in mode all, but not stars", async () => {
    await setSwitches(h.db, true, true, "all");
    expect((await put("user-1", "book-1", book(5, "حسن"))).body.review).toMatchObject({ status: "held", holdReason: "hold_all" });
    const stars = await put("user-1", "book-2", book(4));
    expect(stars.body.review.status).toBe("published");
    expect(stars.body.review.holdReason).toBeUndefined();
    expect(stars.body.stats.stars).toEqual([0, 0, 0, 1, 0]);
  });

  it("in mode first holds an unknown reviewer and publishes a known one", async () => {
    await setSwitches(h.db, true, true, "first");
    expect((await put("user-1", "book-1", book(5, "أول"))).body.review.holdReason).toBe("first_comment");
    await h.db.prepare("UPDATE reviews SET status = 'published', hold_reason = NULL WHERE uid = 'user-1'").run();
    expect((await put("user-1", "book-2", book(5, "ثاني"))).body.review.status).toBe("published");
  });

  it("holds a comment without a valid App Check token", async () => {
    expect((await put("user-1", "book-1", book(5, "حسن"), { appCheck: false })).body.review.holdReason).toBe("app_check");
    expect((await put("user-1", "book-2", book(5, "حسن"), { appCheck: "garbage" })).body.review.holdReason).toBe("app_check");
  });

  it("holds an edited comment that was hidden or removed", async () => {
    await put("user-1", "book-1", book(5, "قديم"));
    await h.db.prepare("UPDATE reviews SET status = 'removed', removed_reason = 'spam' WHERE uid = 'user-1'").run();
    expect((await put("user-1", "book-1", book(5, "جديد"))).body.review).toMatchObject({ status: "held", holdReason: "reedit" });
  });

  it("keeps the status when only the stars change", async () => {
    await setSwitches(h.db, true, true, "all");
    await put("user-1", "book-1", book(5, "نص"));
    await setSwitches(h.db, true, true, "off");
    const edited = await put("user-1", "book-1", book(3, "نص"));
    expect(edited.body.review).toMatchObject({ status: "held", holdReason: "hold_all", rating: 3 });
  });

  it("dates a comment added to a star-only rating from the comment, and does not mark it edited", async () => {
    const stars = await put("user-1", "book-1", book(4));
    vi.setSystemTime(NOW.getTime() + 3 * 86_400_000);
    const added = await put("user-1", "book-1", book(4, "أضفت رأيي لاحقا"));
    expect(added.body.review).toMatchObject({ status: "published", edited: false });
    expect(added.body.review.createdAt).toBeGreaterThan(stars.body.review.createdAt);
    const row = await reviewRow("book-1", "user-1");
    expect(row.published_at).toBe(row.created_at);
    expect(row.published_at).toBe(NOW.getTime() + 3 * 86_400_000);

    vi.setSystemTime(NOW.getTime() + 4 * 86_400_000);
    const edited = await put("user-1", "book-1", book(4, "نص معدل"));
    expect(edited.body.review).toMatchObject({ edited: true, createdAt: added.body.review.createdAt });
    // An edit keeps the comment's place among the newest.
    expect((await reviewRow("book-1", "user-1")).published_at).toBe(row.published_at);
  });

  it("leaves a held first comment over a star-only rating with no publish time", async () => {
    await put("user-1", "book-1", book(4));
    await setSwitches(h.db, true, true, "all");
    vi.setSystemTime(NOW.getTime() + 86_400_000);
    const held = await put("user-1", "book-1", book(4, "حسن"));
    expect(held.body.review).toMatchObject({ status: "held", holdReason: "hold_all" });
    // Approval stamps it then, so it lists as new when it first becomes visible.
    expect((await reviewRow("book-1", "user-1")).published_at).toBeNull();
  });

  it("keeps one review per user and item, and marks it edited", async () => {
    const first = await put("user-1", "book-1", book(5, "أ"));
    vi.setSystemTime(NOW.getTime() + 60_000);
    const second = await put("user-1", "book-1", book(2));
    expect(second.body.review).toMatchObject({ rating: 2, edited: true, createdAt: first.body.review.createdAt });
    expect(second.body.review.comment).toBeUndefined();
    const count = await h.db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE uid = 'user-1'").first<{ n: number }>();
    expect(count!.n).toBe(1);
    expect(second.body.stats).toMatchObject({ stars: [0, 1, 0, 0, 0], commentCount: 0 });
  });
});

describe("stats", () => {
  it("recomputes stars, narration, comments and the average after each write", async () => {
    for (let index = 1; index <= 5; index++) await writer(h, `u${index}`, { "book-1": 900 });
    await put("u1", "book-1", book(5, "a", { narrationRating: 4 }));
    await put("u2", "book-1", book(4, undefined, { narrationRating: 2 }));
    await put("u3", "book-1", book(3, "c"));
    await put("u4", "book-1", book(1));
    const fourth = await stats("book-1");
    expect(fourth).toMatchObject({ stars_1: 1, stars_3: 1, stars_4: 1, stars_5: 1, narration_sum: 6, narration_count: 2, comment_count: 2 });
    const fifth = await put("u5", "book-1", book(2, "e"));
    expect(fifth.body.stats).toEqual({
      stars: [1, 1, 1, 1, 1],
      ratingCount: 5,
      average: 3,
      narration: { average: null, count: 2 },
      commentCount: 3,
    });
    const deleted = await call(h, "DELETE", "/v1/reviews/book-1?type=book", { uid: "u1" });
    expect(deleted.body).toMatchObject({ deleted: true, stats: { stars: [1, 1, 1, 1, 0], commentCount: 2, average: null } });
    const again = await call(h, "DELETE", "/v1/reviews/book-1?type=book", { uid: "u1" });
    expect(again.body.deleted).toBe(false);
  });

  it("counts held and hidden stars but not removed ones", async () => {
    await writer(h, "u1", { "book-1": 900 });
    await writer(h, "u2", { "book-1": 900 });
    await put("u1", "book-1", book(5, "a"), { appCheck: false });
    await put("u2", "book-1", book(1, "b"));
    expect(await stats("book-1")).toMatchObject({ stars_5: 1, stars_1: 1, comment_count: 1 });
    await h.db.prepare("UPDATE reviews SET status = 'removed' WHERE uid = 'u2'").run();
    await put("u1", "book-1", book(4, "a"), { appCheck: false });
    expect(await stats("book-1")).toMatchObject({ stars_4: 1, stars_1: 0, comment_count: 0 });
  });
});

describe("daily limits", () => {
  it("allows DAILY_COMMENTS comments per UTC day, not counting stars or unchanged text", async () => {
    h.env.DAILY_COMMENTS = "2";
    const items: Record<string, number> = {};
    for (let index = 1; index <= 4; index++) {
      addBook(h.world, `b${index}`);
      items[`b${index}`] = 900;
    }
    await writer(h, "user-1", items);
    expect((await put("user-1", "b1", book(5, "a"))).status).toBe(200);
    expect((await put("user-1", "b1", book(4, "a"))).status).toBe(200);
    expect((await put("user-1", "b2", book(5))).status).toBe(200);
    expect((await put("user-1", "b2", book(5, "b"))).status).toBe(200);
    const refused = await put("user-1", "b3", book(5, "c"));
    expect(refused.status).toBe(429);
    const midnight = Date.UTC(2026, 11, 11);
    expect(refused.body.error).toMatchObject({ code: "daily_limit", details: { kind: "comment", limit: 2, resetsAt: midnight } });
    vi.setSystemTime(midnight - 1);
    expect((await put("user-1", "b3", book(5, "c"))).status).toBe(429);
    vi.setSystemTime(midnight);
    expect((await put("user-1", "b3", book(5, "c"))).status).toBe(200);
  });
});

describe("burst pause", () => {
  it("pauses an item, leaves new ratings out of the stats, holds comments, and releases", async () => {
    h.env.BURST_MIN_RATINGS = "5";
    for (let index = 1; index <= 7; index++) await writer(h, `u${index}`, { "book-1": 900 });
    for (let index = 1; index <= 4; index++) await put(`u${index}`, "book-1", book(5));
    const fifth = await put("u5", "book-1", book(1, "هجوم"));
    expect(fifth.body.review).toMatchObject({ status: "held", holdReason: "burst" });
    expect(fifth.body.stats.stars).toEqual([0, 0, 0, 0, 4]);
    const sixth = await put("u6", "book-1", book(1));
    expect(sixth.body.review.status).toBe("published");
    expect(sixth.body.stats.stars).toEqual([0, 0, 0, 0, 4]);
    expect((await h.db.prepare("SELECT burst_paused_at FROM items WHERE item_id = 'book-1'").first<any>()).burst_paused_at).toBe(
      NOW.getTime()
    );

    makeAdminDoc("admin-1");
    const queue = await call(h, "GET", "/admin/queue?tab=bursts", { uid: "admin-1" });
    expect(queue.body.items).toEqual([
      expect.objectContaining({ itemId: "book-1", uncountedRatings: 2, heldComments: 1, pausedAt: NOW.getTime() }),
    ]);
    const released = await call(h, "PUT", "/admin/items/book-1", { uid: "admin-1", body: { itemType: "book", releaseBurst: true } });
    expect(released.status).toBe(200);
    expect(released.body.item.burstPausedAt).toBeNull();
    expect(released.body.stats.stars).toEqual([2, 0, 0, 0, 4]);
    const stillHeld = await reviewRow("book-1", "u5");
    expect(stillHeld.status).toBe("held");
  });

  it("keeps the marker of a deleted held review out of the burst count and out of the release", async () => {
    h.env.BURST_MIN_RATINGS = "5";
    for (let index = 1; index <= 6; index++) await writer(h, `u${index}`, { "book-1": 900 });
    for (let index = 1; index <= 4; index++) await put(`u${index}`, "book-1", book(5));
    await put("u5", "book-1", book(1, "هجوم"));
    await put("u6", "book-1", book(1));
    const removed = await call(h, "DELETE", "/v1/reviews/book-1?type=book", { uid: "u5" });
    expect(removed.body.deleted).toBe(true);
    expect((await reviewRow("book-1", "u5")).status).toBe("deleted");

    makeAdminDoc("admin-1");
    const queue = await call(h, "GET", "/admin/queue?tab=bursts", { uid: "admin-1" });
    expect(queue.body.items).toEqual([expect.objectContaining({ itemId: "book-1", uncountedRatings: 1, heldComments: 0 })]);
    const released = await call(h, "PUT", "/admin/items/book-1", { uid: "admin-1", body: { itemType: "book", releaseBurst: true } });
    expect(released.body.stats.stars).toEqual([1, 0, 0, 0, 4]);
    expect((await reviewRow("book-1", "u5")).counted).toBe(0);
  });
});

describe("names", () => {
  async function setName(uid: string, name: unknown) {
    return call(h, "PUT", "/v1/me/name", { uid, body: { name } });
  }

  it("publishes a clean name and enforces the change interval", async () => {
    await writer(h, "user-1", {});
    const first = await setName("user-1", "  أبو   عمر ");
    expect(first.body.reviewer).toMatchObject({ name: "أبو عمر", nameStatus: "published", pendingName: null, nameChangedAt: NOW.getTime() });
    const soon = await setName("user-1", "أبو زيد");
    expect(soon.status).toBe(429);
    expect(soon.body.error).toMatchObject({ code: "name_too_soon", details: { availableAt: NOW.getTime() + 30 * 86_400_000 } });
    expect((await setName("user-1", "أبو عمر")).status).toBe(200);
    vi.setSystemTime(NOW.getTime() + 30 * 86_400_000);
    expect((await setName("user-1", "أبو زيد")).body.reviewer.name).toBe("أبو زيد");
  });

  it("clears a name at any time, even with posting off", async () => {
    await writer(h, "user-1", {});
    await setName("user-1", "أبو عمر");
    await setSwitches(h.db, false, true);
    expect((await setName("user-1", "أبو زيد")).body.error.code).toBe("posting_off");
    const cleared = await setName("user-1", null);
    expect(cleared.body.reviewer).toMatchObject({ name: null, nameStatus: "none" });
  });

  it("applies the fixed rules", async () => {
    await writer(h, "user-1", {});
    expect((await setName("user-1", "ك".repeat(31))).body.error).toMatchObject({ code: "too_long", details: { field: "name", limit: 30 } });
    expect((await setName("user-1", "site.com")).body.error).toMatchObject({ code: "text_refused_link", details: { field: "name" } });
    expect((await setName("user-1", "0101 2345 678")).body.error.code).toBe("text_refused_contact");
    expect((await setName("user-1", 5)).body.error.code).toBe("invalid_request");
  });

  it("needs terms and refuses the banned", async () => {
    gatedUser(h.world, "user-1");
    expect((await setName("user-1", "أبو عمر")).body.error.code).toBe("terms_required");
    await writer(h, "user-1", {});
    await h.db.prepare("UPDATE reviewers SET banned = 1 WHERE uid = 'user-1'").run();
    expect((await setName("user-1", "أبو عمر")).body.error.code).toBe("banned");
  });

  it("holds a reserved name, a word-list hit, and every name in mode all", async () => {
    await h.db.batch([
      h.db.prepare("INSERT INTO words (word, kind, added_by, added_at) VALUES ('منطوق', 'reserved_name', 'a', 1)"),
      h.db.prepare("INSERT INTO words (word, kind, added_by, added_at) VALUES ('سيء', 'word', 'a', 1)"),
    ]);
    for (const uid of ["u1", "u2", "u3"]) await writer(h, uid, {});
    const reserved = await setName("u1", "فريقُ مَنطوق");
    expect(reserved.body.reviewer).toMatchObject({ name: null, pendingName: "فريقُ مَنطوق", nameStatus: "held" });
    expect((await setName("u2", "رجل سيء")).body.reviewer.nameStatus).toBe("held");
    await setSwitches(h.db, true, true, "all");
    expect((await setName("u3", "أبو عمر")).body.reviewer.nameStatus).toBe("held");
  });

  it("shows no name publicly while it is held", async () => {
    await writer(h, "user-1", { "book-1": 900 });
    await setName("user-1", "أبو عمر");
    await put("user-1", "book-1", book(5, "حسن"));
    await h.db.prepare("UPDATE reviewers SET name_status = 'held', pending_name = 'جديد' WHERE uid = 'user-1'").run();
    const page = await call(h, "GET", "/v1/items/book-1?type=book", { uid: "user-2" });
    expect(page.body.comments[0].name).toBeNull();
  });
});

describe("level", () => {
  it("is stored on each write, hidden when the reviewer asks, and refreshed by GET /v1/me when stale", async () => {
    await writer(h, "user-1", { "book-1": 900 });
    setDoc(h.world, "listener_totals/user-1", { totalSeconds: 6000 * 60 });
    await put("user-1", "book-1", book(5, "حسن"));
    let page = await call(h, "GET", "/v1/items/book-1?type=book", { uid: "user-2" });
    expect(page.body.comments[0].level).toBe(4);
    await call(h, "PUT", "/v1/me/show-level", { uid: "user-1", body: { show: false } });
    page = await call(h, "GET", "/v1/items/book-1?type=book", { uid: "user-2" });
    expect(page.body.comments[0].level).toBeUndefined();
    expect((await call(h, "PUT", "/v1/me/show-level", { uid: "user-1", body: { show: "no" } })).body.error.code).toBe("invalid_request");

    setDoc(h.world, "listener_totals/user-1", { totalSeconds: 90000 * 60 });
    expect((await call(h, "GET", "/v1/me", { uid: "user-1" })).body.reviewer.level).toBe(4);
    vi.setSystemTime(NOW.getTime() + 8 * 86_400_000);
    expect((await call(h, "GET", "/v1/me", { uid: "user-1" })).body.reviewer.level).toBe(7);
  });
});

describe("votes", () => {
  beforeEach(async () => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "book-1", book(5, "مفيد"));
    gatedUser(h.world, "voter");
  });

  async function vote(method: string, uid = "voter", item = "book-1") {
    const reviewerId = await reviewerIdOf(h.db, "author");
    return call(h, method, `/v1/votes/${item}/${reviewerId}`, { uid });
  }

  it("adds one vote, idempotently, and removes it", async () => {
    expect((await vote("PUT")).body).toMatchObject({ voted: true, helpfulCount: 1 });
    expect((await vote("PUT")).body.helpfulCount).toBe(1);
    const daily = await h.db.prepare("SELECT count FROM daily_counts WHERE uid = 'voter' AND kind = 'vote'").first<any>();
    expect(daily.count).toBe(1);
    const me = await call(h, "GET", "/v1/me", { uid: "voter" });
    expect(me.body.votes).toEqual([{ itemId: "book-1", reviewerId: await reviewerIdOf(h.db, "author") }]);
    expect((await vote("DELETE")).body).toMatchObject({ voted: false, helpfulCount: 0 });
    expect((await vote("DELETE")).body.helpfulCount).toBe(0);
  });

  it("refuses own comment, missing comment, ungated voter and switches", async () => {
    expect((await vote("PUT", "author")).body.error.code).toBe("own_review");
    expect((await vote("PUT", "voter", "book-2")).body.error.code).toBe("not_found");
    gatedUser(h.world, "poor", {}, 10);
    expect((await vote("PUT", "poor")).body.error.code).toBe("not_enough_listening_total");
    await setSwitches(h.db, true, false);
    expect((await vote("PUT")).body.error.code).toBe("reading_off");
    await setSwitches(h.db, false, true);
    expect((await vote("PUT")).body.error.code).toBe("posting_off");
    expect((await vote("DELETE")).status).toBe(200);
  });

  it("applies the daily vote limit", async () => {
    h.env.DAILY_VOTES = "0";
    expect((await vote("PUT")).body.error).toMatchObject({ code: "daily_limit", details: { kind: "vote" } });
  });
});

describe("flags", () => {
  async function flag(uid: string, reason = "abuse") {
    return call(h, "POST", "/v1/flags", {
      uid,
      body: { itemId: "book-1", reviewerId: await reviewerIdOf(h.db, "author"), reason },
    });
  }

  beforeEach(async () => {
    await writer(h, "author", { "book-1": 900 });
    await put("author", "book-1", book(1, "رأي"));
    for (const uid of ["f1", "f2", "f3", "f4"]) gatedUser(h.world, uid);
  });

  it("hides a comment at the threshold; a restored one stays", async () => {
    expect((await flag("f1")).body).toEqual({ flagged: true, switches: expect.any(Object) });
    expect((await flag("f1")).status).toBe(200);
    await flag("f2", "spam");
    expect((await reviewRow("book-1", "author")).status).toBe("published");
    await flag("f3");
    const hidden = await reviewRow("book-1", "author");
    expect(hidden).toMatchObject({ status: "hidden", hold_reason: "flags", flag_count: 3 });
    expect(await stats("book-1")).toMatchObject({ stars_1: 1, comment_count: 0 });

    makeAdminDoc("admin-1");
    const restored = await call(h, "POST", `/admin/reviews/book-1/${await reviewerIdOf(h.db, "author")}`, {
      uid: "admin-1",
      body: { action: "restore" },
    });
    expect(restored.body.review).toMatchObject({ status: "published", restoredByAdmin: true, flagCount: 0 });
    await flag("f4");
    expect((await reviewRow("book-1", "author")).status).toBe("published");
    const rejected = await h.db.prepare("SELECT uid, rejected_flags FROM reviewers WHERE uid IN ('f1','f2','f3') ORDER BY uid").all<any>();
    expect(rejected.results.map((row: any) => row.rejected_flags)).toEqual([1, 1, 1]);
  });

  it("stops counting flags from a user with too many rejected flags", async () => {
    await call(h, "POST", "/v1/me/terms", { uid: "f1", body: {} });
    await h.db.prepare("UPDATE reviewers SET rejected_flags = 3 WHERE uid = 'f1'").run();
    await flag("f1");
    await flag("f2");
    await flag("f3");
    expect(await reviewRow("book-1", "author")).toMatchObject({ status: "published", flag_count: 2 });
    const row = await h.db.prepare("SELECT counted FROM flags WHERE flagger_uid = 'f1'").first<any>();
    expect(row.counted).toBe(0);
  });

  it("refuses bad reasons, own comments and ungated flaggers", async () => {
    expect((await flag("f1", "rude")).body.error.details.field).toBe("reason");
    expect((await flag("author")).body.error.code).toBe("own_review");
    gatedUser(h.world, "poor", {}, 0);
    expect((await flag("poor")).body.error.code).toBe("not_enough_listening_total");
    h.env.DAILY_FLAGS = "0";
    expect((await flag("f1")).body.error.code).toBe("daily_limit");
  });
});

describe("blocks", () => {
  it("lists blocks newest first with the name the public sees: null when held, rejected, unset or gone", async () => {
    for (const uid of ["named", "held", "rejected", "unnamed", "gone"]) await writer(h, uid, {});
    await call(h, "PUT", "/v1/me/name", { uid: "named", body: { name: "أبو عمر" } });
    await call(h, "PUT", "/v1/me/name", { uid: "held", body: { name: "أبو زيد" } });
    await call(h, "PUT", "/v1/me/name", { uid: "rejected", body: { name: "أبو بكر" } });
    await h.db.batch([
      h.db.prepare("UPDATE reviewers SET name_status = 'held', pending_name = 'جديد' WHERE uid = 'held'"),
      h.db.prepare("UPDATE reviewers SET name = NULL, name_status = 'rejected' WHERE uid = 'rejected'"),
    ]);
    const ids: Record<string, string> = {};
    for (const [index, uid] of ["named", "held", "rejected", "unnamed", "gone"].entries()) {
      ids[uid] = await reviewerIdOf(h.db, uid);
      vi.setSystemTime(NOW.getTime() + index * 1000);
      await call(h, "PUT", `/v1/blocks/${ids[uid]}`, { uid: "user-1" });
    }
    expect((await call(h, "PUT", `/v1/blocks/${ids.held}`, { uid: "user-1" })).body.reviewer).toEqual({ reviewerId: ids.held, name: null });
    await h.db.prepare("DELETE FROM reviewers WHERE uid = 'gone'").run();
    const blocks = (await call(h, "GET", "/v1/me", { uid: "user-1" })).body.blocks;
    expect(blocks).toEqual([
      { reviewerId: ids.gone, name: null },
      { reviewerId: ids.unnamed, name: null },
      { reviewerId: ids.rejected, name: null },
      { reviewerId: ids.held, name: null },
      { reviewerId: ids.named, name: "أبو عمر" },
    ]);
  });

  it("blocks and unblocks idempotently and lists blocks in /v1/me", async () => {
    await writer(h, "author", { "book-1": 900 });
    const reviewerId = await reviewerIdOf(h.db, "author");
    await call(h, "PUT", "/v1/me/name", { uid: "author", body: { name: "أبو عمر" } });
    const blocked = await call(h, "PUT", `/v1/blocks/${reviewerId}`, { uid: "user-1" });
    expect(blocked.body).toEqual({ reviewerId, blocked: true, reviewer: { reviewerId, name: "أبو عمر" }, switches: expect.any(Object) });
    await call(h, "PUT", `/v1/blocks/${reviewerId}`, { uid: "user-1" });
    expect((await call(h, "GET", "/v1/me", { uid: "user-1" })).body.blocks).toEqual([{ reviewerId, name: "أبو عمر" }]);
    expect((await call(h, "PUT", "/v1/blocks/r_missing", { uid: "user-1" })).body.error.code).toBe("not_found");
    expect((await call(h, "PUT", `/v1/blocks/${reviewerId}`, { uid: "author" })).body.error.code).toBe("invalid_request");
    await setSwitches(h.db, false, false);
    expect((await call(h, "DELETE", `/v1/blocks/${reviewerId}`, { uid: "user-1" })).body.blocked).toBe(false);
    expect((await call(h, "GET", "/v1/me", { uid: "user-1" })).body.blocks).toEqual([]);
  });
});

function makeAdminDoc(uid: string) {
  setDoc(h.world, `users_adminv2/${uid}`, { active: true, role: "admin" });
}
