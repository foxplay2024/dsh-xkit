// 设置页持久化与媒体清单。
// 优先级：设置页保存值（dataDir/settings.json，0600）> cordis config > 默认。
// 代理凭据只存本机文件，界面/接口只回脱敏形态；模型没有任何改设置的工具。
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve, sep, win32 } from "node:path";
import { normalizeConfig } from "./config.js";
import { redactSensitive } from "./redact.js";

export const SETTINGS_KEYS = [
  "proxyUrl", "downloadRegion", "searchDirect", "allowMediaDownload",
  "mediaDir", "mediaMaxFiles", "mediaMaxMB",
];
export const MEDIA_FILES_RANGE = [1, 500];
export const MEDIA_MB_RANGE = [10, 5120];

export function defaultMediaDir(home = homedir(), platform = process.platform) {
  const pathApi = platform === "win32" ? win32 : { join };
  return pathApi.join(home, "Downloads", "dsh-xkit");
}

export function clampInt(value, [min, max], fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// 代理脱敏：保留协议/用户/主机/端口，密码打码。无密码原样（无秘密）。
export function maskProxyUrl(value) {
  const v = String(value || "").trim();
  if (!v) return "";
  try {
    const u = new URL(v);
    if (u.password) u.password = "***";
    return u.toString().replace(/\/$/, "");
  } catch {
    return redactSensitive(v);
  }
}

const SYSTEM_DIRS_POSIX = ["/usr", "/etc", "/bin", "/sbin", "/System", "/Library", "/private/etc", "/var/root"];
const SYSTEM_DIRS_WIN = ["\\windows", "\\program files", "\\program files (x86)", "\\programdata"];

// 媒体目录校验：必须绝对路径；不许文件系统根、家目录本身、系统目录。
// 存在时 realpath 后再查一遍，防符号链接指到系统目录。
export async function validateMediaDir(value, { home = homedir(), platform = process.platform } = {}) {
  const v = String(value || "").trim();
  const pathApi = platform === "win32" ? win32 : { isAbsolute, parse, resolve };
  if (!v) return { ok: true, value: "" }; // 空 = 默认 ~/Downloads/dsh-xkit
  if (!pathApi.isAbsolute(v)) return { ok: false, reason: "存放位置必须是绝对路径" };
  const check = (p) => {
    const norm = platform === "win32" ? p.toLowerCase() : p;
    const root = pathApi.parse(p).root;
    if (p === root) return "不能选文件系统根目录";
    const homeNorm = platform === "win32" ? home.toLowerCase() : home;
    if (norm.replace(/[\\/]+$/, "") === homeNorm.replace(/[\\/]+$/, "")) return "不能直接选家目录，请选一个子文件夹";
    if (platform === "win32") {
      const rest = norm.slice(root.length - 1); // \windows\...
      if (SYSTEM_DIRS_WIN.some((d) => rest === d || rest.startsWith(`${d}\\`))) return "不能选系统目录";
    } else if (SYSTEM_DIRS_POSIX.some((d) => p === d || p.startsWith(`${d}/`))) {
      return "不能选系统目录";
    }
    return null;
  };
  const bad = check(pathApi.resolve(v));
  if (bad) return { ok: false, reason: bad };
  try {
    const real = await realpath(v);
    const badReal = check(real);
    if (badReal) return { ok: false, reason: `该路径实际指向系统目录（${badReal}）` };
    const info = await stat(real);
    if (!info.isDirectory()) return { ok: false, reason: "该路径不是文件夹" };
    return { ok: true, value: real };
  } catch {
    // 不存在：逐级找最近的已存在祖先 realpath 再查，防父级符号链接
    // 把新建目录偷偷落进系统目录/家目录本身。
    const { dirname } = platform === "win32" ? win32 : await import("node:path");
    let ancestor = pathApi.resolve(v);
    const tail = [];
    for (;;) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      tail.unshift(ancestor.slice(parent.length).replace(/^[\\/]+/, ""));
      ancestor = parent;
      try {
        const realAncestor = await realpath(ancestor);
        const joinFn = platform === "win32" ? win32.join : join;
        const joined = tail.reduce((p, seg) => joinFn(p, seg), realAncestor);
        const badJoined = check(joined);
        if (badJoined) return { ok: false, reason: `该路径实际指向系统目录（${badJoined}）` };
        return { ok: true, value: pathApi.resolve(v) }; // 下载时创建
      } catch { /* 继续向上 */ }
    }
    return { ok: true, value: pathApi.resolve(v) };
  }
}

