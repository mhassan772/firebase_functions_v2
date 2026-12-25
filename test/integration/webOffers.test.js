// The app-to-page handoff, the checkout pass and campaign discounts against the Firestore and Auth
// emulators, with the in-memory Stripe. Run with `npm run test:integration`.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { before, beforeEach, describe, test } = require("node:test");

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "FIRESTORE_EMULATOR_HOST must point at the emulator");
assert.ok(process.env.FIREBASE_AUTH_EMULATOR_HOST, "FIREBASE_AUTH_EMULATOR_HOST must point at the emulator");

const { admin } = require("../../lib/config/admin");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const { createFakeStripe, DAY } = require("../helpers/fakeStripeGateway");
const { NOW: CAMPAIGN_NOW, offerDraft } = require("../helpers/inAppCampaignDrafts");
const { readPublishedCampaign, writeRevision, writeStatus } = require("../../lib/services/inAppCampaigns");
const { issueHandoffCode } = require("../../lib/services/webOffers");
const { firestoreWebPurchaseThrottle } = require("../../lib/services/webSubscriptions/purchaseThrottle");
const { createPriceLookup } = require("../../lib/services/webSubscriptions/pricing");
const { billingNotifier } = require("../../lib/services/webSubscriptions/billingEmails");
const { syncWebEntitlement } = require("../../lib/services/webSubscriptions/sync");
const { masterSaysPremium } = require("../../lib/services/urlGrantsLedger");
const { purgeAccount } = require("../../lib/services/accountDeletion/purge");
const { handleExchangeWebHandoff, handleStartWebHandoff } = require("../../lib/handlers/webHandoffHandlers");
const { handleFinishWebPurchase, handleGetWebPlans, handleStartWebPurchase } = require("../../lib/handlers/webPurchaseHandlers");
const { handleGetWebSubscription, handleManageWebSubscription } = require("../../lib/handlers/webManageHandlers");
const { reasonOf } = require("../../lib/utils/callableAuth");

const db = () => admin.firestore();
const UID = "OfferBuyerAaaaaaaaaaaa01";
const OTHER = "OfferBuyerBbbbbbbbbbbb02";
const DISABLED = "OfferBuyerCccccccccccc03";
const EMAIL = "record@example.test";
const OFFER = "c_offer_2027";
const SECOND = "c_second_2027";
const PLAIN = "c_plain_2027";
const PRICES = { web_monthly: 499, web_yearly: 4999, web_lifetime: 14999 };
const CREATE_CALLS = ["createCustomer", "createSubscription", "createInvoice", "createInvoiceItem", "confirmPaymentIntent"];

before(async () => {
  await admin.auth().createUser({ uid: UID, email: EMAIL, emailVerified: true }).catch(() => {});
  await admin.auth().createUser({ uid: OTHER, email: "other@example.test", emailVerified: true }).catch(() => {});
  await admin.auth().createUser({ uid: DISABLED, email: "disabled@example.test", emailVerified: true, disabled: true }).catch(() => {});
});

