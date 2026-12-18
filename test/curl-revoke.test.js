// 0.2.1：Windows Schannel curl 吊销列表连不上报
// CRYPT_E_REVOCATION_OFFLINE，win32 加 --ssl-revoke-best-effort，
// 老 curl 不认该参数时去掉重试。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { createProxyFetch } from "../lib/proxyFetch.js";

const OK = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";

// handler(callIndex, args) -> {stdout, stderr, code}
function fakeSpawn(calls, handler) {
  return (command, args) => {
    const index = calls.length;
    calls.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.kill = () => {};
    child.stdin.end = () => {
      queueMicrotask(() => {
        const r = handler(index, args);
        if (r.stderr) child.stderr.emit("data", Buffer.from(r.stderr));
        if (r.stdout) child.stdout.emit("data", Buffer.from(r.stdout));
        child.emit("close", r.code ?? 0);
      });
    };
    return child;
  };
}

function makeFetch(calls, handler, platform) {
  return createProxyFetch({
    config: { proxyUrl: "socks5://127.0.0.1:7890" },
    env: { PATH: "/usr/bin:/bin", SystemRoot: "C:\\Windows" },
    curlPath: platform === "win32" ? "C:\\Windows\\System32\\curl.exe" : "/usr/bin/curl",
    platform,
    spawnImpl: fakeSpawn(calls, handler),
    fetchImpl: async () => { throw new Error("不应直连"); },
  });
}

test("win32 curl 参数含 --ssl-revoke-best-effort，非 win32 不含", async () => {
  const winCalls = [];
  const winFetch = makeFetch(winCalls, () => ({ stdout: OK }), "win32");
  assert.equal((await winFetch("https://example.com/")).status, 200);
  assert.ok(winCalls[0].args.includes("--ssl-revoke-best-effort"));
  assert.ok(!winCalls[0].args.includes("-k") && !winCalls[0].args.includes("--insecure"));
  assert.ok(!winCalls[0].args.includes("--ssl-no-revoke"));

  const linuxCalls = [];
  const linuxFetch = makeFetch(linuxCalls, () => ({ stdout: OK }), "linux");
  assert.equal((await linuxFetch("https://example.com/")).status, 200);
  assert.ok(!linuxCalls[0].args.includes("--ssl-revoke-best-effort"));
});

test("老 curl 报 unknown option 时去掉参数重试一次", async () => {
  const calls = [];
  const fetchImpl = makeFetch(calls, (i) => (i === 0
    ? { code: 2, stderr: "curl: option --ssl-revoke-best-effort: is unknown\n" }
    : { stdout: OK }), "win32");
  const res = await fetchImpl("https://example.com/");
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes("--ssl-revoke-best-effort"));
  assert.ok(!calls[1].args.includes("--ssl-revoke-best-effort"));
});

test("win32 其他 curl 错误不重试、原样报错", async () => {
  const calls = [];
  const fetchImpl = makeFetch(calls, () => ({
    code: 35,
    stderr: "curl: (35) schannel: CRYPT_E_REVOCATION_OFFLINE\n",
  }), "win32");
  await assert.rejects(fetchImpl("https://example.com/"), /exit 35/);
  assert.equal(calls.length, 1);
});

test("xkit.py _curl_ssl_args：win32+Schannel+新版才加参数", { skip: process.platform === "win32" && "探针在 Windows 真机靠 status 验" }, () => {
  const script = join(process.cwd(), "python/scripts/xkit.py");
  const out = execFileSync("python3", ["-c", `
import importlib.util, subprocess, sys
spec = importlib.util.spec_from_file_location("xkit", ${JSON.stringify(script)})
x = importlib.util.module_from_spec(spec); spec.loader.exec_module(x)
print("linux:", x._curl_ssl_args())
class P: stdout = b"curl 8.5.0 (Windows) libcurl/8.5.0 Schannel"
x.subprocess.run = lambda *a, **k: P()
sys.platform = "win32"; x._CURL_SSL_ARGS = None
print("win-new:", x._curl_ssl_args())
class P2: stdout = b"curl 7.55.1 (Windows) libcurl/7.55.1 Schannel"
x.subprocess.run = lambda *a, **k: P2()
x._CURL_SSL_ARGS = None
print("win-old:", x._curl_ssl_args())
class P3: stdout = b"curl 8.5.0 (Windows) libcurl/8.5.0 OpenSSL/3.0"
x.subprocess.run = lambda *a, **k: P3()
x._CURL_SSL_ARGS = None
print("win-openssl:", x._curl_ssl_args())
`], { encoding: "utf8" });
  assert.match(out, /linux: \[\]/);
  assert.match(out, /win-new: \['--ssl-revoke-best-effort'\]/);
  assert.match(out, /win-old: \[\]/);
  assert.match(out, /win-openssl: \[\]/);
});
