// 配置归一化与校验。apply 必须 fail-soft：坏配置只记 warning 并回退默认，
// 绝不拖垮 DSH 启动。真正致命的问题（uvPath 配错等）在首次工具调用时
// 以 env_missing 信封报错。
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

export const DEFAULTS = Object.freeze({
  uvPath: "",
  downloadRegion: "auto", // auto | cn | global
  allowDownload: true,
  searchDirect: "allow", // allow | forbid
  allowMediaDownload: false,
  mediaDir: "", // 空 = ~/Downloads/dsh-xkit（设置页可改，模型不能指定）
  mediaMaxFiles: 20, // 1-500
  mediaMaxMB: 200, // 10-5120
  rsshubUrl: "",
  searxngUrl: "",
  torProxy: "",
  proxyUrl: "", // 出网代理（http/https/socks5）；空则透传宿主标准代理变量
  dataDir: "",
  // 可选 API key（配置注入；更推荐 DSH 凭据域，见 index.js）。
  // 值只进子进程环境，不进日志/返回/仓库。
  tavilyApiKey: "",
  exaApiKey: "",
  keenableApiKey: "",
});

const PRIVATE_V4 = [
  /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^0\./,
  /^192\.0\.[02]\./, /^198\.51\.100\./, /^203\.0\.113\./, // 文档/保留段
  /^198\.1[89]\./, /^2(4\d|5[0-5])\./, // 基准测试段 / 保留段
];

// IPv4-mapped IPv6 还原：::ffff:127.0.0.1 与 URL 规范化后的
// ::ffff:7f00:1 都还原成点分四段再判定，防绕过私网检查。
export function unmapIpv4(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  const m = h.match(/^::ffff:(.+)$/);
  if (!m) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(m[1])) return m[1];
  const hex = m[1].match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

export function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = unmapIpv4(h) || h;
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(v4);
}

export function isPrivateHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isLoopbackHost(h)) return true;
  const v4 = unmapIpv4(h) || h;
  if (PRIVATE_V4.some((re) => re.test(v4))) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true; // IPv6 ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true; // IPv6 link-local fe80::/10
  if (h === "::" || h.startsWith("::ffff:")) return true; // 未指定 / mapped 一律按内网
  if (/\.(local|internal|intranet|lan|home|corp)$/.test(h)) return true;
  if (!h.includes(".")) return true; // 无点主机名按内网处理
  return false;
}

// 可选服务 URL（RSSHub/SearXNG）：loopback 可 http，其余必须 https 公网。
export function validateServiceUrl(value) {
  const v = String(value || "").trim();
  if (!v) return { ok: true, value: "" };
  let u;
  try { u = new URL(v); } catch { return { ok: false, value: "", reason: "不是合法 URL" }; }
  if (u.username || u.password) return { ok: false, value: "", reason: "URL 不许带账号密码" };
  const loop = isLoopbackHost(u.hostname);
  if (loop) {
    if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, value: "", reason: "只许 http/https" };
  } else {
    if (u.protocol !== "https:") return { ok: false, value: "", reason: "公网地址必须 https" };
    if (isPrivateHost(u.hostname)) return { ok: false, value: "", reason: "不许指向内网地址" };
  }
  return { ok: true, value: v.replace(/\/+$/, "") };
}

// Tor SOCKS 地址 host:port。
export function validateTorProxy(value) {
  const v = String(value || "").trim();
  if (!v) return { ok: true, value: "" };
  const m = v.match(/^([A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\]):(\d{1,5})$/);
  if (!m) return { ok: false, value: "", reason: "格式应为 host:port" };
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return { ok: false, value: "", reason: "端口超出范围" };
  return { ok: true, value: v };
}

