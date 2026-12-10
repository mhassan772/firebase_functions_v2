import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { utcDay } from "../src/config";
import { cleanup } from "../src/handlers/service";
import { handleRequest } from "../src/router";
import { addBook, call, gatedUser, Harness, makeAdmin, NOW, resetHarness, reviewerIdOf, setDoc, setSwitches, startHarness, writer } from "./helpers";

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
  addBook(h.world, "book-1");
  addBook(h.world, "book-2");
  makeAdmin(h.world, "admin-1");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const admin = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
  call(h, method, path, { uid: "admin-1", body, headers });

async function review(uid: string, itemId: string, rating: number, comment?: string) {
  const response = await call(h, "PUT", `/v1/reviews/${itemId}`, {
    uid,
    body: { itemType: "book", rating, ...(comment ? { comment } : {}) },
  });
  if (response.status !== 200) throw new Error(JSON.stringify(response.body));
  return response.body;
}

async function logRows() {
  return (await h.db.prepare("SELECT admin_uid, action, target, details FROM admin_log ORDER BY id").all<any>()).results;
}

describe("admin access", () => {
  it("allows only active users with an allowed role", async () => {
    expect((await admin("GET", "/admin/counts")).status).toBe(200);
    expect((await call(h, "GET", "/admin/counts", { uid: null })).body.error.code).toBe("unauthenticated");
    expect((await call(h, "GET", "/admin/counts", { uid: "admin-1", anonymous: true })).body.error.code).toBe("forbidden");
    expect((await call(h, "GET", "/admin/counts", { uid: "nobody" })).status).toBe(403);
    makeAdmin(h.world, "dev-1", "developer");
    expect((await call(h, "GET", "/admin/counts", { uid: "dev-1" })).body.error.code).toBe("forbidden");
    setDoc(h.world, "users_adminv2/inactive", { active: false, role: "admin" });
    expect((await call(h, "GET", "/admin/counts", { uid: "inactive" })).status).toBe(403);
    setDoc(h.world, "users_adminv2/listed", { active: true, role: "admin", roles: ["developer"] });
    expect((await call(h, "GET", "/admin/counts", { uid: "listed" })).status).toBe(403);
    setDoc(h.world, "users_adminv2/both", { active: true, roles: ["developer", "admin"] });
    expect((await call(h, "GET", "/admin/counts", { uid: "both" })).status).toBe(200);
  });

  it("reads the allowed roles from ADMIN_ROLES", async () => {
    h.env.ADMIN_ROLES = "admin,developer";
    makeAdmin(h.world, "dev-1", "developer");
    expect((await call(h, "GET", "/admin/counts", { uid: "dev-1" })).status).toBe(200);
  });

  it("answers CORS only for allowed origins", async () => {
    const allowed = await admin("GET", "/admin/counts", undefined, { origin: "https://portal.test" });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://portal.test");
    expect(allowed.headers.get("vary")).toBe("Origin");
    const refused = await admin("GET", "/admin/counts", undefined, { origin: "https://evil.test" });
    expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    const error = await call(h, "GET", "/admin/counts", { uid: null, headers: { origin: "http://localhost:5173" } });
    expect(error.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(error.body.switches).toBeUndefined();

    const preflight = await handleRequest(
      new Request("https://reviews.test/admin/queue", { method: "OPTIONS", headers: { origin: "https://portal.test" } }),
      h.env
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, PUT, POST, DELETE, OPTIONS");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type");
    const foreign = await handleRequest(
      new Request("https://reviews.test/admin/queue", { method: "OPTIONS", headers: { origin: "https://evil.test" } }),
      h.env
    );
    expect(foreign.status).toBe(204);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("queue and review actions", () => {
  beforeEach(async () => {
    for (const uid of ["u1", "u2", "u3"]) await writer(h, uid, { "book-1": 900, "book-2": 900 });
  });

  it("lists held comments only, publishes them, and logs the action", async () => {
    await setSwitches(h.db, true, true, "all");
    await review("u1", "book-1", 5, "معلق");
    await review("u2", "book-1", 4);
    const queue = await admin("GET", "/admin/queue?tab=held");
    expect(queue.body.items).toHaveLength(1);
    expect(queue.body.counts).toEqual({ held: 1, hidden: 0, names: 0, bursts: 0 });
    const item = queue.body.items[0];
    expect(item).toMatchObject({
      itemId: "book-1",
      status: "held",
      holdReason: "hold_all",
      comment: "معلق",
      item: { title: "Book book-1", reviewsOff: false },
      reviewer: { name: null, level: 1, showLevel: true, banned: false, rejectedFlags: 0 },
      flagReasons: {},
    });
    expect(JSON.stringify(item)).not.toContain('"u1"');

    const reviewerId = await reviewerIdOf(h.db, "u1");
    const published = await admin("POST", `/admin/reviews/book-1/${reviewerId}`, { action: "publish" });
    expect(published.body.review).toMatchObject({ status: "published", publishedAt: NOW.getTime() });
    expect((await admin("POST", `/admin/reviews/book-1/${reviewerId}`, { action: "publish" })).body.error).toMatchObject({
      code: "invalid_state",
      details: { status: "published" },
    });
    expect(await logRows()).toEqual([{ admin_uid: "admin-1", action: "review.publish", target: `book-1/${reviewerId}`, details: null }]);
    const recent = await admin("GET", "/admin/queue?tab=recent");
    expect(recent.body.items.map((entry: any) => entry.comment)).toEqual(["معلق"]);
  });

  it("removes with or without a reason, and restores", async () => {
    await review("u1", "book-1", 5, "أ");
    await review("u2", "book-1", 3, "ب");
    const id1 = await reviewerIdOf(h.db, "u1");
    const id2 = await reviewerIdOf(h.db, "u2");
    const removed = await admin("POST", `/admin/reviews/book-1/${id1}`, { action: "remove", reason: "spam" });
    expect(removed.body.review).toMatchObject({ status: "removed", removedReason: "spam" });
    expect((await admin("POST", `/admin/reviews/book-1/${id2}`, { action: "remove", reason: null })).body.review.removedReason).toBeNull();
    expect((await admin("POST", `/admin/reviews/book-1/${id2}`, { action: "remove", reason: "rude" })).body.error.code).toBe("invalid_request");
    const stats = await call(h, "GET", "/v1/items/book-1?type=book");
    expect(stats.body.stats.ratingCount).toBe(0);
    const restored = await admin("POST", `/admin/reviews/book-1/${id1}`, { action: "restore" });
    expect(restored.body.review).toMatchObject({ status: "published", removedReason: null, restoredByAdmin: true });
    expect((await admin("POST", `/admin/reviews/book-1/r_none`, { action: "restore" })).body.error.code).toBe("not_found");
    expect((await admin("POST", `/admin/reviews/book-1/${id1}`, { action: "hide" })).body.error.details.field).toBe("action");
    expect((await logRows()).map((row: any) => row.action)).toEqual(["review.remove", "review.remove", "review.restore"]);
    expect((await logRows())[0].details).toBe('{"reason":"spam"}');
  });

  it("shows hidden comments with their flag reasons", async () => {
    await review("u1", "book-1", 1, "سيء");
    const id = await reviewerIdOf(h.db, "u1");
    for (const [uid, reason] of [["f1", "abuse"], ["f2", "abuse"], ["f3", "spam"]]) {
      gatedUser(h.world, uid);
      await call(h, "POST", "/v1/flags", { uid, body: { itemId: "book-1", reviewerId: id, reason } });
    }
    const hidden = await admin("GET", "/admin/queue?tab=hidden");
    expect(hidden.body.items[0]).toMatchObject({ status: "hidden", holdReason: "flags", flagCount: 3, flagReasons: { abuse: 2, spam: 1 } });
    await admin("POST", `/admin/reviews/book-1/${id}`, { action: "remove" });
    const outcomes = await h.db.prepare("SELECT DISTINCT outcome FROM flags").all<any>();
    expect(outcomes.results).toEqual([{ outcome: "upheld" }]);
  });

  it("pages the queue with a cursor", async () => {
    await setSwitches(h.db, true, true, "all");
    for (const [uid, item] of [["u1", "book-1"], ["u2", "book-1"], ["u3", "book-2"]] as const) {
      vi.setSystemTime(NOW.getTime() + Number(uid.slice(1)) * 1000);
      await review(uid, item, 4, `${uid}`);
    }
    const first = await admin("GET", "/admin/queue?tab=held&limit=2");
    expect(first.body.items.map((entry: any) => entry.comment)).toEqual(["u1", "u2"]);
    const second = await admin("GET", `/admin/queue?tab=held&limit=2&cursor=${first.body.nextCursor}`);
    expect(second.body.items.map((entry: any) => entry.comment)).toEqual(["u3"]);
    expect(second.body.nextCursor).toBeNull();
    expect((await admin("GET", `/admin/queue?tab=recent&cursor=${first.body.nextCursor}`)).body.error.code).toBe("bad_cursor");
    expect((await admin("GET", "/admin/queue?tab=other")).body.error.details.field).toBe("tab");
  });
});

describe("reviewer actions", () => {
  beforeEach(async () => {
    for (const uid of ["u1", "u2"]) await writer(h, uid, { "book-1": 900, "book-2": 900 });
  });

  it("ban removes a reviewer from reads and stats; unban restores", async () => {
    await review("u1", "book-1", 5, "أ");
    await review("u1", "book-2", 5);
    await review("u2", "book-1", 1, "ب");
    const id = await reviewerIdOf(h.db, "u1");
    const banned = await admin("POST", `/admin/reviewers/${id}`, { action: "ban" });
    expect(banned.body.reviewer).toMatchObject({ banned: true, bannedAt: NOW.getTime(), reviewCount: 2 });
    const page = await call(h, "GET", "/v1/items/book-1?type=book");
    expect(page.body.comments.map((comment: any) => comment.comment)).toEqual(["ب"]);
    expect(page.body.stats.stars).toEqual([1, 0, 0, 0, 0]);
    expect((await call(h, "GET", "/v1/summary")).body.items).toEqual({ "book-1": [1, 0, 0, 0, 0] });
    expect((await admin("GET", "/admin/queue?tab=banned")).body.items.map((entry: any) => entry.reviewerId)).toEqual([id]);

    await admin("POST", `/admin/reviewers/${id}`, { action: "unban" });
    expect((await call(h, "GET", "/v1/items/book-1?type=book")).body.stats.stars).toEqual([1, 0, 0, 0, 1]);
    expect((await logRows()).map((row: any) => row.action)).toEqual(["reviewer.ban", "reviewer.unban"]);
  });

  it("approves and rejects held names", async () => {
    await setSwitches(h.db, true, true, "all");
    await call(h, "PUT", "/v1/me/name", { uid: "u1", body: { name: "أبو عمر" } });
    await call(h, "PUT", "/v1/me/name", { uid: "u2", body: { name: "منطوق" } });
    const names = await admin("GET", "/admin/queue?tab=names");
    expect(names.body.items.map((entry: any) => entry.pendingName)).toEqual(["أبو عمر", "منطوق"]);
    expect(names.body.items[0]).toMatchObject({ nameStatus: "held", reviewCount: 0, nameChangedAt: NOW.getTime() });
    const id1 = await reviewerIdOf(h.db, "u1");
    const id2 = await reviewerIdOf(h.db, "u2");
    expect((await admin("POST", `/admin/reviewers/${id1}`, { action: "approve_name" })).body.reviewer).toMatchObject({
      name: "أبو عمر",
      nameStatus: "published",
      pendingName: null,
    });
    expect((await admin("POST", `/admin/reviewers/${id2}`, { action: "reject_name" })).body.reviewer).toMatchObject({
      name: null,
      nameStatus: "rejected",
      nameChangedAt: null,
    });
    expect((await admin("POST", `/admin/reviewers/${id2}`, { action: "reject_name" })).body.error.code).toBe("invalid_state");
    await setSwitches(h.db, true, true, "off");
    expect((await call(h, "PUT", "/v1/me/name", { uid: "u2", body: { name: "أبو زيد" } })).body.reviewer.nameStatus).toBe("published");
  });

  it("shows one reviewer with their reviews", async () => {
    await review("u1", "book-1", 5, "أ");
    const id = await reviewerIdOf(h.db, "u1");
    const response = await admin("GET", `/admin/reviewers/${id}`);
    expect(response.body.reviewer).toMatchObject({ reviewerId: id, reviewCount: 1 });
    expect(response.body.reviews[0]).toMatchObject({ itemId: "book-1", comment: "أ" });
    expect((await admin("GET", "/admin/reviewers/r_none")).status).toBe(404);
  });
});

describe("settings, words and items", () => {
  it("reads and changes settings, validating every field", async () => {
    const before = await admin("GET", "/admin/settings");
    expect(before.body.settings).toEqual({ postingEnabled: true, readingEnabled: true, holdMode: "off", offCategories: [] });
    expect(before.body.config).toMatchObject({ flagHideCount: 3, burstBaselineDays: 14, gateTotalSeconds: 36000 });
    const changed = await admin("PUT", "/admin/settings", { postingEnabled: false, holdMode: "first", offCategories: ["c", "c"] });
    expect(changed.body.settings).toEqual({ postingEnabled: false, readingEnabled: true, holdMode: "first", offCategories: ["c"] });
    expect((await call(h, "GET", "/v1/summary")).body.switches).toEqual({ posting: false, reading: true, holdMode: "first" });
    expect((await admin("PUT", "/admin/settings", { holdMode: "some" })).body.error.details.field).toBe("holdMode");
    expect((await admin("PUT", "/admin/settings", { readingEnabled: "yes" })).body.error.details.field).toBe("readingEnabled");
    expect((await admin("PUT", "/admin/settings", { offCategories: [""] })).body.error.details.field).toBe("offCategories");
    expect((await logRows()).map((row: any) => row.action)).toEqual(["settings.update"]);
  });

  it("adds and removes words, stored cleaned", async () => {
    const added = await admin("PUT", "/admin/words", {
      add: [
        { word: "  كَلِمَـة  ", kind: "word" },
        { word: "Mantooq", kind: "reserved_name" },
      ],
    });
    expect(added.body.words).toEqual([
      { word: "mantooq", kind: "reserved_name", addedBy: "admin-1", addedAt: NOW.getTime() },
      { word: "كلمه", kind: "word", addedBy: "admin-1", addedAt: NOW.getTime() },
    ]);
    const removed = await admin("PUT", "/admin/words", { remove: [{ word: "كلمة", kind: "word" }, { word: "absent", kind: "word" }] });
    expect(removed.body.words.map((entry: any) => entry.word)).toEqual(["mantooq"]);
    expect((await admin("PUT", "/admin/words", { add: [{ word: "!!!", kind: "word" }] })).body.error.code).toBe("invalid_request");
    expect((await admin("PUT", "/admin/words", { add: [{ word: "x", kind: "bad" }] })).body.error.code).toBe("invalid_request");
    expect((await admin("GET", "/admin/words")).body.words).toHaveLength(1);
    expect((await logRows()).map((row: any) => row.details)).toEqual(['{"added":2,"removed":0}', '{"added":0,"removed":2}']);

    await writer(h, "u1", {});
    expect((await call(h, "PUT", "/v1/me/name", { uid: "u1", body: { name: "Mantoooq Team" } })).body.reviewer.nameStatus).toBe("held");
  });

  it("switches reviews off for an item nobody reviewed, and refuses a mismatched type", async () => {
    const off = await admin("PUT", "/admin/items/p-77", { itemType: "podcast", parentId: null, reviewsOff: true });
    expect(off.body.item).toEqual({
      itemId: "p-77",
      itemType: "podcast",
      parentId: null,
      title: null,
      image: null,
      reviewsOff: true,
      burstPausedAt: null,
    });
    expect((await admin("PUT", "/admin/items/p-77", { itemType: "book" })).body.error.code).toBe("invalid_item_id");
    expect((await admin("PUT", "/admin/items/e-77", { itemType: "episode", parentId: "p-1" })).status).toBe(200);
    expect((await admin("PUT", "/admin/items/e-77", { itemType: "episode", parentId: "p-2" })).body.error.code).toBe("type_mismatch");
    h.world.podcasts[77] = { title: "P77" };
    gatedUser(h.world, "u1", { "p-77": 900 });
    expect((await call(h, "PUT", "/v1/reviews/p-77", { uid: "u1", body: { itemType: "podcast", rating: 5 } })).body.error.code).toBe(
      "reviews_off_for_item"
    );
    await admin("PUT", "/admin/items/p-77", { itemType: "podcast", reviewsOff: false });
    const allowed = await call(h, "PUT", "/v1/reviews/p-77", { uid: "u1", body: { itemType: "podcast", rating: 5 } });
    expect(allowed.body.review.item.title).toBe("P77");
  });
});

describe("service route", () => {
  const remove = (uid: string, key = "service-secret") =>
    call(h, "DELETE", `/service/users/${uid}`, { uid: null, headers: { "x-service-key": key } });

  it("needs the service key", async () => {
    expect((await call(h, "DELETE", "/service/users/u1", { uid: null })).body.error.code).toBe("unauthenticated");
    expect((await remove("u1", "wrong")).status).toBe(403);
    expect((await remove("u1")).body.switches).toBeUndefined();
  });

  it("deletes everything of a user, recomputes stats, and is idempotent", async () => {
    for (const uid of ["u1", "u2"]) await writer(h, uid, { "book-1": 900, "book-2": 900 });
    await review("u1", "book-1", 5, "أ");
    await review("u1", "book-2", 4);
    await review("u2", "book-1", 3, "ب");
    const id1 = await reviewerIdOf(h.db, "u1");
    const id2 = await reviewerIdOf(h.db, "u2");
    await call(h, "PUT", `/v1/votes/book-1/${id1}`, { uid: "u2" });
    await call(h, "PUT", `/v1/votes/book-1/${id2}`, { uid: "u1" });
    await call(h, "POST", "/v1/flags", { uid: "u1", body: { itemId: "book-1", reviewerId: id2, reason: "spam" } });
    await call(h, "PUT", `/v1/blocks/${id2}`, { uid: "u1" });
    await call(h, "PUT", `/v1/blocks/${id1}`, { uid: "u2" });

    const first = await remove("u1");
    expect(first.body).toEqual({ deleted: { reviews: 2, votes: 1, flags: 1, blocks: 2, reviewer: 1 } });
    for (const table of ["reviews", "reviewers", "daily_counts"]) {
      const row = await h.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE uid = 'u1'`).first<any>();
      expect(row.n, table).toBe(0);
    }
    const u2 = await h.db.prepare("SELECT helpful_count, flag_count FROM reviews WHERE uid = 'u2'").first<any>();
    expect(u2).toEqual({ helpful_count: 0, flag_count: 0 });
    expect((await h.db.prepare("SELECT COUNT(*) AS n FROM blocks").first<any>()).n).toBe(0);
    expect((await h.db.prepare("SELECT COUNT(*) AS n FROM votes").first<any>()).n).toBe(0);
    expect((await call(h, "GET", "/v1/items/book-1?type=book")).body.stats.stars).toEqual([0, 0, 1, 0, 0]);
    expect((await call(h, "GET", "/v1/summary")).body.items).toEqual({ "book-1": [0, 0, 1, 0, 0] });

    expect((await remove("u1")).body).toEqual({ deleted: { reviews: 0, votes: 0, flags: 0, blocks: 0, reviewer: 0 } });
  });
});

describe("cron cleanup", () => {
  it("drops old daily and per-item counters", async () => {
    const today = utcDay(NOW.getTime());
    await h.db.batch([
      h.db.prepare("INSERT INTO daily_counts (day, uid, kind, count) VALUES (?1, 'a', 'vote', 1)").bind(today),
      h.db.prepare("INSERT INTO daily_counts (day, uid, kind, count) VALUES (?1, 'a', 'vote', 1)").bind(today - 1),
      h.db.prepare("INSERT INTO daily_counts (day, uid, kind, count) VALUES (?1, 'a', 'vote', 1)").bind(today - 2),
      h.db.prepare("INSERT INTO item_day_counts (item_id, day, ratings) VALUES ('b', ?1, 1)").bind(today - 15),
      h.db.prepare("INSERT INTO item_day_counts (item_id, day, ratings) VALUES ('b', ?1, 1)").bind(today - 16),
    ]);
    await cleanup(h.db, NOW.getTime(), 14);
    expect((await h.db.prepare("SELECT day FROM daily_counts ORDER BY day").all<any>()).results.map((row: any) => row.day)).toEqual([
      today - 1,
      today,
    ]);
    expect((await h.db.prepare("SELECT day FROM item_day_counts").all<any>()).results).toEqual([{ day: today - 15 }]);
  });
});
