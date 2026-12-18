// uv 探测 / 按出口 IP 选源下载 / Python 3.12 与 venv bootstrap。
// 安全底线：绝不执行 installer 脚本；只下载固定版本压缩包/wheel，
// 内嵌 SHA256 校验通过才解压；镜像只当传输通道。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, sep, win32 } from "node:path";
import { extractUv } from "./archive.js";
import { isPrivateHost } from "./config.js";
import { buildUvEnv, inheritedProxyFromEnv } from "./env.js";
import { acquireBootstrapLock } from "./lock.js";
import { createProxyFetch } from "./proxyFetch.js";
import { redactSensitive } from "./redact.js";
import { runProcess } from "./runner.js";

// 插件版本以 package.json 为准（marker 记它，升级后重跑冒烟）。
export const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "0.1.3";
  } catch { return "0.1.3"; }
})();

export const UV_VERSION = "0.14.0";
export const MIN_UV_VERSION = "0.11.0";
export const PYTHON_VERSION = "3.12";

// 固定版本资产与内嵌哈希（2026-12-18 从官方 sha256.sum 与 PyPI 核对；
// Windows 两项同日核对：release zip 哈希对官方 sha256.sum，
// wheel 哈希对 PyPI JSON digests，zip 内为根目录 uv.exe/uvx.exe/uvw.exe）。
export const PLATFORMS = Object.freeze({
  "darwin-arm64": {
    triple: "aarch64-apple-darwin", assetKind: "tar.gz", exeSuffix: "",
    assetSha256: "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1",
    wheelTag: "macosx_11_0_arm64",
    wheelSha256: "facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee",
  },
  "darwin-x64": {
    triple: "x86_64-apple-darwin", assetKind: "tar.gz", exeSuffix: "",
    assetSha256: "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45",
    wheelTag: "macosx_10_12_x86_64",
    wheelSha256: "278b26679b8213678e50c675d44fe374086ae4451c10503021fba1745af1317f",
  },
  "linux-x64-gnu": {
    triple: "x86_64-unknown-linux-gnu", assetKind: "tar.gz", exeSuffix: "",
    assetSha256: "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9",
    wheelTag: "manylinux2014_x86_64.manylinux_2_17_x86_64",
    wheelSha256: "db600d1278ae358b79cad74f956e1e147a9d234303dbf67c2749bb9f0446bb66",
  },
  "linux-arm64-gnu": {
    triple: "aarch64-unknown-linux-gnu", assetKind: "tar.gz", exeSuffix: "",
    assetSha256: "8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef",
    wheelTag: "manylinux2014_aarch64.manylinux_2_17_aarch64.musllinux_1_1_aarch64",
    wheelSha256: "8e0f49f43a6b8dffa1101e53543e751f8ef2b89e2554b820dfd556bc4a4ae3c3",
  },
  "linux-x64-musl": {
    triple: "x86_64-unknown-linux-musl", assetKind: "tar.gz", exeSuffix: "",
    assetSha256: "faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08",
    wheelTag: "musllinux_1_1_x86_64",
    wheelSha256: "f8931a38a233d76dcd5ce36056d53d5e9cd3d68b0eecbd8a4efdf059abdd731c",
  },
  "win32-x64": {
    triple: "x86_64-pc-windows-msvc", assetKind: "zip", exeSuffix: ".exe",
    assetSha256: "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f",
    wheelTag: "win_amd64",
    wheelSha256: "bf2aa77b0798ddc74520593c4a89f37deca603761eec08a792587a934f42ecb3",
  },
  "win32-arm64": {
    triple: "aarch64-pc-windows-msvc", assetKind: "zip", exeSuffix: ".exe",
    assetSha256: "8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404",
    wheelTag: "win_arm64",
    wheelSha256: "f16a8c333b11056609b5827f2ea7fe863fd73b6110cc8626bcb4ff1e848f34c5",
  },
  "linux-arm64-musl": {
    triple: "aarch64-unknown-linux-musl", assetKind: "tar.gz", exeSuffix: "",
    assetSha256: "b2e6fd5c9810c7a510850c23d53b673c46c38cbdf88c20c20a4e2f2fcc6c699c",
    wheelTag: "manylinux2014_aarch64.manylinux_2_17_aarch64.musllinux_1_1_aarch64",
    wheelSha256: "8e0f49f43a6b8dffa1101e53543e751f8ef2b89e2554b820dfd556bc4a4ae3c3",
  },
});

export class BootstrapError extends Error {
  constructor(message, { code = "env_missing", hint = "", retryable = true } = {}) {
    super(message);
    this.name = "BootstrapError";
    this.code = code; this.hint = hint; this.retryable = retryable;
  }
}

export function detectMusl({ report = null, osRelease = "" } = {}) {
  if (/^ID="?alpine"?$/m.test(osRelease)) return true;
  const header = report?.header;
  if (header && !header.glibcVersionRuntime) return true;
  return false;
}

