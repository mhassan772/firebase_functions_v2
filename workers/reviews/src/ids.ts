import { ApiError } from "./http";

export type ItemType = "book" | "podcast" | "episode";

export const ITEM_TYPES: readonly ItemType[] = ["book", "podcast", "episode"];

const PODCAST_ID = /^p-[1-9][0-9]{0,15}$/;
const EPISODE_ID = /^e-[1-9][0-9]{0,17}$/;

export function isItemType(value: unknown): value is ItemType {
  return typeof value === "string" && (ITEM_TYPES as readonly string[]).includes(value);
}

/** Whether [itemId] has the shape API.md gives for [type]. */
export function isValidItemId(type: ItemType, itemId: string): boolean {
  switch (type) {
    case "podcast":
      return PODCAST_ID.test(itemId) && Number.isSafeInteger(Number(itemId.slice(2)));
    case "episode":
      return EPISODE_ID.test(itemId) && Number.isSafeInteger(Number(itemId.slice(2)));
    case "book":
      return (
        itemId.length >= 1 &&
        itemId.length <= 128 &&
        !/[/\s\p{Cc}\p{Cf}]/u.test(itemId) &&
        !itemId.startsWith("p-") &&
        !itemId.startsWith("e-") &&
        !itemId.startsWith("podcast-") &&
        itemId !== "backfill" &&
        // Firestore refuses these as document ids.
        itemId !== "." &&
        itemId !== ".." &&
        !/^__.*__$/.test(itemId)
      );
  }
}

/** The numeric Podcast Index id inside `p-…` or `e-…`. */
export function indexIdOf(itemId: string): number {
  return Number(itemId.slice(2));
}

/** A path segment decoded, or invalid_item_id when it cannot be. */
export function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new ApiError("invalid_item_id", "Item id is not valid URL encoding.");
  }
}

/** Validates an item id with its type and, for an episode, its parent. */
export function checkItem(type: ItemType, itemId: string, parentId: string | null): void {
  if (!isValidItemId(type, itemId)) {
    throw new ApiError("invalid_item_id", `Item id does not fit type ${type}.`);
  }
  if (type === "episode") {
    if (parentId === null || !isValidItemId("podcast", parentId)) {
      throw new ApiError("invalid_request", "An episode needs a podcast parentId.", { field: "parentId" });
    }
  } else if (parentId !== null) {
    throw new ApiError("invalid_request", "Only an episode has a parentId.", { field: "parentId" });
  }
}

/** Reads `parentId` from a body: absent and null both mean none. */
export function readParentId(body: Record<string, unknown>): string | null {
  const value = body.parentId;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new ApiError("invalid_request", "parentId must be a string.", { field: "parentId" });
  }
  return value;
}

/** Reads a required item type from a body field or query value. */
export function readItemType(value: unknown, field: string): ItemType {
  if (!isItemType(value)) {
    throw new ApiError("invalid_request", `${field} must be book, podcast or episode.`, { field });
  }
  return value;
}
