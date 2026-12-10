import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addBook, call, gatedUser, Harness, NOW, resetHarness, reviewerIdOf, setSwitches, startHarness, writer } from "./helpers";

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
  for (const guid of ["book-1", "book-2", "book-3"]) addBook(h.world, guid, { category: guid === "book-3" ? "cat-3" : "cat-1" });
  h.world.podcasts[100] = { title: "Podcast 100", image: "https://img.test/p.jpg" };
  h.world.episodes[500] = { feedId: 100, title: "Episode 500" };
  h.world.episodes[501] = { feedId: 100, title: "Episode 501" };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function review(uid: string, itemId: string, rating: number, comment?: string) {
  const body: Record<string, unknown> =
    itemId.startsWith("e-") ? { itemType: "episode", parentId: "p-100" } : itemId.startsWith("p-") ? { itemType: "podcast" } : { itemType: "book" };
  const response = await call(h, "PUT", `/v1/reviews/${itemId}`, { uid, body: { ...body, rating, ...(comment ? { comment } : {}) } });
  if (response.status !== 200) throw new Error(JSON.stringify(response.body));
  return response;
}

async function seedUsers(count: number) {
  for (let index = 1; index <= count; index++) {
    await writer(h, `u${index}`, { "book-1": 900, "book-2": 900, "book-3": 900, "p-100": 900 });
  }
}

