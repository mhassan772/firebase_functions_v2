/// Buying with a checkout pass from the app, and an account's own discount with its countdown.

import { describe, expect, it } from "vitest";

import {
  accountView,
  renewalPrice,
  shownListAmount,
  clockOffset,
  countdownUnits,
  defaultPlan,
  endsSession,
  formatDeadline,
  offerGroups,
  offerPrice,
  offerTitle,
  onlyPricesDiffer,
  onlyTaxAdded,
  PENDING_PURCHASE_MS,
  payNote,
  purchaseIn,
  purchaseRequest,
  quoteDiscount,
  refusalFrom,
  savedPercent,
  shownTotal,
  withoutOffers,
  type AccountOffer,
  type PlanOffer,
  type PlansAnswer,
  type PlansResponse,
  type Quote,
  type SubscriptionResponse,
} from "../src/billing/logic";
import {
  asksWhichAccount,
  dropPass,
  exchangeFailure,
  gateStart,
  handoffCodeIn,
  keepPass,
  PASS_LIFETIME_MS,
  passExpired,
  passFromAnswer,
  pendingPurchaseKeys,
  readPass,
  withPass,
  type CheckoutPass,
} from "../src/billing/pass";
import { STRINGS } from "../src/i18n";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const iso = (text: string) => `\u2068${text}\u2069`;
const AR = STRINGS.ar;
const EN = STRINGS.en;

const MONTHLY: PlanOffer = { plan: "web_monthly", amount: 499, currency: "usd", interval: "month" };
const YEARLY: PlanOffer = { plan: "web_yearly", amount: 4999, currency: "usd", interval: "year" };
const LIFETIME: PlanOffer = { plan: "web_lifetime", amount: 14999, currency: "usd", interval: null };

const OFFER: AccountOffer = {
  grantId: "c_ab12cd34_u1",
  campaignId: "c_ab12cd34",
  percentOff: 40,
  amountOff: 2000,
  discountedAmount: 2999,
  expiresAt: NOW + 86_400_000,
};
const YEARLY_OFF: PlanOffer = { ...YEARLY, offer: OFFER };
const MONTHLY_OFF: PlanOffer = { ...MONTHLY, offer: { ...OFFER, amountOff: 200, discountedAmount: 299 } };
const LIFETIME_OFF: PlanOffer = { ...LIFETIME, offer: { ...OFFER, amountOff: 6000, discountedAmount: 8999 } };

function answerWith(plans: PlanOffer[], extra: Partial<PlansResponse> = {}): { plans: PlansResponse } {
  return {
    plans: {
      publishableKey: "pk_test_x",
      livemode: false,
      countryKnown: true,
      tier: "standard",
      plans,
      taxEnabled: false,
      current: null,
      storeSubscription: null,
      blockers: [],
      premium: [],
      ...extra,
    },
  };
}
const NONE: SubscriptionResponse = { state: "none", storeSubscription: null, premium: [] };

function memoryStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}
const blocked = () => {
  throw new Error("SecurityError");
};
const PASS: CheckoutPass = { pass: "p".repeat(43), expiresAt: NOW + PASS_LIFETIME_MS, email: "buyer@example.com", campaignId: "c_ab12cd34" };

describe("the code in the address", () => {
  it("is read from #h= only", () => {
    expect(handoffCodeIn("#h=Ab-9_x")).toBe("Ab-9_x");
    expect(handoffCodeIn("")).toBeNull();
    expect(handoffCodeIn("#pay")).toBeNull();
    expect(handoffCodeIn("#hh=abc")).toBeNull();
  });

  it("is empty, not missing, when it cannot be a code, so the page still explains", () => {
    expect(handoffCodeIn("#h=")).toBe("");
    expect(handoffCodeIn("#h=%3Cscript%3E")).toBe("");
  });
});

describe("where the page starts", () => {
  it("puts a new code before a kept pass, and a kept pass before the sign-in", () => {
    expect(gateStart("abc", PASS)).toBe("exchange");
    expect(gateStart("", PASS)).toBe("codeInvalid");
    expect(gateStart(null, PASS)).toBe("pass");
    expect(gateStart(null, null)).toBe("session");
  });

  it("keeps the code for another try only when no answer came", () => {
    expect(exchangeFailure({ kind: "noAnswer" })).toBe("retry");
    expect(exchangeFailure({ kind: "codeInvalid" })).toBe("codeInvalid");
    expect(exchangeFailure({ kind: "throttled" })).toBe("openFailed");
    expect(exchangeFailure({ kind: "generic" })).toBe("openFailed");
  });
});

