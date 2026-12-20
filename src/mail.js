/**
 * 站内邮件通道 —— 对接用户自建的邮箱系统（example.com / cloud-mail）
 *
 * 存储模型（一律只写 R2，绝不消耗 KV 写入额度）：
 *   邮件绑定   mailbind:<uid>   → { email, verifiedAt, at }
 *   邮箱验证码 mailcode:<uid>   → { code, email, exp, tries, at }（10 分钟过期）
 * 其中 uid 与私信模块保持一致：
 *   platform → 'p'，节点管理员 → 'n:ARK-XXXX'，团队协作者 → 'm:ARK-XXXX:<memberId>'
 *
 * 发信凭据（Cloudflare Secrets，不进代码、不进 KV）：
 *   MAIL_ACCOUNT_EMAIL     发信账号邮箱
 *   MAIL_ACCOUNT_PASSWORD  发信账号密码
 *   MAIL_ACCOUNT_ID        发信账号 accountId（可选，默认 38）
 *   MAIL_ACCOUNT_NAME      发件人显示名（可选）
 *
 * 发信契约（实测自建邮箱 /api/email/send 的真实要求）：
 *   - 先 POST /api/login { email, password } 换 JWT，token 放 authorization 头
 *   - 再 POST /api/email/send，accountId / receiveEmail / subject / content 必传
 *   - attachments / cc / bcc 必须显式传空数组，否则云端读取 .length 会 500
 * token 只缓存在当前 Worker 实例内存里，不落任何存储。
 */

import { kvxGet, kvxPut, kvxPutR2, kvxDel, kvxList } from './kvx.js';
import { auditLog } from './features.js';

const MAIL_BASE = 'https://mail.example.com';
const PLATFORM_UID = 'p';
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_MAX_TRY = 5;
const RESEND_GAP_MS = 60 * 1000;
const TOKEN_TTL_MS = 25 * 60 * 1000;

/* ---------------------------------------------------------------- 工具 */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch (e) {
    return null;
  }
}

function uidOf(s) {
  if (!s) return '';
  if (s.role === 'platform') return PLATFORM_UID;
  if (s.role === 'node') return 'n:' + String(s.nodeId || '');
  if (s.role === 'member') return 'm:' + String(s.nodeId || '') + ':' + String(s.memberId || '');
  return '';
}

function validEmail(raw) {
  const e = String(raw || '').trim();
  if (!e || e.length > 100) return '';
  return /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(e)
    ? e.toLowerCase()
    : '';
}

function maskEmail(e) {
  const s = String(e || '');
  const i = s.indexOf('@');
  if (i < 1) return s;
  const head = s.slice(0, Math.min(2, i));
  return head + '***' + s.slice(i);
}

function genCode() {
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  let out = '';
  for (const b of buf) out += String(b % 10);
  return out;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ---------------------------------------------------------------- 发信 */

let tokenCache = { token: '', exp: 0 };

export function mailConfigured(env) {
  return !!(env && env.MAIL_ACCOUNT_EMAIL && env.MAIL_ACCOUNT_PASSWORD);
}

async function mailToken(env) {
  const now = Date.now();
  if (tokenCache.token && tokenCache.exp > now) return tokenCache.token;
  const res = await fetch(MAIL_BASE + '/api/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json, text/plain, */*',
      'User-Agent': 'niliu-ark/1.0 (+https://ark.example.com)'
    },
    body: JSON.stringify({
      email: String(env.MAIL_ACCOUNT_EMAIL || '').trim(),
      password: String(env.MAIL_ACCOUNT_PASSWORD || '')
    })
  });
  const data = await res.json().catch(() => null);
  const token = data && data.data && data.data.token;
  if (!res.ok || !token) {
    throw new Error('邮件通道登录失败：' + String((data && data.message) || res.status));
  }
  tokenCache = { token, exp: now + TOKEN_TTL_MS };
  return token;
}

/**
 * 发一封站内邮件。to 可以是字符串或数组。
 * 失败抛错，调用侧决定是静默还是告诉用户。
 */
export async function mailSend(env, opts) {
  const o = opts || {};
  const list = (Array.isArray(o.to) ? o.to : [o.to]).map(validEmail).filter(Boolean);
  if (!list.length) throw new Error('收件邮箱无效');
  if (!mailConfigured(env)) throw new Error('邮件通道尚未配置');

  const accountId = Number(env.MAIL_ACCOUNT_ID || 0) || 0;
  const name = String(env.MAIL_ACCOUNT_NAME || '逆流-方舟').slice(0, 60);
  const token = await mailToken(env);

  const payload = {
    accountId,
    name,
    receiveEmail: list,
    subject: String(o.subject || '逆流-方舟通知').slice(0, 200),
    content: String(o.html || ''),
    text: String(o.text || ''),
    attachments: [],
    cc: [],
    bcc: []
  };

  const res = await fetch(MAIL_BASE + '/api/email/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json, text/plain, */*',
      authorization: token,
      'User-Agent': 'niliu-ark/1.0 (+https://ark.example.com)'
    },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.code !== 200) {
    // token 失效就清缓存，下次重新登录（不重试，避免放大请求）
    tokenCache = { token: '', exp: 0 };
    throw new Error('发信失败：' + String((data && data.message) || res.status));
  }
  return { ok: true, emailId: (data.data && data.data[0] && data.data[0].emailId) || 0 };
}

/* ---------------------------------------------------------------- 绑定 */

function bindKey(uid) {
  return 'mailbind:' + uid;
}

function codeKey(uid) {
  return 'mailcode:' + uid;
}

export async function bindOf(env, uid) {
  if (!uid) return null;
  const rec = await kvxGet(env, bindKey(uid), 'json');
  if (!rec || !rec.email) return null;
  return rec;
}

