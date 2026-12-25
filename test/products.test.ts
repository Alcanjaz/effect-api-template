import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, assert, describe, it, layer, vi } from "@effect/vitest"
import { Effect, Layer, Redacted, Stream } from "effect"
import { Base64Url } from "effect/encoding"
import { HttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { SqlClient } from "effect/sql"
import { Api } from "../src/api.ts"
import { ProductId } from "../src/modules/products/endpoints.ts"
import { ImageStorage } from "../src/modules/products/images.ts"
import { Routes } from "../src/server.ts"
import { account, run, serverAddress, testConfig, testDatabase, testServer } from "./support.ts"

const root = mkdtempSync(join(tmpdir(), "products-"))
afterAll(() => rmSync(root, { recursive: true }))

const folder = (name: string) => {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return path
}

// Where the server keeps uploads while it reads them, so the tests can see what stays behind.
const temporary = folder("temporary")
process.env["TMPDIR"] = temporary

const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const jpeg = [0xff, 0xd8, 0xff, 0xe0]
const maxSize = 5 * 1024 * 1024

/** A file with this start, filled up with zeros. */
const bytes = (start: ReadonlyArray<number>, size = 100) => {
  const file = new Uint8Array(size)
  file.set(start.slice(0, size))
  return file
}

const encoder = new TextEncoder()

const formOf = (fields: Record<string, string | Uint8Array<ArrayBuffer>>) => {
  const form = new FormData()
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === "string") form.append(name, value)
    else form.append(name, new Blob([value], { type: "image/png" }), "../../photo.png")
  }
  return form
}

const lamp = { name: "Lamp", priceCents: "1999", image: bytes(png) }

const server = (uploads: string, logs: Array<string> = []) =>
  testServer(Routes, { env: { UPLOAD_DIR: uploads }, logs }).pipe(Layer.provideMerge(testDatabase))