export function platformKey({ platform = process.platform, arch = process.arch, musl = false } = {}) {
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) return `darwin-${arch}`;
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    return `linux-${arch}-${musl ? "musl" : "gnu"}`;
  }
  if (platform === "win32" && (arch === "arm64" || arch === "x64")) return `win32-${arch}`;
  return null;
}

// venv 解释器路径：Windows 是 venv/Scripts/python.exe，其余 venv/bin/python。
export function venvPythonPath(dataDir, platform = process.platform) {
  const pathApi = platform === "win32" ? win32 : { join };
  return platform === "win32"
    ? pathApi.join(dataDir, "venv", "Scripts", "python.exe")
    : join(dataDir, "venv", "bin", "python");
}

// Microsoft Store 的 python.exe 占位程序（WindowsApps 下）：跑它只会
// 打开商店，不能当系统 Python。uv python find 若给出它，按没有处理。
export function isStorePythonStub(path) {
  return /\\WindowsApps\\python(3(\.\d+)?)?\.exe$/i.test(String(path || "").trim());
}

export async function currentPlatform() {
  let musl = false;
  if (process.platform === "linux") {
    let osRelease = "";
    try { osRelease = await readFile("/etc/os-release", "utf8"); } catch { /* 无则靠 report */ }
    let report = null;
    try { report = process.report?.getReport?.(); } catch { /* 忽略 */ }
    musl = detectMusl({ report, osRelease });
  }
  const key = platformKey({ musl });
  if (!key) {
    throw new BootstrapError(
      `不支持的平台 ${process.platform}/${process.arch}（只支持 macOS、Linux、Windows 的 arm64/x64）`,
      { retryable: false, hint: "请在 macOS、Linux 或 Windows 上使用 dsh-xkit" },
    );
  }
  return { key, ...PLATFORMS[key] };
}

export function assetName(plat) { return `uv-${plat.triple}.${plat.assetKind === "zip" ? "zip" : "tar.gz"}`; }
export function wheelName(plat) { return `uv-${UV_VERSION}-py3-none-${plat.wheelTag}.whl`; }

