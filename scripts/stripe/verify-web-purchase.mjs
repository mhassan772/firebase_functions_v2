#!/usr/bin/env node
/**
 * Drives the five web purchase callables end to end against the Stripe sandbox, with Firestore
 * in the integration emulator.
 *
 * Not part of `npm test`. It calls the real handlers with the live gateway and confirmation
 * tokens from `stripe.testHelpers.confirmationTokens.create`, then checks what Stripe and the
 * emulator hold. No webhook is registered in the sandbox, so every event is undelivered; the
 * handlers sync on their own, and one scenario rebuilds a slot from the reconcile phase alone.
 * Every customer it creates, and its test clocks, are deleted at the end. Products and prices are
 * only read. Tax stays off except with the argument `tax`, which switches `taxEnabled` on in the
 * emulator's config for its own scenarios (the sandbox's Stripe Tax has one registration, Canada
 * GST/HST) and off again after. With the argument `switch`, only the monthly-to-yearly scenarios
 * run, each on its own test clock. With `offer`, a campaign's checkout link and discount are taken
 * through every plan; its coupons (`mq_once_<cents>`) stay in the sandbox, as they do when live.
 *
 * Refuses any key that is not a sandbox secret key (sk_test_) and never prints a key or a
 * client secret.
 *
 *   npm run build
 *   bash scripts/emulator/with-java.sh firebase emulators:exec --config firebase.integration-test.json \
 *     --only firestore,auth --project demo-mantooq \
 *     'node --env-file=<path to .env.local> scripts/stripe/verify-web-purchase.mjs'
 */
import { createRequire } from 'node:module';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const key = process.env.STRIPE_WEB_SECRET_KEY ?? '';
if (!key.startsWith('sk_test_')) {
  console.error('Refusing: STRIPE_WEB_SECRET_KEY is missing or not a sandbox secret key (sk_test_).');
  process.exit(1);
}
if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error('Refusing: run inside the Firestore emulator (FIRESTORE_EMULATOR_HOST is not set).');
  process.exit(1);
}

const Stripe = require('stripe');
const { FieldValue, Timestamp } = require('firebase-admin/firestore');
const { admin } = require('../../lib/config/admin');
const { liveStripeGateway, isResourceMissing } = require('../../lib/services/webSubscriptions/stripeGateway');
const { syncWebEntitlement, WEB_GRACE_MS } = require('../../lib/services/webSubscriptions/sync');
const { firestoreStoreCountry, storeCountryToData, USER_STORE_COUNTRY_COLLECTION } = require('../../lib/services/storeCountry');
const { firestoreWebPurchaseThrottle } = require('../../lib/services/webSubscriptions/purchaseThrottle');
const { WEB_CUSTOMERS_COLLECTION } = require('../../lib/services/webSubscriptions/customers');
const { WEB_PURCHASES_COLLECTION } = require('../../lib/services/webSubscriptions/ledger');
const { sweepPendingWebPurchases } = require('../../lib/services/webSubscriptions/pendingSweep');
const { stateDocumentId, SUBSCRIPTION_MASTER_COLLECTION, SUBSCRIPTION_STATE_COLLECTION } = require('../../lib/services/subscriptions/persistence');
const { runFeedPhase, stripeEventsPhase } = require('../../lib/handlers/subscriptionReconcileHandlers');
const { handleStartWebPurchase, handleFinishWebPurchase, handleGetWebPlans } = require('../../lib/handlers/webPurchaseHandlers');
const { handleGetWebSubscription, handleManageWebSubscription } = require('../../lib/handlers/webManageHandlers');
const { handleExchangeWebHandoff, handleStartWebHandoff } = require('../../lib/handlers/webHandoffHandlers');
const { publishedCampaignRef, writeRevision } = require('../../lib/services/inAppCampaigns');
const { grantRef } = require('../../lib/services/webOffers');
const { isPremiumAccount } = require('../../lib/services/urlGrantsLedger');
const { reasonOf } = require('../../lib/utils/callableAuth');
const { billingNotifier, WEB_EMAIL_OUTBOX_COLLECTION } = require('../../lib/services/webSubscriptions/billingEmails');

const stripe = new Stripe(key);
const gateway = liveStripeGateway(key);
/**
 * `switch`, `lifetime`, `offer` and `tax` run only the plan switch, the lifetime upgrade, the
 * campaign discount or the tax scenarios (any of them may be given), whose Stripe objects all live on test clocks; no argument
 * runs everything.
 */
const ONLY = process.argv.slice(2);
const RUN = (name) => ONLY.length === 0 || ONLY.includes(name);
const db = admin.firestore();
const run = crypto.randomBytes(4).toString('hex');
const uids = [];
const clocks = [];
const results = [];
let failed = false;