async function clearFirestore() {
  const response = await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-mantooq/databases/(default)/documents`,
    { method: "DELETE" }
  );
  assert.ok(response.ok, `clearing Firestore failed: ${response.status}`);
}
beforeEach(clearFirestore);

const read = async (path) => (await db().doc(path).get()).data();
const count = async (collection) => (await db().collection(collection).get()).size;
const statsOf = async (id) => (await read(`inapp_campaigns/${id}`)).stats;
const entryOf = (purchaseId) => read(`web_purchases/${purchaseId}`);
const hash = (secret) => crypto.createHash("sha256").update(secret, "utf8").digest("hex");

/** Publishes a live campaign with a web offer; `offer` null is a link with no discount. */
async function publish(id, { percentOff = 40, plans = ["yearly"], deadlineMs = Date.now() + 10 * DAY * 1000, offer, testers = null, campaign = {} } = {}) {
  const draft = offerDraft().campaign;
  await writeRevision(db(), {
    name: id,
    campaign: {
      ...Object.fromEntries(Object.entries(draft).filter(([, value]) => value !== null)),
      id, v: 1, start: "2026-01-01T00:00:00Z", end: new Date(Date.now() + 60 * DAY * 1000).toISOString(),
      audience: { sub: "free" }, ...campaign,
    },
    offer: offer === null ? null : { percentOff, plans, deadline: Timestamp.fromMillis(deadlineMs) },
    sourceId: id,
    testers,
    by: { uid: "admin-1", email: null },
  }, CAMPAIGN_NOW);
}
const end = (id, revokeGrants) => writeStatus(db(), id, "ended", revokeGrants, CAMPAIGN_NOW);

async function setup({ config = {}, taxRates, known = { storePurchase: [] } } = {}) {
  const fake = createFakeStripe({ nowSec: Math.floor(Date.now() / 1000) - 60, taxRates });
  await db().doc("web_pricing/config").set({
    salesEnabled: true, taxEnabled: false, testers: [UID, OTHER], countries: { SA: "low" }, blockedCountries: [], ...config,
  });
  const deps = {
    firestore: db(),
    auth: admin.auth(),
    gateway: fake,
    publishableKey: "pk_test_fake",
    storeCountry: { knownCountries: async () => known },
    throttle: firestoreWebPurchaseThrottle(db),
    now: () => new Date(),
    prices: createPriceLookup(fake),
    notify: billingNotifier(db()),
    isPremium: async (uid, nowMs) => masterSaysPremium(await read(`subscription_master/${uid}`), nowMs),
    listenedSeconds: async (uid) => (await read(`listener_totals/${uid}`))?.totalSeconds ?? 0,
    accountsOrigin: "https://accounts.example.test",
  };
  return { fake, deps };
}

const caller = (uid = UID, { verified = true } = {}) => ({
  auth: { uid, token: { email: "token@example.test", email_verified: verified, firebase: { sign_in_provider: "password" } } },
  rawRequest: { ip: "203.0.113.7" },
});
const NOBODY = { rawRequest: { ip: "203.0.113.9" } };

async function refused(promise, code, reason) {
  try {
    await promise;
  } catch (error) {
    assert.deepEqual([error.code, reasonOf(error)], [code, reason], error.message);
    return error;
  }
  assert.fail(`expected ${code}/${reason}`);
}

const tap = (env, campaignId = OFFER, context = caller()) => handleStartWebHandoff({ campaignId }, context, env.deps);
const codeOf = ({ url }) => new URL(url).hash.slice("#h=".length);
const exchange = (env, code) => handleExchangeWebHandoff({ code }, NOBODY, env.deps);
const passFor = async (env, campaignId = OFFER, uid = UID) => (await exchange(env, codeOf(await tap(env, campaignId, caller(uid))))).pass;
/** A buyer by pass has no session at all; without a pass, the signed-in account. */
const plansOf = (env, pass) => handleGetWebPlans(pass ? { pass } : {}, pass ? NOBODY : caller(), env.deps);
const offerOn = (plans, plan) => plans.plans.find((row) => row.plan === plan).offer;

/** `list` is the list price the page showed; null is a page from before the field existed. */
async function buy(env, plan, acceptedTotal, { pass, context, list = PRICES[plan], token: tokenOptions = {} } = {}) {
  const token = env.fake.addToken({ setupFutureUsage: plan === "web_lifetime" ? null : "off_session", ...tokenOptions });
  const request = { plan, confirmationToken: token, acceptedTotal, ...(list === null ? {} : { acceptedListAmount: list }), lang: "en", ...(pass === undefined ? {} : { pass }) };
  const again = () => handleStartWebPurchase(request, context ?? (pass === undefined ? caller() : NOBODY), env.deps);
  return { result: await again(), again };
}
const creates = (fake) => fake.callNames().filter((name) => CREATE_CALLS.includes(name));
const invoiceOf = (env, entry) => env.fake.state.invoices.get(entry.stripe.invoiceId);
const ONTARIO = { country: "CA", billing: { country: "CA", state: "ON", postal_code: "M5V 3L9" } };
const TAXED = { config: { taxEnabled: true }, taxRates: { ON: 0.13 } };

/** Everything a paid purchase must agree on: the quote, the ledger, the invoice and the charge. */
async function assertPaid(env, result, { amount, discount, tax = 0 }) {
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  const entry = await entryOf(result.purchaseId);
  const total = amount - discount + tax;
  assert.deepEqual([entry.status, entry.amount, entry.discount, entry.tax, entry.total], ["paid", amount, discount, tax, total]);
  assert.equal(invoiceOf(env, entry).total, total);
  assert.equal(env.fake.state.charges.get(entry.stripe.chargeId).amount, total);
  return entry;
}

// ---------------------------------------------------------------------------

describe("startWebHandoff", () => {
  test("a tap: the link, the code stored only as its hash, the grant and the counters", async () => {
    const env = await setup();
    const deadlineMs = Date.now() + 5 * DAY * 1000;
    await publish(OFFER, { deadlineMs });
    const reply = await tap(env);
    assert.equal(reply.expiresInSeconds, 120);
    assert.match(reply.url, /^https:\/\/accounts\.example\.test\/subscribe#h=[A-Za-z0-9_-]{43}$/);
    const code = await read(`web_handoff_codes/${hash(codeOf(reply))}`);
    assert.deepEqual([code.uid, code.campaignId, code.grantId, code.usedAt], [UID, OFFER, `${OFFER}_${UID}`, null]);
    assert.equal(code.expiresAt.toMillis() - code.createdAt.toMillis(), 120_000);
    assert.ok(!JSON.stringify(code).includes(codeOf(reply)), "the code itself is nowhere");
    const { createdAt, expiresAt, ...grant } = await read(`web_offer_grants/${OFFER}_${UID}`);
    assert.deepEqual(grant, { uid: UID, campaignId: OFFER, isTest: false, percentOff: 40, plans: ["yearly"], usedAt: null, purchaseId: null });
    assert.equal(expiresAt.toMillis(), deadlineMs);
    assert.ok(createdAt);
    assert.deepEqual(await statsOf(OFFER), { taps: 1, grants: 1, purchases: 0, revenueCents: 0 });
  });

  test("a second tap reuses the same grant, whatever the campaign says now", async () => {
    const env = await setup();
    await publish(OFFER);
    await tap(env);
    const first = await read(`web_offer_grants/${OFFER}_${UID}`);
    await publish(OFFER, { percentOff: 70, plans: ["monthly"] });
    await tap(env);
    assert.deepEqual(await read(`web_offer_grants/${OFFER}_${UID}`), first);
    assert.deepEqual(await statsOf(OFFER), { taps: 2, grants: 1, purchases: 0, revenueCents: 0 });
  });

  test("two taps at once make one grant", async () => {
    const env = await setup();
    await publish(OFFER);
    await Promise.all([tap(env), tap(env)]);
    assert.deepEqual([await count("web_offer_grants"), await count("web_handoff_codes"), (await statsOf(OFFER)).grants], [1, 2, 1]);
  });

  test("a count that cannot be written never fails the tap", async () => {
    const env = await setup();
    await publish(OFFER);
    const campaign = await readPublishedCampaign(db(), OFFER);
    await db().doc(`inapp_campaigns/${OFFER}`).delete();
    const issued = await issueHandoffCode(db(), UID, OFFER, campaign, env.deps.now());
    assert.deepEqual([issued.kind, issued.grantCreated], ["issued", true]);
    assert.equal(await count("web_handoff_codes"), 1);
  });

  test("a campaign without a discount gives a code and no grant", async () => {
    const env = await setup();
    await publish(PLAIN, { offer: null });
    const reply = await tap(env, PLAIN);
    assert.equal((await read(`web_handoff_codes/${hash(codeOf(reply))}`)).grantId, null);
    assert.equal(await count("web_offer_grants"), 0);
    assert.deepEqual(await statsOf(PLAIN), { taps: 1, grants: 0, purchases: 0, revenueCents: 0 });
  });

  test("campaign_unavailable: unknown, paused, ended, not started, past its end, or with no web offer", async () => {
    const env = await setup();
    const gone = () => refused(tap(env), "failed-precondition", "campaign_unavailable");
    await gone();
    await publish(OFFER);
    await writeStatus(db(), OFFER, "paused", false, CAMPAIGN_NOW);
    await gone();
    await end(OFFER, false);
    await gone();
    await publish(OFFER);
    const ref = db().doc(`inapp_campaigns/${OFFER}`);
    await ref.update({ "campaign.start": new Date(Date.now() + 60_000).toISOString() });
    await gone();
    await ref.update({ "campaign.start": "2026-01-01T00:00:00Z", "campaign.end": new Date(Date.now() - 1000).toISOString() });
    await gone();
    await ref.update({ "campaign.end": "2099-01-01T00:00:00Z", "campaign.web_offer": FieldValue.delete() });
    await gone();
    assert.equal(await count("web_handoff_codes"), 0);
  });

  test("campaign_unavailable while web sales are off for the account: the switch, a sandbox key for a non-tester, no key", async () => {
    const env = await setup();
    await publish(OFFER);
    const gone = (context) => refused(tap(env, OFFER, context), "failed-precondition", "campaign_unavailable");
    const config = db().doc("web_pricing/config");
    await config.update({ salesEnabled: false });
    await gone();
    await config.update({ salesEnabled: true, testers: [OTHER] });
    await gone();
    assert.ok((await tap(env, OFFER, caller(OTHER))).url);
    await config.update({ testers: [UID] });
    const { gateway } = env.deps;
    env.deps.gateway = undefined;
    await gone();
    assert.deepEqual([await count("web_offer_grants"), await count("web_handoff_codes"), (await statsOf(OFFER)).taps], [1, 1, 1], "only the tester's");
    env.deps.gateway = gateway;
    assert.ok((await tap(env)).url);
  });

  test("not_eligible: a premium account on a free campaign, a free one on a premium campaign, too few hours", async () => {
    const env = await setup();
    await publish(OFFER);
    await publish(PLAIN, { offer: null, campaign: { audience: { sub: "premium" } } });
    await refused(tap(env, PLAIN), "permission-denied", "not_eligible");
    await db().doc(`subscription_master/${UID}`).set({ active: true, expiresAt: Timestamp.fromMillis(Date.now() + DAY * 1000) });
    await refused(tap(env), "permission-denied", "not_eligible");
    assert.ok((await tap(env, PLAIN)).url);
    assert.equal(await count("web_offer_grants"), 0);

    await publish(SECOND, { campaign: { audience: { sub: "any", min_hours: 20 } } });
    await refused(tap(env, SECOND), "permission-denied", "not_eligible");
    await db().doc(`listener_totals/${UID}`).set({ totalSeconds: 20 * 3600 - 1 });
    await refused(tap(env, SECOND), "permission-denied", "not_eligible");
    await db().doc(`listener_totals/${UID}`).set({ totalSeconds: 20 * 3600 });
    assert.ok((await tap(env, SECOND)).url);
  });

  test("a country rule is the phone's to judge: an account the server knows elsewhere still gets a link", async () => {
    const env = await setup({ known: { appReport: "EG", storePurchase: ["EG"] } });
    await publish(OFFER, { campaign: { audience: { sub: "any", countries: { mode: "only", codes: ["AE", "SA"], unknown: "hide" } } } });
    assert.ok((await tap(env)).url);
  });

  test("a test copy: refused to a non-tester; a tester's tap and grant are not counted", async () => {
    const env = await setup();
    const id = `${OFFER}_test`;
    await publish(id, { testers: [UID] });
    await refused(tap(env, id, caller(OTHER)), "permission-denied", "not_eligible");
    assert.ok((await tap(env, id)).url);
    assert.equal((await read(`web_offer_grants/${id}_${UID}`)).isTest, true);
    assert.deepEqual(await statsOf(id), { taps: 0, grants: 0, purchases: 0, revenueCents: 0 });
  });

  test("account_unavailable: an unverified email, a deleted account; no session is unauthenticated", async () => {
    const env = await setup();
    await publish(OFFER);
    await refused(tap(env, OFFER, caller(UID, { verified: false })), "failed-precondition", "account_unavailable");
    await assert.rejects(tap(env, OFFER, NOBODY), (error) => error.code === "unauthenticated");
    await db().doc(`deleted_accounts/${UID}`).set({ state: "deleted" });
    await refused(tap(env), "failed-precondition", "account_unavailable");
    assert.deepEqual([await count("web_handoff_codes"), await count("web_offer_grants")], [0, 0]);
  });

  test("too_many_requests after 30 codes in a day, for that account alone", async () => {
    const env = await setup();
    await publish(OFFER);
    for (let index = 0; index < 30; index++) await tap(env);
    await refused(tap(env), "resource-exhausted", "too_many_requests");
    assert.equal(await count("web_handoff_codes"), 30);
    assert.equal((await statsOf(OFFER)).taps, 30);
    assert.ok((await tap(env, OFFER, caller(OTHER))).url);
    env.deps.now = () => new Date(Date.now() + DAY * 1000 + 1000);
    assert.ok((await tap(env)).url, "a day later");
  });

  test("invalid requests", async () => {
    const env = await setup();
    for (const data of [undefined, {}, { campaignId: 1 }, { campaignId: "../x" }, { campaignId: OFFER, extra: 1 }]) {
      await refused(handleStartWebHandoff(data, caller(), env.deps), "invalid-argument", "invalid_request");
    }
  });
});

describe("exchangeWebHandoff", () => {
  test("a code buys one pass for 30 minutes, stored only as its hash, and names the account", async () => {
    const env = await setup();
    await publish(OFFER);
    const code = codeOf(await tap(env));
    const reply = await exchange(env, code);
    assert.deepEqual(Object.keys(reply).sort(), ["campaignId", "email", "expiresAt", "pass"]);
    assert.deepEqual([reply.email, reply.campaignId], [EMAIL, OFFER]);
    assert.ok(Math.abs(reply.expiresAt - Date.now() - 30 * 60_000) < 10_000);
    const stored = await read(`web_checkout_passes/${hash(reply.pass)}`);
    assert.deepEqual([stored.uid, stored.campaignId, stored.grantId], [UID, OFFER, `${OFFER}_${UID}`]);
    assert.equal(stored.expiresAt.toMillis(), reply.expiresAt);
    await refused(exchange(env, code), "failed-precondition", "code_invalid");
    assert.equal(await count("web_checkout_passes"), 1);
  });

  test("two exchanges of one code at once give one pass", async () => {
    const env = await setup();
    await publish(OFFER);
    const code = codeOf(await tap(env));
    const settled = await Promise.allSettled([exchange(env, code), exchange(env, code)]);
    assert.deepEqual(settled.map((row) => row.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(await count("web_checkout_passes"), 1);
  });

  test("code_invalid: expired, unknown, malformed, a pass, or an account deleted, missing or disabled since", async () => {
    const env = await setup();
    await publish(OFFER);
    const code = codeOf(await tap(env));
    const invalid = (value) => refused(exchange(env, value), "failed-precondition", "code_invalid");
    env.deps.now = () => new Date(Date.now() + 121_000);
    await invalid(code);
    env.deps.now = () => new Date();
    for (const value of ["A".repeat(43), "not a code/../", "", await passFor(env)]) await invalid(value);
    await db().doc(`deleted_accounts/${UID}`).set({ state: "deleted" });
    await invalid(code);
    await db().doc(`deleted_accounts/${UID}`).delete();
    for (const uid of [DISABLED, "OfferBuyerDdddddddddddd04"]) {
      await db().doc(`web_handoff_codes/${hash(code)}`).update({ uid });
      await invalid(code);
    }
    await db().doc(`web_handoff_codes/${hash(code)}`).update({ uid: UID });
    assert.ok((await exchange(env, code)).pass, "a refusal did not use it up");
    for (const data of [{}, { code: 1 }, { code, extra: 1 }]) {
      await refused(handleExchangeWebHandoff(data, NOBODY, env.deps), "invalid-argument", "invalid_request");
    }
  });

  test("only failures count against the address, and a valid code works from one that is full", async () => {
    const env = await setup();
    await publish(OFFER);
    const code = codeOf(await tap(env));
    const second = codeOf(await tap(env));
    const counters = async () => (await db().collection("web_purchase_throttle").get()).docs.filter((doc) => doc.id.startsWith("handoff_ip_"));
    await exchange(env, second);
    assert.equal((await counters()).length, 0, "a good exchange counts nothing");
    await exchange(env, "x").catch(() => {});
    const [counter] = await counters();
    assert.equal(counter.get("count"), 1);
    assert.ok(!JSON.stringify([counter.id, counter.data()]).includes("203.0.113.9"), "the address is hashed");
    await counter.ref.update({ count: 300 });
    for (const bad of ["x", "A".repeat(43), second]) await refused(exchange(env, bad), "resource-exhausted", "throttled");
    assert.ok((await exchange(env, code)).pass);
  });
});

describe("the checkout pass", () => {
  test("alone it sees the plans, buys, finishes and shows the subscription; the email comes from the Auth record", async () => {
    const env = await setup();
    await publish(OFFER);
    const pass = await passFor(env);
    const plans = await plansOf(env, pass);
    assert.ok(Math.abs(plans.serverNow - Date.now()) < 10_000);
    const { expiresAt, ...offer } = offerOn(plans, "web_yearly");
    assert.deepEqual(offer, { grantId: `${OFFER}_${UID}`, campaignId: OFFER, percentOff: 40, amountOff: 2000, discountedAmount: 2999 });
    assert.equal(expiresAt, (await read(`web_offer_grants/${OFFER}_${UID}`)).expiresAt.toMillis());
    assert.equal(offerOn(plans, "web_monthly"), undefined);

    const { result } = await buy(env, "web_yearly", 2999, { pass, token: { behavior: "requires_action" } });
    assert.equal(result.status, "requires_action");
    const entry = await entryOf(result.purchaseId);
    env.fake.completeAction(entry.stripe.paymentIntentId);
    assert.deepEqual(await handleFinishWebPurchase({ purchaseId: result.purchaseId, pass }, NOBODY, env.deps), { status: "succeeded" });
    assert.equal(env.fake.state.customers.get(entry.stripe.customerId).email, EMAIL);
    const view = await handleGetWebSubscription({ pass }, NOBODY, env.deps);
    assert.deepEqual([view.state, view.plan, view.amount], ["active", "web_yearly", 4999], "it renews at the full price");
    assert.equal("card" in view, false, "a pass never sees the saved card");
    assert.ok((await handleGetWebSubscription({}, caller(), env.deps)).card.last4, "the account itself does");
    assert.equal((await read(`subscription_master/${UID}`)).active, true);
  });

  test("pass_invalid: expired, unknown, malformed or of an account no longer in force, and never the session instead", async () => {
    const env = await setup();
    await publish(OFFER);
    const pass = await passFor(env);
    const everywhere = async (value) => {
      for (const context of [NOBODY, caller(UID), caller(OTHER)]) {
        for (const call of [
          () => handleGetWebPlans({ pass: value }, context, env.deps),
          () => handleGetWebSubscription({ pass: value }, context, env.deps),
          () => handleFinishWebPurchase({ purchaseId: "a".repeat(32), pass: value }, context, env.deps),
          () => buy(env, "web_yearly", 4999, { context, pass: value }),
        ]) {
          await refused(call(), "failed-precondition", "pass_invalid");
        }
      }
    };
    for (const value of ["A".repeat(43), "", "short", 7, false, {}, [pass]]) await everywhere(value);
    env.deps.now = () => new Date(Date.now() + 30 * 60_000 + 1000);
    await everywhere(pass);
    env.deps.now = () => new Date();
    await db().doc(`web_checkout_passes/${hash(pass)}`).update({ uid: DISABLED });
    await everywhere(pass);
    await db().doc(`web_checkout_passes/${hash(pass)}`).delete();
    await everywhere(pass);
    assert.deepEqual(creates(env.fake), []);
    assert.equal((await handleGetWebPlans({ pass: null }, caller(), env.deps)).plans.length, 3, "null is the SDK's undefined: no pass");
  });

  test("a deleted account's pass is refused at the gate", async () => {
    const env = await setup();
    await publish(OFFER);
    const pass = await passFor(env);
    await db().doc(`deleted_accounts/${UID}`).set({ state: "deleted" });
    await refused(plansOf(env, pass), "permission-denied", "account_deleted");
    await refused(buy(env, "web_yearly", 2999, { pass }), "permission-denied", "account_deleted");
  });

  test("a pass decides alone over another signed-in account, and cannot touch another account's purchase", async () => {
    const env = await setup();
    await publish(OFFER);
    const theirs = await buy(env, "web_monthly", 499, { context: caller(OTHER) });
    const pass = await passFor(env);
    await assert.rejects(
      handleFinishWebPurchase({ purchaseId: theirs.result.purchaseId, pass }, caller(OTHER), env.deps),
      (error) => reasonOf(error) === "purchase_not_found"
    );
    assert.equal((await handleGetWebSubscription({ pass }, caller(OTHER), env.deps)).state, "none", "the pass's account, not the session's");
    const { result } = await buy(env, "web_yearly", 2999, { pass, context: caller(OTHER) });
    assert.equal((await entryOf(result.purchaseId)).uid, UID);
    assert.equal((await read(`subscription_master/${OTHER}`)).productId, "web_monthly");
  });

  test("every other callable refuses a valid pass without a session", async () => {
    const env = await setup();
    await publish(OFFER);
    const pass = await passFor(env);
    const index = require("../../lib/index.js");
    const callables = Object.entries(index).filter(([, fn]) => fn.__endpoint?.callableTrigger);
    assert.ok(callables.length >= 19, `only ${callables.length} callables found`);
    const accepts = ["getWebPlans", "startWebPurchase", "finishWebPurchase", "getWebSubscription"];
    assert.deepEqual(accepts.filter((name) => !callables.some(([exported]) => exported === name)), []);
    const withoutSession = [];
    for (const [name, fn] of callables) {
      const error = await fn.run({ pass }, NOBODY).then(() => undefined, (caught) => caught);
      if (accepts.includes(name)) {
        assert.ok(error?.code !== "unauthenticated" && reasonOf(error ?? {}) !== "pass_invalid", `${name} knows the pass`);
        continue;
      }
      assert.ok(error, `${name} answered a pass`);
      if (error.code !== "unauthenticated") withoutSession.push([name, error.code]);
    }
    // These read the request before the caller. A well-formed one shows that a session is still
    // what they ask for; the exchange alone has none, and takes a code, never a pass.
    const wellFormed = {
      adminManageSubscription: { action: "get", uid: UID },
      getSubscriptionAccountBinding: { platform: "google" },
      manageSubscriptionDevice: { action: "list" },
      verifySubscription: { platform: "google", purchaseToken: "token" },
    };
    assert.deepEqual(withoutSession.sort(), [...Object.keys(wellFormed), "exchangeWebHandoff"].sort().map((name) => [name, "invalid-argument"]));
    for (const [name, request] of Object.entries(wellFormed)) {
      await assert.rejects(index[name].run(request, NOBODY), (error) => error.code === "unauthenticated", name);
      await assert.rejects(index[name].run({ ...request, pass }, NOBODY), (error) => ["unauthenticated", "invalid-argument"].includes(error.code), name);
    }
    for (const action of ["cancel", "resume", "authenticate", "quote_switch_yearly", "quote_lifetime"]) {
      await assert.rejects(index.manageWebSubscription.run({ action, pass }, NOBODY), (error) => error.code === "unauthenticated", action);
    }
  });
});

describe("a discounted purchase", () => {
  test("each plan by a signed-in buyer: quote, ledger, invoice and charge agree; the grant is used and counted once", async () => {
    for (const [plan, percentOff, discount] of [["web_monthly", 50, 250], ["web_yearly", 40, 2000], ["web_lifetime", 33, 4950], ["web_monthly", 95, 449]]) {
      await clearFirestore();
      const env = await setup();
      await publish(OFFER, { percentOff, plans: [plan.slice(4)] });
      await tap(env);
      const amount = PRICES[plan];
      const offer = offerOn(await plansOf(env), plan);
      assert.deepEqual([offer.amountOff, offer.discountedAmount], [discount, amount - discount]);
      assert.equal(offer.percentOff, percentOff === 95 ? 89 : percentOff, "the real percentage when the minimum charge cut it");
      const { result, again } = await buy(env, plan, offer.discountedAmount);
      const entry = await assertPaid(env, result, { amount, discount });
      const grantId = `${OFFER}_${UID}`;
      assert.deepEqual(entry.offer, { grantId, campaignId: OFFER, percentOff, amountOff: discount }, "the ledger keeps the campaign's percentage");
      assert.equal(entry.campaignId, OFFER);
      const grant = await read(`web_offer_grants/${grantId}`);
      assert.equal(grant.purchaseId, result.purchaseId);
      assert.ok(grant.usedAt);
      const stats = { taps: 1, grants: 1, purchases: 1, revenueCents: amount - discount };
      assert.deepEqual(await statsOf(OFFER), stats);

      const created = env.fake.calls.find((call) => call.name === (plan === "web_lifetime" ? "createInvoice" : "createSubscription")).args.params;
      assert.deepEqual(created.discounts, [{ coupon: `mq_once_${discount}` }]);
      assert.deepEqual([created.metadata.campaignId, created.metadata.grantId], [OFFER, grantId]);
      const [email] = (await db().collection("web_email_outbox").get()).docs.map((doc) => doc.data());
      assert.deepEqual([email.kind, email.amount, email.discount, email.total], ["purchase_confirmed", amount, discount, amount - discount]);

      assert.equal((await again()).status, "succeeded", "the same token again");
      await syncWebEntitlement(UID, env.deps);
      assert.deepEqual(await statsOf(OFFER), stats, "counted once");
      assert.equal(env.fake.state.charges.size, 1);
      assert.equal(offerOn(await plansOf(env), plan), undefined, "a used grant is gone");
    }
  });

  test("tax on: the discount comes off before tax, and quote and invoice agree", async () => {
    for (const plan of ["web_yearly", "web_lifetime"]) {
      await clearFirestore();
      const env = await setup(TAXED);
      await publish(OFFER, { plans: ["yearly", "lifetime"] });
      const pass = await passFor(env);
      const amount = PRICES[plan];
      const discount = offerOn(await plansOf(env, pass), plan).amountOff;
      const tax = Math.round((amount - discount) * 0.13);
      const asked = await buy(env, plan, amount - discount, { pass, token: ONTARIO });
      assert.deepEqual(asked.result.quote, {
        plan, tier: "standard", amount, discount, tax, total: amount - discount + tax, currency: "usd", reason: "tax",
      });
      assert.deepEqual(creates(env.fake), []);
      const { result } = await buy(env, plan, asked.result.quote.total, { pass, token: ONTARIO });
      await assertPaid(env, result, { amount, discount, tax });
      assert.equal((await statsOf(OFFER)).revenueCents, amount - discount + tax);
    }
  });

  test("a card from a dearer country re-prices with the discount of the dearer price", async () => {
    const env = await setup({ known: { appReport: "SA", storePurchase: [] } });
    await publish(OFFER);
    await tap(env);
    assert.equal(offerOn(await plansOf(env), "web_yearly").discountedAmount, 1199);
    const { quote } = (await buy(env, "web_yearly", 1199)).result;
    assert.deepEqual([quote.reason, quote.amount, quote.discount, quote.total], ["card_country", 4999, 2000, 2999]);
    await assertPaid(env, (await buy(env, "web_yearly", 2999)).result, { amount: 4999, discount: 2000 });
  });

  // A discount on the dearer tier can cost exactly what the page showed for the cheaper one.
  for (const [plan, percentOff, shown, list] of [
    ["web_monthly", 20, 399, 399],
    ["web_yearly", 20, 3999, 3999],
    ["web_lifetime", 20, 11999, 11999],
    ["web_monthly", 90, 50, 399],
  ]) {
    test(`the renewal price is confirmed too: ${plan} -${percentOff}% shown as ${shown} from ${list} re-prices on a dearer card`, async () => {
      const env = await setup({ config: { countries: { SA: "reduced" } }, known: { appReport: "SA", storePurchase: [] } });
      await publish(OFFER, { percentOff, plans: [plan.slice(4)] });
      await tap(env);
      const amount = PRICES[plan];
      const discount = amount - shown;
      for (const sent of [list, null]) {
        const { result } = await buy(env, plan, shown, { list: sent });
        assert.deepEqual(result, {
          status: "reprice",
          quote: { plan, tier: "standard", amount, discount, tax: 0, total: shown, currency: "usd", reason: "card_country" },
        }, `list ${sent}`);
      }
      assert.deepEqual([creates(env.fake), await count("web_purchases")], [[], 0]);
      await assertPaid(env, (await buy(env, plan, shown, { list: amount })).result, { amount, discount });
    });
  }

  test("a page that sends no list price: re-priced while a discount applies, unchanged without one", async () => {
    const env = await setup();
    await publish(OFFER);
    await tap(env);
    assert.equal((await buy(env, "web_yearly", 2999, { list: null })).result.quote.reason, "price_changed");
    assert.deepEqual(creates(env.fake), []);
    await assertPaid(env, (await buy(env, "web_monthly", 499, { list: null })).result, { amount: 499, discount: 0 });
    await refused(buy(env, "web_yearly", 2999, { list: "4999" }), "invalid-argument", "invalid_request");
  });

  test("Stripe refusing the coupon: abandoned at once, nothing left behind, and the next try goes through", async () => {
    for (const [plan, call] of [["web_yearly", "createSubscription"], ["web_lifetime", "createInvoice"], ["web_lifetime", "createInvoiceItem"], ["web_lifetime", "finalizeInvoice"]]) {
      await clearFirestore();
      const env = await setup();
      await publish(OFFER, { plans: ["yearly", "lifetime"] });
      await tap(env);
      const amount = PRICES[plan];
      const discount = plan === "web_yearly" ? 2000 : 6000;
      env.fake.failures.set(call, Object.assign(new Error("No such coupon"), { type: "StripeInvalidRequestError", rawType: "invalid_request_error", code: "resource_missing" }));
      await refused(buy(env, plan, amount - discount), "failed-precondition", "purchase_not_started");
      const [entry] = (await db().collection("web_purchases").get()).docs.map((doc) => doc.data());
      assert.deepEqual([entry.status, entry.failure], ["abandoned", "create_resource_missing"], call);
      assert.equal(env.fake.state.invoices.size, 0, `${call}: no draft`);
      await assertPaid(env, (await buy(env, plan, amount - discount)).result, { amount, discount });
    }
  });

  test("an unclear failure at Stripe keeps the entry pending and the lock held", async () => {
    const env = await setup();
    env.fake.failures.set("createSubscription", Object.assign(new Error("reset"), { type: "StripeConnectionError" }));
    await assert.rejects(buy(env, "web_yearly", 4999), (error) => error.code === "internal");
    await refused(buy(env, "web_yearly", 4999), "failed-precondition", "purchase_in_progress");
  });

  test("the list price is not accepted while a discount applies", async () => {
    const env = await setup();
    await publish(OFFER);
    await tap(env);
    const { result } = await buy(env, "web_yearly", 4999);
    assert.deepEqual([result.status, result.quote.reason, result.quote.total], ["reprice", "price_changed", 2999]);
    assert.deepEqual(creates(env.fake), []);
  });

  test("Stripe asking for another total than the quote is never confirmed", async () => {
    const env = await setup();
    await publish(OFFER);
    await tap(env);
    const original = env.fake.createSubscription;
    // Stripe leaving the discount out, for whatever reason, would charge the list price.
    env.fake.createSubscription = (params, key) => original({ ...params, discounts: "" }, key);
    const { result } = await buy(env, "web_yearly", 2999);
    assert.equal(result.status, "reprice");
    assert.deepEqual([result.quote.amount, result.quote.discount, result.quote.tax, result.quote.total], [4999, 2000, 2000, 4999]);
    assert.equal(env.fake.state.charges.size, 0);
    assert.equal((await read(`web_offer_grants/${OFFER}_${UID}`)).usedAt, null);
  });

  test("a decline leaves the grant open for the next try", async () => {
    const env = await setup();
    await publish(OFFER);
    const pass = await passFor(env);
    await refused(buy(env, "web_yearly", 2999, { pass, token: { behavior: "decline" } }), "failed-precondition", "card_declined");
    assert.equal((await read(`web_offer_grants/${OFFER}_${UID}`)).usedAt, null);
    assert.equal((await statsOf(OFFER)).purchases, 0);
    await assertPaid(env, (await buy(env, "web_yearly", 2999, { pass })).result, { amount: 4999, discount: 2000 });
  });
});

describe("which discount, and when it ends", () => {
  const twoGrants = async (env) => {
    await publish(OFFER, { percentOff: 20 });
    await publish(SECOND, { percentOff: 50 });
    await tap(env, SECOND);
    return passFor(env, OFFER);
  };

  test("two grants: a session gets the larger, a pass only its own even when worse", async () => {
    const env = await setup();
    const pass = await twoGrants(env);
    const session = offerOn(await plansOf(env), "web_yearly");
    const byPass = offerOn(await plansOf(env, pass), "web_yearly");
    assert.deepEqual([session.campaignId, session.amountOff, byPass.campaignId, byPass.amountOff], [SECOND, 2500, OFFER, 1000]);
    assert.equal((await buy(env, "web_yearly", 2499, { pass })).result.quote.total, 3999);
    await assertPaid(env, (await buy(env, "web_yearly", 3999, { pass })).result, { amount: 4999, discount: 1000 });
    assert.equal((await read(`web_offer_grants/${SECOND}_${UID}`)).usedAt, null, "the other grant is untouched");
  });

  test("a pass whose grant is over pays full price, though the account holds another", async () => {
    const env = await setup();
    const pass = await twoGrants(env);
    await end(OFFER, true);
    assert.equal(offerOn(await plansOf(env, pass), "web_yearly"), undefined);
    const entry = await assertPaid(env, (await buy(env, "web_yearly", 4999, { pass })).result, { amount: 4999, discount: 0 });
    assert.deepEqual([entry.offer, entry.campaignId], [null, OFFER]);
  });

  test("ending a campaign without revoking keeps the discounts already given", async () => {
    const env = await setup();
    await publish(OFFER);
    const pass = await passFor(env);
    await end(OFFER, false);
    await assertPaid(env, (await buy(env, "web_yearly", 2999, { pass })).result, { amount: 4999, discount: 2000 });
  });

  test("a pass naming another account's grant gets no discount", async () => {
    const env = await setup();
    await publish(OFFER);
    const pass = await passFor(env);
    await tap(env, OFFER, caller(OTHER));
    await db().doc(`web_checkout_passes/${hash(pass)}`).update({ grantId: `${OFFER}_${OTHER}` });
    assert.equal(offerOn(await plansOf(env, pass), "web_yearly"), undefined);
  });

  test("ended between the plans and the purchase, by its deadline, a revocation or a use: offer_ended, nothing charged", async () => {
    const ways = {
      deadline: (ref) => ref.update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) }),
      revoked: () => end(OFFER, true),
      used: (ref) => ref.update({ usedAt: Timestamp.now(), purchaseId: "elsewhere" }),
    };
    for (const [name, finish] of Object.entries(ways)) {
      for (const taxed of [false, true]) {
        await clearFirestore();
        const env = await setup(taxed ? TAXED : {});
        await publish(OFFER);
        const pass = await passFor(env);
        assert.equal(offerOn(await plansOf(env, pass), "web_yearly").discountedAmount, 2999);
        await finish(db().doc(`web_offer_grants/${OFFER}_${UID}`));
        const { result } = await buy(env, "web_yearly", taxed ? 3389 : 2999, { pass, token: ONTARIO });
        const tax = taxed ? 650 : 0;
        assert.deepEqual(result, {
          status: "reprice",
          quote: { plan: "web_yearly", tier: "standard", amount: 4999, discount: 0, tax, total: 4999 + tax, currency: "usd", reason: "offer_ended" },
        }, name);
        assert.deepEqual([creates(env.fake), await count("web_purchases")], [[], 0], name);
      }
    }
  });

  test("a lapsed offer shown at a cheaper tier is offer_ended too; another mismatch keeps its own reason", async () => {
    const env = await setup({ known: { appReport: "SA", storePurchase: [] } });
    await publish(OFFER);
    await tap(env);
    await db().doc(`web_offer_grants/${OFFER}_${UID}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
    assert.equal((await buy(env, "web_yearly", 1199)).result.quote.reason, "offer_ended");
    assert.equal((await buy(env, "web_yearly", 1999)).result.quote.reason, "card_country");
  });

  test("ended at the lock itself: offer_ended, no entry, nothing charged", async () => {
    const env = await setup();
    await publish(OFFER);
    await tap(env);
    const original = env.fake.createCustomer;
    // The customer is made after the price is set and before the lock.
    env.fake.createCustomer = async (...args) => {
      await end(OFFER, true);
      return original(...args);
    };
    const { result } = await buy(env, "web_yearly", 2999);
    assert.deepEqual([result.status, result.quote.reason, result.quote.discount, result.quote.total], ["reprice", "offer_ended", 0, 4999]);
    assert.equal(await count("web_purchases"), 0);
    assert.equal(env.fake.callNames().includes("createSubscription"), false);
  });

  test("a retry inside the purchase lock keeps the frozen discount, though the offer has ended", async () => {
    const env = await setup();
    await publish(OFFER);
    const pass = await passFor(env);
    const { result, again } = await buy(env, "web_yearly", 2999, { pass, token: { behavior: "requires_action" } });
    assert.equal(result.status, "requires_action");
    await end(OFFER, true);
    const retried = await again();
    assert.deepEqual([retried.status, retried.purchaseId], ["requires_action", result.purchaseId]);
    env.fake.completeAction((await entryOf(result.purchaseId)).stripe.paymentIntentId);
    assert.deepEqual(await handleFinishWebPurchase({ purchaseId: result.purchaseId, pass }, NOBODY, env.deps), { status: "succeeded" });
    await assertPaid(env, { status: "succeeded", purchaseId: result.purchaseId }, { amount: 4999, discount: 2000 });
    assert.equal((await read(`web_offer_grants/${OFFER}_${UID}`)).purchaseId, result.purchaseId);
  });

  test("an older purchase that turned out paid used the discount up: the second creates and charges nothing", async () => {
    const env = await setup();
    await publish(OFFER, { plans: ["lifetime"] });
    await tap(env);
    const { result: first } = await buy(env, "web_lifetime", 8999, { token: { behavior: "requires_action" } });
    const entry = await entryOf(first.purchaseId);
    const then = Timestamp.fromMillis(Date.now() - 11 * 60_000);
    await db().doc(`web_purchases/${first.purchaseId}`).update({ createdAt: then });
    await db().doc(`web_customers/${UID}`).update({ "activePurchase.startedAt": then });
    env.fake.completeAction(entry.stripe.paymentIntentId);
    await refused(buy(env, "web_lifetime", 8999), "failed-precondition", "lifetime_active");
    assert.equal(env.fake.state.charges.size, 1);
    assert.equal((await statsOf(OFFER)).purchases, 1);
  });

  test("a price edited after the campaign was published still leaves the minimum charge", async () => {
    const env = await setup();
    await publish(OFFER, { percentOff: 90, plans: ["monthly"] });
    await tap(env);
    for (const price of env.fake.state.prices.values()) if (price.lookup_key === "web_monthly_standard") price.unit_amount = 199;
    env.deps.prices = createPriceLookup(env.fake);
    const offer = offerOn(await plansOf(env), "web_monthly");
    assert.deepEqual([offer.percentOff, offer.amountOff, offer.discountedAmount], [74, 149, 50]);
    await assertPaid(env, (await buy(env, "web_monthly", 50, { list: 199 })).result, { amount: 199, discount: 149 });
  });
});