function bindJson(rec) {
  if (!rec) return { bound: false, email: '', emailMasked: '', verifiedAt: 0, prefs: normPrefs(null) };
  return {
    bound: true,
    email: rec.email,
    emailMasked: maskEmail(rec.email),
    verifiedAt: Number(rec.verifiedAt || rec.at || 0),
    prefs: prefsOf(rec)
  };
}

/* 通知开关：dm=私信到达提醒，ann=公告订阅推送，sys=资料审核/账号安全，upd=资料更新提醒，
   feed=新资料订阅推送（按年级/类型/学科条件，规则见下方「新资料订阅」） */
const PREF_KEYS = ['dm', 'ann', 'sys', 'upd', 'feed'];
const PREF_DEFAULT = { dm: true, ann: true, sys: true, upd: true, feed: true };

function normPrefs(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const k of PREF_KEYS) out[k] = p[k] === false ? false : PREF_DEFAULT[k];
  return out;
}

function prefsOf(rec) {
  return normPrefs(rec && rec.prefs);
}

/* 绑定关系落 R2 时顺带把邮箱与开关写进 customMetadata，
   这样公告群发只读一次列表元数据，不必逐个取正文。 */
async function putBind(env, uid, rec) {
  await kvxPutR2(env, bindKey(uid), JSON.stringify(rec), {
    metadata: { email: rec.email, prefs: normPrefs(rec.prefs), at: Number(rec.at || 0) }
  });
}

/* 统一的邮件模板：与站点视觉一致，邮件客户端也能正常降级显示 */
export function mailTemplate(title, lines, opts) {
  const o = opts || {};
  const rows = (lines || []).map((l) => `<p style="margin:0 0 10px;line-height:1.8">${l}</p>`).join('');
  const codeBlock = o.code
    ? `<div style="margin:18px 0;padding:14px 18px;border-radius:12px;background:#0f172a;color:#e2e8f0;font-size:26px;letter-spacing:8px;font-weight:700;text-align:center">${esc(o.code)}</div>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:24px;background:#f1f5f9;font-family:-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0">
    <div style="padding:18px 24px;background:#0b1220;color:#f8fafc;font-size:15px;letter-spacing:1px">逆流 · 方舟</div>
    <div style="padding:24px">
      <h2 style="margin:0 0 14px;font-size:19px;color:#0f172a">${esc(title)}</h2>
      <div style="font-size:14px;color:#334155">${rows}</div>
      ${codeBlock}
      <p style="margin:20px 0 0;font-size:12px;color:#94a3b8;line-height:1.7">本邮件由逆流-方舟资料站自动发送，请勿直接回复。若非本人操作，请忽略本邮件。</p>
    </div>
    <div style="padding:14px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#94a3b8">https://ark.example.com</div>
  </div>
</body></html>`;
}

/* ---------------------------------------------------------------- 联动通知
   四类联动都从这里出去：私信到达提醒、公告订阅推送、资料审核通知、邮箱找回密码。
   全部只写 R2（绑定关系、验证码、去重标记），不碰 KV 写入额度；
   任何一个通知失败都只打日志，绝不阻断主流程（发私信、上传、审核照常成功）。
*/

const DM_NOTICE_TTL = 300;          /* 同一会话 5 分钟内只提醒一次 */
const DOC_NOTICE_TTL = 120;         /* 资料入库回执 2 分钟内只发一封 */
const RESET_TTL_MS = 15 * 60 * 1000;
const RESET_MAX_TRY = 5;
const BROADCAST_MAX = 400;
const BATCH_SIZE = 20;

function fmtTime(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/* 单账号通知：查绑定、看开关、发信，全程不抛错 */
export async function mailNotice(env, uid, opts) {
  const o = opts || {};
  try {
    if (!uid || !mailConfigured(env)) return false;
    /* 邮件遥控的 MUTE 指令会在 R2 写 mute:<uid>，所有单账号通知统一在这里拦掉 */
    const muted = await kvxGet(env, 'mute:' + uid, 'json');
    if (muted && muted.at) return false;
    const rec = await bindOf(env, uid);
    if (!rec) return false;
    const kind = PREF_KEYS.includes(o.kind) ? o.kind : 'sys';
    if (!prefsOf(rec)[kind]) return false;
    await mailSend(env, {
      to: rec.email,
      subject: String(o.subject || '【逆流-方舟】站内通知'),
      html: mailTemplate(String(o.title || o.subject || '站内通知'), o.lines || [], { code: o.code })
    });
    return true;
  } catch (err) {
    console.error('mail_notice_failed', uid, String((err && err.message) || err));
    return false;
  }
}

/* 群发：先按 customMetadata 判定开关与邮箱，缺失才回读正文 */
export async function mailBroadcast(env, opts) {
  const o = opts || {};
  const kind = PREF_KEYS.includes(o.kind) ? o.kind : 'ann';
  if (!mailConfigured(env)) return { sent: 0, failed: 0, targets: 0 };

  let items = [];
  try {
    const r = await kvxList(env, { prefix: 'mailbind:', kv: false });
    items = (r && r.keys) || [];
  } catch (err) {
    console.error('mail_broadcast_list_failed', String((err && err.message) || err));
    return { sent: 0, failed: 0, targets: 0 };
  }

  const targets = [];
  for (const item of items.slice(0, BROADCAST_MAX)) {
    const uid = String(item.name || '').slice('mailbind:'.length);
    if (!uid) continue;
    const meta = item.metadata || {};
    let email = String(meta.email || '');
    let prefs = meta && meta.prefs ? normPrefs(meta.prefs) : null;
    if (!email || !prefs) {
      const rec = await bindOf(env, uid);
      if (!rec) continue;
      email = rec.email;
      prefs = prefsOf(rec);
    }
    if (!prefs[kind]) continue;
    targets.push(email);
  }
  if (!targets.length) return { sent: 0, failed: 0, targets: 0 };

  const html = mailTemplate(String(o.title || o.subject || '站内通知'), o.lines || []);
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    const chunk = targets.slice(i, i + BATCH_SIZE);
    try {
      await mailSend(env, { to: chunk, subject: o.subject, html });
      sent += chunk.length;
    } catch (err) {
      failed += chunk.length;
      console.error('mail_broadcast_failed', String((err && err.message) || err));
    }
  }
  return { sent, failed, targets: targets.length };
}

