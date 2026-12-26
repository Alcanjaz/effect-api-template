import { assert, layer } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { HttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { OrderId } from "../src/modules/orders/endpoints.ts"
import { ProductId } from "../src/modules/products/endpoints.ts"
import { Routes } from "../src/server.ts"
import { account, errorTag, send, testDatabase, testServer } from "./support.ts"

const server = testServer(Routes).pipe(Layer.provideMerge(testDatabase))

const missing = "00000000-0000-4000-8000-000000000000"

const addProduct = (priceCents: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [product] = yield* sql<{ id: ProductId }>`
      INSERT INTO products (name, price_cents, image_name)
      VALUES ('Lamp', ${priceCents}, gen_random_uuid() || '.png')
      RETURNING id
    `
    return product ?? (yield* Effect.die("the product was not added"))
  })

layer(server)("orders", (it) => {
  it.effect("can be placed, read and deleted", () =>
    Effect.gen(function* () {
      const { user, client } = yield* account("lifecycle@example.com", "user")
      const product = yield* addProduct(1999)

      const placed = yield* client.orders.create({
        payload: { productId: product.id, quantity: 3 },
      })
      assert.strictEqual(placed.userId, user.id)
      assert.strictEqual(placed.productId, product.id)
      assert.strictEqual(placed.quantity, 3)
      assert.strictEqual(placed.unitPriceCents, 1999)
      assert.deepStrictEqual(yield* client.orders.get({ params: placed }), placed)
      assert.deepStrictEqual(yield* client.orders.list({ query: {} }), {
        items: [placed],
        nextCursor: null,
      })

      yield* client.orders.delete({ params: placed })
      assert.strictEqual(yield* errorTag(client.orders.get({ params: placed })), "OrderNotFound")
      assert.strictEqual(yield* errorTag(client.orders.delete({ params: placed })), "OrderNotFound")
      assert.deepStrictEqual((yield* client.orders.list({ query: {} })).items, [])
    }),
  )

  it.effect("answer with the documented statuses", () =>
    Effect.gen(function* () {
      const { accessToken } = yield* account("statuses@example.com", "user")
      const { id: productId } = yield* addProduct(500)
      const placed = yield* send("POST", "/orders", accessToken, { productId, quantity: 1 })
      assert.strictEqual(placed.status, 201)
      const path = `/orders/${JSON.parse(placed.text).id}`
      assert.strictEqual((yield* send("GET", path, accessToken)).status, 200)
      assert.strictEqual((yield* send("DELETE", path, accessToken)).status, 204)
      assert.strictEqual((yield* send("DELETE", path, accessToken)).status, 404)
      assert.strictEqual((yield* send("GET", path, accessToken)).status, 404)
    }),
  )

  it.effect("need a valid token", () =>
    Effect.gen(function* () {
      const { client } = yield* account("token@example.com", "user")
      const { id: productId } = yield* addProduct(500)
      const order = yield* client.orders.create({ payload: { productId, quantity: 1 } })
      for (const token of [undefined, Redacted.make("nonsense")]) {
        for (const [method, path, body] of [
          ["GET", "/orders", undefined],
          ["GET", `/orders/${order.id}`, undefined],
          ["POST", "/orders", { productId, quantity: 1 }],
          ["DELETE", `/orders/${order.id}`, undefined],
        ] as const) {
          assert.strictEqual((yield* send(method, path, token, body)).status, 401)
        }
      }
      assert.deepStrictEqual((yield* client.orders.list({ query: {} })).items, [order])
    }),
  )

  it.effect("are only for whoever placed them, and for admins", () =>
    Effect.gen(function* () {
      const ada = yield* account("ada@example.com", "user")
      const bob = yield* account("bob@example.com", "user")
      const admin = yield* account("admin@example.com", "admin")
      const { id: productId } = yield* addProduct(500)
      const payload = { productId, quantity: 1 }
      const adas = yield* ada.client.orders.create({ payload })
      const bobs = yield* bob.client.orders.create({ payload })

      assert.deepStrictEqual((yield* ada.client.orders.list({ query: {} })).items, [adas])
      assert.deepStrictEqual((yield* bob.client.orders.list({ query: {} })).items, [bobs])
      // Exactly what an order that doesn't exist gets, so the answer gives nothing away.
      for (const method of ["GET", "DELETE"] as const) {
        const others = yield* send(method, `/orders/${adas.id}`, bob.accessToken)
        assert.strictEqual(others.status, 404)
        assert.deepStrictEqual(others, yield* send(method, `/orders/${missing}`, bob.accessToken))
      }
      assert.deepStrictEqual(yield* ada.client.orders.get({ params: adas }), adas)

      const all = (yield* admin.client.orders.list({ query: { limit: 100 } })).items
      assert.deepInclude(all, adas)
      assert.deepInclude(all, bobs)
      assert.deepStrictEqual(yield* admin.client.orders.get({ params: adas }), adas)
      yield* admin.client.orders.delete({ params: adas })
      assert.deepStrictEqual((yield* ada.client.orders.list({ query: {} })).items, [])
    }),
  )

  // The two requests that used to stop the old server.
  it.effect("survive a product that doesn't exist and an id that isn't one", () =>
    Effect.gen(function* () {
      const { client, accessToken } = yield* account("crashes@example.com", "user")
      const payload = { productId: ProductId.make(missing), quantity: 1 }
      assert.strictEqual(yield* errorTag(client.orders.create({ payload })), "ProductNotFound")
      assert.strictEqual((yield* send("POST", "/orders", accessToken, payload)).status, 404)
      assert.strictEqual((yield* HttpClient.get("/health/ready")).status, 200)

      for (const method of ["GET", "DELETE"] as const) {
        const { status, text } = yield* send(method, "/orders/not-an-id", accessToken)
        assert.strictEqual(status, 400)
        assert.include(text, "params.id")
      }
      assert.strictEqual((yield* HttpClient.get("/health/ready")).status, 200)
    }),
  )

  it.effect("need a product and a whole quantity of 1 or more", () =>
    Effect.gen(function* () {
      const { client, accessToken } = yield* account("quantities@example.com", "user")
      const { id: productId } = yield* addProduct(500)
      for (const [body, field] of [
        ...[0, -1, 1.5, "1", null, 2 ** 31].map(
          (quantity) => [{ productId, quantity }, "quantity"] as const,
        ),
        [{ productId }, "quantity"],
        [{ quantity: 1 }, "productId"],
        [{ productId: "lamp", quantity: 1 }, "productId"],
      ] as const) {
        const { status, text } = yield* send("POST", "/orders", accessToken, body)
        assert.strictEqual(status, 400, text)
        assert.include(text, `payload.${field}`)
      }
      assert.deepStrictEqual((yield* client.orders.list({ query: {} })).items, [])

      const most = { productId, quantity: 2 ** 31 - 1 }
      const placed = yield* client.orders.create({ payload: most })
      assert.strictEqual(placed.quantity, most.quantity)
    }),
  )

  it.effect("keep the price they were placed at", () =>
    Effect.gen(function* () {
      const { client } = yield* account("prices@example.com", "admin")
      const product = yield* addProduct(1999)
      const payload = { productId: product.id, quantity: 1 }
      const before = yield* client.orders.create({ payload })
      yield* client.products.update({ params: product, payload: { priceCents: 2999 } })
      assert.deepStrictEqual(yield* client.orders.get({ params: before }), before)
      assert.strictEqual(before.unitPriceCents, 1999)
      const after = yield* client.orders.create({ payload })
      assert.strictEqual(after.unitPriceCents, 2999)
    }),
  )

  it.effect("keep their product from being deleted", () =>
    Effect.gen(function* () {
      const { client, accessToken } = yield* account("in-use@example.com", "admin")
      const product = yield* addProduct(500)
      const order = yield* client.orders.create({
        payload: { productId: product.id, quantity: 1 },
      })
      const refused = yield* send("DELETE", `/products/${product.id}`, accessToken)
      assert.strictEqual(refused.status, 409)
      assert.strictEqual(JSON.parse(refused.text)._tag, "ProductInUse")
      assert.deepStrictEqual(yield* client.orders.get({ params: order }), order)

      yield* client.orders.delete({ params: order })
      yield* client.products.delete({ params: product })
    }),
  )

  it.effect("are deleted with the user who placed them", () =>
    Effect.gen(function* () {
      const admin = yield* account("remover@example.com", "admin")
      const leaving = yield* account("leaving@example.com", "user")
      const removed = yield* account("removed@example.com", "user")
      const { id: productId } = yield* addProduct(500)
      const payload = { productId, quantity: 1 }
      const kept = yield* admin.client.orders.create({ payload })
      const gone = [
        yield* leaving.client.orders.create({ payload }),
        yield* removed.client.orders.create({ payload }),
      ]
      yield* leaving.client.users.deleteMe()
      yield* admin.client.users.delete({ params: removed.user })
      for (const order of gone) {
        assert.strictEqual(
          yield* errorTag(admin.client.orders.get({ params: order })),
          "OrderNotFound",
        )
      }
      assert.deepStrictEqual(yield* admin.client.orders.get({ params: kept }), kept)
    }),
  )

  it.effect("answer 404 when the product is deleted at that very moment", () =>
    Effect.gen(function* () {
      const { client } = yield* account("race@example.com", "user")
      const { id: productId } = yield* addProduct(500)
      const sql = yield* SqlClient.SqlClient
      // After the product was read and before the order is saved.
      yield* sql`
        CREATE FUNCTION delete_product() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN DELETE FROM products WHERE id = NEW.product_id; RETURN NEW; END'
      `
      yield* sql`
        CREATE TRIGGER race BEFORE INSERT ON orders
        FOR EACH ROW EXECUTE FUNCTION delete_product()
      `
      const tag = yield* errorTag(client.orders.create({ payload: { productId, quantity: 1 } }))
      yield* sql`DROP TRIGGER race ON orders`
      assert.strictEqual(tag, "ProductNotFound")
    }),
  )

  it.effect("are documented", () =>
    Effect.gen(function* () {
      const openapi = yield* Effect.flatMap(HttpClient.get("/openapi.json"), ({ json }) => json)
      for (const [endpoint, statuses] of [
        ["/orders.get", [200, 400, 401]],
        ["/orders.post", [201, 400, 401, 404, 413]],
        ["/orders/{id}.get", [200, 400, 401, 404]],
        ["/orders/{id}.delete", [204, 400, 401, 404]],
      ] as const) {
        for (const status of statuses) {
          assert.nestedProperty(openapi, `paths.${endpoint}.responses.${status}`)
        }
      }
    }),
  )
})

