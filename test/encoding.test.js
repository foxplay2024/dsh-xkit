import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { normalizeConfig } from "../lib/config.js";
import { buildChildEnv } from "../lib/env.js";
import { buildEnvelope } from "../lib/envelope.js";

// Windows GBK 控制台 emoji 打印崩溃（0.3.1 修）：
// python -I 隔离模式忽略 PYTHONIOENCODING/PYTHONUTF8 环境变量，
// 真正生效靠 -X utf8 启动参数 + xkit.py 入口 reconfigure 双保险。

test("环境恒定注入 UTF-8 且 extra 不能覆盖", () => {
  const { config } = normalizeConfig({});
  const env = buildChildEnv({
    config, dataDir: "/data/dsh_xkit", platform: "win32",
    extra: { PYTHONIOENCODING: "gbk", PYTHONUTF8: "0" },
  });
  assert.equal(env.PYTHONIOENCODING, "utf-8");
  assert.equal(env.PYTHONUTF8, "1");
});

test("启动参数带 -X utf8（runtime 与 uv smoke）", () => {
  for (const file of ["lib/runtime.js", "lib/uv.js"]) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.ok(src.includes('"-I", "-X", "utf8"'), file);
  }
});

test("xkit.py 入口 reconfigure：GBK 环境下打印 emoji 不崩", () => {
  const script = new URL("../python/scripts/xkit.py", import.meta.url).pathname;
  const code = [
    "import importlib.util, sys",
    `spec = importlib.util.spec_from_file_location("xkit", ${JSON.stringify(script)})`,
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "print('🔥冲')",
    "print(sys.stdout.encoding)",
  ].join("\n");
  const res = spawnSync("python3", ["-c", code], {
    env: { ...process.env, PYTHONIOENCODING: "gbk" },
    encoding: "buffer",
  });
  assert.equal(res.status, 0, res.stderr.toString());
  const out = res.stdout.toString("utf8");
  assert.ok(out.includes("🔥冲"), out);
  assert.ok(out.includes("utf-8"), out);
});

test("编码崩溃信封友好提示，不甩 traceback", () => {
  const env = buildEnvelope({
    command: "read", jsonMode: true,
    result: {
      code: 1, stdout: "", elapsedMs: 10,
      stderr: "Traceback (most recent call last):\nUnicodeEncodeError: 'gbk' codec can't encode character '\\U0001f525'",
    },
  });
  assert.equal(env.ok, false);
  assert.equal(env.error.code, "bad_output");
  assert.ok(env.error.message.includes("编码"), env.error.message);
  assert.ok(!env.error.message.includes("Traceback"));
});