export function parseUvVersion(text) {
  const m = String(text || "").match(/uv\s+(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a, b) {
  const pa = Array.isArray(a) ? a : parseUvVersion(`uv ${a}`);
  const pb = Array.isArray(b) ? b : parseUvVersion(`uv ${b}`);
  for (let i = 0; i < 3; i++) {
    if ((pa?.[i] ?? 0) !== (pb?.[i] ?? 0)) return (pa?.[i] ?? 0) - (pb?.[i] ?? 0);
  }
  return 0;
}

export function versionAtLeast(versionText, min = MIN_UV_VERSION) {
  const v = parseUvVersion(versionText);
  return v !== null && compareVersions(v, min) >= 0;
}

// 已有 uv 候选（顺序即优先级）：配置路径 → 自管目录 → PATH →
// ~/.local/bin → ~/.cargo/bin → Homebrew（posix）；Windows 为
// %USERPROFILE%\.local\bin → .cargo\bin → Scoop shims → Chocolatey bin。
// GUI 启动的 DSH PATH 常不全，所以不能只查 PATH。
export function uvCandidates({ config, dataDir, env = process.env, home = homedir(), platform = process.platform }) {
  const list = [];
  const win = platform === "win32";
  const pathApi = win ? win32 : { isAbsolute, join };
  const exe = win ? "uv.exe" : "uv";
  // 只接受绝对路径候选：PATH 里的相对条目（bin、.）指向当前工作目录，
  // GUI 启动时不可控，不能把那里的同名文件当可信 uv 执行。
  const push = (path, source) => {
    if (path && pathApi.isAbsolute(path) && !list.some((c) => c.path === path)) list.push({ path, source });
  };
  if (config.uvPath) push(config.uvPath, "config");
  push(pathApi.join(dataDir, "bin", exe), "managed");
  for (const dir of String(env.PATH || env.Path || "").split(win ? ";" : ":")) {
    if (dir) push(pathApi.join(dir, exe), "path");
  }
  push(pathApi.join(home, ".local", "bin", exe), "local-bin");
  push(pathApi.join(home, ".cargo", "bin", exe), "cargo-bin");
  if (win) {
    push(win32.join(home, "scoop", "shims", exe), "scoop");
    const choco = env.ChocolateyInstall || "C:\\ProgramData\\chocolatey";
    push(win32.join(choco, "bin", exe), "chocolatey");
  } else {
    push("/opt/homebrew/bin/uv", "homebrew");
    push("/usr/local/bin/uv", "usr-local");
  }
  return list;
}

export async function probeUv(path, { run = runProcess, platform = process.platform, hostEnv = process.env } = {}) {
  const systemRoot = hostEnv.SystemRoot || hostEnv.windir || "C:\\Windows";
  const env = platform === "win32"
    ? { PATH: win32.join(systemRoot, "System32"), SystemRoot: systemRoot, windir: systemRoot }
    : { PATH: "/usr/bin:/bin" };
  const result = await run({
    command: path, args: ["--version"], env,
    timeoutMs: 5_000, stdoutCap: 4096, stderrCap: 4096,
  });
  if (result.spawnError || result.code !== 0) return null;
  const version = parseUvVersion(result.stdout);
  return version ? { path, version: version.join(".") } : null;
}

// 找已有可用 uv。配置路径是权威的：配了但不能用直接报错，不偷偷换。
export async function findExistingUv({ config, dataDir, env, home, run, platform = process.platform } = {}) {
  for (const candidate of uvCandidates({ config, dataDir, env, home, platform })) {
    const probed = await probeUv(candidate.path, { run, platform, hostEnv: env || process.env });
    if (probed && versionAtLeast(`uv ${probed.version}`)) {
      return { ...probed, source: candidate.source };
    }
    if (candidate.source === "config") {
      throw new BootstrapError(
        `config.uvPath 指向的 uv 不能用或版本太旧（需 >= ${MIN_UV_VERSION}）: ${config.uvPath}`,
        { hint: "修正 uvPath，或删掉该配置让插件自动探测/下载" },
      );
    }
  }
  return null;
}

// SSRF 防护：下载链只许 https 公网域名。拒绝 userinfo、非 443 端口、
// 一切 IP 字面量（IPv4/IPv6/IPv4-mapped/URL 规范化后的非规范写法）、
// 私网/loopback/link-local/ULA 与内网后缀域名。镜像或重定向被劫持时，
// 请求也打不到内网/云元数据地址（内容另有内嵌 SHA256 保护）。
export function validateDownloadUrl(value) {
  let u;
  try { u = new URL(String(value)); }
  catch { throw new Error(`拒绝不合法的下载地址: ${redactSensitive(String(value).slice(0, 120))}`); }
  if (u.protocol !== "https:") {
    throw new Error(`拒绝非 https 下载地址: ${redactSensitive(u.toString().slice(0, 120))}`);
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const reject = (why) => {
    throw new Error(`拒绝不安全的下载地址（${why}）: ${host || "(空主机)"}`);
  };
  if (u.username || u.password) reject("URL 带账号密码");
  if (u.port && u.port !== "443") reject(`非标准端口 ${u.port}`);
  if (!host || host.includes(":") || host.startsWith("[")) reject("IP 字面量主机");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) reject("IP 字面量主机");
  // 0x7f.1 / 2130706433 / 0177.0.0.1 等非规范 IP 已被 URL 规范化
  // 成点分四段，上面一条即可挡住。
  if (!host.includes(".")) reject("无点主机名");
  const labels = host.split(".");
  if (labels.some((l) => !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l))) reject("主机名不合法");
  if (/^\d+$/.test(labels[labels.length - 1])) reject("顶级域名为纯数字");
  if (isPrivateHost(host)) reject("私网/内网主机");
  return u.toString();
}

// 流式读响应体并封顶：超限立即中止读取报错，不把整个响应读进内存。
// 兼容 curl fetch 的 body.getReader 与只有 text() 的假 fetch。
export async function readTextCapped(res, maxBytes) {
  const declared = Number(res.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`响应体超过上限 ${maxBytes} 字节，已中止读取`);
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`响应体超过上限 ${maxBytes} 字节，已中止读取`);
    }
    return text;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`响应体超过上限 ${maxBytes} 字节，已中止读取`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

// 手动跟随重定向、逐跳校验目标（原生 fetch 自动跟随会绕过 SSRF 校验）。
async function fetchValidated(url, { fetchImpl, signal, headers, maxBytes, maxRedirects = 3 }) {
  let current = validateDownloadUrl(url);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetchImpl(current, { redirect: "manual", signal, headers, maxBytes });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers?.get?.("location");
      await res.body?.cancel?.().catch(() => {});
      if (!location) throw new Error(`重定向无 Location（HTTP ${res.status}）`);
      current = validateDownloadUrl(new URL(location, current).toString());
      continue;
    }
    return res;
  }
  throw new Error("重定向次数过多");
}

// 出口国家判断：只取国家码，不落盘 IP。失败返回 null，不猜。
export async function detectCountry({ fetchImpl = fetch, timeoutMs = 2_000 } = {}) {
  try {
    const res = await fetchValidated("https://api.country.is/", {
      fetchImpl,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
      maxBytes: 64 * 1024,
    });
    if (!res.ok) return null;
    const text = await readTextCapped(res, 64 * 1024);
    const data = JSON.parse(text);
    return /^[A-Z]{2}$/.test(data?.country || "") ? data.country : null;
  } catch {
    return null;
  }
}

export async function resolveRegion({ config, fetchImpl = fetch } = {}) {
  if (config.downloadRegion === "cn") return { region: "cn", country: null };
  if (config.downloadRegion === "global") return { region: "global", country: null };
  const country = await detectCountry({ fetchImpl });
  if (!country) return { region: "unknown", country: null };
  return { region: country === "CN" ? "cn" : "global", country };
}

