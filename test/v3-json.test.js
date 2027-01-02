// 0.3.0：同步 muse-xkit v3.0.1——全命令 --json 信封适配、
// aimlapi 付费腿恒定不启用、设置页代理预设按钮、补丁重放核对。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildEnvelope } from "../lib/envelope.js";
import { buildChildEnv, FORBIDDEN_ENV_VARS } from "../lib/env.js";
import { normalizeConfig } from "../lib/config.js";
import { XkitRuntime } from "../lib/runtime.js";
import { TOOLS } from "../lib/tools.js";

const root = new URL("..", import.meta.url).pathname;
const ctx = { config: normalizeConfig({ allowMediaDownload: true }).config, downloadsDir: "/data/downloads" };
const sampleArgs = {
  xkit_status: {}, xkit_read: { url: "1234567890" },
  xkit_comments: { url: "1234567890" }, xkit_scrape: { handle: "@jack" },
  xkit_search: { query: "AI" }, xkit_search_users: { query: "jack" },
  xkit_user: { handle: "@jack" },
  xkit_follow_list: { handle: "@jack", kind: "followers" },
  xkit_thread: { url: "1234567890" }, xkit_batch: { urls: ["1234567890"] },
  xkit_media: { target: "@jack" }, xkit_trends: {}, xkit_hot: {}, xkit_cn: {},
  xkit_watch: { keywords: ["AI"] },
};

test("15 工具全 jsonMode 且 argv 带 --json（在 -- 分隔符之前）", () => {
  assert.equal(TOOLS.length, 15);
  for (const tool of TOOLS) {
    assert.equal(tool.jsonMode, true, tool.name);
    const { argv } = tool.build(sampleArgs[tool.name], ctx);
    const jsonIdx = argv.indexOf("--json");
    assert.ok(jsonIdx > 0, `${tool.name} argv 缺 --json: ${argv.join(" ")}`);
    const sepIdx = argv.indexOf("--");
    if (sepIdx >= 0) assert.ok(jsonIdx < sepIdx, `${tool.name} --json 须在 -- 之前`);
  }
});

const v3 = (command, channel, data, extra = {}) => JSON.stringify({
  schema_version: 1, command, ok: true, channel, elapsed_seconds: 0.5,
  ...(data ? { data } : {}), ...extra,
});

test("v3 文本型命令：text 进 text、结构化 extras 进 data 不重复", () => {
  const env = buildEnvelope({
    command: "status", jsonMode: true,
    result: {
      code: 0, elapsedMs: 500,
      stdout: v3("status", "health-matrix", {
        text: "OK fxembed\nSKIP aimlapi-search XKIT_AIMLAPI_API_KEY not set",
        lines: ["OK fxembed", "SKIP aimlapi-search"],
        channels: [
          { status: "OK", channel: "fxembed", detail: "" },
          { status: "SKIP", channel: "aimlapi-search", detail: "not set" },
        ],
      }),
      stderr: "[xkit] channel=health-matrix elapsed=0.5s",
    },
  });
  assert.equal(env.ok, true);
  assert.equal(env.channel, "health-matrix");
  assert.match(env.text, /OK fxembed/);
  assert.equal(env.data.channels.length, 2);
  assert.equal(env.data.text, undefined, "data 不重复塞 text");
  assert.equal(env.data.lines, undefined, "data 不重复塞 lines");

  const trends = buildEnvelope({
    command: "trends", jsonMode: true,
    result: {
      code: 0, elapsedMs: 1, stderr: "[xkit] channel=trends24 state=/x elapsed=1s",
      stdout: v3("trends", "trends24", {
        text: "1. #AI", lines: ["1. #AI"],
        items: [{ rank: 1, title: "#AI" }],
      }),
    },
  });
  assert.deepEqual(trends.data.items, [{ rank: 1, title: "#AI" }]);
  assert.equal(trends.channel, "trends24");
});