/* 公告订阅推送：平台管理员发布公告时调用一次 */
export async function mailAnnouncePush(env, ann) {
  if (!ann || !ann.title) return { sent: 0 };
  const body = String(ann.body || '').trim();
  const LV = { info: '动态', notice: '通知', urgent: '紧急' };
  const levelText = ann.levelLabel || LV[String(ann.level || '').trim()] || '通知';
  const lines = [
    `公告级别：<b>${esc(levelText)}</b>`,
    body ? esc(body).replace(/\n/g, '<br>') : '这条公告没有正文，请到站内公告栏查看。',
    `发布时间：${esc(fmtTime(ann.createdAt || Date.now()))}`,
    '你已订阅公告推送，可在「通知邮箱」面板随时关掉订阅。'
  ];
  return mailBroadcast(env, {
    kind: 'ann',
    subject: `【逆流-方舟】新公告 · ${String(ann.title).slice(0, 60)}`,
    title: '新公告：' + String(ann.title).slice(0, 60),
    lines
  });
}

/* 私信到达提醒：同一会话 5 分钟一条，单账号 60 秒一条 */
export async function mailDmNotice(env, opts) {
  const o = opts || {};
  const toUid = String(o.toUid || '');
  const tid = String(o.threadId || '');
  if (!toUid || !tid || !mailConfigured(env)) return false;

  const key = 'dmnotice:' + toUid + ':' + tid;
  try {
    if (await kvxGet(env, key)) return false;
    await kvxPutR2(env, key, '1', { expirationTtl: DM_NOTICE_TTL });
  } catch (err) {
    /* 去重标记写不进去也照样发，宁可重一点也不漏提醒 */
  }
  if (tooFast(env, toUid, 'dmgap')) return false;

  const preview = String(o.preview || '').slice(0, 160);
  return mailNotice(env, toUid, {
    kind: 'dm',
    subject: `【逆流-方舟】${String(o.fromName || '有人').slice(0, 40)} 给你发了私信`,
    title: '你收到一条新的站内私信',
    lines: [
      `<b>${esc(o.fromName || '对方')}</b> 在 ${esc(fmtTime(Date.now()))} 发来消息：`,
      `<span style="display:block;padding:12px 14px;background:#f8fafc;border-left:3px solid #0f172a;border-radius:6px">${esc(preview) || '（内容为空）'}</span>`,
      '回到站内私信面板即可继续会话；同一会话 5 分钟内只会提醒一次。'
    ]
  });
}

/* 资料通知：入库回执 / 转入核查中 / 核查恢复 / 撤下 */
const DOC_EVENT = {
  ingested: { subject: (t) => `【逆流-方舟】资料已入库 · ${t}`, title: '你上传的资料已入库' },
  hold: { subject: (t) => `【逆流-方舟】资料转入核查中 · ${t}`, title: '你上传的资料暂时转入核查' },
  release: { subject: (t) => `【逆流-方舟】核查结束，资料已恢复 · ${t}`, title: '核查结束，资料已恢复可见' },
  removed: { subject: (t) => `【逆流-方舟】资料已下架 · ${t}`, title: '你上传的资料已下架' }
};

function docUid(doc) {
  if (!doc) return '';
  if (doc.uploaderRole === 'member' && doc.uploaderId) {
    return 'm:' + String(doc.nodeId || '') + ':' + String(doc.uploaderId);
  }
  const owner = String(doc.owner || '');
  if (!owner || owner === 'platform') return PLATFORM_UID;
  return 'n:' + owner;
}

export async function mailDocNotice(env, doc, event, extra) {
  const o = extra || {};
  try {
    if (!doc || !mailConfigured(env)) return false;
    const uid = docUid(doc);
    if (!uid) return false;
    const ev = DOC_EVENT[event] ? event : 'ingested';

    if (ev === 'ingested') {
      const k = 'docnotice:in:' + uid;
      if (await kvxGet(env, k)) return false;
      await kvxPutR2(env, k, '1', { expirationTtl: DOC_NOTICE_TTL });
    }

    const title = String(doc.title || '未命名资料').slice(0, 60);
    const meta = [];
    const KIND_LABEL = { study: '学习资料', exam: '题库' };
    if (doc.kind) meta.push(`类型：${esc(doc.kindLabel || KIND_LABEL[doc.kind] || doc.kind)}`);
    if (doc.grade) meta.push(`年级：${esc(doc.grade)}`);
    if (doc.province) meta.push(`地区：${esc(doc.province)}`);
    if (doc.source) meta.push(`出处：${esc(String(doc.source).slice(0, 80))}`);

    const lines = [
      `资料名称：<b>${esc(title)}</b>`,
      `资料编号：${esc(String(doc.id || ''))}`,
      meta.length ? meta.join(' ｜ ') : '',
      ev === 'ingested' && doc.certCode ? `原创存证：${esc(String(doc.certCode))}` : '',
      o.reason ? `处理说明：${esc(String(o.reason).slice(0, 120))}` : '',
      ev === 'ingested'
        ? '这份资料已经可以在资料库中检索下载；如需修正或撤下，可在「我的上传」里操作。'
        : ev === 'hold'
          ? '核查期间资料暂时不对其他用户可见，结束后会自动恢复或下架，结果会再发一封邮件。'
          : ev === 'release'
            ? '核查已结束，资料恢复可见与下载，无需你做什么。'
            : '这份资料已从资料库撤下，链接与下载入口同步失效。',
      '你可以在「通知邮箱」面板调整或关闭这类提醒。'
    ].filter(Boolean);

    return mailNotice(env, uid, {
      kind: 'sys',
      subject: DOC_EVENT[ev].subject(title),
      title: DOC_EVENT[ev].title,
      lines
    });
  } catch (err) {
    console.error('mail_doc_notice_failed', String((err && err.message) || err));
    return false;
  }
}

