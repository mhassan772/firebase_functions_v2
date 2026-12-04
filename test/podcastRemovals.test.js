const assert = require("node:assert/strict");
const test = require("node:test");
const {
  PODCAST_API_URL,
  VIEW_ROLE,
  createPodcastRemovalsHandler,
  parsePodcastRemovalsRequest,
} = require("../lib/handlers/podcastRemovalsHandler");

const CALLER = { auth: { uid: "portal-uid" } };

function harness({ roles = ["admin"], answers = {}, fetchError } = {}) {
  const calls = { roles: [], fetch: [] };
  const handler = createPodcastRemovalsHandler({
    requireRole: async (uid, role) => {
      calls.roles.push(role);
      if (!roles.includes("admin") && !roles.includes(role)) throw new Error("missing role");
    },
    adminToken: async () => "secret-token",
    fetch: async (url, init) => {
      calls.fetch.push({ url, method: init.method, token: init.headers["x-admin-token"] });
      if (fetchError) throw fetchError;
      const path = url.slice(PODCAST_API_URL.length);
      const answer = answers[path];
      if (answer === undefined) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(answer), { status: 200 });
    },
  });
  return { handler, calls };
}

test("parses the three actions and refuses anything else", () => {
  assert.deepEqual(parsePodcastRemovalsRequest({ action: "list" }), { action: "list" });
  assert.deepEqual(parsePodcastRemovalsRequest({ action: "feed", feedId: 77 }), { action: "feed", feedId: 77 });
  assert.deepEqual(parsePodcastRemovalsRequest({ action: "restore", feedId: 1 }), { action: "restore" });
  assert.throws(() => parsePodcastRemovalsRequest({ action: "delete" }), /action must be/);
  assert.throws(() => parsePodcastRemovalsRequest({ action: "feed", feedId: "77" }), /feedId/);
  assert.throws(() => parsePodcastRemovalsRequest({ action: "feed", feedId: -1 }), /feedId/);
  assert.throws(() => parsePodcastRemovalsRequest(null), /action must be/);
});

test("needs a signed-in caller", async () => {
  const { handler, calls } = harness();
  await assert.rejects(handler({ action: "list" }, {}), { code: "unauthenticated" });
  assert.equal(calls.fetch.length, 0);
});

test("lets a content manager look but not undo, and never calls the API for a refused caller", async () => {
  const { handler, calls } = harness({
    roles: [VIEW_ROLE],
    answers: {
      "/v1/admin/removed": { status: "true", feeds: [{ feedId: 77 }], hosts: [{ host: "a.example" }] },
      "/v1/admin/stats": { status: "true", removals: { mode: "on", removed: 3 } },
    },
  });
  assert.deepEqual(await handler({ action: "list" }, CALLER), {
    feeds: [{ feedId: 77 }],
    hosts: [{ host: "a.example" }],
    stats: { mode: "on", removed: 3 },
  });
  assert.ok(calls.fetch.every((call) => call.token === "secret-token" && call.method === "GET"));

  const before = calls.fetch.length;
  await assert.rejects(handler({ action: "restore" }, CALLER), { code: "permission-denied" });
  assert.equal(calls.fetch.length, before);
  assert.deepEqual(calls.roles.at(-1), "admin");
});

test("forwards one show's list and the admin's undo", async () => {
  const { handler, calls } = harness({
    answers: {
      "/v1/admin/removed?feed=77": { status: "true", feedId: 77, episodes: [{ episodeId: 2 }] },
      "/v1/admin/removed/restore": { status: "true", mode: "off", feeds: 2, restored: 5 },
    },
  });
  assert.deepEqual(await handler({ action: "feed", feedId: 77 }, CALLER), { feedId: 77, episodes: [{ episodeId: 2 }] });
  assert.deepEqual(await handler({ action: "restore" }, CALLER), { mode: "off", feeds: 2, restored: 5 });
  assert.deepEqual(calls.fetch.at(-1), { url: `${PODCAST_API_URL}/v1/admin/removed/restore`, method: "POST", token: "secret-token" });
});

test("reports an API that fails or cannot be reached", async () => {
  const failing = harness({ answers: {} });
  await assert.rejects(failing.handler({ action: "feed", feedId: 1 }, CALLER), { code: "internal" });
  const down = harness({ fetchError: new Error("connect ECONNREFUSED") });
  await assert.rejects(down.handler({ action: "restore" }, CALLER), { code: "unavailable" });
});