describe("a tab already signed in when the pass arrives", () => {
  it("is asked about when it is another account, or one with no email to compare", () => {
    expect(asksWhichAccount(PASS, { email: "other@example.com" })).toBe(true);
    expect(asksWhichAccount(PASS, { email: null })).toBe(true);
  });

  it("goes on with the pass when it is the same account, or no one is signed in", () => {
    expect(asksWhichAccount(PASS, { email: "Buyer@Example.com" })).toBe(false);
    expect(asksWhichAccount(PASS, null)).toBe(false);
  });

  it("names the account whose offer is lost by signing in as another", () => {
    expect(EN.notYouDialogBody(PASS.email)).toContain("belongs to buyer@example.com");
    expect(AR.notYouDialogBody(iso(PASS.email))).toContain(`خاص بحساب ${iso(PASS.email)}`);
  });
});

describe("the list price the buyer accepts", () => {
  const sameTotal: Quote = { plan: "web_yearly", tier: "standard", amount: 5999, discount: 3000, tax: 0, total: 2999, currency: "usd", reason: "price_changed" };
  const request = (offer: PlanOffer, quote: Quote | null) => purchaseRequest({ offer, quote, freshTokenId: "ct", province: null, lang: "en" });

  it("is always sent: the plan's row, or the quote's price once re-priced", () => {
    expect(request(YEARLY, null)).toMatchObject({ acceptedTotal: 4999, acceptedListAmount: 4999 });
    expect(request(YEARLY_OFF, null)).toMatchObject({ acceptedTotal: 2999, acceptedListAmount: 4999 });
    expect(request(YEARLY_OFF, sameTotal)).toMatchObject({ acceptedTotal: 2999, acceptedListAmount: 5999 });
    expect(shownListAmount(LIFETIME, sameTotal)).toBe(14999);
  });

  it("is shown as the renewal price when only it changed, never as tax", () => {
    expect(onlyTaxAdded(YEARLY_OFF, sameTotal)).toBe(false);
    expect(renewalPrice(YEARLY_OFF, sameTotal, EN, "en")).toBe("$59.99");
    expect(renewalPrice(YEARLY_OFF, { ...sameTotal, tax: 100, total: 3099 }, EN, "en")).toBe("$59.99 plus tax");
    expect(payNote(YEARLY_OFF, 2999, EN, "en", sameTotal)).toContain("for $59.99 until you cancel");
  });

  it("is not set apart without a discount or a renewal", () => {
    expect(renewalPrice(YEARLY, { ...sameTotal, discount: 0, total: 5999 }, EN, "en")).toBeNull();
    expect(renewalPrice(LIFETIME_OFF, null, EN, "en")).toBeNull();
  });
});