/* 节点认证审核结果通知 */
export async function mailNodeReview(env, nodeId, status, note) {
  try {
    const id = String(nodeId || '');
    if (!id || !mailConfigured(env)) return false;
    const approved = status === 'verified';
    const lines = [
      `节点编号：<b>${esc(id)}</b>`,
      `认证结论：<b>${approved ? '已通过' : '未通过'}</b>`,
      note ? `管理员说明：${esc(String(note).slice(0, 120))}` : '',
      approved
        ? '节点认证已通过，你可以正常上传资料、管理团队成员。'
        : '认证未通过，可按上面说明补充材料后重新提交认证申请。',
      '你可以在「通知邮箱」面板调整或关闭这类提醒。'
    ].filter(Boolean);
    return mailNotice(env, 'n:' + id, {
      kind: 'sys',
      subject: `【逆流-方舟】节点认证${approved ? '通过' : '未通过'} · ${id}`,
      title: approved ? '节点认证已通过' : '节点认证未通过',
      lines
    });
  } catch (err) {
    console.error('mail_node_review_failed', String((err && err.message) || err));
    return false;
  }
}

/* ---------------------------------------------------------------- 站点主人通道
   晨报、故障告警、遥控回执都发给部署者本人：优先平台账号绑定的通知邮箱，
   没绑定时退回发信账号本身，绝不外发给普通用户。
*/

export async function mailOwnerAddress(env) {
  try {
    const rec = await bindOf(env, PLATFORM_UID);
    if (rec && validEmail(rec.email)) return rec.email;
  } catch (err) {
    /* 读绑定失败就走发信账号 */
  }
  return validEmail(env && env.MAIL_ACCOUNT_EMAIL);
}

export async function mailOwner(env, opts) {
  const o = opts || {};
  try {
    if (!mailConfigured(env)) return false;
    const to = await mailOwnerAddress(env);
    if (!to) return false;
    await mailSend(env, {
      to,
      subject: String(o.subject || '【逆流-方舟】运营通知'),
      html: mailTemplate(String(o.title || o.subject || '运营通知'), o.lines || [], { code: o.code })
    });
    return true;
  } catch (err) {
    console.error('mail_owner_failed', String((err && err.message) || err));
    return false;
  }
}

/* 资料更新提醒：把新版本通知给下载过旧版本的账号 */
export async function mailDocUpdate(env, doc, extra) {
  const o = extra || {};
  try {
    if (!doc || !mailConfigured(env)) return { sent: 0 };
    const users = Array.isArray(doc.dlUsers) ? doc.dlUsers : [];
    if (!users.length) return { sent: 0, targets: 0 };
    const title = String(doc.title || '未命名资料').slice(0, 60);
    const host = String((env && env.SITE_HOST) || 'https://ark.example.com').replace(/\/+$/, '');
    const lines = [
      `资料：<b>${esc(title)}</b>`,
      `编号：${esc(String(doc.id || ''))}`,
      `新版本：v${Number(o.version || doc.version || 2)}`,
      o.note ? `变更说明：${esc(String(o.note).slice(0, 160))}` : '站点主人更新了这份资料的文件内容。',
      `重新取一份：<a href="${esc(host)}/library" style="color:#0f172a">${esc(host)}/library</a>`,
      '不想再收到资料更新提醒，可以在「通知邮箱」面板关掉「资料更新」。'
    ];
    const uids = [];
    const seen = new Set();
    for (const u of users.slice(0, 60)) {
      const uid = String((u && u.uid) || '');
      if (!uid || uid === PLATFORM_UID || seen.has(uid)) continue;
      seen.add(uid);
      uids.push(uid);
    }
    /* 每 6 封一批并行发信：等 IO 不占 CPU，一次替换能在几秒内通知完 */
    let sent = 0;
    for (let i = 0; i < uids.length; i += 6) {
      const part = uids.slice(i, i + 6);
      const res = await Promise.all(
        part.map((uid) =>
          mailNotice(env, uid, {
            kind: 'upd',
            subject: `【逆流-方舟】资料更新 · ${title}`,
            title: '你下载过的资料有了新版本',
            lines
          })
        )
      );
      sent += res.filter(Boolean).length;
    }
    return { sent, targets: uids.length };
  } catch (err) {
    console.error('mail_doc_update_failed', String((err && err.message) || err));
    return { sent: 0 };
  }
}

/* ---------------------------------------------------------------- 新资料订阅
   只关心自己教的年级、用的资料类型和学科，命中条件才发一封。
   规则一律只写 R2（feed:<uid>），入库推送时先读列表元数据，省 KV 读额度。
*/

const FEED_KIND_ANY = 'any';
const FEED_MAX = 60;

function feedKey(uid) {
  return 'feed:' + uid;
}

/* 规则只有三个维度：年级、类型、学科关键词；留空统一表示“不限” */
function normFeed(r) {
  const o = r || {};
  const grade = String(o.grade || '').trim();
  const kind = String(o.kind || '').trim();
  return {
    grade: grade === '全部年级' || grade === '不限年级' ? '' : grade.slice(0, 20),
    kind: kind === 'study' || kind === 'exam' ? kind : FEED_KIND_ANY,
    subject: String(o.subject || '').trim().slice(0, 20),
    at: Number(o.at || 0)
  };
}

async function feedOf(env, uid) {
  const rec = await kvxGet(env, feedKey(uid), 'json').catch(() => null);
  return rec ? normFeed(rec) : normFeed(null);
}

