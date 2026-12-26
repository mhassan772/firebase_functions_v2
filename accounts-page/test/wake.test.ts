import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { callableUrl, dueTargets, firstTargets, STRIPE_JS_URL, WAKE_AGAIN_AFTER_MS, type WakeTarget } from "../src/billing/wake";

describe("callableUrl", () => {
  it("is the deployed function's address", () => {
    expect(callableUrl("demo-project", "getWebPlans")).toBe("https://europe-west2-demo-project.cloudfunctions.net/getWebPlans");
  });

  it("is the emulator's address when one is given", () => {
    expect(callableUrl("demo-mantooq", "getWebPlans", "http://127.0.0.1:5004/")).toBe("http://127.0.0.1:5004/demo-mantooq/europe-west2/getWebPlans");
  });
});

describe("dueTargets", () => {
  it("keeps a target never woken and one woken long ago, each once", () => {
    const sentAt = new Map<WakeTarget, number>([
      ["getWebPlans", 1000],
      ["getWebSubscription", 1000 + WAKE_AGAIN_AFTER_MS],
    ]);
    const now = 1000 + WAKE_AGAIN_AFTER_MS;
    expect(dueTargets(["getWebPlans", "getWebSubscription", "startWebPurchase", "startWebPurchase"], sentAt, now)).toEqual(["getWebPlans", "startWebPurchase"]);
  });
});

describe("firstTargets", () => {
  it("adds the exchange only when the address carries a code", () => {
    expect(firstTargets("#h=abc_DEF-123")).toEqual(["exchangeWebHandoff", "getWebSubscription", "getWebPlans"]);
    expect(firstTargets("")).toEqual(["getWebSubscription", "getWebPlans"]);
    // Not a code: the page answers it as expired without asking the server.
    expect(firstTargets("#h=not a code")).toEqual(["getWebSubscription", "getWebPlans"]);
  });
});

describe("STRIPE_JS_URL", () => {
  it("is the script the installed @stripe/stripe-js adds", () => {
    // The package's `pure` entry only re-exports this file, which holds the address.
    const source = readFileSync(createRequire(import.meta.url).resolve("@stripe/stripe-js/dist/pure.js"), "utf8");
    const train = /RELEASE_TRAIN = '([a-z0-9]+)'/.exec(source)?.[1];
    expect(train).toBeTruthy();
    expect(STRIPE_JS_URL).toBe(`https://js.stripe.com/${train}/stripe.js`);
  });
});

describe("wake", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(0);
    fetchMock = vi.fn(async (url: string) => {
      if (url === "/__/firebase/init.json") return { ok: true, json: async () => ({ projectId: "demo-project" }) };
      return { ok: true };
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function wakeCalls(): string[] {
    return fetchMock.mock.calls.map(([url]) => url as string).filter((url) => url !== "/__/firebase/init.json");
  }

  it("posts a wake-up to each target, reads the config once, and does not repeat within the window", async () => {
    const { wake } = await import("../src/billing/wake");
    wake(["getWebSubscription", "getWebPlans"]);
    wake(["getWebPlans", "startWebPurchase"]);
    await vi.runAllTimersAsync();
    expect(wakeCalls().sort()).toEqual([
      "https://europe-west2-demo-project.cloudfunctions.net/getWebPlans",
      "https://europe-west2-demo-project.cloudfunctions.net/getWebSubscription",
      "https://europe-west2-demo-project.cloudfunctions.net/startWebPurchase",
    ]);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/__/firebase/init.json")).toHaveLength(1);
    const [, request] = fetchMock.mock.calls.find(([url]) => (url as string).endsWith("/getWebPlans"))!;
    expect(request).toEqual({ method: "POST", headers: { "Content-Type": "application/json" }, body: '{"data":{"wake":true}}' });

    vi.setSystemTime(WAKE_AGAIN_AFTER_MS);
    wake(["getWebPlans"]);
    await vi.runAllTimersAsync();
    expect(wakeCalls().filter((url) => url.endsWith("/getWebPlans"))).toHaveLength(2);
  });

  it("swallows a failed wake-up and a failed config read", async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error("offline");
    });
    const { wake } = await import("../src/billing/wake");
    expect(() => wake(["getWebPlans"])).not.toThrow();
    await vi.runAllTimersAsync();
  });
});
