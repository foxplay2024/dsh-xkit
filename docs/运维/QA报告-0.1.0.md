# dsh-xkit 0.1.0 本地 QA 报告（2026-12-18，VM）

## 已验

- 单测 `npm test`：37/37 过。覆盖平台/资产选择、已有 uv 探测与候选顺序、
  版本比较、国家判断解析/失败、源顺序、wheel 索引哈希片段、哈希不符换源、
  慢源中止、http/重定向降级拒绝、tar/zip 路径穿越与链接逃逸、CRC、
  环境白名单与代理窄例外、参数钳制与 -- 防注入、信封/错误映射、
  channel 提取、截断与 posts 裁剪、队列信号量/独占/busy、
  超时杀进程组无孤儿、bootstrap 单飞与失败冷却。
- 静态检查 `npm run check`：全过（node --check、package 契约、files 覆盖、
  schema DSL 坑、黑名单变量、文档位置）。
- 真实 bootstrap（隔离数据目录、PATH 无 uv）：出口 US → global 档 →
  astral-release 下载 uv 0.14.0（17.3MB，SHA256 校验通过）→ 系统
  Python 3.12.3 建 venv → 全程约 11 秒。第二次调用直接复用。
- 真通道（VM 出口经代理）：xkit_read 读帖 ok（fxembed-v2-status）；
  xkit_status 健康矩阵 ok；xkit_search 搜「muse skill」ok
  （merged-search，DDG 腿出结果，Tavily/You/Exa 限流、Nitter 全灭
  均在 warnings 明示）；xkit_hot 微博热榜 ok；
  xkit_scrape @poteto count=3 ok（上游返回 41 条裁剪到 3 并标注）。
- 打包 `pnpm pack`：dsh-xkit-0.1.0.tgz 88,383 字节（约 88KB），内容 18 文件，
  无 pycache/测试/脚本混入。
- 本地真 DSH 冒烟（隔离 DSH_HOME、headless profile 装 tgz）：
  bundle 登记、dump-config 含 dsh-xkit；本地 mock OpenAI 模型
  真调 xkit_read：14 个 xkit 工具全部出现在模型工具表，
  tool_call → tool_result completed（ok=true，fxembed-v2-status），
  final completed。数据目录落在 storages/dsh_xkit，uv 自装成功。

## 冒烟中发现并已修

1. 环境白名单剥掉出网代理变量 → VM/容器子进程直连失败。
   修：config.proxyUrl 优先、否则只透传标准代理变量（窄例外）。
2. scrape 上游返回远多于请求数，JSON 超 60k 整单报错。
   修：按请求数裁剪 posts 并在 warnings 明示。
3. inject credentials → headless 无该服务，插件 pending 不激活。
   修：credentials 改 ctx.get 可选获取。
4. output schema 写成裸 JSON Schema（required 数组）被宿主拒绝。
   修：改值 schema DSL（per-property required:true、data type:json）。

## 未实测（明说）

- NVIDIA 真模型真调（本地用 mock 模型验全链；真模型留 VPS 容器阶段）。
- 国内出口选源真下载（VM 出口 US，只验了 global 档；CN 档靠单测，
  Mac 真机验收）。
- macOS（arm64/x64）与 Linux musl 的资产下载/解压/运行。
- 无系统 Python 时 uv 下载 Python 的镜像链（VM 有系统 3.12.3，
  走的是优先系统路径；npmmirror/中科大镜像未真跑）。
- wheel 通道真下载（本次 astral release 一次成功，wheel 只单测解析）。
- media 真下载、watch/trends 长跑、follow_list 上游数据。
- DSH 桌面端（web profile）安装与凭据域 key 读取（headless 无凭据服务，
  ctx.get 路径未在有凭据服务的宿主验过）。
