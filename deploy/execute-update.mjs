#!/usr/bin/env node
// systemd 路径执行器。安装时复制到 root 拥有的目录；不加载运行中服务可写的代码。
import { createHash, randomUUID, verify } from "node:crypto"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import proofTools from "./release-proof.cjs"

const NACHO_RELEASE_PROTOCOL = 5
const root = "/usr/local/lib/nacho-updater"
const installDir = fs.readFileSync(path.join(root, "install-dir"), "utf8").trim()
const stateRoot = "/var/lib/nacho-updater"
const requestDir = "/var/lib/control-server/update-requests"
const stagingRoot = "/var/lib/control-server/update-staging"
const statusFile = "/var/lib/control-server/update-status/status.json"
const legacyOrigin = process.env.NACHO_UPDATE_ORIGIN || "https://updates.example.invalid"
process.umask(0o077)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nacho-server-update-"))
let requestedVersion = null, requestDirFd, statusDirFd, lockDir

function openDirectory(directory, rootOwned = false) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  if (rootOwned) {
    const stat = fs.fstatSync(fd)
    if (stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
      fs.closeSync(fd)
      throw new Error("升级目录须由 root 持有")
    }
  }
  return fd
}

function readJsonFile(file, limit) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw new Error("升级请求或本机版本文件大小无效")
    const bytes = Buffer.alloc(limit + 1)
    let size = 0, read
    while (size <= limit && (read = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += read
    if (!size || size > limit) throw new Error("升级请求或本机版本文件大小无效")
    return JSON.parse(bytes.subarray(0, size))
  } finally { fs.closeSync(fd) }
}

function status(phase, error = null) {
  const directory = `/proc/self/fd/${statusDirFd}`
  const result = { phase, version: requestedVersion, error, at: new Date().toISOString() }
  const temporary = path.join(directory, `.status-${randomUUID()}`)
  fs.writeFileSync(temporary, JSON.stringify(result), { mode: 0o644, flag: "wx" })
  fs.chmodSync(temporary, 0o644)
  fs.renameSync(temporary, path.join(directory, path.basename(statusFile)))
}

async function download(url, max) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  if (Number(response.headers.get("content-length")) > max || !response.body) throw new Error("下载大小无效")
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > max) throw new Error("下载大小无效")
    chunks.push(Buffer.from(chunk))
  }
  if (!size) throw new Error("下载大小无效")
  return Buffer.concat(chunks)
}

async function downloadArtifact(url, output, sizeBytes, digest) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) })
  if (!response.ok || !response.body) throw new Error(`制品下载 HTTP ${response.status}`)
  const hash = createHash("sha256")
  let size = 0
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length
      if (size > sizeBytes) return callback(new Error("制品超过发布大小"))
      hash.update(chunk)
      callback(null, chunk)
    },
  }), fs.createWriteStream(output, { flags: "wx", mode: 0o600 }))
  if (size !== sizeBytes || hash.digest("hex") !== digest) throw new Error("服务端安装包校验失败")
}

function installArchive(archive, { fromSource = false, legacyChannel = "" } = {}) {
  status("installing")
  const installed = spawnSync("/bin/bash", [path.join(root, "napl"), "update", "install", archive], {
    encoding: "utf8", timeout: 15 * 60_000,
    env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      NAPL_VERIFIED_SOURCE: fromSource ? "1" : "", NAPL_ENTRYPOINT: "/usr/local/bin/napl", NAPL_INSTALL_DIR: installDir,
      NAPL_RELEASE_PUBLIC_KEY: path.join(root, "release-public.pem"),
      NACHO_UPDATE_ORIGIN: legacyChannel ? legacyOrigin : "", NAPL_LEGACY_CHANNEL: legacyChannel },
  })
  if (installed.status !== 0) {
    status(installed.stderr?.includes("已恢复") ? "rolled-back" : "failed", `napl 安装失败（exit=${installed.status ?? "timeout"}）`)
    process.exitCode = 1
  } else status("healthy")
}

function makeTrustedFilesReadable(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const item = path.join(root, entry.name)
    if (entry.isDirectory()) {
      fs.chmodSync(item, 0o755)
      makeTrustedFilesReadable(item)
    } else if (entry.isFile()) {
      // After root-only extraction, runtime metadata must be readable by the service user.
      const mode = fs.statSync(item).mode
      fs.chmodSync(item, (mode & 0o100) !== 0 ? 0o755 : 0o644)
    } else throw new Error("可信构建元数据包含特殊文件")
  }
}