async function putFeed(env, uid, rule) {
  const key = feedKey(uid);
  if (!rule) {
    await kvxDel(env, key).catch(() => {});
    return null;
  }
  const next = normFeed(rule);
  await kvxPutR2(env, key, JSON.stringify(next), {
    /* 元数据摊平成一个短串：入库推送时不用读正文就能判断条件 */
    metadata: { feed: [next.grade, next.kind, next.subject].join('|') }
  });
  return next;
}

function feedLabelOf(rule) {
  const r = normFeed(rule);
  const parts = [];
  if (r.grade) parts.push(r.grade);
  if (r.kind === 'study') parts.push('学习资料');
  else if (r.kind === 'exam') parts.push('题库');
  if (r.subject) parts.push(r.subject);
  return parts.length ? parts.join(' · ') : '未订阅';
}

/* 年级、类型要精确对上（留空即不限）；“通用”资料不分年级，订阅了任何年级都能收到 */
/* 学科关键词出现在标题 / 出处 / 备注 / 文件名里就算命中 */
function feedMatch(rule, doc) {
  const r = normFeed(rule);
  const d = doc || {};
  const dg = String(d.grade || '').trim();
  if (r.grade && dg && dg !== '通用' && dg !== r.grade) return false;
  if (r.kind !== FEED_KIND_ANY && String(d.kind || '') !== r.kind) return false;
  if (r.subject) {
    const hay = [d.title, d.source, d.note, d.fileName, d.kindLabel, d.grade]
      .map((x) => String(x || ''))
      .join(' ')
      .toLowerCase();
    if (!hay.includes(r.subject.toLowerCase())) return false;
  }
  return true;
}

/* 新资料入库后调用一次：命中订阅条件的账号各收一封。上传区批量 lean 入库不调，免得刷爆邮箱 */
export async function mailDocFeed(env, doc) {
  try {
    if (!doc || !mailConfigured(env)) return { sent: 0, targets: 0 };
    let rows = [];
    try {
      const list = await kvxList(env, { prefix: 'feed:', kv: false });
      rows = (list && list.keys) || [];
    } catch (err) {
      return { sent: 0, targets: 0 };
    }
    if (!rows.length) return { sent: 0, targets: 0 };

    const title = String(doc.title || '未命名资料').slice(0, 60);
    const host = String((env && env.SITE_HOST) || 'https://ark.example.com').replace(/\/+$/, '');
    const kindText = String(doc.kindLabel || (doc.kind === 'exam' ? '题库' : '学习资料'));
    const scope = [kindText, doc.grade ? String(doc.grade) : '', doc.province ? String(doc.province) : '']
      .filter(Boolean)
      .join(' · ');

    const hits = [];
    for (const row of rows.slice(0, FEED_MAX)) {
      const uid = String(row.name || '').slice('feed:'.length);
      if (!uid || uid === PLATFORM_UID) continue;
      let rule = null;
      const meta = row.metadata && row.metadata.feed;
      if (meta) {
        const [grade, kind, subject] = String(meta).split('|');
        rule = { grade, kind, subject };
      } else {
        rule = await kvxGet(env, row.name, 'json').catch(() => null);
      }
      if (!rule) continue;
      if (feedMatch(rule, doc)) hits.push({ uid, label: feedLabelOf(rule) });
    }
    if (!hits.length) return { sent: 0, targets: 0 };

    const lines = [
      `新资料：<b>${esc(title)}</b>`,
      `分类：${esc(scope)}`,
      doc.source ? `出处：${esc(String(doc.source).slice(0, 80))}` : '',
      doc.uploaderName ? `整理者：${esc(String(doc.uploaderName))}` : '',
      `取件：<a href="${esc(host)}/library" style="color:#0f172a">${esc(host)}/library</a>`,
      '这封来自你设置的「新资料订阅」，可以在「通知邮箱」面板改条件或关掉。'
    ].filter(Boolean);

    /* 每 6 封一批并行：等 IO 不占 CPU，一份新资料几秒内推完 */
    let sent = 0;
    for (let i = 0; i < hits.length; i += 6) {
      const part = hits.slice(i, i + 6);
      const res = await Promise.all(
        part.map((h) =>
          mailNotice(env, h.uid, {
            kind: 'feed',
            subject: `【逆流-方舟】新资料 · ${title}`,
            title: `新资料入库：${h.label}`,
            lines
          })
        )
      );
      sent += res.filter(Boolean).length;
    }
    return { sent, targets: hits.length };
  } catch (err) {
    console.error('mail_doc_feed_failed', String((err && err.message) || err));
    return { sent: 0 };
  }
}

/* ---------------------------------------------------------------- 收件箱读取
   邮件遥控站点要读发信账号自己的收件箱；接口与找回密码用的是同一套凭据。
*/

