import {
  batchGet,
  decodeFields,
  documentName,
  FirestoreError,
  FirestoreFields,
  timestampMillis,
} from "../../../get-urls/src/google/firestore";
import { Env } from "../env";
import { ApiError } from "../http";
import { logError } from "../log";
import { ItemType } from "../ids";

/** What a write needs to know about the user and the item, read in one batchGet. */
export interface UserFacts {
  premium: boolean;
  totalSeconds: number;
  /** Listening on the item; for an episode, on its podcast. */
  itemSeconds: number;
  /** Books only: the book is in the user's finished list. */
  finished: boolean;
  /** `books/{guid}` when it was asked for: null when missing. */
  book?: BookFacts | null;
}

export interface BookFacts {
  title: string | null;
  image: string | null;
  categoryId: string | null;
}

/** `/` is the only character Firestore forbids in an id; the listen triggers write it as `_`. */
function listenerDocId(uid: string, contentId: string): string {
  return `${uid}_${contentId.replace(/\//g, "_")}`;
}

function numberField(fields: FirestoreFields | null | undefined, name: string): number {
  if (!fields) return 0;
  const value = Number(decodeFields(fields)[name]);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Premium as get-urls decides it: `active` and not past `expiresAt`. */
export function masterSaysPremium(fields: FirestoreFields | null | undefined, nowMs: number): boolean {
  if (!fields) return false;
  const master = decodeFields(fields);
  if (master.active !== true) return false;
  const expiresMs = timestampMillis(master.expiresAt);
  return expiresMs === null || expiresMs > nowMs;
}

function finishedIn(fields: FirestoreFields | null | undefined, bookGuid: string): boolean {
  if (!fields) return false;
  const books = decodeFields(fields).books;
  if (!Array.isArray(books)) return false;
  return books.some((entry) => {
    if (entry === bookGuid) return true;
    if (entry && typeof entry === "object") {
      const record = entry as { bookGuid?: unknown; deleted?: unknown };
      return record.bookGuid === bookGuid && record.deleted !== true;
    }
    return false;
  });
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function bookFactsFrom(fields: FirestoreFields): BookFacts {
  const book = decodeFields(fields);
  const picture = (book.picture_url ?? {}) as { thumbnail_url?: unknown; highres_url?: unknown };
  const category = (book.category_details ?? {}) as { category_guid?: unknown };
  return {
    title: nonEmpty(book.name),
    image: nonEmpty(picture.thumbnail_url) ?? nonEmpty(picture.highres_url),
    categoryId: nonEmpty(category.category_guid),
  };
}

/**
 * Reads [paths] in one batchGet. With [badPathIsMissingItem], a 400 (a document id Firestore
 * refuses, which only the caller-supplied book id can be) is item_not_found. The error body names
 * document paths, which hold uids, so only its status is logged.
 */
async function read(env: Env, paths: string[], badPathIsMissingItem = false): Promise<Map<string, FirestoreFields | null>> {
  try {
    const byName = await batchGet(env, paths.map((path) => documentName(env, path)));
    return new Map(paths.map((path) => [path, byName.get(documentName(env, path)) ?? null]));
  } catch (error) {
    const status = error instanceof FirestoreError ? error.status : null;
    logError("firestore.read_failed", { status, grpcStatus: error instanceof FirestoreError ? error.grpcStatus : null });
    if (badPathIsMissingItem && status === 400) throw new ApiError("item_not_found", "No such book.");
    throw new ApiError("upstream_unavailable", "Could not read Firestore. Try again.");
  }
}

/**
 * Premium, total listening, and when [item] is given, listening on it, whether a book is
 * finished, and (with [withBook]) the book document.
 */
export async function readUserFacts(
  env: Env,
  uid: string,
  nowMs: number,
  item?: { type: ItemType; itemId: string; parentId: string | null; withBook: boolean }
): Promise<UserFacts> {
  const master = `subscription_master/${uid}`;
  const totals = `listener_totals/${uid}`;
  const paths = [master, totals];
  let listener: string | null = null;
  if (item) {
    listener =
      item.type === "book"
        ? `book_listeners/${listenerDocId(uid, item.itemId)}`
        : `podcast_listeners/${listenerDocId(uid, item.type === "episode" ? item.parentId! : item.itemId)}`;
    paths.push(listener);
    if (item.type === "book") {
      paths.push(`completed_books_v2/${uid}`, `completed_book/${uid}`);
      if (item.withBook) paths.push(`books/${item.itemId}`);
    }
  }
  const docs = await read(env, paths, item?.type === "book");
  const facts: UserFacts = {
    premium: masterSaysPremium(docs.get(master), nowMs),
    totalSeconds: numberField(docs.get(totals), "totalSeconds"),
    itemSeconds: listener ? numberField(docs.get(listener), "seconds") : 0,
    finished: false,
  };
  if (item?.type === "book") {
    facts.finished =
      finishedIn(docs.get(`completed_books_v2/${uid}`), item.itemId) ||
      finishedIn(docs.get(`completed_book/${uid}`), item.itemId);
    if (item.withBook) {
      const book = docs.get(`books/${item.itemId}`);
      facts.book = book ? bookFactsFrom(book) : null;
    }
  }
  return facts;
}

/** The portal roles of `users_adminv2/{uid}`, read as the portal reads them; [] when inactive. */
export async function readAdminRoles(env: Env, uid: string): Promise<string[]> {
  const path = `users_adminv2/${uid}`;
  const fields = (await read(env, [path])).get(path);
  if (!fields) return [];
  const data = decodeFields(fields);
  if (data.active !== true) return [];
  if (Array.isArray(data.roles)) return data.roles.filter((role): role is string => typeof role === "string");
  return typeof data.role === "string" ? [data.role] : [];
}
