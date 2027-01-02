// 运行时编排：bootstrap 单飞 + 失败冷却、命令队列、media 配额、
// 信封组装。index.js 只做 DSH 注册，逻辑都在这里以便单测。
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { buildChildEnv, inheritedProxyFromEnv } from "./env.js";
import { buildEnvelope, errorEnvelope } from "./envelope.js";
import { findCurl } from "./proxyFetch.js";
import { redactSensitive } from "./redact.js";
import { BusyError, CommandQueue, runProcess } from "./runner.js";
import { InputError } from "./tools.js";
import { assertSafeDataSubdirs, bootstrap as defaultBootstrap, BootstrapError } from "./uv.js";
import { manifestUsage, recordDownloads, seedLegacyManifest, validateMediaDir } from "./settings.js";

// 直连明示只对搜索类命令成立：search/search-users/watch/cn 走搜索腿，
// status 用固定探针词试探搜索腿。读帖/扒账号等非搜索工具永不加这条
// 警告（2026-12-18 真机误报）。只认 stderr 的 [xkit] 行与 stdout
// 信封 channel 字段里的 (direct) 标记，帖子正文出现 "(direct)"
// 不触发。
const DIRECT_WARN_COMMANDS = new Set(["search", "search-users", "watch", "cn", "status"]);
export function directSearchWarning(command, stdout = "", stderr = "", { searchDirect = "allow", proxyConfigured = false } = {}) {
  if (!DIRECT_WARN_COMMANDS.has(command)) return null;
  // QA M1：forbid 时索引腿被跳过、根本没发连接，上游仍打 (direct)
  // 标记，不能报「已暴露」。M2：配了出网代理时 (direct) 只表示没走
  // Tor，出口是代理 IP 不是本机 IP，同样不报直连暴露。
  if (searchDirect === "forbid" || proxyConfigured) return null;
  const inStderr = String(stderr).split(/\r?\n/)
    .some((l) => l.startsWith("[xkit]") && l.includes("(direct)"));
  const inChannel = /"channel"\s*:\s*"[^"]*\(direct\)/.test(String(stdout));
  if (!inStderr && !inChannel) return null;
  return "本次部分搜索通道无 Tor 直连，出口 IP 已暴露给搜索服务（关设置页「允许直连搜索」开关、即 config searchDirect=forbid 可禁止直连）";
}

export const MEDIA_MAX_FILES = 20;
export const MEDIA_MAX_BYTES = 200 * 1024 * 1024;

// 存量统计只数普通文件：符号链接不数、不跟随（lstat）。
export async function downloadsUsage(dir) {
  let files = 0, bytes = 0;
  const names = [];
  for (const name of await readdir(dir).catch(() => [])) {
    const info = await lstat(join(dir, name)).catch(() => null);
    if (info?.isFile()) { files += 1; bytes += info.size; names.push(name); }
  }
  return { files, bytes, names };
}

export class XkitRuntime {
  constructor({
    config, configProvider = null, configWarnings = [], dataDir, pluginRoot,
    resolveApiKeys = async () => ({}),
    bootstrapFn = defaultBootstrap,
    run = runProcess,
    fetchImpl = null, // null = bootstrap 按代理配置自动选 fetch
    env = process.env,
    log = () => {},
    failureCooldownMs = 60_000,
  }) {
    this._config = config;
    // 设置页保存后即时生效：每次工具调用现取生效配置。
    this.configProvider = configProvider || (() => this._config);
    this.configWarnings = configWarnings;
    this.dataDir = dataDir;
    this.pluginRoot = pluginRoot;
    this.resolveApiKeys = resolveApiKeys;
    this.bootstrapFn = bootstrapFn;
    this.run = run;
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.curlWarningShown = false;
    this.lastBootstrapError = null;
    this.log = log;
    this.failureCooldownMs = failureCooldownMs;
    this.queue = new CommandQueue({ maxConcurrent: 2 });
    this.bootstrapPromise = null;
    this.bootstrapState = null;
    this.bootstrapFailure = null; // { error, at }
  }

