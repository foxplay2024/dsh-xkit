// uv 探测 / 按出口 IP 选源下载 / Python 3.12 与 venv bootstrap。
// 安全底线：绝不执行 installer 脚本；只下载固定版本压缩包/wheel，
// 内嵌 SHA256 校验通过才解压；镜像只当传输通道。
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractUv } from "./archive.js";
import { buildUvEnv, inheritedProxyFromEnv } from "./env.js";
import { runProcess } from "./runner.js";

export const UV_VERSION = "0.14.0";
export const MIN_UV_VERSION = "0.11.0";
export const PYTHON_VERSION = "3.12";

// 固定版本资产与内嵌哈希（2026-12-18 从官方 sha256.sum 与 PyPI 核对）。
export const PLATFORMS = Object.freeze({
  "darwin-arm64": {
    triple: "aarch64-apple-darwin",
    assetSha256: "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1",
    wheelTag: "macosx_11_0_arm64",
    wheelSha256: "facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee",
  },
  "darwin-x64": {
    triple: "x86_64-apple-darwin",
    assetSha256: "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45",
    wheelTag: "macosx_10_12_x86_64",
    wheelSha256: "278b26679b8213678e50c675d44fe374086ae4451c10503021fba1745af1317f",
  },
  "linux-x64-gnu": {
    triple: "x86_64-unknown-linux-gnu",
    assetSha256: "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9",
    wheelTag: "manylinux2014_x86_64.manylinux_2_17_x86_64",
    wheelSha256: "db600d1278ae358b79cad74f956e1e147a9d234303dbf67c2749bb9f0446bb66",
  },
  "linux-arm64-gnu": {
    triple: "aarch64-unknown-linux-gnu",
    assetSha256: "8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef",
    wheelTag: "manylinux2014_aarch64.manylinux_2_17_aarch64.musllinux_1_1_aarch64",
    wheelSha256: "8e0f49f43a6b8dffa1101e53543e751f8ef2b89e2554b820dfd556bc4a4ae3c3",
  },
  "linux-x64-musl": {
    triple: "x86_64-unknown-linux-musl",
    assetSha256: "faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08",
    wheelTag: "musllinux_1_1_x86_64",
    wheelSha256: "f8931a38a233d76dcd5ce36056d53d5e9cd3d68b0eecbd8a4efdf059abdd731c",
  },
  "linux-arm64-musl": {
    triple: "aarch64-unknown-linux-musl",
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
  return null;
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
      `不支持的平台 ${process.platform}/${process.arch}（只支持 macOS 与 Linux 的 arm64/x64）`,
      { retryable: false, hint: "请在 macOS 或 Linux 上使用 dsh-xkit" },
    );
  }
  return { key, ...PLATFORMS[key] };
}

export function assetName(plat) { return `uv-${plat.triple}.tar.gz`; }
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
// ~/.local/bin → ~/.cargo/bin → Homebrew。GUI 启动的 DSH PATH 常不全，
// 所以不能只查 PATH。
export function uvCandidates({ config, dataDir, env = process.env, home = homedir() }) {
  const list = [];
  const push = (path, source) => { if (path && !list.some((c) => c.path === path)) list.push({ path, source }); };
  if (config.uvPath) push(config.uvPath, "config");
  push(join(dataDir, "bin", "uv"), "managed");
  for (const dir of String(env.PATH || "").split(":")) if (dir) push(join(dir, "uv"), "path");
  push(join(home, ".local", "bin", "uv"), "local-bin");
  push(join(home, ".cargo", "bin", "uv"), "cargo-bin");
  push("/opt/homebrew/bin/uv", "homebrew");
  push("/usr/local/bin/uv", "usr-local");
  return list;
}

export async function probeUv(path, { run = runProcess } = {}) {
  const result = await run({
    command: path, args: ["--version"], env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 5_000, stdoutCap: 4096, stderrCap: 4096,
  });
  if (result.spawnError || result.code !== 0) return null;
  const version = parseUvVersion(result.stdout);
  return version ? { path, version: version.join(".") } : null;
}

