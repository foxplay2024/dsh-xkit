// 统一返回信封 {ok,command,channel,elapsedMs,truncated,data,text,warnings,error}
// 与 DSH output schema 严格对齐。60k 字符上限：JSON 超限报错不截断
// （截了就是坏 JSON），文本头 80% + 尾 20% 截断保 channel 行。

import { redactSensitive } from "./redact.js";

export const OUTPUT_LIMIT = 60_000;

// defineTool 的 output schema 是值 schema DSL（不是裸 JSON Schema）：
// required 写在每个属性上，data 用 type:"json"，object 必须显式
// additionalProperties。写裸 JSON Schema 的 required 数组会被宿主拒绝。
const req = (spec) => ({ ...spec, required: true });
export const ENVELOPE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    ok: req({ type: "boolean" }),
    command: req({ type: "string" }),
    channel: req({ type: "string" }),
    elapsedMs: req({ type: "integer" }),
    truncated: req({ type: "boolean" }),
    data: req({ type: "json" }),
    text: req({ oneOf: [{ type: "string" }, { type: "null" }] }),
    warnings: req({ type: "array", items: { type: "string" } }),
    error: req({
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          properties: {
            code: req({ type: "string" }),
            message: req({ type: "string" }),
            retryable: req({ type: "boolean" }),
            hint: req({ type: "string" }),
          },
        },
        { type: "null" },
      ],
    }),
  },
});

export function renderEnvelope(_args, value) {
  return [{ type: "text", text: "```json\n" + JSON.stringify(value, null, 2) + "\n```" }];
}

export function errorEnvelope(command, { code, message, retryable = false, hint = "", elapsedMs = 0, channel = "none", warnings = [] }) {
  return {
    ok: false, command, channel, elapsedMs: Math.round(elapsedMs),
    truncated: false, data: null, text: null,
    warnings: warnings.map((w) => redactSensitive(w)),
    error: { code, message: redactSensitive(message), retryable, hint: redactSensitive(hint) },
  };
}

// 从 stdout/stderr 提取 [xkit] channel=xxx（JSON 模式 channel 行在 stderr）。
// 只认 stderr 行首的 channel 行（取最后一行），或 stdout 最后一个非空行
// 行首的 channel 行；帖子正文中间伪造的 [xkit] channel= 不得胜出。
// 值字符集白名单（含 fxembed-statuses(with_replies=1)+media-merge(40)
// 这类带 = 与括号的真实 channel），不符返回 unknown。
const CHANNEL_RE = /^\[xkit\] channel=([A-Za-z0-9_()+.=-]+)(?=\s|$)/;
export function extractChannel(stdout = "", stderr = "") {
  let found = null;
  for (const line of String(stderr).split(/\r?\n/)) {
    const m = line.match(CHANNEL_RE);
    if (m) found = m[1];
  }
  if (found) return found;
  const lines = String(stdout).split(/\r?\n/).filter((l) => l.trim());
  const last = lines[lines.length - 1] || "";
  const m = last.match(CHANNEL_RE);
  return m ? m[1] : "unknown";
}

// stderr 只摘 [xkit] 行、截 4KB、去掉 channel 行（已进 channel 字段）。
export function stderrWarnings(stderr = "") {
  const lines = String(stderr).split(/\r?\n/)
    .filter((l) => l.startsWith("[xkit]") && !/^\[xkit\] channel=/.test(l))
    .map((l) => l.replace(/[\x00-\x1f\x7f]/g, " ").trim())
    .filter(Boolean);
  const joined = lines.join("\n").slice(0, 4096);
  return joined ? [joined] : [];
}

export function truncateText(text, limit = OUTPUT_LIMIT) {
  const s = String(text ?? "");
  if (s.length <= limit) return { text: s, truncated: false };
  const marker = `\n…[dsh-xkit 输出截断：原文 ${s.length} 字符，只保留头尾]…\n`;
  const keep = limit - marker.length;
  const head = Math.floor(keep * 0.8);
  const tail = keep - head;
  return { text: s.slice(0, head) + marker + s.slice(s.length - tail), truncated: true };
}

