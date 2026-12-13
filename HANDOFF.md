# Red Garden / Reeden Library —— 交接说明

> 给接手维护的 AI 或人。所有结论来自当前仓库（main `d72d21b`）实际代码与线上核对，不含任何密钥值。
> 最后更新：2026-12-13

## 1. 这是什么

Reeden 阅读器的「主题 / 字体 / 收藏」私有共享库：浏览器端读包、压缩、预览、上传，Cloudflare Pages + Worker + R2 存文件与索引，原包另备份到百度网盘。同一份前端跑三个地方：

| 目标 | 地址 | 说明 |
| --- | --- | --- |
| Cloudflare Pages（生产前端 + API） | `https://red-garden-sync.pages.dev` | Direct Upload，项目 `red-garden-sync`，分支 `main`，R2 桶 `redsave` |
| GitHub Pages（APK 用） | `https://aookshizuo-eng.github.io/reeden-library/` | 推 `main` 后 Actions 发布，APK 优先加载线上、断网回退内置 `dist/` |
| Android APK | Actions artifact `red-garden-android-debug` | `android/` 目录，Gradle 8.11 / JDK 17 / SDK 35 |

两条前端发布链必须同步：UI 改动推 `main` 即可（Actions 会重建 GitHub Pages，并顺带产出新的 APK artifact），Cloudflare 侧要单独 `pages deploy`。不需要手动重装 APK。

原包备份默认走**百度网盘**（`backupProvider()` 返回 `baidu`）；123 云盘链路保留兼容但不再是默认。

## 2. 代码地图

| 路径 | 行数 | 职责 |
| --- | --- | --- |
| `site/app.js` | 8497 | 全部设备端逻辑：导入、压缩、私有 RED、字体样张、预览、上传、备份流水线、设置、分类、批量操作 |
| `site/free_codec.js` | 981 | RED/ZIP 解析、图片解码与 WebP 编码、私有包预览抽取、九宫格识别 |
| `site/free_codec_worker.js` | 85 | 上面那份 codec 的 Web Worker 入口（解码/编码不占 UI 线程） |
| `site/shell.jsx` | 308 | React 布局与静态骨架（三个库、设置页、导入页） |
| `site/ui.jsx` | 73 | 分页、密度、筛选等共享组件 |
| `site/styles.css` / `ui.css` | — | 暖纸主题样式；`≤680px` 隐藏侧栏、底部 5 tab |
| `pages/worker-api.js` | 2466 | 全部 API：对象读写、索引、ZIP 流式下载、私有 RED 目录/重封、任务、百度/123 备份 |
| `pages/_worker.js` | 20 | Pages 入口：`/api/*`、`/healthz` 交给 API，并把 `env.R2_ASSETS` 映射成 `env.ASSETS` |
| `pages/wrangler.toml` | — | Pages 项目配置（`pages_build_output_dir=../dist-pages`，桶 `redsave`，绑定名 `R2_ASSETS`） |
| `worker/worker.js` | 11 | 独立 Worker 复用同一份 `pages/worker-api.js`（避免接口分叉） |
| `scripts/*.mjs` | — | 构建同步、产物校验、49 个回归脚本 |
| `android/` | — | WebView 壳 + 原生文件桥（`RedGardenNative`） |
| `cloudflare-pages/` | — | **历史遗留副本**，当前链路不用；不要在里面改代码 |

构建：`vite.config.mjs` 用 `staticFiles` 白名单把 `site/` 下非模块文件原样拷进产物；React 入口是 `site/main.jsx`。

## 3. 发布流程（照抄即可）

```bash
# 0) 依赖
npm ci

# 1) 构建 Cloudflare 产物（= vite build → dist-pages + 拷 _worker.js/worker-api.js）
node scripts/sync-pages.mjs

# 2) 静态校验（产物与源一致、无 CRLF、所有回归标记都在）
node scripts/verify-pages.mjs --cloudflare

# 3) 服务端回归
node worker/test-worker.mjs
node worker/test-private-repack.mjs

# 4) 部署（必须先清代理变量，否则报 UND_ERR_SOCKET / DNS 失败）
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy \
    -u ALL_PROXY -u all_proxy -u NO_PROXY -u no_proxy \
    npx --yes wrangler@4 pages deploy dist-pages --project-name=red-garden-sync --branch=main

# 5) 线上核对（app.js / worker-api.js 必须与本地逐字节一致）
node scripts/verify-pages.mjs --url=https://red-garden-sync.pages.dev --require-current

# 6) 推 GitHub（会触发 Pages + APK 两条 Actions）
git push origin main
# 偶发 schannel/502：git -c http.sslBackend=openssl -c http.version=HTTP/1.1 push origin main
```

