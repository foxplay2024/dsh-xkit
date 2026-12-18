# AGENTS.md — dsh-xkit 项目规矩

把 muse-xkit（uv 管 Python）做成 DSH 原生插件，免登录读 X。

## 文档规矩

- 项目 md 文档一律放 `docs/`，按中文类别子文件夹归类；没有合适文件夹就新建。
- 根目录只保留 `README.md` 与 `AGENTS.md`。

## 开发规矩

- 提交信息必须是中文。
- 写完代码跑单测（`npm test`）+ 静态检查（`npm run check`）；交付前独立 QA。
- 切片审查重点：①没装 uv/curl 的机器首装错误说清；②各种链接形态解析失败
  报 bad_input；③连点 watch/trends 与重启杀进程状态不损坏；④模型被诱导
  下载/读文件被配额与无路径参数挡住；⑤已有环境变量/已登录 CLI 不被顺手
  用上；⑥容器与 Mac 出口差异标注。
- 安全硬线：不执行 installer 脚本；下载固定版本 + 内嵌 SHA256；
  子进程环境白名单；黑名单变量（XKIT_*_CMD / XKIT_EXA_MCP_URL）永不设置；
  XKIT_GROK=0、XKIT_SEARXNG_AUTOSTART=0 恒定；密钥不进仓库/日志/返回。
- 升级 uv 固定版本时：从官方 sha256.sum 与 PyPI 交叉核哈希，更新
  lib/uv.js 哈希表；升级 muse-xkit 时重放 python/NOTICE 里的补丁。
