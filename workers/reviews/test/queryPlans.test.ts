import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bannedPage,
  blocksOfUser,
  burstsPage,
  COMMENT_SORTS,
  commentPage,
  episodeStats,
  flaggedReviews,
  hasPublishedComment,
  heldNamesPage,
  itemDayCounts,
  itemsOfUser,
  latestPage,
  openFlagsOfItems,
  Query,
  queueCounts,
  queuePage,
  reviewByKey,
  reviewCountOf,
  reviewsOfReviewer,
  reviewsOfUser,
  summaryRows,
  votedReviews,
  votesOfUser,
} from "../src/db/queries";
import { startDb } from "./helpers";

/** Tables D1 must never read whole; aliases the queries give them. */
const CHECKED = new Set(["reviews", "votes", "flags", "item_stats", "r", "t", "s", "es"]);

function queries(): [string, Query][] {
  const list: [string, Query][] = [];
  for (const sort of COMMENT_SORTS) {
    for (const includeEpisodes of [false, true]) {
      for (const stars of [null, 4]) {
        for (const after of [null, sort === "newest" ? [1, 2] : [3, 1, 2]]) {
          list.push([
            `comments ${sort} episodes=${includeEpisodes} stars=${stars} cursor=${after !== null}`,
            commentPage({ itemId: "p-1", includeEpisodes, sort, stars, after, limit: 21 }),
          ]);
        }
      }
    }
  }
  for (const types of [null, ["book"], ["podcast", "episode"]]) {
    for (const after of [null, [1, "x"] as [number, string]]) {
      list.push([`latest ${types} cursor=${after !== null}`, latestPage({ types, after, limit: 20 })]);
    }
  }
  for (const tab of ["held", "hidden", "recent"] as const) {
    list.push([`queue ${tab}`, queuePage(tab, null, 51)], [`queue ${tab} cursor`, queuePage(tab, [1, 2], 51)]);
  }
  list.push(
    ["summary", summaryRows()],
    ["episode stats", episodeStats("p-1", 50)],
    ["reviews of user", reviewsOfUser("u")],
    ["votes of user", votesOfUser("u")],
    ["blocks of user", blocksOfUser("u")],
    ["has published comment", hasPublishedComment("u")],
    ["item day counts", itemDayCounts("b", 1)],
    ["open flags", openFlagsOfItems(["a", "b"])],
    ["held names", heldNamesPage(null, 10)],
    ["held names cursor", heldNamesPage([1, 2], 10)],
    ["banned", bannedPage([1, 2], 10)],
    ["bursts", burstsPage([1, "x"], 10)],
    ["queue counts", queueCounts()],
    ["reviews of reviewer", reviewsOfReviewer("u", 100)],
    ["review count", reviewCountOf("u")],
    ["items of user", itemsOfUser("u")],
    ["voted reviews", votedReviews("u")],
    ["flagged reviews", flaggedReviews("u")],
    ["review by key", reviewByKey("b", "u")]
  );
  return list;
}

describe("query plans", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    ({ db, dispose } = await startDb());
  });

  afterAll(async () => {
    await dispose();
  });

  it.each(queries())("%s uses an index", async (_name, query) => {
    const { results } = await db
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.params)
      .all<{ detail: string }>();
    const details = results.map((row) => row.detail);
    const subqueries = new Set(
      details.flatMap((detail) => /^(?:CO-ROUTINE|MATERIALIZE) (\S+)/.exec(detail)?.slice(1) ?? [])
    );
    const fullScans = details.filter((detail) => {
      const match = /^SCAN (\S+)(.*)$/.exec(detail);
      if (!match || subqueries.has(match[1])) return false;
      return CHECKED.has(match[1]) && !/USING (COVERING )?INDEX|USING (INTEGER )?PRIMARY KEY/.test(match[2]);
    });
    expect(fullScans, details.join("\n")).toEqual([]);
  });

  /** Comment pages, /v1/me lists and the summary: read in index order, never sorted whole. */
  function orderedQueries(): [string, Query][] {
    const list: [string, Query][] = [];
    for (const sort of COMMENT_SORTS) {
      for (const includeEpisodes of [false, true]) {
        for (const stars of [null, 4]) {
          for (const after of [null, sort === "newest" ? [1, 2] : [3, 1, 2]]) {
            list.push([
              `comments ${sort} episodes=${includeEpisodes} stars=${stars} cursor=${after !== null}`,
              commentPage({ itemId: "p-1", includeEpisodes, sort, stars, after, limit: 21 }),
            ]);
          }
        }
      }
    }
    list.push(["reviews of user", reviewsOfUser("u")], ["votes of user", votesOfUser("u")], ["blocks of user", blocksOfUser("u")], ["summary", summaryRows()]);
    return list;
  }

  it.each(orderedQueries())("%s sorts no more than one page", async (_name, query) => {
    const { results } = await db
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.params)
      .all<{ detail: string }>();
    const details = results.map((row) => row.detail);
    // A merged podcast page may sort the at most 2 x limit rows its two LIMITed sides return
    // (each temp sort right after a scan of a subquery); any other temp sort reads every comment.
    const unbounded = details.filter(
      (detail, index) => detail.startsWith("USE TEMP B-TREE") && !/^SCAN \(subquery-\d+\)/.test(details[index - 1] ?? "")
    );
    expect(unbounded, details.join("\n")).toEqual([]);
  });

  /** Latest pages: items in index order, sorting only ties; episodes found through their podcast. */
  it.each(queries().filter(([name]) => name.startsWith("latest")))("%s sorts only ties", async (_name, query) => {
    const { results } = await db
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.params)
      .all<{ detail: string }>();
    const details = results.map((row) => row.detail);
    expect(details.filter((detail) => detail === "USE TEMP B-TREE FOR ORDER BY"), details.join("\n")).toEqual([]);
    expect(details.join("\n")).toMatch(/SEARCH item_stats USING INDEX item_stats_last_comment/);
    expect(details.join("\n")).toMatch(/SEARCH es USING INDEX item_stats_parent \(parent_id=\?\)/);
  });

  it("recomputes stats from one item's reviews only", async () => {
    const { results } = await db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT COUNT(*) FROM reviews r LEFT JOIN reviewers v ON v.uid = r.uid WHERE r.item_id = ?1`
      )
      .bind("b")
      .all<{ detail: string }>();
    expect(results.map((row) => row.detail).join("\n")).toMatch(/SEARCH r USING (COVERING )?INDEX/);
  });
});
