# effect-api-template

A REST API template built on [Effect](https://effect.website) and Postgres, with a small shop as the worked example. It is a rewrite of a 2018 Express and MongoDB tutorial project, and still in progress: today it has the server, database, API docs and checks, but no shop endpoints yet.

## Run it

You need Node 26 and [pnpm](https://pnpm.io/installation).

```bash
pnpm install
pnpm dev
```

The API runs on http://localhost:3000, with its docs at http://localhost:3000/docs. There is no database to set up: development uses [PGlite](https://pglite.dev), which is Postgres running inside Node, and keeps its data in `.pglite/`. Delete that folder to start again.

| Setting        | Default | What it does                                                                                                             |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `PORT`         | `3000`  | Port the server listens on                                                                                               |
| `DATABASE_URL` | none    | Postgres to use, such as `postgres://user:password@host:5432/name`. Required unless `NODE_ENV` is unset or `development` |
| `CORS_ORIGINS` | none    | Comma-separated origins that browsers may call the API from                                                              |

## Database

Migrations are the numbered files in `migrations/`. Development and tests apply them on start. In production, run them before starting a new version:

```bash
DATABASE_URL=postgres://... pnpm db:migrate
```

Give a new migration the highest number. One numbered below the last applied migration is skipped without a warning.

## Work on it

```bash
pnpm check   # formatting, lint and types
pnpm test
pnpm format  # fix formatting
```

Tests use PGlite. To run them on a Postgres server, set `TEST_DATABASE_URL` to one where they may create databases. Each test creates its own and deletes it afterwards.
