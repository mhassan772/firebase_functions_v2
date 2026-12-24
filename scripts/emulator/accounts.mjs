/** The seeded accounts and campaigns of the local accounts test stack, shared by its scripts. */

export const PROJECT_ID = 'demo-mantooq'

// Test-only password, shared by every seeded account. It exists only in the local Auth emulator.
export const TEST_PASSWORD = 'mantooq-accounts-test'

// Uids shaped like real ones (letters and digits, 20 to 40 long): the purge refuses any other shape.
export const ACCOUNTS = {
  plain: { uid: 'AccountsTestPlainUser00000001', email: 'plain@example.com', displayName: 'Plain tester' },
  apple: { uid: 'AccountsTestAppleRenewing0001', email: 'apple-renewing@example.com', displayName: 'Apple subscriber' },
  data: { uid: 'AccountsTestWithData000000001', email: 'with-data@example.com', displayName: 'Tester with data' },
  // Known countries for the price tiers on /subscribe (see WEB_PRICING in seed-accounts.mjs).
  lowTier: { uid: 'AccountsTestKnownSaudi000001', email: 'sa-buyer@example.com', displayName: 'Saudi buyer' },
  reducedTier: { uid: 'AccountsTestKnownEmirati0001', email: 'ae-buyer@example.com', displayName: 'Emirati buyer' },
  // Free, with enough listening for the seeded campaigns.
  listener: { uid: 'AccountsTestListener00000001', email: 'listener@example.com', displayName: 'Keen listener' },
  // Signs in to the admin portal with the admin role.
  portalAdmin: { uid: 'AccountsTestPortalAdmin00001', email: 'portal-admin@example.com', displayName: 'Portal admin' },
}

/** Live campaigns with a web offer: one with 40% off the first year, one that is only a link. */
export const CAMPAIGNS = { offer: 'c_seed_offer', link: 'c_seed_link' }