describe("what counts for a campaign", () => {
  test("a purchase with a pass and no offer counts; one without a pass or an offer does not", async () => {
    const env = await setup();
    await publish(PLAIN, { offer: null });
    const pass = await passFor(env, PLAIN);
    const entry = await assertPaid(env, (await buy(env, "web_monthly", 499, { pass })).result, { amount: 499, discount: 0 });
    assert.deepEqual([entry.offer, entry.campaignId], [null, PLAIN]);
    assert.deepEqual(await statsOf(PLAIN), { taps: 1, grants: 0, purchases: 1, revenueCents: 499 });
    const created = env.fake.calls.find((call) => call.name === "createSubscription").args.params;
    assert.deepEqual([created.metadata.campaignId, created.metadata.grantId, created.discounts], [PLAIN, undefined, undefined]);

    const other = await buy(env, "web_monthly", 499, { context: caller(OTHER) });
    assert.equal((await entryOf(other.result.purchaseId)).campaignId, null);
    assert.equal((await statsOf(PLAIN)).purchases, 1);
  });

  test("a test copy's purchase uses its grant and counts nothing", async () => {
    const env = await setup();
    const id = `${OFFER}_test`;
    await publish(id, { testers: [UID] });
    const pass = await passFor(env, id);
    await assertPaid(env, (await buy(env, "web_yearly", 2999, { pass })).result, { amount: 4999, discount: 2000 });
    assert.ok((await read(`web_offer_grants/${id}_${UID}`)).usedAt);
    assert.deepEqual(await statsOf(id), { taps: 0, grants: 0, purchases: 0, revenueCents: 0 });
  });

  test("sending a test again gives a tester who already bought a fresh discount; the ledger keeps the old one", async () => {
    const env = await setup();
    const id = `${OFFER}_test`;
    await publish(id, { testers: [UID] });
    const { result } = await buy(env, "web_yearly", 2999, { pass: await passFor(env, id) });
    assert.equal(result.status, "succeeded");
    await publish(id, { testers: [UID], percentOff: 20, campaign: { audience: { sub: "any" } } });
    await tap(env, id);
    const grant = await read(`web_offer_grants/${id}_${UID}`);
    assert.deepEqual([grant.percentOff, grant.usedAt], [20, null]);
    assert.equal((await entryOf(result.purchaseId)).offer.percentOff, 40);
  });

  test("a payment first seen refunded, disputed or lost uses the grant and counts nothing, also after the dispute is won", async () => {
    const ways = {
      refunded: (fake, charge) => fake.refund(charge),
      disputed: (fake, charge) => fake.dispute(charge),
      dispute_lost: (fake, charge) => fake.dispute(charge, "lost"),
    };
    for (const [status, happen] of Object.entries(ways)) {
      await clearFirestore();
      const env = await setup();
      await publish(OFFER);
      await tap(env);
      const { result } = await buy(env, "web_yearly", 2999, { token: { behavior: "requires_action" } });
      const { stripe } = await entryOf(result.purchaseId);
      env.fake.completeAction(stripe.paymentIntentId);
      const id = happen(env.fake, env.fake.state.paymentIntents.get(stripe.paymentIntentId).latest_charge);
      await syncWebEntitlement(UID, env.deps);
      assert.equal((await entryOf(result.purchaseId)).status, status);
      const settled = async () => {
        const grant = await read(`web_offer_grants/${OFFER}_${UID}`);
        assert.ok(grant.usedAt, status);
        assert.equal(grant.purchaseId, result.purchaseId);
        assert.deepEqual(await statsOf(OFFER), { taps: 1, grants: 1, purchases: 0, revenueCents: 0 }, status);
      };
      await settled();
      if (status !== "disputed") continue;
      env.fake.setDispute(id, "won");
      await syncWebEntitlement(UID, env.deps);
      assert.equal((await entryOf(result.purchaseId)).status, "paid");
      await settled();
    }
  });

  test("a won dispute counts nothing again; a campaign that is gone never stops the sync", async () => {
    const env = await setup();
    await publish(OFFER);
    await tap(env);
    const { result } = await buy(env, "web_yearly", 2999);
    const { stripe } = await entryOf(result.purchaseId);
    const dispute = env.fake.dispute(stripe.chargeId);
    await syncWebEntitlement(UID, env.deps);
    assert.equal((await entryOf(result.purchaseId)).status, "disputed");
    env.fake.setDispute(dispute.id ?? dispute, "won");
    await syncWebEntitlement(UID, env.deps);
    assert.equal((await entryOf(result.purchaseId)).status, "paid");
    assert.equal((await statsOf(OFFER)).purchases, 1);

    await publish(SECOND);
    const pass = await passFor(env, SECOND, OTHER);
    await db().doc(`inapp_campaigns/${SECOND}`).delete();
    assert.equal((await buy(env, "web_yearly", 2999, { pass })).result.status, "succeeded");
    assert.equal((await read(`subscription_master/${OTHER}`)).active, true);
  });
});

