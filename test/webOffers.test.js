// The pure parts of campaign offers: the discount, which grant applies, coupons and credits.
const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const { Timestamp } = require("firebase-admin/firestore");
const { bestOffer, grantFromData, grantOpen, lapsedDiscounts } = require("../lib/services/webOffers");
const {
  createPriceLookup,
  invoiceAmounts,
  offerCoupon,
  offerDiscount,
  quoteTotal,
  shownPercentOff,
  unusedTimeCredit,
} = require("../lib/services/webSubscriptions/pricing");
const { ledgerEntryFromData, ledgerEntryToData } = require("../lib/services/webSubscriptions/ledger");
const { accountsSiteOrigin } = require("../lib/config/constants");
const { usesEmulatorRemoteConfig } = require("../lib/services/inAppCampaigns");
const { createFakeStripe } = require("./helpers/fakeStripeGateway");

const NOW = new Date("2026-12-24T12:00:00Z");
const inHours = (hours) => new Date(NOW.getTime() + hours * 3600 * 1000);
const grant = (overrides = {}) => ({
  grantId: "c_one_u1", uid: "u1", campaignId: "c_one", isTest: false, percentOff: 40, plans: ["yearly"],
  expiresAt: inHours(48), usedAt: null, purchaseId: null, revoked: false, ...overrides,
});

describe("offerDiscount", () => {
  test("rounds half a cent up", () => {
    assert.equal(offerDiscount(4999, 40), 2000, "1999.6");
    assert.equal(offerDiscount(499, 50), 250, "249.5");
    assert.equal(offerDiscount(499, 30), 150, "149.7");
    assert.equal(offerDiscount(1010, 5), 51, "50.5");
    assert.equal(offerDiscount(1009, 5), 50, "50.45");
  });

  test("leaves at least the minimum charge, and is nothing when there is no room", () => {
    assert.equal(offerDiscount(499, 90), 449, "449.1 leaves exactly 50");
    assert.equal(offerDiscount(499, 95), 449);
    assert.equal(offerDiscount(4999, 100), 4949);
    assert.equal(offerDiscount(51, 50), 1);
    assert.equal(offerDiscount(50, 50), 0);
    assert.equal(offerDiscount(30, 50), 0);
  });

  test("every price and percentage: whole cents, never under the minimum, never over the percentage by more than half a cent", () => {
    for (const amount of [199, 399, 499, 1999, 3999, 4999, 5999, 9999, 14999]) {
      for (let percent = 1; percent <= 100; percent++) {
        const off = offerDiscount(amount, percent);
        assert.ok(Number.isInteger(off) && off >= 0 && amount - off >= 50, `${amount} at ${percent}%`);
        assert.ok(off * 100 <= amount * percent + 50, `${amount} at ${percent}%`);
      }
    }
  });

  test("the shown percentage is the campaign's, or the real one rounded down when the minimum charge cut it", () => {
    const shown = (amount, percent) => shownPercentOff(amount, percent, offerDiscount(amount, percent));
    assert.equal(shown(4999, 40), 40);
    assert.equal(shown(499, 50), 50);
    assert.equal(shown(499, 95), 89, "449 of 499 is 89.98%");
    assert.equal(shown(4999, 100), 98, "4949 of 4999 is 98.99%");
  });
});

describe("which grant applies", () => {
  test("open: not used, not revoked, before its deadline", () => {
    assert.equal(grantOpen(grant(), NOW), true);
    assert.equal(grantOpen(grant({ usedAt: NOW }), NOW), false);
    assert.equal(grantOpen(grant({ revoked: true }), NOW), false);
    assert.equal(grantOpen(grant({ expiresAt: NOW }), NOW), false, "the deadline itself is past");
  });

  test("the largest discount wins, then the earlier deadline; another plan's grant never applies", () => {
    const small = grant({ grantId: "small", percentOff: 20 });
    const late = grant({ grantId: "late", expiresAt: inHours(72) });
    const early = grant({ grantId: "early", expiresAt: inHours(24) });
    const lifetime = grant({ grantId: "lifetime", percentOff: 90, plans: ["lifetime"] });
    assert.equal(bestOffer([small, late, early, lifetime], "web_yearly", 4999, NOW).grantId, "early");
    assert.equal(bestOffer([small, lifetime], "web_yearly", 4999, NOW).grantId, "small");
    assert.equal(bestOffer([small], "web_monthly", 499, NOW), undefined);
    assert.equal(bestOffer([grant()], "web_yearly", 50, NOW), undefined, "no room above the minimum charge");
    assert.deepEqual(lapsedDiscounts([grant({ usedAt: NOW }), small, lifetime], "web_yearly", 4999, NOW), [2000]);
  });

  test("a malformed grant is no grant", () => {
    const data = { uid: "u1", campaignId: "c_one", percentOff: 40, plans: ["yearly"], expiresAt: Timestamp.now(), usedAt: null };
    assert.ok(grantFromData("g", data));
    for (const bad of [{ percentOff: 0 }, { percentOff: 101 }, { percentOff: 12.5 }, { percentOff: "40" }, { plans: "yearly" }, { expiresAt: 1 }, { uid: 1 }]) {
      assert.equal(grantFromData("g", { ...data, ...bad }), undefined, JSON.stringify(bad));
    }
    assert.equal(grantFromData("g", undefined), undefined);
  });
});

