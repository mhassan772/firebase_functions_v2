const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const {
  OPEN_ROUTE_ALLOW_LIST,
  PayloadTooLargeError,
  compilePayload,
  compileValue,
  parseUtcDate,
  testerHash,
  toTestCampaign,
  validateDraft,
} = require("../lib/services/inAppCampaigns");
const { createInAppCampaignsHandler, parseInAppCampaignsRequest } = require("../lib/handlers/inAppCampaignsHandler");
const { ALPHA2_CODES } = require("../lib/utils/countryCodes");
const { NOW, donateDraft, draftOf, offerDraft, payload } = require("./helpers/inAppCampaignDrafts");

const ID = "c_8f3k2m1q";
const live = (campaign, extra = {}) => ({ status: "live", isTest: false, campaign, ...extra });

/** The problem paths of the offer draft after `change`. */
function pathsAfter(change, draft = offerDraft()) {
  change(draft.campaign, draft);
  return validateDraft(ID, draft, NOW).problems.map((problem) => problem.path);
}

describe("draft validation", () => {
  test("a draft of each canonical campaign compiles back to exactly that payload", () => {
    const copies = payload.campaigns.map((campaign) => {
      const { problems, value } = validateDraft(campaign.id, draftOf(campaign), NOW);
      assert.deepEqual(problems, []);
      return live(value.campaign);
    });
    assert.deepEqual(compilePayload(copies.reverse(), NOW), payload);
  });

  test("an offer comes back in the published form", () => {
    assert.deepEqual(validateDraft(ID, offerDraft(), NOW).value.offer, {
      percentOff: 40,
      plans: ["yearly"],
      deadlineMs: Date.parse("2027-12-31T23:59:59Z"),
    });
  });

  // Each row breaks one rule of a valid draft: [what, change, the paths that must be reported].
  const refused = [
    ["empty name", (c, d) => (d.name = " "), "name"],
    ["long name", (c, d) => (d.name = "x".repeat(81)), "name"],
    ["no campaign", (c, d) => (d.campaign = null), "campaign"],
    ["priority below 0", (c) => (c.priority = -1), "campaign.priority"],
    ["priority above 100", (c) => (c.priority = 101), "campaign.priority"],
    ["fractional priority", (c) => (c.priority = 1.5), "campaign.priority"],
    ["start not UTC", (c) => (c.start = "2026-12-20T00:00:00+02:00"), "campaign.start"],
    ["start after end", (c) => (c.start = "2028-01-01T00:00:00Z"), "campaign.start"],
    ["no end", (c) => delete c.end, "campaign.end"],
    ["impossible end", (c) => (c.end = "2027-02-30T00:00:00Z"), "campaign.end"],
    ["end in the past", (c) => ((c.start = null), (c.end = "2026-12-24T12:00:00Z")), "campaign.end", "offer.deadline"],
    ["no audience", (c) => delete c.audience, "campaign.audience"],
    ["unknown sub", (c) => (c.audience.sub = "trial"), "campaign.audience.sub"],
    ["unknown audience key", (c) => (c.audience.regions = ["EG"]), "campaign.audience.regions"],
    ["negative min_hours", (c) => (c.audience.min_hours = -1), "campaign.audience.min_hours"],
    ["null min_days", (c) => (c.audience.min_days = null), "campaign.audience.min_days"],
    ["unknown platform", (c) => (c.audience.platforms = ["web"]), "campaign.audience.platforms"],
    ["empty platforms", (c) => (c.audience.platforms = []), "campaign.audience.platforms"],
    ["unknown build", (c) => (c.audience.builds = ["beta"]), "campaign.audience.builds"],
    ["text min_build", (c) => (c.audience.min_build = "640"), "campaign.audience.min_build"],
    ["max_build below min_build", (c) => (c.audience.max_build = 639), "campaign.audience.max_build"],
    ["no Arabic", (c) => (c.text = { en: c.text.ar }), "campaign.text.ar"],
    ["odd language", (c) => (c.text.arabic = c.text.ar), "campaign.text.arabic"],
    ["empty title", (c) => (c.text.ar.title = ""), "campaign.text.ar.title"],
    ["long title", (c) => (c.text.ar.title = "x".repeat(81)), "campaign.text.ar.title"],
    ["long body", (c) => (c.text.ar.body = "x".repeat(401)), "campaign.text.ar.body"],
    ["long banner", (c) => (c.text.ar.banner = "x".repeat(61)), "campaign.text.ar.banner"],
    ["banner look without its text", (c) => delete c.text.ar.banner, "campaign.text.ar.banner"],
    ["http image", (c) => (c.image = "http://cdn.example/a.png"), "campaign.image"],
    ["no looks", (c) => (c.looks = []), "campaign.looks"],
    ["unknown look", (c) => (c.looks[0].type = "card"), "campaign.looks.0.type"],
    ["two of one look", (c) => (c.looks[1] = c.looks[0]), "campaign.looks.1.type"],
    ["max 0", (c) => (c.looks[0].max = 0), "campaign.looks.0.max"],
    ["max 21", (c) => (c.looks[0].max = 21), "campaign.looks.0.max"],
    ["wait_hours 721", (c) => (c.looks[0].wait_hours = 721), "campaign.looks.0.wait_hours"],
    ["no wait_hours", (c) => delete c.looks[0].wait_hours, "campaign.looks.0.wait_hours"],
    ["return_days 91", (c) => (c.looks[1].return_days = 91), "campaign.looks.1.return_days"],
    ["countdown_days 91", (c) => (c.looks[1].countdown_days = 91), "campaign.looks.1.countdown_days"],
    ["countdown_days below 0", (c) => (c.looks[1].countdown_days = -1), "campaign.looks.1.countdown_days"],
    ["fractional countdown_days", (c) => (c.looks[1].countdown_days = 2.5), "campaign.looks.1.countdown_days"],
    [
      "a countdown to an end the discount outlasts",
      (c, d) => ((c.looks[1].countdown_days = 3), (d.offer.deadline = "2028-01-01T00:00:00Z")),
      "offer.deadline",
    ],
    ["no buttons", (c) => (c.buttons = []), "campaign.buttons", "campaign.web_offer", "offer"],
    ["three buttons", (c) => c.buttons.push(c.buttons[1]), "campaign.buttons"],
    ["long label", (c) => (c.buttons[1].label.ar = "x".repeat(31)), "campaign.buttons.1.label.ar"],
    ["label without Arabic", (c) => (c.buttons[1].label = { en: "Later" }), "campaign.buttons.1.label.ar"],
    ["unknown action", (c) => (c.buttons[1].action.type = "share"), "campaign.buttons.1.action.type"],
    ["unlisted route", (c) => (c.buttons[1].action = { type: "open_route", value: "/admin" }), "campaign.buttons.1.action.value"],
    ["no web_offer", (c) => (c.web_offer = null), "campaign.web_offer"],
    ["web_offer without its button", (c) => c.buttons.shift(), "campaign.web_offer", "offer"],
    ["no places", (c) => (c.web_offer.places = []), "campaign.web_offer.places"],
    ["unknown place", (c) => (c.web_offer.places = ["eu_app_store"]), "campaign.web_offer.places"],
    ["unknown otherwise", (c) => (c.web_offer.otherwise = "show"), "campaign.web_offer.otherwise"],
    ["unknown web_offer key", (c) => (c.web_offer.countries = ["US"]), "campaign.web_offer.countries"],
    ["percent_off 0", (c, d) => (d.offer.percent_off = 0), "offer.percent_off"],
    ["percent_off 91", (c, d) => (d.offer.percent_off = 91), "offer.percent_off"],
    ["no plans", (c, d) => (d.offer.plans = []), "offer.plans"],
    ["unknown plan", (c, d) => (d.offer.plans = ["weekly"]), "offer.plans"],
    ["repeated plan", (c, d) => (d.offer.plans = ["yearly", "yearly"]), "offer.plans"],
    ["no deadline", (c, d) => delete d.offer.deadline, "offer.deadline"],
    ["past deadline", (c, d) => (d.offer.deadline = "2026-12-24T11:59:59Z"), "offer.deadline"],
    ["deadline over 30 days after the end", (c, d) => (d.offer.deadline = "2028-01-31T00:00:00Z"), "offer.deadline"],
    ["deadline before the end", (c, d) => (d.offer.deadline = "2027-12-31T23:59:58Z"), "offer.deadline"],
    ["unknown offer key", (c, d) => (d.offer.amount_off = 500), "offer.amount_off"],
  ];
  for (const [what, change, ...paths] of refused) {
    test(`refuses: ${what}`, () => assert.deepEqual(pathsAfter(change), paths));
  }

  test("a banner keeps its countdown days, 0 included, and has none when the draft names none", () => {
    const lookAfter = (days) => {
      const draft = offerDraft();
      draft.campaign.looks[1].countdown_days = days;
      const { problems, value } = validateDraft(ID, draft, NOW);
      assert.deepEqual(problems, []);
      return value.campaign.looks[1];
    };
    assert.deepEqual(lookAfter(3), { type: "banner", return_days: 0, countdown_days: 3 });
    assert.deepEqual(lookAfter(0), { type: "banner", return_days: 0, countdown_days: 0 });
    assert.deepEqual(lookAfter(90), { type: "banner", return_days: 0, countdown_days: 90 });
    assert.deepEqual(lookAfter(null), { type: "banner", return_days: 0 });
    assert.deepEqual(lookAfter(undefined), { type: "banner", return_days: 0 });
  });

  test("a countdown without a discount may end whenever the campaign does", () => {
    const draft = donateDraft();
    draft.campaign.looks = [{ type: "banner", return_days: 0, countdown_days: 3 }];
    draft.campaign.text.ar.banner = "سطر";
    assert.deepEqual(pathsAfter(() => {}, draft), []);
  });

  test("refuses an offer without a web_offer button", () => {
    const draft = donateDraft();
    draft.offer = offerDraft().offer;
    assert.deepEqual(pathsAfter(() => {}, draft), ["offer"]);
  });

  test("accepts every limit at its edge", () => {
    const changes = [
      (c, d) => (d.name = "x".repeat(80)),
      (c) => (c.priority = 0),
      (c) => (c.priority = 100),
      (c) => (c.text.ar = { title: "x".repeat(80), body: "x".repeat(400), banner: "x".repeat(60) }),
      (c) => (c.text.en = { title: "Offer", body: "Body", banner: "Banner" }),
      (c) => (c.buttons[1].label.ar = "x".repeat(30)),
      (c) => (c.looks = [{ type: "popup", max: 20, wait_hours: 720 }, { type: "sheet", max: 1, wait_hours: 0 }, { type: "banner", return_days: 90 }]),
      (c) => (c.audience = { sub: "any", min_hours: 0, min_days: 0 }),
      (c) => (c.image = "https://cdn.example/a.png"),
      (c, d) => (d.offer.percent_off = 90),
      (c, d) => (d.offer.deadline = "2028-01-30T23:59:59Z"),
      (c, d) => (d.offer = null),
    ];
    for (const change of changes) assert.deepEqual(pathsAfter(change), [], String(change));
  });

  describe("audience.countries", () => {
    const at = "campaign.audience.countries";
    const rule = (changes = {}) => ({ mode: "only", codes: ["SA", "AE"], unknown: "hide", ...changes });
    const pathsFor = (countries) => pathsAfter((c) => (c.audience.countries = countries));
    const assigned = [...ALPHA2_CODES];

    test("accepts a valid rule and publishes it as it was given", () => {
      const draft = offerDraft();
      draft.campaign.audience.countries = rule();
      const { problems, value } = validateDraft(ID, draft, NOW);
      assert.deepEqual(problems, []);
      assert.deepEqual(value.campaign.audience.countries, rule());
      for (const valid of [rule({ mode: "except", unknown: "show" }), rule({ codes: ["EG"] }), rule({ codes: assigned.slice(0, 100) })]) {
        assert.deepEqual(pathsFor(valid), []);
      }
    });

    const without = (key) => {
      const { [key]: _dropped, ...rest } = rule();
      return rest;
    };
    for (const [what, countries, path] of [
      ["null", null, at],
      ["a list", ["EG"], at],
      ["no mode", without("mode"), `${at}.mode`],
      ["no codes", without("codes"), `${at}.codes`],
      ["no unknown", without("unknown"), `${at}.unknown`],
      ["an unknown key", rule({ regions: ["gulf"] }), `${at}.regions`],
      ["a bad mode", rule({ mode: "all" }), `${at}.mode`],
      ["a bad unknown", rule({ unknown: true }), `${at}.unknown`],
      ["empty codes", rule({ codes: [] }), `${at}.codes`],
      ["codes that are not a list", rule({ codes: "SA" }), `${at}.codes`],
      ["a repeated code", rule({ codes: ["SA", "SA"] }), `${at}.codes`],
      ["101 codes", rule({ codes: assigned.slice(0, 101) }), `${at}.codes`],
      ["a lower-case code", rule({ codes: ["SA", "ae"] }), `${at}.codes`],
      ["a three-letter code", rule({ codes: ["SAU"] }), `${at}.codes`],
      ["the unassigned code XK", rule({ codes: ["XK"] }), `${at}.codes`],
      ["the unassigned code ZZ", rule({ codes: ["ZZ"] }), `${at}.codes`],
    ]) {
      test(`refuses: ${what}`, () => assert.deepEqual(pathsFor(countries), [path]));
    }
  });

  test("reports every problem at once, and refuses what is not a draft", () => {
    const paths = pathsAfter((c, d) => ((d.name = ""), (c.looks = []), (d.offer.plans = [])));
    assert.deepEqual(paths, ["name", "campaign.looks", "offer.plans"]);
    for (const draft of [null, undefined, "x", [], {}]) assert.ok(validateDraft(ID, draft, NOW).problems.length > 0);
  });

  test("leaves out keys the format does not define, and gives a missing priority its default", () => {
    const draft = donateDraft();
    delete draft.campaign.priority;
    Object.assign(draft.campaign, { id: "other", v: 9, test: ["0011223344556677"], note: "x" });
    draft.campaign.buttons[1].action.value = "ignored";
    const { campaign } = validateDraft("c_donate_2027", draft, NOW).value;
    assert.deepEqual(campaign, { ...payload.campaigns[1], priority: 50 });
  });

  test("open_url takes https addresses, but never the accounts site", () => {
    const pathsFor = (value) => pathsAfter((c) => (c.buttons[1].action = { type: "open_url", value }));
    for (const url of ["https://books.mantooq.com/a?b=c", "https://example.org/accounts.mantooq.com"]) {
      assert.deepEqual(pathsFor(url), [], url);
    }
    for (const url of [
      "https://accounts.mantooq.com/subscribe",
      "https://ACCOUNTS.Mantooq.com",
      "https://accounts.mantooq.com.:443/subscribe",
      "https://user@accounts.mantooq.com/",
      "https://accounts%2Emantooq.com/",
      "https://mantooq-accounts.web.app/subscribe",
      "https://mantooq-accounts.firebaseapp.com/subscribe",
      "http://example.org",
      "https:\\\\accounts.mantooq.com",
      "javascript:alert(1)",
      "https://",
      " https://example.org",
      "",
      null,
    ]) {
      assert.deepEqual(pathsFor(url), ["campaign.buttons.1.action.value"], String(url));
    }
  });

  test("open_route takes every listed screen", () => {
    for (const value of OPEN_ROUTE_ALLOW_LIST) {
      assert.deepEqual(pathsAfter((c) => (c.buttons[1].action = { type: "open_route", value })), []);
    }
  });

  test("refuses a malformed id and one reserved for test copies", () => {
    for (const id of ["abc", "C_ABCDEF", "x".repeat(49), "c_abcd1234_test"]) {
      assert.deepEqual(validateDraft(id, donateDraft(), NOW).problems.map((p) => p.path), ["id"], id);
    }
  });

  test("dates", () => {
    assert.equal(parseUtcDate("2027-01-10T23:59:59.500Z"), Date.UTC(2027, 0, 10, 23, 59, 59, 500));
    for (const bad of ["2027-01-10", "2027-01-10T24:00:00Z", "2027-13-01T00:00:00Z", 5, null]) assert.equal(parseUtcDate(bad), null);
  });
});

