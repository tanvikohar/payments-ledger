import type { ErrorRequestHandler, RequestHandler } from "express";

/** An error whose message is safe to show to the client. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({
    error: { code: "not_found", message: `No route for ${req.method} ${req.path}` },
  });
};

// Express recognises an error handler by its 4 arguments, so `_next` must stay
// even though it's unused.
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({
      error: { code: err.code, message: err.message, details: err.details },
    });
    return;
  }

  // Errors thrown by express.json() (body-parser) carry a `type`.
  if (err?.type === "entity.parse.failed") {
    res.status(400).json({ error: { code: "invalid_json", message: "Request body is not valid JSON" } });
    return;
  }
  if (err?.type === "entity.too.large") {
    res.status(413).json({ error: { code: "payload_too_large", message: "Request body is too large" } });
    return;
  }

  // Anything else is a bug or an infrastructure failure. Log the details,
  // but never send them: SQL errors can leak table names, queries or data.
  console.error(err);
  res.status(500).json({ error: { code: "internal_error", message: "Internal server error" } });
};