  get config() { return this.configProvider(); }
  set config(v) { this._config = v; }

  mediaDir() { return this.config.mediaDir || join(this.dataDir, "downloads"); }
  mediaLimits() {
    return {
      maxFiles: this.config.mediaMaxFiles || MEDIA_MAX_FILES,
      maxBytes: (this.config.mediaMaxMB || 200) * 1024 * 1024,
    };
  }

  // 单飞 bootstrap；失败后冷却期内直接回同一错误，不反复下载重试。
  async ensureReady(signal) {
    if (this.bootstrapState) return this.bootstrapState;
    if (this.bootstrapFailure && Date.now() - this.bootstrapFailure.at < this.failureCooldownMs) {
      throw this.bootstrapFailure.error;
    }
    if (!this.bootstrapPromise) {
      this.bootstrapPromise = this.bootstrapFn({
        config: this.config, dataDir: this.dataDir, pluginRoot: this.pluginRoot,
        fetchImpl: this.fetchImpl, signal: null, // 单飞任务不绑单个调用的取消
        run: this.run, log: this.log, env: this.env,
      }).then((state) => {
        this.bootstrapState = state;
        this.bootstrapFailure = null;
        return state;
      }).catch((err) => {
        this.bootstrapFailure = { error: err, at: Date.now() };
        this.lastBootstrapError = redactSensitive(err?.message || String(err));
        throw err;
      }).finally(() => { this.bootstrapPromise = null; });
    }
    // 等待者可被自己的 signal 取消，但不影响单飞任务本身。
    if (!signal) return this.bootstrapPromise;
    return Promise.race([
      this.bootstrapPromise,
      new Promise((_, reject) => {
        if (signal.aborted) reject(Object.assign(new Error("已取消"), { code: "aborted" }));
        else signal.addEventListener("abort", () => reject(Object.assign(new Error("已取消"), { code: "aborted" })), { once: true });
      }),
    ]);
  }

