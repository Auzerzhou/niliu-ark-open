/**
 * 代号：逆流-方舟
 * 公益性质资料分发平台 · Cloudflare Workers + Workers Assets + KV
 *
 * 路由约定：
 *   /api/*       → 本文件处理
 *   /robots.txt  → 本文件生成（避免边缘托管策略注入默认规则）
 *   /sitemap.xml → 本文件按 SEO 清单生成
 *   /about /faq  → 服务端渲染的公开说明页
 *   其余         → 静态资源（SPA），公开路径补齐各自的 head 元信息
 */

import { handleFeatureRoutes, sha256hex, auditLog, traceTag, serveDocFile } from './features.js';
import { handleTeamRoutes, memberValid } from './team.js';
import { handleDmRoutes } from './dm.js';
import { handleMailRoutes, mailConfigured, mailAnnouncePush, mailDocNotice, mailDocUpdate, mailDocFeed } from './mail.js';
import { handlePosterPublic } from './poster.js';
/* 运营自动化：方舟晨报、故障自愈告警、邮件内审批、邮件遥控站点（状态一律只写 R2） */
import {
  handleOpsRoutes,
  sendDigest,
  selfCheck,
  runRemote,
  noteDownload,
  noteDocDownloader,
  recordQuotaHit,
  notifyNodePending,
  isDigestCron,
  isOpsCron
} from './ops.js';
import { SPA_PAGES, STATIC_PAGES, metaBlock, renderSitemap, renderStaticPage } from './seo.js';
import { kvxGet, kvxPut, kvxDel, kvxList, kvxPutMeta } from './kvx.js';
import { handleDav } from './dav.js';
import { autoIngestUploadArea, readIngestStatus, DAV_INGEST_LABEL } from './davingest.js';
import {
  CHANGELOG,
  HELP_GROUPS,
  ANNOUNCE_LEVELS,
  changelogBodyHtml,
  helpBodyHtml,
  announcementsBodyHtml,
  listAnnouncements,
  mutateAnnouncement,
  announcementListJson
} from './site.js';
import {
  handleRightsRoutes,
  handleRightsPublic,
  issueCert,
  certOf,
  licenseOf,
  licenseNotice,
  LICENSE_IDS,
  LICENSE_TYPES,
  RIGHTS_CONSTANTS,
  DEFAULT_LICENSE,
  fingerprintOf,
  makeTicket,
  readTicket,
  downloadGuard,
  raiseAlert,
  grantOf,
  traceAt
} from './rights.js';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PBKDF2_ITER = 100000;
const MIN_PASSWORD = 8;

/* ------------------------------------------------------------------
   节点拓扑「实时脉冲」的心跳缓冲
   同一份心跳存在两处：本实例内存（即时、零成本）+ R2 单对象（跨实例、可被别的实例看到）。
   不写 KV，避免吃掉 KV 写额度；每条下载只多 1 次 R2 读 + 1 次 R2 写，量级随真实下载走。
   nodeId 为空表示"平台资料库"的动静，拓扑上落在全国锚点。
   ------------------------------------------------------------------ */
const LIVE_EVENTS = [];
const LIVE_EVENT_MAX = 40;
const LIVE_EVENT_TTL_MS = 15 * 60 * 1000;
const LIVE_EVENT_KEY = 'sys/live-events.json';

async function liveEventPush(env, ev) {
  if (!ev) return;
  const rec = {
    nodeId: ev.nodeId || '',
    type: ev.type || 'live',
    kind: ev.kind || 'study',
    t: Number(ev.t || Date.now())
  };
  LIVE_EVENTS.unshift(rec);
  if (LIVE_EVENTS.length > LIVE_EVENT_MAX) LIVE_EVENTS.length = LIVE_EVENT_MAX;

  if (!env || !env.FILES) return;
  try {
    const old = await env.FILES.get(LIVE_EVENT_KEY);
    let arr = [];
    if (old) {
      try {
        const j = await old.json();
        if (Array.isArray(j.events)) arr = j.events;
      } catch (_) {}
    }
    const cut = Date.now() - LIVE_EVENT_TTL_MS;
    arr = arr.filter((e) => Number(e.t || 0) >= cut);
    arr.unshift(rec);
    arr = arr.slice(0, LIVE_EVENT_MAX);
    await env.FILES.put(LIVE_EVENT_KEY, JSON.stringify({ events: arr }), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' }
    });
  } catch (_) {
    /* 心跳只是即时信号，失败绝不影响下载本身 */
  }
}

async function liveEventsSince(env, cutoff) {
  const seen = new Map();
  const keyOf = (e) => `${e.type}|${e.nodeId}|${e.t}`;
  for (const e of LIVE_EVENTS) {
    if (Number(e.t || 0) >= cutoff) seen.set(keyOf(e), e);
  }
  if (env && env.FILES) {
    try {
      const o = await env.FILES.get(LIVE_EVENT_KEY);
      if (o) {
        const j = await o.json();
        for (const e of j.events || []) {
          if (Number(e.t || 0) >= cutoff) seen.set(keyOf(e), e);
        }
      }
    } catch (_) {}
  }
  return [...seen.values()].sort((a, b) => b.t - a.t);
}

const GRADE_GROUPS = [
  { group: '小学', items: ['小学一年级', '小学二年级', '小学三年级', '小学四年级', '小学五年级', '小学六年级'] },
  { group: '初中', items: ['初一', '初二', '初三'] },
  { group: '高中', items: ['高一', '高二', '高三'] },
  { group: '高等教育', items: ['大学及以上'] },
  { group: '其他', items: ['其他'] }
];

const PROVINCES = [
  '北京', '天津', '河北', '山西', '内蒙古', '辽宁', '吉林', '黑龙江',
  '上海', '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南',
  '湖北', '湖南', '广东', '广西', '海南', '重庆', '四川', '贵州',
  '云南', '西藏', '陕西', '甘肃', '青海', '宁夏', '新疆',
  '香港', '澳门', '台湾'
];

const ALL_GRADES = GRADE_GROUPS.flatMap(g => g.items);

/* 资料库：分类与约束 */
const LIB_KINDS = ['study', 'exam'];
const LIB_KIND_LABEL = { study: '学习资料', exam: '题库' };
const LIB_ANY_PROVINCE = '全国';
const LIB_ANY_GRADE = '通用';
const MAX_UPLOAD_BYTES = 60 * 1024 * 1024;

/* 节点准入：新建节点需网站管理员认证后才解锁全部权限 */
const NODE_STATUS_LABEL = { pending: '待认证', verified: '已认证', rejected: '已驳回' };
const NODE_STATUS_MSG = {
  pending: '节点已创建，正在等待网站管理员认证。认证通过前可浏览与下载资料，暂不能上传资料或创建分享链接。',
  verified: '节点已完成认证，已解锁全部权限。',
  rejected: '节点认证未通过，仅可浏览与下载资料。如有疑问请联系网站管理员。'
};

/* 风控：文件类型白名单与配额 */
const UPLOAD_EXT_ALLOW = [
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.csv', '.txt', '.md',
  '.zip', '.rar', '.7z', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.mp3', '.mp4'
];
const UPLOAD_QUOTA_NODE = 20;
/* 0 表示不限额：网站管理员（平台）上传不限数量，也不再写配额 KV */
const UPLOAD_QUOTA_PLATFORM = 0;

/* 限时只读链接 */
const SHARE_HOURS_ALLOW = [1, 6, 24, 72, 168];
const SHARE_MAX_DOWNLOADS = 200;

/* 举报与有误上报 */
const REPORT_REASONS = ['侵权或版权问题', '违规或不当内容', '重复上传', '含个人隐私信息', '其他问题'];
const ISSUE_TYPES = ['内容缺失或不完整', '答案或知识点有误', '版本与描述不符', '文件损坏无法打开', '其他问题'];
const COMPLAINT_TYPES = [
  '侵犯著作权 / 版权',
  '未经授权转载或传播',
  '试题、试卷版权争议',
  '署名权或出处标注问题',
  '其他侵权情形'
];
const TICKET_LABEL = {
  pending: '待核查', reviewing: '核查中', resolved: '已处理', dismissed: '不予处理',
  open: '待处理', fixed: '已修正', rejected: '无需处理'
};

// 网站上线时间（KV 键 site:since 可覆盖）
const SITE_SINCE = '2026-12-12T16:00:00+08:00';

const enc = new TextEncoder();
const dec = new TextDecoder();

