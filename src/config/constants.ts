export const REGION = "europe-west2";
export const PROJECT_ID = "1008654973131";
export const FIREBASE_PROJECT_ID = "mantooq-test";
export const STORAGE_BUCKET = "mantooq-images-p";
export const AWS_REGION = "eu-west-1";
export const PRESIGNED_URL_EXPIRES_IN = 3600; // 1 hour

export const SUBSCRIPTION_SERVICE_ACCOUNT =
  "subscription-verifier@mantooq-test.iam.gserviceaccount.com";
export const APPLE_BUNDLE_ID = "com.ktc.MantooqAppiOS";
export const APPLE_APP_ID = 1624497481;
export const APPLE_SUBSCRIPTION_PRODUCTS = ["monthly_sub", "yearly_sub"] as const;
export const GOOGLE_PACKAGE_NAME = "ca.basira.mantooqapp";
export const GOOGLE_SUBSCRIPTION_PRODUCTS = ["premium_access"] as const;
export const GOOGLE_SUBSCRIPTION_BASE_PLANS = ["monthly", "yearly"] as const;
export const GOOGLE_PLAY_SUBSCRIPTION_TOPIC =
  "mantooq-play-subscription-notifications";

// Manual (admin) grants live in a fifth projection slot beside the store slots.
export const MANUAL_GRANT_PRODUCT_ID = "manual_grant";

// Kill switch: when false the projection ignores the manual slot and admin
// mutations are refused, so store users get exactly the pre-merge behaviour.
// Rollback path, not a second code path.
export const MANUAL_SLOT_ENABLED = true;

// Kill switch for the two web slots, read like MANUAL_SLOT_ENABLED: when false the projection
// ignores them, so a fault in web purchases can be taken out of everyone's entitlement at once.
export const WEB_SLOT_ENABLED = true;

// While old app versions (before ~90.4) still read `subscriptions_manual`, every
// manual mutation also mirrors the replayed expiry there. Flip off once those
// versions are negligible.
export const LEGACY_MIRROR_ENABLED = true;

// Production store states outrank sandbox and test ones before dates are
// compared. It was shipped false for the live sandbox stage on 2026-10-11, so
// test subscriptions could compete with the (production) manual slot, and set
// back to true once that stage passed.
export const ENVIRONMENT_PRIORITY_ENABLED = true;

// Manual grants are dated to the end of the day in the zone the legacy data uses.
export const MANUAL_GRANT_TIME_ZONE = "Africa/Cairo";

export const SUBSCRIPTION_SECRETS = {
  appleIssuerId: "APPLE_APP_STORE_ISSUER_ID",
  appleKeyId: "APPLE_APP_STORE_KEY_ID",
  applePrivateKey: "APPLE_APP_STORE_PRIVATE_KEY",
  accountBindingHmacKey: "SUBSCRIPTION_ACCOUNT_BINDING_HMAC_KEY",
} as const;

// Secret Manager names for the Stripe account that sells web subscriptions. The key's prefix
// decides the mode: a sandbox key writes the web test slot, a live key the production one.
export const STRIPE_WEB_SECRETS = {
  secretKey: "STRIPE_WEB_SECRET_KEY",
  webhookSecret: "STRIPE_WEB_WEBHOOK_SECRET",
  publishableKey: "STRIPE_WEB_PUBLISHABLE_KEY",
} as const;

/**
 * Memory for the functions a buyer waits on, from the app's offer button to the payment.
 *
 * Memory sets the processor share too, and an idle instance's start is mostly processor work:
 * at the default 256MB a start took 4 to 7 seconds, longer than the app waits for its link.
 */
export const WEB_CHECKOUT_MEMORY = "1GB" as const;

export const WEB_CORS_ALLOWED_ORIGINS = [
  "http://localhost:5000",
  "https://mantooq-web.onrender.com",
];

// Where the app sends a buyer to check out.
export const ACCOUNTS_SITE_ORIGIN = "https://accounts.mantooq.com";

/**
 * `ACCOUNTS_SITE_ORIGIN`, or the environment variable of the same name under the Functions
 * emulator. Deployed, the variable is ignored: links carry a one-time code, so a wrong value
 * would hand buyers' codes to another site.
 */
export function accountsSiteOrigin(env: NodeJS.ProcessEnv = process.env): string {
  return (env.FUNCTIONS_EMULATOR === "true" && env.ACCOUNTS_SITE_ORIGIN?.trim()) || ACCOUNTS_SITE_ORIGIN;
}

// Account emails (password reset, verification, email change) are sent by our own callables,
// because Firebase refuses edits to this project's Auth templates and action URL. Their links
// open this page instead of Firebase's, which reads only `mode`, `oobCode` and `lang`.
export const ACCOUNTS_ACTION_URL = "https://accounts.mantooq.com/action";
export const AUTH_EMAIL_FROM_ADDRESS = "noreply@mantooq.com";
// mantooq.com receives no mail, so replies go to a mailbox someone reads.
export const AUTH_EMAIL_REPLY_TO_ADDRESS = "mantooq@basira.ca";
export const AUTH_EMAIL_SES_REGION = "eu-west-1";
// Secret Manager names; the donation codebase reads the same two.
export const AUTH_EMAIL_SECRETS = {
  sesAccessKeyId: "AWS_SES_ACCESS_KEY_ID",
  sesSecretAccessKey: "AWS_SES_SECRET_ACCESS_KEY",
} as const;

// The reviews Worker on Cloudflare (workers/reviews/API.md). The relay forwards to it, and the
// account purge calls its service route.
export const REVIEWS_WORKER_URL = "https://reviews.good-storage.click";
// Secret Manager name of the key the Worker's service route compares with its `SERVICE_KEY`.
export const REVIEWS_SECRETS = {
  serviceKey: "REVIEWS_SERVICE_KEY",
} as const;
