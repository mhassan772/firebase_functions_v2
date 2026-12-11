import * as functions from "firebase-functions";
import { REGION, REVIEWS_WORKER_URL } from "../../config/constants";
import { handleReviewsRelay } from "../../handlers/reviewsRelayHandler";

/**
 * The app's second way to the reviews Worker, for networks that cannot reach Cloudflare. Paths
 * after the function's name go to the Worker unchanged; see workers/reviews/API.md.
 */
export const reviewsRelay = functions
  .region(REGION)
  // Pass-through only: the 15 s upstream timeout fits inside 20 s with room for the answer. The
  // instance cap bounds the cost of a flood or a slow Worker; the app only comes here as a fallback.
  .runWith({ timeoutSeconds: 20, memory: "256MB", maxInstances: 30 })
  .https.onRequest(async (req, res) => {
    const result = await handleReviewsRelay(
      { method: req.method, url: req.url, header: (name) => req.header(name), rawBody: req.rawBody },
      { fetch, baseUrl: REVIEWS_WORKER_URL }
    );
    // setHeader, not Express's set, which would append a charset to the Worker's Content-Type.
    for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
    res.status(result.status).end(result.body);
  });