export { enc, dec };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    /* WebDAV 挂载口：把 R2 的 dav/ 前缀映射成网络驱动器（Windows 资源管理器 / Finder 可直接映射） */
    if (url.pathname === '/dav' || url.pathname.startsWith('/dav/')) {
      return await handleDav(request, env, url);
    }

    /* robots.txt 由 Worker 直接返回：
       避免边缘托管策略注入的默认规则把中文搜索引擎（Baiduspider 等）一并屏蔽 */
    if (url.pathname === '/robots.txt') {
      const body = [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        'Disallow: /share/',
        'Disallow: /login',
        'Disallow: /dashboard',
        'Disallow: /library',
        'Disallow: /n/',
        /* 文件本体与身份页不进搜索引擎：链接本身就是取件凭证 */
        'Disallow: /files/',
        'Disallow: /d/',
        'Disallow: /v/',
        'Disallow: /p/',
        '',
        'User-agent: Baiduspider',
        'Allow: /',
        '',
        'User-agent: Bingbot',
        'Allow: /',
        '',
        'User-agent: Googlebot',
        'Allow: /',
        '',
        'Sitemap: https://ark.example.com/sitemap.xml',
        ''
      ].join('\n');
      return new Response(body, {
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'public, max-age=600'
        }
      });
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        console.error('api_error', err && err.stack ? err.stack : err);
        const msg = String((err && err.message) || '');
        if (/free usage limit|10048|429/.test(msg)) {
          /* 记一笔额度命中，每小时的自检任务会据此发告警邮件（12 小时内只提醒一次） */
          await recordQuotaHit(env).catch(() => {});
          return json({ ok: false, error: '存储写入额度今日已用尽，明天 08:00 后自动恢复，读取与下载不受影响' }, 503);
        }
        return json({ ok: false, error: '服务器内部错误，请稍后重试' }, 500);
      }
    }

    /* 签名直链取件口：不接受任何公开直达，只认 5 分钟内签出的票据 */
    if (url.pathname.startsWith('/files/')) {
      return await serveSignedFile(request, env, url);
    }

    /* 资料身份页 /d/:id 与存证·许可核验页 /v/:code：服务端渲染，便于贴进材料 */
    if (url.pathname.startsWith('/d/') || url.pathname.startsWith('/v/')) {
      const page = await handleRightsPublic(request, env, url);
      if (page) return page;
    }

    /* 分享海报 /p/:id：把一份资料变成可发微信群的图，公开、noindex */
    if (url.pathname.startsWith('/p/')) {
      const poster = await handlePosterPublic(request, env, url);
      if (poster) return poster;
    }

    /* sitemap.xml 由 Worker 按公开页面清单实时生成：
       页面增删时清单自动跟随，不再依赖手工维护的静态文件 */
    if (url.pathname === '/sitemap.xml') {
      return new Response(renderSitemap(), {
        headers: {
          'content-type': 'application/xml; charset=utf-8',
          'cache-control': 'public, max-age=600'
        }
      });
    }

    const pagePath = normalizePath(url.pathname);

    /* 关于 / 常见问题：服务端直接渲染正文，无需 JS 即可完整阅读
       关于页额外注入已创建的节点清单（读取失败不影响正文，列表退化为空） */
    if (STATIC_PAGES[pagePath]) {
      let opts = {};
      if (pagePath === '/about') {
        try {
          const nodes = await listNodes(env, 200);
          opts = { nodes: nodes.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)) };
        } catch (err) {
          console.error('about_nodes_failed', err && err.message);
          opts = { nodes: [], nodesError: true };
        }
      } else if (pagePath === '/changelog') {
        /* 更新日志与帮助中心直接来自代码，不读存储 */
        opts = { bodyHtml: changelogBodyHtml() };
      } else if (pagePath === '/help') {
        opts = { bodyHtml: helpBodyHtml() };
      } else if (pagePath === '/announcements') {
        /* 公告读失败不影响页面骨架，退化为空列表提示 */
        let items = [];
        try {
          items = await listAnnouncements(env);
        } catch (err) {
          console.error('announcements_failed', err && err.message);
        }
        opts = { bodyHtml: announcementsBodyHtml(items) };
      }
      return new Response(renderStaticPage(pagePath, opts), {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          /* HTML 不进边缘缓存：路径型页面一旦被缓存成 SPA 外壳，
             点击页脚链接就会停在首页（历史上正是这么坏过的） */
          'cache-control': 'no-store'
        }
      });
    }

    /* SPA 外壳按访问路径给出各自的 head 元信息，
       避免 /create、/privacy 与首页共用同一套 title 与 canonical */
    const isNavigation =
      (request.method === 'GET' || request.method === 'HEAD') &&
      (request.headers.get('accept') || '').includes('text/html') &&
      !/\.[a-z0-9]{1,8}$/i.test(url.pathname);

    if (isNavigation) {
      const shell = await renderSpaShell(request, env, url, pagePath);
      if (shell) return shell;
    }

    return env.ASSETS.fetch(request);
  },

  /* 定时任务总入口，按 cron 表达式分流：
     '2 8 * * *'   每天 08:02 方舟晨报
     '12 * * * *'  每小时第 12 分钟 故障自检 + 邮件遥控收件
     其余          上传区自动入库（单次最多 8 份，避免一小时内的写入过于集中） */
  async scheduled(event, env, ctx) {
    const cron = String((event && event.cron) || '').trim();
    const deps = opsDeps();

    /* 方舟晨报：节点 / 资料 / 昨日下载 / 收件情况 / 待审节点，一封发给站点主人 */
    if (isDigestCron(cron)) {
      try {
        const r = await sendDigest(env, deps);
        console.log('ops_digest_cron', JSON.stringify(r));
      } catch (err) {
        console.error('ops_digest_cron_failed', err && err.message);
      }
      return;
    }

    /* 故障自愈告警 + 邮件遥控：先自检（邮件通道 / 收件停摆 / 积压 / 写入额度），再扫收件箱执行指令 */
    if (isOpsCron(cron)) {
      try {
        const c = await selfCheck(env, deps);
        console.log('ops_selfcheck_cron', JSON.stringify(c && c.checks ? { checks: Object.keys(c.checks) } : c));
      } catch (err) {
        console.error('ops_selfcheck_cron_failed', err && err.message);
      }
      try {
        const res = await runRemote(env, deps);
        console.log('ops_remote_cron', JSON.stringify(res));
      } catch (err) {
        console.error('ops_remote_cron_failed', err && err.message);
      }
      return;
    }

    try {
      const report = await autoIngestUploadArea(
        env,
        { ingest: ingestFromUploadArea, limits: DAV_INGEST_LIMITS, onIngested: davIngestPulse },
        { max: 8 }
      );
      console.log('dav_ingest_cron', JSON.stringify({
        at: report.at,
        scanned: report.scanned,
        pending: report.pending,
        ingested: report.ingested,
        remaining: report.remaining,
        durationMs: report.durationMs
      }));
      if (report.ingested > 0) {
        await auditLog(env, 'dav.ingest', `定时收件：上传区自动入库 ${report.ingested} 份，待处理 ${report.remaining} 份`);
      }
    } catch (err) {
      console.error('dav_ingest_cron_failed', err && err.message);
    }
  }
};

/* ---------------------------------------------------------------- SEO 外壳 */

function normalizePath(p) {
  if (!p || p === '/') return '/';
  const trimmed = p.replace(/\/+$/, '');
  return trimmed || '/';
}

async function renderSpaShell(request, env, url, pagePath) {
  const res = await env.ASSETS.fetch(new URL('/index.html', url));
  if (!res.ok) return null;
  const html = await res.text();
  if (!html.includes('<!--PAGE_META_START-->')) return null;

  const page = SPA_PAGES[pagePath];
  const block = page
    ? metaBlock(page)
    : metaBlock(
        {
          title: SPA_PAGES['/'].title,
          description: SPA_PAGES['/'].description,
          keywords: SPA_PAGES['/'].keywords
        },
        { robots: 'noindex,follow' }
      );

  const out = html.replace(
    /<!--PAGE_META_START-->[\s\S]*?<!--PAGE_META_END-->/,
    () => `<!--PAGE_META_START-->\n${block}\n<!--PAGE_META_END-->`
  );

  return new Response(out, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      /* 同样不进边缘缓存，避免部署后外壳版本与路由元信息长期滞后 */
      'cache-control': 'no-store'
    }
  });
}

/* ---------------------------------------------------------------- 路由 */