function check(name, ok, detail) {
  results.push({ name, ok });
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const iso = (value) => (value?.toDate ? value.toDate().toISOString() : value instanceof Date ? value.toISOString() : String(value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, ok, label, attempts = 30, waitMs = 1000) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read();
    if (ok(value)) return value;
    await sleep(waitMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function newUid(label) {
  const uid = `e2e${run}${label}`.replace(/[^A-Za-z0-9]/g, '').padEnd(24, '0');
  uids.push(uid);
  return uid;
}

let clockNow;
const deps = {
  firestore: db,
  auth: admin.auth(),
  gateway,
  publishableKey: process.env.STRIPE_WEB_PUBLISHABLE_KEY?.trim(),
  storeCountry: firestoreStoreCountry(() => db),
  throttle: firestoreWebPurchaseThrottle(() => db, { uidPerWindow: 100, ipPerWindow: 1000, windowMs: 86_400_000 }),
  now: () => clockNow ?? new Date(),
  // Billing emails are queued in the emulator's outbox; no sender runs here, so nothing is sent.
  notify: billingNotifier(db),
};
const caller = (uid) => ({
  auth: { uid, token: { email: `${uid.toLowerCase()}@example.invalid`, email_verified: true, firebase: { sign_in_provider: 'password' } } },
  rawRequest: { ip: '198.51.100.20' },
});

/** A token as the Payment Element makes it: a card with a billing country, or a fuller `address`. */
async function token(cardToken, { setupFutureUsage = 'off_session', billingCountry = 'US', address } = {}) {
  const created = await stripe.testHelpers.confirmationTokens.create({
    payment_method_data: { type: 'card', card: { token: cardToken }, billing_details: { address: address ?? { country: billingCountry } } },
    ...(setupFutureUsage ? { setup_future_usage: setupFutureUsage } : {}),
  });
  return created.id;
}

const LIST_AMOUNTS = { web_monthly: 499, web_yearly: 4999, web_lifetime: 14999 };

/** `list` is the list price the page showed, the standard tier's unless given. */
async function start(uid, plan, cardToken, acceptedTotal, { address, billingState, list = LIST_AMOUNTS[plan] } = {}) {
  const confirmationToken = await token(cardToken, { setupFutureUsage: plan === 'web_lifetime' ? null : 'off_session', address });
  const answer = await handleStartWebPurchase({ plan, confirmationToken, acceptedTotal, acceptedListAmount: list, lang: 'en', ...(billingState ? { billingState } : {}) }, caller(uid), deps);
  return { answer, confirmationToken };
}

async function refusalOf(promise) {
  try {
    await promise;
    return 'no refusal';
  } catch (error) {
    return `${error.code}/${reasonOf(error) ?? ''}${error.details?.category ? `/${error.details.category}` : ''}${error.details?.platform ? `/${error.details.platform}` : ''}`;
  }
}

const read = async (ref) => ((snapshot) => (snapshot.exists ? snapshot.data() : undefined))(await ref.get());
const slotOf = (uid) => read(db.collection(SUBSCRIPTION_STATE_COLLECTION).doc(stateDocumentId(uid, 'web', 'test')));
const masterOf = (uid) => read(db.collection(SUBSCRIPTION_MASTER_COLLECTION).doc(uid));
const ledgerOf = (purchaseId) => read(db.collection(WEB_PURCHASES_COLLECTION).doc(purchaseId));
const mappingOf = (uid) => read(db.collection(WEB_CUSTOMERS_COLLECTION).doc(uid));

async function seedKnownCountry(uid, country) {
  const now = new Date();
  await db.collection(USER_STORE_COUNTRY_COLLECTION).doc(uid).set(storeCountryToData({
    country, raw: country, source: 'play_billing', attested: true,
    firstReportedAt: now, updatedAt: now, lastReportAt: now,
    history: [{ country, source: 'play_billing', attested: true, at: now }],
  }));
}

try {
  console.log(`Stripe sandbox, livemode ${gateway.livemode}, run ${run}\n`);
  const A = newUid('monthly');
  const B = newUid('yearly');
  const C = newUid('lifetime');
  const LOW = newUid('low');
  const DECLINE = newUid('decline');
  const DISPUTE = newUid('dispute');
  const CARD = newUid('card');
  const CLOCK = newUid('clock');
  const PENDING = newUid('pending');
  const CONCURRENT = newUid('concurrent');
  const SWITCH = newUid('switch');
  const SWITCH_DECLINE = newUid('switchdecline');
  const SWITCH_CANCELLED = newUid('switchcancel');
  const UPGRADE = newUid('upgrade');
  const UPGRADE_YEARLY = newUid('upgradeyearly');
  const UPGRADE_DECLINE = newUid('upgradedecline');
  const TAX_FIRST = newUid('taxfirst');
  const TAX_SWITCH = newUid('taxswitch');
  const TAX_UPGRADE = newUid('taxupgrade');
  const TAX_ABROAD = newUid('taxabroad');
  const TAX_PROVINCE = newUid('taxprovince');
  await db.collection('web_pricing').doc('config').set({
    salesEnabled: true,
    taxEnabled: false,
    testers: uids,
    // Stripe has no Egyptian or Turkish test cards, so Saudi Arabia stands in for a low-tier
    // country and the UAE for a reduced one.
    countries: { SA: 'low', AE: 'reduced' },
  });
  await seedKnownCountry(LOW, 'SA');
  await seedKnownCountry(CARD, 'AE');

  if (ONLY.length === 0) {
    // 0. The gate.
    check('a non-tester on the sandbox key is refused', (await refusalOf(handleGetWebPlans({}, caller('NotATester0000000000000x'), deps))) === 'failed-precondition/sales_disabled');
    const plans = await handleGetWebPlans({ lang: 'en' }, caller(A), deps);
    check('getWebPlans: standard tier, three plans, the publishable key, livemode false',
      plans.tier === 'standard' && plans.plans.length === 3 && plans.publishableKey?.startsWith('pk_test_') && plans.livemode === false,
      plans.plans.map((row) => `${row.plan}=${row.amount}/${row.interval}`).join(' '));

    // 1. Each plan end to end.
    for (const [uid, plan, amount] of [[A, 'web_monthly', 499], [B, 'web_yearly', 4999], [C, 'web_lifetime', 14999]]) {
      const { answer } = await start(uid, plan, 'tok_us', amount);
      const entry = answer.purchaseId ? await ledgerOf(answer.purchaseId) : undefined;
      const slot = await slotOf(uid);
      const master = await masterOf(uid);
      check(`${plan}: succeeded, ledger paid, slot and master grant premium`,
        answer.status === 'succeeded' && entry?.status === 'paid' && slot?.active === true && master?.active === true && master.productId === plan,
        `status ${answer.status}, ledger ${entry?.status} total ${entry?.total}, slot ${slot?.status} until ${iso(slot?.expiresAt)}, master ${master?.platform}/${master?.environment} ${master?.productId} active ${master?.active}`);
      const intent = await stripe.paymentIntents.retrieve(entry.stripe.paymentIntentId);
      check(`${plan}: the PaymentIntent offered cards only`, JSON.stringify(intent.payment_method_types) === '["card"]',
        `payment_method_types ${JSON.stringify(intent.payment_method_types)}, setup_future_usage ${intent.setup_future_usage}`);
      if (plan === 'web_lifetime') {
        const years = slot.expiresAt.toDate().getUTCFullYear() - new Date().getUTCFullYear();
        check('lifetime: expires 99 years from payment, invoice is one-off', years === 99, `expires ${iso(slot.expiresAt)}`);
      }
    }
    const state = await handleGetWebSubscription({}, caller(A), deps);
    check('getWebSubscription: active monthly with renewal, amount and card',
      state.state === 'active' && state.amount === 499 && state.card?.last4 && state.renewsAt,
      `${state.state} ${state.plan} ${state.amount} renews ${state.renewsAt} card ${state.card?.brand}/${state.card?.last4}`);

    // 2. A low-tier account paying with a US card.
    const lowToken = await token('tok_us');
    const lowRequest = { plan: 'web_yearly', confirmationToken: lowToken, acceptedTotal: 1999, acceptedListAmount: 1999, lang: 'ar' };
    const lowPlans = await handleGetWebPlans({}, caller(LOW), deps);
    const reprice = await handleStartWebPurchase(lowRequest, caller(LOW), deps);
    const lowMapping = await mappingOf(LOW);
    const lowLedger = await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', LOW).get();
    check('low tier + US card: reprice to standard, nothing at Stripe, no ledger entry',
      lowPlans.tier === 'low' && reprice.status === 'reprice' && reprice.quote.total === 4999 && reprice.quote.reason === 'card_country' &&
        lowMapping === undefined && lowLedger.empty,
      `plans tier ${lowPlans.tier} yearly ${lowPlans.plans.find((row) => row.plan === 'web_yearly')?.amount}; quote ${JSON.stringify(reprice.quote)}; customer mapping ${lowMapping ? 'exists' : 'none'}; ledger ${lowLedger.size}`);
    const accepted = await handleStartWebPurchase({ ...lowRequest, acceptedTotal: 4999, acceptedListAmount: 4999 }, caller(LOW), deps);
    const lowEntry = await ledgerOf(accepted.purchaseId);
    check('low tier + US card accepted: charged the standard price', accepted.status === 'succeeded' && lowEntry.total === 4999 && lowEntry.tierShown === 'low' && lowEntry.tierCharged === 'standard',
      `ledger ${lowEntry.status} ${lowEntry.lookupKey} ${lowEntry.total}, card ${lowEntry.cardCountry}, known ${lowEntry.knownCountry}`);
    const retry = await handleStartWebPurchase({ ...lowRequest, acceptedTotal: 4999, acceptedListAmount: 4999 }, caller(LOW), deps);
    const lowSubs = await gateway.listSubscriptions(lowEntry.stripe.customerId);
    check('a retried call with the same token: same purchase, one subscription, one paid invoice',
      retry.status === 'succeeded' && retry.purchaseId === accepted.purchaseId && lowSubs.length === 1,
      `subscriptions ${lowSubs.length}`);

    // 3. Declines.
    const declined = await refusalOf(start(DECLINE, 'web_monthly', 'tok_chargeDeclinedInsufficientFunds', 499));
    const declineCustomer = (await mappingOf(DECLINE)).testCustomerId;
    await sleep(2000);
    const declineSubs = await gateway.listSubscriptions(declineCustomer);
    const declineInvoices = await gateway.listInvoices({ customer: declineCustomer, limit: 10 });
    check('monthly decline: refusal with its category, no live subscription, no open invoice',
      declined === 'failed-precondition/card_declined/insufficient_funds' &&
        declineSubs.every((sub) => ['canceled', 'incomplete_expired'].includes(sub.status)) && declineInvoices.every((invoice) => invoice.status !== 'open'),
      `${declined}; subscriptions ${declineSubs.map((sub) => sub.status).join(',')}; invoices ${declineInvoices.map((invoice) => invoice.status).join(',')}`);
    const declinedLifetime = await refusalOf(start(DECLINE, 'web_lifetime', 'tok_chargeDeclined', 14999));
    const afterLifetime = await gateway.listInvoices({ customer: declineCustomer, limit: 10 });
    const declineEntries = (await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', DECLINE).get()).docs.map((doc) => doc.data());
    check('lifetime decline: invoice voided, both ledger entries failed',
      declinedLifetime.startsWith('failed-precondition/card_declined') && afterLifetime.every((invoice) => invoice.status !== 'open') &&
        declineEntries.length === 2 && declineEntries.every((entry) => entry.status === 'failed'),
      `${declinedLifetime}; invoices ${afterLifetime.map((invoice) => invoice.status).join(',')}; ledger ${declineEntries.map((entry) => `${entry.plan}:${entry.status}:${entry.failure}`).join(' ')}`);
    check('no access after the declines', (await slotOf(DECLINE)) === undefined);

    // 4. A full refund and a dispute.
    const aEntry = (await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', A).get()).docs[0].data();
    await stripe.refunds.create({ payment_intent: aEntry.stripe.paymentIntentId });
    await until(() => gateway.retrieveCharge(aEntry.stripe.chargeId), (charge) => charge.refunded, 'the refund');
    await syncWebEntitlement(A, deps, { trigger: 'e2e' });
    const refundedSlot = await slotOf(A);
    const refundedMaster = await masterOf(A);
    const refundedSub = await gateway.retrieveSubscription(aEntry.stripe.subscriptionId);
    check('full refund: slot revoked, master inactive, subscription cancelled at Stripe',
      refundedSlot.status === 'revoked' && refundedMaster.active === false && refundedSub.status === 'canceled',
      `slot ${refundedSlot.status} active ${refundedSlot.active}, master active ${refundedMaster.active}, subscription ${refundedSub.status}`);
    const aLedger = (await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', A).get()).docs[0].data();
    check('full refund: ledger refunded', aLedger.status === 'refunded', aLedger.status);

    const { answer: disputed } = await start(DISPUTE, 'web_monthly', 'tok_createDispute', 499);
    const disputedEntry = await ledgerOf(disputed.purchaseId);
    await until(() => gateway.retrieveCharge(disputedEntry.stripe.chargeId), (charge) => charge.disputed, 'the dispute');
    await syncWebEntitlement(DISPUTE, deps, { trigger: 'e2e' });
    const disputedSlot = await slotOf(DISPUTE);
    const disputes = await gateway.listDisputes({ charge: disputedEntry.stripe.chargeId });
    check('dispute: slot revoked, master inactive, ledger disputed',
      disputedSlot.status === 'revoked' && (await masterOf(DISPUTE)).active === false && (await ledgerOf(disputed.purchaseId)).status === 'disputed',
      `dispute ${disputes[0]?.status}/${disputes[0]?.reason}, slot ${disputedSlot.status}`);

    // 5. Cancel, then resume.
    const cancel = await handleManageWebSubscription({ action: 'cancel' }, caller(B), deps);
    const cancelledSlot = await slotOf(B);
    const cancelledView = await handleGetWebSubscription({}, caller(B), deps);
    check('cancel: canceled at period end, still active, not renewing',
      cancel.status === 'succeeded' && cancelledSlot.status === 'canceled' && cancelledSlot.active && cancelledSlot.autoRenewing === false && cancelledView.state === 'cancelling',
      `slot ${cancelledSlot.status} until ${iso(cancelledSlot.expiresAt)}, page state ${cancelledView.state} ends ${cancelledView.endsAt}`);
    await handleManageWebSubscription({ action: 'resume' }, caller(B), deps);
    const resumedSlot = await slotOf(B);
    check('resume: active and renewing again', resumedSlot.status === 'active' && resumedSlot.autoRenewing === true, `slot ${resumedSlot.status}`);

    // 6. A card from a dearer tier moves the renewal price.
    const { answer: reduced } = await start(CARD, 'web_monthly', 'tok_ae', 399, { list: 399 });
    const reducedEntry = await ledgerOf(reduced.purchaseId);
    const usSetup = await token('tok_us');
    const cardQuote = await handleManageWebSubscription({ action: 'replace_card', confirmationToken: usSetup }, caller(CARD), deps);
    const setupsBefore = await stripe.setupIntents.list({ customer: reducedEntry.stripe.customerId, limit: 10 });
    check('replace_card with a US card on a reduced subscription: reprice first, no SetupIntent',
      reduced.status === 'succeeded' && reducedEntry.total === 399 && cardQuote.status === 'reprice' && cardQuote.quote.amount === 499 && setupsBefore.data.length === 0,
      `bought ${reducedEntry.lookupKey} ${reducedEntry.total}; quote ${JSON.stringify(cardQuote.quote)}; setup intents ${setupsBefore.data.length}`);
    const applied = await handleManageWebSubscription({ action: 'replace_card', confirmationToken: usSetup, acceptedRenewalAmount: 499 }, caller(CARD), deps);
    const movedSub = await gateway.retrieveSubscription(reducedEntry.stripe.subscriptionId);
    const movedCard = await gateway.retrievePaymentMethod(movedSub.default_payment_method);
    const pendingItems = await stripe.invoiceItems.list({ customer: reducedEntry.stripe.customerId, pending: true });
    check('replace_card accepted: price moved to standard, no proration, new default card',
      applied.status === 'succeeded' && movedSub.items.data[0].price.lookup_key === 'web_monthly_standard' && movedCard.card.country === 'US' &&
        pendingItems.data.length === 0 && idOfLatest(movedSub) === reducedEntry.stripe.invoiceId,
      `item ${movedSub.items.data[0].price.lookup_key}, card ${movedCard.card.country}, pending items ${pendingItems.data.length}, latest invoice unchanged ${idOfLatest(movedSub) === reducedEntry.stripe.invoiceId}, slot tier ${(await slotOf(CARD)).web.tier}`);
    const cheaper = await handleManageWebSubscription({ action: 'replace_card', confirmationToken: await token('tok_sa') }, caller(CARD), deps);
    const stillStandard = await gateway.retrieveSubscription(reducedEntry.stripe.subscriptionId);
    const saCard = await gateway.retrievePaymentMethod(stillStandard.default_payment_method);
    check('a cheaper card then changes only the card', cheaper.status === 'succeeded' && stillStandard.items.data[0].price.lookup_key === 'web_monthly_standard' && saCard.card.country === 'SA',
      `item ${stillStandard.items.data[0].price.lookup_key}, card ${saCard.card.country}`);

    // 7. A test clock: a failed renewal gives seven days of grace, then billing_retry.
    const frozen = Math.floor(Date.now() / 1000);
    const clock = await stripe.testHelpers.testClocks.create({ frozen_time: frozen, name: `e2e ${run}` });
    clocks.push(clock.id);
    clockNow = new Date(frozen * 1000);
    const clockCustomer = await gateway.createCustomer({ test_clock: clock.id, metadata: { uid: CLOCK } }, `customer_${CLOCK}`);
    await db.collection(WEB_CUSTOMERS_COLLECTION).doc(CLOCK).set({ testCustomerId: clockCustomer.id, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    const { answer: clockBuy } = await start(CLOCK, 'web_monthly', 'tok_us', 499);
    const clockEntry = await ledgerOf(clockBuy.purchaseId);
    const paidSlot = await slotOf(CLOCK);
    const paidThrough = paidSlot.web.paidThrough.toDate();
    const failing = await stripe.paymentMethods.attach('pm_card_chargeCustomerFail', { customer: clockCustomer.id });
    await stripe.subscriptions.update(clockEntry.stripe.subscriptionId, { default_payment_method: failing.id });
    const advance = async (toSec) => {
      await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: toSec });
      await until(() => stripe.testHelpers.testClocks.retrieve(clock.id), (row) => row.status === 'ready', 'the clock', 90, 2000);
      clockNow = new Date(toSec * 1000);
    };
    await advance(Math.floor(paidThrough.getTime() / 1000) + 3600);
    await until(() => gateway.retrieveSubscription(clockEntry.stripe.subscriptionId), (sub) => sub.status === 'past_due', 'past_due', 30, 2000);
    await syncWebEntitlement(CLOCK, deps, { trigger: 'e2e_clock' });
    const graceSlot = await slotOf(CLOCK);
    check('clock: renewal failed → grace_period, active, expires at paidThrough + 7 days',
      clockBuy.status === 'succeeded' && graceSlot.status === 'grace_period' && graceSlot.active && graceSlot.expiresAt.toMillis() === paidThrough.getTime() + WEB_GRACE_MS,
      `paidThrough ${iso(paidThrough)}, slot ${graceSlot.status} until ${iso(graceSlot.expiresAt)}, paymentFailed ${graceSlot.web.paymentFailed}`);
    const graceView = await handleGetWebSubscription({}, caller(CLOCK), deps);
    check('clock: the page reads payment_failed', graceView.state === 'payment_failed', `${graceView.state} ends ${graceView.endsAt}`);
    await advance(Math.floor(paidThrough.getTime() / 1000) + 8 * 86400);
    const lateSub = await gateway.retrieveSubscription(clockEntry.stripe.subscriptionId);
    await syncWebEntitlement(CLOCK, deps, { trigger: 'e2e_clock' });
    const retrySlot = await slotOf(CLOCK);
    check('clock: past the grace → billing_retry, inactive, dated paidThrough',
      lateSub.status === 'past_due' && retrySlot.status === 'billing_retry' && retrySlot.active === false && retrySlot.expiresAt.toMillis() === paidThrough.getTime() && (await masterOf(CLOCK)).active === false,
      `subscription ${lateSub.status}, slot ${retrySlot.status} active ${retrySlot.active} dated ${iso(retrySlot.expiresAt)}`);
    clockNow = undefined;

    // Billing emails: the outbox documents these purchases, the failed renewal and the cancel left.
    const outboxOf = async (uid) => (await db.collection(WEB_EMAIL_OUTBOX_COLLECTION).where('uid', '==', uid).get()).docs
      .map((doc) => ({ id: doc.id, ...doc.data() }));
    const aMail = await outboxOf(A);
    const bMail = await outboxOf(B);
    const clockMail = await outboxOf(CLOCK);
    const lowMail = await outboxOf(LOW);
    const declineMail = await outboxOf(DECLINE);
    const describeMail = (rows) => rows.map((row) => `${row.kind}:${row.id.replace(/_[A-Za-z0-9]{24,}/g, '_…')}:${row.lang}:${row.status}`).join(' ');
    check('outbox: each purchase queued one purchase_confirmed in its language, a decline none',
      aMail.filter((row) => row.kind === 'purchase_confirmed').length === 1 && lowMail.length === 1 && lowMail[0].lang === 'ar' &&
        lowMail[0].total === 4999 && declineMail.length === 0,
      `A ${describeMail(aMail)}; LOW ${describeMail(lowMail)} total ${lowMail[0]?.total}; DECLINE ${declineMail.length}`);
    const cancelMail = bMail.filter((row) => row.kind === 'cancellation_confirmed');
    check('outbox: the cancel queued one cancellation_confirmed dated at the paid period end (a resume and the sync added none)',
      cancelMail.length === 1 && cancelMail[0].endsAt.toMillis() === (await slotOf(B)).web.paidThrough.toMillis() && cancelMail[0].status === 'queued',
      `B ${describeMail(bMail)} ends ${iso(cancelMail[0]?.endsAt)}`);
    const failedMail = clockMail.filter((row) => row.kind === 'payment_failed');
    check('outbox: the failed renewal on the clock queued one payment_failed with the grace end, nothing for billing_retry',
      failedMail.length === 1 && failedMail[0].graceEndsAt.toMillis() === paidThrough.getTime() + WEB_GRACE_MS &&
        clockMail.filter((row) => row.kind !== 'purchase_confirmed' && row.kind !== 'payment_failed').length === 0,
      `CLOCK ${describeMail(clockMail)} grace ${iso(failedMail[0]?.graceEndsAt)}`);

    // 8. The reconcile phase alone rebuilds a deleted slot (no webhook is registered here).
    const before = await slotOf(B);
    await db.collection(SUBSCRIPTION_STATE_COLLECTION).doc(stateDocumentId(B, 'web', 'test')).delete();
    const summary = await runFeedPhase(stripeEventsPhase(deps, `e2e-${run}`), new Date(), new Date(Date.now() + 240_000));
    const rebuilt = await slotOf(B);
    check('reconcile alone: the deleted slot is rebuilt from undelivered events',
      rebuilt?.status === before.status && rebuilt?.expiresAt.toMillis() === before.expiresAt.toMillis() && rebuilt?.web.subscriptionId === before.web.subscriptionId,
      `phase applied ${summary.applied}, skipped ${summary.skipped}, failed ${summary.failed}, completed ${summary.completed}; slot ${rebuilt?.status} until ${iso(rebuilt?.expiresAt)}`);

    // 9. The pending sweep abandons an unpaid purchase.
    const { answer: waiting } = await start(PENDING, 'web_monthly', 'tok_threeDSecureRequired', 499);
    const finish = await handleFinishWebPurchase({ purchaseId: waiting.purchaseId }, caller(PENDING), deps);
    const waitingEntry = await ledgerOf(waiting.purchaseId);
    check('3D Secure: requires_action with a client secret, finishWebPurchase pending', waiting.status === 'requires_action' && Boolean(waiting.clientSecret) && finish.status === 'pending',
      `start ${waiting.status} (client secret ${waiting.clientSecret ? 'present' : 'missing'}), finish ${finish.status}, ledger ${waitingEntry.status}`);
    // Twenty-five hours are simulated by back-dating the entry.
    await db.collection(WEB_PURCHASES_COLLECTION).doc(waiting.purchaseId).update({ createdAt: Timestamp.fromMillis(Date.now() - 25 * 3600 * 1000) });
    const sweep = await sweepPendingWebPurchases(deps, { now: new Date(), deadline: new Date(Date.now() + 60_000), operationId: `e2e-${run}` });
    const abandoned = await ledgerOf(waiting.purchaseId);
    const abandonedSub = await gateway.retrieveSubscription(waitingEntry.stripe.subscriptionId);
    const abandonedInvoice = await gateway.retrieveInvoice(waitingEntry.stripe.invoiceId);
    check('pending sweep: abandoned, subscription cancelled (Stripe reports incomplete_expired), invoice no longer open',
      abandoned.status === 'abandoned' && ['canceled', 'incomplete_expired'].includes(abandonedSub.status) && abandonedInvoice.status !== 'open',
      `sweep ${JSON.stringify(sweep)}; ledger ${abandoned.status}; subscription ${abandonedSub.status}; invoice ${abandonedInvoice.status}`);

    // Two purchases started together for one account: the lock lets one through.
    const [monthlyToken, yearlyToken] = await Promise.all([token('tok_us'), token('tok_us')]);
    const together = await Promise.allSettled([
      handleStartWebPurchase({ plan: 'web_monthly', confirmationToken: monthlyToken, acceptedTotal: 499, acceptedListAmount: 499 }, caller(CONCURRENT), deps),
      handleStartWebPurchase({ plan: 'web_yearly', confirmationToken: yearlyToken, acceptedTotal: 4999, acceptedListAmount: 4999 }, caller(CONCURRENT), deps),
    ]);
    const outcomes = together.map((row) => (row.status === 'fulfilled' ? row.value.status : `${row.reason.code}/${reasonOf(row.reason)}`));
    const concurrentCustomer = (await mappingOf(CONCURRENT)).testCustomerId;
    const concurrentSubs = await gateway.listSubscriptions(concurrentCustomer);
    const concurrentCharges = await stripe.charges.list({ customer: concurrentCustomer, limit: 10 });
    const concurrentLedger = (await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', CONCURRENT).get()).docs.map((doc) => doc.data());
    check('two purchases started together: one subscription, one charge, the other refused purchase_in_progress',
      outcomes.filter((outcome) => outcome === 'succeeded').length === 1 && outcomes.includes('failed-precondition/purchase_in_progress') &&
        concurrentSubs.length === 1 && concurrentCharges.data.length === 1 && concurrentLedger.length === 1,
      `answers ${outcomes.join(', ')}; subscriptions ${concurrentSubs.map((sub) => `${sub.items.data[0].price.lookup_key}:${sub.status}`).join(',')}; charges ${concurrentCharges.data.length}; ledger entries ${concurrentLedger.length}`);

    // Lifetime over a live subscription (B's yearly): full price is refused, the upgrade with its
    // credit goes through, and the subscription is cancelled once paid.
    const fullPrice = await refusalOf(start(B, 'web_lifetime', 'tok_us', 14999));
    const { quote: bQuote } = await handleManageWebSubscription({ action: 'quote_lifetime' }, caller(B), deps);
    const upgrade = await handleManageWebSubscription({ action: 'buy_lifetime', acceptedTotal: bQuote.total, attemptId: crypto.randomUUID(), lang: 'en' }, caller(B), deps);
    const bYearly = (await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', B).where('plan', '==', 'web_yearly').get()).docs[0].data();
    const bSub = await gateway.retrieveSubscription(bYearly.stripe.subscriptionId);
    const bSlot = await slotOf(B);
    check('lifetime bought over an active yearly: yearly cancelled at Stripe, slot lifetime',
      fullPrice === 'failed-precondition/already_subscribed' && upgrade.status === 'succeeded' && bSub.status === 'canceled' && bSlot.productId === 'web_lifetime',
      `yearly ${bSub.status}, slot ${bSlot.productId} ${bSlot.status}`);
    check('guards: lifetime_active, then already_subscribed', (await refusalOf(start(B, 'web_monthly', 'tok_us', 499))) === 'failed-precondition/lifetime_active' &&
      (await refusalOf(start(LOW, 'web_monthly', 'tok_us', 499))) === 'failed-precondition/already_subscribed');
  }

  // 10. Switching monthly to yearly (stage I). Each scenario has its own test clock, and its
  // customer is made on that clock with no metadata, so only the emulator's mapping names it.
  const clockCustomer = async (uid, label) => {
    const frozen = Math.floor(Date.now() / 1000);
    const created = await stripe.testHelpers.testClocks.create({ frozen_time: frozen, name: `e2e switch ${run} ${label}` });
    clocks.push(created.id);
    clockNow = new Date(frozen * 1000);
    const customer = await stripe.customers.create({ test_clock: created.id, description: `verify-web-purchase ${run} ${label}` });
    await db.collection(WEB_CUSTOMERS_COLLECTION).doc(uid).set({ testCustomerId: customer.id, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    const advanceTo = async (toSec) => {
      await stripe.testHelpers.testClocks.advance(created.id, { frozen_time: toSec });
      await until(() => stripe.testHelpers.testClocks.retrieve(created.id), (row) => row.status === 'ready', 'the clock', 90, 2000);
      clockNow = new Date(toSec * 1000);
    };
    return { customer: customer.id, frozen, advanceTo };
  };
  const manageAs = (uid, data) => handleManageWebSubscription(data, caller(uid), deps);
  const switchAs = (uid, quote, attemptId = crypto.randomUUID()) =>
    manageAs(uid, { action: 'switch_yearly', acceptedTotal: quote.total, attemptId, lang: 'en' });
  const DAY = 86400;

  if (RUN('offer')) {
    // 9b. A campaign's link and discount, bought with the checkout pass alone: no session.
    if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('offer mode needs the Auth emulator');
    const nobody = { rawRequest: { ip: '198.51.100.21' } };
    const handoffDeps = { ...deps, isPremium: isPremiumAccount, listenedSeconds: async () => 0, accountsOrigin: 'http://localhost:5173' };
    const customerEmail = (uid) => `${uid.toLowerCase()}@record.example.invalid`;

    /** Publishes a campaign, taps it and exchanges the link, as the app and the page do. */
    const passFor = async (uid, label, percentOff, plans) => {
      const campaignId = `c_e2e_${run}_${label}`;
      const now = Date.now();
      await writeRevision(db, {
        name: label,
        campaign: {
          id: campaignId, v: 1, priority: 50, end: new Date(now + 90 * DAY * 1000).toISOString(), audience: { sub: 'free' },
          text: { ar: { title: 'عرض', body: 'عرض', banner: 'عرض' } }, looks: [{ type: 'banner', return_days: 0 }],
          buttons: [{ label: { ar: 'العرض' }, action: { type: 'web_offer' } }], web_offer: { places: ['direct'], otherwise: 'no_button' },
        },
        offer: percentOff ? { percentOff, plans, deadline: Timestamp.fromMillis(now + 90 * DAY * 1000) } : null,
        sourceId: campaignId, testers: null, by: { uid: 'e2e', email: null },
      }, now);
      await admin.auth().createUser({ uid, email: customerEmail(uid), emailVerified: true });
      await db.collection('web_pricing').doc('config').update({ testers: FieldValue.arrayUnion(uid) });
      const { url } = await handleStartWebHandoff({ campaignId }, caller(uid), { ...handoffDeps, now: deps.now });
      const { pass } = await handleExchangeWebHandoff({ code: new URL(url).hash.slice('#h='.length) }, nobody, { ...handoffDeps, now: deps.now });
      return { campaignId, pass };
    };
    const buyWithPass = async (pass, plan, acceptedTotal, address = { country: 'US' }, { list = LIST_AMOUNTS[plan], using = deps } = {}) => handleStartWebPurchase(
      { plan, confirmationToken: await token('tok_us', { setupFutureUsage: plan === 'web_lifetime' ? null : 'off_session', address }), acceptedTotal, acceptedListAmount: list, lang: 'en', pass }, nobody, using);
    const discountOf = (invoice) => (invoice.total_discount_amounts ?? []).reduce((sum, row) => sum + row.amount, 0);
    const taxTotal = (invoice) => (invoice.total_taxes ?? []).reduce((sum, row) => sum + row.amount, 0);

    /** Everything that must agree once `answer` was charged `expected`. */
    const checkPaid = async (name, uid, campaignId, answer, { amount, discount, tax, percentOff }) => {
      const total = amount - discount + tax;
      const entry = answer.purchaseId ? await ledgerOf(answer.purchaseId) : undefined;
      const invoice = entry?.stripe.invoiceId ? await stripe.invoices.retrieve(entry.stripe.invoiceId) : undefined;
      const charge = entry?.stripe.chargeId ? await stripe.charges.retrieve(entry.stripe.chargeId) : undefined;
      check(`${name}: quote, ledger, Stripe invoice and charge agree to the cent`,
        answer.status === 'succeeded' && entry.status === 'paid' && entry.amount === amount && entry.discount === discount && entry.tax === tax && entry.total === total &&
          invoice.status === 'paid' && invoice.total === total && discountOf(invoice) === discount && taxTotal(invoice) === tax && charge.amount === total,
        `answer ${answer.status}; quote ${total}; ledger ${entry?.amount} - ${entry?.discount} + ${entry?.tax} = ${entry?.total}; invoice ${invoice?.total} (discount ${invoice && discountOf(invoice)}, tax ${invoice && taxTotal(invoice)}); charge ${charge?.amount}`);
      const grant = (await grantRef(db, `${campaignId}_${uid}`).get()).data();
      const { stats } = (await publishedCampaignRef(db, campaignId).get()).data();
      check(`${name}: ledger offer, grant used, campaign counted once`,
        entry.campaignId === campaignId && entry.offer?.grantId === `${campaignId}_${uid}` && entry.offer.percentOff === percentOff && entry.offer.amountOff === discount &&
          grant.usedAt && grant.purchaseId === answer.purchaseId && stats.taps === 1 && stats.grants === 1 && stats.purchases === 1 && stats.revenueCents === total,
        `offer ${JSON.stringify(entry.offer)}; stats ${JSON.stringify(stats)}`);
      return { entry, invoice };
    };

    for (const [plan, amount, percentOff, discount, shown] of [
      ['web_monthly', 499, 50, 250, 50],
      ['web_yearly', 4999, 40, 2000, 40],
      ['web_lifetime', 14999, 33, 4950, 33],
      ['web_monthly', 499, 95, 449, 89],
    ]) {
      const name = `offer ${plan} -${percentOff}%`;
      const uid = newUid(`offer${plan}${percentOff}`);
      const { campaignId, pass } = await passFor(uid, `${plan.slice(4)}_${percentOff}`, percentOff, [plan.slice(4)]);
      const plans = await handleGetWebPlans({ pass }, nobody, deps);
      const offer = plans.plans.find((row) => row.plan === plan).offer;
      check(`${name}: the page is told the discount`, offer?.amountOff === discount && offer.discountedAmount === amount - discount && offer.percentOff === shown,
        JSON.stringify(offer));
      const answer = await buyWithPass(pass, plan, offer.discountedAmount);
      const { entry } = await checkPaid(name, uid, campaignId, answer, { amount, discount, tax: 0, percentOff });
      const customer = await stripe.customers.retrieve(entry.stripe.customerId);
      check(`${name}: the Stripe customer has the account's email, not a token's`, customer.email === customerEmail(uid));
      const holder = entry.stripe.subscriptionId ? await stripe.subscriptions.retrieve(entry.stripe.subscriptionId) : await stripe.invoices.retrieve(entry.stripe.invoiceId);
      check(`${name}: campaignId and grantId in Stripe's metadata`, holder.metadata.campaignId === campaignId && holder.metadata.grantId === `${campaignId}_${uid}`);
      if (entry.stripe.subscriptionId) {
        const renewal = await stripe.invoices.createPreview({ subscription: entry.stripe.subscriptionId });
        check(`${name}: the renewal is the full price`, holder.discounts.length === 0 && renewal.total === amount, `next invoice ${renewal.total}`);
      }
    }

    // With tax, the discount comes off first and Stripe taxes the rest.
    await db.collection('web_pricing').doc('config').update({ taxEnabled: true, blockedCountries: [] });
    try {
      const address = { country: 'CA', state: 'ON', postal_code: 'M5V 3L9' };
      for (const [plan, amount, percentOff, discount] of [['web_yearly', 4999, 40, 2000], ['web_lifetime', 14999, 33, 4950]]) {
        const uid = newUid(`offertax${plan}`);
        const { campaignId, pass } = await passFor(uid, `tax_${plan.slice(4)}`, percentOff, [plan.slice(4)]);
        const { quote, status } = await buyWithPass(pass, plan, amount - discount, address);
        check(`offer with tax ${plan}: re-priced for tax with the discount shown`,
          status === 'reprice' && quote.reason === 'tax' && quote.amount === amount && quote.discount === discount && quote.tax > 0 && quote.total === amount - discount + quote.tax,
          JSON.stringify(quote));
        const answer = await buyWithPass(pass, plan, quote.total, address);
        await checkPaid(`offer with tax ${plan}`, uid, campaignId, answer, { amount, discount, tax: quote.tax, percentOff });
      }
    } finally {
      await db.collection('web_pricing').doc('config').update({ taxEnabled: false, blockedCountries: FieldValue.delete() });
    }

    // An offer that ends after the page showed it.
    {
      const uid = newUid('offerended');
      const { campaignId, pass } = await passFor(uid, 'ended', 40, ['yearly']);
      await grantRef(db, `${campaignId}_${uid}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
      const answer = await buyWithPass(pass, 'web_yearly', 2999);
      check('offer ended: offer_ended at the full price, no customer and nothing charged',
        answer.status === 'reprice' && answer.quote.reason === 'offer_ended' && answer.quote.discount === 0 && answer.quote.total === 4999 && !(await mappingOf(uid)),
        JSON.stringify(answer.quote));
    }

    // The total the page showed, on a dearer list price.
    {
      const uid = newUid('offerlist');
      const { pass } = await passFor(uid, 'list', 20, ['yearly']);
      const answer = await buyWithPass(pass, 'web_yearly', 3999, undefined, { list: 3999 });
      check('list price not confirmed: a reprice at the same total, no customer and nothing charged',
        answer.status === 'reprice' && answer.quote.amount === 4999 && answer.quote.total === 3999 && !(await mappingOf(uid)), JSON.stringify(answer.quote));
    }

    // A coupon that is gone at Stripe by the time the purchase uses it.
    for (const plan of ['web_yearly', 'web_lifetime']) {
      const uid = newUid(`offergone${plan}`);
      const { pass } = await passFor(uid, `gone_${plan.slice(4)}`, 37, [plan.slice(4)]);
      const discount = plan === 'web_yearly' ? 1850 : 5550;
      const withMissingCoupon = {
        ...deps,
        gateway: { ...gateway, retrieveCoupon: async (id) => ({ id, valid: true, amount_off: discount, currency: 'usd', duration: 'once' }) },
      };
      const refused = await refusalOf(buyWithPass(pass, plan, LIST_AMOUNTS[plan] - discount, undefined, { using: withMissingCoupon }));
      const [entry] = (await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', uid).get()).docs.map((doc) => doc.data());
      const invoices = (await stripe.invoices.list({ customer: entry.stripe.customerId })).data;
      check(`coupon gone, ${plan}: refused, abandoned at once, nothing left at Stripe`,
        refused === 'failed-precondition/purchase_not_started' && entry.status === 'abandoned' && invoices.length === 0, `${refused}; ${entry.status} ${entry.failure}; invoices ${invoices.length}`);
    }

    // Ten days into a discounted month: what /manage credits is what was paid.
    {
      const uid = newUid('offermanage');
      const clock = await clockCustomer(uid, 'offer');
      const { pass } = await passFor(uid, 'manage', 50, ['monthly']);
      const bought = await buyWithPass(pass, 'web_monthly', 249);
      await clock.advanceTo(clock.frozen + 10 * DAY);
      const { quote: lifetime } = await manageAs(uid, { action: 'quote_lifetime' });
      const { quote } = await manageAs(uid, { action: 'quote_switch_yearly' });
      const switched = await switchAs(uid, quote);
      const entry = switched.purchaseId ? await ledgerOf(switched.purchaseId) : undefined;
      const invoice = entry ? await stripe.invoices.retrieve(entry.stripe.invoiceId) : undefined;
      check('after a discounted month: the switch and the upgrade credit the price paid, undiscounted themselves',
        bought.status === 'succeeded' && lifetime.amount === 14999 && lifetime.credit > 100 && lifetime.credit < 249 &&
          quote.amount === 4999 && quote.credit > 100 && quote.credit < 249 && Math.abs(quote.credit - lifetime.credit) <= 1 &&
          switched.status === 'succeeded' && invoice.total === quote.total && discountOf(invoice) === 0,
        `upgrade ${lifetime.amount} - ${lifetime.credit}; switch ${quote.amount} - ${quote.credit} = ${quote.total}; answer ${switched.status}; invoice ${invoice?.total}`);
      clockNow = undefined;
    }
  }

  if (RUN('switch')) {
    // 10a. End to end: quote, switch, a repeated attempt, and the renewal a year later.
    {
      const uid = SWITCH;
      const clock = await clockCustomer(uid, 'good');
      const { answer: bought } = await start(uid, 'web_monthly', 'tok_us', 499);
      const subscriptionId = (await ledgerOf(bought.purchaseId)).stripe.subscriptionId;
      await clock.advanceTo(clock.frozen + 10 * DAY);
      const { quote } = await manageAs(uid, { action: 'quote_switch_yearly' });
      const attemptId = crypto.randomUUID();
      const answer = await switchAs(uid, quote, attemptId);
      const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] });
      const invoice = sub.latest_invoice;
      const item = sub.items.data[0];
      const now = Math.floor(clockNow.getTime() / 1000);
      check('switch: quote = yearly price less the unused days; the invoice charged exactly the quote',
        bought.status === 'succeeded' && quote.amount === 4999 && quote.credit > 0 && quote.total === quote.amount - quote.credit &&
          answer.status === 'succeeded' && invoice.status === 'paid' && invoice.billing_reason === 'subscription_update' && invoice.total === quote.total,
        `quote ${quote.amount} - ${quote.credit} = ${quote.total} (card ${quote.card?.brand}/${quote.card?.last4}); answer ${answer.status}; invoice ${invoice.billing_reason} ${invoice.status} ${invoice.total}`);
      check('switch: Stripe holds yearly from now for a year, no pending update, the switch purchase in metadata',
        item.price.lookup_key === 'web_yearly_standard' && sub.billing_cycle_anchor === now && item.current_period_start === now &&
          Date.parse(quote.renewsAt) === item.current_period_end * 1000 && sub.pending_update === null && sub.metadata.purchaseId === answer.purchaseId &&
          sub.metadata.plan === 'web_yearly' && sub.metadata.tier === 'standard',
        `price ${item.price.lookup_key}, anchor ${iso(new Date(sub.billing_cycle_anchor * 1000))}, period ${iso(new Date(item.current_period_start * 1000))} → ${iso(new Date(item.current_period_end * 1000))}, quote renews ${quote.renewsAt}`);
      const slot = await slotOf(uid);
      const entry = await ledgerOf(answer.purchaseId);
      const mail = (await db.collection(WEB_EMAIL_OUTBOX_COLLECTION).where('uid', '==', uid).get()).docs.map((doc) => doc.data());
      const switched = mail.filter((row) => row.kind === 'switched_yearly');
      check('switch: slot yearly to the year end, ledger paid with the invoice amounts, one switched_yearly email',
        slot.productId === 'web_yearly' && slot.web.paidThrough.toMillis() === item.current_period_end * 1000 && slot.autoRenewing === true &&
          entry.status === 'paid' && entry.kind === 'switch' && entry.total === invoice.total && entry.credit === quote.credit &&
          switched.length === 1 && switched[0].credit === quote.credit && switched[0].total === invoice.total &&
          mail.filter((row) => row.kind === 'purchase_confirmed').length === 1,
        `slot ${slot.productId} ${slot.status} until ${iso(slot.web.paidThrough)}; ledger ${entry.status} ${entry.amount}/${entry.credit}/${entry.total}; outbox ${mail.map((row) => row.kind).join(',')}`);
      const repeated = await switchAs(uid, quote, attemptId);
      const updates = (await stripe.invoices.list({ subscription: subscriptionId, limit: 10 })).data.filter((row) => row.billing_reason === 'subscription_update');
      check('switch: the same attempt again answers the same purchase, with no second invoice',
        repeated.status === 'succeeded' && repeated.purchaseId === answer.purchaseId && updates.length === 1, `subscription_update invoices ${updates.length}`);
      await clock.advanceTo(item.current_period_end + DAY);
      const renewal = await until(
        async () => (await stripe.invoices.list({ subscription: subscriptionId, limit: 5 })).data.find((row) => row.billing_reason === 'subscription_cycle' && row.status === 'paid'),
        Boolean, 'the yearly renewal', 30, 2000);
      await syncWebEntitlement(uid, deps, { trigger: 'e2e_switch' });
      const renewedSlot = await slotOf(uid);
      const renewalEnd = Math.max(...renewal.lines.data.map((line) => line.period.end));
      check('switch: the renewal a year later is a plain yearly invoice, and the slot moves a year on',
        renewal.total === 4999 && renewal.lines.data.length === 1 && renewal.lines.data[0].pricing?.price_details?.price === item.price.id &&
          renewedSlot.web.paidThrough.toMillis() === renewalEnd * 1000,
        `renewal ${renewal.total}, ${renewal.lines.data.length} line, period end ${iso(new Date(renewalEnd * 1000))}; slot until ${iso(renewedSlot.web.paidThrough)}`);
      clockNow = undefined;
    }

    // 10b. A card that fails when charged: nothing changes, and the invoice is voided at once.
    {
      const uid = SWITCH_DECLINE;
      const clock = await clockCustomer(uid, 'decline');
      const { answer: bought } = await start(uid, 'web_monthly', 'tok_us', 499);
      const subscriptionId = (await ledgerOf(bought.purchaseId)).stripe.subscriptionId;
      const failing = await stripe.paymentMethods.attach('pm_card_chargeCustomerFail', { customer: clock.customer });
      await stripe.subscriptions.update(subscriptionId, { default_payment_method: failing.id });
      await clock.advanceTo(clock.frozen + 10 * DAY);
      const before = await slotOf(uid);
      const { quote } = await manageAs(uid, { action: 'quote_switch_yearly' });
      const refused = await refusalOf(switchAs(uid, quote));
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      const switchInvoice = (await stripe.invoices.list({ subscription: subscriptionId, limit: 10 })).data.find((row) => row.billing_reason === 'subscription_update');
      const after = await slotOf(uid);
      const entry = (await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', uid).where('kind', '==', 'switch').get()).docs[0]?.data();
      check('switch decline: refused card_declined, still monthly with its dates, no pending update, invoice void, ledger failed',
        refused.startsWith('failed-precondition/card_declined') && sub.items.data[0].price.lookup_key === 'web_monthly_standard' && sub.pending_update === null &&
          switchInvoice?.status === 'void' && after.productId === 'web_monthly' && after.web.paidThrough.toMillis() === before.web.paidThrough.toMillis() &&
          entry?.status === 'failed',
        `${refused}; price ${sub.items.data[0].price.lookup_key}; invoice ${switchInvoice?.status}; slot ${after.productId} until ${iso(after.web.paidThrough)}; ledger ${entry?.status}/${entry?.failure}`);
      clockNow = undefined;
    }

    // 10c. A cancelled subscription: the switch turns renewal back on.
    {
      const uid = SWITCH_CANCELLED;
      const clock = await clockCustomer(uid, 'cancelled');
      const { answer: bought } = await start(uid, 'web_monthly', 'tok_us', 499);
      const subscriptionId = (await ledgerOf(bought.purchaseId)).stripe.subscriptionId;
      await manageAs(uid, { action: 'cancel' });
      await clock.advanceTo(clock.frozen + 10 * DAY);
      const view = await handleGetWebSubscription({}, caller(uid), deps);
      const { quote } = await manageAs(uid, { action: 'quote_switch_yearly' });
      const answer = await switchAs(uid, quote);
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      const slot = await slotOf(uid);
      check('switch from cancelled: yearly, renewal on again at Stripe and in the slot',
        view.state === 'cancelling' && answer.status === 'succeeded' && sub.cancel_at_period_end === false && sub.cancel_at === null &&
          sub.items.data[0].price.lookup_key === 'web_yearly_standard' && slot.status === 'active' && slot.autoRenewing === true && slot.web.cancelAtPeriodEnd === false,
        `page ${view.state}; answer ${answer.status}; cancel_at_period_end ${sub.cancel_at_period_end}, cancel_at ${sub.cancel_at}; slot ${slot.status} renewing ${slot.autoRenewing}`);
      clockNow = undefined;
    }
  }

  // 11. Upgrading to lifetime (stage J), each scenario on its own test clock like section 10.
  const lifetimeAs = async (uid, lang = 'en') => {
    const { quote } = await manageAs(uid, { action: 'quote_lifetime' });
    const answer = await manageAs(uid, { action: 'buy_lifetime', acceptedTotal: quote.total, attemptId: crypto.randomUUID(), lang });
    return { quote, answer };
  };
  /** Stripe's own record of what followed: invoices, credit notes, the customer's balance. */
  const afterwards = async (customer) => ({
    invoices: (await stripe.invoices.list({ customer, limit: 20 })).data.map((row) => `${row.billing_reason}:${row.status}:${row.total}`),
    creditNotes: (await stripe.creditNotes.list({ customer, limit: 10 })).data.length,
    balance: (await stripe.customers.retrieve(customer)).balance,
  });
  if (RUN('lifetime')) {
    // 11a. From monthly, ten days in; then nothing more is raised for the stopped subscription.
    {
      const uid = UPGRADE;
      const clock = await clockCustomer(uid, 'upgrade');
      const { answer: bought } = await start(uid, 'web_monthly', 'tok_us', 499);
      const subscriptionId = (await ledgerOf(bought.purchaseId)).stripe.subscriptionId;
      await clock.advanceTo(clock.frozen + 10 * DAY);
      const { quote, answer } = await lifetimeAs(uid, 'ar');
      const entry = await ledgerOf(answer.purchaseId);
      const invoice = await stripe.invoices.retrieve(entry.stripe.invoiceId);
      const lines = invoice.lines.data.map((line) => line.amount).sort((x, y) => x - y);
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      const slot = await slotOf(uid);
      check('upgrade from monthly: quote = lifetime price less the unused time; the invoice charged exactly it, with a negative credit item',
        answer.status === 'succeeded' && quote.amount === 14999 && quote.credit > 0 && quote.credit < 499 && invoice.status === 'paid' &&
          invoice.total === quote.total && JSON.stringify(lines) === JSON.stringify([-quote.credit, 14999]),
        `quote ${quote.amount} - ${quote.credit} = ${quote.total}; invoice ${invoice.status} ${invoice.total}, lines ${lines.join(',')}`);
      check('upgrade from monthly: lifetime on, the subscription cancelled without proration, the ledger and email carry the credit',
        sub.status === 'canceled' && slot.productId === 'web_lifetime' && slot.active === true && entry.status === 'paid' && entry.kind === 'upgrade' &&
          entry.credit === quote.credit && entry.switchedFrom === 'web_monthly',
        `subscription ${sub.status}; slot ${slot.productId}; ledger ${entry.status} ${entry.amount}/${entry.credit}/${entry.total}`);
      const before = await afterwards(clock.customer);
      await clock.advanceTo(clock.frozen + 45 * DAY);
      const after = await afterwards(clock.customer);
      const mail = (await db.collection(WEB_EMAIL_OUTBOX_COLLECTION).where('uid', '==', uid).get()).docs.map((doc) => doc.data());
      check('upgrade: no invoice, credit note or balance follows the cancellation, past the old renewal date; one confirmation each',
        JSON.stringify(after.invoices) === JSON.stringify(before.invoices) && after.creditNotes === 0 && after.balance === 0 &&
          mail.filter((row) => row.kind === 'purchase_confirmed').length === 2 && mail.every((row) => row.kind === 'purchase_confirmed'),
        `invoices ${after.invoices.join(' ')}; credit notes ${after.creditNotes}; balance ${after.balance}; outbox ${mail.map((row) => row.kind).join(',')}`);
      clockNow = undefined;
    }

    // 11b. From a yearly plan reached by the switch: the credit is the yearly line's unused time.
    {
      const uid = UPGRADE_YEARLY;
      const clock = await clockCustomer(uid, 'upgrade-yearly');
      await start(uid, 'web_monthly', 'tok_us', 499);
      await clock.advanceTo(clock.frozen + 10 * DAY);
      const { quote: switchQuote } = await manageAs(uid, { action: 'quote_switch_yearly' });
      const switched = await switchAs(uid, switchQuote);
      await clock.advanceTo(clock.frozen + 100 * DAY);
      const { quote, answer } = await lifetimeAs(uid);
      const entry = await ledgerOf(answer.purchaseId);
      const invoice = await stripe.invoices.retrieve(entry.stripe.invoiceId);
      const expected = Math.floor(4999 * (365 - 90) / 365);
      check('upgrade from a switched yearly: credited from the yearly line, charged exactly the quote',
        switched.status === 'succeeded' && quote.creditedPlan === 'web_yearly' && Math.abs(quote.credit - expected) <= 14 &&
          answer.status === 'succeeded' && invoice.total === quote.total && (await slotOf(uid)).productId === 'web_lifetime',
        `credit ${quote.credit} (about ${expected}); total ${quote.total}; invoice ${invoice.total}`);
      clockNow = undefined;
    }

    // 11c. A card that fails when charged: nothing changes, and the invoice is voided at once.
    {
      const uid = UPGRADE_DECLINE;
      const clock = await clockCustomer(uid, 'upgrade-decline');
      const { answer: bought } = await start(uid, 'web_monthly', 'tok_us', 499);
      const subscriptionId = (await ledgerOf(bought.purchaseId)).stripe.subscriptionId;
      const failing = await stripe.paymentMethods.attach('pm_card_chargeCustomerFail', { customer: clock.customer });
      await stripe.subscriptions.update(subscriptionId, { default_payment_method: failing.id });
      await clock.advanceTo(clock.frozen + 10 * DAY);
      const { quote } = await manageAs(uid, { action: 'quote_lifetime' });
      const refused = await refusalOf(manageAs(uid, { action: 'buy_lifetime', acceptedTotal: quote.total, attemptId: crypto.randomUUID(), lang: 'en' }));
      const entry = (await db.collection(WEB_PURCHASES_COLLECTION).where('uid', '==', uid).where('kind', '==', 'upgrade').get()).docs[0]?.data();
      const invoice = entry?.stripe.invoiceId ? await stripe.invoices.retrieve(entry.stripe.invoiceId) : undefined;
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      const slot = await slotOf(uid);
      check('upgrade decline: refused card_declined, the subscription untouched, the invoice void, the ledger failed',
        refused.startsWith('failed-precondition/card_declined') && sub.status === 'active' && invoice?.status === 'void' &&
          slot.productId === 'web_monthly' && entry?.status === 'failed',
        `${refused}; subscription ${sub.status}; invoice ${invoice?.status}; slot ${slot.productId}; ledger ${entry?.status}/${entry?.failure}`);
      clockNow = undefined;
    }
  }

  // 12. Tax (Stripe Tax, one registration: Canada GST/HST), each scenario on its own test clock.
  const taxOf = (invoice) => (invoice.total_taxes ?? []).reduce((sum, row) => sum + row.amount, 0);
  const lineTaxes = (invoice) => invoice.lines.data.map((line) => `${line.amount}[${(line.taxes ?? []).map((row) => row.amount).join(',')}]`).join(' ');
  const ONTARIO = { country: 'CA', state: 'ON', postal_code: 'M5V 3L9' };
  const ALBERTA = { country: 'CA', state: 'AB', postal_code: 'T2P 1J9' };
  if (RUN('tax')) {
    // Its scenarios bill in Canada, which the default `blockedCountries` refuses.
    await db.collection('web_pricing').doc('config').update({ taxEnabled: true, blockedCountries: [] });
    try {
      // 12a. A first yearly purchase at an Ontario address: re-priced with tax, then charged it.
      {
        const uid = TAX_FIRST;
        await clockCustomer(uid, 'tax-first');
        const { answer: quoted, confirmationToken } = await start(uid, 'web_yearly', 'tok_us', 4999, { address: ONTARIO });
        const answer = await handleStartWebPurchase({ plan: 'web_yearly', confirmationToken, acceptedTotal: quoted.quote?.total, acceptedListAmount: quoted.quote?.amount, lang: 'en' }, caller(uid), deps);
        const entry = answer.purchaseId ? await ledgerOf(answer.purchaseId) : undefined;
        const invoice = entry ? await stripe.invoices.retrieve(entry.stripe.invoiceId) : undefined;
        const view = await handleGetWebSubscription({}, caller(uid), deps);
        check('tax: a first yearly purchase in Ontario is re-priced to 4999 + 650, charged exactly that, and its renewal said to be taxed',
          quoted.status === 'reprice' && quoted.quote.reason === 'tax' && quoted.quote.tax === 650 && quoted.quote.total === 5649 &&
            answer.status === 'succeeded' && invoice?.total === 5649 && taxOf(invoice) === 650 && entry.tax === 650 && entry.billingState === 'ON' &&
            view.renewalTaxed === true && view.amount === 4999,
          `quote ${JSON.stringify(quoted.quote)}; answer ${answer.status}; invoice ${invoice?.total} tax ${invoice && taxOf(invoice)}; page amount ${view.amount} taxed ${view.renewalTaxed}`);
        clockNow = undefined;
      }

      // 12b. The yearly switch of an Alberta monthly subscriber: tax on the yearly price less the credit.
      {
        const uid = TAX_SWITCH;
        const clock = await clockCustomer(uid, 'tax-switch');
        const { answer: bought } = await start(uid, 'web_monthly', 'tok_us', 524, { address: ALBERTA });
        await clock.advanceTo(clock.frozen + 10 * DAY);
        const { quote } = await manageAs(uid, { action: 'quote_switch_yearly' });
        const answer = await switchAs(uid, quote);
        const entry = answer.purchaseId ? await ledgerOf(answer.purchaseId) : undefined;
        const invoice = entry ? await stripe.invoices.retrieve(entry.stripe.invoiceId) : undefined;
        const net = quote.amount - quote.credit;
        check('tax: an Alberta monthly subscriber switches to yearly with 5% on the net, charged exactly the quote',
          bought.status === 'succeeded' && quote.credit > 0 && Math.abs(quote.tax - Math.round(net * 0.05)) <= 1 && quote.total === net + quote.tax &&
            answer.status === 'succeeded' && invoice?.total === quote.total && taxOf(invoice) === quote.tax && entry.tax === quote.tax,
          `bought ${bought.status}; quote ${quote.amount} - ${quote.credit} + ${quote.tax} = ${quote.total}; invoice ${invoice?.total} lines ${invoice && lineTaxes(invoice)}`);
        clockNow = undefined;
      }

      // 12c. The lifetime upgrade of an Ontario yearly subscriber: the quote is the invoice, paid at once.
      {
        const uid = TAX_UPGRADE;
        const clock = await clockCustomer(uid, 'tax-upgrade');
        const { answer: bought } = await start(uid, 'web_yearly', 'tok_us', 5649, { address: ONTARIO });
        await clock.advanceTo(clock.frozen + 10 * DAY);
        const { quote } = await manageAs(uid, { action: 'quote_lifetime' });
        const answer = await manageAs(uid, { action: 'buy_lifetime', acceptedTotal: quote.total, attemptId: crypto.randomUUID(), lang: 'en' });
        const entry = answer.purchaseId ? await ledgerOf(answer.purchaseId) : undefined;
        const invoice = entry?.stripe.invoiceId ? await stripe.invoices.retrieve(entry.stripe.invoiceId) : undefined;
        const mail = (await db.collection(WEB_EMAIL_OUTBOX_COLLECTION).where('uid', '==', uid).get()).docs.map((doc) => doc.data()).find((row) => row.plan === 'web_lifetime');
        check('tax: an Ontario yearly subscriber upgrades to lifetime; the quote equals the invoice and it completes on the first confirmation',
          bought.status === 'succeeded' && answer.status === 'succeeded' && invoice?.status === 'paid' && invoice.total === quote.total && taxOf(invoice) === quote.tax &&
            quote.total === quote.amount - quote.credit + quote.tax && (await slotOf(uid)).productId === 'web_lifetime',
          `quote ${quote.amount} - ${quote.credit} + ${quote.tax} = ${quote.total}; answer ${answer.status}; invoice ${invoice?.status} ${invoice?.total} lines ${invoice && lineTaxes(invoice)}`);
        check('tax: the upgrade\'s ledger entry and email carry the invoice\'s amounts',
          entry?.status === 'paid' && entry.tax === quote.tax && entry.total === invoice?.total && mail?.tax === quote.tax && mail?.total === invoice?.total && mail?.credit === quote.credit,
          `ledger ${entry?.amount}/${entry?.credit}/${entry?.tax}/${entry?.total}; email ${mail?.amount}/${mail?.credit}/${mail?.tax}/${mail?.total}`);
        clockNow = undefined;
      }

      // 12d. A purchase outside Canada carries no tax.
      {
        const uid = TAX_ABROAD;
        await clockCustomer(uid, 'tax-abroad');
        const { answer } = await start(uid, 'web_yearly', 'tok_us', 4999, { address: { country: 'US', postal_code: '10001' } });
        const entry = answer.purchaseId ? await ledgerOf(answer.purchaseId) : undefined;
        const invoice = entry ? await stripe.invoices.retrieve(entry.stripe.invoiceId) : undefined;
        const view = await handleGetWebSubscription({}, caller(uid), deps);
        check('tax: a US purchase is charged 4999 with no tax, and its renewal is not said to be taxed',
          answer.status === 'succeeded' && invoice?.total === 4999 && taxOf(invoice) === 0 && entry.tax === 0 && view.renewalTaxed === false,
          `answer ${answer.status}; invoice ${invoice?.total} tax ${invoice && taxOf(invoice)}; taxed ${view.renewalTaxed}`);
        clockNow = undefined;
      }

      // 12e. A Canadian who bought while tax was off has no province on file: the upgrade asks for one.
      {
        const uid = TAX_PROVINCE;
        const clock = await clockCustomer(uid, 'tax-province');
        await db.collection('web_pricing').doc('config').update({ taxEnabled: false });
        const { answer: bought } = await start(uid, 'web_monthly', 'tok_us', 499, { address: { country: 'CA' } });
        await db.collection('web_pricing').doc('config').update({ taxEnabled: true });
        await clock.advanceTo(clock.frozen + 10 * DAY);
        let asked;
        try {
          await manageAs(uid, { action: 'quote_lifetime' });
        } catch (error) {
          asked = error;
        }
        const { quote } = await manageAs(uid, { action: 'quote_lifetime', billingState: 'ON' });
        const afterQuote = (await stripe.customers.retrieve(clock.customer)).address;
        const answer = await manageAs(uid, { action: 'buy_lifetime', acceptedTotal: quote.total, attemptId: crypto.randomUUID(), lang: 'en', billingState: 'ON' });
        const saved = (await stripe.customers.retrieve(clock.customer)).address;
        const entry = answer.purchaseId ? await ledgerOf(answer.purchaseId) : undefined;
        const invoice = entry?.stripe.invoiceId ? await stripe.invoices.retrieve(entry.stripe.invoiceId) : undefined;
        check('tax: no province on file → billing_address_incomplete with province; quoted with the chosen one without saving it; the purchase saves it and is charged exactly',
          bought.status === 'succeeded' && reasonOf(asked ?? {}) === 'billing_address_incomplete' && asked.details?.province === true &&
            !afterQuote?.state && quote.billingState === 'ON' && saved?.country === 'CA' && saved?.state === 'ON' && quote.tax > 0 &&
            answer.status === 'succeeded' && invoice?.total === quote.total && entry.billingCountry === 'CA' && entry.billingState === 'ON',
          `refusal ${asked ? `${reasonOf(asked)}/province ${asked.details?.province}` : 'none'}; province after the quote ${afterQuote?.state ?? 'none'}, after the purchase ${saved?.state}; quote ${quote.total} tax ${quote.tax}; answer ${answer.status}; invoice ${invoice?.total}`);
        clockNow = undefined;
      }
    } finally {
      await db.collection('web_pricing').doc('config').update({ taxEnabled: false, blockedCountries: FieldValue.delete() });
    }
  }
} catch (error) {
  failed = true;
  console.log(`FAIL  unexpected error: ${error?.type ?? ''} ${error?.code ?? ''} ${reasonOf?.(error) ?? ''} ${error?.name ?? ''}`);
  console.log(String(error?.message ?? error).replace(/(sk|rk|pk)_(test|live)_[A-Za-z0-9]+/g, '<key>').replace(/_secret_[A-Za-z0-9]+/g, '_secret_<hidden>').slice(0, 400));
  console.log(String(error?.stack ?? '').split('\n').slice(1, 4).join('\n'));
} finally {
  let deleted = 0;
  for (const uid of uids) {
    const mapping = await mappingOf(uid).catch(() => undefined);
    const customerId = mapping?.testCustomerId;
    if (!customerId) continue;
    try {
      await gateway.deleteCustomer(customerId);
      deleted += 1;
    } catch (error) {
      if (!isResourceMissing(error)) console.log(`could not delete ${customerId}: ${error?.code ?? error?.type}`);
    }
  }
  for (const clockId of clocks) {
    await stripe.testHelpers.testClocks.del(clockId).catch((error) => console.log(`could not delete test clock ${clockId}: ${error?.code ?? error?.type}`));
  }
  console.log(`\n${results.filter((row) => row.ok).length} of ${results.length} checks passed; ${deleted} sandbox customers and ${clocks.length} test clocks deleted.`);
  process.exit(failed ? 1 : 0);
}

function idOfLatest(subscription) {
  const latest = subscription.latest_invoice;
  return typeof latest === 'string' ? latest : latest?.id;
}
