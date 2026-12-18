// 随包 skill 解析与注册（与 telegram-channel-ops 同一套路，DSH 0.2.2-rc.5 实测可用）。
// 读不到文件或宿主没挂 skills 服务时返回 null，绝不拖垮插件启动。

const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function parseSkillFile(text) {
  const raw = String(text ?? "");
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error("skill 文件没有 frontmatter（开头 --- … ---）");
  const field = (key) => {
    const line = m[1].split(/\r?\n/).find((l) => l.startsWith(`${key}:`));
    return line ? line.slice(key.length + 1).trim().replace(/^['"]|['"]$/g, "") : "";
  };
  const name = field("name");
  const description = field("description");
  const content = (m[2] ?? "").trim();
  if (!name || !SKILL_NAME_RE.test(name)) throw new Error(`skill 名字 "${name}" 不合法（要 kebab-case）`);
  if (!description) throw new Error("skill 文件 frontmatter 里没有 description");
  if (!content) throw new Error(`skill "${name}" 正文是空的`);
  return { name, description, content };
}

export function registerBundledSkill(skills, text) {
  if (!skills || typeof skills.register !== "function") return null;
  const { name, description, content } = parseSkillFile(text);
  const dispose = skills.register({
    name, description, source: "bundled", content,
    invocation: { modelInvocable: true, userInvocable: true },
  });
  return typeof dispose === "function" ? dispose : null;
}
