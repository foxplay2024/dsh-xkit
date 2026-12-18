// Windows 支持单测：本地无法真跑 Windows，靠平台注入 mock 覆盖
// 平台选择、资产/哈希表、.exe 解压、venv 路径、env 白名单、
// 杀进程命令、curl.exe 探测、数据目录与脱敏。真机证据靠 CI
// （.github/workflows/ci.yml 的 windows-latest）与 [π] Mac/Win 验收。
import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { crc32, extractUv } from "../lib/archive.js";
import { normalizeConfig, resolveDataDir } from "../lib/config.js";
import { buildChildEnv, controlledPath } from "../lib/env.js";
import { findCurl } from "../lib/proxyFetch.js";
import { redactSensitive } from "../lib/redact.js";
import { killTreeCommand } from "../lib/runner.js";
import {
  PLATFORMS, assetName, downloadSources, isStorePythonStub,
  platformKey, uvCandidates, venvPythonPath, wheelName,
} from "../lib/uv.js";

test("win32 平台选择与资产名", () => {
  assert.equal(platformKey({ platform: "win32", arch: "x64" }), "win32-x64");
  assert.equal(platformKey({ platform: "win32", arch: "arm64" }), "win32-arm64");
  assert.equal(platformKey({ platform: "win32", arch: "ia32" }), null);
  const x64 = PLATFORMS["win32-x64"];
  const arm64 = PLATFORMS["win32-arm64"];
  assert.equal(assetName(x64), "uv-x86_64-pc-windows-msvc.zip");
  assert.equal(assetName(arm64), "uv-aarch64-pc-windows-msvc.zip");
  assert.equal(wheelName(x64), "uv-0.14.0-py3-none-win_amd64.whl");
  assert.equal(wheelName(arm64), "uv-0.14.0-py3-none-win_arm64.whl");
});

test("平台表完整性：8 平台哈希齐全且为 64 位十六进制", () => {
  const keys = Object.keys(PLATFORMS).sort();
  assert.deepEqual(keys, [
    "darwin-arm64", "darwin-x64",
    "linux-arm64-gnu", "linux-arm64-musl", "linux-x64-gnu", "linux-x64-musl",
    "win32-arm64", "win32-x64",
  ]);
  for (const [key, plat] of Object.entries(PLATFORMS)) {
    assert.match(plat.assetSha256, /^[0-9a-f]{64}$/, key);
    assert.match(plat.wheelSha256, /^[0-9a-f]{64}$/, key);
    assert.ok(plat.triple && plat.wheelTag, key);
    assert.equal(plat.exeSuffix, key.startsWith("win32") ? ".exe" : "", key);
    assert.equal(plat.assetKind, key.startsWith("win32") ? "zip" : "tar.gz", key);
  }
  // Windows 固定哈希（官方 sha256.sum / PyPI digests 交叉核对，勿手改）
  assert.equal(PLATFORMS["win32-x64"].assetSha256,
    "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f");
  assert.equal(PLATFORMS["win32-arm64"].assetSha256,
    "8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404");
  assert.equal(PLATFORMS["win32-x64"].wheelSha256,
    "bf2aa77b0798ddc74520593c4a89f37deca603761eec08a792587a934f42ecb3");
  assert.equal(PLATFORMS["win32-arm64"].wheelSha256,
    "f16a8c333b11056609b5827f2ea7fe863fd73b6110cc8626bcb4ff1e848f34c5");
});

test("Windows 下载源顺序与国内/国外策略一致，kind 为 zip", () => {
  const plat = PLATFORMS["win32-x64"];
  const cn = downloadSources("cn", plat);
  assert.equal(cn[0].id, "ustc-release");
  assert.equal(cn[0].kind, "zip");
  assert.ok(cn[0].url.endsWith("/uv-x86_64-pc-windows-msvc.zip"));
  assert.deepEqual(cn.slice(1, 4).map((s) => s.id),
    ["tuna-wheel", "aliyun-wheel", "ustc-wheel"]);
  const global = downloadSources("global", plat);
  assert.equal(global[0].id, "astral-release");
  assert.equal(global[0].kind, "zip");
  for (const source of [...cn, ...global]) {
    assert.match(source.sha256, /^[0-9a-f]{64}$/);
  }
});

