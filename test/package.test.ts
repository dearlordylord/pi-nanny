import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { Effect } from "effect"
import { effectTest } from "./effect-test.js"
effectTest(
  "release verifier rejects damage and unsupported targets",
  Effect.sync(() => {
    const directory = mkdtempSync(join(tmpdir(), "nanny-package-"))
    const script = resolve("scripts/verify-package.mjs")
    const loader = resolve("node_modules")
    try {
      mkdirSync(join(directory, "build"))
      const artifacts = ["bun-darwin-arm64", "bun-linux-arm64"].map((target) => {
        const name = `nanny-test-${target}`
        writeFileSync(join(directory, "build", name), "fixture")
        return {
          target,
          name,
          bytes: Buffer.byteLength("fixture"),
          sha256: createHash("sha256").update("fixture").digest("hex")
        }
      })
      writeFileSync(
        join(directory, "build/manifest.json"),
        JSON.stringify({ version: "test", bunVersion: "1.3.14", artifacts })
      )
      const run = () =>
        spawnSync(process.execPath, [script], {
          cwd: directory,
          env: { ...process.env, NODE_PATH: loader },
          encoding: "utf8"
        })
      assert.equal(run().status, 0)
      const artifact = artifacts[0]
      assert.ok(artifact)
      writeFileSync(join(directory, "build", artifact.name), "damage")
      assert.notEqual(run().status, 0)
      writeFileSync(join(directory, "build", artifact.name), "fixture")
      artifact.target = "unsupported"
      writeFileSync(
        join(directory, "build/manifest.json"),
        JSON.stringify({ version: "test", bunVersion: "1.3.14", artifacts })
      )
      assert.notEqual(run().status, 0)
      assert.match(readFileSync(join(directory, "build/manifest.json"), "utf8"), /bun-linux-arm64/u)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
)
