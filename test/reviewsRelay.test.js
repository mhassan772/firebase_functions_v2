const assert = require("node:assert/strict");
const test = require("node:test");
const { handleReviewsRelay, RELAY_MAX_BODY_BYTES } = require("../lib/handlers/reviewsRelayHandler");

const BASE = "https://reviews.example.test";

function headerReader(headers) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return (name) => lower[name.toLowerCase()];
}

function relay({ method = "GET", url = "/v1/summary", headers = {}, body, answer, timeoutMs } = {}) {
  const calls = [];
  const fetch = async (target, init) => {
    calls.push({ target, init });
    if (answer instanceof Error) throw answer;
    if (typeof answer === "function") return answer(init);
    return answer ?? new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
  };
  const request = { method, url, header: headerReader(headers), rawBody: body };
  return handleReviewsRelay(request, { fetch, baseUrl: BASE, timeoutMs }).then((result) => ({ result, calls }));
}

function errorCode(result) {
  return JSON.parse(result.body.toString()).error.code;
}

test("forwards a /v1/ path with its query to the Worker", async () => {
  const { result, calls } = await relay({ url: "/v1/items/abc?type=book&sort=top" });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, `${BASE}/v1/items/abc?type=book&sort=top`);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.body, undefined);
});

test("a path that still carries the function's name is forwarded without it", async () => {
  const { calls } = await relay({ url: "/reviewsRelay/v1/me" });
  assert.equal(calls[0].target, `${BASE}/v1/me`);
});

test("refuses every path outside /v1/, and traversal tricks, with the Worker's 404 shape", async () => {
  const denied = [
    "/",
    "",
    "/v1",
    "/admin/queue",
    "/service/users/abc",
    "/v2/summary",
    "/V1/summary",
    "/v1/../admin/queue",
    "/v1/..%2fadmin/queue",
    "/v1/%2e%2e/admin/queue",
    "/v1/%2E%2E/admin/queue",
    "/v1/%2F/admin",
    "/v1//admin/queue",
    "/v1/\\..\\admin",
    "/v1/%5c../admin",
    "/v1/./summary",
    "/v1/items/a b",
    "/v1/items/a\tb",
    "/reviewsRelay/admin/queue",
    "//reviews.evil.test/v1/summary",
  ];
  for (const url of denied) {
    const { result, calls } = await relay({ url });
    assert.equal(result.status, 404, url);
    assert.equal(errorCode(result), "not_found", url);
    assert.equal(result.headers["content-type"], "application/json");
    assert.equal(calls.length, 0, url);
  }
});

test("passes GET, PUT, POST and DELETE and refuses other methods with 405", async () => {
  for (const method of ["GET", "PUT", "POST", "DELETE"]) {
    const { calls } = await relay({ method, url: "/v1/reviews/abc" });
    assert.equal(calls[0].init.method, method);
  }
  for (const method of ["HEAD", "OPTIONS", "PATCH", "TRACE", "CONNECT"]) {
    const { result, calls } = await relay({ method, url: "/v1/reviews/abc" });
    assert.equal(result.status, 405, method);
    assert.equal(errorCode(result), "method_not_allowed");
    assert.equal(calls.length, 0);
  }
});

test("forwards only Authorization, X-Firebase-AppCheck and Content-Type", async () => {
  const { calls } = await relay({
    method: "PUT",
    url: "/v1/reviews/abc",
    headers: {
      Authorization: "Bearer token",
      "X-Firebase-AppCheck": "check",
      "Content-Type": "application/json",
      Cookie: "a=b",
      "X-Forwarded-For": "1.2.3.4",
      "X-Service-Key": "guess",
      Host: "evil.test",
    },
    body: Buffer.from("{}"),
  });
  assert.deepEqual(calls[0].init.headers, {
    authorization: "Bearer token",
    "x-firebase-appcheck": "check",
    "content-type": "application/json",
  });
});

test("forwards the body bytes as received, up to 16 KiB", async () => {
  const bytes = Buffer.from('{"rating":5,"comment":"جيد"}');
  const { calls } = await relay({ method: "PUT", url: "/v1/reviews/abc", body: bytes });
  assert.deepEqual(Buffer.from(calls[0].init.body), bytes);

  const atLimit = Buffer.alloc(RELAY_MAX_BODY_BYTES, 0x61);
  assert.equal((await relay({ method: "POST", url: "/v1/flags", body: atLimit })).calls.length, 1);

  const over = Buffer.alloc(RELAY_MAX_BODY_BYTES + 1, 0x61);
  const { result, calls: none } = await relay({ method: "POST", url: "/v1/flags", body: over });
  assert.equal(result.status, 413);
  assert.equal(errorCode(result), "payload_too_large");
  assert.equal(none.length, 0);
});

test("returns the Worker's status, Content-Type, Cache-Control and body, and nothing else", async () => {
  const body = '{"error":{"code":"daily_limit","message":"x"},"switches":{}}';
  const { result } = await relay({
    method: "PUT",
    url: "/v1/votes/abc/r1",
    answer: new Response(body, {
      status: 429,
      headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": "a=b", "x-other": "1" },
    }),
  });
  assert.equal(result.status, 429);
  assert.deepEqual(result.headers, { "content-type": "application/json", "cache-control": "no-store" });
  assert.equal(result.body.toString(), body);

  const summary = await relay({
    answer: new Response(Buffer.from("{}"), { status: 200, headers: { "cache-control": "public, max-age=300" } }),
  });
  assert.deepEqual(summary.result.headers, { "cache-control": "public, max-age=300" }, "no Content-Type is invented");
});

test("a network failure or a timeout answers 503 upstream_unavailable", async () => {
  const failed = await relay({ answer: new TypeError("fetch failed") });
  assert.equal(failed.result.status, 503);
  assert.equal(errorCode(failed.result), "upstream_unavailable");

  const hanging = (init) =>
    new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const timedOut = await relay({ answer: hanging, timeoutMs: 10 });
  assert.equal(timedOut.result.status, 503);
  assert.equal(errorCode(timedOut.result), "upstream_unavailable");
});
