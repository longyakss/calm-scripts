# calm-scripts

Calm 浏览器的用户脚本分发站。脚本放在这里通过 GitHub Pages 分发，**更新脚本不需要更新 APK**。

- 页面：<https://longyakss.github.io/calm-scripts/>
- 清单：<https://longyakss.github.io/calm-scripts/scripts.json>
- 镜像（jsDelivr）：<https://cdn.jsdelivr.net/gh/longyakss/calm-scripts@main/scripts.json>

纯静态、零构建：推送 `main` 后 Pages 自动更新，没有中间编译步骤。

## 文件结构

```
index.html              首页，读取 scripts.json 动态渲染脚本列表
scripts.json            更新清单（唯一的数据源，Calm app 和首页都读它）
scripts/                脚本本体（*.user.js，带标准 UserScript 元数据头）
config.json             应用级远程配置（镜像 / RSSHub 实例 / 功能开关），见下文
.nojekyll               跳过 Jekyll 处理，部署更快、路径不受限
```

## 清单字段（scripts.json）

| 字段 | 说明 |
|---|---|
| `schema` | 清单结构版本，以后字段变更时 app 靠它判断兼容性 |
| `scripts[].id` | 脚本唯一标识（app 侧用，不要改已有 id） |
| `scripts[].version` | 当前版本号，**必须与脚本内 `@version` 一致** |
| `scripts[].file` | 相对路径，首页的「安装脚本」按钮指向它 |
| `scripts[].sha256` | 可选但推荐，app 下载后校验完整性 |
| `scripts[].url` / `mirrors` | 主地址（Pages）与备用地址（jsDelivr / raw），app 侧按顺序回退 |
| `scripts[].changelog` | 展示用更新日志 |

## 应用级远程配置（config.json）

Calm 启动时拉取根目录的 `config.json`，把「镜像 / RSSHub 实例 / 广告订阅源 / 功能开关」
从写死在 APK 里变成可远程更新——站点改版或实例挂掉时**不用发版**。
地址：<https://longyakss.github.io/calm-scripts/config.json>

| 字段 | 说明 |
|---|---|
| `githubMirrors[]` | GitHub 加速镜像，app 取**第一个**非空项 |
| `rsshubInstances[]` | RSSHub 公共实例，排前的优先用；app 内置实例仍作兜底 |
| `adblockSources[]` | 广告规则订阅源 |
| `featureFlags` | 功能开关，目前 `youtubeDownload` / `bilibiliDownload`，**缺省即开启**，设为 `false` 才关闭 |

app 侧的取值顺序：上次拉到的缓存 → 内置默认。单个字段缺失或类型写错只回退该字段的默认值，
不影响其它字段；整个文件不是合法 JSON 时三级地址全部跳过、沿用旧值（不弹错误）。
改完 commit + push 即生效，app 下次启动刷新。

## 新增一个脚本

1. 复制 `scripts/example.user.js` 为 `scripts/你的脚本.user.js`，改元数据头
   （`@name`、`@version`、`@description`、`@match`，以及指向新文件名的
   `@updateURL` / `@downloadURL`）。
2. 在 `scripts.json` 的 `scripts` 数组里加一条记录（新 `id`、版本、sha256 等）。
3. commit + push，一分钟后页面上就会出现。

## 更新一个脚本

1. 改 `scripts/xxx.user.js`，**同时把 `@version` 加一位**。
2. 同步改 `scripts.json` 里对应条目的 `version`、`sha256`、`changelog`、`updatedAt`。
3. commit + push，然后清一下 jsDelivr 镜像缓存：

   ```sh
   curl -X POST "https://purge.jsdelivr.net/gh/longyakss/calm-scripts@main/scripts/xxx.user.js"
   curl -X POST "https://purge.jsdelivr.net/gh/longyakss/calm-scripts@main/scripts.json"
   ```

计算 sha256：`sha256sum scripts/xxx.user.js | cut -d' ' -f1`

## app 侧消费约定（给以后的 Calm 脚本管理器）

- 定期 `GET scripts.json`（加 `?t=时间戳` 防缓存），对比本地缓存里的 `version`。
- 有新版本时按 `url` → `mirrors[]` 顺序下载，校验 `sha256`，落盘后生效。
- 主站（github.io）缓存 10 分钟；jsDelivr 对 `@main` 分支 URL 缓存最长 12 小时，
  发版后用上面的 purge 命令立即可见；也可给仓库打 tag 用 `@v1.0.0` 永久不变地址。

## 客户端脚本安装（标准用户脚本管理器）

脚本带标准元数据头，Via、X 浏览器、Tampermonkey 等直接打开
`https://longyakss.github.io/calm-scripts/scripts/xxx.user.js` 即可安装，
管理器会按 `@updateURL` 自动检查更新。
