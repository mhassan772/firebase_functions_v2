// The live Remote Config gateway through the real Admin SDK, against a local HTTP server that
// answers like Remote Config's REST API: etags, validate_only and VERSION_MISMATCH.
const assert = require("node:assert/strict");
const http = require("node:http");
const { after, before, beforeEach, test } = require("node:test");

let admin;
let app;
let campaigns;
let server;
let state;

const TEMPLATE = {
  conditions: [{ name: "beta", expression: "app.id == 'x'", tagColor: "BLUE" }],
  parameters: {
    kill_switch: { defaultValue: { value: '{"a":true}' }, valueType: "JSON" },
    rollout: { defaultValue: { rolloutValue: { rolloutId: "r1", value: "on", percent: 5 } }, valueType: "STRING" },
    in_app_campaigns: {
      defaultValue: { value: "old" },
      conditionalValues: { beta: { value: "beta-only" } },
      description: "kept",
      valueType: "STRING",
    },
  },
  parameterGroups: { app: { description: "g", parameters: { other: { defaultValue: { useInAppDefault: true } } } } },
};

before(async () => {
  server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const reply = (status, data, etag = `etag-${state.version}`) => {
        response.writeHead(status, { "content-type": "application/json", etag });
        response.end(JSON.stringify(data));
      };
      const versioned = (template) => ({ ...template, version: { versionNumber: String(state.version), updateTime: "2026-12-24T00:00:00Z" } });
      if (request.method === "GET") return reply(200, versioned(state.template));
      const validateOnly = request.url.endsWith("?validate_only=true");
      state.puts.push({ validateOnly, ifMatch: request.headers["if-match"], body: JSON.parse(body) });
      if (state.failWith) return reply(state.failWith.code, { error: state.failWith });
      if (!validateOnly && state.conflicts > 0) {
        // Someone else publishes between this gateway's read and its publish.
        state.conflicts -= 1;
        state.version += 1;
      }
      if (request.headers["if-match"] !== `etag-${state.version}`) {
        return reply(412, { error: { code: 412, status: "FAILED_PRECONDITION", message: "[VERSION_MISMATCH]: outdated" } });
      }
      const { version: _version, ...template } = JSON.parse(body);
      if (validateOnly) return reply(200, template, `${request.headers["if-match"]}-0`);
      state.template = template;
      state.version += 1;
      return reply(200, versioned(template));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  // The SDK reads this once, when it is loaded.
  process.env.FIREBASE_REMOTE_CONFIG_URL_BASE = `http://127.0.0.1:${server.address().port}`;
  admin = require("firebase-admin");
  app = admin.initializeApp(
    { projectId: "demo-mantooq", credential: { getAccessToken: async () => ({ access_token: "local", expires_in: 3600 }) } },
    "remote-config-test"
  );
  campaigns = require("../lib/services/inAppCampaigns");
});

after(async () => {
  await app?.delete();
  server.close();
});

beforeEach(() => {
  state = { version: 7, template: structuredClone(TEMPLATE), puts: [], conflicts: 0, failWith: null };
});

const waits = [];
const gateway = () => new campaigns.LiveRemoteConfigGateway(() => app.remoteConfig(), async (ms) => void waits.push(ms));

test("changes one default value, validates first, and publishes with the etag it read", async () => {
  const result = await gateway().publish({ buildValue: async () => "new", description: "In-app campaigns: publish c_x" });
  assert.deepEqual(result, { version: "8" });
  const expected = structuredClone(TEMPLATE);
  expected.parameters.in_app_campaigns.defaultValue.value = "new";
  assert.deepEqual(state.template, expected);
  assert.deepEqual(state.puts.map(({ validateOnly, ifMatch }) => [validateOnly, ifMatch]), [[true, "etag-7"], [false, "etag-7"]]);
  assert.deepEqual(state.puts[1].body.version, { description: "In-app campaigns: publish c_x" });
});

test("creates the parameter when missing, and finds it inside a group", async () => {
  delete state.template.parameters.in_app_campaigns;
  await gateway().publish({ buildValue: async () => "{}", description: "x" });
  const { in_app_campaigns: created, ...others } = state.template.parameters;
  assert.equal(created.defaultValue.value, "{}");
  const { in_app_campaigns: _old, ...before } = TEMPLATE.parameters;
  assert.deepEqual(others, before);

  delete state.template.parameters.in_app_campaigns;
  state.template.parameterGroups.app.parameters.in_app_campaigns = { defaultValue: { value: "old" } };
  await gateway().publish({ buildValue: async () => "grouped", description: "x" });
  assert.ok(!("in_app_campaigns" in state.template.parameters));
  assert.equal(state.template.parameterGroups.app.parameters.in_app_campaigns.defaultValue.value, "grouped");
});

test("retries a conflict three times, building the value again each time", async () => {
  state.conflicts = 3;
  let built = 0;
  const buildValue = async () => `value-${(built += 1)}`;
  assert.deepEqual(await gateway().publish({ buildValue, description: "x" }), { version: "11" });
  assert.equal(state.template.parameters.in_app_campaigns.defaultValue.value, "value-4");

  state.conflicts = 4;
  await assert.rejects(gateway().publish({ buildValue, description: "x" }), /VERSION_MISMATCH/);
  assert.equal(built, 8);
});

test("a refused template is not retried and publishes nothing", async () => {
  state.failWith = { code: 403, status: "PERMISSION_DENIED", message: "no permission" };
  await assert.rejects(gateway().publish({ buildValue: async () => "new", description: "x" }), /no permission/);
  assert.equal(state.puts.length, 1);
  assert.deepEqual(state.template, TEMPLATE);
});

test("refuses a template that differs in anything else", () => {
  const { assertOnlyCampaignsChanged, withCampaignsValue } = campaigns;
  const current = { ...structuredClone(TEMPLATE), etag: "e" };
  const next = withCampaignsValue(current, "new");
  assertOnlyCampaignsChanged(current, next);
  assert.equal(current.parameters.in_app_campaigns.defaultValue.value, "old");
  for (const spoil of [
    (t) => (t.parameters.kill_switch.defaultValue.value = "{}"),
    (t) => delete t.parameters.rollout,
    (t) => (t.parameters.in_app_campaigns.conditionalValues.beta.value = "new"),
    (t) => t.conditions.pop(),
    (t) => delete t.parameterGroups.app,
    (t) => (t.etag = "*"),
  ]) {
    const spoiled = structuredClone(next);
    spoil(spoiled);
    assert.throws(() => assertOnlyCampaignsChanged(current, spoiled), /Refused to publish/, String(spoil));
  }
});