test("v3 原生 scrape/search：顶层 posts 保留，裁剪同步 returned/counts.shown", () => {
  const payload = {
    schema_version: 1, command: "scrape", ok: true, channel: "fxembed-statuses",
    elapsed_seconds: 1, handle: "jack", requested: 2, returned: 3,
    counts: { shown: 3, authored: 3, reposts: 0 },
    posts: [{ id: "1" }, { id: "2" }, { id: "3" }], note: "n",
  };
  const env = buildEnvelope({
    command: "scrape", jsonMode: true, postLimit: 2,
    result: { code: 0, stdout: JSON.stringify(payload), stderr: "[xkit] channel=fxembed-statuses elapsed=1s", elapsedMs: 1 },
  });
  assert.equal(env.ok, true);
  assert.equal(env.data.posts.length, 2);
  assert.equal(env.data.returned, 2);
  assert.equal(env.data.counts.shown, 2);
  assert.equal(env.data.schema_version, 1);
  assert.equal(env.text, null);
});

test("v3 失败信封：error 取 payload.error、channel 取 payload，不拿 stderr channel 行当消息", () => {
  const down = buildEnvelope({
    command: "search", jsonMode: true,
    result: {
      code: 3, elapsedMs: 1,
      stdout: JSON.stringify({
        schema_version: 1, command: "search", ok: false, channel: "none",
        elapsed_seconds: 1, notice: "n",
        data: { text: "[xkit] all scripted search channels down", lines: [] },
        error: "[xkit] all scripted search channels down",
      }),
      stderr: "[xkit] channel=none elapsed=1s",
    },
  });
  assert.equal(down.ok, false);
  assert.equal(down.error.code, "channels_down");
  assert.equal(down.channel, "none");
  assert.match(down.error.message, /all scripted search channels down/);

  // 异常信封（exit 1，v3.0.1 修）：error: Type: msg
  const boom = buildEnvelope({
    command: "read", jsonMode: true,
    result: {
      code: 1, elapsedMs: 1, stderr: "[xkit] channel=none elapsed=0.1s",
      stdout: JSON.stringify({
        schema_version: 1, command: "read", ok: false, channel: "none",
        elapsed_seconds: 0.1, data: { text: "error: ValueError: boom", lines: [] },
        error: "error: ValueError: boom",
      }),
    },
  });
  assert.equal(boom.error.code, "bad_output");
  assert.match(boom.error.message, /ValueError: boom/);

  // argparse 参数错发生在信封之前：stdout 空，取 stderr 的 error: 行
  const bad = buildEnvelope({
    command: "read", jsonMode: true,
    result: { code: 2, stdout: "", stderr: "usage: xkit read [-h] url\nxkit read: error: the following arguments are required: url", elapsedMs: 1 },
  });
  assert.equal(bad.error.code, "bad_input");
  assert.match(bad.error.message, /error:/);

  // exit 0 但 ok:false 不放行
  const lying = buildEnvelope({
    command: "read", jsonMode: true,
    result: { code: 0, stdout: JSON.stringify({ ok: false, channel: "none", error: "nope" }), stderr: "", elapsedMs: 1 },
  });
  assert.equal(lying.ok, false);
});

test("runtime status 合并 channels + curlAvailable，不覆盖", async () => {
  const runtime = new XkitRuntime({
    config: normalizeConfig({}).config, dataDir: "/tmp/xkit-test-data", pluginRoot: "/tmp",
    env: { PATH: "/usr/bin:/bin" },
    bootstrapFn: async () => ({
      uvPath: "/bin/uv", uvVersion: "0.14.0", uvSource: "managed",
      region: "global", country: "US", pythonPath: "/bin/python",
    }),
    run: async () => ({
      code: 0, elapsedMs: 5, stderr: "[xkit] channel=health-matrix elapsed=0.1s",
      stdout: v3("status", "health-matrix", {
        text: "OK fxembed", lines: ["OK fxembed"],
        channels: [{ status: "OK", channel: "fxembed", detail: "" }],
      }),
    }),
  });
  const env = await runtime.executeTool(TOOLS.find((t) => t.name === "xkit_status"), {});
  assert.equal(env.ok, true);
  assert.equal(env.channel, "health-matrix");
  assert.equal(env.data.channels[0].channel, "fxembed");
  assert.equal(typeof env.data.curlAvailable, "boolean");
  assert.match(env.text, /OK fxembed/);
});

