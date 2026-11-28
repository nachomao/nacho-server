import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import test from "node:test"
import express from "express"

test("GitHub v5 分块升级只使用签名证明，绑定明文制品与版本，提交后离线分发 Agent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nacho-github-stage-"))
  process.env.DATABASE_PATH = path.join(root, "test.db")
  process.env.ARTIFACTS_PATH = path.join(root, "artifacts")
  process.env.NACHO_PROTECTED_AGENT_MIN_VERSION = "1.2.2"
  const noLegacy = async (): Promise<never> => { throw new Error("旧更新源不可用，也不应被调用") }
  const stageApi = await import("../services/update-staging")
  const { db, initSchema } = await import("../db")
  try {
    initSchema()
    assert.equal(typeof stageApi.createGitHubStage, "function", "提供独立的 v5 阶段创建入口")
    const { verifyServerReleaseProof, verifyRootRequest } = await import("../services/release-proof.cjs")
    const { readAgentRelease, queueAgentUpdates } = await import("../services/agent-updates")
    const { syncAgentRelease } = await import("../services/agent-release-sync")
    const { runtimeInfo } = await import("../services/product-updates")
    const { registerClient } = await import("../services/clients")
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    const profile = {
      id: "test-org", publicKey: publicKey.export({ format: "pem", type: "spki" }).toString(),
      sourceRepositories: { panel: "test-org/panel", server: "test-org/server" },
      repositories: {
        stable: { panel: "test-org/panel", server: "test-org/server" },
        beta: { panel: "test-org/panel-beta", server: "test-org/server-beta" },
        alpha: { panel: "test-org/panel-alpha", server: "test-org/server-alpha" },
      },
    }
    const verifyProof: typeof verifyServerReleaseProof = (proof, expected) =>
      verifyServerReleaseProof(proof, expected, () => profile)
    const version = "9.0.1"
    const plain = Buffer.from("fixture v5 Agent plaintext")
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
    const asset = (fileName: string) => ({ fileName, sizeBytes: plain.length, sha256: digest(plain),
      encrypted: { fileName: `${fileName}.age`, sizeBytes: plain.length + 64, sha256: "c".repeat(64) } })
    const release = {
      schemaVersion: 5, channel: "beta", component: "server", version,
      source: { repository: "test-org/server", commit: "b".repeat(40) },
      release: { repository: "test-org/server-beta", tag: `beta-server-v${version}` }, access: "key",
      title: "预览测试", notes: " fixture ",
      compatibility: { minPanelVersion: "0.2.4", minServerVersion: "1.0.0", minAgentVersion: "1.0.0" },
      assets: { source: asset(`nacho-server-source-${version}.tar.gz`), agent: asset(`nacho-agent-${version}-win-x64.exe`) },
    }
    const makeProof = (contents: unknown) => {
      const bytes = Buffer.from(JSON.stringify(contents))
      return { manifest: bytes.toString("base64"), signature: sign(null, bytes, privateKey).toString("base64") }
    }
    const proof = makeProof(release)
    const stableVersion = "9.0.0"
    const publicAsset = (fileName: string) => ({ fileName, sizeBytes: plain.length, sha256: digest(plain) })
    const stable = { ...release, version: stableVersion, channel: "stable", access: "public",
      release: { repository: "test-org/server", tag: `stable-server-v${stableVersion}` },
      assets: { source: publicAsset(`nacho-server-source-${stableVersion}.tar.gz`), agent: publicAsset(`nacho-agent-${stableVersion}-win-x64.exe`) } }

    assert.equal(runtimeInfo().capabilities.productUpdatesV5, true)
    await assert.rejects(stageApi.createGitHubStage("agent", version, proof), /签名|信任/, "不能使用调用方没有预置的签名")
    await assert.rejects(stageApi.createGitHubStage("agent", version, makeProof({ ...release,
      release: { ...release.release, repository: "other-org/server-beta" },
    }), verifyProof), /签名|信任|仓库/)
    await assert.rejects(stageApi.createGitHubStage("agent", version, makeProof({ ...release,
      compatibility: { ...release.compatibility, minServerVersion: "99.0.0" },
    }), verifyProof), /先升级服务端/)

    const stage = await stageApi.createGitHubStage("agent", version, proof, verifyProof)
    assert.equal(stage.schemaVersion, 5)
    assert.equal(stage.manifestDigest, digest(Buffer.from(proof.manifest, "base64")))
    assert.equal(stage.sizeBytes, plain.length, "只接收签名明文大小，不接受密文")
    assert.equal(stage.sha256, digest(plain))
    assert.equal("proof" in stage, false)
    const stageFile = path.join(root, "update-staging", stage.id, "stage.json")
    assert.deepEqual(JSON.parse(fs.readFileSync(stageFile, "utf8")).proof, proof)
    await assert.rejects(stageApi.createGitHubStage("agent", version, makeProof({ ...release, title: "同版本替换" }), verifyProof), /同版本/)

    const rootRequest = { schemaVersion: 5, version, stageId: stage.id, panelVersion: "0.2.4", proof, manifestDigest: stage.manifestDigest }
    assert.equal(verifyRootRequest(rootRequest, "1.2.1", () => profile).manifest.assets.source.fileName, release.assets.source.fileName)
    assert.throws(() => verifyRootRequest(rootRequest, "1.2.1", () => null), /签名或信任/)
    assert.throws(() => verifyRootRequest({ ...rootRequest, manifestDigest: "a".repeat(64) }, "1.2.1", () => profile), /摘要不匹配/)
    assert.throws(() => verifyRootRequest(rootRequest, version, () => profile), /更高的服务端版本/)

    const publicStage = await stageApi.createGitHubStage("agent", stableVersion, makeProof(stable), verifyProof)
    await stageApi.appendStage(publicStage.id, 0, Readable.from([plain]), plain.length)
    assert.equal((await stageApi.commitStage(publicStage.id, "0.2.4", noLegacy, verifyProof)).phase, "ready")

    const corrupt = await stageApi.createGitHubStage("agent", version, proof, verifyProof)
    await stageApi.appendStage(corrupt.id, 0, Readable.from([Buffer.alloc(plain.length)]), plain.length)
    await assert.rejects(stageApi.commitStage(corrupt.id, "0.2.4", noLegacy, verifyProof), /哈希或大小/)
    await stageApi.appendStage(stage.id, 0, Readable.from([plain]), plain.length)
    await assert.rejects(stageApi.commitStage(stage.id, "0.2.3", noLegacy, verifyProof), /先升级面板/)
    assert.equal((await stageApi.commitStage(stage.id, "0.2.4", noLegacy, verifyProof)).phase, "ready")
    assert.equal((await stageApi.commitStage(stage.id, "0.2.4", noLegacy, verifyProof)).phase, "ready")
    assert.equal(readAgentRelease().fileName, release.assets.agent.fileName)
    assert.equal(fs.existsSync(path.join(root, "artifacts", "windows", release.assets.agent.fileName)), false)
    assert.deepEqual(await syncAgentRelease(true), { version, updated: false }, "旧源离线不影响已提交的 v5 制品")

    const eligible = registerClient({ os: "Windows", version: "1.2.2", name: "支持受限制品" })
    const legacy = registerClient({ os: "Windows", version: "1.2.1", name: "旧客户端" })
    const unselected = registerClient({ os: "Windows", version: "1.2.2", name: "未下发" })
    const queued = queueAgentUpdates("clients", [eligible.client.id, legacy.client.id])
    assert.equal(queued.release.sha256, digest(plain))
    assert.deepEqual(queued.queued[0].payload, { targetVersion: version, fileName: release.assets.agent.fileName, sha256: digest(plain), sizeBytes: plain.length })
    assert.deepEqual(queued.skipped, [{ clientId: legacy.client.id, reason: "protected-download-unsupported" }])

    const app = express()
    const { artifactRouter } = await import("../routes/artifacts")
    app.use(artifactRouter)
    const listener = app.listen(0, "127.0.0.1")
    try {
      await new Promise<void>((resolve) => listener.once("listening", resolve))
      const address = listener.address()
      assert.ok(typeof address === "object" && address)
      const base = `http://127.0.0.1:${address.port}/agent/downloads/windows`
      const publicLatest = await fetch(`${base}/latest.json`)
      assert.equal((await publicLatest.json() as { version: string }).version, stableVersion)
      const publicFile = await fetch(`${base}/${stable.assets.agent.fileName}`)
      assert.deepEqual(Buffer.from(await publicFile.arrayBuffer()), plain)
      const requestProtected = (token = "") => fetch(`${base}/${release.assets.agent.fileName}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      })
      assert.equal((await requestProtected()).status, 401)
      assert.equal((await requestProtected(unselected.token)).status, 403)
      const protectedFile = await requestProtected(eligible.token)
      assert.equal(protectedFile.headers.get("cache-control"), "private, no-store")
      assert.deepEqual(Buffer.from(await protectedFile.arrayBuffer()), plain)
    } finally { await new Promise<void>((resolve) => listener.close(() => resolve())) }
  } finally {
    db.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