describe("switches and routing", () => {
  it("puts switches on every public response, including errors", async () => {
    const responses = [
      await call(h, "GET", "/v1/summary"),
      await call(h, "GET", "/v1/latest"),
      await call(h, "GET", "/v1/items/book-1?type=book"),
      await call(h, "GET", "/v1/me"),
      await call(h, "GET", "/v1/items/book-1"),
      await call(h, "GET", "/v1/nope"),
      await call(h, "POST", "/v1/summary"),
      await call(h, "GET", "/v1/summary", { uid: null }),
    ];
    for (const response of responses) {
      expect(response.body.switches).toEqual({ posting: true, reading: true, holdMode: "off" });
    }
    expect(responses[4].body.error).toMatchObject({ code: "invalid_request", details: { field: "type" } });
    expect(responses[5].status).toBe(404);
    expect(responses[6].status).toBe(405);
    expect(responses[6].body.error.code).toBe("method_not_allowed");
    expect(responses[7].status).toBe(401);
    expect(responses[0].headers.get("cache-control")).toBe("private, max-age=3600");
    expect(responses[1].headers.get("cache-control")).toBe("no-store");
  });

  it("lets anonymous users read and sends no CORS headers on public routes", async () => {
    const response = await call(h, "GET", "/v1/latest", { uid: "guest", anonymous: true, headers: { origin: "https://portal.test" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("returns empty data when reading is off", async () => {
    await seedUsers(1);
    await review("u1", "book-1", 5, "حسن");
    await setSwitches(h.db, true, false);
    expect((await call(h, "GET", "/v1/summary")).body.items).toEqual({});
    expect((await call(h, "GET", "/v1/latest")).body.comments).toEqual([]);
    const item = await call(h, "GET", "/v1/items/book-1?type=book");
    expect(item.body).toMatchObject({ stats: null, comments: [], nextCursor: null, switches: { reading: false } });
    expect((await call(h, "GET", "/v1/me", { uid: "u1" })).body.reviews).toHaveLength(1);
  });
});

describe("GET /v1/summary", () => {
  it("returns star counts of books and podcasts, without episodes, off items or off categories", async () => {
    await seedUsers(2);
    await review("u1", "book-1", 5);
    await review("u2", "book-1", 3, "متوسط");
    await review("u1", "book-3", 4);
    await review("u1", "p-100", 2);
    await review("u1", "e-500", 1);
    await review("u1", "book-2", 4);
    await h.db.prepare("UPDATE items SET reviews_off = 1 WHERE item_id = 'book-2'").run();
    await h.db.prepare("UPDATE settings SET value = '[\"cat-3\"]' WHERE key = 'off_categories'").run();
    const response = await call(h, "GET", "/v1/summary", { uid: "guest", anonymous: true });
    expect(response.body.items).toEqual({ "book-1": [0, 0, 1, 0, 1], "p-100": [0, 1, 0, 0, 0] });
    expect(response.body.generatedAt).toBe(NOW.getTime());
    expect(response.body.config).toMatchObject({ gateTotalSeconds: 36000, minRatingsForAverage: 5, maxNameChars: 30 });
  });
});

describe("GET /v1/items", () => {
  it("shows only published comments of reviewers who are not banned", async () => {
    await seedUsers(4);
    await review("u1", "book-1", 5, "منشور");
    await review("u2", "book-1", 4, "معلق");
    await review("u3", "book-1", 3);
    await review("u4", "book-1", 2, "محظور");
    await h.db.prepare("UPDATE reviews SET status = 'held', hold_reason = 'hold_all' WHERE uid = 'u2'").run();
    await h.db.prepare("UPDATE reviewers SET banned = 1 WHERE uid = 'u4'").run();
    const response = await call(h, "GET", "/v1/items/book-1?type=book");
    expect(response.body.comments.map((comment: any) => comment.comment)).toEqual(["منشور"]);
    expect(response.body.item).toMatchObject({ itemId: "book-1", itemType: "book", title: "Book book-1", reviewsOff: false });
    const comment = response.body.comments[0];
    expect(Object.keys(comment).sort()).toEqual(
      ["itemId", "itemType", "reviewerId", "name", "level", "rating", "comment", "listenedSeconds", "finished", "helpfulCount", "createdAt", "updatedAt", "edited"].sort()
    );
    expect(comment.reviewerId).toMatch(/^r_[0-9a-f]{16}$/);
  });

  it("returns null item and zero stats for an item nobody reviewed", async () => {
    const response = await call(h, "GET", "/v1/items/p-999?type=podcast");
    expect(response.body).toMatchObject({ item: null, comments: [], nextCursor: null, episodes: [] });
    expect(response.body.stats).toEqual({ stars: [0, 0, 0, 0, 0], ratingCount: 0, average: null, commentCount: 0 });
  });

  it("shows a podcast's own and episode comments, labelled, with episode stats", async () => {
    await seedUsers(3);
    await review("u1", "p-100", 5, "بودكاست");
    await review("u2", "e-500", 4, "حلقة");
    await review("u3", "e-501", 2);
    const response = await call(h, "GET", "/v1/items/p-100?type=podcast");
    expect(response.body.comments).toHaveLength(2);
    const episode = response.body.comments.find((comment: any) => comment.itemType === "episode");
    expect(episode).toMatchObject({ itemId: "e-500", parentId: "p-100", episode: { itemId: "e-500", title: "Episode 500" } });
    expect(response.body.comments.find((comment: any) => comment.itemType === "podcast").episode).toBeUndefined();
    expect(response.body.stats).toMatchObject({ stars: [0, 0, 0, 0, 1], commentCount: 1 });
    expect(response.body.stats.narration).toBeUndefined();
    expect(response.body.episodes.map((entry: any) => entry.itemId).sort()).toEqual(["e-500", "e-501"]);
    const episodePage = await call(h, "GET", "/v1/items/e-500?type=episode");
    expect(episodePage.body.comments.map((comment: any) => comment.comment)).toEqual(["حلقة"]);
    expect(episodePage.body.episodes).toBeUndefined();
  });

  it("returns no stats and no comments when reviews are off for the item, its podcast or its category", async () => {
    await seedUsers(1);
    await review("u1", "book-3", 5, "أ");
    await review("u1", "e-500", 5, "ب");
    await review("u1", "p-100", 5, "ج");
    await h.db.prepare("UPDATE settings SET value = '[\"cat-3\"]' WHERE key = 'off_categories'").run();
    const off = await call(h, "GET", "/v1/items/book-3?type=book");
    expect(off.body).toMatchObject({ stats: null, comments: [], item: { reviewsOff: true } });
    await h.db.prepare("UPDATE items SET reviews_off = 1 WHERE item_id = 'p-100'").run();
    expect((await call(h, "GET", "/v1/items/e-500?type=episode")).body).toMatchObject({ stats: null, item: { reviewsOff: true } });
    expect((await call(h, "GET", "/v1/latest")).body.comments).toEqual([]);
  });

  it("validates sort, stars and limit", async () => {
    expect((await call(h, "GET", "/v1/items/book-1?type=book&sort=best")).body.error.details.field).toBe("sort");
    expect((await call(h, "GET", "/v1/items/book-1?type=book&stars=6")).body.error.details.field).toBe("stars");
    expect((await call(h, "GET", "/v1/items/book-1?type=book&limit=51")).body.error.details.field).toBe("limit");
    expect((await call(h, "GET", "/v1/items/p-x?type=podcast")).body.error.code).toBe("invalid_item_id");
  });

  describe("keyset cursors", () => {
    beforeEach(async () => {
      await seedUsers(7);
      const ratings = [5, 3, 5, 1, 3, 4, 5];
      for (let index = 1; index <= 7; index++) await review(`u${index}`, "book-1", ratings[index - 1], `c${index}`);
      // Ties on every sort key except the row id.
      await h.db.batch([
        h.db.prepare("UPDATE reviews SET published_at = 1000 WHERE uid IN ('u1','u2','u3')"),
        h.db.prepare("UPDATE reviews SET published_at = 2000 WHERE uid IN ('u4','u5','u6','u7')"),
        h.db.prepare("UPDATE reviews SET helpful_count = 2 WHERE uid IN ('u1','u5','u6')"),
      ]);
    });

    async function pages(query: string, limit: number): Promise<string[]> {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 20; page++) {
        const suffix: string = cursor ? `&cursor=${cursor}` : "";
        const response = await call(h, "GET", `/v1/items/book-1?type=book${query}&limit=${limit}${suffix}`);
        expect(response.status).toBe(200);
        seen.push(...response.body.comments.map((comment: any) => comment.comment));
        cursor = response.body.nextCursor;
        if (!cursor) return seen;
      }
      throw new Error("too many pages");
    }

    it.each(["newest", "helpful", "stars_high", "stars_low"])("pages %s without duplicates or gaps", async (sort) => {
      const whole = await pages(`&sort=${sort}`, 50);
      expect(whole).toHaveLength(7);
      for (const limit of [1, 2, 3]) expect(await pages(`&sort=${sort}`, limit)).toEqual(whole);
    });

    it("orders each sort as documented", async () => {
      expect(await pages("&sort=stars_high", 50)).toEqual(["c7", "c3", "c1", "c6", "c5", "c2", "c4"]);
      expect(await pages("&sort=stars_low", 50)).toEqual(["c4", "c2", "c5", "c6", "c1", "c3", "c7"]);
      expect((await pages("&sort=helpful", 50)).slice(0, 3)).toEqual(["c6", "c5", "c1"]);
      expect(await pages("&sort=newest", 50)).toEqual(["c7", "c6", "c5", "c4", "c3", "c2", "c1"]);
    });

    it("filters by stars and pages within the filter", async () => {
      expect(await pages("&stars=5", 1)).toEqual(["c7", "c3", "c1"]);
    });

    it("refuses a cursor from another sort, filter or item, and garbage", async () => {
      const first = await call(h, "GET", "/v1/items/book-1?type=book&sort=helpful&limit=2");
      const cursor = first.body.nextCursor;
      for (const query of ["sort=newest", "sort=helpful&stars=5"]) {
        const response = await call(h, "GET", `/v1/items/book-1?type=book&${query}&cursor=${cursor}`);
        expect(response.status).toBe(400);
        expect(response.body.error.code).toBe("bad_cursor");
      }
      expect((await call(h, "GET", `/v1/items/book-2?type=book&sort=helpful&cursor=${cursor}`)).body.error.code).toBe("bad_cursor");
      expect((await call(h, "GET", "/v1/items/book-1?type=book&cursor=%%%")).body.error.code).toBe("bad_cursor");
      expect((await call(h, "GET", `/v1/latest?cursor=${cursor}`)).body.error.code).toBe("bad_cursor");
    });

    it("never puts a uid in a cursor", async () => {
      const first = await call(h, "GET", "/v1/items/book-1?type=book&limit=2");
      const decoded = atob(first.body.nextCursor.replace(/-/g, "+").replace(/_/g, "/"));
      expect(decoded).not.toMatch(/u\d/);
    });
  });
});

describe("GET /v1/latest", () => {
  it("lists one newest comment per item, newest first, with its item and a type filter", async () => {
    await seedUsers(3);
    vi.setSystemTime(NOW.getTime() + 1000);
    await review("u1", "book-1", 5, "ك1");
    vi.setSystemTime(NOW.getTime() + 2000);
    await review("u2", "book-1", 4, "ك2");
    vi.setSystemTime(NOW.getTime() + 3000);
    await review("u1", "p-100", 4, "ب1");
    vi.setSystemTime(NOW.getTime() + 4000);
    await review("u3", "e-500", 3, "ح1");
    vi.setSystemTime(NOW.getTime() + 5000);
    await review("u3", "book-2", 3);
    const all = await call(h, "GET", "/v1/latest");
    expect(all.body.comments.map((comment: any) => comment.comment)).toEqual(["ح1", "ب1", "ك2"]);
    expect(all.body.comments[0].item).toEqual({ title: "Episode 500", image: null });
    expect(all.body.comments[2].item).toEqual({ title: "Book book-1", image: "https://img.test/book-1.jpg" });
    expect((await call(h, "GET", "/v1/latest?type=book")).body.comments.map((comment: any) => comment.comment)).toEqual(["ك2"]);
    expect((await call(h, "GET", "/v1/latest?type=podcast")).body.comments.map((comment: any) => comment.comment)).toEqual(["ح1", "ب1"]);
    expect((await call(h, "GET", "/v1/latest?type=episode")).body.error.details.field).toBe("type");

    const first = await call(h, "GET", "/v1/latest?limit=2");
    expect(first.body.comments).toHaveLength(2);
    const second = await call(h, "GET", `/v1/latest?limit=2&cursor=${first.body.nextCursor}`);
    expect(second.body.comments.map((comment: any) => comment.comment)).toEqual(["ك2"]);
    expect(second.body.nextCursor).toBeNull();
  });

  it("falls back to an item's next comment after a ban", async () => {
    await seedUsers(2);
    vi.setSystemTime(NOW.getTime() + 1000);
    await review("u1", "book-1", 5, "قديم");
    vi.setSystemTime(NOW.getTime() + 2000);
    await review("u2", "book-1", 1, "جديد");
    await h.db.prepare("UPDATE reviewers SET banned = 1 WHERE uid = 'u2'").run();
    // Stats are recomputed on the next write to the item.
    await review("u1", "book-1", 4, "قديم");
    expect((await call(h, "GET", "/v1/latest")).body.comments.map((comment: any) => comment.comment)).toEqual(["قديم"]);
  });
});

describe("GET /v1/me", () => {
  it("returns the reviewer, gate, own reviews in every status, votes and blocks", async () => {
    await seedUsers(2);
    await review("u1", "book-1", 5, "حسن");
    await review("u1", "book-2", 3);
    await h.db.prepare("UPDATE reviews SET status = 'removed', removed_reason = 'spam' WHERE item_id = 'book-1' AND uid = 'u1'").run();
    const response = await call(h, "GET", "/v1/me", { uid: "u1" });
    expect(response.body.reviewer).toMatchObject({
      reviewerId: await reviewerIdOf(h.db, "u1"),
      name: null,
      pendingName: null,
      nameStatus: "none",
      showLevel: true,
      banned: false,
      termsAcceptedAt: NOW.getTime(),
    });
    expect(response.body.gate).toEqual({ passes: true, premium: false });
    const removed = response.body.reviews.find((entry: any) => entry.itemId === "book-1");
    expect(removed).toMatchObject({ status: "removed", removedReason: "spam", item: { title: "Book book-1" } });
    expect(response.body.reviews.find((entry: any) => entry.itemId === "book-2").comment).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toMatch(/[^0-9]40000[^0-9]/);
    expect(JSON.stringify(response.body)).not.toContain('"u1"');
  });

  it("creates a reviewer row for a new user", async () => {
    gatedUser(h.world, "fresh", {}, 10);
    const response = await call(h, "GET", "/v1/me", { uid: "fresh" });
    expect(response.body.reviewer.reviewerId).toMatch(/^r_/);
    expect(response.body.gate).toEqual({ passes: false, premium: false });
    expect(response.body).toMatchObject({ reviews: [], votes: [], blocks: [] });
  });
});