export function htmlToText(raw) {
  return String(raw || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function pickMailRows(data) {
  const root = data && data.data !== undefined ? data.data : data;
  if (Array.isArray(root)) return root;
  for (const k of ['list', 'rows', 'records', 'content', 'emails']) {
    if (root && Array.isArray(root[k])) return root[k];
  }
  if (root && root.list && Array.isArray(root.list.list)) return root.list.list;
  return [];
}

function normMailRow(m) {
  const id = String((m && (m.emailId !== undefined ? m.emailId : m.id)) || '');
  const from = String(
    (m && (m.sendEmail || m.from || (m.sendUser && (m.sendUser.email || m.sendUser.name)))) || ''
  );
  const subject = String((m && m.subject) || '');
  const body = htmlToText((m && (m.text || m.content || m.html)) || '');
  return { id, from, subject, text: body, at: (m && (m.createTime || m.at)) || '' };
}

export async function mailInboxList(env, opts) {
  const o = opts || {};
  if (!mailConfigured(env)) throw new Error('邮件通道未配置');
  const token = await mailToken(env);
  const accountId = String(env.MAIL_ACCOUNT_ID || '');
  const qs = new URLSearchParams({
    accountId,
    emailId: '0',
    type: '0',
    size: String(o.size || 20),
    page: String(o.page || 1)
  });
  const res = await fetch(`${MAIL_BASE}/api/email/list?${qs.toString()}`, {
    headers: {
      authorization: token,
      'user-agent': 'niliu-ark/1.0',
      accept: 'application/json'
    }
  });
  if (!res.ok) {
    tokenCache = null;
    throw new Error('收件列表读取失败 ' + res.status);
  }
  const data = await res.json();
  return pickMailRows(data).map(normMailRow).filter((m) => m.id);
}

/* ---------------------------------------------------------------- 找回密码
   节点管理员凭绑定邮箱收验证码重置密码；验证码与提示只写 R2，
   密码哈希格式与站内登录（pbkdf2$迭代$salt$hash）完全一致。 */

const PBKDF2_ITER = 100000;
const MIN_PASSWORD = 8;

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* 节点定位：先按编号，再按学校全称（与登录一致），最后放宽到包含匹配 */
async function findNode(env, raw) {
  const q = String(raw || '').trim();
  if (!q) return null;
  const upper = q.toUpperCase();
  if (/^ARK-[A-Z0-9]{3,10}$/.test(upper)) {
    const node = await kvxGet(env, 'node:' + upper, 'json');
    if (node) return { id: upper, node };
  }
  let keys = [];
  try {
    const r = await kvxList(env, { prefix: 'node:', kv: false });
    keys = (r && r.keys) || [];
  } catch (err) {
    keys = [];
  }
  const rows = keys.map((k) => {
    const id = String(k.name || '').slice('node:'.length);
    const m = k.metadata || {};
    return { id, school: String(m.school || '') };
  });
  let hit = rows.find((r) => r.id.toUpperCase() === upper);
  if (!hit) hit = rows.find((r) => r.school && r.school === q);
  if (!hit) hit = rows.find((r) => r.school && r.school.includes(q));
  if (!hit) return null;
  const node = await kvxGet(env, 'node:' + hit.id, 'json');
  return node ? { id: hit.id, node } : null;
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITER, hash: 'SHA-256' }, key, 256
  );
  return `pbkdf2$${PBKDF2_ITER}$${b64url(salt)}$${b64url(new Uint8Array(bits))}`;
}

const resetKey = (id) => 'mailreset:' + id;

/* ---------------------------------------------------------------- 路由 */

