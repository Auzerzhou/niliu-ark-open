/* ============================================================
   站内内容模块：公开更新日志 / 帮助中心 / 公告系统
   ------------------------------------------------------------
   1) 更新日志与帮助中心是「代码里的静态内容」：服务端直出，不读
      KV，也不产生任何写入，搜索引擎能完整读到。
   2) 公告系统的全部公告存在同一个对象 site:announcements 里。
      发布、修改、下架都只写这一个 key，不建索引、不额外写计数，
      这是为了守住 KV 写入额度：发一次公告 = 一次写入。
   ============================================================ */

import { kvxGet, kvxPut } from './kvx.js';

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ============================================================
   一、公开更新日志
   ============================================================ */

export const CHANGELOG = [
  {
    version: '1.4.1',
    date: '2026-12-20',
    title: '自愿赞助入口：撑得住服务器，也守得住免费',
    lead:
      '网站不插广告、不卖会员，但域名、Workers 与存储是要花钱的。这一版把「要不要帮忙」摊开说清楚：能帮就帮一点，不帮也照常用。',
    groups: [
      {
        tag: '新增',
        items: [
          '顶栏新增「捐赠」按钮，任意页面点开即可看到赞助说明与微信赞赏码，扫码金额随意。',
          '首次打开网站会自动提示一次赞助窗口，看完可随时关闭，不会再次自动弹出。'
        ]
      },
      {
        tag: '设计约束',
        items: [
          '赞助完全自愿、不强制：弹窗可点右上角、遮罩或 Esc 关闭，不遮挡任何功能，也不做强制阅读。',
          '赞助不换取任何权益：不换取资料、不影响审核、不改变每日上传配额、不授予任何特权，站点内容对所有人保持一致。',
          '遇到强制公告或管理员私信时，赞助提示会自动排在它们之后，不与必须阅读的内容抢视线。'
        ]
      }
    ]
  },
  {
    version: '1.4.0',
    date: '2026-12-20',
    title: '分享海报与新资料订阅：让资料走出去，让更新找上门',
    lead:
      '资料库原来只能靠人一条条转发链接。这一版把「转发」做成一张图，把「等更新」做成一封邮件：海报负责传播，订阅负责召回。',
    groups: [
      {
        tag: '新增',
        items: [
          '分享海报 /p/资料ID：每份资料可生成一张 1080×1440 的海报，带站点标识、资料信息与二维码，手机上长按即可存进相册、直接发微信群。',
          '海报二维码指向资料身份页 /d/资料ID，只公开资料信息，不含文件本体；扫码进来仍需登录才能在站内下载。',
          '新资料订阅：在「通知邮箱」里按年级、资料类型、学科关键词设置条件，命中条件的新资料入库后自动发一封邮件，每份资料只推一次。',
          '资料卡新增「分享海报」入口，资料库顶部新增「订阅新资料」入口，条件可随时修改或取消。'
        ]
      },
      {
        tag: '设计约束',
        items: [
          '海报由浏览器 canvas 现场绘制，不加载任何外部字体、图片与脚本，离线可用，也没有跨域污染画布的问题。',
          '订阅规则与绑定关系一样只写 R2（feed:<身份>），批量群发前先读元数据判断，不额外消耗 KV 写入额度。订阅只看年级、类型、学科三个维度，标记为「通用」的资料不分年级，订阅了任何年级都会收到。',
          '上传区自动入库（批量）不触发订阅推送，避免一次搬库把订阅者邮箱刷爆；海报页与身份页同样 noindex，不进搜索引擎。'
        ]
      }
    ]
  },
  {
    version: '1.3.0',
    date: '2026-12-13',
    title: '可读性补全：更新日志、帮助中心、指纹矩阵与公告',
    lead:
      '这一版没有加新玩法，只把「看不懂的地方」补上：网站改了什么、功能怎么用、资料指纹长什么样、平台要通知什么，现在都有固定入口。',
    groups: [
      {
        tag: '新增',
        items: [
          '公开更新日志（本页 /changelog）：按版本记录每一次真实改动，不再靠口头说明。',
          '帮助中心 /help：从创建节点、上传下载、团队协作到权益保护，按场景整理成一页。',
          '资料指纹矩阵 #/fingerprints：把全库资料的 SHA-256 指纹排成一张点阵，一眼看出重复与分布。',
          '公告系统 /announcements：平台公告可以发布、置顶、下架，首页顶部同步显示。'
        ]
      },
      {
        tag: '设计约束',
        items: [
          '公告只占一个存储对象，发一次只写一次，不额外消耗 KV 写入额度。',
          '更新日志与帮助中心为服务端直出静态页，不依赖 JS，也不读存储。'
        ]
      }
    ]
  },
  {
    version: '1.2.0',
    date: '2026-12-13',
    title: '团队协作：一所学校不止一个管理员',
    lead:
      '节点从「一个人的入口」变成「一所学校的入口」，老师之间可以共用节点，又不必共享同一个密码。',
    groups: [
      {
        tag: '新增',
        items: [
          '邀请链接：节点管理员生成邀请，协作者不用注册、不用设密码，填个用户名即加入。',
          '协作者重新登入入口：换设备或凭证过期后，用「邀请链接 + 加入时填的用户名」回到原身份，上传记录不丢。',
          '成员名单与权限：节点管理员可查看成员、轮换邀请链接（旧链接立即失效）。',
          '登录页新增「团队协作者」入口，协作者与节点管理员分开登入。'
        ]
      },
      {
        tag: '优化',
        items: [
          '「我上传的」精确到人：协作者只认自己上传的资料，节点管理员看整个节点。',
          '成员会话有效期 30 天，到期后用原用户名认领即可，不会重复建号。'
        ]
      }
    ]
  },
  {
    version: '1.1.0',
    date: '2026-12-13',
    title: '原创权益保护：上传即存证',
    lead:
      '公益免费不等于放弃权利。这一版把「谁先上传、谁授权、能不能转载」做成可查询、可核验的记录。',
    groups: [
      {
        tag: '新增',
        items: [
          '存证编号：每份资料上传即生成，配套 SHA-256 内容指纹与站点签名存证。',
          '四类授权标注：原创、获得授权、CC 授权、站内自用，下载前明确提示能否转载。',
          '资料身份页 /d/:id 与存证核验页 /v/:code：贴进材料、发给他人即可复核。',
          'PDF 逐页溯源水印：标明原始出处与存证编号，搬运带得走文件、带不走出处。',
          '零宽指纹来源反查：复制卡片文字会带走隐形指纹，回站可反查来源。',
          '转载授权申请与 LK 许可凭证：需要正式授权时走申请，通过后签发可核验凭证。',
          '侵权投诉「先隐后核」：投诉受理后先暂停下载再核对，查实即下架并记录。',
          '批量下载告警：10 分钟内超量下载会进入冷却，防止整库抓取。'
        ]
      }
    ]
  },
  {
    version: '1.0.0',
    date: '2026-12-12',
    title: '开站：一所学校一个节点',
    lead: '逆流-方舟上线。目标很简单：把本校散落在各个群里的资料，收拢成一个能检索、能追溯的入口。',
    groups: [
      {
        tag: '首发功能',
        items: [
          '节点创建：选择年级与省份学校、设置独立密码，一所学校一个入口。',
          '资料库：学习资料与题库两类，按地区、年级归档，支持关键词检索。',
          '内容指纹去重：同一文件重复上传自动识别为副本，不重复占位。',
          '版本链：同一份资料可以上传新版，旧版留档可查。',
          '限时只读分享链接：1 / 6 / 24 / 72 / 168 小时可选，可限制下载次数。',
          '签名直链取件：下载链接 5 分钟有效，不对外暴露文件真实地址。',
          '节点认证与举报、有误上报、反馈工单：待认证节点可浏览下载，认证后开放上传与分享。'
        ]
      }
    ]
  }
];

