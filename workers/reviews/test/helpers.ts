import { readFileSync } from "node:fs";
import { exportPKCS8, generateKeyPair, SignJWT } from "jose";
import { vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import { resetAppCheckKeys } from "../../get-urls/src/auth/appCheck";
import { clearGoogleKeyCacheForTests } from "../../get-urls/src/auth/googleKeys";
import { clearAccessTokenCacheForTests } from "../../get-urls/src/google/accessToken";
import { EncodableValue, encodeFields, FirestoreFields } from "../../get-urls/src/google/firestore";
import {
  createSigningKey,
  FakeKV,
  getAppCheckKey,
  signIdToken,
  SigningKey,
} from "../../get-urls/test/helpers";
import { resetWordCache } from "../src/db/words";
import { Env } from "../src/env";
import { handleRequest } from "../src/router";

export const NOW = new Date("2026-12-10T12:00:00Z");
const DOCS = "projects/mantooq-test/databases/(default)/documents";
const APP_CHECK_JWKS = "https://firebaseappcheck.googleapis.com/v1/jwks";
const PODCAST_API = "https://podcasts.test";

const TABLES = [
  "reviews",
  "item_stats",
  "items",
  "reviewers",
  "votes",
  "flags",
  "blocks",
  "settings",
  "words",
  "admin_log",
  "daily_counts",
  "item_day_counts",
];

/** The migration as single statements, comment lines removed. */
export function migrationStatements(): string[] {
  const sql = readFileSync(decodeURIComponent(new URL("../migrations/0001_init.sql", import.meta.url).pathname), "utf8")
    .split("\n")
    .filter((line: string) => !line.trim().startsWith("--"))
    .join("\n");
  return sql
    .split(/;\s*\n/)
    .map((statement: string) => statement.trim().replace(/;$/, ""))
    .filter((statement: string) => statement !== "");
}

/** A local D1 (workerd SQLite) for one test file, with the migration applied. */
export async function startDb(): Promise<{ db: D1Database; dispose: () => Promise<void> }> {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: false });
  const db = proxy.env.DB;
  await db.batch(migrationStatements().map((statement) => db.prepare(statement)));
  return { db, dispose: proxy.dispose };
}

/** Empties every table and re-runs the migration, which seeds the settings again. */
export async function resetDb(db: D1Database): Promise<void> {
  await db.batch(TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)));
  await db.batch(migrationStatements().map((statement) => db.prepare(statement)));
}

export interface World {
  docs: Record<string, FirestoreFields>;
  /** Accounts Identity Toolkit knows; every uid exists unless listed in `missing`. */
  disabled: Set<string>;
  missing: Set<string>;
  validSince: Record<string, string>;
  podcasts: Record<number, { title: string; artwork?: string; image?: string }>;
  episodes: Record<number, { feedId: number; title: string; image?: string; feedImage?: string }>;
  /** Answer the podcast API gives every call, when set. */
  podcastStatus?: number;
  firestoreDown?: boolean;
  /** HTTP status every batchGet answers with, when set (with a body naming document paths). */
  firestoreStatus?: number;
  /** Runs inside every batchGet, between a handler's first D1 reads and its write batch. */
  onFirestoreRead?: () => Promise<void>;
  podcastCalls: string[];
  podcastAuth: (string | null)[];
}

export function newWorld(): World {
  return {
    docs: {},
    disabled: new Set(),
    missing: new Set(),
    validSince: {},
    podcasts: {},
    episodes: {},
    podcastCalls: [],
    podcastAuth: [],
  };
}

export function setDoc(world: World, path: string, fields: { [key: string]: EncodableValue }): void {
  world.docs[path] = encodeFields(fields);
}