async function handleApi(request, env, url) {
  const method = request.method;
  const p = url.pathname.replace(/^\/api/, '') || '/';

  /* 节点 · 团队协作：邀请链接、设置用户名即加入、成员名单与权限 */
  const teamResponse = await handleTeamRoutes(request, env, p, method, url);
  if (teamResponse) return teamResponse;

  const featureResponse = await handleFeatureRoutes(request, env, p, method, url);
  if (featureResponse) return featureResponse;

  /* 原创权益：存证核验、签名下载票据、转载授权申请、批量抓取告警 */
  const rightsResponse = await handleRightsRoutes(request, env, p, method, url);
  if (rightsResponse) return rightsResponse;

  /* 站内私信：会话、未读、管理员强制私信（只写 R2，不碰 KV 写入额度） */
  const dmResponse = await handleDmRoutes(request, env, p, method, url, session);
  if (dmResponse) return dmResponse;

  /* 邮件通道：绑定通知邮箱、验证码校验、测试发信（一律只写 R2） */
  const mailResponse = await handleMailRoutes(request, env, p, method, url, session);
  if (mailResponse) return mailResponse;

  /* 运营自动化：邮件内审批链接 / 遥控临时直链 / 状态与手动触发（一律只写 R2） */
  const opsResponse = await handleOpsRoutes(request, env, p, method, url, session, opsDeps());
  if (opsResponse) return opsResponse;

  if (p === '/meta' && method === 'GET') {
    return json({
      ok: true,
      grades: GRADE_GROUPS,
      provinces: PROVINCES,
      minPassword: MIN_PASSWORD,
      mailChannel: mailConfigured(env),
      reportReasons: REPORT_REASONS,
      issueTypes: ISSUE_TYPES,
      complaintTypes: COMPLAINT_TYPES,
      shareHours: SHARE_HOURS_ALLOW,
      shareMaxDownloads: SHARE_MAX_DOWNLOADS,
      maxUploadMb: Math.round(MAX_UPLOAD_BYTES / 1024 / 1024),
      uploadExtAllow: UPLOAD_EXT_ALLOW,
      uploadQuota: { node: UPLOAD_QUOTA_NODE, platform: UPLOAD_QUOTA_PLATFORM },
      nodeStatusMsg: NODE_STATUS_MSG,
      ticketLabel: TICKET_LABEL,
      licenseTypes: LICENSE_TYPES.map((x) => ({ id: x.id, label: x.label, badge: x.badge, notice: x.notice })),
      ticketTtlSec: 300,
      licenseRequestTypes: RIGHTS_CONSTANTS.licenseRequestTypes
    });
  }

  if (p === '/stats' && method === 'GET') {
    const nodes = await listNodes(env, 1000);
    const since = await kvxGet(env, 'site:since');
    const docs = await listDocMetas(env);
    return json({
      ok: true,
      nodes: nodes.length,
      schools: new Set(nodes.map(n => n.province + '/' + n.school)).size,
      files: docs.length,
      study: docs.filter((d) => d.kind === 'study').length,
      exam: docs.filter((d) => d.kind === 'exam').length,
      since: since || SITE_SINCE
    });
  }

  /* 维护：把缺失的列表元数据从正文回填到 R2（只写 R2，不消耗 KV 写入额度） */
  if (p === '/maintenance/backfill-meta' && method === 'POST') {
    const s = await session(env, request);
    if (!s || s.role !== 'platform') return json({ ok: false, error: '需要网站管理员权限' }, 403);
    const res = await backfillListMeta(env);
    await auditLog(env, 'maintenance.backfillMeta', `node ${res.node.filled}/${res.node.scanned}, doc ${res.doc.filled}/${res.doc.scanned}`);
    return json({ ok: true, result: res });
  }

  /* 公告：公开读取（首页与 /announcements 都用它），平台管理员可读全部 */
  if (p === '/announcements' && method === 'GET') {
    const s = await session(env, request);
    const wantAll = url.searchParams.get('all') === '1';
    const isPlatform = !!s && s.role === 'platform';
    if (wantAll && !isPlatform) return json({ ok: false, error: '需要网站管理员权限' }, 403);
    const items = await listAnnouncements(env, { all: wantAll && isPlatform });
    return json({ ok: true, items: announcementListJson(items), levels: ANNOUNCE_LEVELS });
  }

  /* 公告发布：一次动作只写一个存储对象（site:announcements） */
  if (p === '/announcements' && method === 'POST') {
    const s = await session(env, request);
    if (!s || s.role !== 'platform') return json({ ok: false, error: '需要网站管理员权限' }, 403);
    let body = {};
    try {
      body = await request.json();
    } catch (err) {
      return json({ ok: false, error: '请求格式有误' }, 400);
    }
    const res = await mutateAnnouncement(env, body && body.action, body || {}, s.name || '网站管理员');
    if (!res.ok) return json({ ok: false, error: res.error }, 400);
    try {
      await auditLog(
        env,
        'announcement.' + String((body && body.action) || ''),
        `${s.name || '网站管理员'} · ${res.item ? res.item.title : String((body && body.id) || '')}`
      );
    } catch (err) {
      console.error('announce_audit_failed', err && err.message);
    }

    /* 公告订阅推送：新建或更新公告后，给订阅了公告推送的账号群发邮件 */
    const act = String((body && body.action) || '');
    if (res.item && (act === 'create' || act === 'update') && res.item.visible !== false) {
      try {
        const pushed = await mailAnnouncePush(env, res.item);
        if (pushed && pushed.sent) {
          await auditLog(env, 'announcement.mail', `${res.item.title} · ${pushed.sent}/${pushed.targets} 封`);
        }
      } catch (err) {
        console.error('announce_mail_failed', err && err.message);
      }
    }

    const all = await listAnnouncements(env, { all: true });
    return json({ ok: true, items: all, item: res.item || null });
  }

  /* 资料指纹矩阵：只读现有资料元数据，不写任何东西 */
  if (p === '/fingerprints' && method === 'GET') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '资料指纹矩阵仅对已登录的管理员开放，请先登入' }, 401);
    const viewer = s.role === 'platform' ? 'platform' : s.nodeId;
    /* 与资料库同一套可见性：核查中的资料只对网站管理员与上传者本人开放 */
    const canSeeHold = (d) => !d.reviewHold || s.role === 'platform' || d.owner === viewer;

    const metas = (await listDocMetas(env)).slice().sort((a, b) => b.createdAt - a.createdAt);
    const ids = metas.slice(0, 300).map((m) => m.id);
    const docs = (await hydrateDocs(env, ids))
      .filter((d) => !d.superseded)
      .filter(canSeeHold)
      .sort((a, b) => b.createdAt - a.createdAt);

    /* 同一 sha 视为同一份内容：矩阵里只出现一次，副本数单独记 */
    const bySha = new Map();
    const rows = [];
    for (const d of docs) {
      const pub = publicDoc(d);
      const sha = String(pub.sha || '');
      if (sha && bySha.has(sha)) {
        bySha.get(sha).copies += 1;
        continue;
      }
      const row = {
        id: pub.id,
        title: pub.title,
        sha,
        sha8: sha.slice(0, 8),
        kind: pub.kind,
        kindLabel: pub.kindLabel,
        license: pub.license,
        licenseLabel: pub.licenseLabel,
        licenseBadge: pub.licenseBadge,
        version: pub.version,
        size: pub.size,
        downloads: pub.downloads,
        uploaderName: pub.uploaderName,
        createdAt: pub.createdAt,
        certCode: pub.certCode,
        certAt: pub.certAt,
        hold: !!pub.reviewHold,
        copies: pub.copies,
        identityUrl: pub.identityUrl
      };
      rows.push(row);
      if (sha) bySha.set(sha, row);
    }

    const byLicense = { original: 0, authorized: 0, cc: 0, internal: 0 };
    let certified = 0;
    let bytes = 0;
    for (const r of rows) {
      if (byLicense[r.license] != null) byLicense[r.license] += 1;
      if (r.certCode) certified += 1;
      bytes += Number(r.size || 0);
    }

    return json({
      ok: true,
      stats: {
        docs: docs.length,
        unique: rows.length,
        copies: Math.max(docs.length - rows.length, 0),
        certified,
        bytes,
        byLicense
      },
      rows
    });
  }

  if (p === '/auth/login' && method === 'POST') {
    return login(request, env);
  }

  if (p === '/auth/me' && method === 'GET') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '登录状态已失效' }, 401);
    if (s.role === 'platform') {
      return json({ ok: true, identity: { role: 'platform', name: s.name || '网站管理员' } });
    }
    /* 团队协作者：会话里只带 nodeId + memberId，是否仍然有效以存储里的成员记录为准 */
    if (s.role === 'member') {
      const chk = await memberValid(env, s);
      if (!chk.ok) return json({ ok: false, error: chk.error || '团队协作者身份已失效' }, 401);
      const node = await kvxGet(env, 'node:' + s.nodeId, 'json');
      if (!node) return json({ ok: false, error: '节点不存在' }, 404);
      return json({
        ok: true,
        identity: {
          role: 'member',
          name: chk.member.name,
          memberId: chk.member.id,
          nodeId: node.id,
          nodeSchool: node.school,
          roleLabel: '团队协作者'
        },
        node: publicNode(node),
        member: { id: chk.member.id, name: chk.member.name, joinedAt: chk.member.createdAt },
        permissions: ['查阅资料库', '下载资料', '上传资料']
      });
    }
    const node = await kvxGet(env, 'node:' + s.nodeId, 'json');
    if (!node) return json({ ok: false, error: '节点不存在' }, 404);
    return json({ ok: true, identity: { role: 'node', name: node.school }, node: publicNode(node) });
  }

  /* 节点拓扑实时脉冲：公开只读，只吐学校级公开信息，不带管理员账号与私信 */
  if (p === '/nodes/pulse' && method === 'GET') {
    const nodes = await listNodes(env, 1000);
    const metas = await listDocMetas(env);
    const now = Date.now();

    /* 每个节点的能量：资料份数 + 最近活跃时间 */
    const stat = new Map();
    for (const n of nodes) {
      stat.set(n.id, { docs: 0, lastDocAt: 0 });
    }
    const events = [];
    for (const m of metas) {
      const owner = m.owner || '';
      if (!owner || owner === 'platform') continue;
      const s = stat.get(owner);
      if (s) {
        s.docs += 1;
        if (m.createdAt > s.lastDocAt) s.lastDocAt = m.createdAt;
      }
      events.push({
        nodeId: owner,
        type: 'upload',
        kind: m.kind || 'study',
        province: m.province || '',
        grade: m.grade || '',
        t: m.createdAt || 0
      });
    }
    for (const n of nodes) {
      events.push({
        nodeId: n.id,
        type: n.status === 'verified' ? 'node' : 'node-pending',
        t: Number(n.statusAt || n.createdAt || 0)
      });
    }
    /* 即时心跳：有人正在下载资料时，这条最先到达（实例内存 + R2 心跳对象） */
    for (const e of await liveEventsSince(env, now - LIVE_EVENT_TTL_MS)) {
      events.push({
        nodeId: e.nodeId || '',
        type: e.type === 'download' ? 'download' : 'live',
        kind: e.kind || 'study',
        t: e.t,
        live: true
      });
    }
    events.sort((a, b) => b.t - a.t);

    const list = nodes.map((n) => {
      const s = stat.get(n.id) || { docs: 0, lastDocAt: 0 };
      return {
        id: n.id,
        school: n.school,
        province: n.province,
        grade: n.grade,
        status: n.status,
        statusLabel: n.statusLabel || '已认证',
        docs: s.docs,
        lastDocAt: s.lastDocAt,
        statusAt: Number(n.statusAt || n.createdAt || 0)
      };
    });

    return json({
      ok: true,
      now,
      total: {
        nodes: list.length,
        schools: new Set(list.map((n) => n.school)).size,
        provinces: new Set(list.map((n) => n.province).filter(Boolean)).size,
        docs: metas.length
      },
      nodes: list,
      events: events.slice(0, 40)
    });
  }

  if (p === '/nodes' && method === 'POST') {
    return createNode(request, env);
  }

  if (p === '/nodes' && method === 'GET') {
    const s = await session(env, request);
    if (!s || s.role !== 'platform') return json({ ok: false, error: '需要网站管理员权限' }, 403);
    const nodes = await listNodes(env, 1000);
    return json({ ok: true, nodes: nodes.sort((a, b) => b.createdAt - a.createdAt) });
  }

  if (p.startsWith('/nodes/') && method === 'GET') {
    const id = decodeURIComponent(p.slice('/nodes/'.length)).toUpperCase();
    const node = await kvxGet(env, 'node:' + id, 'json');
    if (!node) return json({ ok: false, error: '节点不存在' }, 404);
    return json({ ok: true, node: publicNode(node) });
  }

  if (p === '/schools' && method === 'GET') {
    const province = url.searchParams.get('province') || '';
    const nodes = await listNodes(env, 1000);
    const set = new Set();
    for (const n of nodes) {
      if (!province || n.province === province) set.add(n.school);
    }
    return json({ ok: true, schools: Array.from(set).slice(0, 50) });
  }

  /* ---------------- 资料库 ---------------- */

  if (p === '/library/mine' && method === 'GET') {
    return myLibrary(request, env);
  }

  if (p === '/library' && method === 'GET') {
    return listLibrary(request, env, url);
  }

  if (p === '/library' && method === 'POST') {
    return uploadLibrary(request, env);
  }

  if (p === '/library/quota' && method === 'GET') {
    return quotaInfo(request, env);
  }

  /* 上传区自动入库：GET 只看待入库清单（预演），POST 真正执行 */
  if (p === '/dav/ingest' && (method === 'GET' || method === 'POST')) {
    return davIngest(request, env, method);
  }

  // 资料版本链：直接替换为新版本 / 查看历史版本
  if (p.startsWith('/library/') && p.endsWith('/replace') && method === 'POST') {
    return replaceLibrary(request, env, p);
  }

  if (p.startsWith('/library/') && p.endsWith('/versions') && method === 'GET') {
    return libraryVersions(request, env, p);
  }

  if (p.startsWith('/library/') && p.endsWith('/download') && method === 'GET') {
    return downloadLibrary(request, env, p);
  }

  if (p.startsWith('/library/') && method === 'DELETE') {
    return deleteLibrary(request, env, p);
  }

  return json({ ok: false, error: '接口不存在' }, 404);
}

/* ---------------------------------------------------------------- 登录 */