export function changelogBodyHtml() {
  const rows = CHANGELOG.map((rel) => {
    const groups = rel.groups
      .map(
        (g) => `<div class="cl-group">
        <p class="cl-tag">${esc(g.tag)}</p>
        <ul class="cl-list">${g.items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      </div>`
      )
      .join('');
    return `<article class="cl-item">
      <header class="cl-head">
        <p class="cl-ver">v${esc(rel.version)}</p>
        <p class="cl-date">${esc(rel.date)}</p>
      </header>
      <h3 class="cl-title">${esc(rel.title)}</h3>
      <p class="cl-lead">${esc(rel.lead)}</p>
      ${groups}
    </article>`;
  }).join('');

  return `<div class="cl-wrap">
    <p class="cl-note">只记真实改动。每一条都对应站点上能找到的功能，不做版本号凑数。</p>
    ${rows}
  </div>`;
}

/* ============================================================
   二、帮助中心
   ============================================================ */

export const HELP_GROUPS = [
  {
    id: 'start',
    no: '01',
    title: '开始使用',
    sub: '节点是什么、怎么建、建完之后能做什么',
    items: [
      {
        q: '「节点」到底是什么？',
        a: '节点就是你所在学校的资料入口。一所学校一个节点，本校老师共用同一个入口浏览、下载、上传资料，按地区与年级各归各位。节点不是账号系统，创建时自设的密码只对这一个节点生效。'
      },
      {
        q: '创建节点需要准备什么？',
        a: '只需要三样：就读年级、省份与学校名称、一个不少于 8 位的独立密码。创建时需勾选同意隐私协议与免责声明。整个过程三分钟内可以做完，不收费，也不需要邮箱或手机号。'
      },
      {
        q: '新节点为什么是「待认证」？',
        a: '待认证节点可以浏览资料库、可以下载资料，但暂时不能上传与生成分享链接。网站管理员核对学校信息后通过认证，节点会自动解锁上传、分享与反馈跟进等全部权限，状态在控制台随时可见。'
      },
      {
        q: '忘记节点密码怎么办？',
        a: '密码以加盐哈希形式存储，平台无法反推出原文，也无法替你重置。如果节点已加入团队协作，可以让节点管理员用邀请链接把你加回去；否则需要重新创建节点，或联系平台管理员核对学校信息后处理。'
      },
      {
        q: '一个学校可以建多个节点吗？',
        a: '可以，但没必要。节点是资料归档的容器，同一所学校建多个节点会让资料散在不同入口里，反而不好找。建议由一位老师建主节点，其他老师通过团队协作邀请加入。'
      }
    ]
  },
  {
    id: 'upload',
    no: '02',
    title: '资料与上传',
    sub: '支持什么格式、能传多少、重复文件怎么处理',
    items: [
      {
        q: '支持上传哪些格式？',
        a: '文档与压缩包：.pdf .doc .docx .ppt .pptx .xls .xlsx .csv .txt .md .zip .rar .7z；图片：.png .jpg .jpeg .gif .webp .bmp；音视频：.mp3 .mp4。其他格式会被拒绝。'
      },
      {
        q: '单个文件多大、一次能传多少？',
        a: '单个文件上限 60 MB。配额按所有者计算：普通节点账号每日 20 份，网站管理员账号不限数量。已上传的旧版本不占新的配额位，替换版本只更新版本链。'
      },
      {
        q: '重复上传同一个文件会怎样？',
        a: '系统按 SHA-256 内容指纹识别。同一份文件（哪怕改了文件名）再次上传，会被识别为同一资料的副本，不会重复占位，资料库里只展示最新一条，并标注副本所在节点数量。'
      },
      {
        q: '「上传新版」和「再传一份」有什么区别？',
        a: '上传新版会把旧版挂到版本链上：旧版留档可查但不再出现在列表里，下载入口始终指向最新版。再传一份则是一份独立资料。同一份资料更新内容时，请用「上传新版」。'
      },
      {
        q: '资料显示「版权核查中」是什么意思？',
        a: '有人对这份资料的版权提出投诉时，平台会先按「先隐后核」暂停它的公开下载，只对网站管理员与上传者本人可见。核对完成前不影响你查看与补充说明。'
      }
    ]
  },
  {
    id: 'download',
    no: '03',
    title: '下载与分享',
    sub: '取件链接为什么有时效、分享能设多久',
    items: [
      {
        q: '为什么下载链接只有 5 分钟有效？',
        a: '下载地址是签名直链，5 分钟内有效，过期需要重新点一次下载。这样文件真实地址不会长期暴露在外部，也避免链接被转发后长期有效。过期后重新点下载即可，不影响次数。'
      },
      {
        q: '限时只读分享链接能设多久？',
        a: '可选 1、6、24、72、168 小时，单个分享最多允许 200 次下载。分享链接不需要登入即可打开，但每次下载仍会记入统计。'
      },
      {
        q: '下载时为什么会出现「资料来源于……」的确认？',
        a: '这是出处提示：下载前明确这份资料整理自哪里、能不能转载。确认后才会取件。提示里的文字带隐形指纹，如果内容被截图或复制到站外，回站可反查来源。'
      },
      {
        q: '提示「下载过于频繁」怎么办？',
        a: '10 分钟内超量下载会触发冷却，冷却 15 分钟后自动恢复。这是为了防止整库抓取，正常教学使用不会触发。'
      },
      {
        q: '能一次打包下载整个资料库吗？',
        a: '目前不支持整库打包。这与批量下载告警是同一个考虑：资料面向本校教学使用，不面向整库搬运。需要批量取用请分批下载，或联系平台说明用途。'
      }
    ]
  },
  {
    id: 'team',
    no: '04',
    title: '团队协作',
    sub: '一所学校多位老师，怎么共用同一个节点',
    items: [
      {
        q: '怎么邀请其他老师加入我的节点？',
        a: '在节点控制台的团队区域生成邀请链接，把链接发给对方。对方打开链接、填一个用户名即加入，不用注册、不用设密码。加入后即可浏览、下载、上传资料。'
      },
      {
        q: '协作者没有密码，换设备后怎么登入？',
        a: '登录页选「团队协作者」，填「邀请链接 + 加入时填的用户名」，即可回到原身份。资料与上传记录都还在，不会重复建号。会话有效期 30 天，过期后同样方式再认领一次。'
      },
      {
        q: '协作者和节点管理员权限有什么不同？',
        a: '节点管理员管理整个节点的资料与成员；协作者可以浏览、下载、上传，能改的只有自己上传的那几份。「我上传的」列表对协作者只显示本人上传的资料。'
      },
      {
        q: '邀请链接外泄了怎么办？',
        a: '在节点控制台轮换一次邀请链接，旧链接会立即失效。已加入的成员不受影响，不需要重新加入。'
      }
    ]
  },
  {
    id: 'rights',
    no: '05',
    title: '创作者与版权',
    sub: '上传之后，你的资料被怎样保护',
    items: [
      {
        q: '上传后我的资料会被别人随便转载吗？',
        a: '每份资料都有授权标注：原创、获得授权、CC 授权、站内自用。下载前会明确提示能否转载。标注为「原创」与「站内自用」的资料，未经授权不得对外传播；需要授权可走转载授权申请。'
      },
      {
        q: '存证编号能证明什么？',
        a: '存证编号记录了这份资料的内容指纹（SHA-256）、上传时间、上传者与站点签名，可以证明「这份内容在什么时间由谁上传到本站」。它不等于著作权登记；需要更强法律效力时，建议另行做版权登记或时间戳存证。'
      },
      {
        q: '存证编号在哪里核验？',
        a: '每份资料都有身份页 /d/:id 与核验页 /v/:code。把链接发给对方，或贴进举报、申诉材料里，对方打开即可看到核验结果。'
      },
      {
        q: '发现自己的资料被他人以「原创」名义上传，怎么办？',
        a: '走侵权投诉，不需要登入。写明资料名称或存证编号、权利依据与希望的处置方式。平台会先暂停该资料下载，再与上传者核对授权来源；查实即下架并记录，查不实则向你说明理由。也可以直接写信到创作者维权邮箱。'
      },
      {
        q: '站内资料会被搜索引擎收录吗？',
        a: '公开说明页面（首页、关于、常见问题、创作者权益、更新日志、帮助中心、公告）会被收录。资料库、节点页、身份页、核验页与文件本体一律不进搜索引擎，链接本身就是取件凭证。'
      }
    ]
  },
  {
    id: 'trouble',
    no: '06',
    title: '遇到问题',
    sub: '点开没反应、上传失败、页面状态不对',
    items: [
      {
        q: '点页脚链接却停在首页（或看到旧内容）怎么办？',
        a: '这是页面缓存造成的。先从浏览器设置里清一次本站缓存，或换无痕窗口打开；页面本身已改为不缓存直出，正常情况下刷新即可恢复。'
      },
      {
        q: '上传失败，提示格式不支持或文件过大？',
        a: '先确认扩展名在上传支持列表内、单个文件不超过 60 MB。压缩包请用 zip / rar / 7z，改成其他扩展名会被拒绝。若格式与大小都符合仍失败，多半是当日配额已满，可在「我的资料」查看已用配额。'
      },
      {
        q: '提示「存储写入额度今日已用尽」是什么情况？',
        a: '这是站点底层的每日写入额度被用尽，上传、替换、删除这类写操作会暂时不可用，读取与下载不受影响。额度次日 08:00 后自动恢复，不需要你做任何操作。'
      },
      {
        q: '怎么反馈问题或提出建议？',
        a: '登入后进入反馈中心提交工单，写清复现步骤与期望结果即可。也可以在资料卡片上用「有误上报」标出内容问题，或在「举报」里标记违规内容。'
      }
    ]
  }
];