/** Replaces fetch with fake Google services and a fake podcast API. */
export function installFakes(world: World, key: SigningKey): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.includes("securetoken@system.gserviceaccount.com")) return Response.json({ keys: [key.jwk] });
    if (url === APP_CHECK_JWKS) return Response.json({ keys: [(await getAppCheckKey()).jwk] });
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "t", expires_in: 3600 });
    if (url.endsWith("accounts:lookup")) {
      const uid = body.localId[0] as string;
      if (world.missing.has(uid)) return Response.json({});
      return Response.json({
        users: [{ localId: uid, disabled: world.disabled.has(uid), validSince: world.validSince[uid] }],
      });
    }
    if (url.endsWith("documents:batchGet")) {
      if (world.firestoreDown) return new Response("down", { status: 503 });
      if (world.firestoreStatus) {
        const error = { error: { status: "INVALID_ARGUMENT", message: `bad name ${body.documents[0]}` } };
        return Response.json(error, { status: world.firestoreStatus });
      }
      await world.onFirestoreRead?.();
      return Response.json(
        body.documents.map((name: string) => {
          const fields = world.docs[name.slice(DOCS.length + 1)];
          return fields ? { found: { name, fields } } : { missing: name };
        })
      );
    }
    if (url.startsWith(PODCAST_API)) {
      world.podcastCalls.push(url.slice(PODCAST_API.length));
      const headers = new Headers(init?.headers);
      world.podcastAuth.push(headers.get("authorization"));
      if (world.podcastStatus) return Response.json({ code: world.podcastStatus }, { status: world.podcastStatus });
      const podcast = /\/v1\/podcasts\/(\d+)$/.exec(url);
      if (podcast) {
        const feed = world.podcasts[Number(podcast[1])];
        return feed
          ? Response.json({ status: "true", feed: { id: Number(podcast[1]), ...feed } })
          : Response.json({ code: 404, message: "feed not found" }, { status: 404 });
      }
      const episode = /\/v1\/episodes\/(\d+)$/.exec(url);
      if (episode) {
        const found = world.episodes[Number(episode[1])];
        return found
          ? Response.json({ status: "true", episode: { id: Number(episode[1]), ...found } })
          : Response.json({ code: 404, reason: "episode_removed" }, { status: 404 });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

/** An App Check token valid at the faked current time. */
export async function signAppCheckToken(): Promise<string> {
  const key = await getAppCheckKey();
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: "JWT" })
    .setIssuer("https://firebaseappcheck.googleapis.com/1008654973131")
    .setAudience(["projects/1008654973131"])
    .setSubject("1:1008654973131:android:abc")
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 3600)
    .sign(key.privateKey);
}

export interface Harness {
  db: D1Database;
  env: Env;
  /** The env every test starts from; tests may change `env` freely. */
  baseEnv: Env;
  key: SigningKey;
  world: World;
  dispose: () => Promise<void>;
}

/** Starts the database and the signing keys for one test file. */
export async function startHarness(): Promise<Harness> {
  const { db, dispose } = await startDb();
  const key = await createSigningKey("current");
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  const env: Env = {
    DB: db,
    GOOGLE_KEYS: new FakeKV() as unknown as KVNamespace,
    GOOGLE_SERVICE_ACCOUNT: JSON.stringify({ client_email: "reviews@test", private_key: await exportPKCS8(privateKey) }),
    FIREBASE_PROJECT_ID: "mantooq-test",
    FIREBASE_PROJECT_NUMBER: "1008654973131",
    SERVICE_KEY: "service-secret",
    PODCAST_API_URL: PODCAST_API,
    ADMIN_ORIGINS: "https://portal.test,http://localhost:5173",
    ADMIN_ROLES: "admin",
    BURST_MIN_RATINGS: "100",
    BURST_FACTOR: "3",
    BURST_BASELINE_DAYS: "14",
  };
  return { db, env, baseEnv: { ...env }, key, world: newWorld(), dispose };
}

/** Per test: fresh tables, fresh fakes, the clock at NOW. */
export async function resetHarness(harness: Harness): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  clearGoogleKeyCacheForTests();
  clearAccessTokenCacheForTests();
  resetAppCheckKeys();
  resetWordCache();
  harness.env = { ...harness.baseEnv };
  await resetDb(harness.db);
  harness.world = newWorld();
  installFakes(harness.world, harness.key);
}

