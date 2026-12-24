import { Data, Effect } from "effect"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
class PackageError extends Data.TaggedError("PackageError") {}
Effect.runSync(
  Effect.gen(function* () {
    const manifest = JSON.parse(readFileSync("build/manifest.json", "utf8"))
    const expected = ["bun-darwin-arm64", "bun-linux-arm64"]
    if (manifest.bunVersion !== "1.3.14" || manifest.artifacts.length !== expected.length)
      return yield* Effect.fail(new PackageError({ message: "Invalid release manifest" }))
    for (const target of expected) {
      const artifact = manifest.artifacts.find((entry) => entry.target === target)
      if (!artifact || artifact.name !== `nanny-${manifest.version}-${target}`)
        return yield* Effect.fail(new PackageError({ message: "Invalid artifact name" }))
      const bytes = readFileSync(`build/${artifact.name}`)
      if (bytes.length !== artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256)
        return yield* Effect.fail(new PackageError({ message: `Damaged artifact: ${target}` }))
    }
  })
)
