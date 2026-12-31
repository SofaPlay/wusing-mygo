# WuSing 波点音乐歌源

`wusing-mygo` 为吾唱 KTV 接入波点音乐，提供电视直装插件和吾唱曲库的服务端适配器。支持搜索歌曲和歌手、浏览平台榜单、匹配原唱与伴奏、显示同步歌词。音频播放取决于当前游客或登录账号的权益，关联 MV 取决于酷我公开播放器的游客授权。

## 功能

- 搜索歌曲、查看同名歌曲的不同版本，以及浏览波点音乐榜单。榜单保留原始名次和重复条目。
- 输入歌手名搜索歌手卡片，选中后按歌手 ID 查看作品。歌手卡片仅通过关键词搜索提供。
- 原唱与伴奏分别获取播放地址和歌词。上游提供逐字时间轴时优先使用逐字歌词，否则使用逐行歌词。
- 支持游客使用和波点音乐 App 扫码登录。电视直装插件与吾唱曲库分别管理登录会话。

## 电视直装

下载 [电视直装包](./dist/direct/wusing-mygo.ktvsp)（[SHA-256 校验文件](./dist/direct/wusing-mygo.ktvsp.sha256)），安装到支持歌源 SDK 12 的吾唱电视宿主。安装时宿主须信任插件签名对应的发布者。打开吾唱设置的歌源列表，启用「波点音乐」。插件由电视直接访问上游服务。

需要登录时，打开「波点音乐账号」，用波点音乐 App 扫描二维码并确认。电视会自动检查扫码结果，按返回可取消扫码。登录会话保存在电视本机。

## 吾唱曲库接入

服务端适配器需要 Node.js 24.12.0 或更新版本。在项目根目录运行以下命令。

```sh
npm ci
npm start
```

默认监听 `http://127.0.0.1:18742`。在吾唱服务端配置 `WUSING_MYGO_URL`，或在歌源管理页填写适配器地址，然后启用该歌源。电视通过「吾唱曲库」使用这条接入路径。访问适配器的 `GET /health` 可检查服务是否可用，响应中的 `sourceId` 为 `org.wusing.mygo`。

| 适配器环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `18742` | 监听端口 |
| `WUSING_STATE_FILE` | `data/sessions.sqlite` | 会话数据库路径，相对路径以进程工作目录为基准 |

### 适配接口

向 `POST /v1/call` 发送包含 `method` 和 `input` 的 JSON 对象。首次调用 `session` 时在 `input` 中传入 `deviceId` 和 `accessPath`。后续请求在 `Authorization: Bearer <handle>` 请求头中使用返回的会话句柄。波点设备标识和账号凭据由适配器管理。

| 用途 | 方法 | 调用约定 |
| --- | --- | --- |
| 歌曲与版本 | `search`、`versions` | 使用游标分页 |
| 歌手搜索与作品 | `singers`、`singerSongs` | 搜索时传 `query`、`purpose: "searchCards"`、`offset` 和 `limit`，返回 `{singers,total}`。打开作品列表时传 `singerId` |
| 榜单与榜内歌曲 | `charts`、`chartSongs` | 使用游标分页。榜单勾选按 `visibilityId` 保存，榜内条目按原榜顺序返回 `rank` |
| 播放与歌词 | `trackDetails`、`lyrics`、`prepare` | 详情返回曲目信息，歌词支持分页，点播时通过 `prepare` 获取媒体候选 |
| 登录与退出 | `sessionStatus`、`loginChannels`、`loginStart`、`loginPoll`、`logout` | 用 `channelId: "bodian"` 发起扫码，获取二维码、过期时间和 `requestId`。轮询时传 `requestId`，读取返回的 `state`。确认登录或退出后使用返回的新句柄 |

- 音频公开 ID 为 `bodian:audio:<RID>`，`trackId` 为 `audio:<RID>`。MV 公开 ID 为 `bodian:mv:<VID>`，`trackId` 为 `mv:<VID>:<RID>`。点播指定媒体时原样传回 `trackId`。
- 歌曲搜索、版本、榜内歌曲和详情通过 `relatedMvs` 返回关联 MV，同一录音下按 VID 去重并保留上游顺序。点播时核对录音关联、公开播放权益、视频时长及 CDN 媒体响应。公开播放允许且 `feeType=0` 时可返回 MP4 候选。媒体候选的 `offline` 为 `false`。
- 请求失败时返回 HTTP 状态与 `{message,providerCode?}`，适用时返回 `Retry-After`。原唱、伴奏和 MV 会分别报告试听限制、权益不足或取址失败等原因。

## 本地开发

克隆仓库后，使用 Node.js 24.12.0 或更新版本安装依赖、运行测试和构建直装包。

```sh
git clone https://github.com/SofaPlay/wusing-mygo.git
cd wusing-mygo
npm ci
npm test
npm run build
```

默认输出 `dist/direct/wusing-mygo.ktvsp` 和对应的 `.sha256` 文件。构建默认读取 `.qa/publisher.pem`，也可通过 `WUSING_SIGNING_KEY` 指定签名私钥文件路径。

- 电视直装脚本和插件清单位于 [plugin/](plugin/)。
- 适配器 HTTP 入口见 [server.cjs](server.cjs)。会话管理和上游接口实现在 [lib/](lib/)。
- 插件和适配器测试位于 [test/](test/)。上游联调脚本及历史结果见 [QA.md](QA.md)。

## 插件市场发布

市场资料位于 [market.json](market.json) 和 [market/](market/)，可用 `npm run market:validate` 校验。GitHub Actions 根据正式标签 `vX.Y.Z` 或公开测试标签 `vX.Y.Z-beta.N` 发布，并使用 Release 中的同一份签名安装包上传市场。自动签包需要 `PLUGIN_SIGNING_KEY`，市场上传使用 `WUSING_SERVER_URL` 和 `WUSING_SERVER_TOKEN`。

在 Actions 中选择 `publish` 并填入已有标签可补发，选择 `metadata` 可单独更新市场资料。也可在本地执行 `npm run market:publish -- --version X.Y.Z --dir <安装包目录>`。 [发布工作流](.github/workflows/plugin.yml)

## 上游参考

波点请求字段和逐行歌词解析参考 [mygo-music-bodian 0.3.3](https://github.com/amqsy/mygo-music-bodian/tree/c2b0c3aee00ee5dfc4e6253b628e9e784c504d1b)，参考代码许可见 [LICENSE-REFERENCE](LICENSE-REFERENCE)。