describe("the pass kept for the tab", () => {
  it("is kept, read back and dropped", () => {
    const store = memoryStore();
    keepPass(() => store, PASS);
    expect(readPass(() => store, NOW)).toEqual(PASS);
    dropPass(() => store);
    expect(readPass(() => store, NOW)).toBeNull();
    expect(store.values.size).toBe(0);
  });

  it("is removed once expired, or when what is stored is not a pass", () => {
    const store = memoryStore();
    keepPass(() => store, PASS);
    expect(readPass(() => store, PASS.expiresAt - 1)).toEqual(PASS);
    expect(readPass(() => store, PASS.expiresAt)).toBeNull();
    expect(store.values.size).toBe(0);
    for (const broken of ["{", "null", '{"pass":""}', '{"pass":"x","expiresAt":"soon","email":"a","campaignId":"b"}']) {
      const other = memoryStore({ "mantooq.checkoutPass": broken });
      expect(readPass(() => other, NOW)).toBeNull();
      expect(other.values.size).toBe(0);
    }
  });

  it("does without a store the browser blocks", () => {
    expect(readPass(blocked, NOW)).toBeNull();
    expect(() => keepPass(blocked, PASS)).not.toThrow();
    expect(() => dropPass(blocked)).not.toThrow();
  });

  it("takes the server's expiry, unless this device's clock is so far off that it makes no sense", () => {
    expect(passFromAnswer({ ...PASS, expiresAt: NOW + 600_000 }, NOW)?.expiresAt).toBe(NOW + 600_000);
    expect(passFromAnswer({ ...PASS, expiresAt: NOW - 3_600_000 }, NOW)?.expiresAt).toBe(NOW + PASS_LIFETIME_MS);
    expect(passFromAnswer({ ...PASS, expiresAt: NOW + 10 * PASS_LIFETIME_MS }, NOW)?.expiresAt).toBe(NOW + PASS_LIFETIME_MS);
    expect(passFromAnswer({ pass: "x" }, NOW)).toBeNull();
    expect(passFromAnswer(null, NOW)).toBeNull();
    expect(passExpired(PASS, NOW)).toBe(false);
  });

  it("goes into a purchase call's request, and leaves no key when there is none", () => {
    expect(withPass({ lang: "ar" }, "secret")).toEqual({ lang: "ar", pass: "secret" });
    expect(Object.keys(withPass({ lang: "ar" }, null))).toEqual(["lang"]);
  });

  it("remembers a purchase by email, which a later sign-in to the same account also reads", () => {
    const withAPass = pendingPurchaseKeys({ email: "Buyer@Example.com" });
    expect(withAPass).toEqual(["mantooq.pendingPurchase.email.buyer@example.com"]);
    expect(pendingPurchaseKeys({ uid: "u1", email: "buyer@example.com" })).toEqual(["mantooq.pendingPurchase.u1", ...withAPass]);
    expect(pendingPurchaseKeys({ uid: "u1", email: null })).toEqual(["mantooq.pendingPurchase.u1"]);
  });
});

describe("refusals of a code and a pass", () => {
  const error = (code: string, reason: string) => Object.assign(new Error("m"), { code: `functions/${code}`, details: { reason } });

  it("are told by their reason, whatever code they come with", () => {
    for (const code of ["unauthenticated", "permission-denied", "failed-precondition", "resource-exhausted"]) {
      expect(refusalFrom(error(code, "pass_invalid"))).toEqual({ kind: "passInvalid" });
      expect(refusalFrom(error(code, "code_invalid"))).toEqual({ kind: "codeInvalid" });
    }
  });

  it("end the session for a pass as for a sign-in", () => {
    expect(endsSession({ kind: "passInvalid" })).toBe(true);
    expect(endsSession({ kind: "signedOut" })).toBe(true);
    expect(endsSession({ kind: "accountDeleted" })).toBe(true);
    expect(endsSession({ kind: "noAnswer" })).toBe(false);
  });
});

describe("a purchase the server could not start", () => {
  it("says nothing was charged and to try again, and keeps the session", () => {
    const refusal = refusalFrom(Object.assign(new Error("m"), { code: "functions/failed-precondition", details: { reason: "purchase_not_started" } }));
    expect(refusal).toEqual({ kind: "purchaseNotStarted" });
    expect(endsSession(refusal)).toBe(false);
    expect(EN.purchaseNotStarted).toContain("nothing was charged. Try again");
    expect(AR.purchaseNotStarted).toContain("لم يُخصم أي مبلغ. حاول مرة أخرى");
  });
});

