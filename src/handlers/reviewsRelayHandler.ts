import * as functions from "firebase-functions";

/** The Worker's own body limit, so the relay refuses what the Worker would refuse anyway. */
export const RELAY_MAX_BODY_BYTES = 16 * 1024;
export const RELAY_TIMEOUT_MS = 15_000;

const ALLOWED_METHODS = new Set(["GET", "PUT", "POST", "DELETE"]);
/** Request headers passed on; everything else the caller sent stays here. */
const FORWARDED_REQUEST_HEADERS = ["authorization", "x-firebase-appcheck", "content-type"] as const;
/** Response headers passed back. */
const FORWARDED_RESPONSE_HEADERS = ["content-type", "cache-control"] as const;
/** Anything that could climb out of `/v1/` once a server decodes or normalises the path. */
const UNSAFE_PATH = /\.\.|\/\/|%2e|%2f|%5c|\\/i;
/** Fixed segments of the public routes; any other segment is an id and is logged as `:id`. */
const ROUTE_WORDS = new Set([
  "v1",
  "summary",
  "items",
  "latest",
  "me",
  "reviews",
  "votes",
  "flags",
  "blocks",
  "name",
  "terms",
  "show-level",
]);

export interface RelayRequest {
  method: string;
  /** The request URL after the function's name, query included, as received (not decoded). */
  url: string;
  header(name: string): string | undefined;
  rawBody: Buffer | undefined;
}

export interface RelayResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface RelayDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** The Worker's origin, with no trailing slash. */
  baseUrl: string;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Forwards an app's reviews request to the Worker for networks that cannot reach Cloudflare.
 *
 * It adds nothing and checks nothing about the caller: the Worker verifies the token itself.
 * Only the public `/v1/` routes pass, so the relay can never become a way into the admin or
 * service routes.
 */
export async function handleReviewsRelay(req: RelayRequest, deps: RelayDeps): Promise<RelayResponse> {
  const now = deps.now ?? Date.now;
  const started = now();
  const method = req.method.toUpperCase();
  let route = "denied";
  const finish = (response: RelayResponse, extra: Record<string, unknown> = {}) => {
    functions.logger.info("reviews_relay", { method, route, status: response.status, durationMs: now() - started, ...extra });
    return response;
  };

  const queryAt = req.url.indexOf("?");
  const path = stripFunctionName(queryAt === -1 ? req.url : req.url.slice(0, queryAt));
  const query = queryAt === -1 ? "" : req.url.slice(queryAt);
  const target = targetUrl(deps.baseUrl, path, query);
  if (!target) return finish(relayError(404, "not_found", "No such route."));
  route = routeShape(path);

  if (!ALLOWED_METHODS.has(method)) return finish(relayError(405, "method_not_allowed", "Method not supported."));
  const body = req.rawBody ?? Buffer.alloc(0);
  if (body.length > RELAY_MAX_BODY_BYTES) return finish(relayError(413, "payload_too_large", "Body over 16 KiB."));

  const headers: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.header(name);
    if (value !== undefined) headers[name] = value;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? RELAY_TIMEOUT_MS);
  try {
    const upstream = await deps.fetch(target, {
      method,
      headers,
      body: method === "GET" || body.length === 0 ? undefined : new Uint8Array(body),
      redirect: "manual",
      signal: controller.signal,
    });
    const responseBody = Buffer.from(await upstream.arrayBuffer());
    const responseHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders[name] = value;
    }
    return finish({ status: upstream.status, headers: responseHeaders, body: responseBody });
  } catch (error) {
    const reason = controller.signal.aborted ? "timeout" : error instanceof Error ? error.name : typeof error;
    return finish(relayError(503, "upstream_unavailable", "The reviews service could not be reached."), { reason });
  } finally {
    clearTimeout(timer);
  }
}

/** Some hosts pass the whole path; the Worker's path is what follows the function's name. */
function stripFunctionName(path: string): string {
  const prefix = "/reviewsRelay";
  if (path === prefix) return "/";
  return path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : path;
}

/** The Worker URL for `path`, or undefined when the path is not a plain public route. */
function targetUrl(baseUrl: string, path: string, query: string): string | undefined {
  if (!path.startsWith("/v1/") || UNSAFE_PATH.test(path)) return undefined;
  if (/[\u0000- \u007f#?]/.test(path)) return undefined;
  let url: URL;
  try {
    url = new URL(`${baseUrl}${path}${query}`);
  } catch {
    return undefined;
  }
  // A path the URL parser rewrote (a `.` segment, say) is not forwarded as something else.
  if (url.origin !== new URL(baseUrl).origin || url.pathname !== path) return undefined;
  return url.toString();
}

/** The path with its ids replaced, for logs: `/v1/items/:id`. */
function routeShape(path: string): string {
  return path
    .split("/")
    .map((segment) => (segment === "" || ROUTE_WORDS.has(segment) ? segment : ":id"))
    .join("/");
}

function relayError(status: number, code: string, message: string): RelayResponse {
  return {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: Buffer.from(JSON.stringify({ error: { code, message } })),
  };
}