/** Sends anything, also what the typed client would refuse to. */
const send = Effect.fnUntraced(function* (
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  token: Redacted.Redacted | undefined,
  body?: unknown,
) {
  const { port } = yield* serverAddress
  return yield* Effect.promise(async () => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${Redacted.value(token)}` }),
        ...(body === undefined || body instanceof FormData
          ? {}
          : { "content-type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    })
    return { status: response.status, text: await response.text() }
  })
})

/** Asks for a path exactly as written, where fetch would tidy it up first. */
const getRaw = (path: string) =>
  Effect.flatMap(serverAddress, ({ port }) =>
    Effect.callback<{ readonly status: number | undefined; readonly text: string }>((resume) => {
      request({ port, host: "127.0.0.1", path }, (response) => {
        let text = ""
        response.on("data", (chunk) => void (text += String(chunk)))
        response.on("end", () => resume(Effect.succeed({ status: response.statusCode, text })))
      }).end()
    }),
  )

const errorTag = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), ({ _tag }) => _tag)

/** Waits in real time, which `it.effect` doesn't have a clock for. */
const eventually = (condition: () => boolean) =>
  Effect.promise(() => vi.waitFor(() => assert.isTrue(condition()), { timeout: 5000 }))

const uploads = folder("uploads")
const logs: Array<string> = []

layer(server(uploads, logs))("products", (it) => {
  it.effect("can be created, read, changed and deleted", () =>
    Effect.gen(function* () {
      const { client } = yield* account("lifecycle@example.com", "admin")
      const anyone = yield* HttpApiClient.make(Api)
      const before = readdirSync(uploads)

      const created = yield* client.products.create({ payload: formOf(lamp) })
      assert.strictEqual(created.name, "Lamp")
      assert.strictEqual(created.priceCents, 1999)
      assert.deepStrictEqual(yield* anyone.products.get({ params: created }), created)
      assert.deepInclude((yield* anyone.products.list({ query: {} })).items, created)

      const cheaper = yield* client.products.update({
        params: created,
        payload: { priceCents: 0 },
      })
      assert.deepStrictEqual(cheaper, { ...created, priceCents: 0 })
      const renamed = yield* client.products.update({
        params: created,
        payload: { name: "Desk lamp" },
      })
      assert.deepStrictEqual(renamed, { ...cheaper, name: "Desk lamp" })

      yield* client.products.delete({ params: created })
      const params = { id: created.id }
      assert.strictEqual(yield* errorTag(anyone.products.get({ params })), "ProductNotFound")
      assert.strictEqual(yield* errorTag(client.products.delete({ params })), "ProductNotFound")
      assert.strictEqual(
        yield* errorTag(client.products.update({ params, payload: { name: "Lamp" } })),
        "ProductNotFound",
      )
      assert.strictEqual(
        yield* errorTag(anyone.images.get({ params: { name: created.imageName } })),
        "ImageNotFound",
      )
      assert.deepStrictEqual(readdirSync(uploads), before)
    }),
  )

  it.effect("answer with the documented statuses", () =>
    Effect.gen(function* () {
      const { accessToken } = yield* account("statuses@example.com", "admin")
      const { status, text } = yield* send("POST", "/products", accessToken, formOf(lamp))
      assert.strictEqual(status, 201)
      const { id } = JSON.parse(text)
      const path = `/products/${id}`
      const changed = yield* send("PATCH", path, accessToken, { name: "  Desk lamp " })
      assert.strictEqual(changed.status, 200)
      assert.propertyVal(JSON.parse(changed.text), "name", "Desk lamp")
      assert.strictEqual((yield* send("DELETE", path, accessToken)).status, 204)
      assert.strictEqual((yield* send("DELETE", path, accessToken)).status, 404)
      assert.strictEqual((yield* getRaw(path)).status, 404)
      assert.strictEqual((yield* getRaw("/products/1")).status, 400)
    }),
  )

  it.effect("can only be written by admins", () =>
    Effect.gen(function* () {
      const admin = yield* account("owner@example.com", "admin")
      const user = yield* account("visitor@example.com", "user")
      const product = yield* admin.client.products.create({ payload: formOf(lamp) })
      const before = readdirSync(uploads)
      for (const [token, status] of [
        [undefined, 401],
        [Redacted.make("nonsense"), 401],
        [user.accessToken, 403],
      ] as const) {
        const path = `/products/${product.id}`
        for (const [method, target, body] of [
          ["POST", "/products", formOf(lamp)],
          ["PATCH", path, { name: "Free lamp" }],
          ["DELETE", path, undefined],
        ] as const) {
          assert.strictEqual((yield* send(method, target, token, body)).status, status)
        }
      }
      assert.deepStrictEqual(yield* admin.client.products.get({ params: product }), product)
      assert.deepStrictEqual(readdirSync(uploads), before)
    }),
  )

  it.effect("refuse the wrong caller before the upload arrives", () =>
    Effect.gen(function* () {
      const { accessToken } = yield* account("early@example.com", "user")
      const { port } = yield* serverAddress
      for (const [authorization, status] of [
        ["", "401"],
        [`authorization: Bearer ${Redacted.value(accessToken)}\r\n`, "403"],
      ] as const) {
        const answer = yield* Effect.callback<string>((resume) => {
          const socket = connect({ port, host: "127.0.0.1" }, () =>
            // Only the headers. A server that waits for the form would never answer.
            socket.write(
              `POST /products HTTP/1.1\r\nhost: test\r\n${authorization}content-type: multipart/form-data; boundary=x\r\ncontent-length: 5000000\r\n\r\n`,
            ),
          )
          socket.once("data", (data) => resume(Effect.succeed(data.toString())))
          return Effect.sync(() => socket.destroy())
        })
        assert.isTrue(answer.startsWith(`HTTP/1.1 ${status} `), answer)
      }
    }),
  )

  it.effect("need a name, a price and one image", () =>
    Effect.gen(function* () {
      const { accessToken } = yield* account("fields@example.com", "admin")
      const before = readdirSync(uploads)
      const { name, priceCents, image } = lamp
      const twoImages = formOf(lamp)
      twoImages.append("image", new Blob([image]), "second.png")
      for (const [form, field] of [
        [formOf({ name, priceCents }), "image"],
        [formOf({ name, priceCents, image: "not a file" }), "image"],
        [twoImages, "image"],
        [formOf({ priceCents, image }), "name"],
        [formOf({ priceCents, image, name: "  " }), "name"],
        [formOf({ priceCents, image, name: "a\0b" }), "name"],
        [formOf({ priceCents, image, name: "a".repeat(201) }), "name"],
        [formOf({ priceCents, image, name: image }), "name"],
        [formOf({ name, image }), "priceCents"],
        ...["", " ", "-1", "1.5", "1e3", "0x10", "free", "2147483648", "9".repeat(400)].map(
          (price) => [formOf({ name, image, priceCents: price }), "priceCents"] as const,
        ),
      ] as const) {
        const { status, text } = yield* send("POST", "/products", accessToken, form)
        assert.strictEqual(status, 400, text)
        const error = JSON.parse(text)
        assert.strictEqual(error._tag, "InvalidRequest")
        assert.include(error.message, `payload.${field}`)
        assert.notInclude(text, temporary)
      }
      assert.deepStrictEqual(readdirSync(uploads), before)
      yield* eventually(() => readdirSync(temporary).length === 0)
    }),
  )

  it.effect("take any price that fits, and refuse other changes", () =>
    Effect.gen(function* () {
      const { client, accessToken } = yield* account("changes@example.com", "admin")
      const product = yield* client.products.create({
        payload: formOf({ ...lamp, priceCents: "2147483647" }),
      })
      assert.strictEqual(product.priceCents, 2147483647)
      for (const [changes, expected] of [
        [{ priceCents: -1 }, "payload.priceCents"],
        [{ priceCents: 1.5 }, "payload.priceCents"],
        [{ priceCents: 2147483648 }, "payload.priceCents"],
        [{ priceCents: "100" }, "payload.priceCents"],
        [{ priceCents: null }, "payload.priceCents"],
        [{ name: "" }, "payload.name"],
        [{ name: "Lamp", color: "red" }, "payload.color"],
        [{ imageName: product.imageName }, "payload.imageName"],
        [{ name: "Lamp", id: product.id }, "payload.id"],
        [{}, "a name, a priceCents or both"],
        [[{ op: "replace", path: "/name", value: "Old format" }], "payload"],
      ] as const) {
        const response = yield* send("PATCH", `/products/${product.id}`, accessToken, changes)
        assert.strictEqual(response.status, 400, response.text)
        assert.include(response.text, expected)
      }
      assert.deepStrictEqual(yield* client.products.get({ params: product }), product)
    }),
  )

  it.effect("that something refers to can't be deleted, and keep their image", () =>
    Effect.gen(function* () {
      const { client } = yield* account("in-use@example.com", "admin")
      const sql = yield* SqlClient.SqlClient
      for (const rule of ["RESTRICT", "NO ACTION"]) {
        const product = yield* client.products.create({ payload: formOf(lamp) })
        yield* sql`CREATE TABLE uses (
          product_id uuid NOT NULL REFERENCES products ON DELETE ${sql.literal(rule)}
        )`
        yield* sql`INSERT INTO uses VALUES (${product.id})`
        assert.strictEqual(
          yield* errorTag(client.products.delete({ params: product })),
          "ProductInUse",
        )
        assert.deepStrictEqual(yield* client.products.get({ params: product }), product)
        assert.isTrue(existsSync(join(uploads, product.imageName)))

        yield* sql`DROP TABLE uses`
        yield* client.products.delete({ params: product })
        assert.isFalse(existsSync(join(uploads, product.imageName)))
      }
    }),
  )

  it.effect("that can't be saved leave no image behind", () =>
    Effect.gen(function* () {
      const { accessToken } = yield* account("unsaved@example.com", "admin")
      const before = readdirSync(uploads)
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE products ADD CONSTRAINT unlucky CHECK (name <> 'Unlucky')`
      const form = formOf({ ...lamp, name: "Unlucky" })
      const { status, text } = yield* send("POST", "/products", accessToken, form)
      assert.strictEqual(status, 500)
      assert.notInclude(text, "unlucky")
      assert.deepStrictEqual(readdirSync(uploads), before)
    }),
  )

  it.effect("are documented with their form", () =>
    Effect.gen(function* () {
      const openapi = yield* Effect.flatMap(HttpClient.get("/openapi.json"), ({ json }) => json)
      const create = "paths./products.post"
      assert.nestedProperty(openapi, `${create}.requestBody.content.multipart/form-data`)
      for (const status of [201, 400, 401, 403, 413]) {
        assert.nestedProperty(openapi, `${create}.responses.${status}`)
      }
      const image = "paths./images/{name}.get.responses.200.content"
      assert.nestedProperty(openapi, `${image}.image/png`)
      assert.nestedProperty(openapi, `${image}.image/jpeg`)
    }),
  )
})