describe("the account view with a pass", () => {
  const answer = answerWith([MONTHLY, YEARLY_OFF, LIFETIME]);
  const active: SubscriptionResponse = {
    state: "active",
    plan: "web_yearly",
    card: { brand: "visa", last4: "4242" },
    storeSubscription: null,
    premium: [],
  };

  it("sells the same plans as a sign-in, offer included", () => {
    expect(accountView(NONE, answer, NOW, null, "pass")).toEqual(accountView(NONE, answer, NOW));
    expect(purchaseIn(accountView(NONE, answer, NOW, null, "pass"), null)?.offers[1].offer).toEqual(OFFER);
  });

  it("replaces everything that manages a subscription with the line asking for a sign-in", () => {
    const states: SubscriptionResponse[] = [active, { ...active, state: "cancelling" }, { ...active, state: "needs_action" }, { ...active, state: "payment_failed" }];
    for (const subscription of states) {
      const view = accountView(subscription, answer, NOW, null, "pass");
      expect(view.primary, subscription.state).toBeNull();
      expect(view.cancel).toBe(false);
      const kinds = view.sections.map((section) => section.kind);
      expect(kinds[0]).toBe("signInToManage");
      expect(kinds).not.toContain("card");
      expect(kinds).not.toContain("upgrade");
    }
  });

  it("drops the blocked-country notice that stood for an upgrade, and keeps one that stands for a sale", () => {
    const inBlocked = answerWith([YEARLY], { blockedCountry: "XX" });
    expect(accountView(active, inBlocked, NOW, null, "pass").sections).toEqual([{ kind: "signInToManage" }]);
    expect(accountView(NONE, inBlocked, NOW, null, "pass").sections[0].kind).toBe("countryUnavailable");
  });

  it("needs no saved card, which the server leaves out for a pass", () => {
    const { card: _card, ...withoutCard } = active;
    expect(accountView(withoutCard, answer, NOW, null, "pass")).toEqual(accountView(active, answer, NOW, null, "pass"));
  });

  it("still warns about paying twice, and has nothing to manage for lifetime", () => {
    const twice = accountView({ ...active, storeSubscription: { platform: "apple", autoRenewing: true } }, answer, NOW, null, "pass");
    expect(twice.sections.map((section) => section.kind)).toEqual(["signInToManage", "payingTwice"]);
    expect(accountView({ ...active, state: "lifetime" }, answer, NOW, null, "pass").sections).toEqual([]);
  });

  it("shows a purchase being confirmed, then the confirmed state", () => {
    const pending = { purchaseId: "a".repeat(32), plan: "web_yearly" as const, at: NOW - 1000 };
    const confirming = accountView(NONE, answer, NOW, pending, "pass");
    expect(confirming.status.kind).toBe("confirming");
    expect(confirming.primary).toEqual({ kind: "checkAgain" });
    expect(accountView(NONE, answer, NOW + PENDING_PURCHASE_MS, pending, "pass").status.kind).toBe("none");
    expect(accountView(active, answer, NOW, pending, "pass").status.kind).toBe("active");
  });
});

describe("a discounted plan", () => {
  it("is charged at the discounted amount, which the request accepts", () => {
    expect(shownTotal(YEARLY_OFF, null)).toBe(2999);
    expect(shownTotal(YEARLY, null)).toBe(4999);
    expect(purchaseRequest({ offer: YEARLY_OFF, quote: null, freshTokenId: "ct", province: null, lang: "ar" }).acceptedTotal).toBe(2999);
  });

  it("shows the list price, the price now and the renewal", () => {
    expect(offerPrice(YEARLY_OFF, AR, "ar")).toEqual({
      before: iso("٤٩٫٩٩ دولار"),
      now: `${iso("٢٩٫٩٩ دولار")} للسنة الأولى`,
      renews: `ثم ${iso("٤٩٫٩٩ دولار")} سنويًا عند التجديد`,
    });
    expect(offerPrice(MONTHLY_OFF, EN, "en")).toEqual({ before: "$4.99", now: "$2.99 for the first month", renews: "Then $4.99 a month when it renews" });
    expect(offerPrice(LIFETIME_OFF, EN, "en")).toEqual({ before: "$149.99", now: "$89.99 once", renews: null });
    expect(offerPrice(YEARLY, EN, "en")).toBeNull();
  });

  it("is picked when the page opens, yearly first", () => {
    expect(defaultPlan([MONTHLY, YEARLY, LIFETIME_OFF])).toBe("web_lifetime");
    expect(defaultPlan([MONTHLY_OFF, YEARLY_OFF, LIFETIME])).toBe("web_yearly");
    expect(defaultPlan([MONTHLY, YEARLY, LIFETIME])).toBe("web_yearly");
  });

  it("does not change what a year saves, which compares the list prices", () => {
    expect(savedPercent([MONTHLY_OFF, YEARLY_OFF])).toBe(savedPercent([MONTHLY, YEARLY]));
  });
});

