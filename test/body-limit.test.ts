import { connect } from "node:net"
import { assert, layer } from "@effect/vitest"
import { ByteSize, Effect, Layer, Redacted, Schema } from "effect"
import { HttpClient, HttpIncomingMessage, Multipart } from "effect/http"
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiClient,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api"
import { Api } from "../src/api.ts"
import { RequestErrors } from "../src/core/errors.ts"
import { apiId, groupApi } from "../src/core/group-api.ts"
import { defaultBodyLimit, serveApi } from "../src/core/http.ts"
import { Routes } from "../src/server.ts"
import { serverAddress, testDatabase, testServer } from "./support.ts"

const payload = Schema.Struct({ text: Schema.String })
const raisedLimit = ByteSize.mebibytes(1)
const loweredLimit = ByteSize.kibibytes(1)
const imageSize = 5 * 1024 * 1024
/** Leaves room for what surrounds the file in a multipart body. */
const uploadLimit = ByteSize.bytes(imageSize + 64 * 1024)

const LimitedGroup = HttpApiGroup.make("limited")
  .add(
    HttpApiEndpoint.post("default", "/default", { payload }),
    HttpApiEndpoint.post("raised", "/raised", { payload }).annotate(
      HttpIncomingMessage.MaxBodySize,
      raisedLimit,
    ),
    HttpApiEndpoint.post("lowered", "/lowered", { payload }).annotate(
      HttpIncomingMessage.MaxBodySize,
      loweredLimit,
    ),
    HttpApiEndpoint.post("upload", "/upload", {
      payload: Schema.Struct({ image: Multipart.SingleFileSchema }).pipe(
        HttpApiSchema.asMultipart(),
      ),
    }).annotate(HttpIncomingMessage.MaxBodySize, uploadLimit),
  )
  .middleware(RequestErrors)

const LimitedHandlers = HttpApiBuilder.group(groupApi(LimitedGroup), "limited", (handlers) =>
  handlers
    .handle("default", () => Effect.void)
    .handle("raised", () => Effect.void)
    .handle("lowered", () => Effect.void)
    .handle("upload", () => Effect.void),
).pipe(Layer.provide(RequestErrors.layer))

/** A group without the RequestErrors middleware. */
const UndeclaredGroup = HttpApiGroup.make("undeclared").add(
  HttpApiEndpoint.post("undeclared", "/undeclared", { payload }),
)
const UndeclaredHandlers = HttpApiBuilder.group(
  groupApi(UndeclaredGroup),
  "undeclared",
  (handlers) => handlers.handle("undeclared", () => Effect.void),
)

const limitedRoutes = serveApi(HttpApi.make(apiId).add(LimitedGroup, UndeclaredGroup)).pipe(
  Layer.provide([LimitedHandlers, UndeclaredHandlers]),
)

const tooLarge = {
  _tag: "BodyTooLarge",
  message: "The request body is larger than this endpoint accepts",
}

/** A valid JSON body of exactly this many bytes. */
const jsonOf = (size: number) => {
  const empty = JSON.stringify({ text: "" })
  return JSON.stringify({ text: "a".repeat(size - empty.length) })
}

/** The same without a Content-Length, because fetch can't know a stream's size. */
const streamOf = (size: number) => new Blob([jsonOf(size)]).stream()

const post = (path: string, body: string | FormData | ReadableStream) =>
  Effect.gen(function* () {
    const { port } = yield* serverAddress
    return yield* Effect.promise(async () => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        body,
        // FormData brings its own content type, with the boundary in it.
        ...(body instanceof FormData ? {} : { headers: { "content-type": "application/json" } }),
        ...(body instanceof ReadableStream ? { duplex: "half" as const } : {}),
      })
      return { status: response.status, body: await response.text() }
    })
  })

const upload = (size: number) => {
  const form = new FormData()
  form.append("image", new Blob([new Uint8Array(size)], { type: "image/png" }), "image.png")
  return form
}

/**
 * Sends a body for as long as the server takes it, and ignores the server ending the
 * connection. Returns the answer and how much was sent by the time the server cut it off.
 */
