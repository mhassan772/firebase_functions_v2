import { verifyCaller } from "../auth";
import { publicConfig } from "../config";
import { Ctx, Reply } from "../context";
import { decodeCursor, encodeCursor, readLimit } from "../cursor";
import { COMMENT_SORTS, CommentSort, commentPage, episodeStats, latestPage, prepare, sortKeyLength, sortKeyOf, summaryRows } from "../db/queries";
import { itemById } from "../db/reviewers";
import { ReviewJoinRow } from "../db/rows";
import { StatsRow, selectStats, statsView } from "../db/stats";
import { reviewsOff } from "../gate";
import { ApiError } from "../http";
import { decodeSegment, isValidItemId, readItemType } from "../ids";
import { commentView, itemContext } from "../views";

const MAX_EPISODES = 50;

/** GET /v1/summary: star counts of every rated book and podcast, for card badges. */
export async function getSummary(ctx: Ctx): Promise<Reply> {
  await verifyCaller(ctx.request, ctx.env);
  const items: Record<string, number[]> = {};
  if (ctx.settings.readingEnabled) {
    const { results } = await prepare(ctx.db, summaryRows()).all<
      StatsRow & { category_id: string | null; reviews_off: number | null }
    >();
    for (const row of results) {
      if (row.reviews_off === 1) continue;
      if (row.category_id !== null && ctx.settings.offCategories.includes(row.category_id)) continue;
      items[row.item_id] = [row.stars_1, row.stars_2, row.stars_3, row.stars_4, row.stars_5];
    }
  }
  return {
    body: { config: publicConfig(ctx.config), generatedAt: ctx.now, items },
    headers: { "cache-control": "private, max-age=3600" },
  };
}

function readSort(url: URL): CommentSort {
  const raw = url.searchParams.get("sort") ?? "newest";
  if (!(COMMENT_SORTS as readonly string[]).includes(raw)) {
    throw new ApiError("invalid_request", "sort must be newest, helpful, stars_high or stars_low.", { field: "sort" });
  }
  return raw as CommentSort;
}

function readStars(url: URL): number | null {
  const raw = url.searchParams.get("stars");
  if (raw === null) return null;
  if (!/^[1-5]$/.test(raw)) throw new ApiError("invalid_request", "stars must be 1 to 5.", { field: "stars" });
  return Number(raw);
}

/** GET /v1/items/{itemId}: stats and one page of comments; a podcast adds its episodes. */
export async function getItem(ctx: Ctx): Promise<Reply> {
  await verifyCaller(ctx.request, ctx.env);
  const itemId = decodeSegment(ctx.params[0]);
  const type = readItemType(ctx.url.searchParams.get("type"), "type");
  if (!isValidItemId(type, itemId)) throw new ApiError("invalid_item_id", `Item id does not fit type ${type}.`);
  const sort = readSort(ctx.url);
  const stars = readStars(ctx.url);
  const limit = readLimit(ctx.url, 20, 50);
  const cursor = ctx.url.searchParams.get("cursor");
  const list = `items:${itemId}:${sort}:${stars ?? ""}`;
  const after = cursor ? (decodeCursor(cursor, list, Array(sortKeyLength(sort)).fill("number")) as number[]) : null;

  const item = await itemById(ctx.db, itemId);
  const parent = item?.parent_id ? await itemById(ctx.db, item.parent_id) : null;
  const off = reviewsOff(item, parent, ctx.settings);
  const itemView = item
    ? {
        itemId: item.item_id,
        itemType: item.item_type,
        ...(item.parent_id ? { parentId: item.parent_id } : {}),
        title: item.title,
        image: item.image,
        reviewsOff: off,
      }
    : null;

  if (!ctx.settings.readingEnabled || off) {
    return { body: { item: itemView, stats: null, comments: [], nextCursor: null } };
  }

  const includeEpisodes = type === "podcast";
  const [statsRow, page] = await Promise.all([
    selectStats(ctx.db, itemId).first<StatsRow>(),
    prepare(ctx.db, commentPage({ itemId, includeEpisodes, sort, stars, after, limit: limit + 1 })).all<
      ReviewJoinRow & { parent_reviews_off: number | null }
    >(),
  ]);
  const rows = page.results.slice(0, limit);
  const comments = rows
    .filter((row) => row.item_id === itemId || row.item_reviews_off !== 1)
    .map((row) => {
      const view = commentView(row);
      if (includeEpisodes && row.item_type === "episode") view.episode = { itemId: row.item_id, title: row.item_title };
      return view;
    });
  const nextCursor = page.results.length > limit ? encodeCursor(list, sortKeyOf(sort, rows[rows.length - 1])) : null;
  const body: Record<string, unknown> = {
    item: itemView,
    stats: statsView(statsRow, type, ctx.config.minRatingsForAverage),
    comments,
    nextCursor,
  };
  if (includeEpisodes && !cursor) {
    const { results } = await prepare(ctx.db, episodeStats(itemId, MAX_EPISODES)).all<
      StatsRow & { title: string | null; image: string | null }
    >();
    body.episodes = results.map((row) => ({
      itemId: row.item_id,
      title: row.title,
      image: row.image,
      stats: statsView(row, "episode", ctx.config.minRatingsForAverage),
    }));
  }
  return { body };
}

