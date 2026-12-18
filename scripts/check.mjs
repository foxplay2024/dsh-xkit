// 静态检查：node --check 全部 JS、package files 覆盖、schema 坑、
// 工具数、黑名单变量不出现在运行时代码的设置路径、文档位置规矩。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
let failures = 0;
const fail = (msg) => { failures += 1; console.error(`✗ ${msg}`); };
const ok = (msg) => console.log(`✓ ${msg}`);

const jsFiles = ["index.js", "client/client.js", ...readdirSync(join(root, "lib")).filter((f) => f.endsWith(".js")).map((f) => `lib/${f}`),
  ...readdirSync(join(root, "test")).filter((f) => f.endsWith(".js")).map((f) => `test/${f}`)];
for (const file of jsFiles) {
  try { execFileSync(process.execPath, ["--check", join(root, file)], { stdio: "pipe" }); }
  catch (err) { fail(`node --check ${file}: ${err.stderr?.toString().slice(0, 200)}`); }
}
ok(`node --check ${jsFiles.length} 个文件`);

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (pkg.name !== "dsh-xkit" || pkg.version !== "0.3.3" || pkg.type !== "module") fail("package.json name/version/type 不对");
if (pkg.engines?.dsh !== ">=0.2.2-rc.5 <0.4.0-0") fail("engines.dsh 兼容范围不对（须覆盖 0.2.2-rc.5 与 0.3.0-rc.4）");
if (pkg.peerDependencies?.["@deepseek-ai/dsh-tools"] !== ">=0.2.2-rc.5 <0.4.0-0") fail("peer dsh-tools 兼容范围不对");
if (pkg.dsh?.bundle?.patch !== "./cordis.patch.yml") fail("dsh.bundle.patch 缺失");
if (pkg.exports?.["./client"] !== "./client/client.js") fail("exports ./client 缺失（设置栏目加载不了）");
if (pkg.dsh?.client?.platform !== "web") fail("dsh.client.platform 应为 web");
for (const needed of ["index.js", "cordis.patch.yml", "lib", "client", "skills"]) {
  if (!pkg.files?.includes(needed)) fail(`package.json files 缺 ${needed}（打包会漏）`);
}
if (!pkg.files?.some((f) => f === "python" || f.startsWith("python/"))) fail("package.json files 缺 python（打包会漏）");
ok("package.json 契约");

for (const needed of ["cordis.patch.yml", "python/pyproject.toml", "python/scripts/xkit.py",
  "python/LICENSE", "python/NOTICE", "skills/xkit/SKILL.md", "README.md", "AGENTS.md",
  "lib/proxyFetch.js", "lib/lock.js", "lib/redact.js"]) {
  if (!existsSync(join(root, needed))) fail(`缺文件 ${needed}`);
}
ok("必需文件齐全");

const readme = readFileSync(join(root, "README.md"), "utf8");
if (!readme.includes(`dsh-xkit-${pkg.version}.tgz`)) fail("README 安装包名与 package.json 版本不一致");
const { PLUGIN_VERSION } = await import(join(root, "lib/uv.js"));
if (PLUGIN_VERSION !== pkg.version) fail(`PLUGIN_VERSION ${PLUGIN_VERSION} != package.json ${pkg.version}`);
ok("版本一致");

const pyproject = readFileSync(join(root, "python/pyproject.toml"), "utf8");
if (!pyproject.includes('requires-python = "==3.12.*"')) fail("pyproject 未钉 Python 3.12");
if (!pyproject.includes("package = false")) fail("pyproject 未设 package=false");
const xkitPy = readFileSync(join(root, "python/scripts/xkit.py"), "utf8");
if (!xkitPy.includes('os.environ.get("XKIT_GROK"')) fail("xkit.py 缺 XKIT_GROK 补丁");
if (!xkitPy.includes("XKIT_MEDIA_MAX_FILES")) fail("xkit.py 缺 media 硬配额补丁");
if (!xkitPy.includes("_curl_ssl_args")) fail("xkit.py 缺 Windows curl 吊销补丁");
const notice = readFileSync(join(root, "python/NOTICE"), "utf8");
if (!notice.includes("muse-xkit v3.0.1")) fail("NOTICE 上游版本不是 v3.0.1");
ok("python 打包与补丁");

const { TOOLS } = await import(join(root, "lib/tools.js"));
if (TOOLS.length !== 14) fail(`工具数 ${TOOLS.length} != 14`);
const { ENVELOPE_SCHEMA } = await import(join(root, "lib/envelope.js"));
const schemaText = JSON.stringify(ENVELOPE_SCHEMA);
if (/"required":\s*\[/.test(schemaText)) fail("output schema 用了裸 JSON Schema 的 required 数组（DSL 要 per-property required:true）");
for (const kw of ["minimum", "maximum", "minLength", "pattern", "format"]) {
  if (schemaText.includes(`"${kw}"`)) fail(`output schema 含不支持关键字 ${kw}`);
  if (JSON.stringify(TOOLS.map((t) => t.parameters)).includes(`"${kw}"`)) fail(`parameters 含不支持关键字 ${kw}`);
}
ok("工具数与 schema 子集");

// 黑名单变量只许出现在 env.js 的 FORBIDDEN 定义里，不许被设置。
for (const file of ["index.js", ...readdirSync(join(root, "lib")).map((f) => `lib/${f}`)]) {
  const text = readFileSync(join(root, file), "utf8");
  for (const name of ["XKIT_WEIR_CMD", "XKIT_SYNDICATION_CMD", "XKIT_SEARXNG_START_CMD", "XKIT_EXA_MCP_URL", "XKIT_AIMLAPI", "XKIT_AIMLAPI_API_KEY", "AIMLAPI_API_KEY"]) {
    // 直写 NAME= / NAME: 与括号写法 env["NAME"]= 都算设置。
    const sets = text.match(new RegExp(`${name}\\s*[:=]|\\[\\s*["'\`]${name}["'\`]\\s*\\]\\s*=`, "g")) || [];
    if (file !== "lib/env.js" && sets.length) fail(`${file} 设置了黑名单变量 ${name}`);
  }
}
ok("黑名单变量未被设置");

// 根目录只留 README.md / AGENTS.md 两个 md。
const rootMd = readdirSync(root).filter((f) => f.endsWith(".md")).sort();
if (JSON.stringify(rootMd) !== JSON.stringify(["AGENTS.md", "README.md"])) {
  fail(`根目录 md 应只有 AGENTS.md/README.md，实际 ${rootMd.join(",")}`);
}
ok("文档位置规矩");

if (failures) { console.error(`\n静态检查失败 ${failures} 项`); process.exit(1); }
console.log("\n静态检查全过");
