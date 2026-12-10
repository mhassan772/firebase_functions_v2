import { Config } from "./config";
import { Settings } from "./db/settings";
import { Env } from "./env";

/** What every route handler gets. */
export interface Ctx {
  request: Request;
  env: Env;
  db: D1Database;
  url: URL;
  config: Config;
  now: number;
  /** Decoded path parameters, in order. */
  params: string[];
  /** The server switches, read at the start of every public request. */
  settings: Settings;
}

/** A handler's answer; the router adds `switches` on public routes and CORS on admin routes. */
export interface Reply {
  status?: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export type Handler = (ctx: Ctx) => Promise<Reply>;