  async executeTool(tool, args, exec = {}) {
    const started = Date.now();
    const warnings = [...this.configWarnings];
    // curl 缺失明示：status 每次都报，其他工具首次调用报一次。
    const curlPath = findCurl(this.env);
    if (!curlPath && (tool.name === "xkit_status" || !this.curlWarningShown)) {
      warnings.push(process.platform === "win32"
        ? "未找到 curl.exe：搜索腿（DuckDuckGo/Startpage/Tavily/You/Exa 等）会降级或不可用；若配置了出网代理，uv 下载链也无法经代理下载。Windows 10+ 一般自带 curl.exe（System32），请确认系统版本或安装 curl 后重试"
        : "未找到 curl：搜索腿（DuckDuckGo/Startpage/Tavily/You/Exa 等）会降级或不可用；若配置了出网代理，uv 下载链也无法经代理下载。请安装 curl 后重试");
      this.curlWarningShown = true;
    }
    let built;
    try {
      built = tool.build(args ?? {}, {
        config: this.config,
        downloadsDir: this.mediaDir(),
      });
    } catch (err) {
      if (err instanceof InputError) {
        return errorEnvelope(tool.command, {
          code: "bad_input", message: err.message, elapsedMs: Date.now() - started,
          hint: "按工具说明修正参数后重试", warnings,
        });
      }
      throw err;
    }
    warnings.push(...(built.warnings || []));

    let state;
    try {
      state = await this.ensureReady(exec.signal);
    } catch (err) {
      if (err?.code === "aborted") {
        return errorEnvelope(tool.command, {
          code: "timeout", message: "等待运行时安装时被取消（安装仍在后台继续）",
          retryable: true, elapsedMs: Date.now() - started, warnings,
          hint: "稍后重试，首次安装完成后后续调用很快",
        });
      }
      const envelope = errorEnvelope(tool.command, {
        code: err instanceof BootstrapError ? err.code : "env_missing",
        message: redactSensitive(err.message), retryable: err.retryable !== false,
        hint: redactSensitive(err.hint || "看 README 故障排查"),
        elapsedMs: Date.now() - started, warnings,
      });
      if (tool.name === "xkit_status") {
        envelope.data = { curlAvailable: Boolean(curlPath), lastError: this.lastBootstrapError };
      }
      return envelope;
    }

    if (tool.name === "xkit_status") {
      warnings.push(
        `运行时：uv ${state.uvVersion}（来源 ${state.uvSource}${state.downloadSource ? `，下载源 ${state.downloadSource}` : ""}），` +
        `Python 3.12 venv，选源档位 ${state.region}${state.country ? `（出口国家 ${state.country}）` : ""}`,
      );
    }

    const timeoutMs = built.isDownload ? (tool.downloadTimeoutMs || tool.timeoutMs) : tool.timeoutMs;
    let beforeUsage = null;

    // media 下载走独占队列，且配额查算/钳制/env 注入都在独占区内做，
    // 并发调用不会同时通过存量检查把配额冲爆。
    const runOnce = async () => {
      let argv = built.argv;
      const extra = {};
      if (built.isDownload) {
        const mediaDir = this.mediaDir();
        const { maxFiles, maxBytes } = this.mediaLimits();
        try {
          const check = await validateMediaDir(mediaDir);
          if (!check.ok) throw new Error(`媒体存放位置不合法：${check.reason}`);
          const { mkdir } = await import("node:fs/promises");
          await mkdir(mediaDir, { recursive: true });
          if (mediaDir === join(this.dataDir, "downloads")) {
            await assertSafeDataSubdirs(this.dataDir, ["downloads"]);
          }
        } catch (err) {
          return { early: errorEnvelope(tool.command, {
            code: "env_missing", message: redactSensitive(err.message),
            hint: "到设置页检查媒体存放位置后重试",
            elapsedMs: Date.now() - started, warnings,
          }) };
        }
        if (mediaDir === join(this.dataDir, "downloads")) {
          await seedLegacyManifest(this.dataDir, mediaDir).catch(() => {});
        }
        beforeUsage = await manifestUsage(this.dataDir, mediaDir);
        beforeUsage.dirNames = (await downloadsUsage(mediaDir)).names;
        const remainingFiles = maxFiles - beforeUsage.files;
        const remainingBytes = maxBytes - beforeUsage.bytes;
        if (remainingFiles <= 0 || remainingBytes <= 0) {
          return { early: errorEnvelope(tool.command, {
            code: "bad_input", elapsedMs: Date.now() - started, warnings,
            message: `媒体下载配额已满（已用 ${beforeUsage.files} 文件 / ${Math.round(beforeUsage.bytes / 1024 / 1024)}MB，上限 ${maxFiles} 文件 / ${Math.round(maxBytes / 1024 / 1024)}MB）`,
            hint: "到设置页清理已下载，或调大上限后再下载",
          }) };
        }
        // count 按剩余文件数钳制，并明示；字节硬顶由 xkit.py 按
        // XKIT_MEDIA_MAX_* 在下载中流式刹车。
        const countIdx = argv.indexOf("--count");
        if (countIdx >= 0) {
          const requested = Number(argv[countIdx + 1]);
          const clamped = Math.min(requested, remainingFiles);
          if (clamped < requested) {
            argv = [...argv];
            argv[countIdx + 1] = String(clamped);
            warnings.push(`media 下载 count 已按剩余配额钳制：${requested} → ${clamped}（剩余 ${remainingFiles} 文件 / ${Math.round(remainingBytes / 1024 / 1024)}MB）`);
          }
        }
        extra.XKIT_MEDIA_MAX_FILES = String(remainingFiles);
        extra.XKIT_MEDIA_MAX_BYTES = String(remainingBytes);
      }
      const apiKeys = await this.resolveApiKeys().catch(() => ({}));
      const env = buildChildEnv({
        config: this.config, dataDir: this.dataDir, apiKeys, extra,
        ...inheritedProxyFromEnv(this.env),
      });
      if (tool.name === "xkit_status") env.XKIT_STATUS_PROBE_CAP = "15";
      const result = await this.run({
        command: state.pythonPath,
        // -X utf8：-I 隔离模式忽略 PYTHONIOENCODING/PYTHONUTF8 环境
        // 变量，Windows GBK 控制台下 emoji 正文打印会崩；命令行
        // 参数不受隔离模式影响，强制 UTF-8 模式。
        args: ["-I", "-X", "utf8", join(this.pluginRoot, "python", "scripts", "xkit.py"), ...argv],
        env, cwd: this.dataDir, input: built.input ?? null,
        timeoutMs, signal: exec.signal,
      });
      // 清单登记必须在独占区内完成，否则并发下载会看到旧用量冲破配额。
      let newFiles = [];
      if (built.isDownload && result.code === 0) {
        const mediaDir = this.mediaDir();
        const listing = await downloadsUsage(mediaDir);
        newFiles = listing.names.filter((n) => !(beforeUsage?.dirNames || []).includes(n));
        await recordDownloads(this.dataDir, mediaDir, newFiles).catch(() => {});
      }
      return { result, newFiles };
    };

    let outcome;
    try {
      outcome = await this.queue.run(runOnce, {
        exclusive: Boolean(tool.exclusive || built.isDownload),
        queueTimeoutMs: built.isDownload ? 300_000 : 30_000,
        signal: exec.signal,
      });
    } catch (err) {
      if (err instanceof BusyError) {
        return errorEnvelope(tool.command, {
          code: "busy", message: err.message, retryable: true,
          elapsedMs: Date.now() - started, warnings, hint: "等当前 xkit 任务完成后再试",
        });
      }
      if (err?.code === "aborted") {
        return errorEnvelope(tool.command, {
          code: "timeout", message: "排队时被取消", retryable: true,
          elapsedMs: Date.now() - started, warnings,
        });
      }
      throw err;
    }
    if (outcome.early) return outcome.early;
    const result = outcome.result;

    const directWarn = directSearchWarning(tool.command, result.stdout, result.stderr, {
      searchDirect: this.config.searchDirect,
      // inheritedProxyFromEnv 返回对象 {inheritedProxy, inheritedNoProxy}，
      // 必须取 .inheritedProxy，否则恒真、警告永不发出（0.3.2 bug）。
      proxyConfigured: Boolean(this.config.proxyUrl || inheritedProxyFromEnv(this.env).inheritedProxy),
    });
    if (directWarn) warnings.push(directWarn);
    const envelope = buildEnvelope({
      command: tool.command, result, jsonMode: Boolean(tool.jsonMode), extraWarnings: warnings, postLimit: built.postLimit ?? null,
    });
    if (tool.name === "xkit_status") {
      // v3 status --json：结构化 channels 在 data 里，矩阵文本在
      // text 里；合并运行时字段，不覆盖 channels。
      const channels = Array.isArray(envelope.data?.channels)
        ? envelope.data.channels : [];
      envelope.data = {
        channels,
        curlAvailable: Boolean(curlPath),
        lastError: this.lastBootstrapError,
      };
    }

    if (built.isDownload && envelope.ok) {
      const mediaDir = this.mediaDir();
      const { maxFiles, maxBytes } = this.mediaLimits();
      const newFiles = outcome.newFiles || [];
      const after = await manifestUsage(this.dataDir, mediaDir);
      envelope.warnings.push(
        `本次下载 ${newFiles.length} 个文件到 ${mediaDir}：${newFiles.slice(0, 20).join(", ") || "无新文件（可能已存在）"}` +
        `；已用 ${after.files} 文件 / ${Math.round(after.bytes / 1024 / 1024)}MB（上限 ${maxFiles} / ${Math.round(maxBytes / 1024 / 1024)}MB）`,
      );
      if (after.files > maxFiles || after.bytes > maxBytes) {
        envelope.warnings.push("下载后已用超过上限，下次下载将被暂停；到设置页清理或调大上限（不会自动删文件）");
      }
    }
    return envelope;
  }
}
