import { NodeHttpServerRequest } from "@effect/platform-node"
import { ByteSize, Cause, Clock, Config, Effect, Layer } from "effect"
import { SecureRandom } from "effect/crypto"
import {
  HttpIncomingMessage,
  HttpMiddleware,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
  Multipart,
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
  BodyTooLarge,
  InternalError,
  InvalidRequest,
  invalidRequest,
  isRequestFault,
  RouteNotFound,
  UnsupportedMediaType,
} from "./errors.ts"

/**
 * The largest request body an endpoint accepts, unless it sets its own limit (see
 * `RequestErrors`). Effect has none by default. It doesn't cover a handler that reads
 * `request.stream`, or a payload declared as a byte or NDJSON stream.
 */
export const defaultBodyLimit = ByteSize.kibibytes(100)

const errorResponse = (
  error: { readonly _tag: string; readonly message: string },
  status: number,
) => HttpServerResponse.jsonUnsafe({ _tag: error._tag, message: error.message }, { status })

const pathOf = (request: HttpServerRequest.HttpServerRequest) => request.url.split("?")[0]

/** The names of a multipart upload's limits. Any other failure of one is not about size. */
const multipartLimits = new Set(["FileTooLarge", "FieldTooLarge", "BodyTooLarge", "TooManyParts"])

const isBodyTooLarge = (error: unknown) =>
  (HttpServerError.isHttpServerError(error) &&
    error.reason._tag === "RequestParseError" &&
    error.reason.reason === "BodyTooLarge") ||
  (Multipart.isMultipartError(error) && multipartLimits.has(error.reason._tag))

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
  if (isBodyTooLarge(error)) {
    // Effect keeps reading and discarding the rest until the connection closes, which a client
    // can delay long enough to send a gigabyte. Paused, it reads a little more at most. The
    // price: a client that sends several megabytes before it reads anything sees its sending
    // fail, and gets the 413 only if it still looks for an answer.
    NodeHttpServerRequest.toIncomingMessage(request).pause()
    const message = "The request body is larger than this endpoint accepts"
    return errorResponse(new BodyTooLarge({ message }), 413)
  }
  if (Multipart.isMultipartError(error) && error.reason._tag === "Parse") {
    const message = "The multipart form could not be read"
    return errorResponse(new InvalidRequest({ message }), 400)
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
        Effect.provideService(HttpIncomingMessage.MaxBodySize, defaultBodyLimit),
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

/**
 * Makes `request.remoteAddress` the client's own address when a proxy in TRUSTED_PROXIES passed
 * the request on. Anyone else can put anything in X-Forwarded-For, so theirs is ignored.
 */
const ClientAddress = Layer.unwrap(
  Effect.map(AppConfig, ({ trustedProxies }) =>
    HttpRouter.middleware(HttpMiddleware.xForwardedHeaders({ trustedProxies }), { global: true }),
  ),
)

/**
 * Whether to serve `/docs` and `/openapi.json`. Development always does. Elsewhere PUBLIC_DOCS has
 * to ask for it, because not every API is meant for the public.
 */
const docsAreServed = Effect.gen(function* () {
  const { development } = yield* AppConfig
  // Read in development too, so that an invalid value is noticed before production.
  const publicDocs = yield* Config.Boolean("PUBLIC_DOCS").pipe(Config.withDefault(false))
  return development || publicDocs
})

/** Serves an API with its docs, if they are on, and everything all endpoints share. */
export const serveApi = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) => {
  const Endpoints = Layer.unwrap(
    Effect.map(docsAreServed, (served) =>
      served
        ? Layer.merge(
            HttpApiBuilder.layer(api, { openapiPath: "/openapi.json" }),
            HttpApiScalar.layer(api, { path: "/docs" }),
          )
        : HttpApiBuilder.layer(api),
    ),
  )
  return Layer.mergeAll(Endpoints, Cors, ClientAddress, RequestContext)
}
