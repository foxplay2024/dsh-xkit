import assert from "node:assert/strict";
import test from "node:test";
import {
  PLATFORMS, assetName, compareVersions, detectCountry, detectMusl,
  downloadSources, downloadUvArchive, downloadWithGuards, findExistingUv,
  parseUvVersion, platformKey, pythonMirrorAttempts, resolveRegion,
  resolveWheelUrl, uvCandidates, versionAtLeast, wheelName,
} from "../lib/uv.js";
import { normalizeConfig } from "../lib/config.js";

const plat = PLATFORMS["linux-x64-gnu"];

test("平台/资产选择", () => {
  assert.equal(platformKey({ platform: "darwin", arch: "arm64" }), "darwin-arm64");
  assert.equal(platformKey({ platform: "linux", arch: "arm64", musl: true }), "linux-arm64-musl");
  assert.equal(platformKey({ platform: "win32", arch: "x64" }), "win32-x64");
  assert.equal(platformKey({ platform: "win32", arch: "arm64" }), "win32-arm64");
  assert.equal(platformKey({ platform: "win32", arch: "ia32" }), null);
  assert.equal(assetName(plat), "uv-x86_64-unknown-linux-gnu.tar.gz");
  assert.equal(wheelName(plat), "uv-0.14.0-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl");
  assert.equal(detectMusl({ osRelease: 'ID="alpine"\n' }), true);
  assert.equal(detectMusl({ report: { header: {} } }), true);
  assert.equal(detectMusl({ report: { header: { glibcVersionRuntime: "2.36" } } }), false);
});

test("版本解析与比较", () => {
  assert.deepEqual(parseUvVersion("uv 0.14.0 (abc 2026-12-17)"), [0, 14, 0]);
  assert.equal(parseUvVersion("nope"), null);
  assert.ok(compareVersions("0.14.0", "0.11.0") > 0);
  assert.ok(versionAtLeast("uv 0.11.0"));
  assert.ok(!versionAtLeast("uv 0.10.9"));
});

test("已有 uv 候选顺序：配置→自管→PATH→local→cargo→homebrew", () => {
  const { config } = normalizeConfig({ uvPath: "/opt/my/uv" });
  const list = uvCandidates({ config, dataDir: "/data/dsh_xkit", env: { PATH: "/a:/b" }, home: "/home/u", platform: "linux" });
  assert.deepEqual(list.map((c) => c.source),
    ["config", "managed", "path", "path", "local-bin", "cargo-bin", "homebrew", "usr-local"]);
  assert.equal(list[0].path, "/opt/my/uv");
});

test("findExistingUv 用第一个版本够的；配置路径坏了直接报错", async () => {
  const { config } = normalizeConfig({});
  const run = async ({ command }) => command.includes(".local")
    ? { code: 0, stdout: "uv 0.13.0", stderr: "" }
    : { code: null, stdout: "", stderr: "", spawnError: new Error("ENOENT") };
  const found = await findExistingUv({ config, dataDir: "/data", env: { PATH: "" }, home: "/home/u", run, platform: "linux" });
  assert.equal(found.source, "local-bin");
  assert.equal(found.version, "0.13.0");

  const bad = normalizeConfig({ uvPath: "/nope/uv" }).config;
  await assert.rejects(
    findExistingUv({ config: bad, dataDir: "/data", env: { PATH: "" }, home: "/home/u", run, platform: "linux" }),
    /uvPath/,
  );
});

test("国家判断解析与失败", async () => {
  const okFetch = async () => ({ ok: true, text: async () => JSON.stringify({ ip: "1.2.3.4", country: "CN" }) });
  assert.equal(await detectCountry({ fetchImpl: okFetch }), "CN");
  const badFetch = async () => ({ ok: true, text: async () => "not json" });
  assert.equal(await detectCountry({ fetchImpl: badFetch }), null);
  const downFetch = async () => { throw new Error("network down"); };
  assert.equal(await detectCountry({ fetchImpl: downFetch }), null);
  const lowerFetch = async () => ({ ok: true, text: async () => JSON.stringify({ country: "cn" }) });
  assert.equal(await detectCountry({ fetchImpl: lowerFetch }), null);
});

