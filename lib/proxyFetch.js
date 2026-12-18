// 经代理的 fetch：Node 原生 fetch 不读代理变量，配了 proxyUrl /
// 宿主标准代理变量时，uv 下载链改走 curl 子进程（http/https/
// socks5/socks5h 都支持）。代理凭据只经 curl --config stdin 传入，
// 不进 argv（ps 可见），也不进日志。无代理时原样用原生 fetch；
// 配了代理却找不到 curl 时明确报错，绝不静默直连。
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";
import { inheritedProxyFromEnv } from "./env.js";
import { redactSensitive } from "./redact.js";

const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);

// 只在 PATH 的绝对目录里找 curl（相对条目指向当前目录，不可信）。
// Windows 认 curl.exe（Win10+ 自带在 System32），PATH 用 ; 分隔，
// PATH 里没有时兜底查 %SystemRoot%\System32\curl.exe。
export function findCurl(env = process.env, platform = process.platform) {
  const win = platform === "win32";
  const pathApi = win ? win32 : { isAbsolute, join };
  const exe = win ? "curl.exe" : "curl";
  const dirs = String(env?.PATH || env?.Path || "").split(win ? ";" : ":");
  if (win) {
    const systemRoot = env?.SystemRoot || env?.windir || "C:\\Windows";
    dirs.push(win32.join(systemRoot, "System32"));
  }
  for (const dir of dirs) {
    if (!dir || !pathApi.isAbsolute(dir)) continue;
    const candidate = pathApi.join(dir, exe);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* 继续找下一个目录 */ }
  }
  return null;
}

export function curlAvailable(env = process.env, platform = process.platform) {
  return findCurl(env, platform) !== null;
}

// proxyUrl 优先，否则宿主标准代理变量（与子进程环境同一口径）。
export function resolveProxyUrl({ config = {}, env = process.env } = {}) {
  return config.proxyUrl || inheritedProxyFromEnv(env).inheritedProxy || "";
}

export function createProxyFetch({
  config = {}, env = process.env, spawnImpl = spawn,
  fetchImpl = fetch, curlPath = undefined, platform = process.platform,
} = {}) {
  const proxy = resolveProxyUrl({ config, env });
  if (!proxy) return fetchImpl;
  let scheme = "";
  try { scheme = new URL(proxy).protocol; } catch { scheme = ""; }
  if (!PROXY_SCHEMES.has(scheme) || /[\s\x00-\x1f\x7f]/.test(proxy)) {
    return async () => {
      throw new Error("代理配置不合法（config.proxyUrl / HTTPS_PROXY 只许 http/https/socks5/socks5h URL），已拒绝静默直连下载");
    };
  }
  const curl = curlPath !== undefined ? curlPath : findCurl(env, platform);
  if (!curl) {
    return async () => {
      throw new Error("已配置出网代理，但 PATH 里找不到 curl，无法经代理下载，已拒绝静默直连；请安装 curl，或去掉代理配置后重试");
    };
  }
  const proxyFetch = (url, opts = {}) => curlFetch({ curl, proxy, spawnImpl, url, opts, platform, hostEnv: env });
  proxyFetch.isProxyFetch = true;
  proxyFetch.proxyScheme = scheme;
  return proxyFetch;
}

function parseHeaderBlock(block) {
  const lines = block.split(/\r?\n/);
  const m = lines[0]?.match(/^HTTP\/[\d.]+ (\d{3})\b(.*)$/);
  if (!m) return null;
  const headers = new Map();
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
  }
  return { status: Number(m[1]), statusText: m[2].trim(), headers };
}

// Windows 自带 curl.exe 用 Schannel 校验书时默认要查 CRL/OCSP 吊销
// 列表，国内常连不上吊销服务器，直接报 CRYPT_E_REVOCATION_OFFLINE
// (exit 35) 整请求失败，与代理无关。--ssl-revoke-best-effort（curl
// 7.70+）让它查不到吊销列表时放行，证书链本身仍校验（不用 -k，
// 也不 --ssl-no-revoke 全关）。老 curl 不认这个参数会报 unknown
// option，此时去掉参数重试一次，退回旧行为。
async function curlFetch(args) {
  const revokeBestEffort = args.platform === "win32";
  try {
    return await curlFetchOnce({ ...args, revokeBestEffort });
  } catch (err) {
    if (revokeBestEffort && err?.curlUnknownRevokeOption && !args.opts?.signal?.aborted) {
      return curlFetchOnce({ ...args, revokeBestEffort: false });
    }
    throw err;
  }
}

