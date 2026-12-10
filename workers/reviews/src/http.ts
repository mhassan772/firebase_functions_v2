/** Every error code of API.md with its HTTP status. */
export const ERROR_STATUS = {
  invalid_request: 400,
  invalid_item_id: 400,
  bad_cursor: 400,
  parent_mismatch: 400,
  unauthenticated: 401,
  guest_not_allowed: 403,
  posting_off: 403,
  reading_off: 403,
  banned: 403,
  terms_required: 403,
  not_enough_listening_total: 403,
  not_enough_listening_item: 403,
  reviews_off_for_item: 403,
  forbidden: 403,
  item_not_found: 404,
  not_found: 404,
  method_not_allowed: 405,
  type_mismatch: 409,
  own_review: 409,
  invalid_state: 409,
  payload_too_large: 413,
  too_long: 422,
  text_refused_link: 422,
  text_refused_contact: 422,
  daily_limit: 429,
  name_too_soon: 429,
  internal: 500,
  upstream_unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** A refusal with a stable code; the router renders it as the error body. */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }
}

export const MAX_BODY_BYTES = 16 * 1024;

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function errorBody(error: ApiError): { error: Record<string, unknown> } {
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    },
  };
}

/** Reads a JSON object body of at most 16 KiB; an empty body reads as {}. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new ApiError("payload_too_large", "Body is larger than 16 KiB.");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    throw new ApiError("payload_too_large", "Body is larger than 16 KiB.");
  }
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError("invalid_request", "Body is not JSON.", { field: "body" });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError("invalid_request", "Body is not a JSON object.", { field: "body" });
  }
  return parsed as Record<string, unknown>;
}

/** CORS headers for an allowed admin origin; none for any other. */
export function corsHeaders(request: Request, allowedOrigins: string[]): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin || !allowedOrigins.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    vary: "Origin",
    "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type",
    "access-control-max-age": "86400",
  };
}