describe("compile", () => {
  const base = payload.campaigns[1];
  const campaign = (id, priority = 50, end = base.end) => ({ ...base, id, priority, end });

  test("orders by priority, then id, and leaves out what is not showing", () => {
    const value = compilePayload(
      [
        live(campaign("c_bbbb")),
        live(campaign("c_aaaa")),
        live(campaign("c_high", 90)),
        live(campaign("c_past", 99, "2026-12-24T12:00:00Z")),
        { ...live(campaign("c_paused")), status: "paused" },
        { ...live(campaign("c_ended")), status: "ended" },
      ],
      NOW
    );
    assert.deepEqual(value.campaigns.map((entry) => entry.id), ["c_high", "c_aaaa", "c_bbbb"]);
    assert.equal(compileValue([], NOW), '{"v":1,"campaigns":[]}');
  });

  test("country codes are sent in ascending order, and the published copy is left as it was", () => {
    const countries = { mode: "except", codes: ["SA", "AE", "KW"], unknown: "show" };
    const source = { ...campaign("c_aaaa"), audience: { sub: "any", countries } };
    const copies = [live(source), live({ ...source, id: "c_a_test" }, { isTest: true, testers: ["user-1"] })];
    for (const entry of compilePayload(copies, NOW).campaigns) {
      assert.deepEqual(entry.audience, { sub: "any", countries: { ...countries, codes: ["AE", "KW", "SA"] } });
    }
    assert.deepEqual(countries.codes, ["SA", "AE", "KW"]);
  });

  test("only a test copy carries hashes, never an account id", () => {
    // First 16 hex characters of sha256("user-1"), from shasum.
    assert.equal(testerHash("user-1"), "c6c289e49e9c05b2");
    const value = compileValue([live(campaign("c_a_test"), { isTest: true, testers: ["user-1"] }), live(campaign("c_aaaa"))], NOW);
    assert.ok(!value.includes("user-1"));
    const [test, plain] = JSON.parse(value).campaigns;
    assert.deepEqual(test.test, ["c6c289e49e9c05b2"]);
    assert.ok(!("test" in plain));
    // A test copy that lost its testers must not become public.
    assert.deepEqual(compilePayload([live(campaign("c_a_test"), { isTest: true })], NOW).campaigns[0].test, []);
  });

  test("limits: 20 campaigns and 100,000 characters", () => {
    const many = Array.from({ length: 21 }, (_, i) => live(campaign(`c_${1000 + i}`)));
    assert.equal(JSON.parse(compileValue(many.slice(1), NOW)).campaigns.length, 20);
    assert.throws(() => compileValue(many, NOW), PayloadTooLargeError);
    const image = (length) => live({ ...campaign("c_big1"), image: "x".repeat(length) });
    const overhead = compileValue([image(0)], NOW).length;
    assert.equal(compileValue([image(100_000 - overhead)], NOW).length, 100_000);
    assert.throws(() => compileValue([image(100_001 - overhead)], NOW), PayloadTooLargeError);
  });

  test("a test copy ends within a day and starts at once", () => {
    const copy = toTestCampaign({ ...base, start: "2027-06-01T00:00:00Z" }, NOW);
    assert.deepEqual(copy, { ...base, id: "c_donate_2027_test", end: "2026-12-25T12:00:00Z" });
    assert.equal(toTestCampaign({ ...base, end: "2026-12-24T18:00:00Z" }, NOW).end, "2026-12-24T18:00:00Z");
  });
});