export interface CallOptions {
  uid?: string | null;
  anonymous?: boolean;
  body?: unknown;
  appCheck?: boolean | string;
  headers?: Record<string, string>;
  auth?: string;
  /** The token's `iat` in seconds; it expires an hour later. Default: a minute ago. */
  issuedAt?: number;
}

/** Calls the Worker as [uid] (a signed-in user by default) and returns status, body and headers. */
export async function call(harness: Harness, method: string, path: string, options: CallOptions = {}) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const uid = options.uid === undefined ? "user-1" : options.uid;
  if (options.auth !== undefined) {
    headers.authorization = options.auth;
  } else if (uid !== null) {
    const token = await signIdToken(harness.key, {
      uid,
      iat: options.issuedAt ?? Math.floor(Date.now() / 1000) - 60,
      signInProvider: options.anonymous ? "anonymous" : "google.com",
    });
    headers.authorization = `Bearer ${token}`;
  }
  if (options.appCheck === true || options.appCheck === undefined) {
    headers["X-Firebase-AppCheck"] = await signAppCheckToken();
  } else if (typeof options.appCheck === "string") {
    headers["X-Firebase-AppCheck"] = options.appCheck;
  }
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await handleRequest(
    new Request(`https://reviews.test${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body),
    }),
    harness.env
  );
  return { status: response.status, body: (await response.json().catch(() => null)) as any, headers: response.headers };
}

/** A user who passes the total gate and has listened [seconds] to [itemId] (a podcast for an episode). */
export function gatedUser(world: World, uid: string, items: Record<string, number> = {}, totalSeconds = 40_000): void {
  setDoc(world, `listener_totals/${uid}`, { totalSeconds });
  for (const [contentId, seconds] of Object.entries(items)) {
    const collection = contentId.startsWith("p-") ? "podcast_listeners" : "book_listeners";
    setDoc(world, `${collection}/${uid}_${contentId}`, { seconds });
  }
}

export function addBook(world: World, guid: string, fields: { name?: string; category?: string; image?: string } = {}): void {
  setDoc(world, `books/${guid}`, {
    name: fields.name ?? `Book ${guid}`,
    picture_url: { thumbnail_url: fields.image ?? `https://img.test/${guid}.jpg` },
    category_details: { category_guid: fields.category ?? "cat-1", category_name: "x" },
  });
}

export function makeAdmin(world: World, uid: string, role = "admin"): void {
  setDoc(world, `users_adminv2/${uid}`, { active: true, role });
}

/** Turns posting and reading on, and sets the hold mode. */
export async function setSwitches(db: D1Database, posting = true, reading = true, holdMode = "off"): Promise<void> {
  await db.batch([
    db.prepare("UPDATE settings SET value = ?1 WHERE key = 'posting_enabled'").bind(JSON.stringify(posting)),
    db.prepare("UPDATE settings SET value = ?1 WHERE key = 'reading_enabled'").bind(JSON.stringify(reading)),
    db.prepare("UPDATE settings SET value = ?1 WHERE key = 'hold_mode'").bind(JSON.stringify(holdMode)),
  ]);
}

/** A user who may comment: gated, listened to [itemId], terms accepted. */
export async function writer(harness: Harness, uid: string, items: Record<string, number>): Promise<void> {
  gatedUser(harness.world, uid, items);
  const terms = await call(harness, "POST", "/v1/me/terms", { uid, body: {} });
  if (terms.status !== 200) throw new Error(`terms failed: ${JSON.stringify(terms.body)}`);
}

export async function reviewerIdOf(db: D1Database, uid: string): Promise<string> {
  const row = await db.prepare("SELECT reviewer_id FROM reviewers WHERE uid = ?1").bind(uid).first<{ reviewer_id: string }>();
  return row!.reviewer_id;
}