export async function handleMailRoutes(request, env, p, method, url, session) {
  if (!p.startsWith('/mail')) return null;

  /* 通道状态：公开，前端据此决定是否显示「绑定邮箱」入口 */
  if (p === '/mail/status' && method === 'GET') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录' }, 401);
    const uid = uidOf(s);
    const rec = await bindOf(env, uid);
    return json({
      ok: true,
      channel: mailConfigured(env),
      ...bindJson(rec)
    });
  }

  /* 通知开关：私信提醒 / 公告订阅 / 账号与资料提醒 */
  if (p === '/mail/prefs' && (method === 'GET' || method === 'POST')) {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录' }, 401);
    const uid = uidOf(s);
    const rec = await bindOf(env, uid);
    if (!rec) return json({ ok: false, error: '请先绑定通知邮箱' }, 400);
    if (method === 'GET') return json({ ok: true, prefs: prefsOf(rec) });

    const body = (await readJson(request)) || {};
    const prefs = prefsOf(rec);
    for (const k of PREF_KEYS) {
      if (body[k] !== undefined && body[k] !== null) prefs[k] = !!body[k];
    }
    const save = { ...rec, prefs, updatedAt: Date.now() };
    await putBind(env, uid, save);
    return json({ ok: true, prefs });
  }

  /* 新资料订阅：按年级 / 类型 / 学科关注，资料入库即推送 */
  if (p === '/mail/feed' && (method === 'GET' || method === 'POST')) {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录' }, 401);
    const uid = uidOf(s);
    const rec = await bindOf(env, uid);
    if (!rec) return json({ ok: false, bound: false, error: '请先绑定通知邮箱' }, 400);

    if (method === 'GET') {
      const feed = await feedOf(env, uid);
      return json({ ok: true, bound: true, feed, label: feedLabelOf(feed), prefs: prefsOf(rec) });
    }

    const body = (await readJson(request)) || {};
    if (body.off === true) {
      await putFeed(env, uid, null);
      await auditLog(env, 'mail_feed_off', uid).catch(() => {});
      return json({ ok: true, feed: normFeed(null), label: '未订阅', off: true });
    }

    const next = normFeed({ grade: body.grade, kind: body.kind, subject: body.subject, at: Date.now() });
    if (!next.grade && next.kind === FEED_KIND_ANY && !next.subject) {
      return json({ ok: false, error: '请至少选择一个年级、类型或填写学科关键词' }, 400);
    }
    await putFeed(env, uid, next);
    /* 设了订阅条件就等于打开订阅总开关，省得用户再点一次 */
    const prefs = prefsOf(rec);
    if (prefs.feed === false) {
      await putBind(env, uid, { ...rec, prefs: { ...prefs, feed: true }, updatedAt: Date.now() });
    }
    await auditLog(env, 'mail_feed_set', `${uid} · ${feedLabelOf(next)}`);
    return json({ ok: true, feed: next, label: feedLabelOf(next) });
  }

  /* 找回密码 第一步：按节点编号/学校全称找到节点，给绑定邮箱发验证码 */
  if (p === '/mail/findback/request' && method === 'POST') {
    if (!mailConfigured(env)) return json({ ok: false, error: '邮件通道尚未配置，请联系网站管理员' }, 503);
    const body = (await readJson(request)) || {};
    const ident = String(body.identifier || '').trim();
    if (!ident) return json({ ok: false, error: '请填写节点编号或学校全称' }, 400);
    if (ident.length > 60) return json({ ok: false, error: '账号信息过长' }, 400);
    if (/^admin$/i.test(ident)) {
      return json({ ok: false, error: '网站管理员账号不支持自助找回，请联系部署者处理' }, 400);
    }

    const hit = await findNode(env, ident);
    if (!hit) return json({ ok: false, error: '没有找到对应节点，请核对节点编号或学校全称' }, 404);

    const rec = await bindOf(env, 'n:' + hit.id);
    if (!rec) {
      return json({ ok: false, error: '该节点还没有绑定通知邮箱，暂时无法自助找回，请联系网站管理员重置' }, 400);
    }

    const prev = await kvxGet(env, resetKey(hit.id), 'json');
    if (prev && prev.at && Date.now() - Number(prev.at) < RESEND_GAP_MS) {
      const wait = Math.ceil((RESEND_GAP_MS - (Date.now() - Number(prev.at))) / 1000);
      return json({ ok: false, error: `发送过于频繁，请 ${wait} 秒后再试` }, 429);
    }

    const code = genCode();
    await kvxPutR2(
      env,
      resetKey(hit.id),
      JSON.stringify({ code, exp: Date.now() + RESET_TTL_MS, tries: 0, at: Date.now(), email: rec.email })
    );

    try {
      await mailSend(env, {
        to: rec.email,
        subject: '【逆流-方舟】密码重置验证码',
        html: mailTemplate('密码重置验证码', [
          `你好，有人正在为节点 <b>${esc(hit.id)}</b>${hit.node && hit.node.school ? '（' + esc(String(hit.node.school)) + '）' : ''} 申请重置登录密码。`,
          '若不是你本人操作，请忽略本邮件，密码不会发生变化。验证码 15 分钟内有效：'
        ], { code })
      });
    } catch (err) {
      console.error('mail_findback_send_failed', String((err && err.message) || err));
      await kvxDel(env, resetKey(hit.id));
      return json({ ok: false, error: '验证码邮件发送失败，请稍后再试' }, 502);
    }

    try {
      await auditLog(env, 'mail.findbackRequest', `${hit.id} · ${maskEmail(rec.email)}`);
    } catch (e) {
      // 审计失败不影响主流程
    }
    return json({
      ok: true,
      emailMasked: maskEmail(rec.email),
      ttl: Math.round(RESET_TTL_MS / 1000),
      school: String((hit.node && hit.node.school) || '')
    });
  }

  /* 找回密码 第二步：核对验证码并写入新密码哈希 */
  if (p === '/mail/findback/verify' && method === 'POST') {
    const body = (await readJson(request)) || {};
    const ident = String(body.identifier || '').trim();
    const code = String(body.code || '').replace(/\s+/g, '');
    const password = String(body.password || '');
    if (!ident) return json({ ok: false, error: '请填写节点编号或学校全称' }, 400);
    if (!/^\d{6}$/.test(code)) return json({ ok: false, error: '请输入 6 位数字验证码' }, 400);
    if (password.length < MIN_PASSWORD || password.length > 64) {
      return json({ ok: false, error: `密码长度需在 ${MIN_PASSWORD}–64 位之间` }, 400);
    }

    const hit = await findNode(env, ident);
    if (!hit) return json({ ok: false, error: '没有找到对应节点' }, 404);

    const rec = await kvxGet(env, resetKey(hit.id), 'json');
    if (!rec) return json({ ok: false, error: '验证码已过期，请重新获取' }, 400);
    if (Number(rec.exp || 0) < Date.now()) {
      await kvxDel(env, resetKey(hit.id));
      return json({ ok: false, error: '验证码已过期，请重新获取' }, 400);
    }
    if (Number(rec.tries || 0) >= RESET_MAX_TRY) {
      await kvxDel(env, resetKey(hit.id));
      return json({ ok: false, error: '尝试次数过多，请重新获取验证码' }, 429);
    }
    if (code !== String(rec.code)) {
      await kvxPutR2(env, resetKey(hit.id), JSON.stringify({ ...rec, tries: Number(rec.tries || 0) + 1 }));
      const left = RESET_MAX_TRY - Number(rec.tries || 0) - 1;
      return json({ ok: false, error: `验证码不正确，还可尝试 ${Math.max(left, 0)} 次` }, 400);
    }

    const node = hit.node;
    node.pwd = await hashPassword(password);
    node.pwdAt = Date.now();
    node.updatedAt = Date.now();
    await kvxPut(env, 'node:' + hit.id, JSON.stringify(node), {
      metadata: {
        school: node.school || '',
        province: node.province || '',
        grade: node.grade || '',
        createdAt: node.createdAt || Date.now(),
        status: node.status || 'pending'
      }
    });
    await kvxDel(env, resetKey(hit.id));

    try {
      await auditLog(env, 'mail.findbackReset', `${hit.id} · ${maskEmail(String(rec.email || ''))}`);
    } catch (e) {
      // ignore
    }
    await mailNotice(env, 'n:' + hit.id, {
      kind: 'sys',
      subject: '【逆流-方舟】密码已重置',
      title: '你的登录密码已重置',
      lines: [
        `节点编号：<b>${esc(hit.id)}</b>`,
        `操作时间：${esc(fmtTime(Date.now()))}`,
        '如果你刚刚完成重置，无需理会本邮件；若不是你本人操作，请立刻联系网站管理员。'
      ]
    });

    return json({ ok: true, nodeId: hit.id });
  }

  /* 发送验证码：先落 R2 再发信；同一账号 60 秒内不能重复发 */
  if (p === '/mail/bind/request' && method === 'POST') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录' }, 401);
    if (!mailConfigured(env)) return json({ ok: false, error: '邮件通道尚未配置，请联系网站管理员' }, 503);

    const uid = uidOf(s);
    const body = (await readJson(request)) || {};
    const email = validEmail(body.email);
    if (!email) return json({ ok: false, error: '请填写有效的邮箱地址' }, 400);

    const prev = await kvxGet(env, codeKey(uid), 'json');
    if (prev && prev.at && Date.now() - Number(prev.at) < RESEND_GAP_MS) {
      const wait = Math.ceil((RESEND_GAP_MS - (Date.now() - Number(prev.at))) / 1000);
      return json({ ok: false, error: `发送过于频繁，请 ${wait} 秒后再试` }, 429);
    }

    const code = genCode();
    await kvxPutR2(
      env,
      codeKey(uid),
      JSON.stringify({ code, email, exp: Date.now() + CODE_TTL_MS, tries: 0, at: Date.now() })
    );

    try {
      await mailSend(env, {
        to: email,
        subject: '【逆流-方舟】邮箱绑定验证码',
        html: mailTemplate('邮箱绑定验证码', [
          '你好，你正在为逆流-方舟账号绑定这个邮箱作为通知邮箱。',
          '请在页面中填入下方 6 位验证码，验证码 10 分钟内有效：'
        ], { code })
      });
    } catch (err) {
      console.error('mail_bind_send_failed', String((err && err.message) || err));
      await kvxDel(env, codeKey(uid));
      return json({ ok: false, error: '验证码邮件发送失败，请稍后再试' }, 502);
    }

    try {
      await auditLog(env, 'mail.bindRequest', `${uid} · ${maskEmail(email)}`);
    } catch (e) {
      // 审计失败不影响主流程
    }
    return json({ ok: true, emailMasked: maskEmail(email), ttl: Math.round(CODE_TTL_MS / 1000) });
  }

  /* 校验验证码并落绑定 */
  if (p === '/mail/bind/verify' && method === 'POST') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录' }, 401);
    const uid = uidOf(s);
    const body = (await readJson(request)) || {};
    const code = String(body.code || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) return json({ ok: false, error: '请输入 6 位数字验证码' }, 400);

    const rec = await kvxGet(env, codeKey(uid), 'json');
    if (!rec) return json({ ok: false, error: '验证码已过期，请重新获取' }, 400);
    if (Number(rec.exp || 0) < Date.now()) {
      await kvxDel(env, codeKey(uid));
      return json({ ok: false, error: '验证码已过期，请重新获取' }, 400);
    }
    if (Number(rec.tries || 0) >= CODE_MAX_TRY) {
      await kvxDel(env, codeKey(uid));
      return json({ ok: false, error: '尝试次数过多，请重新获取验证码' }, 429);
    }
    if (code !== String(rec.code)) {
      await kvxPutR2(
        env,
        codeKey(uid),
        JSON.stringify({ ...rec, tries: Number(rec.tries || 0) + 1 })
      );
      const left = CODE_MAX_TRY - Number(rec.tries || 0) - 1;
      return json({ ok: false, error: `验证码不正确，还可尝试 ${Math.max(left, 0)} 次` }, 400);
    }

    const keep = await bindOf(env, uid);
    const save = {
      email: rec.email,
      verifiedAt: Date.now(),
      at: Date.now(),
      prefs: prefsOf(keep)
    };
    await putBind(env, uid, save);
    await kvxDel(env, codeKey(uid));
    try {
      await auditLog(env, 'mail.bind', `${uid} · ${maskEmail(rec.email)}`);
    } catch (e) {
      // ignore
    }
    return json({ ok: true, ...bindJson(save) });
  }

  /* 解绑 */
  if (p === '/mail/unbind' && method === 'POST') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录' }, 401);
    const uid = uidOf(s);
    const rec = await bindOf(env, uid);
    if (!rec) return json({ ok: false, error: '当前没有绑定邮箱' }, 400);
    await kvxDel(env, bindKey(uid));
    await kvxDel(env, codeKey(uid));
    try {
      await auditLog(env, 'mail.unbind', `${uid} · ${maskEmail(rec.email)}`);
    } catch (e) {
      // ignore
    }
    return json({ ok: true, bound: false });
  }

  /* 给自己发一封测试信，确认通道可用 */
  if (p === '/mail/test' && method === 'POST') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录' }, 401);
    const uid = uidOf(s);
    const rec = await bindOf(env, uid);
    if (!rec) return json({ ok: false, error: '请先绑定邮箱' }, 400);
    if (!mailConfigured(env)) return json({ ok: false, error: '邮件通道尚未配置' }, 503);
    if (await tooFast(env, uid, 'test')) {
      return json({ ok: false, error: '发送过于频繁，请稍后再试' }, 429);
    }
    try {
      const r = await mailSend(env, {
        to: rec.email,
        subject: '【逆流-方舟】通知通道测试',
        html: mailTemplate('通知通道测试', [
          '这是一封测试邮件，说明你的邮箱绑定与发信通道都已经打通。',
          '此后站内的重要提醒（私信、资料审核结果等）会发到这个邮箱。'
        ])
      });
      return json({ ok: true, emailId: r.emailId, emailMasked: maskEmail(rec.email) });
    } catch (err) {
      console.error('mail_test_failed', err && err.message);
      return json({ ok: false, error: '测试邮件发送失败，请稍后再试' }, 502);
    }
  }

  return null;
}

/* 内存级节流：Worker 实例重建就清零，只用来挡住连续点按 */
const lastSend = new Map();

function tooFast(env, uid, kind) {
  const key = kind + ':' + uid;
  const now = Date.now();
  const prev = lastSend.get(key) || 0;
  if (now - prev < RESEND_GAP_MS) return true;
  lastSend.set(key, now);
  if (lastSend.size > 2000) lastSend.clear();
  return false;
}
