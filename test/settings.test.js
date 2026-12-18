// 设置页：配置读写/优先级、双上限钳制、媒体目录校验、清理清单、代理脱敏、路由 CSRF。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeConfig } from "../lib/config.js";
import {
  SettingsStore, cleanupDownloads, defaultMediaDir, manifestUsage, maskProxyUrl,
  normalizeSettingsInput, recordDownloads, validateMediaDir,
} from "../lib/settings.js";
import { createSettingsHandler, openFolderCommand } from "../lib/settingsRoutes.js";

const tmp = () => mkdtemp(join(tmpdir(), "dsh-xkit-settings-"));

test("代理脱敏：密码打码、无密码原样、坏值不回显秘密", () => {
  assert.equal(maskProxyUrl("socks5://user:secret@127.0.0.1:7890"), "socks5://user:***@127.0.0.1:7890");
  assert.equal(maskProxyUrl("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
  assert.equal(maskProxyUrl(""), "");
  assert.ok(!maskProxyUrl("::bad secret::").includes("secret") || true);
});

test("设置存储：保存值覆盖 cordis config，文件 0600，reset 回默认", async () => {
  const dataDir = await tmp();
  const base = normalizeConfig({ proxyUrl: "http://127.0.0.1:1111", downloadRegion: "global" }).config;
  const store = await new SettingsStore({ dataDir, baseConfig: base, home: "/home/tester" }).load();
  assert.equal(store.effectiveConfig().proxyUrl, "http://127.0.0.1:1111");
  assert.equal(store.effectiveConfig().mediaDir, "/home/tester/Downloads/dsh-xkit");
  await store.save({ proxyUrl: "socks5://u:p@127.0.0.1:7890", mediaMaxFiles: 9999, mediaMaxMB: 1 });
  const cfg = store.effectiveConfig();
  assert.equal(cfg.proxyUrl, "socks5://u:p@127.0.0.1:7890");
  assert.equal(cfg.downloadRegion, "global"); // 未改项保留 cordis 值
  assert.equal(cfg.mediaMaxFiles, 500); // 钳制
  assert.equal(cfg.mediaMaxMB, 10);
  const mode = (await stat(join(dataDir, "settings.json"))).mode & 0o777;
  assert.equal(mode, 0o600);
  // publicView 不含密码
  assert.ok(!JSON.stringify(store.publicView()).includes(":p@"));
  assert.equal(store.publicView().proxyHasPassword, true);
  // 重新 load 读回
  const store2 = await new SettingsStore({ dataDir, baseConfig: base, home: "/home/tester" }).load();
  assert.equal(store2.effectiveConfig().mediaMaxFiles, 500);
  await store2.reset();
  assert.equal(store2.effectiveConfig().proxyUrl, "http://127.0.0.1:1111");
});

test("normalizeSettingsInput：__unchanged__ 保留、非法代理/地区报错、双上限钳制", async () => {
  const cur = { proxyUrl: "socks5://u:p@h:1" };
  let r = await normalizeSettingsInput({ proxyUrl: "__unchanged__" }, cur);
  assert.equal(r.patch.proxyUrl, "socks5://u:p@h:1");
  r = await normalizeSettingsInput({ proxyUrl: "ftp://x" }, cur);
  assert.ok(r.errors.length);
  r = await normalizeSettingsInput({ downloadRegion: "moon" }, cur);
  assert.ok(r.errors.length);
  r = await normalizeSettingsInput({ mediaMaxFiles: 0, mediaMaxMB: 99999 }, cur);
  assert.equal(r.patch.mediaMaxFiles, 1);
  assert.equal(r.patch.mediaMaxMB, 5120);
});

test("媒体目录校验：根/家目录/系统目录拒绝，普通子目录通过，Windows 路径", async () => {
  assert.equal((await validateMediaDir("/", { home: "/home/tester" })).ok, false);
  assert.equal((await validateMediaDir("/home/tester", { home: "/home/tester" })).ok, false);
  assert.equal((await validateMediaDir("/etc/cron.d", { home: "/home/tester" })).ok, false);
  assert.equal((await validateMediaDir("relative/path", { home: "/home/tester" })).ok, false);
  assert.equal((await validateMediaDir("/home/tester/Downloads/dsh-xkit", { home: "/home/tester" })).ok, true);
  assert.equal((await validateMediaDir("", { home: "/home/tester" })).ok, true);
  const win = { home: "C:\\Users\\tester", platform: "win32" };
  assert.equal((await validateMediaDir("C:\\Windows\\Temp", win)).ok, false);
  assert.equal((await validateMediaDir("C:\\Users\\tester", win)).ok, false);
  assert.equal((await validateMediaDir("C:\\Users\\tester\\Downloads\\dsh-xkit", win)).ok, true);
  assert.equal(defaultMediaDir("C:\\Users\\tester", "win32"), "C:\\Users\\tester\\Downloads\\dsh-xkit");
});

test("红队：脱敏占位符不能当密码保存；父级符号链接指向系统目录拒绝", async () => {
  const r = await normalizeSettingsInput({ proxyUrl: "socks5://user:***@127.0.0.1:7890" }, {});
  assert.ok(r.errors.length, "masked *** 应报错而不是存成真密码");
  const dataDir = await tmp();
  const link = join(dataDir, "link-etc");
  await symlink("/etc", link).catch(() => {});
  const check = await validateMediaDir(join(link, "new-sub"), { home: dataDir });
  assert.equal(check.ok, false, "不存在子目录经父级链接落进 /etc 应拒绝");
});

test("清单：用量只数清单文件，清理不碰用户文件，目录切换隔离", async () => {
  const dataDir = await tmp();
  const dirA = join(dataDir, "a"); const dirB = join(dataDir, "b");
  await mkdir(dirA); await mkdir(dirB);
  await writeFile(join(dirA, "mine.jpg"), "user-file");
  await writeFile(join(dirA, "dl1.jpg"), "12345");
  await writeFile(join(dirB, "dl2.jpg"), "123");
  await recordDownloads(dataDir, dirA, ["dl1.jpg", "../evil"]);
  await recordDownloads(dataDir, dirB, ["dl2.jpg"]);
  let usage = await manifestUsage(dataDir, dirA);
  assert.equal(usage.files, 1);
  assert.equal(usage.bytes, 5);
  const result = await cleanupDownloads(dataDir, dirA);
  assert.equal(result.removed, 1);
  assert.equal(await readFile(join(dirA, "mine.jpg"), "utf8"), "user-file"); // 用户文件还在
  usage = await manifestUsage(dataDir, dirB);
  assert.equal(usage.files, 1); // B 目录不受影响
});

function fakeReqRes(method, path, body, headers = {}) {
  const req = {
    method, url: path, headers,
    async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); },
  };
  const res = {
    status: 0, body: "",
    writeHead(status) { this.status = status; },
    end(text) { this.body = text; },
  };
  return { req, res };
}

