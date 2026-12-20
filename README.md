---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 3e23498b9932de249e043310a456e3f1_83db3c94fc5011f1912d5254009b0b6d
    ReservedCode1: bQDbG21pLGZOutrDr+U0t/qIcrMK0GiDecy7hU+ILRFwKoOYXsVmJCnl9OZUcn/3NP61r1kdgpveIyzgNTOLNiZhcsOjdgpjCZ5sqZNBnW+E4HYszZUdRkTlPeEY+kxl0zMDwiVlPS7glAWvgS7+OcmEtB/iJtCX4hkiZ6S99EHtmGun34LVg/aElYM=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 3e23498b9932de249e043310a456e3f1_83db3c94fc5011f1912d5254009b0b6d
    ReservedCode2: bQDbG21pLGZOutrDr+U0t/qIcrMK0GiDecy7hU+ILRFwKoOYXsVmJCnl9OZUcn/3NP61r1kdgpveIyzgNTOLNiZhcsOjdgpjCZ5sqZNBnW+E4HYszZUdRkTlPeEY+kxl0zMDwiVlPS7glAWvgS7+OcmEtB/iJtCX4hkiZ6S99EHtmGun34LVg/aElYM=
---

# 逆流-方舟 · NILIU ARK

> 代号：逆流-方舟。一个公益性质的中小学资料分发平台——一所学校一个节点，教师与班主任免费上传、下载、共建共享。

它不是账号系统，也不是付费资源站：每所学校创建一个**节点**（自设节点密码），本校老师从同一个入口浏览、下载、上传资料，按地区与年级各归各位。全站不收费、不放广告、不设会员等级。

本仓库是脱敏后的开源版本，可直接部署到自己的 Cloudflare 账号。

---

## 功能概览

| 模块 | 说明 | 源码 |
| --- | --- | --- |
| 节点创建与登录 | 选择年级 / 省份 / 学校，设置不少于 8 位的节点密码；平台管理员可审核认证、暂停节点 | `src/index.js` |
| 资料库 | 按年级、地区、科目归档；上传、下载、检索、公开分享链接 | `src/index.js`、`src/features.js` |
| WebDAV 上传区 | 把文件直接拖进 WebDAV，整点自动入库（单次最多 8 份） | `src/dav.js`、`src/davingest.js` |
| 团队协作 | 一个节点多位管理员，邀请链接加入，权限分级 | `src/team.js` |
| 站内私信 | 访客与上传者之间的一对一沟通，绑定邮件后新私信推送到邮箱 | `src/dm.js` |
| 公告与订阅 | 站点公告、订阅偏好（私信 / 公告 / 系统 / 更新 / 新资料），退订与恢复 | `src/mail.js` |
| 分享海报 | `/p/:id` 服务端注入数据，前端 canvas 绘制 1080×1440 分享图 | `src/poster.js`、`src/qr.js` |
| 创作者权益 | 侵权举报、创作者认证、撤下申请与申诉流程 | `src/rights.js` |
| PDF 归档 | 资料详情导出带水印 PDF（内嵌中文字体子集） | `src/features.js`、`src/asset/`、`src/fonts/` |
| 运营自动化 | 方舟晨报、故障自愈告警、邮件遥控（STAT / DL / MUTE / HELP） | `src/ops.js` |
| SEO | 动态 sitemap、robots、各页 meta、结构化数据、IndexNow 主动推送 | `src/seo.js`、`scripts/indexnow.mjs` |
| 前端 | 单页应用，无构建步骤，原生 ES Module + CSS | `public/` |

---

## 技术架构

- **Cloudflare Workers**：单个 Worker 加 ES Module 入口，`src/index.js` 负责路由分发，其余文件按业务域拆分。
- **Workers KV**（绑定 `NODES`）：节点信息、资料元数据、会话、订阅偏好等。
- **R2**（绑定 `FILES`）：资料原文件与运营状态。
- **Workers Assets**（绑定 `ASSETS`，目录 `./public`）：前端静态资源，`run_worker_first: true`，保证 `/about`、`/faq` 等无实体文件的路径先经 Worker 处理。
- **邮件通道**：对接自建的 cloud-mail 风格邮箱接口（先登录换 JWT，再 `POST /api/email/send`），发信账号与密码只走 `wrangler secret`。
- **PDF 生成**：`pdf-lib` + `@pdf-lib/fontkit`。