async function login(request, env) {
  if (await tooMany(env, request, 'login', 12, 60)) {
    return json({ ok: false, error: '尝试过于频繁，请稍后再试' }, 429);
  }

  const body = await readJson(request);
  const role = body.role === 'platform' ? 'platform' : 'node';
  const identifier = String(body.identifier || '').trim();
  const password = String(body.password || '');

  if (!identifier || !password) {
    return json({ ok: false, error: '请填写账号与密码' }, 400);
  }

  if (role === 'platform') {
    const adminUser = env.PLATFORM_ADMIN_USER || 'admin';
    const adminPass = env.PLATFORM_ADMIN_PASSWORD;
    if (!adminPass) {
      return json({ ok: false, error: '网站管理员账户尚未初始化，请先完成部署配置' }, 503);
    }
    if (!safeEqual(identifier.toLowerCase(), adminUser.toLowerCase()) || !safeEqual(password, adminPass)) {
      return json({ ok: false, error: '账号或密码不正确' }, 401);
    }
    const token = await makeToken(env, { role: 'platform', name: adminUser });
    return json({ ok: true, token, identity: { role: 'platform', name: adminUser } });
  }

  // 节点管理员：可用 节点编号 或 学校全称 登录
  const found = await findNode(env, identifier);
  if (found.error) return json({ ok: false, error: found.error }, 400);
  const node = found.node;
  if (!node) return json({ ok: false, error: '未找到对应节点' }, 404);
  const ok = await verifyPassword(password, node.pwd);
  if (!ok) return json({ ok: false, error: '账号或密码不正确' }, 401);

  const token = await makeToken(env, { role: 'node', nodeId: node.id });
  return json({ ok: true, token, identity: { role: 'node', name: node.school }, node: publicNode(node) });
}

async function findNode(env, identifier) {
  const upper = identifier.toUpperCase();
  if (/^ARK-[A-Z0-9]{6}$/.test(upper)) {
    return { node: await kvxGet(env, 'node:' + upper, 'json') };
  }
  const nodes = await listNodes(env, 1000);
  const hit = nodes.filter(n => n.school === identifier);
  if (hit.length === 1) return { node: await kvxGet(env, 'node:' + hit[0].id, 'json') };
  if (hit.length > 1) return { error: '该学校存在多个节点，请使用节点编号登录' };
  return { node: null };
}

/* ---------------------------------------------------------------- 创建节点 */

async function createNode(request, env) {
  if (await tooMany(env, request, 'create', 6, 300)) {
    return json({ ok: false, error: '创建过于频繁，请稍后再试' }, 429);
  }

  const body = await readJson(request);
  const grade = String(body.grade || '').trim();
  const province = String(body.province || '').trim();
  const school = String(body.school || '').trim().replace(/\s+/g, ' ');
  const password = String(body.password || '');
  const agreed = body.agreed === true;

  if (!agreed) return json({ ok: false, error: '请先阅读并同意隐私协议与免责声明' }, 400);
  if (!ALL_GRADES.includes(grade)) return json({ ok: false, error: '请选择有效的就读年级' }, 400);
  if (!PROVINCES.includes(province)) return json({ ok: false, error: '请选择有效的省份' }, 400);
  if (school.length < 2 || school.length > 60) return json({ ok: false, error: '学校名称需为 2–60 个字符' }, 400);
  if (password.length < MIN_PASSWORD) return json({ ok: false, error: `管理员密码至少 ${MIN_PASSWORD} 位` }, 400);
  if (password.length > 128) return json({ ok: false, error: '密码过长' }, 400);

  let id = genNodeId();
  for (let i = 0; i < 5; i++) {
    if (!(await kvxGet(env, 'node:' + id))) break;
    id = genNodeId();
  }

  const node = {
    id,
    grade,
    province,
    school,
    pwd: await hashPassword(password),
    status: 'pending',
    statusNote: '',
    createdAt: Date.now(),
    statusAt: Date.now()
  };

  await kvxPut(env, 'node:' + id, JSON.stringify(node), {
    metadata: { school, province, grade, createdAt: node.createdAt, status: 'pending' }
  });
  await auditLog(env, 'node.create', `${id} · ${school}`);

  /* 邮件内审批：给站点主人发一封带一次性审批按钮的信，点开就直接完成认证
     发不出去不影响建号，控制台里照旧可以审 */
  await notifyNodePending(env, node).catch((err) =>
    console.error('node_pending_notify_failed', err && err.message)
  );

  const token = await makeToken(env, { role: 'node', nodeId: id });
  return json({
    ok: true,
    token,
    pending: true,
    node: publicNode(node),
    message: NODE_STATUS_MSG.pending
  });
}

function genNodeId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  let out = '';
  for (const b of buf) out += alphabet[b % alphabet.length];
  return 'ARK-' + out;
}

function publicNode(node) {
  const status = node.status || 'verified';
  return {
    id: node.id,
    grade: node.grade,
    province: node.province,
    school: node.school,
    status,
    statusLabel: NODE_STATUS_LABEL[status] || '已认证',
    statusNote: node.statusNote || '',
    statusMsg: NODE_STATUS_MSG[status] || '',
    verified: status === 'verified',
    statusAt: node.statusAt || 0,
    createdAt: node.createdAt
  };
}

/* 从存储 key 反解业务 id：'node:ARK-XXXX' → 'ARK-XXXX' */
function keyId(name) {
  const i = String(name).indexOf(':');
  return i >= 0 ? name.slice(i + 1) : String(name);
}

/* 节点正文 → 列表元数据（与写入时的 metadata 字段保持一致） */
function nodeMetaOf(d, id) {
  return {
    id: d.id || id,
    school: d.school || '',
    province: d.province || '',
    grade: d.grade || '',
    createdAt: Number(d.createdAt || 0),
    status: d.status || 'verified',
    statusNote: d.statusNote || ''
  };
}

/* 资料正文 → 列表元数据（与写入时的 metadata 字段保持一致） */
function docMetaOf(d, id) {
  return {
    id: d.id || id,
    kind: d.kind || 'study',
    province: d.province || '',
    grade: d.grade || '',
    owner: d.owner || '',
    createdAt: Number(d.createdAt || 0),
    size: Number(d.size || 0),
    sha: d.sha || '',
    version: Number(d.version || 1),
    chainId: d.chainId || d.id || id,
    superseded: d.superseded === true
  };
}

/**
 * 列表元数据补齐：metadata 残缺的对象回退读正文重建元数据。
 *
 * 为什么需要：存量对象（改造前写入的，以及 KV 写入额度用尽期间落地的）
 * 只有正文、没有列表 metadata。早先的实现直接按 metadata 取值，会出现
 * 「节点建好了但列表里没有」「资料分类全变成学习资料」「旧版本没被过滤」
 * 「指纹去重失效」等问题，根因都在这里。
 * 只对缺字段的对象发起读取，命中率足够低时不会拖慢列表接口。
 */
async function fillListMeta(env, keys, need, map) {
  const out = new Array(keys.length).fill(null);
  const todo = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const m = k.metadata;
    if (m && need(m)) out[i] = { ...m, id: m.id || keyId(k.name) };
    else todo.push(i);
  }
  const CHUNK = 12;
  for (let i = 0; i < todo.length; i += CHUNK) {
    const batch = todo.slice(i, i + CHUNK);
    await Promise.all(
      batch.map(async (idx) => {
        const k = keys[idx];
        const d = await kvxGet(env, k.name, 'json');
        // 正文都取不到：key 是已删除残留，不进入列表
        if (!d) return;
        out[idx] = map(d, keyId(k.name));
      })
    );
  }
  return out.filter((m) => !!m);
}

async function listNodes(env, limit) {
  const keys = [];
  let cursor;
  while (true) {
    const page = await kvxList(env, { prefix: 'node:', limit: 1000, cursor });
    for (const k of page.keys) keys.push(k);
    if (page.list_complete) break;
    cursor = page.cursor;
    if (keys.length >= 2000) break;
  }
  const metas = await fillListMeta(env, keys, (m) => !!m.status, nodeMetaOf);
  const out = [];
  for (const m of metas) {
    const st = m.status || 'verified';
    out.push({
      ...m,
      id: m.id,
      status: st,
      statusLabel: NODE_STATUS_LABEL[st] || '已认证',
      statusMsg: NODE_STATUS_MSG[st] || '',
      statusNote: m.statusNote || ''
    });
    if (out.length >= limit) break;
  }
  return out;
}

/* ---------------------------------------------------------------- 资料库 */

