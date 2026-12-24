import { Data, Effect } from "effect"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
class PackageError extends Data.TaggedError("PackageError") {}
Effect.runSync(
  Effect.gen(function* () {
    const bunVersion = "1.3.14"
    const version = spawnSync("bun", ["--version"], { encoding: "utf8" })
    if (version.status !== 0 || version.stdout.trim() !== bunVersion)
      return yield* Effect.fail(new PackageError({ message: `Use Bun ${bunVersion}` }))
    const targets = ["bun-darwin-arm64", "bun-linux-arm64"]
    mkdirSync("build", { recursive: true })
    const manifest = { version: JSON.parse(readFileSync("package.json", "utf8")).version, bunVersion, artifacts: [] }
    for (const target of targets) {
      const name = `nanny-${manifest.version}-${target}`
      const result = spawnSync(
        "bun",
        [
          "build",
          "src/cli.ts",
          "--compile",
          `--target=${target}`,
          "--no-compile-autoload-dotenv",
          "--no-compile-autoload-bunfig",
          "--no-compile-autoload-tsconfig",
          "--no-compile-autoload-package-json",
          `--outfile=build/${name}`
        ],
        { stdio: "inherit" }
      )
      if (result.status !== 0) return yield* Effect.fail(new PackageError({ message: `Compilation failed: ${target}` }))
      const bytes = readFileSync(`build/${name}`)
      manifest.artifacts.push({
        target,
        name,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex")
      })
    }
    writeFileSync("build/manifest.json", `${JSON.stringify(manifest, null, "  ")}\n`)
  })
)