## 目录结构

```
niliu-ark/
├── src/
│   ├── index.js        路由总入口、节点、资料库、平台后台
│   ├── features.js     资料详情、举报、订阅、PDF 导出
│   ├── dav.js          WebDAV 服务端
│   ├── davingest.js    WebDAV 上传区自动入库
│   ├── team.js         团队协作与邀请
│   ├── dm.js           站内私信
│   ├── mail.js         邮件通道、订阅推送、找回密码
│   ├── ops.js          定时任务、晨报、自愈告警、邮件遥控
│   ├── poster.js       分享海报数据注入
│   ├── qr.js           二维码矩阵生成
│   ├── rights.js       创作者权益与侵权处理
│   ├── seo.js          sitemap / robots / 各页 meta
│   ├── site.js         静态内容页（关于、FAQ、隐私、更新日志）
│   ├── kvx.js          KV 读写辅助
│   ├── asset/          水印标志（base64，构建产物）
│   └── fonts/          思源黑体子集（base64 + ttf，构建产物）
├── public/             前端单页（index.html / app.js / styles.css + 图标）
├── scripts/indexnow.mjs  IndexNow 主动推送
├── wrangler.jsonc
├── .dev.vars.example
└── package.json
```

---

## 快速开始

前置：Node 18+、一个 Cloudflare 账号、`wrangler` 4（本仓库 `devDependencies` 已包含）。

```bash
npm install
npx wrangler login

# 1) 建 KV 与 R2
npx wrangler kv namespace create NODES     # 把返回的 id 填进 wrangler.jsonc
npx wrangler r2 bucket create niliu-ark-files

# 2) 改 wrangler.jsonc：name / routes.pattern（换成自己的域名）/ kv id / bucket 名

# 3) 配置 secrets（见下表）
npx wrangler secret put SESSION_SECRET
npx wrangler secret put PLATFORM_ADMIN_PASSWORD

# 4) 部署
npx wrangler deploy
```

本地调试：

```bash
cp .dev.vars.example .dev.vars   # 填入本地值，.dev.vars 已在 .gitignore 中
npx wrangler dev
```

> `wrangler.jsonc` 里的域名、KV id、`MAIL_ACCOUNT_ID` 都是占位值（`ark.example.com`、全 0、`YOUR_MAIL_ACCOUNT_ID`），不替换无法部署。

## 环境变量与 Secrets

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `SESSION_SECRET` | secret | 是 | 会话令牌 HMAC 密钥。未设置时退回内置开发值，**生产必须设置**为随机长串 |
| `PLATFORM_ADMIN_USER` | var | 否 | 平台管理员账号，默认 `admin` |
| `PLATFORM_ADMIN_PASSWORD` | secret | 是 | 平台管理员密码，未设置则平台后台无法登录 |
| `SITE_HOST` | var | 否 | 站点完整地址，用于邮件里的链接，如 `https://ark.example.com` |
| `MAIL_ACCOUNT_EMAIL` | secret | 否 | 发信账号邮箱；与 `MAIL_ACCOUNT_PASSWORD` 同时存在才启用邮件通道 |
| `MAIL_ACCOUNT_PASSWORD` | secret | 否 | 发信账号密码 |
| `MAIL_ACCOUNT_ID` | var | 否 | 发信账号在邮件系统中的 accountId |
| `MAIL_ACCOUNT_NAME` | var | 否 | 发件人显示名 |
| `REMOTE_ALLOW` | var | 否 | 邮件遥控额外放行的发件地址，英文逗号分隔；默认只认站点主人绑定的通知邮箱 |

