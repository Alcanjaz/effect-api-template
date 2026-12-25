import { Cause, Clock, Effect, Layer } from "effect"
import { SecureRandom } from "effect/crypto"
import {
  HttpMiddleware,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http"
import {
  type HttpApi,
  HttpApiBuilder,
  HttpApiError,
  type HttpApiGroup,
  HttpApiScalar,
} from "effect/http-api"
import { AppConfig } from "./config.ts"
import {
  InternalError,
  InvalidRequest,
  invalidRequest,
  isRequestFault,
  RouteNotFound,
  UnsupportedMediaType,
} from "./errors.ts"

const errorResponse = (
  error: { readonly _tag: string; readonly message: string },
  status: number,
) => HttpServerResponse.jsonUnsafe({ _tag: error._tag, message: error.message }, { status })

const pathOf = (request: HttpServerRequest.HttpServerRequest) => request.url.split("?")[0]

/** The response for a failure the client caused, or undefined for anything unexpected. */
const clientErrorResponse = (
  cause: Cause.Cause<unknown>,
  request: HttpServerRequest.HttpServerRequest,
) => {
  // Effect raises a bad request as a defect when the group doesn't declare RequestErrors.
  const reason = cause.reasons.find((r) => Cause.isFailReason(r) || Cause.isDieReason(r))
  const error = reason?._tag === "Die" ? reason.defect : reason?.error
  if (HttpApiError.HttpApiSchemaError.is(error) && isRequestFault(error)) {
    return errorResponse(invalidRequest(error), 400)
  }
  if (HttpServerError.isHttpServerError(error)) {
    if (error.reason._tag === "RouteNotFound") {
      const message = `No route for ${request.method} ${pathOf(request)}`
      return errorResponse(new RouteNotFound({ message }), 404)
    }
    if (error.reason._tag === "RequestParseError") {
      const message = "The request could not be read"
      return errorResponse(new InvalidRequest({ message }), 400)
    }
  }
  return undefined
}

/** Effect answers an unsupported content type itself, in plain text. */
const reformat = (response: HttpServerResponse.HttpServerResponse) =>
  response.status === 415 && response.headers["content-type"]?.startsWith("text/plain")
    ? errorResponse(
        new UnsupportedMediaType({ message: "This content type is not supported here" }),
        415,
      )
    : response

/**
 * Wraps every request: gives it an id, logs one line about it, and puts every failure in the
 * error format. Anything unexpected becomes a 500 that says nothing about the cause, which
 * goes to the log.
 */
const RequestContext = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const requestId = SecureRandom.uuidV4Unsafe()
      const startedAt = yield* Clock.currentTimeMillis

      return yield* httpEffect.pipe(
        Effect.catchCauseIf(
          // An interrupted request was cancelled, so there is nobody to answer.
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => {
            const response = clientErrorResponse(cause, request)
            if (response !== undefined) return Effect.succeed(response)
            return Effect.logError("Unexpected failure", cause).pipe(
              Effect.as(errorResponse(new InternalError({ message: "Something went wrong" }), 500)),
            )
          },
        ),
        Effect.map(reformat),
        Effect.map(HttpServerResponse.setHeader("x-request-id", requestId)),
        Effect.tap((response) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.logInfo("Request").pipe(
              Effect.annotateLogs({
                method: request.method,
                // The query string is left out because it can hold private values.
                path: pathOf(request),
                status: response.status,
                durationMs: now - startedAt,
              }),
            ),
          ),
        ),
        Effect.annotateLogs({ requestId }),
      )
    }),
  { global: true },
)

const Cors = Layer.unwrap(
  Effect.map(AppConfig, ({ corsOrigins }) =>
    // Pass a function, not the list: Effect reads an empty list as "allow every origin".
    HttpRouter.middleware(
      HttpMiddleware.cors({ allowedOrigins: (origin) => corsOrigins.includes(origin) }),
      { global: true },
    ),
  ),
)

/** Serves an API with its docs and everything all endpoints share. */
export const serveApi = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(api, { openapiPath: "/openapi.json" }),
    HttpApiScalar.layer(api, { path: "/docs" }),
    Cors,
    RequestContext,
  )