describe("the coupon", () => {
  test("made once per amount, then reused", async () => {
    const fake = createFakeStripe();
    assert.equal(await offerCoupon(fake, 2000), "mq_once_2000");
    assert.equal(await offerCoupon(fake, 2000), "mq_once_2000");
    const created = fake.calls.filter((call) => call.name === "createCoupon");
    assert.deepEqual(created.map((call) => call.args.params), [{ id: "mq_once_2000", amount_off: 2000, currency: "usd", duration: "once" }]);
  });

  test("two first uses at once both succeed", async () => {
    const fake = createFakeStripe();
    assert.deepEqual(await Promise.all([offerCoupon(fake, 150), offerCoupon(fake, 150)]), ["mq_once_150", "mq_once_150"]);
    assert.equal(fake.state.coupons.size, 1);
  });

  test("a coupon with our id that takes something else off is refused, never used", async () => {
    const good = { valid: true, amount_off: 150, currency: "usd", duration: "once" };
    for (const bad of [{ amount_off: 151 }, { duration: "forever" }, { currency: "eur" }, { valid: false }]) {
      const fake = createFakeStripe();
      fake.state.coupons.set("mq_once_150", { id: "mq_once_150", ...good, ...bad });
      await assert.rejects(offerCoupon(fake, 150), /mq_once_150/, JSON.stringify(bad));
    }
  });
});

describe("totals with a discount", () => {
  const priceOf = async (fake, key) => (await createPriceLookup(fake).get([key])).get(key);

  test("tax off is arithmetic; tax on is Stripe's preview, taxed after the discount", async () => {
    const fake = createFakeStripe({ taxRates: { ON: 0.13 } });
    const price = await priceOf(fake, "web_yearly_standard");
    const address = { country: "CA", state: "ON" };
    assert.deepEqual(await quoteTotal(fake, price, { taxEnabled: false, address, discount: 2000 }), { amount: 4999, tax: 0, total: 2999, currency: "usd" });
    assert.equal(fake.state.coupons.size, 0, "an untaxed quote makes nothing at Stripe");
    const taxed = await quoteTotal(fake, price, { taxEnabled: true, address, discount: 2000 });
    assert.deepEqual([taxed.amount, taxed.tax, taxed.total], [4999, 390, 3389]);
  });

  test("invoiceAmounts reports the discount apart from the price and the tax", () => {
    const amounts = invoiceAmounts({
      lines: { data: [{ amount: 4999, discount_amounts: [{ amount: 2000 }] }] },
      total_discount_amounts: [{ amount: 2000 }], total_taxes: [{ amount: 390 }], total: 3389, currency: "usd",
    });
    assert.deepEqual(amounts, { amount: 4999, credit: 0, discount: 2000, tax: 390, total: 3389, currency: "usd" });
  });

  test("the credit for unused time is of what was paid, not of the list price", () => {
    const day = 86400;
    const start = NOW.getTime() / 1000;
    const line = { amount: 4999, discount_amounts: [{ amount: 2000 }], period: { start, end: start + 100 * day } };
    assert.equal(unusedTimeCredit({ lines: { data: [line] } }, new Date((start + 50 * day) * 1000), 14999), Math.floor(2999 / 2));
  });
});

test("the ledger keeps the offer, the discount and the campaign; an older entry has none", () => {
  const entry = {
    purchaseId: "p1", uid: "u1", plan: "web_yearly", tierShown: "standard", tierCharged: "standard", lookupKey: "k", amount: 4999, tax: 0,
    total: 2999, currency: "usd", knownCountry: null, cardCountry: null, cardFunding: null, billingCountry: null, billingState: null, wallet: null,
    lang: "en", status: "pending", stripe: { customerId: "cus_1" }, livemode: false, createdAt: NOW, updatedAt: NOW,
  };
  const offer = { grantId: "c_one_u1", campaignId: "c_one", percentOff: 40, amountOff: 2000 };
  const back = ledgerEntryFromData("p1", ledgerEntryToData({ ...entry, discount: 2000, offer, campaignId: "c_one" }));
  assert.deepEqual([back.discount, back.offer, back.campaignId], [2000, offer, "c_one"]);
  const none = ledgerEntryFromData("p1", ledgerEntryToData({ ...entry, discount: 0, offer: null, campaignId: null }));
  assert.deepEqual([none.discount, none.offer, none.campaignId], [0, null, null]);
  const old = ledgerEntryFromData("p1", ledgerEntryToData(entry));
  assert.deepEqual([old.discount, old.offer, old.campaignId], [undefined, undefined, undefined]);
});

test("the local overrides work only under the Functions emulator", () => {
  const live = "https://accounts.mantooq.com";
  const local = { FUNCTIONS_EMULATOR: "true", ACCOUNTS_SITE_ORIGIN: "http://localhost:5173" };
  assert.equal(accountsSiteOrigin(local), "http://localhost:5173");
  assert.equal(accountsSiteOrigin({ ...local, FUNCTIONS_EMULATOR: undefined }), live);
  assert.equal(accountsSiteOrigin({ FUNCTIONS_EMULATOR: "true" }), live);

  const emulator = { FUNCTIONS_EMULATOR: "true" };
  assert.equal(usesEmulatorRemoteConfig({ ...emulator, GCLOUD_PROJECT: "demo-mantooq" }), true);
  assert.equal(usesEmulatorRemoteConfig({ ...emulator, GCLOUD_PROJECT: "mantooq-test", FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }), true);
  assert.equal(usesEmulatorRemoteConfig({ ...emulator, GCLOUD_PROJECT: "mantooq-test" }), false);
  assert.equal(usesEmulatorRemoteConfig({ GCLOUD_PROJECT: "demo-mantooq", FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }), false);
});
