// dsh-xkit：DSH 里免登录读 X（帖子/评论/账号/搜索/榜单）。
// Node 外壳 + 打包的 muse-xkit Python（MIT）+ uv 管 Python 3.12。
// 首次工具调用懒 bootstrap：已有 uv 直接用，没有则按出口 IP 选
// 国内/国外源下载固定版 uv（哈希校验，不执行 installer 脚本）。
// apply 必须 fail-soft：插件是 required 级，启动失败整机起不来。
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { normalizeConfig, resolveDataDir } from "./lib/config.js";
import { ENVELOPE_SCHEMA, renderEnvelope } from "./lib/envelope.js";
import { XkitRuntime } from "./lib/runtime.js";
import { registerBundledSkill } from "./lib/skillText.js";
import { TOOLS } from "./lib/tools.js";
import { SettingsStore } from "./lib/settings.js";
import { SETTINGS_PREFIX, createSettingsHandler } from "./lib/settingsRoutes.js";

export const name = "dsh-xkit";
// credentials 不进 inject：headless profile 没有该服务，声明了插件会
// pending 不激活。改运行时 ctx.get 可选获取，没有就当没配 key。
export const inject = ["tools", "skills"];

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
// 首次 bootstrap 可能下载 uv+Python，工具超时要在命令超时外留安装余量。
const BOOTSTRAP_ALLOWANCE_MS = 600_000;

// API key 凭据域引用名（DSH 凭据域里存，值不进 config/日志/返回）。
const CREDENTIAL_REFS = {
  tavily: "DSH_XKIT_TAVILY_API_KEY",
  exa: "DSH_XKIT_EXA_API_KEY",
  keenable: "DSH_XKIT_KEENABLE_API_KEY",
};

export async function apply(ctx, rawConfig = {}) {
  const { config, warnings } = normalizeConfig(rawConfig);
  for (const warning of warnings) console.warn(`[dsh-xkit] ${warning}`);
  const dataDir = resolveDataDir(config);
  // 设置页保存值覆盖 cordis config，保存即生效（runtime 每次现取）。
  const settingsStore = await new SettingsStore({ dataDir, baseConfig: config }).load();
  for (const warning of settingsStore.warnings) console.warn(`[dsh-xkit] ${warning}`);

  const resolveApiKeys = async () => {
    const keys = {};
    let credentials = null;
    try { credentials = ctx.get?.("credentials") ?? null; } catch { credentials = null; }
    if (!credentials?.resolve) return keys;
    for (const [name, ref] of Object.entries(CREDENTIAL_REFS)) {
      try {
        const resolved = await credentials.resolve(ref);
        const value = typeof resolved === "string" ? resolved : resolved?.value;
        if (value) keys[name] = value;
      } catch { /* 凭据域没有就当没配，免 key 通道够用 */ }
    }
    return keys;
  };

  const runtime = new XkitRuntime({
    config: settingsStore.effectiveConfig(),
    configProvider: () => settingsStore.effectiveConfig(),
    configWarnings: warnings, dataDir, pluginRoot: PLUGIN_ROOT,
    resolveApiKeys,
    log: (line) => console.info(line),
  });

  // 随包 skill 注册：失败只警告，不拖垮启动。
  try {
    const skillText = readFileSync(new URL("./skills/xkit/SKILL.md", import.meta.url), "utf8");
    const dispose = registerBundledSkill(ctx.skills, skillText);
    if (dispose) ctx.effect(() => dispose);
  } catch (err) {
    console.warn("[dsh-xkit] skill 注册失败（不影响 xkit 工具）:", err?.message ?? err);
  }

  for (const tool of TOOLS) {
    ctx.tools.register(defineTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      output: { schema: ENVELOPE_SCHEMA, render: renderEnvelope },
      timeoutMs: (tool.downloadTimeoutMs || tool.timeoutMs) + BOOTSTRAP_ALLOWANCE_MS,
      isConcurrencySafe: () => !tool.exclusive,
      async execute(args, exec) {
        return runtime.executeTool(tool, args, exec);
      },
    }));
  }
  // 设置页数据桥：webServer 是可选设施，不进 inject；没有就只有工具、
  // 没有设置栏目数据（headless 优雅降级），绝不拖垮启动。
  const routeDisposers = [];
  let routesRegistered = false;
  const registerSettingsRoutes = (webServerArg) => {
    if (routesRegistered) return;
    let webServer = webServerArg;
    try { webServer = webServer ?? ctx.get("webServer"); } catch { webServer = null; }
    if (!webServer || typeof webServer.register !== "function") return;
    try {
      routeDisposers.push(webServer.register({
        kind: "prefix",
        path: SETTINGS_PREFIX,
        handler: createSettingsHandler({
          store: settingsStore, runtime, dataDir,
          getDirectoryPicker: () => { try { return ctx.get("directoryPicker"); } catch { return null; } },
        }),
      }));
      routesRegistered = true;
    } catch (err) {
      console.warn("[dsh-xkit] 设置页路由注册失败（工具不受影响）:", err?.message ?? err);
    }
  };
  registerSettingsRoutes(undefined);
  ctx.on("internal/service", (service, value) => {
    if (service === "webServer") registerSettingsRoutes(value);
  });
  ctx.effect(() => () => {
    for (const dispose of routeDisposers.splice(0)) { try { dispose(); } catch { /* 已移除 */ } }
    routesRegistered = false;
  });

  console.info(`[dsh-xkit] 已注册 ${TOOLS.length} 个 xkit 工具，数据目录 ${dataDir}`);
}