layer(server(uploads, logs))("images", (it) => {
  it.effect("are served as they were sent, with their real type", () =>
    Effect.gen(function* () {
      const { client } = yield* account("types@example.com", "admin")
      for (const [start, type, extension] of [
        [png, "image/png", ".png"],
        // The form still labels this one as a PNG.
        [jpeg, "image/jpeg", ".jpg"],
      ] as const) {
        const image = bytes(start, 200_000)
        const { imageName } = yield* client.products.create({ payload: formOf({ ...lamp, image }) })
        assert.isTrue(imageName.endsWith(extension))

        const response = yield* HttpClient.get(`/images/${imageName}`)
        assert.strictEqual(response.status, 200)
        assert.strictEqual(response.headers["content-type"], type)
        assert.strictEqual(response.headers["content-length"], "200000")
        assert.strictEqual(response.headers["x-content-type-options"], "nosniff")
        assert.deepStrictEqual(new Uint8Array(yield* response.arrayBuffer), image)

        const typed = yield* client.images.get({ params: { name: imageName } })
        const size = yield* Stream.runFold(
          typed,
          () => 0,
          (sum, chunk) => sum + chunk.length,
        )
        assert.strictEqual(size, image.length)
      }
    }),
  )

  it.effect("are recognised by their contents, not their label", () =>
    Effect.gen(function* () {
      const { accessToken } = yield* account("labels@example.com", "admin")
      const before = readdirSync(uploads)
      for (const image of [
        encoder.encode("<!doctype html><script>alert(1)</script>"),
        encoder.encode("GIF89a"),
        encoder.encode(" \x89PNG\r\n\x1a\n"),
        bytes(png, 7),
        bytes(jpeg, 2),
        new Uint8Array(0),
      ]) {
        const form = formOf({ ...lamp, image })
        const response = yield* send("POST", "/products", accessToken, form)
        assert.strictEqual(response.status, 400)
        assert.deepStrictEqual(JSON.parse(response.text), {
          _tag: "InvalidRequest",
          message: "payload.image: Expected a JPEG or PNG image",
        })
      }
      assert.deepStrictEqual(readdirSync(uploads), before)
    }),
  )

  it.effect("can be exactly 5 MB and not a byte more", () =>
    Effect.gen(function* () {
      const { client, accessToken } = yield* account("sizes@example.com", "admin")
      const image = bytes(png, maxSize)
      const { imageName } = yield* client.products.create({ payload: formOf({ ...lamp, image }) })
      const response = yield* HttpClient.get(`/images/${imageName}`)
      assert.strictEqual((yield* response.arrayBuffer).byteLength, maxSize)

      const before = readdirSync(uploads)
      // The first is refused for the image's size, the second already for the whole form's.
      for (const size of [maxSize + 1, maxSize + 100_000]) {
        const form = formOf({ ...lamp, image: bytes(png, size) })
        const refused = yield* send("POST", "/products", accessToken, form)
        assert.strictEqual(refused.status, 413)
        assert.strictEqual(JSON.parse(refused.text)._tag, "BodyTooLarge")
      }
      assert.deepStrictEqual(readdirSync(uploads), before)
      yield* eventually(() => readdirSync(temporary).length === 0)
    }),
  )

  it.effect("leave nothing behind when the upload is broken or cut off", () =>
    Effect.gen(function* () {
      const { accessToken } = yield* account("cut-off@example.com", "admin")
      const before = readdirSync(uploads)
      const { port } = yield* serverAddress
      const start =
        '--x\r\ncontent-disposition: form-data; name="image"; filename="a.png"\r\n\r\nsome of it'
      const open = (length: number) => {
        const socket = connect({ port, host: "127.0.0.1" })
        socket.on("error", () => {})
        socket.write(
          `POST /products HTTP/1.1\r\nhost: test\r\nauthorization: Bearer ${Redacted.value(accessToken)}\r\ncontent-type: multipart/form-data; boundary=x\r\ncontent-length: ${length}\r\n\r\n${start}`,
        )
        return socket
      }

      const broken = open(start.length)
      const answer = yield* Effect.promise(
        () => new Promise<string>((done) => broken.once("data", (data) => done(data.toString()))),
      )
      broken.destroy()
      assert.match(answer, /^HTTP\/1\.1 400 /)
      assert.include(answer, "The multipart form could not be read")

      logs.length = 0
      const cutOff = open(1_000_000)
      yield* eventually(() => readdirSync(temporary).length === 1)
      cutOff.destroy()
      yield* eventually(() => readdirSync(temporary).length === 0)
      assert.deepStrictEqual(readdirSync(uploads), before)
      assert.notInclude(logs.join(), "Unexpected failure")
    }),
  )

  it.effect("can't be a way to other files", () =>
    Effect.gen(function* () {
      const secret = "nobody should read this"
      writeFileSync(join(root, "secret.png"), secret)
      writeFileSync(join(uploads, "secret.png"), secret)
      for (const name of [
        "secret.png",
        "../secret.png",
        "..%2fsecret.png",
        "%2e%2e%2fsecret.png",
        "%252e%252e%252fsecret.png",
        "..%5csecret.png",
        "..",
        "%2e%2e",
        encodeURIComponent(join(root, "secret.png")),
        `/${join(root, "secret.png")}`,
        "secret.png%00.png",
        "%",
        "",
      ]) {
        const { status, text } = yield* getRaw(`/images/${name}`)
        assert.include([400, 404], status, name)
        assert.notInclude(text, secret)
        assert.hasAllKeys(JSON.parse(text), ["_tag", "message"])
      }
      rmSync(join(uploads, "secret.png"))
    }),
  )
})

