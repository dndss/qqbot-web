# QQ Bot 消息工作台

基于腾讯 [KuiklyUI H5](https://github.com/Tencent-TDS/KuiklyUI/blob/main/docs/QuickStart/h5.md) 和仓库内置 `qq-official-bot` SDK 的 Web 消息工作台。界面参照 QQ 桌面端和手机端自行实现。它使用 QQ 官方机器人协议，不登录个人 QQ。

## 功能

- 支持用手机 QQ 扫码授权机器人，也可手动填写 AppID 和 App Secret
- WebSocket 连接 QQ 官方网关
- 接收群聊和 C2C 私聊消息
- 群聊和好友私聊收到戳一戳（SDK `RawMessageType.Nudge`，数值 104）时，聊天区居中显示双方和动作，会话预览与历史记录同步保留。目标是当前机器人时显示“你”。
- 电脑端支持左侧导航、会话列表、聊天和可收起的详情栏。手机端使用底部导航，聊天、详情页可逐级返回。
- 「消息」按会话顺序显示，可以按群聊、私聊和未读筛选。「联系人」按名称排列机器人已有的会话，不读取个人 QQ 好友名单。
- 支持深色主题、表情输入和桌面端快捷选图
- 向已有会话发送普通文本、Raw Markdown、图片、视频、语音和普通文件；普通消息支持文本与一张图片组合发送
- 收到的文本（包括已保存的历史消息）和明确标记为 Markdown 的发送消息在前端渲染标题、粗斜体、列表、引用、代码块、表格、链接和图片；连续的文本和 @ 在同一 Markdown 上下文渲染，保留 @ 名称。普通模式发送的文本保持原样，复制整条消息仍保留源码；不修改 SDK 或历史存储。
- 兼容 QQ 的 `![#宽 #高](url)`、`![说明 #宽px #高px](url)` 图片尺寸和 `<qqbot-at-user id="openid" />`。`mqqapi://aio/inlinecmd?command=...` 菜单显示为按钮，点击只将解码后的命令插入输入框光标位置，不自动发送、不唤起 QQ；输入长度超限时提示。
- Markdown 使用本地依赖 `markdown-it`，无需 CDN；禁用原始 HTML，图片和普通链接仅允许 HTTP/HTTPS（含相对地址），加载失败的图片显示提示。仅上述 QQ 菜单格式作为本地输入操作处理，其他自定义协议不开放。
- 媒体消息支持公网 HTTP/HTTPS 地址或直接选择本地文件；本地上传完成或失败后自动清理临时文件
- 右键消息可撤回 Bot 消息、引用回复或不引用回复；被动回复使用顺序 `msg_seq`
- 引用卡片放在回复气泡内，正文显示在下方。能在本会话历史中精确匹配时，卡片显示原发送者、原消息时间和原文，点击可定位原消息并自动补齐历史。只有快照时，点击“查看引用快照”可在聊天记录弹窗中按原消息、引用回复、当前回复的顺序查看完整内容。两者都没有时，直接提示原消息未保存。
- 接收 `message_type=103` 时由 SDK 解析引用快照；`TMP_...` 或不匹配的引用索引只展示内容，不猜测原消息身份
- 消息右键菜单支持复制选中文字或整条消息正文
- 消息右键菜单及手机“…”菜单支持“查看消息数据”：用弹窗查看已加载历史消息记录的格式化 JSON 并复制；排除查询附带的引用摘要和临时上传状态。消息更新时同步显示，切换账号或会话时关闭；不保存或还原 QQ 原始网关包。
- 视频点击下载时由 Web 服务端流式中转，保留原文件名和后缀；缺少后缀时根据视频格式识别，不缓存完整视频
- 音频与视频共用服务端流式下载；官方 `voice` 附件显示为音频，保留 AMR 原文件名，并在提供 `voice_wav_url` 时单独显示“下载 WAV”，不在本地转码
- 提供官方 WAV 副本的语音支持在线播放、暂停和拖动进度；默认不预加载或自动播放，同一时间只播放一条，切换会话、账号或撤回消息时停止播放并清理请求
- 手机和平板只通过主动点击消息旁的“…”打开操作菜单；长按消息或头像不弹出自定义右键菜单，保留系统文字选择，点击菜单时保留选区
- 右键群成员头像可将 `<qqbot-at-user id="openid" />` 直接填入输入框，并自动切换、锁定为 Markdown；删除标签后自动解除锁定
- 插入有效 @ 后输入区会自动切换并锁定为 Markdown；Markdown 图片可使用 `![#宽 #高](url)` 语法
- 右键群成员头像可按预设或自定义时长禁言，也可解除禁言
- 新收到的群消息优先显示 SDK 提供的群名片，缺失时使用 QQ 昵称或原有占位名称；已保存的历史消息名称保持原样。
- 私聊会话详情支持手动获取、刷新用户昵称、头像和主动消息开关；按 Bot 账号保存资料，后续消息不会覆盖已刷新资料。查询失败保留原资料，且不会逐条消息自动查询。
- 群成员头像菜单和消息“…”菜单支持“移出群聊”，确认后通过 SDK 移除单个成员；保留聊天记录，不提供拉黑。详情见 [用户资料与成员移除](docs/contact-members.md)。
- 结构化渲染文本、图片、QQ 系统表情、@、回复及媒体文件链接
- 合并转发以卡片显示前四条摘要和总条数，点击后在独立窗口查看完整聊天记录，支持嵌套转发、链接、图片预览和音视频附件。SDK 未提供转发中每条消息的头像和时间，头像使用昵称首字，顶部显示整条转发的接收时间。旧记录按页解析，默认展开后才加载图片。
- 合并转发里的引用显示在回复正文上方，支持文字和图片缩略图。引用缺少发送者信息时标为“引用消息”。旧版保存到正文里的引用会在读取时还原，格式无法识别时保留原文。
- 收到的图片、动图和图片形式的表情包默认由浏览器直连 QQ 图床，工作台保留已有本地副本。原链接加载失败时，可从当前会话查找同图的其他下发地址。
- 首次收到群消息时通过 `/v2/groups/{group_openid}/info` 获取并缓存群名称、人数、简介、分类和标签
- 首次收到群消息时缓存机器人群内身份、入群时间、主动消息权限和接收设置，并可在群详情手动刷新
- 已连接的白名单机器人可在群聊的「会话详情 → 群公告」查看入群须知、置顶标记、正文、图片、发布者、发布时间和已读人数。点开后按页查询，刷新返回首页。群公告不会写入聊天记录，关闭弹窗后清空当前页。
- 消息发送者名字旁显示 `BOT`、`管理员`、`群主`徽标；用户角色从新收到的 SDK 事件权限中保存
- 保存多个 Bot 账号并在 Web 中切换；同一时间只连接一个 Bot，每个账号使用独立聊天记录文件
- 机器人设置中提供手动检查更新和一键更新，固定跟踪 GitHub 的 `origin/main`，按顺序执行 `git pull --ff-only origin main` 与 `pnpm install`，再核对内置 SDK
- 连接成功后通过 SDK 的 `bot.getSelfInfo()` 获取[机器人头像](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/users_me.get.html)，按账号缓存头像地址。桌面端、手机端和机器人发出的消息共用该头像。获取失败时沿用缓存，没有可用图片时显示默认图标。
- 使用 `thirdqq.qlogo.cn/qqapp/{appid}/{openid}/100` 显示 C2C 联系人和群消息发送者头像
- 使用 SSE 将新消息实时推送到浏览器
- 聊天记录按会话和日期保存在本地 JSONL，打开会话时从磁盘读取最近 200 条
- Secret 仅保存在服务端，配置读取接口不会返回 Secret

## 环境要求

- Node.js 22.18 或更高版本（使用 Node 原生 TypeScript 类型擦除）
- 服务端可以访问 QQ 官方机器人 API 和网关，扫码时还需访问 `q.qq.com`
- 使用有权管理目标机器人的手机 QQ 扫码，或准备机器人的 AppID 和 App Secret。机器人需要开通相应事件权限。

## 启动

```powershell
pnpm install
pnpm start
```

浏览器打开 <http://127.0.0.1:3210>。所有账号统一使用 QQ 官方接口 `https://api.bot.qq.com`。

### 启动并连接机器人

`pnpm start` 默认只启动工作台。已保存账号后，用下面的命令启动工作台并连接上次选中的机器人。

```powershell
pnpm start --connect
```

直接用 Node.js 启动时执行 `node src/server.ts --connect`。服务开始监听后会自动发起一次连接，无需打开浏览器。未选择账号时可在工作台扫码登录或手动配置。连接失败时工作台仍可访问，点击「连接」即可重试。

### 手动更新与重启

打开「机器人设置」中的「Web 工作台更新」区域，点击「检查更新」可获取 GitHub `origin/main` 的最新状态。确认有更新后点击「一键更新」，服务端会在 Web 项目目录依次执行 `git pull --ff-only origin main` 和 `pnpm install`。Git 拉取失败时会停止后续依赖安装，工作区存在未提交修改时页面会给出提示。更新完成后，点击「重启服务」使新的服务端代码和依赖生效。

也可以单独点击「重启服务」。请先保存草稿和设置。确认后，工作台会断开连接、等待正在处理的消息写入，再启动新的 Web 服务。原来已连接或正在连接的机器人会尝试重连，已断开的保持断开。发起重启的页面会在新服务就绪后自动刷新。如果修改了监听地址或端口，请改用新地址访问。

首次从旧版本升级到支持网页重启的版本时，需要先在终端停止旧服务并重新执行一次 `pnpm start`。日常仍可在原终端按 Ctrl+C 停止工作台。

检查更新要求 `origin` 指向 GitHub 仓库，并且远程存在 `main` 分支。当前本地分支无需单独配置 upstream。工作台没有访问密码，更新和重启接口也应当只暴露给可信设备。

### 登录机器人

1. 点击空白页的「扫码登录」，或点击侧栏的「+」并选择「扫码登录」。
2. 用手机 QQ 扫描二维码，核对要授权的机器人并确认。确认后工作台会保存账号并自动连接。
3. 再次登录同一 AppID 会更新凭据，保留账号名称、ID 和聊天记录。在「机器人设置」中扫码只能更新当前账号。要换成另一个机器人，请从「+」进入。

扫码使用腾讯的 [@tencent-connect/qqbot-connector](https://www.npmjs.com/package/@tencent-connect/qqbot-connector)。二维码在服务端本地生成，仅返回发起请求的页面。扫码得到的 App Secret 不会回传浏览器。等待授权时当前连接保持不变，二维码过期会自动刷新。每次最多等待 5 分钟。确认前关闭弹窗、切回手动填写或发起新扫码都会取消上一次等待。

选择「手动填写」仍可用 AppID 和 App Secret 连接。若扫码后提示账号已保存但连接失败，可以在侧栏点击「连接」重试。

扫码只授权机器人。工作台网页没有访问密码，请限制可访问工作台的设备。通过反向代理访问时，需对 `POST /api/qr-login` 关闭响应缓冲，以便及时显示二维码。

### Kuikly 界面开发

仓库包含编译好的 `public/kuikly.js`。常规部署仍按上面的启动步骤操作，运行时无需 Java 或外部 CDN。

- `kuikly/src/Main.kt` 初始化 H5 渲染器，将浏览器控件挂载到 Kuikly 视图中。
- `Workbench.kt` 管理页面布局和会话行。宽度不超过 760 像素时切换为手机布局，不超过 1100 像素时详情占满页面。
- `Inbox.kt` 和 `Rows.kt` 处理搜索、筛选、联系人、未读计数、头像和消息行。
- `public/app.js` 继续处理 Web API、实时事件、浏览器历史、编辑器、Markdown、媒体和管理对话框。页面控件及样式位于 `public/index.html` 和 `public/styles.css`。

修改 Kotlin 源码时，在 Web 项目根目录执行以下命令。构建已在 JDK 21 环境验证。

```powershell
pnpm --dir kuikly install --frozen-lockfile
pnpm run build:ui
```

构建脚本调用 Kotlin/JS 2.1.21，首次从腾讯 Maven 仓库和 Maven Central 获取 KuiklyUI 2.33.1 及 Kotlin 依赖，校验 SHA-256 后缓存在 `kuikly/.cache/`。将源码和重新生成的 `public/kuikly.js` 一起提交。第三方许可证见 [kuikly-licenses.txt](public/kuikly-licenses.txt)。

### 开发和测试

开发模式：

```powershell
pnpm dev
```

引用折叠和定位测试：

```powershell
pnpm test
```

连接生命周期和消息错误边界的独立回归测试：

```powershell
node --test tests/bot-lifecycle.test.ts
```

这些测试使用 fake Bot 执行服务端实际处理函数和信号监听器，不启动工作台或读取真实账号数据。
群聊和私聊消息处理失败时，仅记录账号 ID、消息 ID、事件类型和错误，不改变连接状态。
启动失败会清理实例；被取消的旧连接不能覆盖新的状态。停止失败会显示错误并保留实例供再次清理，
清理成功前不会创建替代连接。收到退出信号后，服务停止接受新操作、关闭 SSE 并等待已开始的清理与消息任务；
清理失败会记录错误并以非零状态退出。宿主不新增捕获全进程异常后继续运行的处理器。

浏览器回归测试需要 Playwright 和 Chromium 或 Windows 上的 Edge。可通过 `PLAYWRIGHT_MODULE` 指定 Playwright 模块入口。脚本使用隔离测试数据，不连接 QQ，截图保存在 `data/test-results/` 下。

```powershell
node tests/kuikly.browser.mjs
# 安装了 Playwright WebKit 时，可另测 WebKit
node tests/kuikly.browser.mjs --webkit
node tests/member-management.browser.mjs
node tests/restart.browser.mjs
node tests/message-reference.browser.mjs
```

SDK 引用解析测试在 SDK 源目录执行 `node --test scripts/reference.test.cjs`，先运行
`pnpm run build`。修改 SDK 后，将构建完成的 `lib/` 同步到 Web 的本地依赖构建目录，
并刷新已安装的 SDK 构建产物。
直接引用和嵌套引用中的图片会显示缩略图，在聊天记录弹窗中点击原图可放大。
旧记录保留了引用原文时，Web 读取时会用 SDK 重新解析。对于缺失图片的空快照，
仅当同页连续三条消息在一分钟内、后两条发送者相同、快照正文和原图文件标识均匹配时，
才为中间一条补显示图片。此操作不修改历史记录，也不建立消息 ID 关联。

## 内置 SDK

SDK 的唯一源码维护入口为仓库外层的 `sdk/qq-official-bot`。Web 通过
`file:./packages/qq-official-bot` 使用同步后的 `lib/` 构建产物；该依赖目录中保留的
`src/` 是历史快照，不作为 SDK 修改或重新构建的入口。SDK 修改后必须在源码目录
执行 `pnpm run build`，再同步产物并刷新已安装依赖。上游仓库及同步说明见该目录下的 `README.md`。
内置 SDK 的版本号可能保持不变，单独执行 `pnpm install` 有时会保留旧副本。
一键更新、`pnpm start` 和 `pnpm dev` 会核对已安装的 SDK 与内置构建产物的 JavaScript 文件及类型声明。
发现差异时会执行 `pnpm update qq-official-bot --save=false --offline` 并再次核对。
若启动时报 `Named export 'parseForwardMessage' not found`，先检查
`packages/qq-official-bot/lib/message/index.js` 是否导出了 `parseForwardMessage`。
若缺少导出，须先从 SDK 源码仓库构建并同步完整产物，重新安装相同的包无法补回接口。
若内置产物完整但离线刷新失败，请在 Web 项目目录执行 `pnpm update qq-official-bot --save=false` 后重启。

新消息按 SDK 的消息段顺序展示。转发外层附件已在消息段中，不会重复显示。
工作台将接收消息的网关类型保存为 `rawMessageType`，网关未提供类型时保存为 `null`。读取历史记录时，
只对缺少该字段的旧纯文本记录尝试恢复转发，对旧引用快照尝试补全嵌套图片。
正文标签生成的图片由 SDK 标为 `imageSource: 'inline'`，不参与服务端图片缓存或下载凭证更新。

群公告查询使用 `bot.getGroupAnnouncements`。如果拉取更新后已安装的 SDK 缺少此方法，可在 Web 目录执行 `pnpm update qq-official-bot --save=false` 刷新本地依赖，再重启工作台。

Web 接口为 `GET /api/conversations/{conversationId}/announcements`。查询参数 `accountId` 必须是当前连接的账号 ID，`limit` 默认为 10，范围为 1 到 50。首页省略 `cursor`，后续页传入上一页返回的 `nextCursor`，使用 URL 编码保留特殊字符。响应包含 `announcements` 数组和 `nextCursor`，空游标表示末页。入群须知的类型为 `instruction`，仅出现在首页，普通公告为 `announcement`。

在 `server.config.json` 中配置监听地址和图片获取方式。

```json
{
  "host": "127.0.0.1",
  "port": 3210,
  "imageDelivery": "direct",
  "saveOutgoingImages": true
}
```

修改配置后运行 `pnpm start` 即可生效。也可以临时使用环境变量覆盖配置文件：

```powershell
$env:WEB_QQ_HOST = '127.0.0.1'
$env:WEB_QQ_PORT = '3210'
$env:WEB_QQ_IMAGE_DELIVERY = 'direct'
pnpm start
```

## 图片直连和失效回退

完整配置、链接选择顺序与测试方法见[图片直连与 rkey 更新](docs/image-delivery.md)。

- 默认 `direct`。收消息和翻页时服务端均不下载图片。普通消息和合并转发保留原始 URL 以及 SDK 提供的可选尺寸、文件标识和内容摘要。旧记录仍优先读取已有本地副本。直连需要浏览器能访问图片来源，浏览器自身可能缓存图片，远端文件无法保证长期可用。
- `saveOutgoingImages` 默认为 `true`，成功发送本地 PNG/JPG/JPEG 后保留副本。若希望收发图片均不新增持久文件，可保持 `direct` 并将该选项设为 `false`。发送时仍会临时写入文件，完成或失败后清理。工作台只保存附件名称和未留副本的标记，无法再次预览本地上传的图片。通过 URL 发送的图片保留原始链接。
- 设为 `cache` 并重启可恢复接收图片缓存。工作台下载 JPEG、PNG、GIF 和 WebP，单文件上限 10 MiB，超时 15 秒。每条合并转发每批最多缓存 20 张图片。缓存失败时仍可查看远程地址。
- 原地址加载失败后，浏览器调用 `GET /api/conversations/{conversationId}/messages/{messageId}/images/{index}/alternatives?accountId=…`。图片序号从 0 起，按附件再子节点的顺序遍历合并转发，缺少链接的图片也占一位。只接受当前账号的消息位置。缺少参数返回 400，账号已切换返回 409，消息不存在、已撤回或索引越界返回 404。
- 成功响应的 `alternatives` 最多包含两个候选。优先返回最新凭证生成的地址（`live`），其次是同文件地址（`file`）和 SHA-1、大小相同的副本（`content`）。后两类只查同账号、同会话、同媒体业务和规格的历史记录。仅本会话的来源返回 `sourceMessageId`。
- SDK 从普通图片和引用附件维护最新的 `rkey`。每个 Bot 的群聊共用一份，好友私聊共用另一份。转发和内联文本不提供实时凭证。加载历史图片时优先替换原链接的凭证，失败时回退原地址。临时地址仅用于展示，保留原始记录。重启后等待新图片更新凭证。请妥善保管包含下载凭证的 URL。

## 数据与安全

- 多账号配置保存在 `data/accounts.json`。每个账号的会话摘要保存在 `data/bots/{accountId}/conversations.json`，消息保存在 `data/bots/{accountId}/messages/{groups|users}/id_{targetId}/YYYY-MM-DD.jsonl`，日期按北京时间划分。
- 启动和切换 Bot 时不读取消息正文。分页、引用、撤回和媒体查询按需访问磁盘。服务端保留当前 Bot 最近收到的最多 99 条去重标识。标识未命中时仍会检查同一会话内的磁盘记录。首次查询图片候选时按日读取该会话历史并建立内存索引，最多保留 8 个会话。切换账号时清空去重标识和图片索引。
- 读取聊天记录时，单行 JSON 损坏不会阻断整段历史。服务端会跳过异常行，在日志中用 `[History]` 标明文件和行号，单次运行最多提示 100 处。撤回、批量更新其他消息时仍保留异常行的原始字节。若要恢复缺失内容，请先备份原文件，再从完好的备份中核对对应记录。
- 图片保存在 `data/bots/{accountId}/media/`。启用 `cache` 后，新收到的图片缓存以 `cache-` 开头，每个 Bot 上限 1 GiB，超限先淘汰最旧的接收缓存。旧版文件和发送副本不计入这一限额，也不参与自动淘汰。
- 加载历史消息时，服务端检查该页引用的本地图片和表情。缺少缓存的图片优先使用原链接，缺少表情文件时显示文字。
- 视频和音频通过服务端流式下载，不保存到本地。下载连接或连续无数据超时为 30 秒，单文件最大 200 MB，仅接受公网 HTTPS 地址。普通文件仍使用原链接。
- 音频消息分别保存原文件的 `url` 与可选 WAV 副本的 `wavUrl`。旧记录若没有保存 WAV 地址，无法根据 AMR URL 恢复；不会把原文件改后缀冒充 WAV。在线播放使用官方 WAV 副本，共用下载模块的安全校验和流式传输；进度区间与接口说明见 [音频下载与播放接口](docs/audio-media.md)。
- 合并聊天记录当前只支持接收。
- QQ 系统表情事件只包含表情 ID 和说明文字，Web 端使用内置 APNG/PNG 图片显示，遇到未知 ID 或资源加载失败时回退为文字说明。图片形式的表情包按普通图片处理。
- 启动时会自动清理旧账号中已停用的环境选项，保留账号 ID、凭据和当前选择。尚未设置 Bot 账号时，服务端会尝试从旧版 `data/config.json` 导入 AppID 和 App Secret。
- 从账号列表删除 Bot 时只移除配置入口，不删除对应的聊天记录文件。
- `data/` 已被 `.gitignore` 排除。
- 未配置监听地址时默认使用 `127.0.0.1`。请检查 `server.config.json` 和 `WEB_QQ_HOST`，`0.0.0.0` 会监听所有 IPv4 网络接口。请勿将工作台直接暴露到公网。
- 官方协议不会提供个人 QQ 的好友列表或既往聊天历史。会话只会在机器人收到消息后建立。
- 当前仅订阅 `GROUP_AND_C2C_EVENT`，不申请频道、子频道或频道私信权限。
- 主动消息、频率和消息类型由 QQ 官方机器人权限与平台规则决定。
- Web 发送图片支持 PNG/JPG/JPEG（软限制 20 MB），视频支持 MP4（软限制 30 MB），语音支持 SILK、MP3、WAV、OGG（软限制 20 MB）。语音可以从本地选择、拖入或通过公网 URL 发送，无需转码。普通文件软限制 200 MB，所有类型硬限制均为 200 MB。本地文件超过软限制时 Web 端会提示确认，超过硬限制则拒绝上传。本地图片的 .jpeg 后缀（不区分大小写）在上传时自动改为 .jpg，原文件和图片内容不变。对于 .jpeg 链接，工作台从公网 HTTPS 原地址读取图片，临时保存为 .jpg 后发送，聊天记录保留原链接。其他公网 URL 的文件大小由 QQ 平台在拉取时校验。成功发送的本地图片按 `saveOutgoingImages` 设置处理，文件、视频和语音发送后仍会清理。
- Bot 可撤回自己发送的消息；在群内拥有群主或管理员身份时，也可撤回普通群成员消息。群成员消息使用事件 `d.id` 调用撤回接口，不能撤回群主或管理员消息。
- 群成员禁言需要机器人拥有群管理员权限。

## 表情资源致谢

QQ 系统表情图片及 ID 映射来自 Koishi 团队维护的 [QFace](https://github.com/koishijs/QFace) 项目。本项目收录 APNG/PNG 表情资源；QFace 源代码采用 MIT License，表情资源版权归腾讯公司所有，仅供学习交流使用。