绑定（在 `wrangler.jsonc` 中声明，不是环境变量）：`NODES`（KV）、`FILES`（R2）、`ASSETS`（静态资源）。

## 定时任务

`wrangler.jsonc` 里三条 cron，在 `scheduled` 中按 cron 字符串分流：

| 表达式 | 作用 |
| --- | --- |
| `7 * * * *` | 收上传区的件：WebDAV 拖入的文件最长一小时内自动进资料库，单次最多 8 份 |
| `12 * * * *` | 故障自检 + 邮件遥控收件：通道不通、收件停摆、上传区积压、写入额度紧张时发告警，同时读收件箱执行 `STAT` / `DL <资料编号>` / `MUTE` / `UNMUTE` / `HELP` |
| `2 8 * * *` | 方舟晨报：每天 08:02 一封站况汇总给站点主人 |

邮件遥控只在配置了邮件通道时生效，且默认仅接受站点主人在「通知邮箱」里绑定的地址。

## 主要路由

| 路径 | 说明 |
| --- | --- |
| `/` | 前端单页 |
| `/api/*` | 业务接口（节点、资料、私信、订阅、后台等） |
| `/d/:id` | 资料详情 / 下载 |
| `/v/:token` | 公开分享链接 |
| `/p/:id` | 分享海报页 |
| `/library`、`/nodes` | 资料库与节点视图 |
| `/dav` | WebDAV 入口 |
| `/files/*` | R2 文件出口 |
| `/robots.txt`、`/sitemap.xml` | 动态生成 |

## IndexNow（可选）

`scripts/indexnow.mjs` 用于向 Bing / Yandex 主动推送 sitemap 中的公开页：

```bash
# 1) 生成一个 key（任意 UUID 去横线），放到 public/<KEY>.txt，文件内容就是 key 本身
# 2) 部署后执行：
INDEXNOW_HOST=ark.example.com INDEXNOW_KEY=<KEY> node scripts/indexnow.mjs
```

脚本会先校验 `https://<host>/<KEY>.txt` 可访问再推送，key 不落仓库。

---

## 已脱敏内容

本仓库由线上运行版本整理而来，以下信息已替换或移除：

| 类别 | 处理方式 |
| --- | --- |
| 线上域名 | 统一替换为 `ark.example.com`；邮件服务域名替换为 `mail.example.com` |
| 联系邮箱 | 替换为 `ark@example.com` |
| Cloudflare KV namespace id | 替换为全 0 占位 |
| Cloudflare Account ID | 未进入仓库 |
| 邮件发信账号与密码、accountId | 只保留环境变量名，值全部移除 |
| 平台管理员密码 | 源码中无硬编码，仅从 secret 读取 |
| 站点主体验证码（Bing `msvalidate.01`、IndexNow key） | 已移除，交由部署者自行申请 |
| 收款 / 赞赏码原图 | 替换为占位图 `public/donate-qr.example.png` |
| 开发期脚本（含硬编码测试账号与本地路径）、日志、本地 KV/R2 数据、页面快照 | 未纳入仓库 |

数据库里的真实节点、资料与用户数据从未包含在代码仓库中。

## 使用边界

- 平台本身非商业：不收费、不放广告、不卖资料。
- 资料版权归原作者与权利人所有，本站只做归档与分发；无许可凭证的转载视为未授权转载。
- 部署者需自行承担所在地区关于教育资料、内容合规与个人信息保护的责任；节点创建只收集年级、省份、学校名称与自设密码（密码仅存加盐哈希）。

## 第三方资产

- 思源黑体 CN Normal 子集（`src/fonts/`）：SIL Open Font License 1.1，仅含 GB2312 与 ASCII 子集，用于 PDF 中文渲染。
- [pdf-lib](https://github.com/Hopding/pdf-lib)、[@pdf-lib/fontkit](https://github.com/Hopding/fontkit)：MIT。

## License

MIT，见 [LICENSE](./LICENSE)。品牌名、站标与文案为项目自有资产，二次分发请替换为自己的品牌。
*（内容由AI生成，仅供参考）*
