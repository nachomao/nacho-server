"use strict"

// HTTP 和 root 执行器使用同一验证逻辑；信任配置不来自请求、面板或旧更新源。
const { createHash, randomUUID } = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const { Transform } = require("node:stream")
const { pipeline } = require("node:stream/promises")
const { OFFICIAL_PROFILE, compareVersions, decodeProof, repository, sha256, validateProfile, verifyManifest } = require("./release-manifest.cjs")

const CUSTOM_ROOT = "/etc/nacho"
const CUSTOM_FILE = path.join(CUSTOM_ROOT, "release-trust.json")
const MAX_REQUEST_BYTES = 64 * 1024
const STAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function readLinuxCustomProfile() {
  if (process.platform !== "linux") return null
  let fd
  try {
    const directory = fs.lstatSync(CUSTOM_ROOT)
    if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022) !== 0) {
      throw new Error("自定义更新信任目录须由 root 持有且不得由其他用户写入")
    }
    fd = fs.openSync(CUSTOM_FILE, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || stat.size < 1 || stat.size > 16 * 1024) {
      throw new Error("自定义更新信任文件须由 root 持有且不得由其他用户写入")
    }
    const input = JSON.parse(fs.readFileSync(fd, "utf8"))
    if (input.id === "official" || Object.keys(input).some((key) =>
      !["id", "label", "publicKey", "sourceRepositories", "repositories"].includes(key))) {
      throw new Error("自定义更新信任文件字段无效")
    }
    return validateProfile(input)
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/**
 * @param {{manifest: string, signature: string}} proof
 * @param {{version: string}} expected
 * @param {() => any} [loadCustomProfile]
 */
function verifyServerReleaseProof(proof, expected, loadCustomProfile = readLinuxCustomProfile) {
  const { bytes, signature } = decodeProof(proof)
  const target = { component: "server", version: expected.version }
  try {
    return verifyManifest(bytes, signature, OFFICIAL_PROFILE, target)
  } catch {
    const profile = loadCustomProfile()
    if (profile && profile.id !== "official") return verifyManifest(bytes, signature, profile, target)
    throw new Error("发布签名或信任来源无效；自定义来源须先由服务端管理员配置")
  }
}

/** @param {string} directory @param {ReturnType<typeof verifyServerReleaseProof>} verified */
function pinReleaseDigest(directory, verified) {
  const { manifest: { channel, component, version, release }, digest } = verified
  // 同仓、同频道、同组件、同版本必须始终匹配第一次接受的签名原文。
  const identity = sha256(Buffer.from(JSON.stringify([repository(release.repository), channel, component, version])))
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const target = path.join(directory, identity)
  const temporary = path.join(directory, `.${randomUUID()}.tmp`)
  fs.writeFileSync(temporary, `${digest}\n`, { flag: "wx", mode: 0o600 })
  try {
    try {
      fs.linkSync(temporary, target)
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      if (fs.readFileSync(target, "utf8") !== `${digest}\n`) throw new Error("同版本发布清单已变化")
    }
  } finally { fs.rmSync(temporary, { force: true }) }
}

/**
 * @param {{schemaVersion?: number, version: string, stageId?: string, panelVersion: string,
 *   proof: {manifest: string, signature: string}, manifestDigest: string}} request
 * @param {string} currentVersion
 * @param {() => any} [loadCustomProfile]
 */
function verifyRootRequest(request, currentVersion, loadCustomProfile = readLinuxCustomProfile) {
  if (request.schemaVersion !== 5 || !STAGE_ID.test(request.stageId || "") ||
      !/^[a-f0-9]{64}$/.test(request.manifestDigest || "")) throw new Error("v5 升级请求无效")
  const verified = verifyServerReleaseProof(request.proof, { version: request.version }, loadCustomProfile)
  const { manifest, digest } = verified
  if (digest !== request.manifestDigest) throw new Error("升级请求的发布清单摘要不匹配")
  if (compareVersions(manifest.version, currentVersion) <= 0) throw new Error("目标不是更高的服务端版本")
  if (compareVersions(currentVersion, manifest.compatibility.minServerVersion) < 0) throw new Error("当前服务端低于升级所需版本")
  if (compareVersions(request.panelVersion, manifest.compatibility.minPanelVersion) < 0) throw new Error("请先升级面板")
  return verified
}

/**
 * @param {string} stagingRoot @param {string} stageId @param {string} output
 * @param {{sizeBytes: number, sha256: string}} asset
 */
async function copyVerifiedSource(stagingRoot, stageId, output, asset) {
  if (!STAGE_ID.test(stageId)) throw new Error("已上传源码会话无效")
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
  let baseFd, dirFd, fd
  try {
    // 用已打开的目录描述符固定路径；待解包文件是 root 私有的副本，不再读取服务进程可写路径。
    baseFd = fs.openSync(stagingRoot, dirFlags)
    dirFd = fs.openSync(`/proc/self/fd/${baseFd}/${stageId}`, dirFlags)
    fd = fs.openSync(`/proc/self/fd/${dirFd}/payload`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size !== asset.sizeBytes) throw new Error("已上传源码大小无效")
    const hash = createHash("sha256")
    let size = 0
    await pipeline(fs.createReadStream("", { fd, autoClose: false }), new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length
        if (size > asset.sizeBytes) return callback(new Error("已上传源码大小无效"))
        hash.update(chunk)
        callback(null, chunk)
      },
    }), fs.createWriteStream(output, { flags: "wx", mode: 0o600 }))
    if (size !== asset.sizeBytes || hash.digest("hex") !== asset.sha256) throw new Error("已上传源码 SHA-256 或大小不匹配")
  } catch (error) {
    fs.rmSync(output, { force: true })
    throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    if (dirFd !== undefined) fs.closeSync(dirFd)
    if (baseFd !== undefined) fs.closeSync(baseFd)
  }
}

exports.CUSTOM_FILE = CUSTOM_FILE
exports.MAX_REQUEST_BYTES = MAX_REQUEST_BYTES
exports.readLinuxCustomProfile = readLinuxCustomProfile
exports.verifyServerReleaseProof = verifyServerReleaseProof
exports.pinReleaseDigest = pinReleaseDigest
exports.verifyRootRequest = verifyRootRequest
exports.copyVerifiedSource = copyVerifiedSource
