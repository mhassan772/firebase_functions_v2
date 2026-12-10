import { admin } from "../../config/admin";
import { REVIEWS_SECRETS, REVIEWS_WORKER_URL, STORAGE_BUCKET } from "../../config/constants";
import { AccountDeletionDeps } from "../../handlers/accountDeletionHandlers";
import { bucketPurgeStorage, PurgeBucket } from "../../services/accountDeletion/purge";
import { sesMailer } from "../../services/email/sesMailer";
import { deleteUserReviews } from "../../services/reviews/deleteUserReviews";
import { deleteWebCustomer } from "../../services/webSubscriptions/accountDeletion";
import { webGatewayFromEnv } from "../webSubscriptions/deps";

let deps: AccountDeletionDeps | undefined;

/** The live Auth, SES, Firestore, Storage, Stripe and reviews Worker, created on first use per instance. */
export function accountDeletionDeps(): AccountDeletionDeps {
  deps ??= {
    auth: admin.auth(),
    mailer: sesMailer,
    purge: {
      firestore: admin.firestore(),
      storage: bucketPurgeStorage(admin.storage().bucket(STORAGE_BUCKET) as unknown as PurgeBucket),
      now: Date.now,
      cancelWebSubscription: (uid) =>
        deleteWebCustomer(uid, { firestore: admin.firestore(), gateway: webGatewayFromEnv }),
      // The emulators have no reviews Worker and no service key, and an emulated account has no
      // reviews in the live one, so the step has nothing to delete there.
      deleteReviews: (uid) =>
        process.env.FUNCTIONS_EMULATOR === "true"
          ? Promise.resolve(0)
          : deleteUserReviews(uid, {
              fetch,
              baseUrl: REVIEWS_WORKER_URL,
              serviceKey: process.env[REVIEWS_SECRETS.serviceKey],
            }),
    },
  };
  return deps;
}