// 把子进程结果组装成信封。jsonMode: scrape/search 恒 --json。
export function buildEnvelope({ command, result, jsonMode = false, extraWarnings = [], postLimit = null }) {
  const channel = extractChannel(result.stdout, result.stderr);
  const warnings = [...extraWarnings, ...stderrWarnings(result.stderr)]
    .map((w) => redactSensitive(w));
  const elapsedMs = result.elapsedMs ?? 0;

  if (result.timedOut || result.aborted) {
    return errorEnvelope(command, {
      code: "timeout", elapsedMs, channel, warnings, retryable: true,
      message: result.aborted ? "调用被取消，子进程已终止" : "xkit 子进程超时，已终止",
      hint: "稍后重试；搜索类可减小 count 或换更具体的关键词",
    });
  }
  if (result.outputOverflow) {
    return errorEnvelope(command, {
      code: "bad_output", elapsedMs, channel, warnings,
      message: "xkit 输出超过上限，已终止子进程",
      hint: "减小 count 后重试",
    });
  }
  if (result.spawnError) {
    return errorEnvelope(command, {
      code: "env_missing", elapsedMs, channel, warnings,
      message: `无法启动 xkit 运行时: ${result.spawnError.message}`,
      hint: "检查插件数据目录权限，或删掉数据目录后重试首次安装",
    });
  }
  if (result.code === 2) {
    return errorEnvelope(command, {
      code: "bad_input", elapsedMs, channel, warnings,
      message: firstLine(result.stderr) || firstLine(result.stdout) || "参数不合法",
      hint: "检查链接/handle/关键词格式后重试",
    });
  }
  if (result.code === 3) {
    return errorEnvelope(command, {
      code: "channels_down", elapsedMs, channel, warnings, retryable: true,
      message: firstLine(result.stderr) || "免费通道当前无数据或全灭",
      hint: "稍后重试，或换关键词；也可以用浏览器直接打开原帖",
    });
  }
  if (result.code !== 0) {
    return errorEnvelope(command, {
      code: "bad_output", elapsedMs, channel, warnings, retryable: true,
      message: `xkit 异常退出（exit ${result.code}）: ${firstLine(result.stderr)}`,
      hint: "稍后重试；反复出现请看 README 故障排查",
    });
  }

  if (jsonMode) {
    let data;
    try { data = JSON.parse(result.stdout); }
    catch {
      return errorEnvelope(command, {
        code: "bad_output", elapsedMs, channel, warnings, retryable: true,
        message: "xkit JSON 输出解析失败",
        hint: "稍后重试；反复出现请减小 count",
      });
    }
    // 上游 scrape/search 常返回多于请求数的帖子（media-merge/多腿合并），
    // 按请求数裁剪并明示，而不是整单报错；仍超限再逐条减到装得下。
    let truncated = false;
    if (Array.isArray(data?.posts) && postLimit && data.posts.length > postLimit) {
      warnings.push(`上游返回 ${data.posts.length} 条，已按请求数裁剪到 ${postLimit} 条`);
      data = { ...data, posts: data.posts.slice(0, postLimit) };
      if (typeof data.returned === "number") data.returned = data.posts.length;
      truncated = true;
    }
    while (Array.isArray(data?.posts) && data.posts.length > 1
      && JSON.stringify(data).length > OUTPUT_LIMIT) {
      data = { ...data, posts: data.posts.slice(0, -1) };
      if (typeof data.returned === "number") data.returned = data.posts.length;
      truncated = true;
    }
    if (truncated) warnings.push("结果已裁剪以适配 60k 输出上限，需要更多请分批或减小 count");
    const serialized = JSON.stringify(data);
    if (serialized.length > OUTPUT_LIMIT) {
      return errorEnvelope(command, {
        code: "bad_output", elapsedMs, channel, warnings,
        message: `结果 JSON 共 ${serialized.length} 字符，超过 ${OUTPUT_LIMIT} 上限（不截断以免损坏 JSON）`,
        hint: "减小 count 后重试",
      });
    }
    return {
      ok: true, command, channel, elapsedMs: Math.round(elapsedMs),
      truncated, data, text: null, warnings, error: null,
    };
  }

  const { text, truncated } = truncateText(result.stdout);
  if (truncated) warnings.push(`文本输出已截断（原文 ${result.stdout.length} 字符）`);
  return {
    ok: true, command, channel, elapsedMs: Math.round(elapsedMs),
    truncated, data: null, text, warnings, error: null,
  };
}

function firstLine(text = "") {
  return String(text).split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 300) || "";
}