// 数据目录：config.dataDir → $DSH_HOME/storages/dsh_xkit →
// ~/.dsh/storages/dsh_xkit（Windows 的 ~ 是 %USERPROFILE%，
// homedir() 已返回它）。路径判定/拼接按目标平台，单测可注入 win32。
export function resolveDataDir(config = {}, env = process.env, home = homedir(), platform = process.platform) {
  const pathApi = platform === "win32" ? win32 : { isAbsolute, join };
  if (config.dataDir && pathApi.isAbsolute(config.dataDir)) return config.dataDir;
  const dshHome = env.DSH_HOME && pathApi.isAbsolute(env.DSH_HOME)
    ? env.DSH_HOME : pathApi.join(home, ".dsh");
  return pathApi.join(dshHome, "storages", "dsh_xkit");
}

export function normalizeConfig(raw = {}, platform = process.platform) {
  const pathApi = platform === "win32" ? win32 : { isAbsolute };
  const warnings = [];
  const cfg = { ...DEFAULTS };
  const src = raw && typeof raw === "object" ? raw : {};
  const str = (key) => (typeof src[key] === "string" ? src[key].trim() : "");
  const bool = (key) => (typeof src[key] === "boolean" ? src[key] : undefined);

  cfg.uvPath = str("uvPath");
  if (cfg.uvPath && !pathApi.isAbsolute(cfg.uvPath)) {
    warnings.push("config.uvPath 不是绝对路径，已忽略（请填 uv 可执行文件的完整路径）");
    cfg.uvPath = "";
  }
  const region = str("downloadRegion").toLowerCase();
  if (region) {
    if (["auto", "cn", "global"].includes(region)) cfg.downloadRegion = region;
    else warnings.push(`config.downloadRegion="${region}" 不合法，已回退 auto`);
  }
  const allowDownload = bool("allowDownload");
  if (allowDownload !== undefined) cfg.allowDownload = allowDownload;
  const searchDirect = str("searchDirect").toLowerCase();
  if (searchDirect) {
    if (["allow", "forbid"].includes(searchDirect)) cfg.searchDirect = searchDirect;
    else warnings.push(`config.searchDirect="${searchDirect}" 不合法，已回退 allow`);
  }
  const allowMedia = bool("allowMediaDownload");
  if (allowMedia !== undefined) cfg.allowMediaDownload = allowMedia;
  cfg.mediaDir = str("mediaDir");
  if (cfg.mediaDir && !pathApi.isAbsolute(cfg.mediaDir)) {
    warnings.push("config.mediaDir 不是绝对路径，已忽略（用默认下载目录）");
    cfg.mediaDir = "";
  }
  const clamp = (key, min, max) => {
    const n = Number(src[key]);
    if (Number.isFinite(n)) cfg[key] = Math.min(max, Math.max(min, Math.round(n)));
  };
  clamp("mediaMaxFiles", 1, 500);
  clamp("mediaMaxMB", 10, 5120);

  for (const key of ["rsshubUrl", "searxngUrl"]) {
    const r = validateServiceUrl(str(key));
    if (r.ok) cfg[key] = r.value;
    else warnings.push(`config.${key} 不合法（${r.reason}），已忽略`);
  }
  const tor = validateTorProxy(str("torProxy"));
  if (tor.ok) cfg.torProxy = tor.value;
  else warnings.push(`config.torProxy 不合法（${tor.reason}），已忽略`);

  cfg.proxyUrl = str("proxyUrl");
  if (cfg.proxyUrl) {
    let ok = false;
    try { ok = ["http:", "https:", "socks5:", "socks5h:"].includes(new URL(cfg.proxyUrl).protocol); } catch { ok = false; }
    if (!ok) { warnings.push("config.proxyUrl 不合法（只许 http/https/socks5 URL），已忽略"); cfg.proxyUrl = ""; }
  }
  cfg.dataDir = str("dataDir");
  if (cfg.dataDir && !pathApi.isAbsolute(cfg.dataDir)) {
    warnings.push("config.dataDir 不是绝对路径，已忽略");
    cfg.dataDir = "";
  }
  cfg.tavilyApiKey = str("tavilyApiKey");
  cfg.exaApiKey = str("exaApiKey");
  cfg.keenableApiKey = str("keenableApiKey");
  return { config: cfg, warnings };
}
