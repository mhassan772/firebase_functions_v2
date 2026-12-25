// adminInAppCampaigns against the Firestore and Auth emulators, with a stand-in for Remote
// Config that can be told to fail. Run with `npm run test:integration`.
const assert = require("node:assert/strict");
const { before, beforeEach, describe, test } = require("node:test");

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "FIRESTORE_EMULATOR_HOST must point at the emulator");
assert.ok(process.env.FIREBASE_AUTH_EMULATOR_HOST, "FIREBASE_AUTH_EMULATOR_HOST must point at the emulator");

const { Timestamp } = require("firebase-admin/firestore");
const { admin } = require("../../lib/config/admin");
const { createInAppCampaignsHandler, handleAdminInAppCampaigns } = require("../../lib/handlers/inAppCampaignsHandler");
const { EmulatorRemoteConfigGateway, addCampaignStats, readPublishedCampaign, testerHash } = require("../../lib/services/inAppCampaigns");
const { requirePortalRole } = require("../../lib/utils/adminRole");
const { NOW, donateDraft, draftOf, offerDraft, payload } = require("../helpers/inAppCampaignDrafts");

const OFFER = "c_8f3k2m1q";
const DONATE = "c_donate_2027";
const GULF = "c_gulf_2027";
const db = () => admin.firestore();
const refusedWith = (status, code) => (error) => error.code === status && error.details?.code === code;

/** Remote Config as the handler sees it; `failure` makes the next publishes fail with that message. */
class FakeRemoteConfig {
  value = null;
  version = 100;
  failure = null;
  descriptions = [];
  beforePublish = null;

  async publish({ buildValue, description }) {
    const value = await buildValue();
    await this.beforePublish?.();
    if (this.failure) throw new Error(this.failure);
    this.value = value;
    this.version += 1;
    this.descriptions.push(description);
    return { version: String(this.version) };
  }

  get campaigns() {
    return JSON.parse(this.value).campaigns;
  }
}

let remote;
let now;
let call;

const setDraft = (id, draft) => db().doc(`inapp_campaign_drafts/${id}`).set(draft);
const published = (id) => readPublishedCampaign(db(), id);
const publishedCount = async () => (await db().collection("inapp_campaigns").get()).size;

before(async () => {
  for (const [uid, email] of [["tester-1", "tester1@example.test"], ["tester-2", "tester2@example.test"]]) {
    await admin.auth().createUser({ uid, email }).catch(() => {});
  }
});