const WHEEL_INDEXES = {
  tuna: "https://pypi.tuna.tsinghua.edu.cn/simple",
  aliyun: "https://mirrors.aliyun.com/pypi/simple",
  ustc: "https://mirrors.ustc.edu.cn/pypi/simple",
  pypi: "https://pypi.org/simple",
};

// 下载源顺序。每个源：{id, kind: tar.gz|wheel, url 或 index}
export function downloadSources(region, plat) {
  const asset = assetName(plat);
  const ustcRelease = { id: "ustc-release", kind: plat.assetKind, sha256: plat.assetSha256, url: `https://mirrors.ustc.edu.cn/github-release/astral-sh/uv/LatestRelease/${asset}` };
  const astral = { id: "astral-release", kind: plat.assetKind, sha256: plat.assetSha256, url: `https://releases.astral.sh/github/uv/releases/download/${UV_VERSION}/${asset}` };
  const github = { id: "github-release", kind: plat.assetKind, sha256: plat.assetSha256, url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset}` };
  const wheel = (id, index) => ({ id: `${id}-wheel`, kind: "wheel", sha256: plat.wheelSha256, index: WHEEL_INDEXES[index] });
  if (region === "cn") {
    return [ustcRelease, wheel("tuna", "tuna"), wheel("aliyun", "aliyun"), wheel("ustc", "ustc"), astral, github, wheel("pypi", "pypi")];
  }
  if (region === "global") {
    return [astral, github, wheel("pypi", "pypi"), wheel("tuna", "tuna"), wheel("aliyun", "aliyun"), wheel("ustc", "ustc"), ustcRelease];
  }
  return [astral, ustcRelease, wheel("tuna", "tuna"), wheel("aliyun", "aliyun"), github, wheel("pypi", "pypi"), wheel("ustc", "ustc")];
}

// 从 PyPI simple 索引解析 wheel 直链，并核对 #sha256 片段与内嵌哈希。
// 索引 URL、重定向与解析出的 href 都过 SSRF 校验，索引体流式封顶 2MB。
export async function resolveWheelUrl(source, plat, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const indexUrl = validateDownloadUrl(`${source.index.replace(/\/$/, "")}/uv/`);
  const res = await fetchValidated(indexUrl, {
    fetchImpl,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: "text/html" },
    maxBytes: 2 * 1024 * 1024,
  });
  if (!res.ok) throw new Error(`索引 ${source.id} 返回 HTTP ${res.status}`);
  const html = await readTextCapped(res, 2 * 1024 * 1024);
  const filename = wheelName(plat);
  const hrefRe = /href="([^"]+)"/g;
  for (const m of html.matchAll(hrefRe)) {
    const href = m[1].replace(/&amp;/g, "&");
    const [pathPart, fragment] = href.split("#");
    if (!pathPart.endsWith(`/${filename}`) && pathPart !== filename) continue;
    const fragHash = fragment?.match(/sha256=([0-9a-f]{64})/)?.[1];
    if (fragHash && fragHash !== source.sha256) {
      throw new Error(`索引 ${source.id} 的 wheel 哈希与内嵌值不符，跳过该源`);
    }
    return validateDownloadUrl(new URL(pathPart, indexUrl).toString());
  }
  throw new Error(`索引 ${source.id} 里没有 ${filename}`);
}

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

// 带慢源中止的下载：连接/首字节、停滞、最低速度、总时长四道闸。
// 只许 https，重定向逐跳校验不许降级。
export async function downloadWithGuards(url, {
  fetchImpl = fetch, signal = null,
  firstByteMs = 8_000, stallMs = 8_000, totalMs = 180_000,
  speedGraceMs = 3_000, minSpeedBytesPerSec = 256 * 1024,
  now = Date.now,
} = {}) {
  const started = now();
  let current = validateDownloadUrl(url);
  let res = null;
  for (let hop = 0; hop <= 5; hop++) {
    const timeout = AbortSignal.timeout(Math.max(1, totalMs - (now() - started)));
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    res = await fetchImpl(current, {
      redirect: "manual", signal: combined, maxBytes: MAX_DOWNLOAD_BYTES,
      curlMaxTimeMs: totalMs,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      await res.body?.cancel?.().catch(() => {});
      if (!location) throw new Error(`重定向无 Location（HTTP ${res.status}）`);
      // 重定向目标逐跳校验：不许降级、不许打内网（SSRF）。
      current = validateDownloadUrl(new URL(location, current).toString());
      continue;
    }
    break;
  }
  if (!res?.ok) throw new Error(`下载返回 HTTP ${res?.status}`);
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_DOWNLOAD_BYTES) throw new Error("下载文件超过大小上限");

  const chunks = [];
  let received = 0;
  let lastChunkAt = now();
  const reader = res.body.getReader();
  const firstByteDeadline = started + firstByteMs;
  for (;;) {
    const waitMs = Math.min(
      received === 0 ? firstByteDeadline - now() : stallMs - (now() - lastChunkAt),
      totalMs - (now() - started),
    );
    if (waitMs <= 0) {
      await reader.cancel().catch(() => {});
      throw new Error(received === 0 ? "下载首字节超时，换源" : "下载停滞/总时长超限，换源");
    }
    let timer;
    const stall = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("下载停滞，换源")), waitMs);
    });
    let chunk;
    try {
      chunk = await Promise.race([reader.read(), stall]);
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (chunk.done) break;
    received += chunk.value.length;
    lastChunkAt = now();
    if (received > MAX_DOWNLOAD_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("下载文件超过大小上限");
    }
    chunks.push(Buffer.from(chunk.value));
    const elapsed = now() - started;
    if (elapsed > speedGraceMs && received / (elapsed / 1000) < minSpeedBytesPerSec) {
      await reader.cancel().catch(() => {});
      throw new Error(`下载太慢（约 ${Math.round(received / (elapsed / 1000) / 1024)}KB/s），换源`);
    }
  }
  return Buffer.concat(chunks);
}

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

// 按源顺序下载并校验，成功返回 {buffer, sourceId, kind}；全失败抛错汇总。
export async function downloadUvArchive({ region, plat, fetchImpl = fetch, signal = null, download = downloadWithGuards, log = () => {} }) {
  const failures = [];
  const sources = downloadSources(region, plat);
  for (const [index, source] of sources.entries()) {
    try {
      const url = source.kind === "wheel"
        ? await resolveWheelUrl(source, plat, { fetchImpl })
        : source.url;
      log(`[dsh-xkit] 尝试下载 uv ${UV_VERSION}：${source.id}`);
      // 最后一源放宽均速守卫（64KB/s）：弱网下慢总比全灭好，
      // 停滞/总时长守卫不变。
      const buffer = await download(url, {
        fetchImpl, signal,
        ...(index === sources.length - 1 ? { minSpeedBytesPerSec: 64 * 1024 } : {}),
      });
      const hash = sha256Hex(buffer);
      if (hash !== source.sha256) {
        failures.push(`${source.id}: SHA256 不符（已弃用该文件）`);
        log(`[dsh-xkit] ${source.id} 哈希不符，换源`);
        continue;
      }
      log(`[dsh-xkit] uv 下载成功：${source.id}（${buffer.length} 字节，哈希校验通过）`);
      return { buffer, sourceId: source.id, kind: source.kind };
    } catch (err) {
      if (signal?.aborted) throw err;
      failures.push(`${source.id}: ${redactSensitive(err.message)}`);
      log(`[dsh-xkit] ${source.id} 失败：${redactSensitive(err.message)}，换源`);
    }
  }
  throw new BootstrapError(
    `uv ${UV_VERSION} 所有下载源都失败：${failures.join("；")}`,
    { hint: "检查网络后重试；或手动安装 uv 后在插件 config 里填 uvPath" },
  );
}

// 把校验过的压缩包解到自管 bin 目录（暂存 → 验证版本 → 原子 rename）。
export async function installUvArchive({ buffer, kind, dataDir, run = runProcess, platform = process.platform }) {
  const exe = platform === "win32" ? "uv.exe" : "uv";
  const binDir = join(dataDir, "bin");
  const staging = join(dataDir, "tmp", `uv-install-${process.pid}-${Date.now()}`);
  await mkdir(dataDir, { recursive: true });
  await assertSafeDataSubdirs(dataDir, ["bin", "tmp"]);
  await mkdir(staging, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await assertSafeDataSubdirs(dataDir, ["bin", "tmp"]);
  try {
    const files = extractUv(buffer, kind);
    for (const [name, data] of Object.entries(files)) {
      const path = join(staging, name);
      await writeFile(path, data, { mode: 0o755 });
      if (platform !== "win32") await chmod(path, 0o755);
    }
    const probed = await probeUv(join(staging, exe), { run, platform });
    if (!probed || probed.version !== UV_VERSION) {
      throw new BootstrapError(
        `下载的 uv 版本验证失败（期望 ${UV_VERSION}，实际 ${probed?.version || "跑不起来"}）`,
        { hint: "稍后重试；反复失败请手动安装 uv 并填 uvPath" },
      );
    }
    await assertSafeDataSubdirs(dataDir, ["bin", "tmp"]);
    for (const name of Object.keys(files)) {
      await rename(join(staging, name), join(binDir, name));
    }
    return { path: join(binDir, exe), version: UV_VERSION, source: "downloaded" };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

// Python 镜像顺序：CN 为 npmmirror → 中科大 → 官方；unknown 为
// 官方 → npmmirror → 中科大（出口判断失败时国内也有镜像兜底，
// 与 uv 本体 unknown 多源对齐）；global 只用官方。失败自动换下一个。
export function pythonMirrorAttempts(region) {
  const npmmirror = { pythonMirror: "https://registry.npmmirror.com/-/binary/python-build-standalone", defaultIndex: "https://pypi.tuna.tsinghua.edu.cn/simple" };
  const ustc = { pythonMirror: "https://mirrors.ustc.edu.cn/github-release/astral-sh/python-build-standalone/", defaultIndex: "https://mirrors.aliyun.com/pypi/simple" };
  const official = { pythonMirror: "", defaultIndex: "" };
  if (region === "cn") return [npmmirror, ustc, official];
  if (region === "unknown") return [official, npmmirror, ustc];
  return [official];
}

export const DATA_SUBDIRS = ["bin", "venv", "uv-cache", "python", "downloads", "tmp", "home", "runtime"];

// 数据目录子目录符号链接守卫：bin/tmp/home/downloads 等被预植为
// 指向目录外的链接时，写入会静默跟随出去。存在即 lstat 检查：
// 是符号链接直接报错；realpath 必须落在 dataDir realpath 内。
export async function assertSafeDataSubdirs(dataDir, subdirs = DATA_SUBDIRS) {
  const dataReal = await realpath(dataDir).catch(() => dataDir);
  for (const sub of subdirs) {
    const path = join(dataDir, sub);
    const info = await lstat(path).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      throw new BootstrapError(
        `数据目录子目录是符号链接，拒绝使用: ${sub}（为防写入被引到数据目录外）`,
        { hint: `删掉数据目录里的 ${sub} 链接后重试，或换一个干净的数据目录` },
      );
    }
    if (!info.isDirectory()) {
      throw new BootstrapError(
        `数据目录子目录不是目录: ${sub}`,
        { hint: `删掉数据目录里的 ${sub} 后重试` },
      );
    }
    const real = await realpath(path).catch(() => path);
    const norm = (v) => (process.platform === "win32" ? v.toLowerCase() : v);
    if (norm(real) !== norm(join(dataReal, sub)) && !norm(real).startsWith(norm(dataReal + sep))) {
      throw new BootstrapError(
        `数据目录子目录解析到数据目录外，拒绝使用: ${sub}`,
        { hint: `检查数据目录里的 ${sub} 是否被链接/挂载到别处` },
      );
    }
  }
}

export async function ensureDataDirs(dataDir) {
  await mkdir(dataDir, { recursive: true });
  await assertSafeDataSubdirs(dataDir);
  for (const sub of DATA_SUBDIRS) await mkdir(join(dataDir, sub), { recursive: true });
  await assertSafeDataSubdirs(dataDir);
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

// region 缓存有效期：判出国家缓存 7 天（就绪路径零网络请求）；
// 判断失败（unknown）只缓存 1 小时，之后重试判断。
const REGION_CACHE_MS = 7 * 24 * 60 * 60 * 1000;
const REGION_UNKNOWN_CACHE_MS = 60 * 60 * 1000;

function regionCacheFresh(marker, nowMs) {
  if (!marker?.region || !marker?.regionCheckedAt) return false;
  const checked = Date.parse(marker.regionCheckedAt);
  if (!Number.isFinite(checked)) return false;
  const ttl = marker.region === "unknown" ? REGION_UNKNOWN_CACHE_MS : REGION_CACHE_MS;
  return nowMs - checked < ttl;
}

// 完整 bootstrap：uv → Python 3.12 → venv → 冒烟。
// 进程内单飞由调用方保证，跨进程由 dataDir/.bootstrap.lock 保证。
// fetchImpl 不传时按 proxyUrl/宿主代理变量自动选代理 fetch，
// 国家判断、wheel 索引、uv 下载全链都走它。
// 返回 { uvPath, uvVersion, uvSource, region, country, pythonPath }
export async function bootstrap({
  config, dataDir, pluginRoot, fetchImpl = null, signal = null,
  run = runProcess, log = () => {}, env = process.env, home = homedir(),
  now = Date.now, lockTimeoutMs = undefined,
}) {
  await ensureDataDirs(dataDir);
  const effectiveFetch = fetchImpl || createProxyFetch({ config, env });

  // 等锁期间若 marker 已就绪且缓存新鲜，直接复用，不必等对方释放。
  const tryReuse = async () => {
    const marker = await readMarker(dataDir);
    if (!marker?.uvPath || !marker?.pythonVersion?.startsWith("3.12")) return null;
    if (marker.pluginVersion !== PLUGIN_VERSION) return null;
    if (!(await exists(venvPythonPath(dataDir)))) return null;
    if (!(await exists(marker.uvPath))) return null;
    if (config.downloadRegion === "auto" && !regionCacheFresh(marker, now())) return null;
    const scriptHash = await xkitScriptHash(pluginRoot).catch(() => null);
    if (!scriptHash || marker.xkitSha256 !== scriptHash) return null;
    return {
      uvPath: marker.uvPath, uvVersion: marker.uvVersion, uvSource: marker.uvSource,
      downloadSource: marker.downloadSource || null,
      region: config.downloadRegion === "auto" ? marker.region : config.downloadRegion,
      country: config.downloadRegion === "auto" ? marker.country || null : null,
      pythonPath: venvPythonPath(dataDir),
    };
  };

  const lock = await acquireBootstrapLock(dataDir, {
    tryReuse, signal,
    ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
  });
  if (lock.reused) return lock.reused;
  try {
    return await bootstrapLocked({
      config, dataDir, pluginRoot, fetchImpl: effectiveFetch, signal, run, log, env, home, now,
    });
  } finally {
    await lock.release();
  }
}

async function readMarker(dataDir) {
  return readFile(join(dataDir, "bootstrap.json"), "utf8")
    .then((t) => JSON.parse(t)).catch(() => null);
}

async function xkitScriptHash(pluginRoot) {
  const script = await readFile(join(pluginRoot, "python", "scripts", "xkit.py"));
  return sha256Hex(script);
}

async function bootstrapLocked({
  config, dataDir, pluginRoot, fetchImpl, signal, run, log, env, home, now,
}) {
  const plat = await currentPlatform();
  const markerPath = join(dataDir, "bootstrap.json");
  const marker = await readMarker(dataDir);
  const venvPython = venvPythonPath(dataDir);

  // xkit.py 必须存在且记哈希；插件升级/脚本变化后就绪路径重跑冒烟。
  let scriptHash;
  try {
    scriptHash = await xkitScriptHash(pluginRoot);
  } catch {
    throw new BootstrapError(
      "打包的 xkit.py 缺失或不可读",
      { hint: "重装 dsh-xkit 插件包后重试" },
    );
  }
  const markerCurrent = marker?.pluginVersion === PLUGIN_VERSION
    && marker?.xkitSha256 === scriptHash;

  // region 懒解析：配置非 auto 永不请求；缓存新鲜零网络；
  // 过期才重新判断出口国家并更新 marker。
  let regionInfo = null;
  let regionNeedsMarkerUpdate = false;
  const ensureRegion = async () => {
    if (regionInfo) return regionInfo;
    if (config.downloadRegion !== "auto") {
      regionInfo = { region: config.downloadRegion, country: null, regionCheckedAt: marker?.regionCheckedAt || null };
      return regionInfo;
    }
    if (regionCacheFresh(marker, now())) {
      regionInfo = {
        region: marker.region, country: marker.country || null,
        regionCheckedAt: marker.regionCheckedAt,
      };
      return regionInfo;
    }
    const resolved = await resolveRegion({ config, fetchImpl });
    regionInfo = {
      ...resolved, regionCheckedAt: new Date(now()).toISOString(),
    };
    regionNeedsMarkerUpdate = true;
    return regionInfo;
  };

  const writeMarker = async (uv, pythonVersion) => {
    const { region, country, regionCheckedAt } = await ensureRegion();
    await writeFile(markerPath, JSON.stringify({
      uvPath: uv.path, uvVersion: uv.version, uvSource: uv.source,
      downloadSource: uv.downloadSource || null, region, country, regionCheckedAt,
      pythonVersion, pluginVersion: PLUGIN_VERSION, xkitSha256: scriptHash,
      bootstrappedAt: marker?.bootstrappedAt || new Date(now()).toISOString(),
      updatedAt: new Date(now()).toISOString(),
    }, null, 2));
    return { region, country };
  };
  const result = (uv, region, country) => ({
    uvPath: uv.path, uvVersion: uv.version, uvSource: uv.source,
    downloadSource: uv.downloadSource || null, region, country, pythonPath: venvPython,
  });

  let uv = await findExistingUv({ config, dataDir, env, home, run });
  if (!uv) {
    if (!config.allowDownload) {
      throw new BootstrapError(
        "本机没有可用的 uv，且 config.allowDownload=false 禁止自动下载（该开关只管 uv 本体，Python 仍可能由 uv 下载）",
        { hint: "手动安装 uv 后填 config.uvPath，或把 allowDownload 改回 true" },
      );
    }
    const { region, country } = await ensureRegion();
    log(`[dsh-xkit] 未找到已有 uv，出口国家=${country || "未知"}，选源档位=${region}`);
    const archive = await downloadUvArchive({ region, plat, fetchImpl, signal, log });
    uv = await installUvArchive({ ...archive, dataDir, run });
    uv = { ...uv, downloadSource: archive.sourceId };
  }

  const uvEnvFor = (mirror = {}) => buildUvEnv({ config, dataDir, mirror, hostEnv: env, ...inheritedProxyFromEnv(env) });

  // 就绪路径：venv + marker 齐全时只验 Python 版本；
  // 版本/哈希变化或 region 缓存过期时重跑冒烟并更新 marker，不重下载。
  if (marker?.pythonVersion?.startsWith("3.12") && await exists(venvPython)) {
    const check = await run({
      command: venvPython, args: ["-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"],
      env: uvEnvFor(), timeoutMs: 15_000, stdoutCap: 4096,
    });
    if (check.code === 0 && check.stdout.trim().startsWith("3.12")) {
      const pythonVersion = check.stdout.trim();
      const { region, country } = await ensureRegion();
      const markerUvMatches = marker.uvPath === uv.path && marker.uvVersion === uv.version;
      if (markerCurrent && markerUvMatches && !regionNeedsMarkerUpdate) {
        return result(uv, region, country);
      }
      const smoke = await runSmoke({ venvPython, pluginRoot, env: uvEnvFor(), run, signal });
      if (smoke.code === 0) {
        const written = await writeMarker(uv, pythonVersion);
        return result(uv, written.region, written.country);
      }
      log(`[dsh-xkit] 冒烟失败，重建 venv：${redactSensitive((smoke.stderr || smoke.stdout).trim().slice(-200))}`);
      // 落到下面全量准备（sync 重建），不直接报错。
    }
  }

  const { region } = await ensureRegion();

  // pyproject 拷到数据目录再 sync（插件安装目录可能是只读快照，
  // uv.lock 不能写进去）。零依赖，sync 只建 venv。
  const runtimeDir = join(dataDir, "runtime");
  const pyproject = await readFile(join(pluginRoot, "python", "pyproject.toml"), "utf8");
  await writeFile(join(runtimeDir, "pyproject.toml"), pyproject);

  // 优先系统已有 Python 3.12，不下载。
  let havePython = false;
  let pythonPreference = "only-managed";
  const findSystem = await run({
    command: uv.path, args: ["python", "find", PYTHON_VERSION],
    env: { ...uvEnvFor(), UV_PYTHON_PREFERENCE: "only-system" },
    timeoutMs: 30_000, stdoutCap: 8192, signal,
  });
  const systemPython = findSystem.stdout.trim();
  if (findSystem.code === 0 && systemPython && !isStorePythonStub(systemPython)) {
    havePython = true; pythonPreference = "only-system";
  } else if (systemPython && isStorePythonStub(systemPython)) {
    log("[dsh-xkit] 系统 Python 是 Microsoft Store 占位程序，改由 uv 下载 Python");
  }

  const attempts = pythonMirrorAttempts(region);
  let lastError = "";
  for (const mirror of attempts) {
    const envForAttempt = uvEnvFor(mirror);
    if (!havePython) {
      log(`[dsh-xkit] 下载 Python ${PYTHON_VERSION}（镜像：${mirror.pythonMirror || "官方"}）`);
      const install = await run({
        command: uv.path,
        args: ["python", "install", PYTHON_VERSION, "--reinstall"],
        env: envForAttempt, timeoutMs: 600_000, signal,
        stdoutCap: 64 * 1024, stderrCap: 64 * 1024,
      });
      if (install.code !== 0) {
        lastError = `uv python install 失败: ${redactSensitive((install.stderr || install.stdout).trim().slice(-300))}`;
        log(`[dsh-xkit] ${lastError}，换镜像重试`);
        continue;
      }
      havePython = true;
      pythonPreference = "only-managed";
    }
    const sync = await run({
      command: uv.path,
      args: ["sync", "--project", runtimeDir, "--python", PYTHON_VERSION, "--no-install-project"],
      // 系统已有 3.12 时只用系统的；下载过 managed 后只用 managed。
      env: { ...envForAttempt, UV_PYTHON_PREFERENCE: pythonPreference },
      timeoutMs: 300_000, signal,
      stdoutCap: 64 * 1024, stderrCap: 64 * 1024,
    });
    if (sync.code !== 0 || !(await exists(venvPython))) {
      lastError = `uv sync 失败: ${redactSensitive((sync.stderr || sync.stdout).trim().slice(-300))}`;
      log(`[dsh-xkit] ${lastError}，换镜像重试`);
      havePython = false; // venv 可能半成品，下一轮重装 Python 再 sync
      continue;
    }
    break;
  }
  if (!(await exists(venvPython))) {
    throw new BootstrapError(
      `Python ${PYTHON_VERSION} / venv 准备失败：${lastError || "未知错误"}`,
      { hint: "检查网络后重试；或手动安装 uv 与 Python 3.12 后填 config.uvPath" },
    );
  }

  // 冒烟：venv python 能跑打包的 xkit.py（--help 不联网）。
  const smoke = await runSmoke({ venvPython, pluginRoot, env: uvEnvFor(), run, signal });
  if (smoke.code !== 0) {
    throw new BootstrapError(
      `xkit.py 冒烟失败: ${redactSensitive((smoke.stderr || smoke.stdout).trim().slice(-300))}`,
      { hint: "删掉插件数据目录后重试首次安装" },
    );
  }
  const versionCheck = await run({
    command: venvPython, args: ["-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"],
    env: uvEnvFor(), timeoutMs: 15_000, stdoutCap: 4096,
  });
  const pythonVersion = versionCheck.stdout.trim();
  const written = await writeMarker(uv, pythonVersion);
  log(`[dsh-xkit] bootstrap 完成：uv ${uv.version}（${uv.source}），Python ${pythonVersion}`);
  return result(uv, written.region, written.country);
}

function runSmoke({ venvPython, pluginRoot, env, run, signal }) {
  return run({
    command: venvPython,
    args: ["-I", "-X", "utf8", join(pluginRoot, "python", "scripts", "xkit.py"), "--help"],
    env, timeoutMs: 30_000, stdoutCap: 64 * 1024, signal,
  });
}
