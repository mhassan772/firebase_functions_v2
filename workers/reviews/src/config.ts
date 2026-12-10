import { Env } from "./env";

/** The tunable numbers, read from `[vars]` so the staging copy can differ. */
export interface Config {
  gateTotalSeconds: number;
  gateItemSeconds: number;
  flagHideCount: number;
  rejectedFlagsLimit: number;
  maxCommentChars: number;
  maxNameChars: number;
  dailyComments: number;
  dailyVotes: number;
  dailyFlags: number;
  nameChangeDays: number;
  minRatingsForAverage: number;
  levelRefreshDays: number;
  burstMinRatings: number;
  burstFactor: number;
  burstBaselineDays: number;
  podcastApiUrl: string;
  adminOrigins: string[];
  adminRoles: string[];
}

function number(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function list(value: string | undefined, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

export function readConfig(env: Env): Config {
  return {
    gateTotalSeconds: number(env.GATE_TOTAL_SECONDS, 36000),
    gateItemSeconds: number(env.GATE_ITEM_SECONDS, 600),
    flagHideCount: number(env.FLAG_HIDE_COUNT, 3),
    rejectedFlagsLimit: number(env.REJECTED_FLAGS_LIMIT, 3),
    maxCommentChars: number(env.MAX_COMMENT_CHARS, 1000),
    maxNameChars: number(env.MAX_NAME_CHARS, 30),
    dailyComments: number(env.DAILY_COMMENTS, 10),
    dailyVotes: number(env.DAILY_VOTES, 100),
    dailyFlags: number(env.DAILY_FLAGS, 20),
    nameChangeDays: number(env.NAME_CHANGE_DAYS, 30),
    minRatingsForAverage: number(env.MIN_RATINGS_FOR_AVERAGE, 5),
    levelRefreshDays: number(env.LEVEL_REFRESH_DAYS, 7),
    burstMinRatings: number(env.BURST_MIN_RATINGS, 20),
    burstFactor: number(env.BURST_FACTOR, 5),
    burstBaselineDays: number(env.BURST_BASELINE_DAYS, 14),
    podcastApiUrl: (env.PODCAST_API_URL ?? "https://podcasts.mantooq.com").replace(/\/+$/, ""),
    adminOrigins: list(env.ADMIN_ORIGINS, []),
    adminRoles: list(env.ADMIN_ROLES, ["admin"]),
  };
}

/** The numbers the app mirrors, returned as `config` by GET /v1/summary and GET /v1/me. */
export function publicConfig(config: Config) {
  return {
    gateTotalSeconds: config.gateTotalSeconds,
    gateItemSeconds: config.gateItemSeconds,
    maxCommentChars: config.maxCommentChars,
    maxNameChars: config.maxNameChars,
    nameChangeDays: config.nameChangeDays,
    minRatingsForAverage: config.minRatingsForAverage,
    dailyComments: config.dailyComments,
    dailyVotes: config.dailyVotes,
    dailyFlags: config.dailyFlags,
  };
}

/** The public numbers plus the ones only the portal shows. */
export function adminConfig(config: Config) {
  return {
    ...publicConfig(config),
    flagHideCount: config.flagHideCount,
    rejectedFlagsLimit: config.rejectedFlagsLimit,
    levelRefreshDays: config.levelRefreshDays,
    burstMinRatings: config.burstMinRatings,
    burstFactor: config.burstFactor,
    burstBaselineDays: config.burstBaselineDays,
  };
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC day number of [ms]. */
export function utcDay(ms: number): number {
  return Math.floor(ms / DAY_MS);
}
