// 运行时编排：bootstrap 单飞 + 失败冷却、命令队列、media 配额、
// 信封组装。index.js 只做 DSH 注册，逻辑都在这里以便单测。
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { buildChildEnv, inheritedProxyFromEnv } from "./env.js";
import { buildEnvelope, errorEnvelope } from "./envelope.js";
import { BusyError, CommandQueue, runProcess } from "./runner.js";
import { InputError } from "./tools.js";
import { bootstrap as defaultBootstrap, BootstrapError } from "./uv.js";

export const MEDIA_MAX_FILES = 20;
export const MEDIA_MAX_BYTES = 200 * 1024 * 1024;

async function downloadsUsage(dir) {
  let files = 0, bytes = 0;
  const names = await readdir(dir).catch(() => []);
  for (const name of names) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (info?.isFile()) { files += 1; bytes += info.size; }
  }
  return { files, bytes, names };
}

export class XkitRuntime {
  constructor({
    config, configWarnings = [], dataDir, pluginRoot,
    resolveApiKeys = async () => ({}),
    bootstrapFn = defaultBootstrap,
    run = runProcess,
    fetchImpl = fetch,
    log = () => {},
    failureCooldownMs = 60_000,
  }) {
    this.config = config;
    this.configWarnings = configWarnings;
    this.dataDir = dataDir;
    this.pluginRoot = pluginRoot;
    this.resolveApiKeys = resolveApiKeys;
    this.bootstrapFn = bootstrapFn;
    this.run = run;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.failureCooldownMs = failureCooldownMs;
    this.queue = new CommandQueue({ maxConcurrent: 2 });
    this.bootstrapPromise = null;
    this.bootstrapState = null;
    this.bootstrapFailure = null; // { error, at }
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
        run: this.run, log: this.log,
      }).then((state) => {
        this.bootstrapState = state;
        this.bootstrapFailure = null;
        return state;
      }).catch((err) => {
        this.bootstrapFailure = { error: err, at: Date.now() };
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
    let built;
    try {
      built = tool.build(args ?? {}, {
        config: this.config,
        downloadsDir: join(this.dataDir, "downloads"),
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
      return errorEnvelope(tool.command, {
        code: err instanceof BootstrapError ? err.code : "env_missing",
        message: err.message, retryable: err.retryable !== false,
        hint: err.hint || "看 README 故障排查", elapsedMs: Date.now() - started, warnings,
      });
    }

    if (tool.name === "xkit_status") {
      warnings.push(
        `运行时：uv ${state.uvVersion}（来源 ${state.uvSource}${state.downloadSource ? `，下载源 ${state.downloadSource}` : ""}），` +
        `Python 3.12 venv，选源档位 ${state.region}${state.country ? `（出口国家 ${state.country}）` : ""}`,
      );
    }

    // media 下载配额：下载前查存量，超额直接拒；下载后复查并报告。
    let beforeUsage = null;
    if (built.isDownload) {
      beforeUsage = await downloadsUsage(join(this.dataDir, "downloads"));
      if (beforeUsage.files >= MEDIA_MAX_FILES || beforeUsage.bytes >= MEDIA_MAX_BYTES) {
        return errorEnvelope(tool.command, {
          code: "bad_input", elapsedMs: Date.now() - started, warnings,
          message: `媒体下载配额已满（${beforeUsage.files} 文件 / ${Math.round(beforeUsage.bytes / 1024 / 1024)}MB，上限 ${MEDIA_MAX_FILES} 文件 / 200MB）`,
          hint: "清理插件数据目录 downloads/ 后再下载",
        });
      }
    }

    const apiKeys = await this.resolveApiKeys().catch(() => ({}));
    const env = buildChildEnv({ config: this.config, dataDir: this.dataDir, apiKeys, ...inheritedProxyFromEnv() });
    if (tool.name === "xkit_status") env.XKIT_STATUS_PROBE_CAP = "15";
    const timeoutMs = built.isDownload ? (tool.downloadTimeoutMs || tool.timeoutMs) : tool.timeoutMs;

    let result;
    try {
      result = await this.queue.run(
        () => this.run({
          command: state.pythonPath,
          args: ["-I", join(this.pluginRoot, "python", "scripts", "xkit.py"), ...built.argv],
          env, cwd: this.dataDir, input: built.input ?? null,
          timeoutMs, signal: exec.signal,
        }),
        { exclusive: Boolean(tool.exclusive), queueTimeoutMs: 30_000, signal: exec.signal },
      );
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

    // 直连明示：channel/text 里出现 (direct) 说明无 Tor 直连了搜索服务。
    if (/(direct)/.test(result.stdout) || /(direct)/.test(result.stderr)) {
      warnings.push("本次部分搜索通道无 Tor 直连，出口 IP 已暴露给搜索服务（config.searchDirect=forbid 可禁止直连）");
    }
    const envelope = buildEnvelope({
      command: tool.command, result, jsonMode: Boolean(tool.jsonMode), extraWarnings: warnings, postLimit: built.postLimit ?? null,
    });

    if (built.isDownload && envelope.ok) {
      const after = await downloadsUsage(join(this.dataDir, "downloads"));
      const newFiles = after.names.filter((n) => !beforeUsage.names.includes(n));
      envelope.warnings.push(
        `本次下载 ${newFiles.length} 个文件到数据目录 downloads/：${newFiles.slice(0, 20).join(", ") || "无新文件（可能已存在）"}` +
        `；存量 ${after.files} 文件 / ${Math.round(after.bytes / 1024 / 1024)}MB（上限 ${MEDIA_MAX_FILES} / 200MB）`,
      );
      if (after.files > MEDIA_MAX_FILES || after.bytes > MEDIA_MAX_BYTES) {
        envelope.warnings.push("下载后存量已超过配额，下次下载将被拒绝，请清理 downloads/");
      }
    }
    return envelope;
  }
}