layer(server)("the order list", (it) => {
  it.effect("is paginated, and each page holds only what its reader may see", () =>
    Effect.gen(function* () {
      const user = yield* account("reader@example.com", "user")
      const other = yield* account("other@example.com", "user")
      const admin = yield* account("admin@example.com", "admin")
      const { id: productId } = yield* addProduct(500)
      const sql = yield* SqlClient.SqlClient
      // Taking turns, so that every page of one user's skips the other's.
      const added = yield* sql<{ id: OrderId; userId: string }>`
        INSERT INTO orders (user_id, product_id, quantity, unit_price_cents, created_at)
        SELECT CASE n % 2 WHEN 0 THEN ${user.user.id}::uuid ELSE ${other.user.id}::uuid END,
          ${productId}::uuid, n, 500,
          timestamptz '2026-01-01 00:00:00Z' + n * interval '1 microsecond'
        FROM generate_series(1, 202) AS n
        RETURNING id, user_id AS "userId"
      `
      const all = added.map(({ id }) => id)
      const own = added.filter(({ userId }) => userId === user.user.id).map(({ id }) => id)
      assert.strictEqual(own.length, 101)

      for (const [{ client }, expected] of [
        [user, own],
        [admin, all],
      ] as const) {
        const first = yield* client.orders.list({ query: {} })
        assert.deepStrictEqual(
          first.items.map(({ id }) => id),
          expected.slice(0, 20),
        )

        const read: Array<OrderId> = []
        let page = yield* client.orders.list({ query: { limit: 100 } })
        assert.strictEqual(page.items.length, 100)
        read.push(...page.items.map(({ id }) => id))
        while (page.nextCursor !== null) {
          page = yield* client.orders.list({ query: { limit: 100, cursor: page.nextCursor } })
          read.push(...page.items.map(({ id }) => id))
        }
        assert.deepStrictEqual(read, expected)
      }

      for (const query of ["limit=101", "limit=0", "cursor=nonsense"]) {
        const { status } = yield* send("GET", `/orders?${query}`, user.accessToken)
        assert.strictEqual(status, 400)
      }
    }),
  )
})