async function buildStagedSource(request, source, { verified, legacyChannel } = {}) {
  const staged = path.join(tmp, "verified-source.tar.gz")
  await proofTools.copyVerifiedSource(stagingRoot, request.stageId, staged, source)
  if (verified) {
    const fd = openDirectory(stateRoot, true)
    try { proofTools.pinReleaseDigest(`/proc/self/fd/${fd}/release-digests`, verified) }
    finally { fs.closeSync(fd) }
  }
  status("building")
  const listing = spawnSync("tar", ["-tzf", staged], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
  const types = spawnSync("tar", ["-tvzf", staged], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
  const allowed = /^(src|deploy|client)(\/[A-Za-z0-9._/-]+)?$|^(package\.json|package-lock\.json|tsconfig\.json)$/
  if (listing.status !== 0 || types.status !== 0 ||
      listing.stdout.split("\n").filter(Boolean).some((name) =>
        name.startsWith("/") || name.split("/").includes("..") || !allowed.test(name.replace(/\/$/, ""))) ||
      types.stdout.split("\n").filter(Boolean).some((line) => !["-", "d"].includes(line[0]))) throw new Error("源码归档包含无效文件")

  const work = path.join(tmp, "source")
  fs.mkdirSync(work)
  const unpack = spawnSync("tar", ["--no-same-owner", "--no-same-permissions", "-xzf", staged, "-C", work], { timeout: 60_000 })
  if (unpack.status !== 0) throw new Error("源码解包失败")
  const manifest = readJsonFile(path.join(work, "package.json"), proofTools.MAX_REQUEST_BYTES)
  if (manifest.name !== "nacho-server" || manifest.version !== requestedVersion) throw new Error("源码版本无效")

  // 特权脚本与验签器只能来自已验签的源码，不能源自构建进程可写的输出目录。
  const trusted = path.join(tmp, "trusted-source")
  fs.mkdirSync(trusted)
  fs.cpSync(path.join(work, "deploy"), path.join(trusted, "deploy"), { recursive: true })
  for (const file of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(work, file), path.join(trusted, file))
  const support = ".nacho-updater"
  const supportFiles = ["release-manifest.cjs", "release-proof.cjs"]
  if (supportFiles.every((file) => fs.existsSync(path.join(work, "src", "services", file)))) {
    fs.mkdirSync(path.join(trusted, support))
    for (const file of supportFiles) fs.copyFileSync(path.join(work, "src", "services", file), path.join(trusted, support, file))
  } else if (verified) throw new Error("v5 源码包缺少独立验签器")

  makeTrustedFilesReadable(trusted)

  const builder = "control"
  const uid = spawnSync("id", ["-u", builder], { encoding: "utf8" })
  const gid = spawnSync("id", ["-g", builder], { encoding: "utf8" })
  if (uid.status !== 0 || gid.status !== 0) throw new Error("构建用户不存在")
  fs.chmodSync(tmp, 0o711)
  fs.chownSync(work, Number(uid.stdout.trim()), Number(gid.stdout.trim()))
  const chown = spawnSync("chown", ["-R", `${builder}:${builder}`, work], { timeout: 60_000 })
  if (chown.status !== 0) throw new Error("构建目录授权失败")
  for (const args of [["ci", "--no-audit", "--no-fund"], ["run", "build"],
    ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]]) {
    const built = spawnSync("runuser", ["-u", builder, "--", "npm", ...args], {
      cwd: work, encoding: "utf8", timeout: 10 * 60_000,
      env: {
        PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: work,
        NPM_CONFIG_CACHE: path.join(work, ".npm-cache"),
      },
    })
    if (built.status !== 0) throw new Error(`服务端源码构建失败（npm ${args.join(" ")}）`)
  }
  const release = path.join(tmp, "release.tar.gz")
  const packed = spawnSync("tar", ["-czf", release, "-C", work, "dist", "node_modules", "-C", trusted,
    "package.json", "package-lock.json", "deploy", ...(fs.existsSync(path.join(trusted, support)) ? [support] : [])], { timeout: 60_000 })
  if (packed.status !== 0) throw new Error("构建包打包失败")
  installArchive(release, { fromSource: true, legacyChannel })
}

async function installLegacy(request) {
  if (Object.hasOwn(request, "proof") || Object.hasOwn(request, "manifestDigest") ||
      (request.schemaVersion !== undefined && ![2, 3, 4].includes(request.schemaVersion)) ||
      typeof requestedVersion !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(requestedVersion) ||
      !Number.isSafeInteger(request.sequence) || request.sequence < 1 ||
      (request.feed !== "recommended" && !["stable", "beta", "alpha"].includes(request.channel)) ||
      !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(legacyOrigin)) throw new Error("旧协议升级请求无效")
  status("downloading")
  const recommended = request.feed === "recommended"
  const indexUrl = recommended ? `${legacyOrigin}/updates/revisions/${request.sequence}/index.json` :
    `${legacyOrigin}/updates/${request.channel}/index.json`
  const pub = fs.readFileSync(path.join(root, "release-public.pem"))
  const [bytes, signature] = await Promise.all([download(indexUrl, 32 * 1024), download(`${indexUrl}.sig`, 128)])
  if (signature.length !== 64 || !verify(null, bytes, pub, signature)) throw new Error("索引签名无效")
  const index = JSON.parse(bytes)
  if (recommended ? index.schemaVersion !== 4 || index.sequence !== request.sequence || index.channel !== undefined :
      ![2, 3].includes(index.schemaVersion) || index.channel !== request.channel || index.sequence < request.sequence) {
    throw new Error("索引序号或升级协议不匹配")
  }
  const item = index.releases?.server
  if (item?.version !== requestedVersion) throw new Error("目标版本与签名索引不匹配")
  if (index.schemaVersion === 4 && (typeof item.releaseType !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(item.releaseType))) {
    throw new Error("服务端发布类型无效")
  }
  if (index.schemaVersion === 3 || index.schemaVersion === 4) {
    const source = item.source
    const expected = `nacho-server-source-${requestedVersion}.tar.gz`
    if (source?.fileName !== expected ||
        source?.url !== `https://github.com/nachomao/nacho-server/releases/download/v${requestedVersion}/${expected}` ||
        !/^[a-f0-9]{64}$/.test(source.sha256) || !Number.isSafeInteger(source.sizeBytes) ||
        source.sizeBytes < 1 || source.sizeBytes > 2 * 1024 ** 3) throw new Error("源码发布无效")
    await buildStagedSource(request, source, { legacyChannel: recommended ? "" : request.channel })
  } else {
    if (item.fileName !== `control-server-${requestedVersion}-linux-x64.tar.gz` ||
        item.url !== `${legacyOrigin}/artifacts/server/${requestedVersion}/${item.sha256}/${item.fileName}` ||
        !/^[a-f0-9]{64}$/.test(item.sha256) ||
        !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 1 || item.sizeBytes > 2 * 1024 ** 3) {
      throw new Error("目标版本不是受信任的服务端发布")
    }
    const archive = path.join(tmp, item.fileName)
    await downloadArtifact(item.url, archive, item.sizeBytes, item.sha256)
    installArchive(archive, { legacyChannel: request.channel })
  }
}

try {
  statusDirFd = openDirectory(path.dirname(statusFile), true)
  requestDirFd = openDirectory(requestDir)
  const requestPath = `/proc/self/fd/${requestDirFd}/request.json`
  lockDir = `/proc/self/fd/${requestDirFd}/.pending`
  let request
  try { request = readJsonFile(requestPath, proofTools.MAX_REQUEST_BYTES) }
  finally { fs.rmSync(requestPath, { force: true }) }
  requestedVersion = typeof request?.version === "string" && request.version.length <= 48 ? request.version : null
  if (request?.schemaVersion === NACHO_RELEASE_PROTOCOL) {
    const installed = readJsonFile(path.join(installDir, "package.json"), proofTools.MAX_REQUEST_BYTES)
    const verified = proofTools.verifyRootRequest(request, installed.version)
    status("downloading")
    await buildStagedSource(request, verified.manifest.assets.source, { verified })
  } else await installLegacy(request)
} catch (error) {
  try { if (statusDirFd !== undefined) status("failed", error instanceof Error ? error.message : "升级执行失败") }
  catch { console.error("无法写入升级状态") }
  process.exitCode = 1
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
  if (lockDir) fs.rmSync(lockDir, { recursive: true, force: true })
  if (requestDirFd !== undefined) fs.closeSync(requestDirFd)
  if (statusDirFd !== undefined) fs.closeSync(statusDirFd)
}
