import { join, resolve } from "node:path"
import { NodeFileSystem } from "@effect/platform-node"
import {
  type ByteSize,
  Config,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  type PlatformError,
  type Stream,
} from "effect"
import { SecureRandom } from "effect/crypto"
import { AppConfig } from "../../core/config.ts"
import { ImageName } from "./endpoints.ts"

const signatures = [
  { type: "jpg", bytes: [0xff, 0xd8, 0xff] },
  { type: "png", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
] as const
type ImageType = (typeof signatures)[number]["type"]

/** Which kind of image a file holds, going by its first bytes. */
export const recogniseImage = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const start = yield* Effect.scoped(Effect.flatMap(fs.open(path), (file) => file.readAlloc(8)))
    return Option.flatMap(start, (found) =>
      Option.fromUndefinedOr(
        signatures.find(({ bytes }) => bytes.every((byte, index) => found[index] === byte))?.type,
      ),
    )
  })

/** A new name for an image. It keeps nothing of the name the client sent. */
export const newImageName = (type: ImageType) =>
  ImageName.make(`${SecureRandom.uuidV4Unsafe()}.${type}`)

/** The media type to serve an image with. The name can be trusted, because we made it. */
export const mediaType = (name: ImageName) => (name.endsWith(".png") ? "image/png" : "image/jpeg")

export class InvalidUploadDir extends Data.TaggedError("InvalidUploadDir")<{
  readonly message: string
}> {}

/** Where development keeps images, relative to where `pnpm dev` runs. */
const developmentFolder = ".uploads"

/**
 * The folder in UPLOAD_DIR, once it is known that files can be written there.
 *
 * Only the development folder is created. A missing folder elsewhere is more likely a disk
 * that wasn't mounted, and creating it would put the images somewhere they get lost.
 *
 * The setting is read here and not in core/config.ts, so that it goes when this module does.
 */
const uploadDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const { development } = yield* AppConfig
  const setting = Config.NonEmptyString("UPLOAD_DIR")
  const chosen = yield* development ? Config.option(setting) : Config.map(setting, Option.some)
  const folder = resolve(Option.getOrElse(chosen, () => developmentFolder))
  const probe = join(folder, `.write-test-${SecureRandom.uuidV4Unsafe()}`)
  yield* (Option.isNone(chosen) ? fs.makeDirectory(folder, { recursive: true }) : Effect.void).pipe(
    Effect.andThen(fs.writeFileString(probe, "")),
    Effect.andThen(fs.remove(probe)),
    Effect.mapError(
      ({ message }) =>
        new InvalidUploadDir({
          message: `UPLOAD_DIR must be an existing folder that the server can write to. ${message}`,
        }),
    ),
  )
  return folder
})

/**
 * Keeps the images. This is what to implement for another kind of storage. A failing storage is
 * never the caller's to handle, so it is a defect, which becomes a 500.
 */
export class ImageStorage extends Context.Service<
  ImageStorage,
  {
    /** Stores a copy of the file at `path`. */
    readonly save: (name: ImageName, path: string) => Effect.Effect<void>
    readonly read: (name: ImageName) => Effect.Effect<
      Option.Option<{
        readonly size: ByteSize.ByteSize
        readonly content: Stream.Stream<Uint8Array, PlatformError.PlatformError>
      }>
    >
    /**
     * Deletes an image, if it is there. Failing to is only logged: what the caller wanted has
     * happened by then, and all that is left is a file nobody uses.
     */
    readonly remove: (name: ImageName) => Effect.Effect<void>
  }
>()("products/ImageStorage") {
  /** Files in the folder UPLOAD_DIR. */
  static readonly layerDisk = Layer.effect(
    ImageStorage,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* uploadDir
      return {
        save: (name, path) => Effect.orDie(fs.copyFile(path, join(folder, name))),
        read: (name) => {
          const path = join(folder, name)
          return fs.stat(path).pipe(
            Effect.map(({ size }) => Option.some({ size, content: fs.stream(path) })),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
            Effect.orDie,
          )
        },
        remove: (name) =>
          fs
            .remove(join(folder, name), { force: true })
            .pipe(
              Effect.catch((error) =>
                Effect.logError(`The unused image ${name} couldn't be deleted`, error),
              ),
            ),
      }
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer))
}
