export type HoldMode = "off" | "first" | "all";

export interface Settings {
  postingEnabled: boolean;
  readingEnabled: boolean;
  holdMode: HoldMode;
  offCategories: string[];
}

export interface Switches {
  posting: boolean;
  reading: boolean;
  holdMode: HoldMode;
}

/** Used only when the settings cannot be read: everything off. */
export const SAFE_SETTINGS: Settings = { postingEnabled: false, readingEnabled: false, holdMode: "off", offCategories: [] };

const KEYS: Record<keyof Settings, string> = {
  postingEnabled: "posting_enabled",
  readingEnabled: "reading_enabled",
  holdMode: "hold_mode",
  offCategories: "off_categories",
};

export function isHoldMode(value: unknown): value is HoldMode {
  return value === "off" || value === "first" || value === "all";
}

function parse(value: string | undefined): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** Reads every switch in one query. Read on every request, so a change applies at once. */
export async function readSettings(db: D1Database): Promise<Settings> {
  const { results } = await db.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  const byKey = new Map(results.map((row) => [row.key, row.value]));
  const offCategories = parse(byKey.get(KEYS.offCategories));
  const holdMode = parse(byKey.get(KEYS.holdMode));
  return {
    postingEnabled: parse(byKey.get(KEYS.postingEnabled)) === true,
    readingEnabled: parse(byKey.get(KEYS.readingEnabled)) === true,
    holdMode: isHoldMode(holdMode) ? holdMode : "off",
    offCategories: Array.isArray(offCategories)
      ? offCategories.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

export function switchesOf(settings: Settings): Switches {
  return { posting: settings.postingEnabled, reading: settings.readingEnabled, holdMode: settings.holdMode };
}

/** Upserts for the given settings. */
export function settingStatements(db: D1Database, changes: Partial<Settings>): D1PreparedStatement[] {
  return (Object.keys(changes) as (keyof Settings)[])
    .filter((name) => changes[name] !== undefined)
    .map((name) =>
      db
        .prepare("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .bind(KEYS[name], JSON.stringify(changes[name]))
    );
}
