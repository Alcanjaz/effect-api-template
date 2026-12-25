# effect-api-template

A REST API template built on [Effect](https://effect.website) and Postgres, with a small shop as the worked example. It is a rewrite of a 2018 Express and MongoDB tutorial project, and still in progress: today it has the server, API docs and checks, but no database or shop endpoints yet.

## Run it

You need Node 26 and [pnpm](https://pnpm.io/installation).

```bash
pnpm install
pnpm dev
```

The API runs on http://localhost:3000, with its docs at http://localhost:3000/docs.

| Setting        | Default | What it does                                                |
| -------------- | ------- | ----------------------------------------------------------- |
| `PORT`         | `3000`  | Port the server listens on                                  |
| `CORS_ORIGINS` | none    | Comma-separated origins that browsers may call the API from |

## Work on it

```bash
pnpm check   # formatting, lint and types
pnpm test
pnpm format  # fix formatting
```