describe("/manage is never discounted", () => {
  const manage = (env, data) => handleManageWebSubscription(data, caller(), env.deps);

  /** A monthly subscriber, ten days in, holding an open grant that covers every plan. */
  async function subscriber({ discounted = false } = {}) {
    const env = await setup();
    const everyPlan = { percentOff: 50, plans: ["monthly", "yearly", "lifetime"], campaign: { audience: { sub: "any" } } };
    await publish(OFFER, everyPlan);
    if (discounted) await tap(env);
    const { result } = await buy(env, "web_monthly", discounted ? 249 : 499);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    await publish(SECOND, everyPlan);
    await tap(env, SECOND);
    env.fake.advance(10 * DAY);
    env.deps.now = () => new Date(env.fake.nowSec * 1000);
    return { env, entry: await entryOf(result.purchaseId) };
  }
  const attempt = () => ({ attemptId: crypto.randomUUID(), lang: "en" });

  test("the switch to yearly: the yearly list price, with the grant left open", async () => {
    const { env } = await subscriber();
    const { quote } = await manage(env, { action: "quote_switch_yearly" });
    assert.deepEqual([quote.amount, quote.total], [4999, 4999 - quote.credit]);
    const answer = await manage(env, { action: "switch_yearly", acceptedTotal: quote.total, ...attempt() });
    assert.equal(answer.status, "succeeded");
    assert.equal(invoiceOf(env, await entryOf(answer.purchaseId)).total, quote.total);
    assert.equal((await read(`web_offer_grants/${SECOND}_${UID}`)).usedAt, null);
    assert.equal((await statsOf(SECOND)).purchases, 0);
  });

  test("the upgrade to lifetime: the lifetime list price, no coupon, with the grant left open", async () => {
    const { env } = await subscriber();
    const { quote } = await manage(env, { action: "quote_lifetime" });
    assert.deepEqual([quote.amount, quote.total], [14999, 14999 - quote.credit]);
    const answer = await manage(env, { action: "buy_lifetime", acceptedTotal: quote.total, ...attempt() });
    assert.equal(answer.status, "succeeded");
    assert.equal(env.fake.calls.find((call) => call.name === "createInvoice").args.params.discounts, "");
    assert.equal((await read(`web_offer_grants/${SECOND}_${UID}`)).usedAt, null);
  });

  test("after a discounted month, the switch and the upgrade credit what was paid, not the list price", async () => {
    const { env, entry } = await subscriber({ discounted: true });
    const { period } = invoiceOf(env, entry).lines.data[0];
    const unused = (249 * (period.end - env.fake.nowSec)) / (period.end - period.start);
    const { quote: toLifetime } = await manage(env, { action: "quote_lifetime" });
    assert.equal(toLifetime.credit, Math.floor(unused));
    const { quote: toYearly } = await manage(env, { action: "quote_switch_yearly" });
    assert.deepEqual([toYearly.credit, toYearly.total], [Math.round(unused), 4999 - Math.round(unused)]);
  });

  test("the renewal after a discounted month is the full price", async () => {
    const { env, entry } = await subscriber({ discounted: true });
    env.fake.advance(21 * DAY);
    const { invoiceId } = env.fake.renew(entry.stripe.subscriptionId);
    assert.equal(env.fake.state.invoices.get(invoiceId).total, 499);
  });
});

