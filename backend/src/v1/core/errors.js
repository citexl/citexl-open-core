/** Typed API errors. Every v1 failure is {error:{code,message,details}} with a stable code, never a bare 500. */
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details) => new ApiError(400, "bad_request", message, details);
export const unauthorized = (message = "Missing or invalid API key or session.") => new ApiError(401, "unauthorized", message);
export const forbidden = (message = "Not allowed.") => new ApiError(403, "forbidden", message);
export const notFound = (what = "Resource") => new ApiError(404, "not_found", `${what} not found.`);
export const conflict = (message, details) => new ApiError(409, "conflict", message, details);
export const unavailable = (code, message, details) => new ApiError(501, code, message, details);

export function errorBody(err) {
  return { error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids are uuids; anything else is a typed 400, not a database error. */
export function requireUuid(value, name = "id") {
  if (!UUID.test(String(value || ""))) throw badRequest(`${name} must be a uuid.`);
  return String(value);
}
