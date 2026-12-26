import { NodeCrypto } from "@effect/platform-node"
import { Context, Effect, Layer, Option, Redacted, Semaphore } from "effect"
import { Kdf, Password, SecureRandom } from "effect/crypto"
import { SqlClient } from "effect/sql"
import { type User, type UserId, UserLookup } from "../../core/auth.ts"
import { constraintViolation } from "../../core/database.ts"
import { EmailTaken, InvalidCredentials, UserNotFound } from "./endpoints.ts"

/** The same characters can be typed as different bytes on different systems. */
const normalized = (password: Redacted.Redacted) =>
  Redacted.make(Redacted.value(password).normalize("NFC"))

/**
 * How many passwords are hashed at once. Node does it on the same 4 threads that read files and
 * look up host names, and those would wait behind every password if hashing could take them all.
 */
const maxHashes = 2

/**
 * Emails given to these are already lowercase: the Email schema does that. A failing database
 * is never the caller's to handle, so it is a defect, which becomes a 500.
 */
export class Users extends Context.Service<
  Users,
  {
    readonly create: (email: string, password: Redacted.Redacted) => Effect.Effect<User, EmailTaken>
    /** The id of the user with this email and password. */
    readonly authenticate: (
      email: string,
      password: Redacted.Redacted,
    ) => Effect.Effect<UserId, InvalidCredentials>
    readonly find: (id: UserId) => Effect.Effect<Option.Option<User>>
    readonly remove: (id: UserId) => Effect.Effect<void, UserNotFound>
  }
>()("users/Users") {
  static readonly layer = Layer.effect(
    Users,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const passwords = yield* Password.Password
      const hashing = yield* Semaphore.make(maxHashes)
      const columns = sql.literal(`id, email, role, created_at AS "createdAt"`)
      // Checked when the email is unknown, so that takes as long as a wrong password.
      const decoy = yield* passwords.hash(SecureRandom.randomHexUnsafe(32))

      return {
        create: Effect.fnUntraced(function* (email, password) {
          const hash = yield* hashing.withPermit(Effect.orDie(passwords.hash(normalized(password))))
          const [user] = yield* sql<User>`
            INSERT INTO users (email, password_hash) VALUES (${email}, ${hash}) RETURNING ${columns}
          `.pipe(
            Effect.catch((error) =>
              constraintViolation(error)?.constraint === "users_email_key"
                ? Effect.fail(
                    new EmailTaken({ message: "An account with this email already exists" }),
                  )
                : Effect.die(error),
            ),
          )
          return user ?? (yield* Effect.die(new Error("The new user was not returned")))
        }),

        authenticate: Effect.fnUntraced(function* (email, password) {
          const [found] = yield* sql<{ id: UserId; hash: string }>`
            SELECT id, password_hash AS hash FROM users WHERE email = ${email}
          `.pipe(Effect.orDie)
          const matches = yield* hashing.withPermit(
            Effect.orDie(passwords.verify(normalized(password), found?.hash ?? decoy)),
          )
          if (found === undefined || !matches) {
            return yield* new InvalidCredentials({ message: "The email or password is wrong" })
          }
          return found.id
        }),

        find: (id) =>
          sql<User>`SELECT ${columns} FROM users WHERE id = ${id}`.pipe(
            Effect.map(([user]) => Option.fromUndefinedOr(user)),
            Effect.orDie,
          ),

        remove: (id) =>
          sql`DELETE FROM users WHERE id = ${id} RETURNING id`.pipe(
            Effect.orDie,
            Effect.filterOrFail(
              (deleted) => deleted.length > 0,
              () => new UserNotFound({ message: "There is no user with this id" }),
            ),
            Effect.asVoid,
          ),
      }
    }),
  ).pipe(
    Layer.provide(Password.layer({ algorithm: Kdf.argon2id() })),
    Layer.provide([NodeCrypto.layerKdf, NodeCrypto.layerSecureRandom]),
  )
}

/** Lets core/auth.ts load the user a token belongs to. */
export const UserLookupLive = Layer.effect(
  UserLookup,
  Effect.map(Users, ({ find }) => find),
)

/** Makes an existing user an admin, and says whether there was one. For `pnpm admin:grant`. */
export const grantAdmin = Effect.fnUntraced(function* (email: string) {
  const sql = yield* SqlClient.SqlClient
  const granted = yield* sql`UPDATE users SET role = 'admin' WHERE email = ${email} RETURNING id`
  return granted.length > 0
})
