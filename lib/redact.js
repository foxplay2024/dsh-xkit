// 出口脱敏：错误 message / warnings 会进模型上下文和日志，
// 代理凭据、家目录路径、API key 形态的字符串一律打码后再出去。
import { homedir } from "node:os";

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactSensitive(text, { home = homedir() } = {}) {
  let s = String(text ?? "");
  // URL 里的账号密码：scheme://user:pass@host → scheme://***@host
  s = s.replace(/([a-zA-Z][a-zA-Z0-9+.-]*):\/\/[^\s/@]+(?::[^\s/@]*)?@/g, "$1://***@");
  // 家目录缩写：先缩自己的，再缩 /home/<user>/ 与 /Users/<user>/ 通式
  if (home && home !== "/") {
    s = s.replace(new RegExp(`${escapeRegExp(home)}(?=/|\\\\|\\s|$|['":])`, "gi"), "~");
  }
  s = s.replace(/\/(?:home|Users)\/[^/\s:'"]+\//g, "~/");
  // Windows 家目录通式：C:\Users\<user>\ → ~\
  s = s.replace(/[A-Za-z]:\\Users\\[^\\\s:'"]+\\/g, "~\\");
  // API key 形态与 Bearer token
  s = s.replace(/\b(?:sk|tvly|xai|gsk)-[A-Za-z0-9_-]{8,}\b/g, (m) => `${m.split("-")[0]}-***`);
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, "$1***");
  // key=value / token: value 形态
  s = s.replace(/\b(api[_-]?key|access[_-]?token|password|passwd|secret)(\s*[:=]\s*)\S+/gi, "$1$2***");
  return s;
}