/** Adds this many products, `apart` microseconds after each other. */
const add = (count: number, apart: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ id: string }>`
      INSERT INTO products (name, price_cents, image_name, created_at)
      SELECT 'Lamp ' || n, n, gen_random_uuid() || '.png',
        timestamptz '2026-01-01 00:00:00.123456Z' + n * ${apart}::float8 * interval '1 microsecond'
      FROM generate_series(1, ${count}::int) AS n
      RETURNING id
    `,
  )

layer(server(uploads))("the product list", (it) => {
  const readAll = Effect.fnUntraced(function* (limit: number) {
    const client = yield* HttpApiClient.make(Api)
    const pages = []
    let page = yield* client.products.list({ query: { limit } })
    pages.push(page.items)
    while (page.nextCursor !== null) {
      page = yield* client.products.list({ query: { limit, cursor: page.nextCursor } })
      pages.push(page.items)
    }
    return pages
  })

  it.effect("returns every product once, also those made at the same moment", () =>
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(Api)
      const sql = yield* SqlClient.SqlClient
      const empty = yield* client.products.list({ query: {} })
      assert.deepStrictEqual(empty, { items: [], nextCursor: null })

      // At once, within a millisecond of each other, and further apart.
      for (const apart of [0, 7, 1500]) {
        yield* sql`DELETE FROM products`
        const ids = (yield* add(42, apart)).map(({ id }) => id)
        for (const limit of [1, 5, 21, 42, 43]) {
          const pages = yield* readAll(limit)
          assert.strictEqual(pages.length, Math.ceil(42 / limit))
          const read = pages.flat().map(({ id }) => String(id))
          // Those made at once are in the order of their ids.
          assert.deepStrictEqual(read, apart === 0 ? ids.toSorted() : ids)
        }
      }
    }),
  )

  it.effect("goes on where it was when the last product read is deleted", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`DELETE FROM products`
      const ids = (yield* add(4, 1)).map(({ id }) => id)
      const client = yield* HttpApiClient.make(Api)
      const { nextCursor } = yield* client.products.list({ query: { limit: 2 } })
      assert.isNotNull(nextCursor)
      yield* sql`DELETE FROM products WHERE id = ${ids[1]}`
      const rest = yield* client.products.list({ query: { cursor: nextCursor } })
      assert.deepStrictEqual(
        rest.items.map(({ id }) => String(id)),
        ids.slice(2),
      )
    }),
  )

  it.effect("has 20 products a page by default, and 100 at most", () =>
    Effect.gen(function* () {
      yield* add(101, 1)
      const client = yield* HttpApiClient.make(Api)
      assert.strictEqual((yield* client.products.list({ query: {} })).items.length, 20)
      const longest = yield* client.products.list({ query: { limit: 100 } })
      assert.strictEqual(longest.items.length, 100)
      for (const limit of ["101", "0", "-1", "1.5", "many", ""]) {
        const { status, text } = yield* getRaw(`/products?limit=${limit}`)
        assert.strictEqual(status, 400)
        assert.include(text, "query.limit")
      }
    }),
  )

  it.effect("refuses a cursor it didn't make", () =>
    Effect.gen(function* () {
      const id = ProductId.make("00000000-0000-4000-8000-000000000000")
      for (const cursor of [
        "",
        "nonsense",
        "%00",
        id,
        ...[
          "",
          id,
          `1 ${id.slice(1)}`,
          `x ${id}`,
          `1.5 ${id}`,
          ` ${id}`,
          `9999999999999999 ${id}`,
          `-9999999999999999 ${id}`,
          `${"9".repeat(400)} ${id}`,
          `1 ${id} OR true`,
        ].map((text) => Base64Url.encode(text)),
      ]) {
        const { status, text } = yield* getRaw(`/products?cursor=${cursor}`)
        assert.strictEqual(status, 400, `${cursor} ${text}`)
        assert.include(text, "query.cursor")
      }
      // The largest and smallest numbers that get as far as the database.
      for (const createdAt of [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
        const cursor = Base64Url.encode(`${createdAt} ${id}`)
        assert.strictEqual((yield* getRaw(`/products?cursor=${cursor}`)).status, 200)
      }
    }),
  )
})