const sendForever = (
  framing: "content-length" | "chunked",
  path: string,
  contentType = "application/json",
  start = "",
) =>
  Effect.flatMap(serverAddress, ({ port }) =>
    Effect.callback<{ readonly answer: string; readonly sent: number }>((resume) => {
      const declaredSize = 1024 ** 3
      const data = "a".repeat(16 * 1024)
      const chunk = framing === "chunked" ? `${data.length.toString(16)}\r\n${data}\r\n` : data
      const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true })
      let answer = ""
      let sent = 0
      const send = () => {
        while (!socket.destroyed && sent < declaredSize) {
          sent += data.length
          if (!socket.write(chunk)) return
        }
      }
      socket.on("drain", send)
      socket.on("data", (received) => void (answer += received.toString()))
      // The server cutting the connection while we write is what this waits for.
      socket.on("error", () => {})
      socket.on("close", () => resume(Effect.succeed({ answer, sent })))
      const length =
        framing === "chunked" ? "transfer-encoding: chunked" : `content-length: ${declaredSize}`
      socket.write(
        `POST ${path} HTTP/1.1\r\nhost: test\r\ncontent-type: ${contentType}\r\n${length}\r\n\r\n${start}`,
      )
      send()
      return Effect.sync(() => socket.destroy())
    }),
  )

layer(testServer(limitedRoutes))("the body limit", (it) => {
  for (const [name, path, limit] of [
    ["the default limit", "/default", defaultBodyLimit],
    ["a raised limit", "/raised", raisedLimit],
    ["a lowered limit", "/lowered", loweredLimit],
    ["the default limit without RequestErrors", "/undeclared", defaultBodyLimit],
  ] as const) {
    it.effect(`accepts a body of exactly ${name} and refuses one byte more`, () =>
      Effect.gen(function* () {
        const size = ByteSize.toNumberUnsafe(limit)
        assert.strictEqual((yield* post(path, jsonOf(size))).status, 204)

        const refused = yield* post(path, jsonOf(size + 1))
        assert.strictEqual(refused.status, 413)
        assert.deepStrictEqual(JSON.parse(refused.body), tooLarge)
      }),
    )
  }

  it.effect("counts a body that doesn't declare its size", () =>
    Effect.gen(function* () {
      const size = ByteSize.toNumberUnsafe(defaultBodyLimit)
      assert.strictEqual((yield* post("/default", streamOf(size))).status, 204)
      assert.strictEqual((yield* post("/default", streamOf(size + 1))).status, 413)
    }),
  )

  for (const framing of ["content-length", "chunked"] as const) {
    it.effect(`answers and stops reading a body that never ends (${framing})`, () =>
      Effect.gen(function* () {
        const { answer, sent } = yield* sendForever(framing, "/default")
        assert.match(answer, /^HTTP\/1\.1 413 /)
        assert.include(answer, JSON.stringify(tooLarge))
        // Most of this is in the system's network buffers and never reaches the server.
        assert.isBelow(sent, 32 * 1024 ** 2)

        assert.strictEqual((yield* post("/default", jsonOf(100))).status, 204)
      }),
    )
  }

  it.effect("answers and stops reading an upload that never ends", () =>
    Effect.gen(function* () {
      const { answer, sent } = yield* sendForever(
        "content-length",
        "/upload",
        "multipart/form-data; boundary=x",
        '--x\r\ncontent-disposition: form-data; name="image"; filename="a.png"\r\n\r\n',
      )
      assert.match(answer, /^HTTP\/1\.1 413 /)
      assert.isBelow(sent, 32 * 1024 ** 2)
    }),
  )

  it.effect("answers and stops reading an upload that isn't a valid form", () =>
    Effect.gen(function* () {
      for (const [contentType, start] of [
        ["multipart/form-data; boundary=x", "--x\r\nno headers here\r\n\r\n"],
        ["multipart/form-data", ""],
      ] as const) {
        const { answer, sent } = yield* sendForever("content-length", "/upload", contentType, start)
        assert.match(answer, /^HTTP\/1\.1 400 /)
        assert.include(answer, "The multipart form could not be read")
        assert.isBelow(sent, 32 * 1024 ** 2)
      }
    }),
  )

  it.effect("lets an upload endpoint take a 5 MB file, and refuses a larger body", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* post("/upload", upload(imageSize))).status, 204)

      const refused = yield* post("/upload", upload(ByteSize.toNumberUnsafe(uploadLimit)))
      assert.strictEqual(refused.status, 413)
      assert.deepStrictEqual(JSON.parse(refused.body), tooLarge)
    }),
  )
})

layer(testServer(Routes.pipe(Layer.provide(testDatabase))))("the API's body limit", (it) => {
  it.effect("refuses a login with a 60 MB password", () =>
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(Api)
      const error = yield* Effect.flip(
        client.auth.login({
          payload: { email: "ada@example.com", password: Redacted.make("a".repeat(60_000_000)) },
        }),
      )
      assert.strictEqual(error._tag, "BodyTooLarge")
    }),
  )

  it.effect("documents the 413", () =>
    Effect.gen(function* () {
      const openapi = yield* Effect.flatMap(HttpClient.get("/openapi.json"), ({ json }) => json)
      assert.nestedProperty(openapi, "paths./auth/login.post.responses.413")
    }),
  )
})