export async function listDocMetas(env, cap = 5000) {
  const keys = [];
  let cursor;
  while (true) {
    const page = await kvxList(env, { prefix: 'doc:', limit: 1000, cursor });
    for (const k of page.keys) keys.push(k);
    if (page.list_complete) break;
    cursor = page.cursor;
    if (keys.length >= cap * 2) break;
  }
  const metas = await fillListMeta(env, keys, (m) => !!m.kind, docMetaOf);
  const out = [];
  for (const m of metas) {
    // 被新版本取代的历史版本只留档可查，不进入资料库列表与统计
    if (m.superseded === true) continue;
    out.push({
      id: m.id,
      kind: m.kind || 'study',
      province: m.province || '',
      grade: m.grade || '',
      owner: m.owner || '',
      createdAt: Number(m.createdAt || 0),
      size: Number(m.size || 0),
      sha: m.sha || ''
    });
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * 维护：把缺失的列表元数据从正文回填到 R2（只写 R2，不动 KV 写入额度）。
 * 回填后列表与统计不再依赖请求期读正文，历史数据也恢复正确分类。
 */
export async function backfillListMeta(env) {
  const specs = [
    { name: 'node', prefix: 'node:', need: (m) => !!(m && m.status), map: nodeMetaOf },
    { name: 'doc', prefix: 'doc:', need: (m) => !!(m && m.kind), map: docMetaOf }
  ];
  const res = {};
  for (const spec of specs) {
    const page = await kvxList(env, { prefix: spec.prefix, limit: 1000 });
    const todo = page.keys.filter((k) => !spec.need(k.metadata));
    let filled = 0;
    let missing = 0;
    let failed = 0;
    for (const k of todo) {
      const d = await kvxGet(env, k.name, 'json');
      if (!d) {
        missing += 1;
        continue;
      }
      try {
        const ok = await kvxPutMeta(env, k.name, spec.map(d, keyId(k.name)));
        if (ok) filled += 1;
        else missing += 1;
      } catch (e) {
        failed += 1;
      }
    }
    res[spec.name] = { scanned: page.keys.length, pending: todo.length, filled, missing, failed };
  }
  return res;
}

async function hydrateDocs(env, ids) {
  const out = [];
  const CHUNK = 25;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    const rows = await Promise.all(slice.map((id) => kvxGet(env, 'doc:' + id, 'json')));
    for (const d of rows) if (d) out.push(d);
  }
  return out;
}

/* 「这份资料算不算我的」：网站管理员认全部，团队协作者只认自己上传的那一份，节点管理员认整个节点。
   团队模式下节点是一群人，不能再拿 nodeId 当成"所有者"来判定谁能替换、谁能看核查中的资料。 */
function ownerLike(s, doc) {
  if (!s || !doc) return false;
  if (s.role === 'platform') return true;
  if (s.role === 'member') return !!s.memberId && doc.uploaderId === s.memberId;
  return doc.owner === s.nodeId;
}

export function publicDoc(d) {
  return {
    id: d.id,
    title: d.title,
    kind: d.kind,
    kindLabel: LIB_KIND_LABEL[d.kind] || '学习资料',
    province: d.province,
    grade: d.grade,
    source: d.source,
    note: d.note || '',
    fileName: d.fileName,
    size: d.size,
    mime: d.mime || '',
    uploaderName: d.uploaderName,
    uploaderId: d.uploaderId || '',
    uploaderRole: d.uploaderRole,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt || d.createdAt,
    downloads: d.downloads || 0,
    sha: d.sha || '',
    version: Number(d.version || 1),
    chainId: d.chainId || d.id,
    prevId: d.prevId || '',
    superseded: !!d.superseded,
    supersededBy: d.supersededBy || '',
    copies: Number(d.copies || 0),
    copyOwners: Array.isArray(d.copyOwners) ? d.copyOwners : [],
    issueCount: Number(d.issueCount || 0),
    reportCount: Number(d.reportCount || 0),
    license: d.license || DEFAULT_LICENSE,
    licenseLabel: licenseOf(d.license).label,
    licenseBadge: licenseOf(d.license).badge,
    certCode: d.certCode || '',
    certAt: Number(d.certAt || 0),
    reviewHold: d.reviewHold ? { at: d.reviewHold.at, reason: d.reviewHoldReason || d.reviewHold.type || '版权核查' } : null,
    /* 正文隐形指纹：复制卡片文字时随文本一起被带走，可回站反查来源 */
    fp: fingerprintOf(d),
    identityUrl: `/d/${d.id}`,
    mine: false
  };
}

async function listLibrary(request, env, url) {
  const sess = await session(env, request);
  if (!sess) return json({ ok: false, error: '资料库仅对已登录的管理员开放，请先登入' }, 401);
  const viewer = sess.role === 'platform' ? 'platform' : sess.nodeId;
  const mark = (d) => ({
    ...publicDoc(d),
    mine: !!viewer && d.owner === viewer,
    /* 团队协作里"我上传的"精确到人：节点管理员看的是整个节点，协作者只认自己上传的那几份 */
    mineUpload: sess.role === 'member' ? !!sess.memberId && d.uploaderId === sess.memberId : !!viewer && d.owner === viewer
  });
  /* 先隐后核：核查中的资料只对网站管理员与上传者本人可见 */
  const canSeeHold = (d) => !d.reviewHold || sess.role === 'platform' || d.owner === viewer;
  const kind = String(url.searchParams.get('kind') || '').trim();
  const province = String(url.searchParams.get('province') || '').trim();
  const grade = String(url.searchParams.get('grade') || '').trim();
  const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 30, 1), 100);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);

  const all = await listDocMetas(env);
  const counts = {
    all: dedupCount(all),
    study: dedupCount(all.filter((m) => m.kind === 'study')),
    exam: dedupCount(all.filter((m) => m.kind === 'exam'))
  };

  let metas = all;
  if (kind && LIB_KINDS.includes(kind)) metas = metas.filter((m) => m.kind === kind);
  if (province) metas = metas.filter((m) => m.province === province || m.province === LIB_ANY_PROVINCE);
  if (grade) metas = metas.filter((m) => m.grade === grade || m.grade === LIB_ANY_GRADE);
  metas = metas.slice().sort((a, b) => b.createdAt - a.createdAt);

  // 内容指纹去重：同一 sha 视为同一份资料，只展示最新一条，其余记为副本
  const groups = [];
  const bySha = new Map();
  for (const m of metas) {
    const sha = m.sha || '';
    if (sha && bySha.has(sha)) {
      const g = bySha.get(sha);
      g.copies += 1;
      if (!g.owners.includes(m.owner)) g.owners.push(m.owner);
      continue;
    }
    const g = { meta: m, copies: 1, owners: [m.owner] };
    groups.push(g);
    if (sha) bySha.set(sha, g);
  }

  const decorate = (docs) => docs.map((d) => {
    const g = groups.find((x) => x.meta.id === d.id);
    if (!g) return d;
    return { ...d, copies: Math.max(g.copies - 1, 0), copyOwners: g.owners.filter((o) => o !== d.owner) };
  });

  if (q) {
    const docs = await hydrateDocs(env, groups.slice(0, 300).map((g) => g.meta.id));
    const hit = docs
      .filter((d) => !d.superseded)
      .filter(canSeeHold)
      .filter((d) => [d.title, d.source, d.note, d.fileName, d.uploaderName, d.province, d.grade].join(' ').toLowerCase().includes(q))
      .sort((a, b) => b.createdAt - a.createdAt);
    return json({ ok: true, total: hit.length, counts, docs: decorate(hit).slice(offset, offset + limit).map(mark) });
  }

  // KV 列表元数据存在复制延迟，用正文里的 superseded 兜一层：先取全部正文过滤，再分页，
  // 这样既不会让被替换的旧版本短暂露出，也不会出现 total 与实际可见条数不一致。
  const ids = groups.slice(0, 400).map((g) => g.meta.id);
  const known = new Set(ids);
  const recentIds = await kvxGet(env, 'lib:recent', 'json');
  const missing = Array.isArray(recentIds) ? recentIds.filter((id) => !known.has(id)).slice(0, 20) : [];
  /* 兜底校验：列表元数据可能滞后或残缺（kind 缺省成 study、地区/年级为空），
     recent 补齐又会把列表外的正文捞回来。这里统一按正文再筛一次，
     否则「学习资料」页会混进题库，前端看起来就像分类反了。 */
  const inScope = (d) =>
    (!kind || !LIB_KINDS.includes(kind) || d.kind === kind) &&
    (!province || d.province === province || d.province === LIB_ANY_PROVINCE) &&
    (!grade || d.grade === grade || d.grade === LIB_ANY_GRADE);
  const visible = (await hydrateDocs(env, ids.concat(missing)))
    .filter((d) => !d.superseded)
    .filter(canSeeHold)
    .filter(inScope);
  const order = new Map(ids.map((id, i) => [id, i]));
  /* 补齐进来的正文不在 order 里，必须排在末尾；早先用 -1 会把它们顶到最前面 */
  const rankOf = (id) => (order.has(id) ? order.get(id) : Number.MAX_SAFE_INTEGER);
  visible.sort((a, b) => {
    const oa = rankOf(a.id);
    const ob = rankOf(b.id);
    if (oa !== ob) return oa - ob;
    return b.createdAt - a.createdAt;
  });
  const docs = visible.slice(offset, offset + limit);
  return json({ ok: true, total: visible.length, counts, docs: decorate(docs).map(mark) });
}

function dedupCount(metas) {
  const set = new Set();
  let extra = 0;
  for (const m of metas) {
    if (m.sha) {
      if (set.has(m.sha)) continue;
      set.add(m.sha);
    }
    extra += 1;
  }
  return extra;
}

async function myLibrary(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const owner = s.role === 'platform' ? 'platform' : s.nodeId;
  const metas = (await listDocMetas(env))
    .filter((m) => m.owner === owner)
    .sort((a, b) => b.createdAt - a.createdAt);
  const topIds = metas.slice(0, 100).map((m) => m.id);
  const known = new Set(topIds);
  const recentIds = await kvxGet(env, 'lib:recent', 'json');
  const missing = Array.isArray(recentIds) ? recentIds.filter((id) => !known.has(id)).slice(0, 20) : [];
  const all = (await hydrateDocs(env, topIds.concat(missing))).filter((d) => !d.superseded && d.owner === owner);
  const order = new Map(topIds.map((id, i) => [id, i]));
  const rankOf = (id) => (order.has(id) ? order.get(id) : Number.MAX_SAFE_INTEGER);
  all.sort((a, b) => {
    const oa = rankOf(a.id);
    const ob = rankOf(b.id);
    if (oa !== ob) return oa - ob;
    return b.createdAt - a.createdAt;
  });
  return json({
    ok: true,
    total: Math.max(all.length, metas.length),
    docs: all.map((d) => ({
      ...publicDoc(d),
      mine: s.role !== 'member',
      mineUpload: s.role === 'member' ? !!s.memberId && d.uploaderId === s.memberId : true
    }))
  });
}

/* ------------------------------------------------------------ 上传与版本链公共流程 */

async function uploaderContext(env, s) {
  const ownerKey = s.role === 'platform' ? 'platform' : s.nodeId;
  let uploaderName = '网站管理员';
  let uploaderId = '';

  /* 团队协作者：资料的归属仍然挂在节点上（协作产生的内容属于整个节点团队），
     但署名与"谁上传的"记为协作者本人，方便节点管理员核对来源。 */
  if (s.role === 'member') {
    const chk = await memberValid(env, s);
    if (!chk.ok) {
      return { ok: false, resp: json({ ok: false, error: chk.error || '团队协作者身份已失效' }, 403) };
    }
    uploaderName = chk.member.name;
    uploaderId = chk.member.id;
  }

  if (s.role === 'node' || s.role === 'member') {
    // KV 跨区域复制存在短暂延迟，认证刚通过时重读两次，避免误判为待认证
    let node = await kvxGet(env, 'node:' + s.nodeId, 'json');
    for (let i = 0; i < 2 && node && (node.status || 'verified') !== 'verified'; i++) {
      await sleep(400);
      node = (await kvxGet(env, 'node:' + s.nodeId, 'json')) || node;
    }
    if (!node) return { ok: false, resp: json({ ok: false, error: '节点不存在' }, 404) };
    const st = node.status || 'verified';
    if (st !== 'verified') {
      return {
        ok: false,
        resp: json({ ok: false, error: NODE_STATUS_MSG[st] || '节点尚未通过认证，暂不能上传资料', code: 'node_' + st }, 403)
      };
    }
    if (s.role === 'node') uploaderName = node.school;
  }
  return { ok: true, ownerKey, uploaderName, uploaderId };
}

async function quotaState(env, ownerKey, role) {
  const limit = role === 'platform' ? UPLOAD_QUOTA_PLATFORM : UPLOAD_QUOTA_NODE;
  /* limit <= 0 视为不限额：不读不写配额 KV，避免消耗写额度 */
  if (!limit || limit <= 0) {
    return { limit: 0, unlimited: true, used: 0, left: Infinity, quotaKey: null };
  }
  const quotaKey = `quota:upload:${ownerKey}:${new Date().toISOString().slice(0, 10)}`;
  const used = Number((await kvxGet(env, quotaKey)) || 0);
  return { limit, unlimited: false, used, left: Math.max(0, limit - used), quotaKey };
}