const openStorage = (env: Record<string, string>) =>
  ImageStorage.pipe(Effect.provide(ImageStorage.layerDisk.pipe(Layer.provide(testConfig(env)))))

describe("UPLOAD_DIR", () => {
  const production = {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://shop:hunter2@db.example/shop",
  }

  it.effect("must be set outside development, and be a folder that can be written to", () =>
    Effect.gen(function* () {
      const file = join(root, "file")
      writeFileSync(file, "")
      const missing = join(root, "missing")
      const readOnly = join(root, "read-only")
      mkdirSync(readOnly, { mode: 0o555 })
      for (const env of [
        production,
        { ...production, UPLOAD_DIR: "" },
        { UPLOAD_DIR: missing },
        { UPLOAD_DIR: file },
        // Root may write anywhere.
        ...(process.getuid?.() === 0 ? [] : [{ UPLOAD_DIR: readOnly }]),
      ]) {
        const error = yield* Effect.flip(openStorage({ JWT_SECRET: "a".repeat(32), ...env }))
        assert.include(String(error), "UPLOAD_DIR")
      }
      assert.isFalse(existsSync(missing))

      const good = folder("good")
      yield* openStorage({ UPLOAD_DIR: good })
      assert.deepStrictEqual(readdirSync(good), [])
    }),
  )

  it.effect("is a folder that development makes itself when it isn't set", () =>
    Effect.gen(function* () {
      const project = folder("project")
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(project)
      yield* Effect.ensuring(
        Effect.andThen(openStorage({}), openStorage({})),
        Effect.sync(() => cwd.mockRestore()),
      )
      assert.deepStrictEqual(readdirSync(project), [".uploads"])
    }),
  )

  it.live("stops the server when it is missing, and is named", () =>
    Effect.gen(function* () {
      const PORT = yield* Effect.callback<string>((resume) => {
        const probe = createServer().listen(0, () => {
          const address = probe.address()
          const port = typeof address === "object" ? address?.port : undefined
          probe.close(() => resume(Effect.succeed(String(port))))
        })
      })
      const env = { ...production, PORT, JWT_SECRET: "a".repeat(32) }
      for (const setting of [{}, { UPLOAD_DIR: join(root, "missing") }]) {
        const { succeeded, output } = yield* run("src/main.ts", { ...env, ...setting })
        assert.isFalse(succeeded)
        assert.include(output, "UPLOAD_DIR")
      }
    }),
  )
})
