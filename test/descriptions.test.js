// 工具说明通道口径防误导（0.3.2）：非搜索工具不得带搜索直连警告，
// 搜索工具必须同时给设置页开关名与配置名；直连警告只对搜索类命令触发。
import assert from "node:assert/strict";
import test from "node:test";
import { TOOLS } from "../lib/tools.js";
import { directSearchWarning } from "../lib/runtime.js";

const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
const NON_SEARCH = [
  "xkit_read", "xkit_comments", "xkit_scrape", "xkit_user",
  "xkit_follow_list", "xkit_thread", "xkit_batch", "xkit_media",
  "xkit_trends", "xkit_hot",
];
const SEARCH = ["xkit_search", "xkit_search_users", "xkit_watch", "xkit_cn"];

test("非搜索工具说明写清通道边界、不套搜索警告", () => {
  for (const name of NON_SEARCH) {
    const d = byName[name].description;
    assert.match(d, /通道边界：只走/, name);
    assert.match(d, /不走搜索腿/, name);
    assert.match(d, /不要套搜索直连/, name);
    // 不得声称搜索词外发/直连暴露（那是搜索工具的口径）
    assert.doesNotMatch(d, /搜索词会|出口 IP 暴露给|无 Tor 时部分通道直连/, name);
  }
  // 通道名与上游一致
  assert.match(byName.xkit_scrape.description, /FxEmbed/);
  assert.match(byName.xkit_scrape.description, /RSSHub/);
  assert.match(byName.xkit_trends.description, /trends24/);
  assert.match(byName.xkit_hot.description, /newsnow/);
});

test("搜索工具说明同时给开关名与配置名", () => {
  for (const name of SEARCH) {
    const d = byName[name].description;
    assert.match(d, /「允许直连搜索」开关/, name);
    assert.match(d, /searchDirect=forbid/, name);
  }
  assert.match(byName.xkit_search.description, /不要套到读帖\/扒账号/);
});

test("status 说明探针口径：试探搜索腿但不发用户搜索词", () => {
  const d = byName.xkit_status.description;
  assert.match(d, /固定探针词/);
  assert.match(d, /不发送用户搜索词/);
});

test("scrape 条数口径：可多于 count 裁剪、少于 count 不等于故障", () => {
  const d = byName.xkit_scrape.description;
  assert.match(d, /多于 count/);
  assert.match(d, /少于 count 不等于通道故障/);
  assert.match(d, /过滤回复/);
});

test("直连警告只对搜索类命令、只认通道标记", () => {
  const stderr = "[xkit] channel=merged(ddg(direct)) elapsed=9s";
  // 非搜索命令永不警告，哪怕输出里有 (direct)
  for (const cmd of ["scrape", "read", "comments", "thread", "batch", "media", "trends", "hot", "user", "followers"]) {
    assert.equal(directSearchWarning(cmd, '{"channel":"x(direct)"}', stderr), null, cmd);
  }
  // 搜索类 + stderr 通道标记 → 警告，且带开关名
  for (const cmd of ["search", "search-users", "watch", "status"]) {
    const w = directSearchWarning(cmd, "", stderr);
    assert.match(w, /「允许直连搜索」开关/, cmd);
    assert.match(w, /searchDirect=forbid/, cmd);
  }
  // stdout 信封 channel 字段标记也认
  assert.ok(directSearchWarning("search", '{"channel":"merged(ddg(direct))"}', ""));
  // 帖子正文里的 (direct) 不触发（不在 channel 字段、不在 [xkit] 行）
  assert.equal(directSearchWarning("search", '{"posts":[{"text":"go (direct) now"}]}', "[xkit] channel=merged elapsed=1s"), null);
  assert.equal(directSearchWarning("search", "", "some log (direct)"), null);
});

test("QA M1/M2：forbid 或配了代理时不报直连暴露", () => {
  const stderr = "[xkit] channel=merged(ddg(direct)(fail)) elapsed=9s";
  assert.equal(directSearchWarning("search", "", stderr, { searchDirect: "forbid" }), null);
  assert.equal(directSearchWarning("search", "", stderr, { proxyConfigured: true }), null);
  assert.ok(directSearchWarning("search", "", stderr, { searchDirect: "allow" }));
});

test("QA M3/L2：watch 串行通道口径、开关只禁索引腿", () => {
  const w = byName.xkit_watch.description;
  assert.match(w, /串行回退链/);
  assert.match(w, /不发 Tavily\/You\/Exa/);
  assert.doesNotMatch(w, /并行发往|warnings 会明示/);
  const d = byName.xkit_search.description;
  assert.match(d, /开关只禁 DDG\/Startpage\/Tavily\/You\/Parallel\/Keenable/);
  assert.match(d, /Nitter、FxEmbed 搜索腿与 Exa 不受开关管/);
});

test("read/thread/batch 说明含 syndication 备用通道（0.3.4）", () => {
  for (const name of ["xkit_read", "xkit_thread", "xkit_batch"]) {
    assert.match(byName[name].description, /失败落 X syndication 公开通道/, name);
  }
  assert.doesNotMatch(byName.xkit_comments.description, /syndication/);
});