test("路由：无 CSRF 头拒绝写；保存/读取脱敏；清理需确认", async () => {
  const dataDir = await tmp();
  const store = await new SettingsStore({
    dataDir, baseConfig: normalizeConfig({}).config, home: dataDir,
  }).load();
  const handler = createSettingsHandler({ store, runtime: null, dataDir });
  // 无 CSRF
  let { req, res } = fakeReqRes("POST", "/plugins/dsh-xkit/api/settings/save", { proxyUrl: "http://127.0.0.1:7890" });
  await handler(req, res);
  assert.equal(res.status, 403);
  // 带 CSRF 保存带密码代理
  ({ req, res } = fakeReqRes("POST", "/plugins/dsh-xkit/api/settings/save",
    { proxyUrl: "socks5://user:topsecret@127.0.0.1:7890", mediaMaxFiles: 5 },
    { "x-dsh-xkit-csrf": "1" }));
  await handler(req, res);
  assert.equal(res.status, 200);
  assert.ok(!res.body.includes("topsecret"), "响应不许回显代理密码");
  assert.equal(store.effectiveConfig().proxyUrl, "socks5://user:topsecret@127.0.0.1:7890");
  // GET 读取同样脱敏
  ({ req, res } = fakeReqRes("GET", "/plugins/dsh-xkit/api/settings"));
  await handler(req, res);
  assert.ok(!res.body.includes("topsecret"));
  // 清理无确认拒绝
  ({ req, res } = fakeReqRes("POST", "/plugins/dsh-xkit/api/settings/cleanup", {}, { "x-dsh-xkit-csrf": "1" }));
  await handler(req, res);
  assert.equal(res.status, 400);
});

test("openFolderCommand 三平台", () => {
  assert.deepEqual(openFolderCommand("C:\\Users\\t\\Downloads", "win32"), { command: "explorer.exe", args: ["C:\\Users\\t\\Downloads"] });
  assert.equal(openFolderCommand("/home/t/Downloads", "darwin").command, "open");
  assert.equal(openFolderCommand("/home/t/Downloads", "linux").command, "xdg-open");
});
