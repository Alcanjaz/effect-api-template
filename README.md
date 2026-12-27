# effect-api-template

A REST API on [Effect](https://effect.website) and Postgres, made to be copied. It has the parts most APIs need before they do anything interesting: accounts, roles, migrations, pagination, one error format, generated docs, and tests that run on a real database. A small shop with products, images and orders shows how to build on them, and is easy to delete.

To start a project from it, follow [NEW-PROJECT.md](NEW-PROJECT.md).

## Run it

You need Node 26 and [pnpm](https://pnpm.io/installation).

```bash
git clone https://github.com/Alcanjaz/effect-api-template.git
cd effect-api-template
pnpm install
pnpm dev
```

The API runs on http://localhost:3000, with its docs at http://localhost:3000/docs. There is no database to set up: development uses [PGlite](https://pglite.dev), which is Postgres running inside Node, and keeps its data in `.pglite/`. Product images go to `.uploads/`. Delete both folders to start again.

## Where it comes from

This repository began in 2018 as practice: a shop API on Express and MongoDB, written while following [Academind's Node.js course](https://www.youtube.com/watch?v=0oXYLzuucwE&list=PL55RiY5tL51q4D-B63KBnygU6opNPFk_q). That version is no longer in the git history. It did not age well:

- It no longer starts. An old JWT package needs something that Node 25 removed.
- Ordering a product that didn't exist crashed the whole server. So did `DELETE /orders/` with an id that wasn't one.
- Being logged in was the only check. Any user could delete any account, edit any product, and read everyone's orders.
- An HTML page uploaded as a "PNG" was accepted, then served back as a web page.
- It had no tests, and 56 known vulnerabilities in its packages.

Patching all that would have left little of the original, so in 2026 it was rewritten from nothing with the same features. Each of those bugs now has a test.

## How it is built

```
src/
  main.ts      starts the server
  api.ts       the whole API contract: every module's endpoints
  server.ts    the handlers behind it
  core/        config, database, login checks, errors, pagination, logging, health
  modules/
    users/     accounts and login, kept by every project
    products/  example
    orders/    example
migrations/
test/
bruno/         requests to try by hand
```

A module holds its own endpoints, logic and SQL. `core/` never imports from a module, and `users/` never imports from the examples. The linter enforces both, which is why the shop can be deleted without touching the rest.

The choices behind it, and what they cost:

- **Effect, not Express.** An endpoint is defined once, and that definition validates requests, generates the docs and gives the tests a typed client. Errors are part of each function's type, so the compiler points out the ones nobody handled. The price is that you have to know Effect. The modules used here are also still marked unstable, so every `effect` package is pinned to one exact version.
- **Postgres and plain SQL, not MongoDB.** Orders point at users and products, and the database can enforce that. There is no ORM, so row types are written by hand.
- **PGlite for development and tests.** Nothing to install, and tests get fresh databases in seconds. It runs one query at a time and differs from Postgres in small ways, so CI runs the same tests on both.
- **JWTs that hold only the user id.** The user is loaded on every request, so deleting an account or changing its role works at once. That is one more query per request, and there is no logout on the server: a stolen token works until its hour is over.
- **No build step.** Node 26 runs the TypeScript files as they are. The types are checked separately, by `pnpm check`.
- **oxlint, oxfmt and [tsrs](https://www.npmjs.com/package/tsrs)** for lint, format and types, because they are fast. tsrs is new. If it misbehaves, `tsc` is installed and can take over the typecheck, but the lint rules that need types also run on tsrs.

Every pull request is checked for format, lint and types, tested on PGlite and on Postgres, and built into a container that has to start.

## Settings

The server checks these when it starts. If one is missing or invalid, it stops and names it.

| Setting                    | Default                   | What it does                                                                                                                               |
| -------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT`                     | `3000`                    | Port the server listens on                                                                                                                 |
| `DATABASE_URL`             | none                      | Postgres to use, such as `postgres://user:password@host:5432/name`. Required unless `NODE_ENV` is unset or `development`                   |
| `DATABASE_CA`              | none                      | Certificates to trust for the database instead of the public ones, as PEM text. See [Database](#database)                                  |
| `DATABASE_POOL_SIZE`       | `10`                      | The most connections to the database that one copy of the server opens                                                                     |
| `DATABASE_ACQUIRE_TIMEOUT` | `5 seconds`               | How long a request waits for a connection before it gets a 500. See [Database](#database)                                                  |
| `DATABASE_QUERY_TIMEOUT`   | `30 seconds`              | How long a query may take before Postgres stops it and the request gets a 500. See [Database](#database)                                   |
| `JWT_SECRET`               | generated in development  | Signs access tokens. At least 32 bytes, such as the output of `openssl rand -hex 32`. Required unless `NODE_ENV` is unset or `development` |
| `CORS_ORIGINS`             | none                      | Comma-separated origins that browsers may call the API from                                                                                |
| `TRUSTED_PROXIES`          | none                      | Comma-separated networks of your own proxies, such as `10.0.0.0/8`, or `192.0.2.1/32` for one address. See [Users](#users)                 |
| `UPLOAD_DIR`               | `.uploads` in development | Folder for product images. It must exist and the server must be able to write to it. Required unless `NODE_ENV` is unset or `development`  |
| `PUBLIC_DOCS`              | `false`                   | `true` serves `/docs` and `/openapi.json` outside development. Otherwise both answer 404 there. Development always serves them             |

## Try it by hand

`bruno/` holds a request for every endpoint, for the [Bruno](https://www.usebruno.com) app (tested with version 4.4). Start the API with `pnpm dev`, then in Bruno choose **Open collection**, pick the `bruno/` folder and check that the `local` environment is selected.

Send **Sign up** and **Log in** first. Logging in saves the token for the other requests. **Delete a user** and the requests that change products need an admin, and orders need a product. Becoming an admin takes one extra step: the Docs tab of **Sign up the admin** says how.

The collection has one folder per module, and a last one, `cleanup`, that deletes the product and the account the others use. Its accounts and password are made up, and git tracks them, so don't put real ones there.

## Run it in a container

The image runs as a user without root rights, and needs a Postgres database. Set `DATABASE_URL` and `JWT_SECRET` in your shell, then:

```bash
docker build --tag api .
docker run --rm --env DATABASE_URL api node src/migrate.ts
docker run --detach --name api --publish 3000:3000 --stop-timeout 30 \
  --env DATABASE_URL --env JWT_SECRET \
  --env UPLOAD_DIR=/uploads --volume uploads:/uploads api
```

Inside a container, `localhost` is the container itself, so `DATABASE_URL` needs the database's real host name. It also needs `?sslmode=disable` at the end if that database has no TLS. The server speaks plain HTTP. Put a proxy that handles HTTPS in front of it, and set `TRUSTED_PROXIES` to the address it connects from.

To make someone an admin, run `node src/admin-grant.ts <email>` the way the second command runs the migrations.

When told to stop, the server takes no new connections and gives open requests up to 20 seconds to finish. Docker kills a container after 10 unless told otherwise, hence `--stop-timeout 30`.

## Health checks

- `GET /health/live` answers 200 as long as the server runs. Use it for load balancers, and for anything else that replaces a container when a check fails.
- `GET /health/ready` also asks the database, and answers 503 if that fails or takes more than 2 seconds. Use it to check a deployment: when it answers 200, the new version runs and reaches its database.

Don't point a load balancer at `/health/ready`. In a database outage every copy of the server fails that check at once, so the load balancer would replace healthy containers, and the new ones would fail too.

## Database

Migrations are the numbered files in `migrations/`. Development and tests apply them on start. In production, run them before starting a new version:

```bash
DATABASE_URL=postgres://... pnpm db:migrate
```

Give a new migration the highest number. One numbered below the last applied migration is skipped without a warning.

Outside development, connections to the database always use TLS, and the server's certificate is checked. The end of `DATABASE_URL` can change that:

- `?sslmode=disable` turns TLS off, for a database on the same machine or a private network. Passwords and data then travel in plain text.
- `sslmode=require`, `verify-ca` and `verify-full` all do the same as the default, including the check of the certificate and its host name. In development, where the default is no TLS, they turn it on.
- `sslmode=prefer` and `sslmode=allow` are refused, because they may connect without TLS and not say so.

If the certificate comes from a private CA, as with some hosted databases, put the CA's certificate in `DATABASE_CA`. It holds the text of the file, not its path, and can have several certificates. Setting it turns TLS on in development too, unless the URL has `sslmode=disable`:

```bash
DATABASE_CA="$(cat ca.crt)" DATABASE_URL=postgres://... pnpm db:migrate
```

`DATABASE_ACQUIRE_TIMEOUT` and `DATABASE_QUERY_TIMEOUT` take a number and a unit, such as `500 millis`, `5 seconds` or `2 minutes`. Opening a new connection counts towards the first, and has a limit of its own: 5 seconds, or the number of seconds in `?connect_timeout=` at the end of `DATABASE_URL`. For a database that is slow to accept connections, raise both.

Migrations have no query timeout, because one may rightly take minutes. PGlite has one connection and can't stop a query, so these settings do nothing without `DATABASE_URL`.

## Users

Sign up with `POST /auth/signup` (passwords have 8 to 128 characters) and log in with `POST /auth/login`. Login returns an access token, valid for one hour, to send as `Authorization: Bearer <token>`. In development, tokens also stop working when the server restarts, because it generates a new `JWT_SECRET`. Set one yourself to avoid that.

Nobody can sign up as an admin. Sign up normally, then run:

```bash
pnpm admin:grant ada@example.com
```

This uses the database in `DATABASE_URL`, or the local one in `.pglite/` when that isn't set, and says which one it changed. Only one program can use the local database at a time, so stop `pnpm dev` first. For a production database, also set `NODE_ENV=production`: `DATABASE_URL` is then required, and the connection uses TLS. See [Database](#database).

Each client gets 10 logins per email and 100 in all every 15 minutes, right or wrong, and 20 signups an hour, also counting emails that are taken. After that it gets a 429. The numbers are in `src/modules/users/limits.ts`. The counts are kept in the database, so all copies of the server share them and a restart doesn't reset them. They hold emails and client addresses, and the server deletes them within about a minute of the end of their 15 minutes or hour.

A client is recognised by the address it connects from, or by the first half of it for IPv6, because one IPv6 client usually has all the addresses that share it. Behind a proxy that is the proxy's address, so without `TRUSTED_PROXIES` all clients share one count, and someone could use it up to keep everyone else out. With it, the server takes the client's address from the `X-Forwarded-For` header, but only when the connection comes from one of those networks. The proxy has to add the address it sees to that header, or replace the header with it. List only proxies you run: whoever connects from a trusted network can claim any address.

To protect an endpoint, add `RequireUser` or `RequireAdmin` from `src/core/auth.ts` as middleware. Its handler can then read `CurrentUser`.

## Lists

An endpoint that returns a list, such as `GET /products`, answers with `{ items, nextCursor }`, oldest first, with 20 items a page. Ask for up to 100 with `?limit=`, and for the next page with `?cursor=<nextCursor>`. `nextCursor` is `null` on the last page. `src/core/pagination.ts` does this for any table with an `id` and a creation time.

## Request size

A request body can be up to 100 KiB; a larger one gets a 413 without being read to the end. A client that sends several megabytes before it reads anything may see a closed connection instead. The limit is `defaultBodyLimit` in `src/core/http.ts`. To give one endpoint a different limit, annotate it, and make sure its group has the `RequestErrors` middleware:

```ts
HttpApiEndpoint.post("import", "/import", { payload }).annotate(
  HttpIncomingMessage.MaxBodySize,
  ByteSize.mebibytes(1),
)
```

## The shop

### Products and images

Anyone can read products; only admins can create, change and delete them. A new product is a multipart form with a `name`, a `priceCents` and an `image`, sent with an admin's token:

```bash
curl http://localhost:3000/products -H "Authorization: Bearer $TOKEN" \
  -F name=Lamp -F priceCents=1999 -F image=@lamp.png
```

Names have 1 to 200 characters, without line breaks or tabs, and spaces around them are removed. `PATCH /products/:id` takes a `name`, a `priceCents` or both, and refuses an empty change and any other field.

Images are JPEG or PNG, up to 5 MB, and are recognised by their contents rather than by what the client calls them. The server names the file, and `GET /images/<imageName>` returns it.

They are kept in `UPLOAD_DIR`, on a disk that has to survive restarts and be shared if several copies of the server run. The server doesn't create this folder outside development, because a missing one is more likely a disk that wasn't mounted. To store them elsewhere, write another implementation of `ImageStorage` in `src/modules/products/images.ts`.

### Orders

Ordering needs a login. An order is for one product, with a quantity of 1 or more:

```bash
curl http://localhost:3000/orders -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"productId": "<id>", "quantity": 2}'
```

The order copies the product's price into `unitPriceCents`, so changing the price later doesn't change the order.

Users list, read and delete only their own orders; admins reach everyone's. Someone else's order gets the same 404 as one that doesn't exist.

A product that has orders can't be deleted (409). Deleting a user deletes their orders too.

## Work on it

```bash
pnpm check   # formatting, lint and types
pnpm test
pnpm format  # fix formatting
```

Tests use PGlite. To run them on a Postgres server, set `TEST_DATABASE_URL` to one where they may create databases, with `?sslmode=disable` at the end if it has no TLS. The tests create new ones and delete them afterwards.