describe("handler refusals before any read", () => {
  const untouched = () => assert.fail("must not be reached");
  const handler = (requireAdmin = async () => {}) =>
    createInAppCampaignsHandler({ db: untouched, remoteConfig: untouched, findUidByEmail: untouched, requireAdmin, now: () => NOW });
  const caller = (token = {}) => ({ auth: { uid: "u1", token } });

  test("callers without an account, and callers who are not admins", async () => {
    const request = { action: "sync" };
    await assert.rejects(handler()(request, {}), { code: "unauthenticated" });
    await assert.rejects(handler()(request, caller({ firebase: { sign_in_provider: "anonymous" } })), { code: "unauthenticated" });
    const { SubscriptionError } = require("../lib/services/subscriptions/errors");
    const refusing = handler(async () => {
      throw new SubscriptionError("forbidden", "missing-portal-role", "no");
    });
    await assert.rejects(refusing(request, caller()), (e) => e.code === "permission-denied" && e.details.code === "missing-portal-role");
  });

  test("malformed requests", async () => {
    const emails = Array.from({ length: 11 }, (_, i) => `t${i}@example.test`);
    for (const [request, code] of [
      [null, "invalid_request"],
      [{ action: "delete", id: "c_abcd" }, "invalid_request"],
      [{ action: "pause" }, "invalid_request"],
      [{ action: "pause", id: "a/b/c" }, "invalid_request"],
      [{ action: "end", id: "c_abcd", revokeGrants: "yes" }, "invalid_request"],
      [{ action: "test", id: "c_abcd" }, "invalid_request"],
      [{ action: "test", id: "c_abcd", testers: [] }, "invalid_request"],
      [{ action: "test", id: "c_abcd", testers: [5] }, "invalid_request"],
      [{ action: "test", id: "c_abcd", testers: emails }, "too_many_testers"],
    ]) {
      await assert.rejects(handler()(request, caller()), (e) => e.code === "invalid-argument" && e.details.code === code, JSON.stringify(request));
    }
  });

  test("parsing: emails are normalised, revokeGrants belongs to end, sync ignores its id", () => {
    assert.deepEqual(parseInAppCampaignsRequest({ action: "test", id: "c_abcd", testers: [" A@x.test ", "a@x.test"] }).testers, ["a@x.test"]);
    assert.equal(parseInAppCampaignsRequest({ action: "end", id: "c_abcd", revokeGrants: true }).revokeGrants, true);
    assert.equal(parseInAppCampaignsRequest({ action: "pause", id: "c_abcd", revokeGrants: true }).revokeGrants, false);
    assert.equal(parseInAppCampaignsRequest({ action: "sync", id: "///" }).id, "");
  });
});
