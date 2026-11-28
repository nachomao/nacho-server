#!/usr/bin/env node
// napl update check 的 v5 公共 GitHub 源。此进程既不读取 PAT / age 私钥，也不访问旧更新源。
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const modules = here === "/usr/local/lib/nacho-updater" ? here
  : fs.existsSync(path.join(here, "../dist/services/release-proof.cjs")) ? path.join(here, "../dist/services")
  : path.join(here, "../src/services")
const { readLinuxCustomProfile } = require(path.join(modules, "release-proof.cjs"))
const { CHANNELS, OFFICIAL_PROFILE, PRODUCT_FILES, MAX_MANIFEST_BYTES, assetUrl, compareVersions, downloadUrl, releaseTag,
  validateProfile, verifyManifest } = require(path.join(modules, "release-manifest.cjs"))
const githubAssetHosts = new Set(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "github-releases.githubusercontent.com"])

async function bounded(response, max) {
  if (!response.body || Number(response.headers.get("content-length")) > max) throw new Error("GitHub 响应大小无效")
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > max) throw new Error("GitHub 响应大小无效")
    chunks.push(chunk)
  }
  if (!size) throw new Error("GitHub 响应为空")
  return Buffer.concat(chunks)
}

async function publicAsset(file, limit, fetcher) {
  let url = new URL(file)
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== "https:" || !githubAssetHosts.has(url.hostname) || url.port || url.username || url.password) {
      throw new Error("GitHub 制品跳转地址无效")
    }
    const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location")
      await response.body?.cancel()
      if (!location) throw new Error("GitHub 制品跳转地址无效")
      url = new URL(location, url)
      continue
    }
    if (!response.ok) throw new Error(`GitHub 发布证明读取失败（HTTP ${response.status}）`)
    return bounded(response, limit)
  }
  throw new Error("GitHub 制品跳转次数过多")
}

export async function findGitHubServerRelease(channel, profile = OFFICIAL_PROFILE, fetcher = fetch) {
  if (!CHANNELS.includes(channel)) throw new Error("GitHub 发布频道无效")
  const trust = validateProfile(profile)
  const repo = trust.repositories[channel].server
  const releases = []
  for (let page = 1; page <= 10; page++) {
    const response = await fetcher(new URL(`https://api.github.com/repos/${repo}/releases?per_page=50&page=${page}`), {
      redirect: "error", signal: AbortSignal.timeout(15_000), headers: { Accept: "application/vnd.github+json" },
    })
    if (!response.ok) {
      if (response.status === 404 && (channel !== "stable" || trust.id !== "official")) {
        throw new Error("GitHub 仓库未公开或不存在；受限发布请使用有访问权限的面板")
      }
      throw new Error(`GitHub 发布列表读取失败（HTTP ${response.status}）`)
    }
    const results = JSON.parse(await bounded(response, 4 * 1024 * 1024))
    if (!Array.isArray(results)) throw new Error("GitHub 发布列表格式无效")
    for (const item of results) {
      if (item?.draft !== false || item?.prerelease !== (channel !== "stable") || typeof item.tag_name !== "string") continue
      const version = /v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(item.tag_name)?.[1]
      if (!version) continue
      try { if (releaseTag(channel, "server", version, trust) !== item.tag_name) continue }
      catch { continue }
      if (Array.isArray(item.assets) && item.assets.some(({ name }) => name === PRODUCT_FILES.manifest)) {
        releases.push({ version, tag: item.tag_name })
      }
    }
    if (results.length < 50) break
    if (page === 10) throw new Error("GitHub 发布列表超过查询上限")
  }
  const target = releases.sort((a, b) => compareVersions(b.version, a.version))[0]
  if (!target) return null
  const [bytes, signature] = await Promise.all([
    publicAsset(downloadUrl(repo, target.tag, PRODUCT_FILES.manifest), MAX_MANIFEST_BYTES, fetcher),
    publicAsset(downloadUrl(repo, target.tag, PRODUCT_FILES.signature), 64, fetcher),
  ])
  const verified = verifyManifest(bytes, signature, trust, { channel, component: "server", version: target.version, repository: repo, tag: target.tag })
  const { manifest, digest } = verified
  const source = manifest.assets.source
  return { schemaVersion: 5, version: manifest.version, releaseType: channel, channel, access: manifest.access,
    repository: repo, manifestDigest: digest, asset: assetUrl(manifest, source), sha256: source.sha256,
    sizeBytes: source.sizeBytes, requiresPanel: Boolean(source.encrypted), compatibility: manifest.compatibility }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [channel = "stable", source = "official"] = process.argv.slice(2)
    const profile = source === "custom" ? readLinuxCustomProfile() : OFFICIAL_PROFILE
    if (!profile) throw new Error("尚未配置自定义更新信任文件")
    const result = await findGitHubServerRelease(channel, profile)
    if (result?.requiresPanel) console.error("加密源码请在面板解锁并上传已验签明文；Linux 主机不保存测试密钥。")
    if (result) console.log(JSON.stringify(result))
    else console.log("[napl] 暂无可用的 GitHub v5 发布。")
  } catch (error) {
    console.error(`[napl] ${error instanceof Error ? error.message : "GitHub 发布检查失败"}`)
    process.exitCode = 1
  }
}
