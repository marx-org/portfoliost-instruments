// Bounded orchestration of ONLY this test project; never stop/reset the shared stack.
import assert from "node:assert/strict"
import { spawnSync, execFileSync } from "node:child_process"

const base = ["compose", "-p", "pfire-instruments-dataset-test", "-f", "compose.schema-test.yml", "-f", "compose.dataset-test.yml"]
function run(args) {
  const result = spawnSync("docker", [...base, ...args], { stdio: "inherit" })
  if (result.error || result.status !== 0) throw new Error(`Isolated dataset Compose failed: ${args[0]}`)
}
function redisId() {
  return execFileSync("docker", [...base, "exec", "-T", "redis", "redis-cli", "INFO", "server"], { encoding: "utf8" }).match(/^run_id:(.+)$/m)?.[1].trim()
}
try {
  run(["up", "-d", "--build", "--wait", "instruments", "cachest", "redis"])
  run(["run", "--rm", "cold-datasets"])
  const before = redisId(); assert.ok(before)
  run(["stop", "cachest"])
  run(["restart", "redis"])
  run(["up", "-d", "--wait", "redis"])
  const after = redisId(); assert.ok(after); assert.notEqual(after, before, "Redis process must really restart")
  run(["run", "--rm", "--no-deps", "warm-datasets"])
} finally { run(["down"]) }