beforeEach(async () => {
  const response = await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-mantooq/databases/(default)/documents`,
    { method: "DELETE" }
  );
  assert.ok(response.ok, `clearing Firestore failed: ${response.status}`);
  await db().doc("users_adminv2/admin-1").set({ role: "admin", active: true });
  await db().doc("users_adminv2/content-1").set({ roles: ["content-manager"], active: true });
  await setDraft(OFFER, offerDraft());
  await setDraft(DONATE, donateDraft());
  const gulf = draftOf(payload.campaigns[2]);
  gulf.campaign.audience.countries.codes.reverse(); // Phones get them in ascending order all the same.
  await setDraft(GULF, gulf);

  remote = new FakeRemoteConfig();
  now = NOW;
  const handler = createInAppCampaignsHandler({
    db,
    remoteConfig: () => remote,
    requireAdmin: async (uid) => void (await requirePortalRole(uid, "admin")),
    findUidByEmail: async (email) => admin.auth().getUserByEmail(email).then((user) => user.uid, () => null),
    now: () => now,
  });
  call = (data, uid = "admin-1") => handler(data, { auth: { uid, token: { email: `${uid}@example.test` } } });
});

describe("publish", () => {
  test("writes the published copy and delivers exactly the canonical payload", async () => {
    await call({ action: "publish", id: DONATE });
    await call({ action: "publish", id: GULF });
    const reply = await call({ action: "publish", id: OFFER });
    const delivery = { state: "delivered", rcVersion: "103", at: NOW, error: null };
    assert.deepEqual(reply, { ok: true, campaign: { id: OFFER, status: "live", rev: 1, isTest: false, delivery }, delivery });
    assert.deepEqual(JSON.parse(remote.value), payload);
    assert.equal(remote.descriptions[2], `In-app campaigns: publish ${OFFER} by admin-1@example.test`);

    const { publishedAt, offer, delivery: stored, ...copy } = await published(OFFER);
    assert.deepEqual(copy, {
      name: "حملة",
      status: "live",
      isTest: false,
      sourceId: OFFER,
      rev: 1,
      campaign: payload.campaigns[0],
      grantsRevoked: false,
      publishedBy: { uid: "admin-1", email: "admin-1@example.test" },
      stats: { taps: 0, grants: 0, purchases: 0, revenueCents: 0 },
    });
    assert.equal(publishedAt.toMillis(), NOW);
    assert.deepEqual([offer.percentOff, offer.plans, offer.deadline.toDate().toISOString()], [40, ["yearly"], "2027-12-31T23:59:59.000Z"]);
    assert.deepEqual([stored.state, stored.rcVersion, stored.at.toMillis(), stored.error], ["delivered", "103", NOW, null]);
  });

  test("a new revision keeps the counters and restarts a paused campaign", async () => {
    await call({ action: "publish", id: OFFER });
    await addCampaignStats(db(), OFFER, { taps: 2, revenueCents: 2999 });
    await db().runTransaction(async (transaction) => addCampaignStats(db(), OFFER, { taps: 1 }, transaction));
    await call({ action: "pause", id: OFFER });
    const { campaign } = await call({ action: "publish", id: OFFER });
    assert.deepEqual([campaign.rev, campaign.status], [2, "live"]);
    assert.deepEqual((await published(OFFER)).stats, { taps: 3, grants: 0, purchases: 0, revenueCents: 2999 });
  });

  test("a failed delivery is a normal reply, and sync repairs it", async () => {
    remote.failure = "Remote Config is down";
    const reply = await call({ action: "publish", id: OFFER });
    assert.deepEqual(reply.campaign.delivery, { state: "failed", rcVersion: null, at: NOW, error: "Remote Config is down" });
    const copy = await published(OFFER);
    assert.deepEqual([copy.status, copy.delivery.state, copy.delivery.error], ["live", "failed", "Remote Config is down"]);
    assert.equal(remote.value, null);

    const stillDown = await call({ action: "sync", id: OFFER });
    assert.equal(stillDown.delivery.state, "failed");

    remote.failure = null;
    const repaired = await call({ action: "sync", id: OFFER });
    assert.deepEqual([repaired.delivery.state, repaired.campaign.delivery.state, repaired.campaign.rev], ["delivered", "delivered", 1]);
    assert.deepEqual((await published(OFFER)).delivery.state, "delivered");
    assert.deepEqual(remote.campaigns.map((c) => c.id), [OFFER]);
  });

  test("a later publish of another campaign repairs a failed one too", async () => {
    remote.failure = "down";
    await call({ action: "publish", id: OFFER });
    remote.failure = null;
    await call({ action: "publish", id: DONATE });
    assert.equal((await published(OFFER)).delivery.state, "delivered");
    assert.equal(remote.campaigns.length, 2);
  });

  test("a delivery that a newer action overtook does not report for it", async () => {
    await call({ action: "publish", id: OFFER });
    // While a republish is on its way to Remote Config, the campaign is paused and that delivery fails.
    remote.beforePublish = async () => {
      remote.beforePublish = null;
      remote.failure = "down";
      await call({ action: "pause", id: OFFER });
      remote.failure = null;
    };
    await call({ action: "publish", id: OFFER });
    const copy = await published(OFFER);
    assert.deepEqual([copy.status, copy.delivery.state], ["paused", "failed"]);
  });

  test("two admins publishing at once both end up in the value", async () => {
    remote = new EmulatorRemoteConfigGateway(db);
    await call({ action: "publish", id: GULF });
    await Promise.all([call({ action: "publish", id: OFFER }), call({ action: "publish", id: DONATE })]);
    const value = (await db().doc(EmulatorRemoteConfigGateway.DOCUMENT).get()).get("value");
    assert.deepEqual(JSON.parse(value), payload);
    for (const id of [OFFER, DONATE]) assert.equal((await published(id)).delivery.state, "delivered");
  });

  test("an invalid draft is refused with its problems, and nothing is written", async () => {
    const draft = offerDraft();
    draft.campaign.audience.regions = ["EG"];
    await setDraft(OFFER, draft);
    await assert.rejects(call({ action: "publish", id: OFFER }), (error) => {
      assert.deepEqual(error.details, {
        code: "invalid_campaign",
        problems: [{ path: "campaign.audience.regions", message: "Unknown field." }],
      });
      return error.code === "invalid-argument";
    });
    await assert.rejects(call({ action: "publish", id: "c_missing1" }), refusedWith("not-found", "not_found"));
    assert.equal(await publishedCount(), 0);
    assert.equal(remote.value, null);
  });

  test("draft_changed when the draft is not the one the admin confirmed, and nothing is written", async () => {
    const updatedAt = NOW - 1234;
    const stamped = (ms) => ({ ...offerDraft(), updatedAt: Timestamp.fromMillis(ms) });
    const requests = (expectedDraftUpdatedAt) => [
      { action: "publish", id: OFFER, expectedDraftUpdatedAt },
      { action: "test", id: OFFER, testers: ["tester1@example.test"], expectedDraftUpdatedAt },
    ];
    // A later save, an earlier one, and a draft with no time at all.
    for (const draft of [stamped(updatedAt + 1), stamped(updatedAt - 1), offerDraft()]) {
      await setDraft(OFFER, draft);
      for (const request of requests(updatedAt)) {
        await assert.rejects(call(request), refusedWith("failed-precondition", "draft_changed"), request.action);
      }
    }
    assert.equal(await publishedCount(), 0);
    assert.equal(remote.value, null);

    await setDraft(OFFER, stamped(updatedAt));
    for (const request of [...requests(updatedAt), ...requests(null), ...requests(undefined)]) assert.equal((await call(request)).ok, true);
    for (const request of [...requests("1"), ...requests(1.5)]) {
      await assert.rejects(call(request), refusedWith("invalid-argument", "invalid_request"));
    }
  });

  test("payload_too_large writes nothing, for publish, test and resume", async () => {
    await call({ action: "publish", id: DONATE });
    const copy = (await db().doc(`inapp_campaigns/${DONATE}`).get()).data();
    const extra = async (i, status = "live") => {
      const id = `c_extra_${i}`;
      await db().doc(`inapp_campaigns/${id}`).set({ ...copy, status, campaign: { ...copy.campaign, id } });
      return id;
    };
    for (let i = 0; i < 19; i += 1) await extra(i);
    const pausedId = await extra(99, "paused");
    const valueBefore = remote.value;

    for (const request of [
      { action: "publish", id: OFFER },
      { action: "test", id: OFFER, testers: ["tester1@example.test"] },
      { action: "resume", id: pausedId },
    ]) {
      await assert.rejects(call(request), refusedWith("failed-precondition", "payload_too_large"), request.action);
    }
    assert.equal(await published(OFFER), null);
    assert.equal(await published(`${OFFER}_test`), null);
    assert.equal((await published(pausedId)).status, "paused");
    assert.equal(remote.value, valueBefore);

    // A campaign already in the value may be published again, and a stop always works.
    assert.equal((await call({ action: "publish", id: DONATE })).campaign.rev, 2);
    assert.equal((await call({ action: "pause", id: DONATE })).campaign.status, "paused");
    assert.equal((await call({ action: "publish", id: OFFER })).campaign.rev, 1);
  });
});

describe("test", () => {
  test("writes its own copy for the testers and leaves the live one untouched", async () => {
    await call({ action: "publish", id: OFFER });
    const liveBefore = await published(OFFER);
    const draft = offerDraft();
    draft.campaign.text.ar.title = "عنوان جديد";
    draft.campaign.start = "2027-06-01T00:00:00Z";
    await setDraft(OFFER, draft);

    const testers = ["Tester1@example.test", "tester2@example.test"];
    const { campaign } = await call({ action: "test", id: OFFER, testers });
    assert.deepEqual([campaign.id, campaign.isTest, campaign.rev, campaign.delivery.state], [`${OFFER}_test`, true, 1, "delivered"]);
    assert.deepEqual(await published(OFFER), liveBefore);

    const copy = await published(`${OFFER}_test`);
    assert.deepEqual([copy.isTest, copy.sourceId, copy.testers], [true, OFFER, ["tester-1", "tester-2"]]);
    assert.ok(!("test" in copy.campaign));
    const sent = remote.campaigns.find((c) => c.id === `${OFFER}_test`);
    assert.deepEqual(sent.test, [testerHash("tester-1"), testerHash("tester-2")]);
    assert.deepEqual([sent.text.ar.title, sent.start, sent.end], ["عنوان جديد", undefined, "2026-12-25T12:00:00Z"]);
    assert.deepEqual(remote.campaigns.find((c) => c.id === OFFER), payload.campaigns[0]);

    now += 25 * 60 * 60 * 1000;
    await call({ action: "sync" });
    assert.deepEqual(remote.campaigns.map((c) => c.id), [OFFER]);
  });

  test("a new test deletes every grant of its earlier copy, used or not, and no other", async () => {
    const grants = db().collection("web_offer_grants");
    const left = async () => (await grants.get()).docs.map((doc) => doc.id).sort();
    const seed = async () => {
      await grants.doc(`${OFFER}_test_tester-1`).set({ uid: "tester-1", campaignId: `${OFFER}_test`, usedAt: null });
      await grants.doc(`${OFFER}_test_tester-2`).set({ uid: "tester-2", campaignId: `${OFFER}_test`, usedAt: Timestamp.now() });
      await grants.doc(`${OFFER}_tester-1`).set({ uid: "tester-1", campaignId: OFFER, usedAt: null });
    };
    await seed();
    const all = await left();
    await call({ action: "publish", id: OFFER });
    await assert.rejects(call({ action: "test", id: OFFER, testers: ["nobody@example.test"] }), refusedWith("not-found", "tester_not_found"));
    assert.deepEqual(await left(), all, "neither a publish nor a refused test touches them");
    await call({ action: "test", id: OFFER, testers: ["tester1@example.test"] });
    assert.deepEqual(await left(), [`${OFFER}_tester-1`]);
  });

  test("refuses an unknown tester and an id too long for its copy, writing nothing", async () => {
    await assert.rejects(call({ action: "test", id: OFFER, testers: ["tester1@example.test", "nobody@example.test"] }), (error) => {
      assert.deepEqual(error.details, { code: "tester_not_found", email: "nobody@example.test" });
      return true;
    });
    const long = "c".repeat(44);
    await setDraft(long, donateDraft());
    await assert.rejects(call({ action: "test", id: long, testers: ["tester1@example.test"] }), refusedWith("invalid-argument", "invalid_campaign"));
    assert.equal(await publishedCount(), 0);
  });
});

describe("pause, resume and end", () => {
  test("work with an invalid or missing draft", async () => {
    await call({ action: "publish", id: OFFER });
    await setDraft(OFFER, { name: "", campaign: null });
    assert.equal((await call({ action: "pause", id: OFFER })).campaign.status, "paused");
    assert.deepEqual(remote.campaigns, []);
    await db().doc(`inapp_campaign_drafts/${OFFER}`).delete();
    assert.equal((await call({ action: "resume", id: OFFER })).campaign.status, "live");
    assert.deepEqual(remote.campaigns, [payload.campaigns[0]]);
    const ended = await call({ action: "end", id: OFFER });
    assert.deepEqual([ended.campaign.status, ended.campaign.rev], ["ended", 1]);
    assert.deepEqual(remote.campaigns, []);
    assert.equal((await published(OFFER)).grantsRevoked, false);
  });

  test("a stop holds on the server even when its delivery fails", async () => {
    await call({ action: "publish", id: OFFER });
    remote.failure = "down";
    const { campaign } = await call({ action: "pause", id: OFFER });
    assert.deepEqual([campaign.status, campaign.delivery.state], ["paused", "failed"]);
    const copy = await published(OFFER);
    // The version phones still have stays on record.
    assert.deepEqual([copy.status, copy.delivery.state, copy.delivery.rcVersion], ["paused", "failed", "101"]);
  });

  test("an ended campaign cannot be paused or resumed, but its grants can still be revoked", async () => {
    await call({ action: "publish", id: OFFER });
    await call({ action: "end", id: OFFER });
    for (const action of ["pause", "resume"]) {
      await assert.rejects(call({ action, id: OFFER }), refusedWith("failed-precondition", "invalid_status"));
    }
    await call({ action: "end", id: OFFER, revokeGrants: true });
    assert.equal((await published(OFFER)).grantsRevoked, true);
    await call({ action: "end", id: OFFER });
    assert.equal((await published(OFFER)).grantsRevoked, true);

    // Publishing the offer again must not bring the revoked discounts back.
    await assert.rejects(call({ action: "publish", id: OFFER }), refusedWith("invalid-argument", "invalid_campaign"));
    assert.equal((await published(OFFER)).status, "ended");
  });

  test("refuse a campaign that was never published", async () => {
    for (const action of ["pause", "resume", "end"]) {
      await assert.rejects(call({ action, id: OFFER }), refusedWith("not-found", "not_found"));
    }
  });
});

test("sync without a campaign answers with the delivery alone", async () => {
  const reply = await call({ action: "sync" });
  assert.deepEqual([reply.ok, reply.campaign, reply.delivery.state], [true, null, "delivered"]);
  assert.equal(remote.value, '{"v":1,"campaigns":[]}');
});

test("a caller who is not a portal admin is refused every action", async () => {
  for (const uid of ["content-1", "tester-1"]) {
    for (const action of ["publish", "test", "pause", "resume", "end", "sync"]) {
      await assert.rejects(call({ action, id: OFFER }, uid), refusedWith("permission-denied", "missing-portal-role"));
    }
  }
  await assert.rejects(handleAdminInAppCampaigns({ action: "sync" }, { auth: { uid: "content-1", token: {} } }), refusedWith("permission-denied", "missing-portal-role"));
  assert.equal(await publishedCount(), 0);
  assert.equal(remote.value, null);
});

test("the emulator gateway keeps the value and a counter in Firestore", async () => {
  const gateway = new EmulatorRemoteConfigGateway(db);
  assert.deepEqual(await gateway.publish({ buildValue: async () => "a", description: "first" }), { version: "1" });
  assert.deepEqual(await gateway.publish({ buildValue: async () => "b", description: "second" }), { version: "2" });
  assert.deepEqual((await db().doc("emulator_remote_config/in_app_campaigns").get()).data(), { value: "b", counter: 2, description: "second" });
});