test("选源档位：配置覆盖、CN、非 CN、判断失败", async () => {
  const cnFetch = async () => ({ ok: true, text: async () => JSON.stringify({ country: "CN" }) });
  const usFetch = async () => ({ ok: true, text: async () => JSON.stringify({ country: "US" }) });
  const downFetch = async () => { throw new Error("x"); };
  assert.equal((await resolveRegion({ config: normalizeConfig({ downloadRegion: "global" }).config, fetchImpl: cnFetch })).region, "global");
  assert.equal((await resolveRegion({ config: normalizeConfig({}).config, fetchImpl: cnFetch })).region, "cn");
  assert.equal((await resolveRegion({ config: normalizeConfig({}).config, fetchImpl: usFetch })).region, "global");
  assert.equal((await resolveRegion({ config: normalizeConfig({}).config, fetchImpl: downFetch })).region, "unknown");
});

test("源顺序符合国内/国外/未知策略", () => {
  assert.deepEqual(downloadSources("cn", plat).map((s) => s.id),
    ["ustc-release", "tuna-wheel", "aliyun-wheel", "ustc-wheel", "astral-release", "github-release", "pypi-wheel"]);
  assert.deepEqual(downloadSources("global", plat).map((s) => s.id),
    ["astral-release", "github-release", "pypi-wheel", "tuna-wheel", "aliyun-wheel", "ustc-wheel", "ustc-release"]);
  assert.equal(downloadSources("unknown", plat)[0].id, "astral-release");
  assert.deepEqual(pythonMirrorAttempts("cn").map((m) => m.pythonMirror || "official"),
    ["https://registry.npmmirror.com/-/binary/python-build-standalone",
     "https://mirrors.ustc.edu.cn/github-release/astral-sh/python-build-standalone/", "official"]);
  assert.equal(pythonMirrorAttempts("global").length, 1);
});

test("wheel 索引解析与哈希片段核对", async () => {
  const source = downloadSources("cn", plat)[1];
  const filename = wheelName(plat);
  const html = `<a href="../../packages/ab/${filename}#sha256=${source.sha256}">${filename}</a>`;
  const fetchImpl = async () => ({ ok: true, text: async () => html });
  const url = await resolveWheelUrl(source, plat, { fetchImpl });
  assert.ok(url.endsWith(`/${filename}`));
  const badHtml = `<a href="../../packages/ab/${filename}#sha256=${"0".repeat(64)}">${filename}</a>`;
  await assert.rejects(
    resolveWheelUrl(source, plat, { fetchImpl: async () => ({ ok: true, text: async () => badHtml }) }),
    /哈希与内嵌值不符/,
  );
});

test("哈希不符自动换源", async () => {
  const good = Buffer.from("good-archive");
  const { createHash } = await import("node:crypto");
  const goodHash = createHash("sha256").update(good).digest("hex");
  // 用真实源表但把第一个源的下载做成坏内容、第二个源（wheel 索引）也失败，
  // 第三个起给正确哈希内容——通过 monkeypatch download 按 URL 区分。
  const seen = [];
  const download = async (url) => {
    seen.push(url);
    if (url.includes("mirrors.ustc.edu.cn/github-release")) return Buffer.from("tampered");
    return good;
  };
  // plat 的真实哈希不是 goodHash，所以全部源都会哈希不符 → 应汇总报错且逐个试过
  await assert.rejects(
    downloadUvArchive({ region: "cn", plat, download, fetchImpl: async () => { throw new Error("index down"); } }),
    /所有下载源都失败/,
  );
  assert.ok(seen.length >= 2, "至少试了多个源");
  assert.ok(goodHash.length === 64);
});

test("慢源中止换源", async () => {
  const slowFetch = async () => ({
    ok: true, status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: () => new Promise((resolve) => setTimeout(() => resolve({ done: false, value: new Uint8Array(1024) }), 60)),
        cancel: async () => {},
      }),
    },
  });
  await assert.rejects(
    downloadWithGuards("https://example.com/uv.tar.gz", {
      fetchImpl: slowFetch, speedGraceMs: 50, minSpeedBytesPerSec: 10 * 1024 * 1024,
      firstByteMs: 5_000, stallMs: 5_000, totalMs: 5_000,
    }),
    /太慢/,
  );
});

test("下载拒绝 http 与重定向降级", async () => {
  await assert.rejects(downloadWithGuards("http://example.com/x", { fetchImpl: async () => ({}) }), /非 https/);
  const redirectFetch = async () => ({
    ok: false, status: 302,
    headers: { get: (h) => (h === "location" ? "http://evil.example/x" : null) },
  });
  await assert.rejects(downloadWithGuards("https://example.com/x", { fetchImpl: redirectFetch }), /非 https/);
});
