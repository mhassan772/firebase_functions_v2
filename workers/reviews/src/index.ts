import { readConfig } from "./config";
import { Env } from "./env";
import { cleanup } from "./handlers/service";
import { logError } from "./log";
import { handleRequest } from "./router";

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },

  /** Daily: drops counter rows the daily limits and the burst pause no longer read. */
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      cleanup(env.DB, Date.now(), readConfig(env).burstBaselineDays).catch((error) =>
        logError("cleanup.failed", { error: String(error).slice(0, 300) })
      )
    );
  },
} satisfies ExportedHandler<Env>;