`--url` 模式在私有库下会报一条 `/api/library` HTTP 401，**这是预期**（库需要访问口令），不是回归。
本地 `node scripts/verify-pages.mjs`（不带参数）比的是 `dist/`，所以改完要先 `npm run build` 才不报「site/app.js 与 dist/app.js 不一致」。

## 4. 环境与密钥（只写名字和位置，值不进仓库）

Cloudflare Pages 项目 `red-garden-sync` → Settings → Variables and Secrets：

| 名称 | 作用 |
| --- | --- |
| `SYNC_WRITE_TOKEN` | 写接口口令（`Authorization: Bearer …`），前端存在 localStorage |
| `REEDEN_PRIVATE_FORMAT_KEY_B64` | 32 字节 AES-GCM 私有 RED 格式密钥（base64），Worker 用它解/重封加密清单 |
| `BAIDU_APP_KEY` / `BAIDU_SECRET_KEY` | 百度网盘 OAuth 应用凭据（原应用，回退用） |
| `BAIDU_UPLOAD_APP_KEY` / `BAIDU_UPLOAD_APP_SECRET` | 百度上传用的公开 OOB 客户端参数 |
| `BAIDU_APP_NAME` | 百度应用目录名（当前 `reeden主题存储`） |
| `PRIVATE_LIBRARY` / `ALLOW_PUBLIC_WRITES` | 私有库开关 / 是否允许匿名写 |
| `ALLOWED_ORIGINS` / `MAX_UPLOAD_BYTES` | 允许来源白名单（写操作必须精确匹配）/ 单文件上限（默认 96 MB） |

改 secret 之后**必须重新 `pages deploy`** 才生效。百度 OAuth 令牌存在 R2 `system/baidu-backup-oauth.json`（30 天自动刷新），目录信息在 `system/baidu-backup-app.json`。

## 5. 数据模型（R2 桶 `redsave`）