test("aimlapi 付费腿恒定不启用：白名单不透传、extra 注入被剥", () => {
  for (const name of ["XKIT_AIMLAPI", "XKIT_AIMLAPI_API_KEY", "AIMLAPI_API_KEY"]) {
    assert.ok(FORBIDDEN_ENV_VARS.has(name), `${name} 应在 FORBIDDEN`);
  }
  const { config } = normalizeConfig({});
  const env = buildChildEnv({
    config, dataDir: "/data", platform: "linux",
    extra: { XKIT_AIMLAPI: "1", XKIT_AIMLAPI_API_KEY: "k", AIMLAPI_API_KEY: "k2" },
  });
  assert.equal(env.XKIT_AIMLAPI, undefined);
  assert.equal(env.XKIT_AIMLAPI_API_KEY, undefined);
  assert.equal(env.AIMLAPI_API_KEY, undefined);
});

test("打包 xkit.py 是 v3.0.1 + 本地补丁重放齐全", () => {
  const py = readFileSync(`${root}/python/scripts/xkit.py`, "utf8");
  assert.ok(py.includes("SCHEMA_VERSION = 1"), "v3 结构化输出在");
  assert.ok(py.includes("_aimlapi_enabled"), "aimlapi 腿代码在（靠 env 不启用）");
  assert.ok(py.includes('os.environ.get("XKIT_GROK"'), "补丁1 XKIT_GROK");
  assert.ok(py.includes("XKIT_MEDIA_MAX_FILES"), "补丁3 media 配额");
  // 补丁4 subprocess utf-8 共 3 处 + 补丁7 入口 reconfigure 1 处
  assert.equal((py.match(/encoding="utf-8", errors="replace"/g) || []).length, 4,
    "补丁4+7 Windows utf-8 共 4 处");
  assert.ok(py.includes("_stream.reconfigure"), "补丁7 入口 reconfigure");
  // 补丁5：定义 1 + 调用 8（含 aimlapi 腿 curl）；版本探测不加防递归
  assert.equal((py.match(/_curl_ssl_args\(\)/g) || []).length, 9);
  assert.ok(py.includes('["curl", "--version"]'), "版本探测 curl 不带 ssl 参数");
  const notice = readFileSync(`${root}/python/NOTICE`, "utf8");
  assert.ok(notice.includes("muse-xkit v3.0.1"), "NOTICE 版本");
});

test("设置页代理预设按钮：只填输入框，不自动保存/测试", () => {
  const client = readFileSync(`${root}/client/client.js`, "utf8");
  assert.ok(client.includes("'Clash 默认端口'"));
  assert.ok(client.includes("'v2rayN 默认端口'"));
  assert.ok(client.includes("set('proxyUrl', 'socks5://127.0.0.1:7890')"));
  assert.ok(client.includes("set('proxyUrl', 'socks5://127.0.0.1:10808')"));
  // 两个预设 onClick 处理器里不许出现保存/测试调用
  const handlers = client.match(/onClick: \(\) => \{ set\('proxyUrl', 'socks5:[^}]+\}/g) || [];
  assert.equal(handlers.length, 2);
  for (const h of handlers) {
    assert.ok(h.includes("setProxyEdited(true)"), "填后标记已编辑（保存走新值）");
    assert.ok(!/save|testProxy|post\(/.test(h), `预设不许自动保存/测试: ${h}`);
  }
});