describe("the note above the pay button with a discount", () => {
  it("states today's payment, then the full price of a renewal", () => {
    expect(payNote(YEARLY_OFF, 2999, AR, "ar")).toBe(
      `تدفع اليوم ${iso("٢٩٫٩٩ دولار أمريكي")}، ثم يتجدد الاشتراك كل سنة بمبلغ ${iso("٤٩٫٩٩ دولار")} حتى تلغيه. لا تُسترد المبالغ المدفوعة.`,
    );
    expect(payNote(MONTHLY_OFF, 299, AR, "ar")).toContain(`كل شهر بمبلغ ${iso("٤٫٩٩ دولار")} حتى تلغيه`);
    expect(payNote(MONTHLY_OFF, 299, EN, "en")).toBe(
      "You pay $2.99 (US dollars) today. It then renews every month for $4.99 until you cancel. Payments are not refundable.",
    );
  });

  it("keeps lifetime's one-payment wording", () => {
    expect(payNote(LIFETIME_OFF, 8999, EN, "en")).toBe("You pay $89.99 (US dollars) once, today, and it never renews. Payments are not refundable.");
  });

  it("follows a re-price: the new full price, before tax when taxed, or the usual note once the discount is gone", () => {
    const quote: Quote = { plan: "web_yearly", tier: "high", amount: 5999, discount: 2400, tax: 468, total: 4067, currency: "usd", reason: "both" };
    expect(payNote(YEARLY_OFF, 4067, EN, "en", quote)).toContain("for $59.99 plus tax until you cancel");
    expect(payNote(YEARLY_OFF, 4999, EN, "en", { ...quote, amount: 4999, discount: 0, tax: 0, total: 4999, reason: "offer_ended" })).toContain("for the same amount");
  });
});

describe("a re-price with a discount", () => {
  const taxed: Quote = { plan: "web_yearly", tier: "standard", amount: 4999, discount: 2000, tax: 390, total: 3389, currency: "usd", reason: "tax" };

  it("reads the discount, or works it out from the amounts when it is not named", () => {
    expect(quoteDiscount(taxed)).toBe(2000);
    const { discount: _left, ...unnamed } = taxed;
    expect(quoteDiscount(unnamed)).toBe(2000);
    expect(quoteDiscount({ ...taxed, discount: undefined, total: 5389 })).toBe(0);
  });

  it("is tax only when the price and the discount are the ones shown", () => {
    expect(onlyTaxAdded(YEARLY_OFF, taxed)).toBe(true);
    expect(onlyTaxAdded(YEARLY_OFF, { ...taxed, discount: 0, total: 5389 })).toBe(false);
  });

  it("asks for the full total once the offer ended, which the next request accepts", () => {
    const ended: Quote = { plan: "web_yearly", tier: "standard", amount: 4999, discount: 0, tax: 0, total: 4999, currency: "usd", reason: "offer_ended" };
    const plans = withoutOffers(answerWith([MONTHLY, YEARLY_OFF]), (offer) => offer.grantId === OFFER.grantId) as { plans: PlansResponse };
    expect(plans.plans.plans).toEqual([MONTHLY, YEARLY]);
    expect(onlyTaxAdded(YEARLY, ended)).toBe(false);
    expect(purchaseRequest({ offer: YEARLY, quote: ended, freshTokenId: "ct", province: null, lang: "en" }).acceptedTotal).toBe(4999);
    expect(EN.quoteOfferEndedAnnouncement("$49.99")).toBe("The offer has ended. The total is now $49.99. Nothing was charged.");
    expect(AR.quoteOfferEnded(iso("٤٩٫٩٩ دولار"))).toBe(`السعر الآن ${iso("٤٩٫٩٩ دولار")}.`);
  });
});

