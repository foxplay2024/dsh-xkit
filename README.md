# dsh-xkit

DSH 插件：免登录读 X（Twitter）——帖子、评论、账号动态、关键词搜索、趋势热榜。
不用 X 账号、不用 cookie、不用 API key，不花订阅池。

底层复用 [muse-xkit](https://github.com/Jonnyhlkw/muse-xkit) v3.0.1（MIT），
用 [uv](https://docs.astral.sh/uv/) 管 Python 3.12。

## 平台支持

| 平台 | 架构 | 说明 |
|---|---|---|
| macOS | arm64 / x64 | |
| Linux | x64 / arm64（gnu 与 musl） | Alpine 等 musl 发行版自动识别 |
| Windows | x64 / arm64 | Windows 10+（自带 curl.exe）；数据目录在 `%USERPROFILE%\.dsh\storages\dsh_xkit\` |

三平台同一套逻辑：查已有 uv → 没有按出口 IP 选国内/国外源下载
固定版本并校验哈希 → uv 准备 Python 3.12 与 venv。

## DSH 版本兼容

| DSH 版本 | 状态 |
|---|---|
| 0.3.0-rc.4 | ✅ 实测（隔离 headless 装包 + 工具注册 + 真调） |
| 0.2.2-rc.5 | ✅ 实测（同上，含容器真模型调用） |
| 0.2.3-alpha、0.3.0-rc.1~3 等中间预发布版 | 兼容范围覆盖，未逐个实测 |
| 0.4.0 及以后 | 未测，范围暂不放行，待新版实测后放开 |

兼容范围写在 `package.json` 的 `engines.dsh`：
`>=0.2.2-rc.5 <0.4.0-0`（DSH 闸门按 includePrerelease 判定，
中间预发布版都在范围内；0.4.0 的预发布版会被 `<0.4.0-0` 挡住）。

## 安装

在 DSH 插件管理里选本地 `dsh-xkit-0.3.9.tgz`，或命令行：

```sh
dsh plugin --profile <profile名> add ./dsh-xkit-0.3.9.tgz
```

装好重启 DSH，工具列表里会出现 15 个 `xkit_*` 工具。
**不需要预先装 uv 或 Python**，见下一节。

## 首次调用自动装 uv（国内/国外自动选源）

第一次调用任何 xkit 工具时，插件会自己准备运行时：

1. **先查已有 uv**：插件配置路径 → 插件自管目录 → PATH → `~/.local/bin`
   → `~/.cargo/bin` → Homebrew（Windows：`%USERPROFILE%\.local\bin` →
   `.cargo\bin` → Scoop → Chocolatey，认 `uv.exe`）。
   找到版本够新（≥0.11）的直接用，
   **不下载、不覆盖、不改你的 shell 配置**。
2. **没有才下载**：先查出口 IP 的国家（只取国家码，结果缓存 7 天，
   见「隐私」），
   - 国内出口：中科大镜像 → 清华 PyPI → 阿里云 PyPI → 中科大 PyPI → 官方源；
   - 国外出口：官方源 → GitHub → PyPI → 国内镜像兜底；
   - 判断失败：多源顺序试错。
   某个源太慢、失败或校验不过，自动换下一个。
3. 下载的是**固定版本 uv 0.14.0** 的压缩包，插件内嵌 SHA256 校验，
   校验不过直接弃用换源。**绝不执行任何 installer 脚本**
   （没有 `curl | sh`）。uv 装进插件数据目录，用绝对路径调用。
4. Python 3.12 优先用系统已有的（Windows 的 Microsoft Store
   `python.exe` 占位程序会被识别并跳过，改由 uv 下载）；没有则由 uv 下载（国内走 npmmirror /
   中科大镜像，出口判断失败时官方→npmmirror→中科大，失败自动换源），
   venv 建在插件数据目录。之后每次调用直接用 venv，不联网装环境。
   注意 `allowDownload=false` 只管 uv 本体：已有 uv 但没有系统
   Python 3.12 时，Python 仍可能由 uv 下载。
5. 两个 DSH 进程共用同一数据目录同时首调时，跨进程文件锁保证
   只装一次，另一个等待后复用。下载重定向逐跳校验，只许 https
   公网域名，不会被引向内网地址。

首次安装一般几十秒到几分钟（看网速），之后调用是秒级。

## 工具一览

| 工具 | 干什么 |
|---|---|
| `xkit_status` | 通道健康矩阵 + 运行时状态 |
| `xkit_read` / `xkit_comments` / `xkit_thread` | 读帖子 / 评论 / 整串 |
| `xkit_scrape` / `xkit_user` / `xkit_follow_list` | 扒账号帖子 / 资料 / 粉丝关注 |
| `xkit_search` / `xkit_search_users` | 搜帖子 / 搜账号 |
| `xkit_batch` | 批量读帖（链接数组） |
| `xkit_media` | 帖子/账号的图片视频链接（下载需配置开启） |
| `xkit_trends` / `xkit_hot` / `xkit_watch` | X 趋势 / 中文热榜（15 平台）/ 关键词涨速 |
| `xkit_cn` | 热榜话题逐个搜 X / 多平台选题池 |

返回统一信封 `{ok, command, channel, elapsedMs, truncated, data, text,
warnings, error}`（0.3.0 起底层全命令 `--json`：scrape/search 的
posts 在 `data` 顶层；其余命令正文在 `text`，结构化字段在 `data`
——status 的 `channels`、trends/hot 的 `items`、media 的 `media`、
batch 的 `counts` 与 `urls`）。失败看 `error.code`：`bad_input` 参数错、
`channels_down` 免费通道当前拿不到（稍后重试，不等于内容不存在）、
`busy` 队列忙、`timeout` 超时、`env_missing` 运行时安装问题。

## 设置页

DSH 设置页左侧导航有「𝕏 dsh-xkit」栏目（0.2.0 起）：

- 顶部状态：uv / Python 版本、出口地区、下载源；
- **出网代理**：填 http/https/socks5 地址（留空直连），「测试连接」
  显示出口国家与延迟；账号密码只存本机、界面脱敏显示。
  「Clash 默认端口」/「v2rayN 默认端口」预设按钮只把
  `socks5://127.0.0.1:7890` / `socks5://127.0.0.1:10808` 填入
  输入框（不自动保存/测试，填后可改，确认后点「保存设置」）。
  国内直连时搜索通道容易超时，配代理可明显改善；
- **下载地区**：自动判断 / 国内镜像 / 国外官方；
- **允许直连搜索**开关；
- **媒体下载**：允许开关、存放位置（默认 `~/Downloads/dsh-xkit`，
  Windows 为 `%USERPROFILE%\Downloads\dsh-xkit`，可选择文件夹）、
  已用/上限进度、最多文件数（默认 20，1–500）与最多占用空间
  （默认 200MB，10MB–5GB）双上限谁先到谁生效；
  「在文件管理器中打开」「清理已下载」（只删插件自己下载登记的
  文件，你自己的文件不动，删前确认）。
  换位置旧文件不自动搬；上限调小到比已用少不删文件、只暂停新下载；
- 保存即生效，不用重启；「恢复默认」清掉设置页保存值。

设置保存值优先于下面的 cordis `config`。模型没有改设置的工具，
也不能指定媒体存放路径。

## 配置

插件 `config`（cordis.patch.yml 里改，全部可选；设置页保存值优先）：

| 项 | 默认 | 说明 |
|---|---|---|
| `uvPath` | 空 | 指定已有 uv 的绝对路径（配了就以它为准） |
| `downloadRegion` | `auto` | `auto` 按出口 IP 判 / `cn` 强制国内源 / `global` 强制国外源 |
| `allowDownload` | `true` | false 时没有 uv 直接报错，不自动下载 uv 本体（Python 仍可能由已有 uv 下载） |
| `searchDirect` | `allow` | 设置页「允许直连搜索」开关的配置名；`forbid`（关开关）时无 Tor 不许直连搜索服务（更隐私，成功率可能降）。只影响搜索类工具 |
| `allowMediaDownload` | `false` | 允许 `xkit_media` 下载（双上限见下；独占队列、count 按剩余钳制、下载中字节刹车） |
| `mediaDir` | 空 | 媒体存放位置，空 = `~/Downloads/dsh-xkit`；设置页可改，模型不能指定 |
| `mediaMaxFiles` | `20` | 最多文件数（1–500） |
| `mediaMaxMB` | `200` | 最多占用 MB（10–5120） |
| `rsshubUrl` | 空 | 自建 RSSHub 地址（scrape 兜底通道） |
| `searxngUrl` | 空 | 本地 SearXNG 地址（搜索通道之一） |
| `torProxy` | 空 | Tor SOCKS 地址，如 `127.0.0.1:9050` |
| `proxyUrl` | 空 | 出网代理（http/https/socks5/socks5h）；覆盖全部出网：uv 下载链（国家判断/wheel 索引/uv 本体，经 curl，凭据只走 stdin 不进进程参数）与 xkit 子进程。空则透传宿主 `HTTPS_PROXY` 等标准变量。配了代理但机器没有 curl 时明确报错，不会静默直连 |

可选 API key（Tavily/Exa/Keenable，免 key 也能用，配了只提限额）：
存进 DSH 凭据域，名字 `DSH_XKIT_TAVILY_API_KEY` /
`DSH_XKIT_EXA_API_KEY` / `DSH_XKIT_KEENABLE_API_KEY`。
不要写进仓库或聊天。

## 隐私

- **出口国家判断**：需要选下载源时请求 `https://api.country.is/`，
  只取国家码，结果（国家码+档位）缓存在数据目录 `bootstrap.json`
  里 7 天（判断失败只缓存 1 小时后重试）；缓存有效期内就绪路径
  零网络请求，**IP 不落盘、不进日志**。不想发这个请求，把
  `downloadRegion` 设成 `cn` 或 `global`（永不请求）。
- **搜索词外发**：只有搜索类工具 `xkit_search` / `xkit_search_users` /
  `xkit_watch` / `xkit_cn` 会把搜索词并行发往 Nitter 公开实例、DuckDuckGo、
  Startpage、Tavily、You.com、Exa（及你配置的本地 SearXNG）。
  索引类通道非实时。无 Tor 时部分通道直连，出口 IP 会暴露给上述
  服务，返回 warnings 会明示；关设置页「允许直连搜索」开关
  （`searchDirect: forbid`）可禁止直连。敏感词不要搜。
- 读帖/整串/批量请求 FxEmbed，失败落 X syndication 公开通道，再不行回退 vxTwitter（只把帖子 id 发给 api.vxtwitter.com 公开端点）与 X oEmbed（只把帖子 URL 发给 publish.x.com，正文可能截断并标注）；搜索词不外发给这两腿，XKIT_VXTWITTER=0 / XKIT_OEMBED=0 可关；评论/扒账号/资料/粉丝关注/媒体只请求 FxEmbed
  （api.fxtwitter.com，scrape 另有可选的自建 RSSHub 兜底），
  `xkit_trends` 请求榜单页、`xkit_hot` 请求 newsnow：这些非搜索
  工具不走搜索腿、不涉及 Tor 与直连搜索开关。`xkit_status` 会用
  固定探针词试探各通道，不发送用户搜索词。
- 子进程环境是白名单构造，不继承 DSH 的环境变量；已登录的 Grok CLI
  不会被调用（恒定禁用），不会花你的订阅池。上游 v3.0.1 新增的
  AI/ML API 付费搜索腿恒定不启用（相关环境变量永不透传），不花钱。

## 数据目录与卸载

运行时数据在 `$DSH_HOME/storages/dsh_xkit/`（没设 DSH_HOME 时
`~/.dsh/storages/dsh_xkit/`，Windows 为
`%USERPROFILE%\.dsh\storages\dsh_xkit\`）：自管 uv、Python、venv、
缓存、状态文件都在里面（媒体下载默认在 `~/Downloads/dsh-xkit`，见设置页）。用文件管理器打开该目录即可查看；
卸载插件后删掉这个目录即彻底清理，你系统里原有的 uv/Python 不受影响。

## 故障排查

- **首次调用很久**：在下载 uv/Python，看 DSH 日志里 `[dsh-xkit]` 的选源记录。
- **`env_missing` 且下载全失败**：网络问题。手动装 uv 后在 config 填 `uvPath`，
  或设 `downloadRegion` 强制换一档源重试。配了代理时确认机器装了
  curl（uv 下载链经 curl 走代理；没有 curl 会明确报错、不静默直连）。
- **搜索腿全 DOWN 且 warnings 提 curl**：机器没装 curl，搜索通道
  依赖它。装 curl 后重试（macOS/Linux 一般自带；Windows 10+ 自带
  `curl.exe`，在 `C:\Windows\System32`）；`xkit_status` 返回的
  `data.curlAvailable` 可确认。
- **`channels_down`**：免费通道抽风（常见）。先 `xkit_status` 看哪条腿挂了，
  稍后重试；搜索失败不等于没内容。
- **搜索结果旧**：索引通道非实时，属正常口径，warnings 已标注。
- **follow 列表总失败**：上游接口常无数据，是已知缺口，不是账号问题。
- **想重置运行时**：删数据目录 `storages/dsh_xkit/`，下次调用重新安装。

## 开发

```sh
npm test          # node:test 单测
npm run check     # 静态检查
pnpm pack         # 打包 .tgz
```

CI（`.github/workflows/ci.yml`）在 windows-latest / macos-latest /
ubuntu-latest 三平台跑单测与静态检查，只跑测试不发布。

设计与审计结论见 `docs/`。上游 muse-xkit 的许可与本地补丁说明见
`python/LICENSE` 与 `python/NOTICE`。