// 找已有可用 uv。配置路径是权威的：配了但不能用直接报错，不偷偷换。
export async function findExistingUv({ config, dataDir, env, home, run } = {}) {
  for (const candidate of uvCandidates({ config, dataDir, env, home })) {
    const probed = await probeUv(candidate.path, { run });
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

// 出口国家判断：只取国家码，不落盘 IP。失败返回 null，不猜。
export async function detectCountry({ fetchImpl = fetch, timeoutMs = 2_000 } = {}) {
  try {
    const res = await fetchImpl("https://api.country.is/", {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const text = (await res.text()).slice(0, 4096);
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
  const ustcRelease = { id: "ustc-release", kind: "tar.gz", sha256: plat.assetSha256, url: `https://mirrors.ustc.edu.cn/github-release/astral-sh/uv/LatestRelease/${asset}` };
  const astral = { id: "astral-release", kind: "tar.gz", sha256: plat.assetSha256, url: `https://releases.astral.sh/github/uv/releases/download/${UV_VERSION}/${asset}` };
  const github = { id: "github-release", kind: "tar.gz", sha256: plat.assetSha256, url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset}` };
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
export async function resolveWheelUrl(source, plat, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const indexUrl = `${source.index.replace(/\/$/, "")}/uv/`;
  const res = await fetchImpl(indexUrl, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: "text/html" },
  });
  if (!res.ok) throw new Error(`索引 ${source.id} 返回 HTTP ${res.status}`);
  const html = (await res.text()).slice(0, 8 * 1024 * 1024);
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
    return new URL(pathPart, indexUrl).toString();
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
  let current = url;
  let res = null;
  for (let hop = 0; hop <= 5; hop++) {
    if (!current.startsWith("https://")) throw new Error(`拒绝非 https 下载地址: ${current}`);
    const timeout = AbortSignal.timeout(Math.max(1, totalMs - (now() - started)));
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    res = await fetchImpl(current, { redirect: "manual", signal: combined });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`重定向无 Location（HTTP ${res.status}）`);
      current = new URL(location, current).toString();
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
  for (const source of downloadSources(region, plat)) {
    try {
      const url = source.kind === "wheel"
        ? await resolveWheelUrl(source, plat, { fetchImpl })
        : source.url;
      log(`[dsh-xkit] 尝试下载 uv ${UV_VERSION}：${source.id}`);
      const buffer = await download(url, { fetchImpl, signal });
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
      failures.push(`${source.id}: ${err.message}`);
      log(`[dsh-xkit] ${source.id} 失败：${err.message}，换源`);
    }
  }
  throw new BootstrapError(
    `uv ${UV_VERSION} 所有下载源都失败：${failures.join("；")}`,
    { hint: "检查网络后重试；或手动安装 uv 后在插件 config 里填 uvPath" },
  );
}

// 把校验过的压缩包解到自管 bin 目录（暂存 → 验证版本 → 原子 rename）。
export async function installUvArchive({ buffer, kind, dataDir, run = runProcess }) {
  const binDir = join(dataDir, "bin");
  const staging = join(dataDir, "tmp", `uv-install-${process.pid}-${Date.now()}`);
  await mkdir(staging, { recursive: true });
  await mkdir(binDir, { recursive: true });
  try {
    const files = extractUv(buffer, kind);
    for (const [name, data] of Object.entries(files)) {
      const path = join(staging, name);
      await writeFile(path, data, { mode: 0o755 });
      await chmod(path, 0o755);
    }
    const probed = await probeUv(join(staging, "uv"), { run });
    if (!probed || probed.version !== UV_VERSION) {
      throw new BootstrapError(
        `下载的 uv 版本验证失败（期望 ${UV_VERSION}，实际 ${probed?.version || "跑不起来"}）`,
        { hint: "稍后重试；反复失败请手动安装 uv 并填 uvPath" },
      );
    }
    for (const name of Object.keys(files)) {
      await rename(join(staging, name), join(binDir, name));
    }
    return { path: join(binDir, "uv"), version: UV_VERSION, source: "downloaded" };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

// Python 镜像顺序（CN）：npmmirror → 中科大 → 官方；非 CN 只用官方。
export function pythonMirrorAttempts(region) {
  if (region === "cn") {
    return [
      { pythonMirror: "https://registry.npmmirror.com/-/binary/python-build-standalone", defaultIndex: "https://pypi.tuna.tsinghua.edu.cn/simple" },
      { pythonMirror: "https://mirrors.ustc.edu.cn/github-release/astral-sh/python-build-standalone/", defaultIndex: "https://mirrors.aliyun.com/pypi/simple" },
      { pythonMirror: "", defaultIndex: "" },
    ];
  }
  return [{ pythonMirror: "", defaultIndex: "" }];
}

export const DATA_SUBDIRS = ["bin", "venv", "uv-cache", "python", "downloads", "tmp", "home", "runtime"];

export async function ensureDataDirs(dataDir) {
  for (const sub of DATA_SUBDIRS) await mkdir(join(dataDir, sub), { recursive: true });
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

// 完整 bootstrap：uv → Python 3.12 → venv → 冒烟。单飞由调用方保证。
// 返回 { uvPath, uvVersion, uvSource, region, country, pythonPath }
export async function bootstrap({
  config, dataDir, pluginRoot, fetchImpl = fetch, signal = null,
  run = runProcess, log = () => {}, env = process.env, home = homedir(),
}) {
  await ensureDataDirs(dataDir);
  const plat = await currentPlatform();

  let uv = await findExistingUv({ config, dataDir, env, home, run });
  let region = config.downloadRegion === "auto" ? null : config.downloadRegion;
  let country = null;
  if (!uv) {
    if (!config.allowDownload) {
      throw new BootstrapError(
        "本机没有可用的 uv，且 config.allowDownload=false 禁止自动下载",
        { hint: "手动安装 uv 后填 config.uvPath，或把 allowDownload 改回 true" },
      );
    }
    const resolved = await resolveRegion({ config, fetchImpl });
    region = resolved.region;
    country = resolved.country;
    log(`[dsh-xkit] 未找到已有 uv，出口国家=${country || "未知"}，选源档位=${region}`);
    const archive = await downloadUvArchive({ region, plat, fetchImpl, signal, log });
    uv = await installUvArchive({ ...archive, dataDir, run });
    uv = { ...uv, downloadSource: archive.sourceId };
  }
  if (!region) {
    const resolved = await resolveRegion({ config, fetchImpl });
    region = resolved.region;
    country = resolved.country;
  }

  const venvPython = join(dataDir, "venv", "bin", "python");
  const markerPath = join(dataDir, "bootstrap.json");
  const marker = await readFile(markerPath, "utf8").then((t) => JSON.parse(t)).catch(() => null);
  if (marker?.pythonVersion?.startsWith("3.12") && await exists(venvPython)) {
    const check = await run({
      command: venvPython, args: ["-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"],
      env: buildUvEnv({ config, dataDir, ...inheritedProxyFromEnv(env) }), timeoutMs: 15_000, stdoutCap: 4096,
    });
    if (check.code === 0 && check.stdout.trim().startsWith("3.12")) {
      return { uvPath: uv.path, uvVersion: uv.version, uvSource: uv.source, downloadSource: uv.downloadSource || null, region, country, pythonPath: venvPython };
    }
  }

  // pyproject 拷到数据目录再 sync（插件安装目录可能是只读快照，
  // uv.lock 不能写进去）。零依赖，sync 只建 venv。
  const runtimeDir = join(dataDir, "runtime");
  const pyproject = await readFile(join(pluginRoot, "python", "pyproject.toml"), "utf8");
  await writeFile(join(runtimeDir, "pyproject.toml"), pyproject);

  const uvEnvFor = (mirror) => buildUvEnv({ config, dataDir, mirror, ...inheritedProxyFromEnv(env) });
  // 优先系统已有 Python 3.12，不下载。
  let havePython = false;
  let pythonPreference = "only-managed";
  const findSystem = await run({
    command: uv.path, args: ["python", "find", PYTHON_VERSION],
    env: { ...uvEnvFor({}), UV_PYTHON_PREFERENCE: "only-system" },
    timeoutMs: 30_000, stdoutCap: 8192, signal,
  });
  if (findSystem.code === 0 && findSystem.stdout.trim()) { havePython = true; pythonPreference = "only-system"; }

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
        lastError = `uv python install 失败: ${(install.stderr || install.stdout).trim().slice(-300)}`;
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
      lastError = `uv sync 失败: ${(sync.stderr || sync.stdout).trim().slice(-300)}`;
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
  const smoke = await run({
    command: venvPython,
    args: ["-I", join(pluginRoot, "python", "scripts", "xkit.py"), "--help"],
    env: buildUvEnv({ config, dataDir, ...inheritedProxyFromEnv(env) }), timeoutMs: 30_000, stdoutCap: 64 * 1024, signal,
  });
  if (smoke.code !== 0) {
    throw new BootstrapError(
      `xkit.py 冒烟失败: ${(smoke.stderr || smoke.stdout).trim().slice(-300)}`,
      { hint: "删掉插件数据目录后重试首次安装" },
    );
  }
  const versionCheck = await run({
    command: venvPython, args: ["-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"],
    env: buildUvEnv({ config, dataDir, ...inheritedProxyFromEnv(env) }), timeoutMs: 15_000, stdoutCap: 4096,
  });
  const pythonVersion = versionCheck.stdout.trim();
  await writeFile(markerPath, JSON.stringify({
    uvPath: uv.path, uvVersion: uv.version, uvSource: uv.source,
    downloadSource: uv.downloadSource || null, region, country,
    pythonVersion, bootstrappedAt: new Date().toISOString(),
  }, null, 2));
  log(`[dsh-xkit] bootstrap 完成：uv ${uv.version}（${uv.source}），Python ${pythonVersion}`);
  return {
    uvPath: uv.path, uvVersion: uv.version, uvSource: uv.source,
    downloadSource: uv.downloadSource || null, region, country, pythonPath: venvPython,
  };
}
