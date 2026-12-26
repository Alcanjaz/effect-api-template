# effect-api-template

A REST API template built on [Effect](https://effect.website) and Postgres, with a small shop as the worked example. It is a rewrite of a 2018 Express and MongoDB tutorial project, and still in progress: the API is complete, but there is no container image yet.

## Run it

You need Node 26 and [pnpm](https://pnpm.io/installation).

```bash
pnpm install
pnpm dev
```

The API runs on http://localhost:3000, with its docs at http://localhost:3000/docs. There is no database to set up: development uses [PGlite](https://pglite.dev), which is Postgres running inside Node, and keeps its data in `.pglite/`. Product images go to `.uploads/`. Delete both folders to start again.

| Setting        | Default                   | What it does                                                                                                                               |
| -------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT`         | `3000`                    | Port the server listens on                                                                                                                 |
| `DATABASE_URL` | none                      | Postgres to use, such as `postgres://user:password@host:5432/name`. Required unless `NODE_ENV` is unset or `development`                   |
| `JWT_SECRET`   | generated in development  | Signs access tokens. At least 32 bytes, such as the output of `openssl rand -hex 32`. Required unless `NODE_ENV` is unset or `development` |
| `CORS_ORIGINS` | none                      | Comma-separated origins that browsers may call the API from                                                                                |
| `UPLOAD_DIR`   | `.uploads` in development | Folder for product images. It must exist and the server must be able to write to it. Required unless `NODE_ENV` is unset or `development`  |

## Try it by hand

`bruno/` holds a request for every endpoint, for the [Bruno](https://www.usebruno.com) app (tested with version 4.4). Start the API with `pnpm dev`, then in Bruno choose **Open collection**, pick the `bruno/` folder and check that the `local` environment is selected.

Send **Sign up** and **Log in** first. Logging in saves the token for the other requests. **Delete a user** and the requests that change products need an admin, and orders need a product. Becoming an admin takes one extra step: the Docs tab of **Sign up the admin** says how.

The collection has one folder per module, and a last one, `cleanup`, that deletes the product and the account the others use. Its accounts and password are made up, and git tracks them, so don't put real ones there.

## Database

Migrations are the numbered files in `migrations/`. Development and tests apply them on start. In production, run them before starting a new version:

```bash
DATABASE_URL=postgres://... pnpm db:migrate
```

Give a new migration the highest number. One numbered below the last applied migration is skipped without a warning.

## Users

Sign up with `POST /auth/signup` (passwords have 8 to 128 characters) and log in with `POST /auth/login`. Login returns an access token, valid for one hour, to send as `Authorization: Bearer <token>`. In development, tokens also stop working when the server restarts, because it generates a new `JWT_SECRET`. Set one yourself to avoid that.

Nobody can sign up as an admin. Sign up normally, then run:

```bash
pnpm admin:grant ada@example.com
```

This uses the database in `DATABASE_URL`, or the local one in `.pglite/` when that isn't set, and says which one it changed. Only one program can use the local database at a time, so stop `pnpm dev` first. With `NODE_ENV=production`, `DATABASE_URL` is required.

Each client gets 10 logins per email every 15 minutes, right or wrong. The count is kept in memory, so several copies of the server count separately. A client is recognised by the address it connects from, or by the first half of it for IPv6, because one IPv6 client usually has all the addresses that share it. Behind a proxy that is the proxy's address, so all clients share one count per email, and someone could use it up to keep a user from logging in.

To protect an endpoint, add `RequireUser` or `RequireAdmin` from `src/core/auth.ts` as middleware. Its handler can then read `CurrentUser`.

## Products and images

Anyone can read products; only admins can create, change and delete them. A new product is a multipart form with a `name`, a `priceCents` and an `image`, sent with an admin's token:

```bash
curl http://localhost:3000/products -H "Authorization: Bearer $TOKEN" \
  -F name=Lamp -F priceCents=1999 -F image=@lamp.png
```

Names have 1 to 200 characters, without line breaks or tabs, and spaces around them are removed. `PATCH /products/:id` takes a `name`, a `priceCents` or both, and refuses an empty change and any other field.

Images are JPEG or PNG, up to 5 MB, and are recognised by their contents rather than by what the client calls them. The server names the file, and `GET /images/<imageName>` returns it.

They are kept in `UPLOAD_DIR`, on a disk that has to survive restarts and be shared if several copies of the server run. The server doesn't create this folder outside development, because a missing one is more likely a disk that wasn't mounted. To store them elsewhere, write another implementation of `ImageStorage` in `src/modules/products/images.ts`.

## Orders

Ordering needs a login. An order is for one product, with a quantity of 1 or more:

```bash
curl http://localhost:3000/orders -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"productId": "<id>", "quantity": 2}'
```

The order copies the product's price into `unitPriceCents`, so changing the price later doesn't change the order.

Users list, read and delete only their own orders; admins reach everyone's. Someone else's order gets the same 404 as one that doesn't exist.

A product that has orders can't be deleted (409). Deleting a user deletes their orders too.

## Lists

`GET /products` and `GET /orders` return `{ items, nextCursor }`, oldest first, with 20 items a page. Ask for up to 100 with `?limit=`, and for the next page with `?cursor=<nextCursor>`. `nextCursor` is `null` on the last page. `src/core/pagination.ts` does this for any table with an `id` and a creation time.

## Request size

A request body can be up to 100 KiB; a larger one gets a 413 without being read to the end. A client that sends several megabytes before it reads anything may see a closed connection instead. The limit is `defaultBodyLimit` in `src/core/http.ts`. To give one endpoint a different limit, annotate it, and make sure its group has the `RequestErrors` middleware:

```ts
HttpApiEndpoint.post("import", "/import", { payload }).annotate(
  HttpIncomingMessage.MaxBodySize,
  ByteSize.mebibytes(1),
)
```

## Work on it

```bash
pnpm check   # formatting, lint and types
pnpm test
pnpm format  # fix formatting
```

Tests use PGlite. To run them on a Postgres server, set `TEST_DATABASE_URL` to one where they may create databases. Each test creates its own and deletes it afterwards.
