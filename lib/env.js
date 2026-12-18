// 子进程环境白名单构造：从零拼，永不继承 DSH 进程环境。
// 硬规矩（审计报告 §2.6）：
// - 永不设置 XKIT_WEIR_CMD / XKIT_SYNDICATION_CMD / XKIT_SEARXNG_START_CMD
//   / XKIT_EXA_MCP_URL（任意命令/任意端点注入面）
// - 永不透传 XKIT_AIMLAPI* / AIMLAPI_API_KEY（v3.0.1 新增付费搜索腿，
//   默认关；dsh-xkit 恒定不启用，不花用户钱，见 python/NOTICE 补丁 6）
// - 恒定 XKIT_SEARXNG_AUTOSTART=0（防默认路径自启）、XKIT_GROK=0（不花订阅池）
// - API key 只从配置/凭据域注入对应变量
import { delimiter, join, win32 } from "node:path";

// 受控 PATH：只放系统目录 + 插件自管 bin。curl 在 macOS /usr/bin、
// Linux /usr/bin、Windows %SystemRoot%\System32（Win10+ 自带 curl.exe）；
// Homebrew 目录给 Mac 上的 curl/python 兜底。分隔符按平台。
export function controlledPath(dataDir, platform = process.platform, hostEnv = process.env) {
  if (platform === "win32") {
    const systemRoot = hostEnv.SystemRoot || hostEnv.windir || "C:\\Windows";
    return [
      win32.join(dataDir, "bin"),
      win32.join(systemRoot, "System32"),
      systemRoot,
      win32.join(systemRoot, "System32", "Wbem"),
    ].join(";");
  }
  const dirs = [join(dataDir, "bin"), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  if (platform === "darwin") dirs.splice(1, 0, "/opt/homebrew/bin");
  return dirs.join(delimiter === ";" ? ":" : delimiter);
}

// xkit.py 子进程环境。extra 只许内部调用方传镜像变量等受控项，
// 且黑名单变量即使传了也会被剥掉。
const FORBIDDEN = new Set([
  "XKIT_WEIR_CMD", "XKIT_SYNDICATION_CMD", "XKIT_SEARXNG_START_CMD",
  "XKIT_EXA_MCP_URL", "XKIT_NITTER_HOSTS",
  "XKIT_AIMLAPI", "XKIT_AIMLAPI_API_KEY", "AIMLAPI_API_KEY",
]);

// extra 是内部 API 面，但也不能覆盖白名单骨架：PATH/HOME/状态路径、
// 动态链接注入（LD_*/DYLD_*）、Python 路径注入一律拒绝。
// XKIT_MEDIA_MAX_FILES / XKIT_MEDIA_MAX_BYTES 是 media 硬配额，允许传。
const EXTRA_DENIED = new Set([
  ...FORBIDDEN,
  "PATH", "HOME", "TMPDIR", "XKIT_STATE",
  "SystemRoot", "windir", "ComSpec", "PATHEXT", "USERPROFILE",
  "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
  "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP",
  "PYTHONIOENCODING", "PYTHONUTF8",
  "UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR", "UV_PROJECT_ENVIRONMENT",
  "UV_PYTHON_PREFERENCE", "XKIT_GROK", "XKIT_SEARXNG_AUTOSTART",
]);

function extraAllowed(key) {
  if (EXTRA_DENIED.has(key)) return false;
  if (/^(LD_|DYLD_)/.test(key)) return false;
  if (/_CMD$/.test(key)) return false;
  return true;
}

export function buildChildEnv({ config, dataDir, apiKeys = {}, extra = {}, platform = process.platform, inheritedProxy = "", inheritedNoProxy = "", hostEnv = process.env }) {
  const j = platform === "win32" ? win32.join : join;
  const env = {
    PATH: controlledPath(dataDir, platform, hostEnv),
    HOME: j(dataDir, "home"),
    TMPDIR: j(dataDir, "tmp"),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
    // Windows 控制台默认 GBK，emoji 正文打印会 UnicodeEncodeError。
    // 注意 python -I 隔离模式会忽略这两个环境变量，真正生效靠
    // 启动参数 -X utf8 与 xkit.py 入口 reconfigure（双保险）；
    // 这里恒定注入是给非隔离的 uv/python 子进程兜底。
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    XKIT_STATE: j(dataDir, "state.json"),
    XKIT_SEARXNG_AUTOSTART: "0",
    XKIT_GROK: "0",
    XKIT_SEARCH_DIRECT: config.searchDirect === "forbid" ? "0" : "1",
    UV_CACHE_DIR: j(dataDir, "uv-cache"),
    UV_PYTHON_INSTALL_DIR: j(dataDir, "python"),
    UV_PROJECT_ENVIRONMENT: j(dataDir, "venv"),
    UV_NO_PROGRESS: "1",
    UV_PYTHON_PREFERENCE: "only-managed",
  };
  if (platform === "win32") {
    // Windows 必需系统变量（只补必需，不整表继承）：Python/uv/curl
    // 启动与临时目录、用户目录解析靠它们。HOME/USERPROFILE/TEMP
    // 一律指向插件数据目录内，保持隔离口径与 posix 一致。
    const systemRoot = hostEnv.SystemRoot || hostEnv.windir || "C:\\Windows";
    const homeDir = j(dataDir, "home");
    env.SystemRoot = systemRoot;
    env.windir = systemRoot;
    env.ComSpec = hostEnv.ComSpec || win32.join(systemRoot, "System32", "cmd.exe");
    env.PATHEXT = hostEnv.PATHEXT || ".COM;.EXE;.BAT;.CMD";
    env.USERPROFILE = homeDir;
    env.HOMEDRIVE = win32.parse(homeDir).root.replace(/\\$/, "") || "C:";
    env.HOMEPATH = homeDir.slice(env.HOMEDRIVE.length) || "\\";
    env.APPDATA = j(homeDir, "AppData", "Roaming");
    env.LOCALAPPDATA = j(homeDir, "AppData", "Local");
    env.TEMP = j(dataDir, "tmp");
    env.TMP = j(dataDir, "tmp");
    if (hostEnv.NUMBER_OF_PROCESSORS) env.NUMBER_OF_PROCESSORS = hostEnv.NUMBER_OF_PROCESSORS;
    if (hostEnv.PROCESSOR_ARCHITECTURE) env.PROCESSOR_ARCHITECTURE = hostEnv.PROCESSOR_ARCHITECTURE;
  }
  // 出网代理是白名单的唯一窄例外：config.proxyUrl 优先，否则透传宿主
  // 标准代理变量（容器/公司网靠它出网）。值可能含凭据，绝不进日志/返回。
  const proxy = config.proxyUrl || inheritedProxy;
  if (proxy) {
    env.HTTP_PROXY = proxy; env.HTTPS_PROXY = proxy; env.ALL_PROXY = proxy;
    env.http_proxy = proxy; env.https_proxy = proxy; env.all_proxy = proxy;
    env.NO_PROXY = inheritedNoProxy || "localhost,127.0.0.1,::1";
    env.no_proxy = env.NO_PROXY;
  }
  if (config.rsshubUrl) env.XKIT_RSSHUB_URL = config.rsshubUrl;
  if (config.searxngUrl) env.XKIT_SEARXNG_URL = config.searxngUrl;
  if (config.torProxy) env.XKIT_TOR_PROXY = config.torProxy;
  const keyMap = [
    ["tavily", "XKIT_TAVILY_API_KEY", config.tavilyApiKey],
    ["exa", "XKIT_EXA_API_KEY", config.exaApiKey],
    ["keenable", "XKIT_KEENABLE_API_KEY", config.keenableApiKey],
  ];
  for (const [name, varName, fromConfig] of keyMap) {
    const value = apiKeys[name] || fromConfig || "";
    if (value) env[varName] = value;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (!extraAllowed(k)) continue;
    env[k] = String(v);
  }
  return env;
}

// uv 自身命令（python install / sync）的环境：同样白名单，
// 镜像变量按选源结果注入（只进子进程，不写用户全局配置）。
export function buildUvEnv({ config, dataDir, mirror = {}, platform = process.platform, inheritedProxy = "", inheritedNoProxy = "", hostEnv = process.env }) {
  const env = buildChildEnv({ config, dataDir, platform, inheritedProxy, inheritedNoProxy, hostEnv });
  if (mirror.pythonMirror) env.UV_PYTHON_INSTALL_MIRROR = mirror.pythonMirror;
  if (mirror.defaultIndex) env.UV_DEFAULT_INDEX = mirror.defaultIndex;
  return env;
}

export { FORBIDDEN as FORBIDDEN_ENV_VARS };

// 从宿主环境只摘标准代理变量（其余一律不继承）。
export function inheritedProxyFromEnv(env = process.env) {
  return {
    inheritedProxy: env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || "",
    inheritedNoProxy: env.NO_PROXY || env.no_proxy || "",
  };
}
