// 子进程运行器：独立进程组、超时/取消杀整组（无孤儿）、输出封顶。
// 并发队列：全局信号量 2；独占命令（search/watch/status/trends）
// 运行时不许有其他子进程，且后来的普通命令不许插队越过等待中的独占命令。
import { spawn } from "node:child_process";

export class BusyError extends Error {
  constructor(message = "xkit 子进程队列忙，请稍后重试") {
    super(message); this.name = "BusyError"; this.code = "busy";
  }
}

const STDOUT_CAP = 2 * 1024 * 1024;
const STDERR_CAP = 256 * 1024;

// 杀进程命令构造（单测可验）：Windows 没有进程组信号，
// 用 taskkill /T 杀整棵进程树，/F 强制；posix 杀负 pid 进程组。
export function killTreeCommand(pid, platform = process.platform) {
  if (platform === "win32") {
    return { command: "taskkill", args: ["/pid", String(pid), "/T", "/F"] };
  }
  return null; // posix 走 process.kill(-pid, signal)
}

function killGroup(child, signal, platform = process.platform, spawnImpl = spawn) {
  if (!child.pid) return;
  if (platform === "win32") {
    // 先温和请求退出，宽限后由调用方再调本函数强制杀树；
    // SIGKILL 语义直接 taskkill /T /F。
    if (signal === "SIGKILL") {
      const { command, args } = killTreeCommand(child.pid, platform);
      try {
        const killer = spawnImpl(command, args, { shell: false, stdio: "ignore", windowsHide: true });
        killer.on?.("error", () => { try { child.kill(); } catch { /* 已退出 */ } });
      } catch { try { child.kill(); } catch { /* 已退出 */ } }
    } else {
      try { child.kill(); } catch { /* 已退出 */ }
    }
    return;
  }
  try { process.kill(-child.pid, signal); }
  catch { try { child.kill(signal); } catch { /* 已退出 */ } }
}

// 运行一个子进程。永不 throw 业务错误，统一返回结果对象；
// 只有 spawn 本身失败（如二进制不存在）才以 spawnError 字段报告。
export function runProcess({
  command, args = [], env, cwd, input = null,
  timeoutMs = 60_000, signal = null,
  stdoutCap = STDOUT_CAP, stderrCap = STDERR_CAP,
  killGraceMs = 2_000, platform = process.platform, spawnImpl = spawn,
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawnImpl(command, args, {
        env, cwd, detached: platform !== "win32", shell: false,
        windowsHide: platform === "win32",
        stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: "", elapsedMs: 0, timedOut: false, aborted: false, spawnError: err });
      return;
    }
    const outChunks = [], errChunks = [];
    let outBytes = 0, errBytes = 0, outputOverflow = false;
    let timedOut = false, aborted = false, settled = false;
    let killTimer = null, graceTimer = null;

    const terminate = (why) => {
      if (why === "timeout") timedOut = true;
      if (why === "abort") aborted = true;
      killGroup(child, "SIGTERM", platform, spawnImpl);
      if (!graceTimer) {
        graceTimer = setTimeout(() => killGroup(child, "SIGKILL", platform, spawnImpl), killGraceMs);
        graceTimer.unref?.();
      }
    };
    const onAbort = () => terminate("abort");
    if (signal) {
      if (signal.aborted) terminate("abort");
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      killTimer = setTimeout(() => terminate("timeout"), timeoutMs);
      killTimer.unref?.();
    }
    child.stdout.on("data", (chunk) => {
      outBytes += chunk.length;
      if (outBytes > stdoutCap) {
        if (!outputOverflow) { outputOverflow = true; terminate("overflow"); }
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      errBytes += chunk.length;
      if (errBytes > stderrCap) return; // stderr 超限只丢弃不杀
      errChunks.push(chunk);
    });
    if (input !== null && child.stdin) {
      child.stdin.on("error", () => { /* 子进程先退，忽略 EPIPE */ });
      child.stdin.end(input);
    }
    const done = (code, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (signal) signal.removeEventListener?.("abort", onAbort);
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        elapsedMs: Date.now() - started,
        timedOut, aborted, outputOverflow, spawnError,
      });
    };
    child.on("error", (err) => done(null, err));
    child.on("close", (code) => done(code));
  });
}

// 并发队列。run(fn, {exclusive, queueTimeoutMs, signal})
export class CommandQueue {
  constructor({ maxConcurrent = 2 } = {}) {
    this.maxConcurrent = maxConcurrent;
    this.running = 0;
    this.runningExclusive = false;
    this.waiting = [];
  }

  #canStart(entry) {
    if (this.runningExclusive) return false;
    if (entry.exclusive) return this.running === 0 && this.waiting[0] === entry;
    if (this.running >= this.maxConcurrent) return false;
    // 公平性：前面有独占命令在等，后来的普通命令不插队
    const idx = this.waiting.indexOf(entry);
    return !this.waiting.slice(0, idx).some((e) => e.exclusive);
  }

  #pump() {
    for (const entry of [...this.waiting]) {
      if (!this.#canStart(entry)) continue;
      this.waiting.splice(this.waiting.indexOf(entry), 1);
      entry.start();
      if (entry.exclusive) break;
    }
  }

  run(fn, { exclusive = false, queueTimeoutMs = 30_000, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      const entry = { exclusive, start: null };
      let queueTimer = null;
      const cleanup = () => {
        if (queueTimer) clearTimeout(queueTimer);
        if (signal) signal.removeEventListener?.("abort", onAbort);
      };
      const onAbort = () => {
        const idx = this.waiting.indexOf(entry);
        if (idx >= 0) {
          this.waiting.splice(idx, 1);
          cleanup();
          const err = new Error("已取消（排队中）");
          err.code = "aborted";
          reject(err);
          this.#pump();
        }
      };
      entry.start = () => {
        cleanup();
        this.running += 1;
        if (exclusive) this.runningExclusive = true;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            this.running -= 1;
            if (exclusive) this.runningExclusive = false;
            this.#pump();
          });
      };
      if (signal?.aborted) { onAbort(); return; }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(entry);
      queueTimer = setTimeout(() => {
        const idx = this.waiting.indexOf(entry);
        if (idx >= 0) {
          this.waiting.splice(idx, 1);
          cleanup();
          reject(new BusyError());
          this.#pump();
        }
      }, queueTimeoutMs);
      queueTimer.unref?.();
      this.#pump();
    });
  }
}