test("deleting the account removes its grants, codes, passes and counter, and leaves no uid in the ledger", async () => {
  const env = await setup();
  await publish(OFFER);
  const pass = await passFor(env);
  const { result } = await buy(env, "web_yearly", 2999, { pass });
  await tap(env, OFFER, caller(OTHER));
  await publish(`${OFFER}_test`, { testers: [UID, OTHER] });
  const purged = await purgeAccount(UID, {
    firestore: db(), storage: { deleteByPrefix: async () => 0, deleteObject: async () => 0 }, now: Date.now,
    cancelWebSubscription: async () => {}, deleteReviews: async () => 0,
  });
  assert.equal(purged.ok, true, JSON.stringify(purged.failedSteps));
  assert.deepEqual([await count("web_offer_grants"), await count("web_handoff_codes"), await count("web_checkout_passes")], [1, 1, 0], "the other account's stay");
  assert.deepEqual((await read(`inapp_campaigns/${OFFER}_test`)).testers, [OTHER]);
  const entry = await entryOf(result.purchaseId);
  assert.ok(!JSON.stringify(entry).includes(UID));
  assert.deepEqual([entry.discount, entry.campaignId, entry.total], [2000, OFFER, 2999]);
  const counters = (await db().collection("web_purchase_throttle").get()).docs.map((doc) => doc.id);
  assert.equal(counters.filter((id) => id.startsWith("handoff_uid")).length, 1, "only the other account's");
});
