import assert from "node:assert/strict";
import test from "node:test";
import { buildEnvelope, extractChannel, truncateText, OUTPUT_LIMIT } from "../lib/envelope.js";
import { InputError, TOOLS, parseHandle, parsePostRef } from "../lib/tools.js";
import { normalizeConfig } from "../lib/config.js";

const tool = (name) => TOOLS.find((t) => t.name === name);
const ctx = { config: normalizeConfig({}).config, downloadsDir: "/data/downloads" };

test("14 个工具齐全且命名唯一", () => {
  assert.equal(TOOLS.length, 14);
  assert.equal(new Set(TOOLS.map((t) => t.name)).size, 14);
});

test("链接形态解析：id/标准链/追踪参数过，短链与假链报 bad_input", () => {
  assert.equal(parsePostRef("1234567890123456789"), "1234567890123456789");
  assert.ok(parsePostRef("https://x.com/poteto/status/1234567890123456789?s=20&t=abc"));
  assert.ok(parsePostRef("https://twitter.com/a/status/1234567890"));
  assert.throws(() => parsePostRef("https://t.co/abcdef"), InputError);
  assert.throws(() => parsePostRef("https://example.com/status/1234567890"), InputError);
  assert.throws(() => parsePostRef("--help"), InputError);
  assert.equal(parseHandle("@poteto"), "poteto");
  assert.equal(parseHandle("https://x.com/poteto"), "poteto");
  assert.throws(() => parseHandle("bad handle!"), InputError);
});

test("参数钳制与 -- 防注入", () => {
  const built = tool("xkit_search").build({ query: "--help", count: 9999 }, ctx);
  assert.deepEqual(built.argv.slice(0, 3), ["search", "--json", "--count"]);
  assert.equal(built.argv[3], "30"); // count 钳到 30
  assert.equal(built.argv[4], "--");
  assert.equal(built.argv[5], "--help"); // 位置参数被 -- 保护
  assert.throws(() => tool("xkit_search").build({ query: "x".repeat(201) }, ctx), InputError);
  assert.throws(() => tool("xkit_watch").build({ keywords: ["a", "b", "c", "d", "e", "f"] }, ctx), InputError);
  assert.throws(() => tool("xkit_batch").build({ urls: Array(31).fill("1234567890") }, ctx), InputError);
});

test("batch 只收 urls 数组走 stdin", () => {
  const built = tool("xkit_batch").build({ urls: ["https://x.com/a/status/1234567890", "12345678901"] }, ctx);
  assert.deepEqual(built.argv, ["batch", "--delay", "0.5", "--", "-"]);
  assert.ok(built.input.includes("1234567890"));
});

test("media 下载需配置开启且目录固定", () => {
  assert.throws(() => tool("xkit_media").build({ target: "@jack", download: true }, ctx), /allowMediaDownload/);
  const onCtx = { config: normalizeConfig({ allowMediaDownload: true }).config, downloadsDir: "/data/downloads" };
  const built = tool("xkit_media").build({ target: "@jack", download: true }, onCtx);
  assert.ok(built.argv.includes("/data/downloads"));
  assert.equal(built.isDownload, true);
});

test("channel 提取", () => {
  assert.equal(extractChannel("text\n[xkit] channel=fxembed-v2 elapsed=1.2s"), "fxembed-v2");
  assert.equal(extractChannel('{"a":1}', "[xkit] channel=merged-search elapsed=9s"), "merged-search");
  assert.equal(extractChannel("nothing", ""), "unknown");
});

test("信封：成功文本/JSON、错误映射", () => {
  const ok = buildEnvelope({ command: "read", result: { code: 0, stdout: "hello\n[xkit] channel=fxembed elapsed=1s", stderr: "", elapsedMs: 100 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.channel, "fxembed");
  assert.equal(ok.data, null);
  const json = buildEnvelope({ command: "search", jsonMode: true, result: { code: 0, stdout: '{"posts":[]}', stderr: "[xkit] channel=merged elapsed=2s", elapsedMs: 2000 } });
  assert.deepEqual(json.data, { posts: [] });
  assert.equal(json.channel, "merged");
  const bad = buildEnvelope({ command: "read", result: { code: 2, stdout: "", stderr: "invalid url", elapsedMs: 5 } });
  assert.equal(bad.error.code, "bad_input");
  assert.equal(bad.error.retryable, false);
  const down = buildEnvelope({ command: "search", result: { code: 3, stdout: "", stderr: "all down", elapsedMs: 5 } });
  assert.equal(down.error.code, "channels_down");
  assert.equal(down.error.retryable, true);
  const timeout = buildEnvelope({ command: "search", result: { code: null, stdout: "", stderr: "", elapsedMs: 5, timedOut: true } });
  assert.equal(timeout.error.code, "timeout");
});

test("截断：文本头尾保留，JSON 超限报错不截断", () => {
  const long = "a".repeat(OUTPUT_LIMIT + 5000) + "[xkit] channel=fxembed";
  const { text, truncated } = truncateText(long);
  assert.equal(truncated, true);
  assert.ok(text.length <= OUTPUT_LIMIT);
  assert.ok(text.endsWith("[xkit] channel=fxembed"));
  const bigJson = JSON.stringify({ posts: ["x".repeat(OUTPUT_LIMIT)] });
  const env = buildEnvelope({ command: "scrape", jsonMode: true, result: { code: 0, stdout: bigJson, stderr: "", elapsedMs: 1 } });
  assert.equal(env.ok, false);
  assert.equal(env.error.code, "bad_output");
  assert.match(env.error.hint, /减小 count/);
});

test("JSON posts 超请求数裁剪而非报错", () => {
  const data = { posts: Array.from({ length: 26 }, (_, i) => ({ id: String(i), text: "x".repeat(5000) })), returned: 26 };
  const env = buildEnvelope({
    command: "scrape", jsonMode: true, postLimit: 3,
    result: { code: 0, stdout: JSON.stringify(data), stderr: "[xkit] channel=fxembed elapsed=1s", elapsedMs: 1 },
  });
  assert.equal(env.ok, true);
  assert.equal(env.data.posts.length, 3);
  assert.equal(env.data.returned, 3);
  assert.equal(env.truncated, true);
});
