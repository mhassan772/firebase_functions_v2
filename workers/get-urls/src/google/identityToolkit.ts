import { Env } from "../env";
import { getGoogleAccessToken } from "./accessToken";

export interface AuthAccount {
  emailVerified: boolean;
  /** The account's sign-ins, such as "password", "google.com" or "apple.com". */
  providerIds: string[];
  disabled: boolean;
  /** Seconds since the epoch; tokens issued before it were revoked. */
  validSince: number | null;
  /** Epoch milliseconds the account was created; null when Google did not say. */
  createdAtMs: number | null;
}

/** Looks up a Firebase Auth account by uid, the REST equivalent of `admin.auth().getUser`. */
export async function lookupAccount(uid: string, env: Env): Promise<AuthAccount | null> {
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/accounts:lookup`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${await getGoogleAccessToken(env)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ localId: [uid] }),
    }
  );
  if (!response.ok) {
    throw new Error(`Identity Toolkit lookup failed with HTTP ${response.status}`);
  }

  const { users } = (await response.json()) as {
    users?: {
      emailVerified?: boolean;
      providerUserInfo?: { providerId?: string }[];
      disabled?: boolean;
      validSince?: string;
      createdAt?: string;
    }[];
  };
  const user = users?.[0];
  if (!user) return null;

  return {
    emailVerified: user.emailVerified === true,
    providerIds: (user.providerUserInfo ?? []).flatMap((info) => (info.providerId ? [info.providerId] : [])),
    disabled: user.disabled === true,
    validSince: user.validSince ? Number(user.validSince) : null,
    createdAtMs: user.createdAt && Number.isFinite(Number(user.createdAt)) ? Number(user.createdAt) : null,
  };
}