// curl 子进程实现 fetch-like 接口：{status, ok, headers.get, text, body.getReader}。
// 重定向不跟随（--max-redirs 0），由调用方逐跳校验目标（SSRF 防护）。
function curlFetchOnce({ curl, proxy, spawnImpl, url, opts, platform = process.platform, hostEnv = process.env, revokeBestEffort = false }) {
  return new Promise((resolve, reject) => {
    const target = String(url);
    if (!target.startsWith("https://")) {
      reject(new Error(`拒绝非 https 下载地址: ${redactSensitive(target)}`));
      return;
    }
    if (opts.signal?.aborted) {
      reject(Object.assign(new Error("已取消"), { name: "AbortError" }));
      return;
    }
    const connectTimeoutSec = Math.max(1, Math.ceil((opts.curlConnectTimeoutMs ?? 15_000) / 1000));
    const maxTimeSec = Math.max(1, Math.ceil((opts.curlMaxTimeMs ?? 600_000) / 1000));
    const maxFilesize = Math.max(1, Math.floor(opts.maxBytes ?? 64 * 1024 * 1024));
    const speedLimit = Math.max(1, Math.floor(opts.curlSpeedLimitBytesPerSec ?? 1024));
    const speedTimeSec = Math.max(1, Math.ceil((opts.curlSpeedTimeMs ?? 30_000) / 1000));
    const args = [
      "-q", // 不读 ~/.curlrc，配置只认下面 stdin 这一份
      "--config", "-",
      "--silent", "--show-error",
      "--proto", "=https", "--proto-redir", "=https",
      "--max-redirs", "0",
      "--connect-timeout", String(connectTimeoutSec),
      "--max-time", String(maxTimeSec),
      "--max-filesize", String(maxFilesize),
      "--speed-limit", String(speedLimit),
      "--speed-time", String(speedTimeSec),
      ...(revokeBestEffort ? ["--ssl-revoke-best-effort"] : []),
      "--user-agent", "dsh-xkit/0.3.0",
      "--dump-header", "-",
    ];
    for (const [name, value] of Object.entries(opts.headers || {})) {
      if (/[\r\n]/.test(`${name}${value}`)) continue;
      args.push("--header", `${name}: ${value}`);
    }
    args.push("--", target);

    let child;
    try {
      const childEnv = platform === "win32"
        ? {
            PATH: win32.join(hostEnv.SystemRoot || hostEnv.windir || "C:\\Windows", "System32"),
            SystemRoot: hostEnv.SystemRoot || hostEnv.windir || "C:\\Windows",
            windir: hostEnv.windir || hostEnv.SystemRoot || "C:\\Windows",
          }
        : { PATH: "/usr/bin:/bin" };
      child = spawnImpl(curl, args, {
        env: childEnv, shell: false, windowsHide: platform === "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(new Error(`无法启动 curl 经代理下载: ${redactSensitive(err.message)}`));
      return;
    }

    let settled = false; // headers 已解析、Promise 已 resolve
    let finished = false;
    let headerBuffer = Buffer.alloc(0);
    let headerInfo = null;
    const bodyQueue = [];
    let queuedBytes = 0;
    let readerWaiter = null;
    let bodyError = null;
    let stderrText = "";

    const killCurl = () => { try { child.kill(platform === "win32" ? undefined : "SIGTERM"); } catch { /* 已退出 */ } };
    const onAbort = () => {
      killCurl();
      const err = Object.assign(new Error("已取消"), { name: "AbortError" });
      if (!settled) { settled = true; reject(err); }
      else if (readerWaiter) { const w = readerWaiter; readerWaiter = null; w.reject(err); }
      bodyError = bodyError || err;
    };
    if (opts.signal) opts.signal.addEventListener("abort", onAbort, { once: true });
    const cleanupSignal = () => opts.signal?.removeEventListener?.("abort", onAbort);

    const wakeReader = () => {
      if (!readerWaiter) return;
      const waiter = readerWaiter;
      readerWaiter = null;
      if (bodyQueue.length) {
        const value = bodyQueue.shift();
        queuedBytes -= value.length;
        child.stdout.resume?.();
        waiter.resolve({ done: false, value });
      } else if (bodyError) waiter.reject(bodyError);
      else if (finished) waiter.resolve({ done: true, value: undefined });
      else readerWaiter = waiter;
    };

    const pushBody = (chunk) => {
      if (!chunk.length) return;
      bodyQueue.push(chunk);
      queuedBytes += chunk.length;
      if (queuedBytes > 1024 * 1024) child.stdout.pause?.(); // 背压，防慢读者吃内存
      wakeReader();
    };

    // 响应头从 stdout 头部解析；代理 CONNECT 的 200 块与 1xx 块跳过。
    const feedHeaders = (chunk) => {
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      for (;;) {
        const text = headerBuffer.toString("latin1");
        const crlf = text.indexOf("\r\n\r\n");
        const lf = text.indexOf("\n\n");
        let end = -1, sepLen = 0;
        if (crlf >= 0 && (lf < 0 || crlf <= lf)) { end = crlf; sepLen = 4; }
        else if (lf >= 0) { end = lf; sepLen = 2; }
        if (end < 0) {
          if (headerBuffer.length > 256 * 1024) {
            killCurl();
            if (!settled) { settled = true; reject(new Error("curl 响应头超过上限")); }
          }
          return;
        }
        const block = text.slice(0, end);
        const rest = headerBuffer.subarray(end + sepLen);
        const parsed = parseHeaderBlock(block);
        if (!parsed) {
          killCurl();
          if (!settled) { settled = true; reject(new Error("curl 响应头解析失败")); }
          return;
        }
        if ((parsed.status >= 100 && parsed.status < 200)
          || /connection established/i.test(parsed.statusText)) {
          headerBuffer = Buffer.from(rest);
          continue; // 还有下一块真正的响应头
        }
        headerInfo = parsed;
        headerBuffer = Buffer.alloc(0);
        settled = true;
        resolve(buildResponse());
        pushBody(Buffer.from(rest));
        return;
      }
    };

    const buildResponse = () => {
      const reader = {
        read() {
          if (bodyQueue.length) {
            const value = bodyQueue.shift();
            queuedBytes -= value.length;
            child.stdout.resume?.();
            return Promise.resolve({ done: false, value });
          }
          if (bodyError) return Promise.reject(bodyError);
          if (finished) return Promise.resolve({ done: true, value: undefined });
          return new Promise((res, rej) => { readerWaiter = { resolve: res, reject: rej }; });
        },
        cancel() {
          killCurl();
          finished = true;
          bodyQueue.length = 0;
          wakeReader();
          return Promise.resolve();
        },
        releaseLock() {},
      };
      return {
        status: headerInfo.status,
        ok: headerInfo.status >= 200 && headerInfo.status < 300,
        headers: { get: (name) => headerInfo.headers.get(String(name).toLowerCase()) ?? null },
        body: { getReader: () => reader, cancel: () => reader.cancel() },
        async text() {
          const chunks = [];
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(Buffer.from(value));
          }
          return Buffer.concat(chunks).toString("utf8");
        },
      };
    };

    child.stdout.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (headerInfo) pushBody(buf);
      else feedHeaders(buf);
    });
    child.stderr.on("data", (chunk) => {
      if (stderrText.length < 8192) stderrText += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      cleanupSignal();
      const wrapped = new Error(err.code === "ENOENT"
        ? "已配置出网代理，但找不到 curl，无法经代理下载，已拒绝静默直连；请安装 curl 后重试"
        : `curl 启动失败: ${redactSensitive(err.message)}`);
      if (!settled) { settled = true; reject(wrapped); }
      else { bodyError = bodyError || wrapped; finished = true; wakeReader(); }
    });
    child.on("close", (code) => {
      cleanupSignal();
      finished = true;
      if (!settled) {
        settled = true;
        const detail = redactSensitive(stderrText.trim().split(/\r?\n/).filter(Boolean).pop() || "");
        const err = new Error(`curl 经代理请求失败（exit ${code}）${detail ? `: ${detail}` : ""}`);
        // 老 curl 不认 --ssl-revoke-best-effort：标记后由外层去掉参数重试。
        if (revokeBestEffort && /ssl-revoke-best-effort/i.test(stderrText) && /unknown/i.test(stderrText)) {
          err.curlUnknownRevokeOption = true;
        }
        reject(err);
        return;
      }
      if (code !== 0 && !bodyError) {
        const detail = redactSensitive(stderrText.trim().split(/\r?\n/).filter(Boolean).pop() || "");
        bodyError = new Error(`curl 经代理下载中断（exit ${code}）${detail ? `: ${detail}` : ""}`);
      }
      wakeReader();
    });

    // 代理只进 stdin 的 config，不进 argv。
    const escaped = proxy.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    child.stdin.on("error", () => { /* curl 先退，忽略 EPIPE */ });
    child.stdin.end(`proxy = "${escaped}"\n`);
  });
}
