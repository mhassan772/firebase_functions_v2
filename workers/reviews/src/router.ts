import { readConfig } from "./config";
import { Ctx, Handler } from "./context";
import { readSettings, SAFE_SETTINGS, Settings, switchesOf } from "./db/settings";
import { Env } from "./env";
import * as admin from "./handlers/admin";
import { getMe, postTerms, putName, putOrDeleteBlock, putShowLevel } from "./handlers/me";
import { getItem, getLatest, getSummary } from "./handlers/reads";
import { deleteReview, putReview } from "./handlers/reviews";
import { deleteUser } from "./handlers/service";
import { postFlag, putOrDeleteVote } from "./handlers/votesFlags";
import { ApiError, corsHeaders, errorBody, json } from "./http";
import { logError, logEvent } from "./log";

type Area = "public" | "admin" | "service";

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

const SEGMENT = "([^/]+)";

function route(method: string, path: string, handler: Handler): Route {
  return { method, pattern: new RegExp(`^${path.replace(/\{\w+\}/g, SEGMENT)}$`), handler };
}

const ROUTES: Route[] = [
  route("GET", "/v1/summary", getSummary),
  route("GET", "/v1/items/{itemId}", getItem),
  route("GET", "/v1/latest", getLatest),
  route("GET", "/v1/me", getMe),
  route("PUT", "/v1/me/name", putName),
  route("POST", "/v1/me/terms", postTerms),
  route("PUT", "/v1/me/show-level", putShowLevel),
  route("PUT", "/v1/reviews/{itemId}", putReview),
  route("DELETE", "/v1/reviews/{itemId}", deleteReview),
  route("PUT", "/v1/votes/{itemId}/{reviewerId}", putOrDeleteVote),
  route("DELETE", "/v1/votes/{itemId}/{reviewerId}", putOrDeleteVote),
  route("POST", "/v1/flags", postFlag),
  route("PUT", "/v1/blocks/{reviewerId}", putOrDeleteBlock),
  route("DELETE", "/v1/blocks/{reviewerId}", putOrDeleteBlock),
  route("GET", "/admin/counts", admin.getCounts),
  route("GET", "/admin/queue", admin.getQueue),
  route("GET", "/admin/reviewers/{reviewerId}", admin.getReviewer),
  route("POST", "/admin/reviewers/{reviewerId}", admin.postReviewerAction),
  route("POST", "/admin/reviews/{itemId}/{reviewerId}", admin.postReviewAction),
  route("GET", "/admin/settings", admin.getSettings),
  route("PUT", "/admin/settings", admin.putSettings),
  route("GET", "/admin/words", admin.getWords),
  route("PUT", "/admin/words", admin.putWords),
  route("PUT", "/admin/items/{itemId}", admin.putItem),
  route("DELETE", "/service/users/{uid}", deleteUser),
];

function areaOf(pathname: string): Area | null {
  if (pathname.startsWith("/v1/")) return "public";
  if (pathname.startsWith("/admin/")) return "admin";
  if (pathname.startsWith("/service/")) return "service";
  return null;
}

/** Answers one request: finds the route, runs it, and shapes the answer for its area. */
export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const config = readConfig(env);
  const area = areaOf(url.pathname);
  const cors = area === "admin" || request.method === "OPTIONS" ? corsHeaders(request, config.adminOrigins) : {};
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  let settings: Settings = SAFE_SETTINGS;
  const finish = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    json(status, area === "public" ? { ...body, switches: switchesOf(settings) } : body, { ...headers, ...cors });

  try {
    if (area === "public") settings = await readSettings(env.DB);
    const matches = ROUTES.filter((candidate) => candidate.pattern.test(url.pathname));
    if (!area || matches.length === 0) throw new ApiError("not_found", "No such route.");
    const matched = matches.find((candidate) => candidate.method === request.method);
    if (!matched) throw new ApiError("method_not_allowed", `${request.method} is not supported here.`);
    const params = matched.pattern.exec(url.pathname)!.slice(1);
    const ctx: Ctx = { request, env, db: env.DB, url, config, now: Date.now(), params, settings };
    const reply = await matched.handler(ctx);
    return finish(reply.status ?? 200, reply.body, reply.headers);
  } catch (error) {
    if (error instanceof ApiError) {
      logEvent("request.refused", { method: request.method, area, code: error.code });
      return finish(error.status, errorBody(error));
    }
    logError("request.failed", { method: request.method, area, error: String(error).slice(0, 300) });
    return finish(500, errorBody(new ApiError("internal", "Unexpected error.")));
  }
}