function readDocFields(form) {
  return {
    title: String(form.get('title') || '').trim(),
    kind: String(form.get('kind') || '').trim(),
    province: String(form.get('province') || '').trim(),
    grade: String(form.get('grade') || '').trim(),
    source: String(form.get('source') || '').trim(),
    note: String(form.get('note') || '').trim(),
    /* 授权类型结构化：上传时必须声明自己对这份内容的权利来源 */
    license: String(form.get('license') || '').trim() || DEFAULT_LICENSE,
    licenseNote: String(form.get('licenseNote') || '').trim().slice(0, 200)
  };
}

function validateDocFields(f) {
  if (f.title.length < 2 || f.title.length > 80) return '资料标题需为 2–80 个字符';
  if (!LIB_KINDS.includes(f.kind)) return '请选择资料分类（学习资料 / 题库）';
  if (!PROVINCES.includes(f.province) && f.province !== LIB_ANY_PROVINCE) return '请选择有效的地区';
  if (!ALL_GRADES.includes(f.grade) && f.grade !== LIB_ANY_GRADE) return '请选择有效的年级';
  if (f.source.length < 2 || f.source.length > 120) return '请填写资料出处（2–120 个字符）';
  if (f.note.length > 300) return '补充说明请控制在 300 字以内';
  if (!LICENSE_IDS.includes(f.license)) return '请选择授权类型（原创 / 已获授权 / CC 协议 / 仅内部教学）';
  if (f.license === 'authorized' && f.licenseNote.length < 3) {
    return '选择「已获权利人授权」时请填写授权说明（授权方、方式或凭证，3–200 字）';
  }
  return '';
}

function extOf(name) {
  const lower = String(name || '').toLowerCase();
  return lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : '';
}

async function writeDocRecord(env, doc) {
  await kvxPut(env, 'doc:' + doc.id, JSON.stringify(doc), {
    metadata: {
      kind: doc.kind,
      province: doc.province,
      grade: doc.grade,
      owner: doc.owner,
      createdAt: doc.createdAt,
      size: doc.size,
      sha: doc.sha || '',
      version: Number(doc.version || 1),
      chainId: doc.chainId || doc.id,
      // 历史版本（已被新版本取代）不进入资料库列表与统计，仅可在版本记录中查看
      superseded: doc.superseded === true
    }
  });
  if (doc.superseded !== true) await pushRecent(env, doc.id);
}

// KV 的 list 结果有缓存延迟，刚上传的资料可能几十秒内不出现在列表里。
// 额外维护一份最近写入的 id 队列，列表接口用它补齐「刚传完却看不到」的情况。
async function pushRecent(env, id) {
  const key = 'lib:recent';
  let ids = await kvxGet(env, key, 'json');
  if (!Array.isArray(ids)) ids = [];
  ids = [id].concat(ids.filter((x) => x !== id)).slice(0, 40);
  await kvxPut(env, key, JSON.stringify(ids));
}

async function indexChain(env, chainId, id, prevId) {
  const key = 'chain:' + chainId;
  let ids = await kvxGet(env, key, 'json');
  if (!Array.isArray(ids) || !ids.length) ids = prevId ? [prevId] : [];
  if (!ids.includes(id)) ids.push(id);
  await kvxPut(env, key, JSON.stringify(ids));
}

/**
 * 统一的落库流程：配额 → 文件校验后的内容指纹 → R2 写入 → KV 记录 → 配额与统计
 * chain 为空表示首次上传；传入 chain 表示版本替换（新建一版并把旧版标记为历史）
 */