// 把设置页输入归一化成可存的 patch；非法项报错不静默吞。
export async function normalizeSettingsInput(input, current = {}, opts = {}) {
  const src = input && typeof input === "object" ? input : {};
  const out = {};
  const errors = [];
  if ("proxyUrl" in src) {
    const v = typeof src.proxyUrl === "string" ? src.proxyUrl.trim() : "";
    if (v === "__unchanged__") out.proxyUrl = current.proxyUrl || "";
    else if (!v) out.proxyUrl = "";
    else {
      let ok = false, masked = false;
      try {
        const u = new URL(v);
        ok = ["http:", "https:", "socks5:", "socks5h:"].includes(u.protocol);
        masked = decodeURIComponent(u.password || "") === "***";
      } catch { ok = false; }
      if (masked) errors.push("代理密码是脱敏占位符 ***，请重新输入完整代理地址（或不要改动该框直接保存）");
      else if (ok && !/[\s\x00-\x1f\x7f]/.test(v)) out.proxyUrl = v;
      else errors.push("代理地址不合法（只许 http/https/socks5/socks5h URL）");
    }
  }
  if ("downloadRegion" in src) {
    const v = String(src.downloadRegion || "").toLowerCase();
    if (["auto", "cn", "global"].includes(v)) out.downloadRegion = v;
    else errors.push("下载地区不合法");
  }
  if ("searchDirect" in src) {
    const v = String(src.searchDirect || "").toLowerCase();
    if (["allow", "forbid"].includes(v)) out.searchDirect = v;
    else errors.push("直连搜索开关不合法");
  }
  if ("allowMediaDownload" in src) out.allowMediaDownload = src.allowMediaDownload === true;
  if ("mediaDir" in src) {
    const r = await validateMediaDir(src.mediaDir, opts);
    if (r.ok) out.mediaDir = r.value;
    else errors.push(r.reason);
  }
  if ("mediaMaxFiles" in src) out.mediaMaxFiles = clampInt(src.mediaMaxFiles, MEDIA_FILES_RANGE, 20);
  if ("mediaMaxMB" in src) out.mediaMaxMB = clampInt(src.mediaMaxMB, MEDIA_MB_RANGE, 200);
  return { patch: out, errors };
}

export class SettingsStore {
  constructor({ dataDir, baseConfig, home = homedir(), platform = process.platform }) {
    this.dataDir = dataDir;
    this.baseConfig = baseConfig; // cordis config 归一化结果
    this.home = home;
    this.platform = platform;
    this.file = join(dataDir, "settings.json");
    this.saved = {};
    this.warnings = [];
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const key of SETTINGS_KEYS) if (key in parsed) this.saved[key] = parsed[key];
      }
    } catch (err) {
      if (err?.code !== "ENOENT") this.warnings.push("settings.json 读取失败，已按默认配置运行");
    }
    return this;
  }

  // 生效配置：保存值覆盖 cordis config，再走 normalizeConfig 统一校验。
  effectiveConfig() {
    const merged = { ...this.baseConfig, ...this.saved };
    const { config } = normalizeConfig(merged, this.platform);
    if (!config.mediaDir) config.mediaDir = defaultMediaDir(this.home, this.platform);
    return config;
  }

  async save(patch) {
    this.saved = { ...this.saved, ...patch };
    await mkdir(this.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.saved, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, this.file);
    return this.effectiveConfig();
  }

  async reset() {
    this.saved = {};
    await rm(this.file, { force: true });
    return this.effectiveConfig();
  }

  // 给界面的脱敏视图：代理只给脱敏串 + 是否已设密码。
  publicView() {
    const cfg = this.effectiveConfig();
    return {
      proxyUrlMasked: maskProxyUrl(cfg.proxyUrl),
      proxyHasPassword: (() => { try { return Boolean(new URL(cfg.proxyUrl).password); } catch { return false; } })(),
      downloadRegion: cfg.downloadRegion,
      searchDirect: cfg.searchDirect,
      allowMediaDownload: cfg.allowMediaDownload,
      mediaDir: cfg.mediaDir,
      mediaDirIsDefault: !this.saved.mediaDir,
      mediaMaxFiles: cfg.mediaMaxFiles,
      mediaMaxMB: cfg.mediaMaxMB,
    };
  }
}

