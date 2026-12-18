import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig, resolveDataDir, validateServiceUrl, validateTorProxy } from "../lib/config.js";
import { buildChildEnv, FORBIDDEN_ENV_VARS } from "../lib/env.js";

test("配置默认值与坏值回退", () => {
  const { config, warnings } = normalizeConfig({
    downloadRegion: "moon", searchDirect: "maybe", uvPath: "relative/uv",
    rsshubUrl: "http://evil.example.com", torProxy: "not-a-proxy",
  });
  assert.equal(config.downloadRegion, "auto");
  assert.equal(config.searchDirect, "allow");
  assert.equal(config.uvPath, "");
  assert.equal(config.rsshubUrl, "");
  assert.equal(config.torProxy, "");
  assert.equal(config.allowDownload, true);
  assert.equal(config.allowMediaDownload, false);
  assert.ok(warnings.length >= 5);
});

test("服务 URL 校验：loopback 可 http，公网须 https，内网拒", () => {
  assert.equal(validateServiceUrl("http://127.0.0.1:1200").ok, true);
  assert.equal(validateServiceUrl("https://rsshub.example.com").ok, true);
  assert.equal(validateServiceUrl("http://rsshub.example.com").ok, false);
  assert.equal(validateServiceUrl("https://192.168.1.5:1200").ok, false);
  assert.equal(validateServiceUrl("https://user:pass@example.com").ok, false);
  assert.equal(validateTorProxy("127.0.0.1:9050").ok, true);
  assert.equal(validateTorProxy("127.0.0.1:99999").ok, false);
});

test("数据目录：DSH_HOME 优先，退 ~/.dsh", () => {
  assert.equal(resolveDataDir({}, { DSH_HOME: "/tmp/dsh-home" }, "/home/u", "linux"), "/tmp/dsh-home/storages/dsh_xkit");
  assert.equal(resolveDataDir({}, {}, "/home/u", "linux"), "/home/u/.dsh/storages/dsh_xkit");
  assert.equal(resolveDataDir({ dataDir: "/custom" }, { DSH_HOME: "/tmp/x" }, "/home/u", "linux"), "/custom");
});

test("环境白名单：不继承、黑名单永不出现、恒定开关", () => {
  process.env.XKIT_WEIR_CMD = "/bin/evil";
  process.env.SOME_SECRET = "shh";
  try {
    const { config } = normalizeConfig({ searchDirect: "forbid", torProxy: "127.0.0.1:9050" });
    const env = buildChildEnv({
      config, dataDir: "/data/dsh_xkit", platform: "linux",
      apiKeys: { tavily: "tv-key" },
      extra: { XKIT_WEIR_CMD: "/bin/evil2", XKIT_GROK: "1", XKIT_SEARXNG_AUTOSTART: "1" },
    });
    for (const name of FORBIDDEN_ENV_VARS) assert.equal(env[name], undefined, name);
    assert.equal(env.SOME_SECRET, undefined);
    assert.equal(env.XKIT_GROK, "0");
    assert.equal(env.XKIT_SEARXNG_AUTOSTART, "0");
    assert.equal(env.XKIT_SEARCH_DIRECT, "0");
    assert.equal(env.XKIT_TOR_PROXY, "127.0.0.1:9050");
    assert.equal(env.XKIT_TAVILY_API_KEY, "tv-key");
    assert.equal(env.HOME, "/data/dsh_xkit/home");
    assert.equal(env.XKIT_STATE, "/data/dsh_xkit/state.json");
    assert.ok(!env.PATH.includes(process.env.PATH.split(":")[0]) || env.PATH.startsWith("/data"));
  } finally {
    delete process.env.XKIT_WEIR_CMD;
    delete process.env.SOME_SECRET;
  }
});

test("代理窄例外：config.proxyUrl 优先，否则透传宿主标准变量", async () => {
  const { inheritedProxyFromEnv } = await import("../lib/env.js");
  const inherited = inheritedProxyFromEnv({ HTTPS_PROXY: "http://proxy:3128", NO_PROXY: "localhost", SECRET: "x" });
  assert.equal(inherited.inheritedProxy, "http://proxy:3128");
  const { config } = normalizeConfig({});
  const env = buildChildEnv({ config, dataDir: "/data", platform: "linux", ...inherited });
  assert.equal(env.HTTPS_PROXY, "http://proxy:3128");
  assert.equal(env.SECRET, undefined);
  const cfg2 = normalizeConfig({ proxyUrl: "socks5://127.0.0.1:1080" }).config;
  const env2 = buildChildEnv({ config: cfg2, dataDir: "/data", platform: "linux", ...inherited });
  assert.equal(env2.HTTPS_PROXY, "socks5://127.0.0.1:1080");
  const bad = normalizeConfig({ proxyUrl: "ftp://x" });
  assert.equal(bad.config.proxyUrl, "");
});
