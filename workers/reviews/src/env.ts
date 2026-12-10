/**
 * The Worker's bindings and vars.
 *
 * It includes every field of get-urls' `Env`, so the sign-in and Firestore modules imported from
 * `../get-urls/src` accept it as their own.
 */
export interface Env {
  DB: D1Database;
  GOOGLE_KEYS: KVNamespace;
  /** JSON key of the service account used for Firestore and Identity Toolkit. */
  GOOGLE_SERVICE_ACCOUNT: string;
  FIREBASE_PROJECT_ID: string;
  /** The project number, which App Check tokens name as issuer and audience. */
  FIREBASE_PROJECT_NUMBER: string;
  /** The key the account-deletion function sends in X-Service-Key. */
  SERVICE_KEY?: string;
  PODCAST_API_URL?: string;
  /** Comma-separated browser origins allowed on /admin routes. */
  ADMIN_ORIGINS?: string;
  /** Comma-separated portal roles allowed on /admin routes. */
  ADMIN_ROLES?: string;
  GATE_TOTAL_SECONDS?: string;
  GATE_ITEM_SECONDS?: string;
  FLAG_HIDE_COUNT?: string;
  REJECTED_FLAGS_LIMIT?: string;
  MAX_COMMENT_CHARS?: string;
  MAX_NAME_CHARS?: string;
  DAILY_COMMENTS?: string;
  DAILY_VOTES?: string;
  DAILY_FLAGS?: string;
  NAME_CHANGE_DAYS?: string;
  MIN_RATINGS_FOR_AVERAGE?: string;
  LEVEL_REFRESH_DAYS?: string;
  BURST_MIN_RATINGS?: string;
  BURST_FACTOR?: string;
  BURST_BASELINE_DAYS?: string;
}
