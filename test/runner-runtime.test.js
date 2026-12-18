import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommandQueue, runProcess, BusyError } from "../lib/runner.js";
import { XkitRuntime } from "../lib/runtime.js";
import { TOOLS } from "../lib/tools.js";
import { normalizeConfig } from "../lib/config.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("runProcess 超时杀整个进程组，无孤儿", async () => {
  // 父进程派生子进程写心跳文件；超时后两者都应被杀。
  const dir = await mkdtemp(join(tmpdir(), "xkit-kill-"));
  const heartbeat = join(dir, "hb");
  const script = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    spawn(process.execPath, ["-e", "setInterval(()=>require('fs').appendFileSync(process.argv[1],'x'),50)", ${JSON.stringify(heartbeat)}], { stdio: "ignore" });
    setInterval(() => {}, 1000);
  `;
  const result = await runProcess({
    command: process.execPath, args: ["-e", script],
    env: { PATH: "/usr/bin:/bin" }, timeoutMs: 400, killGraceMs: 300,
  });
  assert.equal(result.timedOut, true);
  const { stat } = await import("node:fs/promises");
  const size1 = (await stat(heartbeat).catch(() => ({ size: 0 }))).size;
  await sleep(400);
  const size2 = (await stat(heartbeat).catch(() => ({ size: 0 }))).size;
  assert.equal(size2, size1, "子进程不应在超时后继续写心跳（孤儿）");
});

test("runProcess 输出封顶", async () => {
  const result = await runProcess({
    command: process.execPath,
    args: ["-e", "process.stdout.write('x'.repeat(5*1024*1024))"],
    env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, stdoutCap: 1024 * 1024,
  });
  assert.equal(result.outputOverflow, true);
  assert.ok(result.stdout.length <= 1024 * 1024);
});

test("队列：信号量 2、独占互斥、排队超时 busy", async () => {
  const queue = new CommandQueue({ maxConcurrent: 2 });
  let running = 0, maxRunning = 0;
  const task = async (ms) => {
    running += 1; maxRunning = Math.max(maxRunning, running);
    await sleep(ms);
    running -= 1;
    return true;
  };
  await Promise.all([queue.run(() => task(60)), queue.run(() => task(60)), queue.run(() => task(60))]);
  assert.equal(maxRunning, 2);

  // 独占运行时普通任务不能并行
  const order = [];
  const exclusive = queue.run(async () => { order.push("ex-start"); await sleep(80); order.push("ex-end"); }, { exclusive: true });
  const normal = queue.run(async () => { order.push("normal"); });
  await Promise.all([exclusive, normal]);
  assert.deepEqual(order, ["ex-start", "ex-end", "normal"]);

  // 排队超时
  const busyQueue = new CommandQueue({ maxConcurrent: 1 });
  const long = busyQueue.run(() => sleep(200));
  await assert.rejects(busyQueue.run(() => sleep(1), { queueTimeoutMs: 30 }), BusyError);
  await long;
});

test("runtime bootstrap 单飞 + 失败冷却", async () => {
  let calls = 0;
  const runtime = new XkitRuntime({
    config: normalizeConfig({}).config, dataDir: "/tmp/xkit-test-data", pluginRoot: "/tmp",
    bootstrapFn: async () => {
      calls += 1;
      await sleep(50);
      return { uvPath: "/bin/uv", uvVersion: "0.14.0", uvSource: "managed", region: "global", country: "US", pythonPath: "/bin/python" };
    },
    run: async () => ({ code: 0, stdout: JSON.stringify({ schema_version: 1, command: "read", ok: true, channel: "fxembed", elapsed_seconds: 0.1, data: { text: "ok", lines: ["ok"] } }), stderr: "[xkit] channel=fxembed elapsed=0.1s", elapsedMs: 10 }),
  });
  const read = TOOLS.find((t) => t.name === "xkit_read");
  const [a, b] = await Promise.all([
    runtime.executeTool(read, { url: "1234567890" }),
    runtime.executeTool(read, { url: "1234567890" }),
  ]);
  assert.equal(calls, 1, "并发首调只 bootstrap 一次");
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  let failCalls = 0;
  const failing = new XkitRuntime({
    config: normalizeConfig({}).config, dataDir: "/tmp/xkit-test-data", pluginRoot: "/tmp",
    failureCooldownMs: 60_000,
    bootstrapFn: async () => { failCalls += 1; throw new Error("download failed"); },
    run: async () => ({ code: 0, stdout: "", stderr: "", elapsedMs: 1 }),
  });
  const e1 = await failing.executeTool(read, { url: "1234567890" });
  const e2 = await failing.executeTool(read, { url: "1234567890" });
  assert.equal(e1.ok, false);
  assert.equal(e1.error.code, "env_missing");
  assert.equal(e2.ok, false);
  assert.equal(failCalls, 1, "冷却期内不重复 bootstrap");
});

test("runtime 参数错误不触发 bootstrap", async () => {
  let calls = 0;
  const runtime = new XkitRuntime({
    config: normalizeConfig({}).config, dataDir: "/tmp/xkit-test-data", pluginRoot: "/tmp",
    bootstrapFn: async () => { calls += 1; throw new Error("should not run"); },
  });
  const read = TOOLS.find((t) => t.name === "xkit_read");
  const env = await runtime.executeTool(read, { url: "https://t.co/abc" });
  assert.equal(env.error.code, "bad_input");
  assert.equal(calls, 0);
});

test("直连警告 runtime 传参：无代理搜索直连必须警告（恒真 bug 回归）", async () => {
  const mk = (configPatch, env) => new XkitRuntime({
    config: normalizeConfig(configPatch).config, dataDir: "/tmp/xkit-test-data", pluginRoot: "/tmp",
    env,
    bootstrapFn: async () => ({ uvPath: "/bin/uv", uvVersion: "0.14.0", uvSource: "managed", region: "global", country: "US", pythonPath: "/bin/python" }),
    run: async () => ({
      code: 0,
      stdout: JSON.stringify({ schema_version: 1, command: "search", ok: true, channel: "merged(ddg(direct))", elapsed_seconds: 0.1, posts: [] }),
      stderr: "[xkit] channel=merged(ddg(direct)) elapsed=0.1s", elapsedMs: 10,
    }),
  });
  const search = TOOLS.find((t) => t.name === "xkit_search");
  const hasWarn = (env) => env.warnings.some((w) => w.includes("出口 IP 已暴露"));
  // 无代理 + allow + (direct) 标记 → 必须警告（旧 bug：inheritedProxyFromEnv 返回对象恒真，永不警告）
  assert.equal(hasWarn(await mk({}, {}).executeTool(search, { query: "test" })), true);
  // 宿主代理变量 → 不报
  assert.equal(hasWarn(await mk({}, { HTTPS_PROXY: "http://127.0.0.1:7890" }).executeTool(search, { query: "test" })), false);
  // config proxyUrl → 不报
  assert.equal(hasWarn(await mk({ proxyUrl: "socks5://127.0.0.1:10808" }, {}).executeTool(search, { query: "test" })), false);
  // searchDirect=forbid → 不报
  assert.equal(hasWarn(await mk({ searchDirect: "forbid" }, {}).executeTool(search, { query: "test" })), false);
});