export function helpBodyHtml() {
  const nav = HELP_GROUPS.map(
    (g) => `<a class="help-nav-item" href="#help-${esc(g.id)}"><span>${esc(g.no)}</span>${esc(g.title)}</a>`
  ).join('');

  const groups = HELP_GROUPS.map((g) => {
    const items = g.items
      .map(
        (it) => `<details class="help-item">
        <summary>${esc(it.q)}</summary>
        <p>${esc(it.a)}</p>
      </details>`
      )
      .join('');
    return `<section class="help-group" id="help-${esc(g.id)}">
      <header class="help-head">
        <span class="help-no">${esc(g.no)}</span>
        <div>
          <h2 class="help-title">${esc(g.title)}</h2>
          <p class="help-sub">${esc(g.sub)}</p>
        </div>
      </header>
      ${items}
    </section>`;
  }).join('');

  return `<div class="help-wrap">
    <nav class="help-nav" aria-label="帮助中心目录">${nav}</nav>
    ${groups}
    <p class="help-foot">没找到答案？登入后到<a href="/#/feedback">反馈中心</a>提交工单，或写信到 <a href="mailto:Ark@example.com">Ark@example.com</a>。</p>
  </div>`;
}

/* ============================================================
   三、公告系统
   ------------------------------------------------------------
   全部公告存在同一个对象里：site:announcements → JSON 数组。
   列表操作都在内存里完成，写回只写这一个 key。
   ============================================================ */

