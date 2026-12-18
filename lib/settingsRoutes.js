// 设置页 Host 数据桥：/plugins/dsh-xkit/api/* 前缀路由。
// 写操作必须带 CSRF 头；代理凭据永不回显（只回脱敏串）；
// 模型没有调用这些路由的工具，改设置只能用户在设置页操作。
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createProxyFetch } from "./proxyFetch.js";
import { redactSensitive } from "./redact.js";
import {
  cleanupDownloads, manifestUsage, normalizeSettingsInput, validateMediaDir,
} from "./settings.js";

export const SETTINGS_PREFIX = "/plugins/dsh-xkit/api";
export const CSRF_HEADER = "x-dsh-xkit-csrf";

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

const readJson = async (req) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error("请求体太大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

// 打开文件管理器：只打开已校验的媒体目录，参数数组传、不经 shell。
export function openFolderCommand(dir, platform = process.platform) {
  if (platform === "win32") return { command: "explorer.exe", args: [dir] };
  if (platform === "darwin") return { command: "open", args: [dir] };
  return { command: "xdg-open", args: [dir] };
}

export function createSettingsHandler({
  store, runtime, dataDir, env = process.env, platform = process.platform,
  getDirectoryPicker = () => null, spawnImpl = spawn, fetchFactory = createProxyFetch,
}) {
  const statusPayload = async () => {
    const cfg = store.effectiveConfig();
    let marker = null;
    try { marker = JSON.parse(await readFile(join(dataDir, "bootstrap.json"), "utf8")); } catch { /* 未 bootstrap */ }
    const state = runtime?.bootstrapState || null;
    const usage = await manifestUsage(dataDir, cfg.mediaDir);
    return {
      ok: true,
      settings: store.publicView(),
      runtime: {
        uvVersion: state?.uvVersion || marker?.uvVersion || null,
        uvSource: state?.uvSource || marker?.uvSource || null,
        pythonVersion: "3.12",
        ready: Boolean(state),
        region: state?.region || marker?.region || cfg.downloadRegion,
        country: state?.country || marker?.country || null,
        downloadSource: state?.downloadSource || marker?.downloadSource || null,
        lastError: runtime?.lastBootstrapError || null,
      },
      media: {
        dir: cfg.mediaDir,
        usedFiles: usage.files,
        usedBytes: usage.bytes,
        maxFiles: cfg.mediaMaxFiles,
        maxMB: cfg.mediaMaxMB,
      },
    };
  };

  return async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const path = url.pathname.slice(SETTINGS_PREFIX.length) || "/";
      if (req.method === "GET" && path === "/settings") {
        return send(res, 200, await statusPayload());
      }
      if (req.method !== "POST") return send(res, 404, { ok: false, error: "not found" });
      if (req.headers[CSRF_HEADER] === undefined) {
        return send(res, 403, { ok: false, error: "缺少必要的请求头" });
      }
      const body = await readJson(req).catch(() => null);
      if (body === null) return send(res, 400, { ok: false, error: "请求体不是合法 JSON" });

      if (path === "/settings/save") {
        const { patch, errors } = await normalizeSettingsInput(body, store.effectiveConfig(), { home: store.home, platform });
        if (errors.length) return send(res, 400, { ok: false, error: errors.join("；") });
        await store.save(patch);
        return send(res, 200, await statusPayload());
      }
      if (path === "/settings/reset") {
        await store.reset();
        return send(res, 200, await statusPayload());
      }
      if (path === "/settings/test-proxy") {
        // 用表单里的代理测（未保存也可测）；__unchanged__ 用已存的。
        let proxyUrl = typeof body.proxyUrl === "string" ? body.proxyUrl.trim() : "";
        if (proxyUrl === "__unchanged__") proxyUrl = store.effectiveConfig().proxyUrl || "";
        const { patch, errors } = await normalizeSettingsInput({ proxyUrl }, {}, { home: store.home, platform });
        if (errors.length) return send(res, 400, { ok: false, error: errors.join("；") });
        const started = Date.now();
        try {
          const fetchImpl = fetchFactory({ config: { proxyUrl: patch.proxyUrl }, env, platform });
          const resp = await fetchImpl("https://api.country.is/", {
            signal: AbortSignal.timeout(15_000), curlMaxTimeMs: 15_000, maxBytes: 64 * 1024,
          });
          const text = await resp.text();
          let country = null;
          try { country = JSON.parse(text)?.country || null; } catch { /* 非 JSON */ }
          if (!resp.ok || !country) throw new Error(`HTTP ${resp.status}`);
          return send(res, 200, { ok: true, country, latencyMs: Date.now() - started, viaProxy: Boolean(patch.proxyUrl) });
        } catch (err) {
          return send(res, 200, {
            ok: false, latencyMs: Date.now() - started,
            error: redactSensitive(err?.message || String(err)),
          });
        }
      }
      if (path === "/settings/pick-folder") {
        const picker = getDirectoryPicker();
        const capability = picker?.capability?.();
        if (!capability) return send(res, 200, { ok: false, kind: "none", error: "宿主没有目录选择服务，请手动填写路径" });
        if (capability.kind === "native") {
          const picked = await capability.pick(AbortSignal.timeout(300_000));
          return send(res, 200, { ok: true, kind: "native", path: picked });
        }
        if (capability.kind === "browse") {
          const listing = await capability.list(
            typeof body.path === "string" && body.path ? body.path : undefined,
            AbortSignal.timeout(30_000),
          );
          return send(res, 200, { ok: true, kind: "browse", listing });
        }
        return send(res, 200, { ok: false, kind: capability.kind || "unknown", error: "宿主目录选择方式不受支持，请手动填写路径" });
      }
      if (path === "/settings/open-folder") {
        const cfg = store.effectiveConfig();
        const check = await validateMediaDir(cfg.mediaDir, { home: store.home, platform });
        if (!check.ok) return send(res, 400, { ok: false, error: check.reason });
        await mkdir(cfg.mediaDir, { recursive: true });
        const { command, args } = openFolderCommand(cfg.mediaDir, platform);
        const child = spawnImpl(command, args, { shell: false, detached: true, stdio: "ignore", windowsHide: false });
        child.unref?.();
        return send(res, 200, { ok: true, dir: cfg.mediaDir });
      }
      if (path === "/settings/cleanup") {
        if (body.confirm !== true) return send(res, 400, { ok: false, error: "清理需要确认" });
        const cfg = store.effectiveConfig();
        const result = await cleanupDownloads(dataDir, cfg.mediaDir);
        const payload = await statusPayload();
        return send(res, 200, { ...payload, cleanup: result });
      }
      return send(res, 404, { ok: false, error: "not found" });
    } catch (err) {
      return send(res, 500, { ok: false, error: redactSensitive(err?.message || String(err)) });
    }
  };
}