describe("the discounts above the plans", () => {
  it("are one per grant, the first to end at the top", () => {
    const sooner: AccountOffer = { ...OFFER, grantId: "g2", percentOff: 20, expiresAt: OFFER.expiresAt - 1000 };
    const groups = offerGroups([MONTHLY_OFF, YEARLY_OFF, { ...LIFETIME, offer: sooner }]);
    expect(groups.map((group) => [group.grantId, group.plans])).toEqual([
      ["g2", ["web_lifetime"]],
      [OFFER.grantId, ["web_monthly", "web_yearly"]],
    ]);
    expect(offerGroups([MONTHLY, YEARLY])).toEqual([]);
  });

  it("name the plan when there is one", () => {
    expect(offerTitle({ percentOff: 40, plans: ["web_yearly"] }, AR)).toBe("خصم ٤٠٪ على الدفعة الأولى من الخطة السنوية");
    expect(offerTitle({ percentOff: 40, plans: ["web_lifetime"] }, EN)).toBe("40% off the lifetime plan");
    expect(offerTitle({ percentOff: 40, plans: ["web_monthly", "web_yearly"] }, EN)).toBe("40% off the first payment");
    expect(AR.offerBadge(40)).toBe("خصم ٤٠٪");
  });

  it("go one by one as they end, leaving a refusal alone", () => {
    const later = { ...LIFETIME_OFF, offer: { ...LIFETIME_OFF.offer!, grantId: "g2", expiresAt: NOW + 10 } };
    const left = withoutOffers(answerWith([YEARLY_OFF, later]), (offer) => offer.grantId === OFFER.grantId) as { plans: PlansResponse };
    expect(left.plans.plans).toEqual([YEARLY, later]);
    const refused: PlansAnswer = { refusal: { kind: "noAnswer" } };
    expect(withoutOffers(refused, () => true)).toBe(refused);
  });

  it("change in place when only prices differ, so the card form stays", () => {
    const purchase = (answer: PlansAnswer) => purchaseIn(accountView(NONE, answer, NOW), null)!;
    const shown = purchase(answerWith([MONTHLY, YEARLY_OFF]));
    expect(onlyPricesDiffer(shown, purchase(answerWith([MONTHLY, YEARLY])))).toBe(true);
    expect(onlyPricesDiffer(shown, purchase(answerWith([YEARLY])))).toBe(false);
    expect(onlyPricesDiffer(shown, purchase({ refusal: { kind: "salesDisabled" } }))).toBe(false);
  });
});

describe("the countdown", () => {
  const text = (ms: number, lang: "ar" | "en") => countdownUnits(ms, STRINGS[lang], lang).map((unit) => `${unit.value} ${unit.label}`);
  const at = (d: number, h: number, m: number, s: number) => (((d * 24 + h) * 60 + m) * 60 + s) * 1000;

  it("counts days, hours, minutes and seconds in both languages", () => {
    expect(text(at(1, 19, 16, 59), "ar")).toEqual(["١ يوم", "١٩ ساعة", "١٦ دقيقة", "٥٩ ثانية"]);
    expect(text(at(3, 4, 10, 5), "ar")).toEqual(["٣ أيام", "٤ ساعات", "١٠ دقائق", "٥ ثوانٍ"]);
    expect(text(at(1, 2, 1, 1), "en")).toEqual(["1 day", "2 hours", "1 minute", "1 second"]);
  });

  it("drops the units that ran out, but not a zero between two others", () => {
    expect(text(at(0, 2, 0, 5), "en")).toEqual(["2 hours", "0 minutes", "5 seconds"]);
    expect(text(at(1, 0, 0, 0), "en")).toEqual(["1 day", "0 hours", "0 minutes", "0 seconds"]);
  });

  it("shows seconds alone in the last minute, and zero only at the deadline and after", () => {
    expect(text(59_000, "ar")).toEqual(["٥٩ ثانية"]);
    expect(text(1, "en")).toEqual(["1 second"]);
    expect(text(0, "en")).toEqual(["0 seconds"]);
    expect(text(-5000, "ar")).toEqual(["٠ ثانية"]);
  });

  it("follows the server's clock, and this device's when the server sent none", () => {
    expect(clockOffset(NOW + 60_000, NOW)).toBe(60_000);
    expect(clockOffset(undefined, NOW)).toBe(0);
  });

  it("is read as the deadline itself, with its time", () => {
    // ICU separates the time and "AM/PM" with a narrow no-break space.
    const plain = (value: string) => value.replace(/\u202f/g, " ");
    expect(plain(EN.offerEndsAt(formatDeadline(OFFER.expiresAt, "en", "UTC")))).toBe("The offer ends on December 25, 2026 at 12:00 PM.");
    const ar = plain(AR.offerEndsAt(formatDeadline(OFFER.expiresAt, "ar", "UTC")));
    expect(ar).toContain("٢٥ ديسمبر ٢٠٢٦");
    expect(ar).toContain("١٢:٠٠");
    expect(ar).not.toMatch(/[0-9]/);
  });
});