/** Most comments one reviewer may hold on one page of GET /v1/latest. */
const LATEST_PER_REVIEWER = 2;
/** Items GET /v1/latest reads per query. */
const LATEST_BATCH = 40;
/** Most items one GET /v1/latest request reads, so a page of capped reviewers stays cheap. */
const LATEST_MAX_ITEMS = 200;

type LatestRow = ReviewJoinRow & {
  sid: string;
  sat: number;
  has_other: number;
  parent_reviews_off: number | null;
  item_category_id: string | null;
};

/**
 * GET /v1/latest: one newest published comment per item, newest first, at most
 * LATEST_PER_REVIEWER from one reviewer per page.
 */
export async function getLatest(ctx: Ctx): Promise<Reply> {
  await verifyCaller(ctx.request, ctx.env);
  const typeParam = ctx.url.searchParams.get("type");
  if (typeParam !== null && typeParam !== "book" && typeParam !== "podcast") {
    throw new ApiError("invalid_request", "type must be book or podcast.", { field: "type" });
  }
  const limit = readLimit(ctx.url, 20, 50);
  const cursor = ctx.url.searchParams.get("cursor");
  const list = `latest:${typeParam ?? ""}`;
  let after = cursor ? (decodeCursor(cursor, list, ["number", "string"]) as [number, string]) : null;
  if (!ctx.settings.readingEnabled) return { body: { comments: [], nextCursor: null } };

  const types = typeParam === "book" ? ["book"] : typeParam === "podcast" ? ["podcast", "episode"] : null;
  const comments: Record<string, unknown>[] = [];
  // The cap counts this page only, on purpose: a full page of 20 holds at most 10% from one
  // person, and paging needs no state beyond the cursor.
  const perReviewer = new Map<string, number>();
  let walked = 0;
  let exhausted = false;
  for (;;) {
    const want = Math.min(LATEST_BATCH, LATEST_MAX_ITEMS - walked);
    // One item more than is walked, to tell whether any are left without another query.
    const { results } = await prepare(ctx.db, latestPage({ types, after, limit: want + 1 })).all<LatestRow>();
    const groups: LatestRow[][] = [];
    for (const row of results) {
      const group = groups[groups.length - 1];
      if (group && group[0].sid === row.sid) group.push(row);
      else groups.push([row]);
    }
    let taken = 0;
    for (const group of groups) {
      if (taken === want || comments.length >= limit) break;
      taken++;
      walked++;
      after = [group[0].sat, group[0].sid];
      // Several rows when comments share the newest time; a later one stands in when the first
      // is by a reviewer already at the cap.
      const row = group.find(
        (candidate) =>
          candidate.reviewer_id !== null && (perReviewer.get(candidate.reviewer_id) ?? 0) < LATEST_PER_REVIEWER
      );
      if (!row || row.item_id === null) continue;
      if (row.item_reviews_off === 1 || row.parent_reviews_off === 1) continue;
      if (row.item_category_id !== null && ctx.settings.offCategories.includes(row.item_category_id)) continue;
      perReviewer.set(row.reviewer_id, (perReviewer.get(row.reviewer_id) ?? 0) + 1);
      comments.push({
        ...commentView(row),
        publishedAt: row.published_at,
        hasOtherReviews: row.has_other === 1,
        item: itemContext(row),
      });
    }
    if (taken === groups.length && groups.length <= want) {
      exhausted = true;
      break;
    }
    if (comments.length >= limit || walked >= LATEST_MAX_ITEMS) break;
  }
  const nextCursor = !exhausted && after ? encodeCursor(list, after) : null;
  return { body: { comments, nextCursor } };
}
