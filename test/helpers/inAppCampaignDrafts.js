const payload = require("../fixtures/in_app_campaigns_payload.json");

/** A moment at which every campaign of the fixture payload is within its dates. */
const NOW = Date.parse("2026-12-24T12:00:00Z");

/** The portal draft that `campaign`, a payload campaign, would come from. */
function draftOf(campaign, overrides = {}) {
  const { id: _id, v: _v, test: _test, ...fields } = structuredClone(campaign);
  return { name: "حملة", campaign: { start: null, image: null, web_offer: null, ...fields }, offer: null, ...overrides };
}

const offerDraft = () =>
  draftOf(payload.campaigns[0], { offer: { percent_off: 40, plans: ["yearly"], deadline: "2027-12-31T23:59:59Z" } });
const donateDraft = () => draftOf(payload.campaigns[1]);

module.exports = { NOW, donateDraft, draftOf, offerDraft, payload };