async function ingestFile(env, s, ctx, fields, file, chain, opts = {}) {
  // 风控：每日上传配额
  const quota = await quotaState(env, ctx.ownerKey, s.role);
  if (!quota.unlimited && quota.left <= 0) {
    await auditLog(env, 'quota.upload', `${ctx.ownerKey} 达到每日上传上限 ${quota.limit}`);
    return {
      ok: false,
      status: 429,
      code: 'quota',
      error: `今日上传数量已达上限（${quota.limit} 份），请明日再试`
    };
  }

  let buf;
  try {
    buf = await file.arrayBuffer();
  } catch {
    return { ok: false, status: 400, error: '文件读取失败，请重试' };
  }

  // 内容指纹：SHA-256 去重
  const sha = await sha256hex(buf);
  const shaKey = 'sha:' + sha;

  // 版本替换：新文件与当前版本字节完全一致时，替换没有意义
  if (chain && chain.anchorSha && chain.anchorSha === sha) {
    return { ok: false, status: 409, code: 'same_content', error: '新文件与当前版本内容完全相同，无需替换' };
  }

  const shaRec = (await kvxGet(env, shaKey, 'json')) || { docIds: [], createdAt: Date.now() };
  const prevIds = Array.isArray(shaRec.docIds) ? shaRec.docIds : [];
  if (prevIds.length) {
    const owns = await Promise.all(prevIds.slice(0, 10).map((x) => kvxGet(env, 'doc:' + x, 'json')));
    const mineSame = owns.find((d) => d && d.owner === ctx.ownerKey && d.id !== (chain ? chain.anchorId : ''));
    if (mineSame) {
      const v = Number(mineSame.version || 1);
      return {
        ok: false,
        status: 409,
        code: 'duplicate',
        error: `这份文件你已经上传过了（资料：${mineSame.title}${v > 1 ? ` · v${v}` : ''}），无需重复上传`
      };
    }
  }

  const id = genDocId();
  const key = 'doc/' + id;
  const fileName = String(file.name || 'document').slice(0, 160);
  const mime = file.type || 'application/octet-stream';
  const now = Date.now();
  const version = chain ? Number(chain.version || 2) : 1;
  const chainId = chain ? chain.chainId : id;

  await env.FILES.put(key, buf, {
    httpMetadata: {
      contentType: mime,
      contentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`
    },
    customMetadata: {
      title: fields.title.slice(0, 100),
      source: fields.source.slice(0, 150),
      uploader: ctx.uploaderName.slice(0, 60),
      version: String(version)
    }
  });

  const doc = {
    id,
    title: fields.title,
    kind: fields.kind,
    province: fields.province,
    grade: fields.grade,
    source: fields.source,
    note: fields.note,
    fileName,
    size: file.size,
    mime,
    sha,
    groupKey: sha,
    version,
    chainId,
    prevId: chain ? chain.prevId : '',
    superseded: false,
    supersededBy: '',
    replacedAt: 0,
    uploaderRole: s.role,
    uploaderName: ctx.uploaderName,
    uploaderId: ctx.uploaderId || '',
    owner: ctx.ownerKey,
    nodeId: s.nodeId || '',
    key,
    createdAt: now,
    updatedAt: now,
    downloads: 0,
    issueCount: 0,
    reportCount: 0,
    /* 授权类型结构化 + 原创存证 */
    license: fields.license || DEFAULT_LICENSE,
    licenseNote: fields.licenseNote || '',
    certCode: '',
    certAt: 0,
    /* 上传区自动入库时留下原始 R2 键，便于日后回溯这份资料是从哪条路径进来的 */
    davKey: opts.davKey || ''
  };

  /* 原创存证凭证：落盘时把内容指纹、服务器时间、上传者、站点签名定格下来，
     即使日后资料被删改，也能凭编号回到本站核验这份文件曾经的样子 */
  try {
    const cert = await issueCert(env, doc);
    doc.certCode = cert.code;
    doc.certAt = cert.at;
    doc.certSha = cert.sha;
  } catch (err) {
    console.error('cert_issue_failed', err && err.message);
  }

  await writeDocRecord(env, doc);
  await kvxPut(env, shaKey, JSON.stringify({ docIds: prevIds.concat(id), createdAt: shaRec.createdAt || now }));
  if (quota.quotaKey) {
    await kvxPut(env, quota.quotaKey, String(quota.used + 1), { expirationTtl: 172800 });
  }
  /* 上传区批量自动入库时走精简路径：不写站点计数、不写版本链，
     把每份资料的 KV 写入压到最低（文档记录 + 最近队列 + 内容指纹） */
  if (!opts.lean) {
    await bumpFiles(env, 1);
    await indexChain(env, chainId, id, doc.prevId);
    /* 入库回执邮件：同一个上传者 2 分钟内只发一封，批量上传不至于刷屏；
       上传区自动入库（lean）不发，避免一天几百封 */
    await mailDocNotice(env, doc, 'ingested');
    /* 新资料订阅推送：命中「年级 / 类型 / 学科」条件的账号收到一封；
       与上传区 lean 入库一样不推，避免批量上传把订阅者邮箱刷爆 */
    await mailDocFeed(env, doc);
  }

  return { ok: true, doc, copies: prevIds.length };
}

/* ------------------------------------------------------------ 上传区自动入库
   上传区（WebDAV 的 R2 dav/ 前缀）只是暂存盘。这里把里面的文件按目录约定归类后，
   交给 ingestFile 走与网页上传完全相同的落库链路（指纹去重、原创存证、许可声明、出处），
   区别只有两点：身份固定为平台（免配额），以及走 lean 精简写入省 KV。 */

const DAV_INGEST_LIMITS = {
  PROVINCES,
  GRADES: ALL_GRADES,
  ANY_PROVINCE: LIB_ANY_PROVINCE,
  ANY_GRADE: LIB_ANY_GRADE,
  EXT_ALLOW: UPLOAD_EXT_ALLOW,
  MAX_BYTES: MAX_UPLOAD_BYTES
};

async function ingestFromUploadArea(env, parsed, file, opts = {}) {
  const s = { role: 'platform', nodeId: '', memberId: '' };
  const ctx = { ownerKey: 'platform', uploaderName: '上传区自动入库', uploaderId: '' };
  return ingestFile(
    env,
    s,
    ctx,
    {
      title: parsed.title,
      kind: parsed.kind,
      province: parsed.province,
      grade: parsed.grade,
      source: parsed.source,
      note: parsed.note,
      license: parsed.license || DEFAULT_LICENSE,
      licenseNote: parsed.licenseNote || ''
    },
    file,
    null,
    opts
  );
}

/* 入库成功后在拓扑上打一次脉冲，让「有资料进来了」这件事在节点图上可见 */
async function davIngestPulse(env, doc) {
  await liveEventPush(env, {
    nodeId: '',
    type: 'upload',
    kind: doc.kind,
    grade: doc.grade
  });
}

async function davIngest(request, env, method) {
  const sess = await session(env, request);
  if (!sess) return json({ ok: false, error: '请先登入' }, 401);
  if (sess.role !== 'platform') return json({ ok: false, error: '上传区入库仅网站管理员可执行' }, 403);

  let opts = { dryRun: method === 'GET' };
  if (method === 'POST') {
    const body = await readJson(request);
    opts = { dryRun: body.dryRun === true, max: Number(body.max) || undefined };
  }

  const report = await autoIngestUploadArea(
    env,
    { ingest: ingestFromUploadArea, limits: DAV_INGEST_LIMITS, onIngested: davIngestPulse },
    opts
  );

  if (!opts.dryRun && report.ingested > 0) {
    await auditLog(env, 'dav.ingest', `上传区自动入库 ${report.ingested} 份，待处理 ${report.remaining} 份`);
  }

  const last = await readIngestStatus(env);
  return json({
    ...report,
    lastRun: last && last.at ? last.at : 0,
    lastIngested: last ? Number(last.ingested || 0) : 0,
    kinds: DAV_INGEST_LABEL
  });
}

async function uploadLibrary(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入后再上传资料' }, 401);
  // 批量上传为逐份串行提交（单次请求只带一个文件，避免超出 Workers 请求体上限）
  if (await tooMany(env, request, 'upload', 80, 600)) {
    return json({ ok: false, error: '上传过于频繁，请稍后再试' }, 429);
  }

  const ctx = await uploaderContext(env, s);
  if (!ctx.ok) return ctx.resp;

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: '上传数据格式不正确' }, 400);
  }

  const fields = readDocFields(form);
  const ferr = validateDocFields(fields);
  if (ferr) return json({ ok: false, error: ferr }, 400);

  const file = form.get('file');
  if (!file || typeof file === 'string' || !file.size) return json({ ok: false, error: '请选择要上传的文件' }, 400);
  if (file.size > MAX_UPLOAD_BYTES) {
    return json({ ok: false, error: `单个文件不能超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB` }, 400);
  }
  const ext = extOf(file.name);
  if (!UPLOAD_EXT_ALLOW.includes(ext)) {
    await auditLog(env, 'block.ext', `${ctx.ownerKey} 尝试上传 ${ext || '(无扩展名)'}`);
    return json({ ok: false, error: '不支持该文件类型，请上传 PDF / Word / PPT / Excel / 图片 / 压缩包等常见格式' }, 400);
  }

  const r = await ingestFile(env, s, ctx, fields, file, null);
  if (!r.ok) return json({ ok: false, error: r.error, code: r.code }, r.status || 400);

  const copies = Number(r.copies || 0);
  if (copies) await auditLog(env, 'dedup.copy', `${ctx.ownerKey} 上传了已存在的同一份文件 ${r.doc.id}`);

  return json({
    ok: true,
    dupeGroup: copies > 0,
    copies,
    doc: { ...publicDoc(r.doc), mine: s.role !== 'member', mineUpload: true, copies }
  });
}

/* ------------------------------------------------------------ 资料版本链与直接替换 */

async function replaceLibrary(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入后再替换资料' }, 401);
  if (await tooMany(env, request, 'upload', 80, 600)) {
    return json({ ok: false, error: '上传过于频繁，请稍后再试' }, 429);
  }

  const id = decodeURIComponent(p.slice('/library/'.length, p.length - '/replace'.length)).replace(/\/$/, '');
  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在或已被撤下' }, 404);

  const ctx = await uploaderContext(env, s);
  if (!ctx.ok) return ctx.resp;
  /* 团队协作者只能替换自己上传的那一份，别人的资料连版本入口都不给 */
  if (s.role === 'member') {
    if (!doc.uploaderId || doc.uploaderId !== s.memberId) {
      return json({ ok: false, error: '只能替换自己上传的资料，其他协作者与节点管理员的资料请勿改动', code: 'not_yours' }, 403);
    }
  } else if (s.role !== 'platform' && doc.owner !== ctx.ownerKey) {
    return json({ ok: false, error: '只能替换自己上传的资料' }, 403);
  }
  if (doc.superseded) {
    return json({ ok: false, error: '该版本已被更新的版本取代，请在最新版本上操作', code: 'superseded' }, 409);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: '上传数据格式不正确' }, 400);
  }

  // 版本替换沿用原资料的分类信息，允许同时更新标题、出处，变更说明必填
  const raw = readDocFields(form);
  const fields = {
    title: raw.title || doc.title,
    kind: LIB_KINDS.includes(raw.kind) ? raw.kind : doc.kind,
    province: raw.province || doc.province,
    grade: raw.grade || doc.grade,
    source: raw.source || doc.source,
    note: raw.note,
    /* 替换版本默认沿用原授权类型，只有显式传了新值才改 */
    license: form.get('license') && LICENSE_IDS.includes(raw.license) ? raw.license : doc.license || DEFAULT_LICENSE,
    licenseNote: raw.licenseNote || doc.licenseNote || ''
  };
  const ferr = validateDocFields(fields);
  if (ferr) return json({ ok: false, error: ferr }, 400);
  if (fields.note.length < 2) return json({ ok: false, error: '请填写本次替换的变更说明（2–300 字）' }, 400);

  const file = form.get('file');
  if (!file || typeof file === 'string' || !file.size) return json({ ok: false, error: '请选择新版本文件' }, 400);
  if (file.size > MAX_UPLOAD_BYTES) {
    return json({ ok: false, error: `单个文件不能超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB` }, 400);
  }
  const ext = extOf(file.name);
  if (!UPLOAD_EXT_ALLOW.includes(ext)) {
    await auditLog(env, 'block.ext', `${ctx.ownerKey} 尝试上传 ${ext || '(无扩展名)'}`);
    return json({ ok: false, error: '不支持该文件类型，请上传 PDF / Word / PPT / Excel / 图片 / 压缩包等常见格式' }, 400);
  }

  const chain = {
    chainId: doc.chainId || doc.id,
    version: Number(doc.version || 1) + 1,
    prevId: doc.id,
    anchorId: doc.id,
    anchorSha: doc.sha || ''
  };

  const r = await ingestFile(env, s, ctx, fields, file, chain);
  if (!r.ok) return json({ ok: false, error: r.error, code: r.code }, r.status || 400);

  // 旧版本留档：文件与下载记录保留，仅从列表与统计中隐去
  doc.superseded = true;
  doc.supersededBy = r.doc.id;
  doc.replacedAt = Date.now();
  await writeDocRecord(env, doc);
  await auditLog(env, 'library.replace', `${ctx.ownerKey} ${doc.id} v${chain.version - 1} -> ${r.doc.id} v${chain.version}`);

  /* 下载过旧版本的账号继承到新版本上，下次 v+1 还能继续提醒 */
  if (Array.isArray(doc.dlUsers) && doc.dlUsers.length) {
    r.doc.dlUsers = doc.dlUsers.slice(0, 200);
    await writeDocRecord(env, r.doc).catch(() => {});
  }
  /* 资料更新提醒：给下载过旧版本的人各发一封，失败只打日志、不影响替换结果 */
  await mailDocUpdate(env, doc, { version: chain.version, note: fields.note }).catch((err) =>
    console.error('doc_update_notice_failed', err && err.message)
  );

  return json({
    ok: true,
    replaced: doc.id,
    doc: { ...publicDoc(r.doc), mine: s.role !== 'member', mineUpload: true },
    previous: publicDoc(doc)
  });
}

async function libraryVersions(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '资料库仅对已登录的管理员开放，请先登入' }, 401);

  const id = decodeURIComponent(p.slice('/library/'.length, p.length - '/versions'.length)).replace(/\/$/, '');
  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在或已被撤下' }, 404);

  const chainId = doc.chainId || doc.id;
  let ids = await kvxGet(env, 'chain:' + chainId, 'json');
  if (!Array.isArray(ids) || !ids.length) ids = doc.prevId ? [doc.prevId, doc.id] : [doc.id];
  if (!ids.includes(doc.id)) ids.push(doc.id);

  const docs = (await hydrateDocs(env, ids)).filter(Boolean);
  if (!docs.some((d) => d.id === doc.id)) docs.push(doc);
  docs.sort((a, b) => Number(a.version || 1) - Number(b.version || 1));

  const viewer = s.role === 'platform' ? 'platform' : s.nodeId;
  const rows = docs.map((d) => ({
    ...publicDoc(d),
    current: !d.superseded,
    mine: s.role !== 'member' && d.owner === viewer,
    mineUpload: s.role === 'member' ? !!s.memberId && d.uploaderId === s.memberId : d.owner === viewer
  }));
  return json({
    ok: true,
    chainId,
    total: rows.length,
    versions: rows,
    current: rows.find((x) => x.current) || rows[rows.length - 1] || null
  });
}

async function quotaInfo(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const ownerKey = s.role === 'platform' ? 'platform' : s.nodeId;
  const q = await quotaState(env, ownerKey, s.role);
  if (q.unlimited) {
    return json({ ok: true, unlimited: true, limit: null, used: null, left: null });
  }
  return json({ ok: true, unlimited: false, limit: q.limit, used: q.used, left: q.left });
}

/**
 * 下载第一步：校验身份与风险，签发 5 分钟有效的签名直链。
 * 真正的字节流出在 /files/:id 完成，链接一旦转发或过期就失效，
 * 搜索引擎也无法把它当成可缓存的文件地址收录。
 */
async function downloadLibrary(request, env, p) {
  const sess = await session(env, request);
  if (!sess) return json({ ok: false, error: '资料库仅对已登录的管理员开放，请先登入' }, 401);
  if (await tooMany(env, request, 'download', 90, 60)) {
    return json({ ok: false, error: '下载过于频繁，请稍后再试' }, 429);
  }
  const id = decodeURIComponent(p.slice('/library/'.length, p.length - '/download'.length)).replace(/\/$/, '');
  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在或已被撤下' }, 404);

  const scope = sess.role === 'platform' ? 'platform' : String(sess.nodeId || '');
  const isOwner = ownerLike(sess, doc);
  if (doc.reviewHold && !isOwner) {
    return json(
      {
        ok: false,
        code: 'review_hold',
        error: '该资料正在版权核查中，暂时无法下载。如确需使用，请联系站点管理员说明用途'
      },
      423
    );
  }

  /* 批量抓取告警：同一账号 + 同一 IP 十分钟内过量取件即冷却 */
  const guard = await downloadGuard(env, request, scope, sess.role);
  if (guard.blocked) {
    if (guard.alert) await raiseAlert(env, guard.alert);
    return json(
      {
        ok: false,
        code: 'download_cooldown',
        coolFor: guard.coolFor,
        error: `下载过于密集（10 分钟内 ${guard.count} 份），已临时冷却 ${Math.max(1, Math.ceil(guard.coolFor / 60))} 分钟。若为教学批量取用，请联系管理员报备`
      },
      429
    );
  }

  const lic = await grantOf(env, doc.id, scope);
  const ticket = await makeTicket(env, doc, sess, lic);
  return json({
    ok: true,
    url: ticket.url,
    token: ticket.token,
    expiresIn: ticket.expiresIn,
    expiresAt: ticket.exp * 1000,
    traceCode: ticket.traceCode,
    lic,
    license: doc.license || DEFAULT_LICENSE,
    licenseLabel: licenseOf(doc.license).label,
    licenseNotice: licenseNotice(doc.license),
    certCode: doc.certCode || '',
    fileName: doc.fileName || '',
    size: doc.size || 0
  });
}

/** 下载第二步：凭签名直链取件，并把本次下载身份烙进 PDF 水印 */
async function serveSignedFile(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ ok: false, error: '请求方式不正确' }, 405);
  }
  const raw = decodeURIComponent(url.pathname.slice('/files/'.length));
  const id = raw.replace(/\/+$/, '');
  if (!/^[A-Za-z0-9]{4,40}$/.test(id)) return json({ ok: false, error: '文件地址不正确' }, 404);

  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在或已被撤下' }, 404);

  const sess = await session(env, request);
  if (!sess) return json({ ok: false, error: '下载链接需要在登录状态下打开，请先登入' }, 401);

  const scope = sess.role === 'platform' ? 'platform' : String(sess.nodeId || '');
  const isOwner = ownerLike(sess, doc);
  if (doc.reviewHold && !isOwner) {
    return json({ ok: false, code: 'review_hold', error: '该资料正在版权核查中，暂时无法下载' }, 423);
  }

  const lic = url.searchParams.get('lic') || '';
  const chk = await readTicket(env, doc, url.searchParams.get('t') || '', sess, lic);
  if (!chk.ok) return json({ ok: false, error: chk.error }, 403);

  const obj = await env.FILES.get(doc.key);
  if (!obj) return json({ ok: false, error: '文件存储异常，暂时无法下载' }, 404);

  doc.downloads = (doc.downloads || 0) + 1;
  /* 水印里的"谁下的"要能落到人：协作者记成 M-<成员编号>，节点管理员记 NODE 编号 */
  const who =
    sess.role === 'platform'
      ? 'PLATFORM'
      : sess.role === 'member'
        ? `M-${String(sess.memberId || '').slice(0, 12)}`
        : String(sess.nodeId || 'NODE');
  const trace = traceTag({
    who,
    via: 'signed-link',
    docId: doc.id,
    seq: doc.downloads,
    lic: chk.lic || '',
    cert: doc.certCode || ''
  });
  // 保留最近 8 次下载的追踪码：PDF 里的水印码可由此反查到下载者与时间
  const dlRec = Array.isArray(doc.dlTrace) ? doc.dlTrace : [];
  dlRec.unshift({ code: trace.code, who: trace.who, via: 'signed-link', at: trace.iso });
  doc.dlTrace = dlRec.slice(0, 8);
  /* 拓扑页的实时脉冲：有人下载时立刻点亮该节点，只留心跳、不动计数 */
  await liveEventPush(env, {
    /* 平台仓的资料没有归属学校，统一记成空 nodeId，前端落在全国锚点 */
    nodeId: doc.owner && doc.owner !== 'platform' ? doc.owner : '',
    type: 'download',
    kind: doc.kind || 'study',
    t: Date.now()
  });

  /* 下载计数（晨报要看）与「谁下过这份资料」（资料更新提醒要用）：
     计数按 +08:00 日键单独写 R2；下载者名单随这次 doc 写入一并落盘 */
  await noteDownload(env).catch(() => {});
  const dlUid = opsUidOf(sess);
  if (dlUid && !isOwner) noteDocDownloader(env, doc, dlUid);
  await writeDocRecord(env, doc);

  return serveDocFile(env, doc, obj, trace);
}

async function deleteLibrary(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const id = decodeURIComponent(p.slice('/library/'.length)).replace(/\/$/, '');
  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在' }, 404);
  /* 团队协作者没有撤下权限：这是本次团队模式最需要守住的一条线 */
  if (s.role === 'member') {
    return json({ ok: false, error: '团队协作者不能撤下资料，如需下架请联系节点管理员', code: 'member_denied' }, 403);
  }
  const allowed = s.role === 'platform' || (s.role === 'node' && doc.owner === s.nodeId);
  if (!allowed) return json({ ok: false, error: '只能撤下自己上传的资料' }, 403);

  try {
    await env.FILES.delete(doc.key);
  } catch (err) {
    console.error('r2_delete_failed', err && err.message);
  }
  await kvxDel(env, 'doc:' + id);
  if (doc.sha) {
    const rec = await kvxGet(env, 'sha:' + doc.sha, 'json');
    if (rec && Array.isArray(rec.docIds)) {
      const left = rec.docIds.filter((x) => x !== id);
      if (left.length) await kvxPut(env, 'sha:' + doc.sha, JSON.stringify({ ...rec, docIds: left }));
      else await kvxDel(env, 'sha:' + doc.sha);
    }
  }
  // 版本链：从链索引中摘除；若撤下的是当前版本，则把上一版本恢复为当前版本
  const chainId = doc.chainId || doc.id;
  const chainIds = await kvxGet(env, 'chain:' + chainId, 'json');
  const leftChain = Array.isArray(chainIds) ? chainIds.filter((x) => x !== id) : [];
  if (leftChain.length) await kvxPut(env, 'chain:' + chainId, JSON.stringify(leftChain));
  else await kvxDel(env, 'chain:' + chainId);

  let promoted = '';
  if (!doc.superseded && doc.prevId) {
    const prev = await kvxGet(env, 'doc:' + doc.prevId, 'json');
    if (prev) {
      prev.superseded = false;
      prev.supersededBy = '';
      await writeDocRecord(env, prev);
      promoted = prev.id;
    }
  }

  await bumpFiles(env, -1);
  await auditLog(env, 'library.delete', `${doc.owner} 撤下 ${id}${promoted ? ' 并恢复 ' + promoted : ''}`);
  return json({ ok: true, id, promoted });
}

async function bumpFiles(env, delta) {
  const cur = Number((await kvxGet(env, 'stat:files')) || 0);
  await kvxPut(env, 'stat:files', String(Math.max(0, cur + delta)));
}

function genDocId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(10);
  crypto.getRandomValues(buf);
  let out = '';
  for (const b of buf) out += alphabet[b % alphabet.length];
  return 'D' + out;
}

/* ---------------------------------------------------------------- 密码与签名 */

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt, PBKDF2_ITER);
  return `pbkdf2$${PBKDF2_ITER}$${b64url(salt)}$${b64url(bits)}`;
}

async function verifyPassword(password, stored) {
  try {
    const [scheme, iter, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'pbkdf2') return false;
    const salt = b64urlDecode(saltB64);
    const bits = await pbkdf2(password, salt, Number(iter) || PBKDF2_ITER);
    return safeEqual(b64url(new Uint8Array(bits)), hashB64);
  } catch {
    return false;
  }
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return new Uint8Array(bits);
}

async function makeToken(env, payload) {
  const body = b64url(enc.encode(JSON.stringify({ ...payload, exp: Date.now() + SESSION_TTL_MS })));
  return `${body}.${await sign(env, body)}`;
}

export async function session(env, request) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  if (!safeEqual(sig, await sign(env, body))) return null;
  try {
    const payload = JSON.parse(dec.decode(b64urlDecode(body)));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

async function sign(env, data) {
  const secret = env.SESSION_SECRET || 'niliu-ark-dev-only-secret-SET-SESSION_SECRET-IN-PROD';
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64url(new Uint8Array(sig));
}

/* ---------------------------------------------------------------- 工具 */

export // 限流：内存滑动窗口为主，只有真正触发限流时才往 KV 写一条封禁标记。
// 这样正常请求不再产生 KV 写入（写额度按次计费，原先每请求都写一次太奢侈）。
const RL_MEM = new Map();

function rlSweep(now) {
  if (RL_MEM.size < 4000) return;
  for (const [k, v] of RL_MEM) {
    if (v.resetAt <= now) RL_MEM.delete(k);
  }
}

async function tooMany(env, request, bucket, limit, windowSec) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const banKey = `ban:${bucket}:${ip}`;
  const now = Date.now();
  const memKey = `${bucket}:${ip}`;

  // 1) KV 封禁标记：仅读，不写
  try {
    const banned = await kvxGet(env, banKey);
    if (banned) return true;
  } catch (err) {
    console.error('ratelimit_read_degraded', err && err.message);
  }

  // 2) 内存计数
  let rec = RL_MEM.get(memKey);
  if (!rec || rec.resetAt <= now) {
    rec = { count: 0, resetAt: now + windowSec * 1000 };
    RL_MEM.set(memKey, rec);
    rlSweep(now);
  }
  rec.count += 1;
  if (rec.count <= limit) return false;

  // 3) 超限才落一次封禁标记，TTL 覆盖整个窗口
  try {
    await kvxPut(env, banKey, '1', { expirationTtl: Math.max(windowSec * 2, 60) });
  } catch (err) {
    console.error('ratelimit_ban_degraded', err && err.message);
  }
  return true;
}

export function safeEqual(a, b) {
  const A = enc.encode(String(a));
  const B = enc.encode(String(b));
  if (A.length !== B.length) return false;
  let diff = 0;
  for (let i = 0; i < A.length; i++) diff |= A[i] ^ B[i];
  return diff === 0;
}

export function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

/* ---------------------------------------------------------------- 运营自动化依赖注入 */

/**
 * ops.js 不反向 import index.js（那样会形成循环依赖），
 * 站点数据能力统一打包成 deps 注入：晨报、简报、自检、遥控都读这一份。
 */
function opsDeps() {
  return {
    listNodes: (env, limit) => listNodes(env, limit),
    listDocMetas: (env, cap) => listDocMetas(env, cap),
    ingestStatus: (env) => readIngestStatus(env),
    ingestOnce: (env) =>
      autoIngestUploadArea(
        env,
        { ingest: ingestFromUploadArea, limits: DAV_INGEST_LIMITS, onIngested: davIngestPulse },
        { max: 8 }
      )
  };
}

/* 会话 → 邮件通知 uid，规则与 mail.js 的 uidOf 保持一致：
   平台 p / 节点 n:ARK-XXXX / 团队成员 m:ARK-XXXX:<memberId> */
function opsUidOf(s) {
  if (!s) return '';
  if (s.role === 'platform') return 'p';
  if (s.role === 'member') return 'm:' + s.nodeId + ':' + s.memberId;
  return 'n:' + s.nodeId;
}