export const ANNOUNCE_KEY = 'site:announcements';
const ANNOUNCE_MAX = 30;
const ANNOUNCE_TITLE_MAX = 60;
const ANNOUNCE_BODY_MAX = 600;

const LEVELS = {
  info: '动态',
  notice: '通知',
  urgent: '重要'
};

function nowTs() {
  return Date.now();
}

function cleanLevel(v) {
  const k = String(v || '').trim();
  return LEVELS[k] ? k : 'info';
}

/* 过期判定统一在这里做，读的时候顺手过滤，不需要定时任务去删 */
function alive(a, ts) {
  const exp = Number(a.expiresAt || 0);
  return !exp || exp > ts;
}

export function normalizeAnnouncement(input, prev) {
  const base = prev || {};
  const title = String(input.title != null ? input.title : base.title || '').trim().slice(0, ANNOUNCE_TITLE_MAX);
  const body = String(input.body != null ? input.body : base.body || '').trim().slice(0, ANNOUNCE_BODY_MAX);
  if (!title) return { ok: false, error: '公告标题不能为空' };
  if (!body) return { ok: false, error: '公告内容不能为空' };

  const expiresIn = Number(input.expiresInDays);
  let expiresAt = Number(input.expiresAt != null ? input.expiresAt : base.expiresAt || 0);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    expiresAt = nowTs() + Math.min(expiresIn, 365) * 24 * 3600 * 1000;
  }
  if (input.expiresAt === 0 || input.expiresInDays === 0) expiresAt = 0;

  return {
    ok: true,
    item: {
      id: base.id || input.id || `an-${nowTs().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      title,
      body,
      level: cleanLevel(input.level != null ? input.level : base.level),
      pinned: input.pinned != null ? !!input.pinned : !!base.pinned,
      /* 默认直接可见：公告发出来就是为了被看到，隐藏是例外 */
      visible: input.visible != null ? !!input.visible : base.visible !== false,
      createdAt: Number(base.createdAt || nowTs()),
      updatedAt: nowTs(),
      expiresAt,
      author: String(base.author || input.author || '').slice(0, 40)
    }
  };
}

export async function listAnnouncements(env, opts = {}) {
  const raw = await kvxGet(env, ANNOUNCE_KEY, 'json');
  const all = Array.isArray(raw) ? raw : [];
  const ts = nowTs();
  /* 读取时做一次结构兜底：历史上手工写坏的数据不至于让整页崩掉 */
  const list = all
    .filter((a) => a && typeof a === 'object' && a.title)
    .map((a) => ({
      id: String(a.id || ''),
      title: String(a.title),
      body: String(a.body || ''),
      level: cleanLevel(a.level),
      levelLabel: LEVELS[cleanLevel(a.level)],
      pinned: !!a.pinned,
      visible: a.visible !== false,
      createdAt: Number(a.createdAt || 0),
      updatedAt: Number(a.updatedAt || a.createdAt || 0),
      expiresAt: Number(a.expiresAt || 0),
      author: String(a.author || '')
    }))
    .filter((a) => (opts.all ? true : a.visible && alive(a, ts)))
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
  return opts.all ? list : list.slice(0, 20);
}

async function saveAnnouncements(env, list) {
  const trimmed = list
    .filter((a) => a && a.title)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return Number(b.createdAt || 0) - Number(a.createdAt || 0);
    })
    .slice(0, ANNOUNCE_MAX);
  await kvxPut(env, ANNOUNCE_KEY, JSON.stringify(trimmed));
  return trimmed;
}

/* 管理端动作：create / update / delete / toggle。返回 { ok, error?, items?, item? } */
export async function mutateAnnouncement(env, action, payload, author) {
  const raw = await kvxGet(env, ANNOUNCE_KEY, 'json');
  const list = Array.isArray(raw) ? raw.filter((a) => a && a.title) : [];
  const act = String(action || '').trim();

  if (act === 'create') {
    if (list.length >= ANNOUNCE_MAX) return { ok: false, error: `公告最多保留 ${ANNOUNCE_MAX} 条，请先删除旧公告` };
    const built = normalizeAnnouncement({ ...payload, author });
    if (!built.ok) return { ok: false, error: built.error };
    const next = await saveAnnouncements(env, [built.item, ...list]);
    return { ok: true, items: next, item: built.item };
  }

  const id = String(payload && payload.id || '').trim();
  const idx = list.findIndex((a) => String(a.id) === id);
  if (idx < 0) return { ok: false, error: '公告不存在或已被删除' };

  if (act === 'delete') {
    const next = await saveAnnouncements(env, list.filter((a) => String(a.id) !== id));
    return { ok: true, items: next };
  }

  if (act === 'toggle') {
    const cur = list[idx];
    const field = payload.field === 'pinned' ? 'pinned' : 'visible';
    const nextItem = { ...cur, [field]: !cur[field], updatedAt: nowTs() };
    const next = list.slice();
    next[idx] = nextItem;
    const saved = await saveAnnouncements(env, next);
    return { ok: true, items: saved, item: nextItem };
  }

  if (act === 'update') {
    const built = normalizeAnnouncement(payload, list[idx]);
    if (!built.ok) return { ok: false, error: built.error };
    const next = list.slice();
    next[idx] = built.item;
    const saved = await saveAnnouncements(env, next);
    return { ok: true, items: saved, item: built.item };
  }

  return { ok: false, error: '不支持的操作' };
}

export function announcementListJson(items) {
  return items.map((a) => ({
    id: a.id,
    title: a.title,
    body: a.body,
    level: a.level,
    levelLabel: a.levelLabel || LEVELS[cleanLevel(a.level)],
    pinned: !!a.pinned,
    visible: a.visible !== false,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    expiresAt: a.expiresAt || 0,
    author: a.author || ''
  }));
}

function fmtDate(ts) {
  const n = Number(ts || 0);
  if (!n) return '';
  const d = new Date(n + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

export function announcementsBodyHtml(items) {
  if (!items.length) {
    return `<div class="ann-wrap">
      <div class="empty">暂无公告。平台有需要统一告知的事，会发布在这里。</div>
      <p class="ann-foot">公告同步显示在<a href="/">首页顶部</a>，也可以订阅<a href="/changelog">更新日志</a>了解功能改动。</p>
    </div>`;
  }

  const cards = items
    .map(
      (a) => `<article class="ann-card ann-${esc(a.level)}">
      <header class="ann-head">
        <span class="ann-level">${esc(a.levelLabel || LEVELS[a.level] || '动态')}</span>
        ${a.pinned ? '<span class="ann-pin">置顶</span>' : ''}
        ${a.level && a.level !== 'info' ? '<span class="ann-need">需阅读确认</span>' : ''}
        <span class="ann-date">${esc(fmtDate(a.createdAt))}</span>
      </header>
      <h2 class="ann-title">${esc(a.title)}</h2>
      <p class="ann-body">${esc(a.body)}</p>
    </article>`
    )
    .join('');

  return `<div class="ann-wrap">
    ${cards}
    <p class="ann-foot">公告按时间倒序，置顶优先。「通知」与「重要」级别会在站内强制全屏展示，需阅读到底并点同意后才算确认。<a href="/changelog">更新日志</a>记录的是功能改动，<a href="/help">帮助中心</a>说明的是具体用法。</p>
  </div>`;
}

export const ANNOUNCE_LEVELS = LEVELS;