对象键：`<kind>/<名字>.<ext>`，`kind ∈ {originals, compressed, fonts, previews, records, assets, staging}`。同内容寻址，同一 `id` 可有多版本；列表按 `kind:id` 取最新。同名不同内容追加 `-2/-3`。写入时摘要放在 `X-Content-SHA256` 头与对象 metadata（老对象曾把 sha 写在路径里 `~<sha>`，仍兼容）。label 会去掉 `~`、`/`、`\`、`..`。

系统文件：

| 键 | 内容 |
| --- | --- |
| `system/library-v1.json` | 整库索引：`records[]`（theme/font/asset）+ `garbage[]`；读-改-写用 ETag 乐观锁 + 退避抖动，冲突回 409 |
| `system/baidu-index-v1.json` | 百度备份目录清单（`{version,dirs:{dir:{refreshed_at,truncated,files:{name:{size,fs_id,at,sha}}}}}`），24h 新鲜 / 3d 可信 / 2 万条 / 1.2 MB 上限 |
| `system/baidu-backup-oauth.json` | 百度令牌 |
| `system/device-config-v1.json` | 设备/连接配置 |
| `system/cleanup-<id>.json` | 清理核对清单（一次性） |
| `jobs/<id>.json` | 后台任务（PATCH 只允许白名单字段，需 `keepalive:true`） |

记录（theme）关键字段：`id`、`sha256`、`original_sha256`、`original_size`、`compressed_size`、`compression_supported`、`container_format`、`status`（`browser_compressed` / `browser_original` / `private_preserved`）、`categories` / `auto_categories`、`compressed_url` / `library_url`、`original_url`、`preview_light_url` / `preview_details`、`sync_status.library`、`original_storage`（`r2` 或 `baidu`）、`original_md5`、`original_baidu`。收藏（asset）用 `object_url` / `url` / `red_category` / `asset_type`。

## 6. API 路由

| 路由 | 说明 |
| --- | --- |
| `GET /healthz` | 探活 |
| `GET/POST/PATCH/DELETE /api/{themes,fonts,assets}` | 记录 CRUD |
| `GET/PUT /api/objects/<kind>/<name>` | 对象读写（`?download=1` 才有 Content-Disposition）；大对象走流式 |
| `GET /api/library` | 整库索引（ETag / 304） |
| `POST /api/library/batch-patch` | 批量改名/分类/标签（过期修改 409） |
| `GET /api/storage` | 用量与对象统计 |
| `GET /api/download` | 流式 Stored ZIP（带 `manifest.json`，缺对象写 `__errors.json`） |
| `POST /api/private/directory` | 解密私有 RED 清单，返回 entries |
| `POST /api/private/seal` | 只重封文件头（哈希/长度/扩展名/config 改写） |
| `POST /api/private/preview` | 高亮规则摘要（关键字+配色） |
| `POST /api/private/repack` | 旧整包重封（旧 Worker 回退用） |
| `GET/POST/PATCH/DELETE /api/jobs/<id>` | 后台任务 |
| `/api/backup/123/*` | 123 云盘登录/校验/列表/结果（**保留兼容**，默认不再用） |
| `/api/backup/baidu/{begin,part,finish}` 等 | 百度分片上传（4 MB 分片，双段直传） |
| `POST /api/session` | 会话/口令校验 |

## 7. 必须保住的不变量

**前端**
- `≤680px` 隐藏 `.sidebar` / `#mobileMenu`，底部 5 tab；主题网格双列，密度 key `reeden-theme-density-v2`。
- 批量按钮永远不 `disabled`，用 `aria-disabled` + `.is-blocked` + 提示。
- 分页 `THEME_PAGE_SIZE = 24`；刷新免重存靠 `storageReady` / `whenStorageReady()` + localStorage 快照（TTL 30 分钟）；写入后 `invalidateBrowserLibraryRecords()`。
- 字体预览：**绝不能把老记录的 `preview_url` 当预览显示**（那些是旧版单行「Aa 中文 你好 123」JPG）。只有 `preview_kind === "specimen-v2"` 或本机缓存命中才输出 `<img>`，其余先渲染简繁五行实时样张，`upgradeLegacyFontPreview()` 画好 700×300 JPG 后先写 `FONT_SPECIMEN_CACHE_KEY`（≤24 张）再尽力 PATCH 写回。
- 上传并发：`UPLOAD_SLOTS = 4`，≥ `HEAVY_UPLOAD_BYTES`（8 MB）走 `withHeavyUploadSlot` 单路；`TRANSIENT_UPLOAD_STATUS`(408/425/429/5xx) + `looksLikeHtml()` 自动重试 2 次，错误文案不贴 HTML。
- 入库后的改名/作者用 PATCH；自动分类同时写 `categories` 与 `auto_categories`，删 tag 要同步清两者。
- 删 HTML 按钮要同步清引用（否则全库不渲染）。

**压缩与寻址（三处必须一致：`site/free_codec.js`、`mapPrivateRefsClient`、Worker `mapPrivateRefs`）**
- `encode()` 必须无条件用可用编码器（`OffscreenCanvas.convertToBlob` 或 `canvas.toBlob`），不能写成 `convertToBlob && type === mime`。
- Reeden 按路径寻址：`.img` 是固定槽位（`theme_bg.img` / `card_bg.img` / `bg.img` / `000.img`），**压缩绝不能改名**；轮播 manifest 的相对 `"file"` 必须同步改名。
- 九宫格/APNG/动画 WebP 按字节特征跳过（切片坐标绑原图，重编码会失效）。
- 日夜归属从 `theme.json` 的 UUID 绑定与 MD5 判断，`themeModeIndex()` 整套只取一套（light 优先）。
- 私有 RED：浏览器只发 4–5 KB「头+加密清单」，图片字节不出设备；大配置（>512 KB）以 `mapped:true + sha256 + length` 提交，Worker 只登记不解析（免费版 10 ms CPU）。

**服务端**
- 免费版 Worker：**不要**在主请求里 `JSON.parse` MB 级 JSON（10 ms CPU 会 1102）；大 JSON 一律走 `mapped`。
- 大对象写 R2 必须 `new FixedLengthStream(size)`（R2 拒收长度未知的流，报 `Provided readable stream must have a known length`）；pump 逐块搬运，失败路径不 `await` abort/cancel（会死锁），冲突时 `abortSignal` 唤醒退出。
- 清单接口顺序：**先认公开头，再判长度**。不认识的私有变体回 422（前端保留原包），长度超限才回 413。
- 百度 `xpan/file` 写接口（create/precreate/filemanager）**只从 URL 查询串读 `access_token`**，放表单体会回 `error_code 3 Unsupported open api`（不是权限问题）；删除用 `method=filemanager&opera=delete`。上传必须经 Worker 中转（百度不支持跨域）。
- 123 控制面与登录**必须浏览器直连**（`login.123pan.com/api/user/sign_in`、`user.123pan.cn/api/user/qr-code/*`、`www.123pan.cn/b/api/*`）；Worker 出口会被判「海外登录」弹验证码。`login.123pan.cn` 不存在。
- 备份查重按 **sha256 内容**比对，不只看名字；同名不同内容改名 `名字-<MD5前8>.red` 另存（`rtype=2` 不覆盖）。
- 原包备份与 R2 入库是**并行流水线**：每条主题 R2 完成即开传百度，整批耗时 ≈ max(R2, 百度)。
- 入库时已在内存的原包字节（`backupByteStash`）直接复用，不要为了备份再从 R2 拉一遍。

## 8. 已知限制 / 未解决

1. **私有 RED 新变体只能原样入库**：公开头不认识（如 `payloadType` / `assetMode` 不符）的封装，Worker 不重封、浏览器无密钥，压缩与预览都做不到。现在的行为是「保留原包 + 收藏/下载可用」并明说原因（见 `d72d21b`）。要支持必须先拿到该变体的封装规范或样本。
2. **加密目录 > 1 MB** 的主题：`/api/private/directory` 回 413，前端降级为保留原包。这是免费版 CPU 的取舍，不是 bug。
3. **百度上传仍需 Worker 中转**，受 Worker 出口带宽与 30 s 上限约束；超大原包靠 4 MB 分片双段直传压时间。
4. `PRIVATE_PREVIEW_LIMIT = 8`：高亮预览只抽前 8 条规则，多的不显示。
5. `cloudflare-pages/` 与 `work/` 是历史目录，代码可能过期，别当基线。

## 9. 回归脚本怎么挑

- 每次必跑：`node worker/test-worker.mjs`、`node worker/test-private-repack.mjs`、`node scripts/verify-pages.mjs --cloudflare`。
- 动了私有 RED：`node scripts/test-private-variants.mjs`、`test-private-unsupported-variant.mjs`、`test-highlight-preview.mjs`、`test-red-parts.mjs`。
- 动了压缩：`node scripts/test-compress-references.mjs`。
- 动了备份：`test-baidu-backup*`、`test-baidu-chunked-upload.mjs`、`test-baidu-upload-efficiency.mjs`、`test-123-direct-backup.mjs`、`test-mixed-import-backup.mjs`。
- 动了上传：`test-upload-edge-503.mjs`、`test-transfer-performance.mjs`、`test-abort-signal-compat.mjs`。
- 动了字体：`test-font-*.mjs`；动了设置页：`test-settings-catalog.mjs`；动了库列表：`test-library-maintenance.mjs`。
- 浏览器类脚本需要 Playwright（默认用本机 msedge，可用 `PLAYWRIGHT_CHANNEL` / `PLAYWRIGHT_PACKAGE` 覆盖），并依赖 `dist-pages/` 已构建；它们会在本机起 HTTP 服务 + 内存 R2（`scripts/test-memory-r2.mjs`）。
- 写新测试时优先断言「反向行为也被挡住」（例：不支持的变体必须 422 而不是 413、冲突时请求体不能被读满），否则改回去也测不出来。

## 10. 最近改动脉络（最新在上）

```
d72d21b fix(private): 私有变体先认公开头再判长度，413 不再打挂整张导入卡
a98b4bd fix(upload): 流式写入改用 FixedLengthStream，修 R2「流必须长度已知」的 500
940f269 perf(upload): 流式上传改逐块搬运，去掉 tee 的无界积压
4653ea7 fix(upload): 大对象流式写 R2 + 大包单路上传 + 边缘 5xx 重试，修 503 HTML
d5f6534 fix(baidu): 查重改成按 sha256 比对内容，清单不再按时过期
2d4ff86 perf(baidu): 目录清单落进 R2，一次翻目录长期复用，冷启动零翻页
612d548 perf(baidu): 目录索引缓存 + 幂等创建
d62cd3b perf(backup): 原包备份与 R2 入库流水线并行
a4a718c fix(backup): 原包改分片双段直传，修 40MB+ 原包 503 与上传慢
8109c99 fix(private): 修复大 schema 主题重封报「配置资源过大」
2de053a fix(private): 放宽加密主题重封超时（180 s）
6b07514 fix(backup): 修复多主题原包并发写回的 ETag 冲突丢失
```

## 11. 接手守则

1. 先读这份 + `README.md`（README 里有逐功能的产品口径，比代码注释更全）。
2. 任何改动都按第 3 节顺序走完，最后必须做一次线上哈希核对；UI 改动再补一次真实浏览器 DOM 验收。
3. 只改 `site/`、`pages/`、`scripts/`、`worker/`；别动 `cloudflare-pages/`、别提交 `pages/wrangler.toml` 里的任何新增密钥、别删除未提交的改动。
4. 静态文件统一 LF；Windows 下生成前端文件用 `newline='\n'`。
5. 不要把 token、格式密钥、百度凭据写进代码、日志、commit 或这份文档。
