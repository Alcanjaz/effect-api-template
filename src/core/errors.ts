import { Effect, Schema, SchemaIssue } from "effect"
import { HttpApiMiddleware } from "effect/http-api"

/**
 * Every error response has this shape: a `_tag` for code and a `message` for people.
 * Modules declare their own errors the same way, with `Schema.TaggedError` and a status.
 */
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "InvalidRequest",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class RouteNotFound extends Schema.TaggedError<RouteNotFound>()(
  "RouteNotFound",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class InternalError extends Schema.TaggedError<InternalError>()(
  "InternalError",
  { message: Schema.String },
  { httpApiStatus: 500 },
) {}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/** Turns requests that don't match an endpoint's schemas into `InvalidRequest`. */
export class RequestErrors extends HttpApiMiddleware.Service<RequestErrors>()(
  "core/RequestErrors",
  { error: InvalidRequest },
) {
  static readonly layer = HttpApiMiddleware.layerSchemaErrorTransform(RequestErrors, (error) => {
    // These two mean our own response was wrong, so leave them to become a 500.
    if (error.kind === "Body" || error.kind === "ResponseHeaders") return Effect.fail(error)
    const message = formatIssues(error.cause.issue)
      .issues.map((issue) => {
        const path = (issue.path ?? []).map((part) =>
          String(typeof part === "object" ? part.key : part),
        )
        return `${[error.kind.toLowerCase(), ...path].join(".")}: ${issue.message}`
      })
      .join("; ")
    return Effect.fail(new InvalidRequest({ message }))
  })
}