function zipEntry(name, data) {
  const nameBuf = Buffer.from(name);
  const comp = deflateRawSync(data);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(comp.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  return { local: Buffer.concat([local, nameBuf, comp]), central: Buffer.concat([central, nameBuf]) };
}

function makeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const { local, central } = zipEntry(entry.name, entry.data);
    central.writeUInt32LE(offset, 42);
    locals.push(local); centrals.push(central);
    offset += local.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test("Windows release zip 根目录 .exe 条目提取", () => {
  const buf = makeZip([
    { name: "uv.exe", data: Buffer.from("UVEXE") },
    { name: "uvx.exe", data: Buffer.from("UVXEXE") },
    { name: "uvw.exe", data: Buffer.from("UVWEXE") },
    { name: "README.md", data: Buffer.from("hi") },
  ]);
  const out = extractUv(buf, "zip");
  assert.equal(out["uv.exe"].toString(), "UVEXE");
  assert.equal(out["uvx.exe"].toString(), "UVXEXE");
  assert.equal(out["uvw.exe"].toString(), "UVWEXE");
});

test("Windows wheel scripts/*.exe 条目提取；穿越仍拒绝", () => {
  const buf = makeZip([
    { name: "uv-0.14.0.data/scripts/uv.exe", data: Buffer.from("UVEXE") },
    { name: "uv-0.14.0.data/scripts/uvx.exe", data: Buffer.from("UVXEXE") },
  ]);
  const out = extractUv(buf, "wheel");
  assert.equal(out["uv.exe"].toString(), "UVEXE");
  assert.throws(() => extractUv(makeZip([
    { name: "../uv.exe", data: Buffer.from("x") },
  ]), "zip"), /路径穿越/);
  assert.throws(() => extractUv(makeZip([
    { name: "uvx.exe", data: Buffer.from("x") },
  ]), "zip"), /没有找到 uv/);
});

test("Windows 已有 uv 候选：.exe、; 分隔、Scoop/Chocolatey", () => {
  const { config } = normalizeConfig({}, "win32");
  const list = uvCandidates({
    config, dataDir: "C:\\Users\\u\\.dsh\\storages\\dsh_xkit",
    env: { PATH: "C:\\tools;relative\\bin;D:\\bin", ChocolateyInstall: "C:\\ProgramData\\chocolatey" },
    home: "C:\\Users\\u", platform: "win32",
  });
  assert.deepEqual(list.map((c) => c.source),
    ["managed", "path", "path", "local-bin", "cargo-bin", "scoop", "chocolatey"]);
  assert.equal(list[0].path, "C:\\Users\\u\\.dsh\\storages\\dsh_xkit\\bin\\uv.exe");
  assert.equal(list[1].path, "C:\\tools\\uv.exe");
  assert.equal(list[3].path, "C:\\Users\\u\\.local\\bin\\uv.exe");
  assert.equal(list[5].path, "C:\\Users\\u\\scoop\\shims\\uv.exe");
  assert.equal(list[6].path, "C:\\ProgramData\\chocolatey\\bin\\uv.exe");
  assert.ok(list.every((c) => c.path.endsWith("uv.exe")));
});

test("venv 解释器路径与 Store 占位程序判定", () => {
  assert.equal(venvPythonPath("C:\\data\\dsh_xkit", "win32"),
    "C:\\data\\dsh_xkit\\venv\\Scripts\\python.exe");
  assert.equal(venvPythonPath("/data/dsh_xkit", "linux"),
    "/data/dsh_xkit/venv/bin/python");
  assert.ok(isStorePythonStub(
    "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe"));
  assert.ok(isStorePythonStub(
    "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python3.12.exe"));
  assert.ok(!isStorePythonStub("C:\\Python312\\python.exe"));
  assert.ok(!isStorePythonStub("/usr/bin/python3"));
});

test("Windows env 白名单：系统变量齐全、隔离目录、不继承密钥", () => {
  const { config } = normalizeConfig({}, "win32");
  const hostEnv = {
    SystemRoot: "C:\\Windows", windir: "C:\\Windows",
    ComSpec: "C:\\Windows\\System32\\cmd.exe", PATHEXT: ".EXE;.CMD",
    NUMBER_OF_PROCESSORS: "8", PROCESSOR_ARCHITECTURE: "AMD64",
    SOME_SECRET: "shh", XKIT_WEIR_CMD: "evil.exe",
  };
  const env = buildChildEnv({
    config, dataDir: "C:\\data\\dsh_xkit", platform: "win32", hostEnv,
    extra: { SystemRoot: "C:\\evil", TEMP: "C:\\evil", XKIT_MEDIA_MAX_FILES: "5" },
  });
  assert.equal(env.SystemRoot, "C:\\Windows");
  assert.equal(env.ComSpec, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(env.PATHEXT, ".EXE;.CMD");
  assert.equal(env.USERPROFILE, "C:\\data\\dsh_xkit\\home");
  assert.equal(env.TEMP, "C:\\data\\dsh_xkit\\tmp");
  assert.equal(env.TMP, "C:\\data\\dsh_xkit\\tmp");
  assert.ok(env.APPDATA.endsWith("AppData\\Roaming"));
  assert.ok(env.PATH.includes("C:\\Windows\\System32"));
  assert.ok(env.PATH.includes(";"));
  assert.equal(env.SOME_SECRET, undefined);
  assert.equal(env.XKIT_WEIR_CMD, undefined);
  assert.equal(env.XKIT_GROK, "0");
  assert.equal(env.XKIT_MEDIA_MAX_FILES, "5");
  assert.equal(controlledPath("C:\\data", "win32", hostEnv).split(";")[0], "C:\\data\\bin");
});

test("Windows 数据目录与配置绝对路径判定", () => {
  assert.equal(
    resolveDataDir({}, {}, "C:\\Users\\u", "win32"),
    "C:\\Users\\u\\.dsh\\storages\\dsh_xkit");
  assert.equal(
    resolveDataDir({}, { DSH_HOME: "D:\\dsh-home" }, "C:\\Users\\u", "win32"),
    "D:\\dsh-home\\storages\\dsh_xkit");
  const ok = normalizeConfig({ uvPath: "C:\\tools\\uv.exe" }, "win32");
  assert.equal(ok.config.uvPath, "C:\\tools\\uv.exe");
  const bad = normalizeConfig({ uvPath: "tools\\uv.exe" }, "win32");
  assert.equal(bad.config.uvPath, "");
});

test("杀进程命令构造：Windows taskkill /T /F，posix 进程组", () => {
  assert.deepEqual(killTreeCommand(1234, "win32"),
    { command: "taskkill", args: ["/pid", "1234", "/T", "/F"] });
  assert.equal(killTreeCommand(1234, "linux"), null);
  assert.equal(killTreeCommand(1234, "darwin"), null);
});

test("findCurl Windows：; 分隔、curl.exe、System32 兜底", () => {
  // PATH 相对条目不可信；System32 兜底在本机（非 Windows）不存在，
  // 只断言不误报相对路径，且返回 null 或绝对 curl.exe 路径。
  const found = findCurl(
    { PATH: "relative\\bin;.", SystemRoot: "C:\\Windows" }, "win32");
  assert.ok(found === null || found.endsWith("curl.exe"));
  assert.equal(findCurl({ PATH: "bin:." }, "linux"), null);
});

test("脱敏认 Windows 家目录", () => {
  const out = redactSensitive(
    "failed at C:\\Users\\alice\\AppData\\Local\\x.log",
    { home: "C:\\Users\\alice" });
  assert.ok(!out.includes("alice"), out);
  const generic = redactSensitive("path D:\\Users\\bob\\secret.txt end", { home: "/home/u" });
  assert.ok(!generic.includes("bob"), generic);
});
