# Start a new project

These steps turn a copy of this template into your own project, without the shop. You need Node 26 and [pnpm](https://pnpm.io/installation).

## 1. Make a copy

On GitHub, choose **Use this template** and then **Create a new repository**, and clone the result. To start without GitHub:

```bash
git clone --depth 1 https://github.com/Alcanjaz/effect-api-template.git my-api
cd my-api
rm -rf .git
git init --initial-branch main
```

Check that it works before you change anything:

```bash
pnpm install
pnpm check
pnpm test
```

Then commit it, so that every change you make from here shows up in `git diff`:

```bash
git add .
git commit -m "Start from effect-api-template"
```

After **Use this template** there is nothing to commit yet.

## 2. Rename it

- `package.json`: `name`, `description`, `author` and `license`.
- `LICENSE`: this template's ISC license. Keep its notice with the code you copied, and add your own license for the rest.
- `src/api.ts`: the title `Shop API`, which the docs page shows.
- `bruno/opencollection.yml`: `Shop API`, twice.
- `CLAUDE.md`: it points to the notes of this template's author. Write your own instructions for coding agents, or delete the file.

## 3. Remove the shop

Delete its files:

```bash
rm -r src/modules/products src/modules/orders
rm test/products.test.ts test/orders.test.ts
rm migrations/0002_products.ts migrations/0003_orders.ts
rm -r bruno/products bruno/orders bruno/cleanup/delete-a-product.yml
```

If you have run `pnpm dev` in this copy, delete its data too. The old database still has the shop's tables, and remembers four migrations: it would skip a new one numbered `0004` or lower without a warning.

```bash
rm -rf .pglite .pglite.lock .uploads
```

Then take the shop out of the files that stay.

**`src/api.ts`**: delete the two imports from `./modules/orders/` and `./modules/products/`, and their groups:

```ts
export const Api = HttpApi.make(apiId)
  .add(HealthGroup, AuthGroup, UsersGroup)
  .annotate(OpenApi.Title, "My API")
```

**`src/server.ts`**: delete the same two imports, and their modules:

```ts
const Handlers = Layer.mergeAll(HealthHandlers).pipe(Layer.provideMerge(UsersModule))
```

**`test/support.ts`**: in `testServer`, delete `UPLOAD_DIR: tmpdir(), `, and at the top the import of `tmpdir`.

**`Dockerfile`**: delete the line that creates `/uploads` and the comment above it.

**`.github/workflows/ci.yml`**: in the `image` job, delete `--env UPLOAD_DIR=/uploads --volume uploads:/uploads`. The `api` after it stays.

**`.gitignore`**: delete `.uploads/`.

**`.oxlintrc.json`**: `users/` may not import from `**/products/**` and `**/orders/**`. Replace those two with your own modules as you add them.

**`bruno/`**: the descriptions in `opencollection.yml`, `cleanup/folder.yml` and `cleanup/delete-my-account.yml` still mention products and orders.

**`README.md`**: write your own introduction, and delete "Where it comes from" and "The shop". `UPLOAD_DIR`, `.uploads/` and the example modules also come up in the other sections.

Now check the result:

```bash
pnpm format
pnpm check
pnpm test
```

To find what is left of the shop:

```bash
git grep -niwE "shop|products?|orders|uploads" -- ":!test" ":!NEW-PROJECT.md"
```

A comment in `src/core/pagination.ts` uses orders as its example, which is fine to keep. The tests are left out of the search because some have made-up addresses such as `shop.example`.

Commit the result.

## 4. Make the first admin

Nobody can sign up as an admin. Start `pnpm dev` and sign up:

```bash
curl http://localhost:3000/auth/signup -H "Content-Type: application/json" \
  -d '{"email": "ada@example.com", "password": "made-up-password"}'
```

Stop `pnpm dev`, because only one program can use the local database at a time. Then run:

```bash
pnpm admin:grant ada@example.com
```

In production, sign up the same way, then run the command with that database. `NODE_ENV=production` makes it connect with TLS, as the server does:

```bash
NODE_ENV=production DATABASE_URL=postgres://... pnpm admin:grant ada@example.com
```

## 5. Turn on the repository settings

GitHub doesn't copy settings from a template. Push first, so that the checks have run once and GitHub knows their names. Then, in the repository's **Settings**:

- **Protect `main`.** Under **Rules > Rulesets**, add a branch ruleset for the default branch that requires a pull request and these status checks: `check`, `test-pglite`, `test-postgres` and `image`. Leave out `audit`, so that a new advisory doesn't block unrelated work. Until this is on, a failing check doesn't stop anyone from merging.
- **Turn on secret scanning** and push protection, under **Advanced Security**.

Both are free for public repositories. Private ones may need a paid plan.

## 6. Add your first module

Copy the shape of `src/modules/users/`: `endpoints.ts` says what the API accepts and returns, `handlers.ts` connects that to the logic, and the logic and SQL have a file of their own. Then:

- Add its group to `src/api.ts` and its handlers to `src/server.ts`, next to `HealthHandlers`.
- Add its migration to `migrations/` with the highest number, which is `0005_<name>.ts` for your first one. Don't fill the gap that the shop left: a number below the last applied migration is skipped without a warning.
- Add its tests in `test/`. `account` in `test/support.ts` gives you a logged-in user or admin.

The shop is the longer example, with lists, uploads and references between tables. It stays readable in the [template](https://github.com/Alcanjaz/effect-api-template). `src/core/pagination.ts` was tested through the shop, so test your first list endpoint well.

Last, delete this file and the README's link to it.
