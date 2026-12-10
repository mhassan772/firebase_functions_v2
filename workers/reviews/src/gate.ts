import { Config } from "./config";
import { ItemRow } from "./db/rows";
import { Settings } from "./db/settings";
import { ApiError } from "./http";
import { UserFacts } from "./upstream/firestoreReads";

/** Premium, or enough total listening: what reviews, votes and flags need. */
export function passesTotalGate(facts: Pick<UserFacts, "premium" | "totalSeconds">, config: Config): boolean {
  return facts.premium || facts.totalSeconds >= config.gateTotalSeconds;
}

export function requireTotalGate(facts: Pick<UserFacts, "premium" | "totalSeconds">, config: Config): void {
  if (!passesTotalGate(facts, config)) {
    throw new ApiError("not_enough_listening_total", "Not premium and total listening is under the gate.", {
      requiredSeconds: config.gateTotalSeconds,
    });
  }
}

/** Enough listening on the item itself (for an episode, on its podcast): reviews only. */
export function requireItemGate(facts: Pick<UserFacts, "itemSeconds">, config: Config): void {
  if (facts.itemSeconds < config.gateItemSeconds) {
    throw new ApiError("not_enough_listening_item", "Listening on this item is under the gate.", {
      requiredSeconds: config.gateItemSeconds,
    });
  }
}

/**
 * Whether reviews are off for an item: switched off itself, through its podcast, or through its
 * book category. [categoryId] overrides the stored one before the first lookup is saved.
 */
export function reviewsOff(
  item: Pick<ItemRow, "reviews_off" | "category_id"> | null,
  parent: Pick<ItemRow, "reviews_off"> | null,
  settings: Settings,
  categoryId: string | null = item?.category_id ?? null
): boolean {
  if (item?.reviews_off === 1 || parent?.reviews_off === 1) return true;
  return categoryId !== null && settings.offCategories.includes(categoryId);
}