// ── 媒体清单：只认插件自己下载登记过的文件 ──────────────────────
export function manifestPath(dataDir) { return join(dataDir, "media-manifest.json"); }

export async function readManifest(dataDir) {
  try {
    const parsed = JSON.parse(await readFile(manifestPath(dataDir), "utf8"));
    return Array.isArray(parsed?.files) ? parsed.files.filter((f) => f && f.dir && f.name) : [];
  } catch { return []; }
}

async function writeManifest(dataDir, files) {
  await mkdir(dataDir, { recursive: true });
  const tmp = `${manifestPath(dataDir)}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ files }, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, manifestPath(dataDir));
}

// 下载后登记：只登记普通文件（符号链接不登记、不计数）。
export async function recordDownloads(dataDir, dir, names) {
  const files = await readManifest(dataDir);
  for (const name of names) {
    if (name.includes("/") || name.includes("\\") || name === ".." || name === ".") continue;
    const info = await lstat(join(dir, name)).catch(() => null);
    if (!info?.isFile()) continue;
    const entry = { dir, name, size: info.size, at: new Date().toISOString() };
    const idx = files.findIndex((f) => f.dir === dir && f.name === name);
    if (idx >= 0) files[idx] = entry; else files.push(entry);
  }
  await writeManifest(dataDir, files);
  return files;
}

// 旧版媒体在 dataDir/downloads 且无清单：首次用时把存量登记进清单，
// 否则配额会把旧文件当不存在、清理也删不掉。
export async function seedLegacyManifest(dataDir, dir) {
  const files = await readManifest(dataDir);
  if (files.some((f) => f.dir === dir)) return;
  const { readdir } = await import("node:fs/promises");
  const names = await readdir(dir).catch(() => []);
  if (names.length) await recordDownloads(dataDir, dir, names);
}

// 某目录的已用：只数清单内且仍存在的普通文件。
export async function manifestUsage(dataDir, dir) {
  const files = await readManifest(dataDir);
  let count = 0, bytes = 0;
  const names = [];
  for (const f of files) {
    if (f.dir !== dir) continue;
    const info = await lstat(join(dir, f.name)).catch(() => null);
    if (info?.isFile()) { count += 1; bytes += info.size; names.push(f.name); }
  }
  return { files: count, bytes, names };
}

// 清理：只删清单内、该目录下的文件；清单外用户文件绝不碰。
export async function cleanupDownloads(dataDir, dir) {
  const files = await readManifest(dataDir);
  const kept = [];
  let removed = 0, removedBytes = 0;
  for (const f of files) {
    if (f.dir !== dir) { kept.push(f); continue; }
    if (f.name.includes("/") || f.name.includes("\\") || f.name === "..") continue;
    const target = join(dir, f.name);
    const info = await lstat(target).catch(() => null);
    if (info?.isFile()) {
      await rm(target, { force: true });
      removed += 1; removedBytes += info.size;
    }
    // 已不存在的条目顺手清出清单
  }
  await writeManifest(dataDir, kept);
  return { removed, removedBytes };
}
