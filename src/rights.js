/**
 * 逆流-方舟 · 原创权益保护模块（P0 + P1）
 *
 * 覆盖：
 *   P0-1 原创存证凭证：上传时定格 内容指纹 + 服务器时间 + 上传者 + 站点签名，可回站核验
 *   P0-2 授权类型结构化：本人原创 / 已获授权 / CC 协议 / 仅内部教学，下载确认文案按类型切换
 *   P0-3 下载直链签名化：5 分钟短时签名票据，落地链接不可收藏、不可被搜索引擎缓存
 *   P0-4 投诉先隐后核：版权类投诉命中即转入核查隐藏，管理员确认后恢复或下架
 *   P0-5 批量抓取告警：同账号 / 同 IP 十分钟内下载超阈值即冷却并写告警
 *   P1-1 正文隐形指纹：零宽字符水印，整段复制也能反查资料编号
 *   P1-2 资料身份页：编号 / 出处 / 上传者 / 授权方式 / 存证 / 溯源二维码
 *   P1-3 转载授权申请通道：站内申请 → 发放带许可编号的授权凭证
 *   P1-4 分享链接强化：一次性链接 + 绑定首个访问者
 *   P1-5 上传者署名与原创徽章
 *
 * 设计约束：写额度敏感。除上传本身必须的那几次写之外，
 * 存证编号、指纹、身份页、下载票据全部由 doc 字段派生，不额外落 KV；
 * 只有授权申请、告警、存证反查索引各写一次。
 */

import { kvxGet, kvxPut, kvxDel, kvxList } from './kvx.js';
import { qrSvg } from './qr.js';

export const SITE_HOST = 'ark.example.com';
export const SITE_NAME = 'NILIU-ARK';
export const SITE_URL = `https://${SITE_HOST}`;

/* ------------------------------------------------------------ 授权类型 */

export const LICENSE_TYPES = [
  {
    id: 'original',
    label: '本人原创',
    short: '原创',
    badge: '原创',
    allowRepost: false,
    notice:
      '本资料由上传者本人原创整理，著作权归上传者所有。未经书面许可，不得转载、二次上传、汇编或用于任何商业用途；站内学习交流请注明出处与整理者。'
  },
  {
    id: 'authorized',
    label: '已获权利人授权',
    short: '已授权',
    badge: '授权发布',
    allowRepost: false,
    notice:
      '本资料由权利人授权上传者在逆流-方舟分发。授权范围以权利人许可为准，转载或再分发前请另行取得授权，不得超出原授权范围使用。'
  },
  {
    id: 'cc',
    label: '知识共享许可（CC BY-NC-SA 4.0）',
    short: 'CC 协议',
    badge: 'CC 共享',
    allowRepost: true,
    notice:
      '本资料采用 CC BY-NC-SA 4.0 许可：可署名非商业性分享与改编，改编作品须以相同方式共享。使用时须标注原作者、原始出处与本页链接。'
  },
  {
    id: 'internal',
    label: '仅内部教学使用',
    short: '仅内部',
    badge: '',
    allowRepost: false,
    notice:
      '本资料仅限校内教学参考使用，禁止转载、外传、二次上传或任何形式的公开传播。如需使用请联系上传者取得授权。'
  }
];

export const LICENSE_IDS = LICENSE_TYPES.map((x) => x.id);
export const DEFAULT_LICENSE = 'internal';

export function licenseOf(id) {
  return LICENSE_TYPES.find((x) => x.id === id) || LICENSE_TYPES[LICENSE_TYPES.length - 1];
}

export function licenseNotice(id) {
  return licenseOf(id).notice;
}

/* 版权类投诉：命中即先隐藏再核查；其余类型仍按普通流程排队 */
export const COPYRIGHT_COMPLAINT_TYPES = [
  '侵犯著作权 / 版权',
  '未经授权转载或传播',
  '试题、试卷版权争议',
  '署名权或出处标注问题'
];

/* ------------------------------------------------------------ 基础工具 */

const enc = new TextEncoder();
const dec = new TextDecoder();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function safeEqual(a, b) {
  const A = enc.encode(String(a));
  const B = enc.encode(String(b));
  if (A.length !== B.length) return false;
  let diff = 0;
  for (let i = 0; i < A.length; i++) diff |= A[i] ^ B[i];
  return diff === 0;
}

function secretOf(env) {
  return env.SESSION_SECRET || 'niliu-ark-dev-only-secret-SET-SESSION_SECRET-IN-PROD';
}

async function sign(env, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secretOf(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64url(new Uint8Array(sig));
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(String(text)));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randStr(n) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < n; i++) out += chars[buf[i] % chars.length];
  return out;
}

async function session(env, request) {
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

const RL_MEM = new Map();

async function tooMany(env, request, bucket, limit, windowSec) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  if (RL_MEM.size > 4000) {
    for (const [k, v] of RL_MEM) if (v.resetAt <= now) RL_MEM.delete(k);
  }
  let rec = RL_MEM.get(key);
  if (!rec || rec.resetAt <= now) {
    rec = { count: 0, resetAt: now + windowSec * 1000 };
    RL_MEM.set(key, rec);
  }
  rec.count += 1;
  if (rec.count <= limit) return false;
  try {
    if (!(await kvxGet(env, `ban:${bucket}:${ip}`))) {
      await kvxPut(env, `ban:${bucket}:${ip}`, '1', { expirationTtl: Math.max(60, windowSec) });
    }
  } catch {
    /* 写额度满时不影响限流判定 */
  }
  return true;
}

function scopeOf(s) {
  return s && s.role === 'platform' ? 'platform' : String((s && s.nodeId) || '');
}

function viewerNameOf(s) {
  if (!s) return 'GUEST';
  return s.role === 'platform' ? 'platform' : String(s.nodeId || 'node');
}

async function audit(env, kind, detail) {
  try {
    await kvxPut(env, `audit:${Date.now()}:${randStr(6)}`, JSON.stringify({ kind, detail, at: Date.now() }), {
      expirationTtl: 30 * 24 * 3600
    });
  } catch (err) {
    console.error('rights_audit_failed', err && err.message);
  }
}

async function loadDoc(env, id) {
  if (!id) return null;
  try {
    return await kvxGet(env, 'doc:' + id, 'json');
  } catch {
    return null;
  }
}

async function saveDoc(env, doc) {
  await kvxPut(env, 'doc:' + doc.id, JSON.stringify(doc), {
    metadata: {
      kind: doc.kind,
      province: doc.province,
      grade: doc.grade,
      owner: doc.owner,
      createdAt: doc.createdAt,
      size: doc.size,
      sha: doc.sha || ''
    }
  });
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)';
}

/* ------------------------------------------------------------ 存证凭证 */

/**
 * 存证编号由资料本身派生：同一份内容在任何时候算出的编号都一样，
 * 因此不需要额外落 KV，也能做到"改一个字节编号就对不上"。
 */
export async function certOf(env, doc) {
  if (!doc || !doc.id) return null;
  const basis = [doc.id, doc.sha || '', doc.createdAt || 0, doc.owner || '', doc.license || DEFAULT_LICENSE].join('|');
  const digest = await sha256hex(secretOf(env) + '|cert|' + basis);
  const code = doc.certCode || digest.slice(0, 12).toUpperCase();
  const sig = (await sign(env, 'cert|' + basis)).slice(0, 16);
  return {
    code,
    sig,
    at: Number(doc.certAt || doc.createdAt || 0),
    sha: String(doc.sha || ''),
    uploader: String(doc.uploaderName || doc.owner || ''),
    license: doc.license || DEFAULT_LICENSE,
    version: Number(doc.version || 1),
    url: `${SITE_URL}/v/${code}`
  };
}

/** 上传时调用：返回要写进 doc 的存证字段，并顺带写一条可反查的索引 */
export async function issueCert(env, doc) {
  const cert = await certOf(env, { ...doc, certCode: '' });
  doc.certCode = cert.code;
  doc.certAt = cert.at || Date.now();
  doc.certSig = cert.sig;
  try {
    /* 一条 KV 同时记资料编号与内容指纹，省掉一次写额度 */
    await kvxPut(env, 'cert:' + cert.code, JSON.stringify({ docId: doc.id, sha: doc.sha || '' }));
  } catch (err) {
    console.error('cert_index_failed', err && err.message);
  }
  return cert;
}

export async function verifyCert(env, code) {
  const clean = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{8,16}$/.test(clean)) return { ok: false, error: '存证编号格式不正确' };
  const raw = await kvxGet(env, 'cert:' + clean);
  if (!raw) return { ok: false, error: '未找到该存证编号对应的资料' };
  let docId = String(raw);
  let sha = '';
  try {
    const obj = JSON.parse(raw);
    if (obj && obj.docId) {
      docId = String(obj.docId);
      sha = String(obj.sha || '');
    }
  } catch {
    /* 旧格式为纯资料编号，直接沿用 */
  }
  const doc = await loadDoc(env, docId);
  if (!doc) return { ok: false, error: '该存证对应的资料已下架' };
  const cert = await certOf(env, doc);
  const same = cert.code === clean && (!doc.sha || !sha || sha === doc.sha);
  return {
    ok: true,
    valid: same,
    code: clean,
    doc: {
      id: doc.id,
      title: doc.title,
      kind: doc.kind,
      kindLabel: doc.kind === 'exam' ? '题库' : '学习资料',
      province: doc.province,
      grade: doc.grade,
      source: doc.source,
      uploader: doc.uploaderName || '',
      license: doc.license || DEFAULT_LICENSE,
      licenseLabel: licenseOf(doc.license).label,
      version: Number(doc.version || 1),
      sha: String(doc.sha || ''),
      createdAt: Number(doc.createdAt || 0),
      certAt: cert.at,
      pageUrl: `${SITE_URL}/d/${doc.id}`
    }
  };
}

/* ------------------------------------------------------------ 正文隐形指纹 */

const ZW0 = '\u200b';
const ZW1 = '\u200c';
const ZW_TOP = '\u2060';

function fpPayloadOf(doc) {
  const code = String(doc.certCode || '').slice(0, 8);
  return `A1${doc.id}:${code}`;
}

/** 把资料编号编成零宽字符串：贴进正文后看不见，但复制走就带走了 */
export function fingerprintOf(doc) {
  if (!doc || !doc.id) return '';
  const payload = fpPayloadOf(doc);
  let bits = '';
  for (const ch of payload) {
    const n = ch.charCodeAt(0);
    bits += n.toString(2).padStart(8, '0');
  }
  let out = ZW_TOP;
  for (const b of bits) out += b === '1' ? ZW1 : ZW0;
  return out + ZW_TOP;
}

export function decodeFingerprint(text) {
  const raw = String(text || '');
  const bits = [];
  for (const ch of raw) {
    if (ch === ZW0) bits.push('0');
    else if (ch === ZW1) bits.push('1');
  }
  if (bits.length < 8) return null;
  const usable = bits.slice(0, Math.floor(bits.length / 8) * 8);
  let payload = '';
  for (let i = 0; i < usable.length; i += 8) {
    payload += String.fromCharCode(parseInt(usable.slice(i, i + 8).join(''), 2));
  }
  const m = payload.match(/A1([A-Z0-9]{8,16}):([A-Z0-9]{0,8})/);
  if (!m) return null;
  return { docId: m[1], certHead: m[2] };
}

/* ------------------------------------------------------------ 溯源标记（与 features 保持一致） */

function traceCodeOf(parts) {
  const str = parts.join('|');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, '0');
}

function latin(s) {
  return String(s == null ? '' : s).replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

export function traceAt(doc, who, at, seq, lic) {
  const iso = new Date(at).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
  const docId = latin(doc.id);
  const by = latin(who || 'GUEST');
  const via = 'signed-link';
  const code = traceCodeOf([docId, by, via, iso, String(seq)]);
  const parts = [`TRACE ${code}`, `DOC ${docId}`, `BY ${by}`, `VIA ${via}`, iso];
  if (seq > 0) parts.push('DL#' + seq);
  if (lic) parts.push('LIC ' + latin(lic));
  if (doc.certCode) parts.push('CERT ' + latin(doc.certCode));
  return { code, iso, docId, who: by, via, seq: Number(seq || 0), at, line: parts.join('  |  ') };
}

/* ------------------------------------------------------------ 签名下载票据 */

const TICKET_TTL_SEC = 300;

export async function makeTicket(env, doc, viewer, lic) {
  const exp = Math.floor(Date.now() / 1000) + TICKET_TTL_SEC;
  const at = Number(Date.now());
  const seq = Number(doc.downloads || 0) + 1;
  const scope = scopeOf(viewer);
  const payload = `${doc.id}.${exp}.${at}.${seq}`;
  const sig = (await sign(env, `dl|${payload}|${scope}|${lic || ''}`)).slice(0, 24);
  const token = `${payload}.${sig}`;
  const trace = traceAt(doc, viewerNameOf(viewer), at, seq, lic);
  return {
    token,
    exp,
    at,
    seq,
    url: `/files/${doc.id}?t=${encodeURIComponent(token)}&lic=${encodeURIComponent(lic || '')}`,
    traceCode: trace.code,
    expiresIn: TICKET_TTL_SEC
  };
}

/** 票据校验：许可编号参与签名，篡改 lic 参数签名就对不上 */
export async function readTicket(env, doc, token, viewer, lic) {
  const parts = String(token || '').split('.');
  if (parts.length !== 5) return { ok: false, error: '下载凭证格式不正确' };
  const [id, expStr, atStr, seqStr, sig] = parts;
  if (id !== doc.id) return { ok: false, error: '下载凭证与资料不匹配' };
  const exp = Number(expStr);
  if (!exp || exp * 1000 < Date.now()) return { ok: false, error: '下载链接已过期，请在资料库重新点击下载' };
  const at = Number(atStr) || Date.now();
  const seq = Number(seqStr) || 0;
  const payload = `${id}.${exp}.${at}.${seq}`;
  const expect = (await sign(env, `dl|${payload}|${scopeOf(viewer)}|${lic || ''}`)).slice(0, 24);
  if (!safeEqual(sig, expect)) return { ok: false, error: '下载凭证校验失败，请重新下载' };
  return { ok: true, at, seq, lic: lic || '' };
}

/* ------------------------------------------------------------ 批量抓取告警 */

const DL_WINDOW_MS = 10 * 60 * 1000;
const DL_COOL_MS = 15 * 60 * 1000;
const DL_LIMIT = { platform: 40, node: 12 };
const DL_MEM = new Map();

/**
 * 下载守护：同账号 + 同 IP 十分钟内超过阈值就进入冷却，并给管理员留一条告警（冷却期只写一次 KV）。
 * 计数落在 R2（强一致），内存只做本 isolate 的快路径，避免多 isolate 各自计数导致告警永不触发。
 */
function guardKeyOf(rec) {
  return 'guard/' + encodeURIComponent(rec) + '.json';
}

async function readGuardRec(env, key) {
  try {
    if (!env || !env.FILES) return null;
    const obj = await env.FILES.get(guardKeyOf(key));
    if (!obj) return null;
    const txt = await obj.text();
    const rec = JSON.parse(txt);
    return rec && typeof rec.count === 'number' ? rec : null;
  } catch (err) {
    console.error('guard_read_failed', err && err.message);
    return null;
  }
}

async function saveGuardRec(env, key, rec) {
  try {
    if (!env || !env.FILES) return;
    await env.FILES.put(guardKeyOf(key), JSON.stringify(rec), {
      httpMetadata: { contentType: 'application/json' }
    });
  } catch (err) {
    console.error('guard_save_failed', err && err.message);
  }
}

export async function downloadGuard(env, request, scope, role) {
  const now = Date.now();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  /* 计数按账号维度累计：同一账号常会同时走 IPv4/IPv6 多条出口，按 IP 分桶会永远触发不了阈值 */
  const key = `${scope}`;
  let mem = DL_MEM.get(key);
  if (mem && mem.coolUntil && now < mem.coolUntil) {
    return { blocked: true, count: mem.count, coolFor: Math.ceil((mem.coolUntil - now) / 1000) };
  }
  let rec = await readGuardRec(env, key);
  if (!rec || (mem && mem.count > rec.count)) rec = mem;
  if (!rec) rec = { start: now, count: 0, coolUntil: 0, alerted: false, ip };
  else rec = { start: rec.start || now, count: rec.count || 0, coolUntil: rec.coolUntil || 0, alerted: !!rec.alerted, ip };

  if (rec.coolUntil && now < rec.coolUntil) {
    DL_MEM.set(key, rec);
    return { blocked: true, count: rec.count, coolFor: Math.ceil((rec.coolUntil - now) / 1000) };
  }
  if (now - rec.start > DL_WINDOW_MS) {
    rec.start = now;
    rec.count = 0;
    rec.alerted = false;
    rec.coolUntil = 0;
  }
  rec.count += 1;
  const limit = DL_LIMIT[role] || DL_LIMIT.node;
  let alert = null;
  if (rec.count > limit) {
    rec.coolUntil = now + DL_COOL_MS;
    if (!rec.alerted) {
      rec.alerted = true;
      alert = { scope, role, ip, count: rec.count, windowMin: 10, at: now, coldMin: 15 };
    }
  }
  if (DL_MEM.size > 3000) {
    for (const [k, v] of DL_MEM) if (now - (v.start || 0) > DL_WINDOW_MS * 3) DL_MEM.delete(k);
  }
  DL_MEM.set(key, rec);
  await saveGuardRec(env, key, rec);
  if (rec.coolUntil && now < rec.coolUntil) {
    return {
      blocked: true,
      count: rec.count,
      coolFor: Math.ceil((rec.coolUntil - now) / 1000),
      alert
    };
  }
  return { blocked: false, count: rec.count };
}

export async function raiseAlert(env, info) {
  const id = `alert:dl:${Date.now()}:${randStr(5)}`;
  try {
    await kvxPut(env, id, JSON.stringify({ kind: 'bulk_download', ...info }), { expirationTtl: 14 * 24 * 3600 });
    await audit(env, 'alert.bulk_download', `${info.scope} 在 10 分钟内下载 ${info.count} 份，已冷却 15 分钟`);
  } catch (err) {
    console.error('alert_failed', err && err.message);
  }
}

async function listAlerts(env, request) {
  const s = await session(env, request);
  if (!s || s.role !== 'platform') return json({ ok: false, error: '仅网站管理员可查看告警' }, 403);
  const out = [];
  try {
    const list = await kvxList(env, { prefix: 'alert:dl:', limit: 100 });
    for (const k of list.keys.slice(-40).reverse()) {
      const rec = await kvxGet(env, k.name, 'json');
      if (rec) out.push(rec);
    }
  } catch (err) {
    console.error('alert_list_failed', err && err.message);
  }
  return json({ ok: true, rows: out.slice(0, 20) });
}

/* ------------------------------------------------------------ 授权申请 */

const LICENSE_REQUEST_TYPES = [
  { id: 'repost', label: '转载到其他渠道' },
  { id: 'adapt', label: '改编或二次整理' },
  { id: 'commercial', label: '商业用途' },
  { id: 'other', label: '其他用途' }
];

const LR_TTL = 180 * 24 * 3600;

function publicLicenseRequest(rec) {
  return {
    id: rec.id,
    docId: rec.docId,
    docTitle: rec.docTitle,
    owner: rec.owner,
    type: rec.type,
    typeLabel: (LICENSE_REQUEST_TYPES.find((x) => x.id === rec.type) || {}).label || rec.type,
    org: rec.org,
    contact: rec.contact,
    purpose: rec.purpose,
    status: rec.status,
    statusLabel:
      { pending: '待处理', approved: '已授权', rejected: '未通过' }[rec.status] || rec.status,
    grantNo: rec.grantNo || '',
    note: rec.note || '',
    requester: rec.requester || '',
    createdAt: rec.createdAt,
    handledAt: rec.handledAt || 0,
    bind: !!rec.bind
  };
}

async function createLicenseRequest(request, env) {
  if (await tooMany(env, request, 'licreq', 4, 3600)) return json({ ok: false, error: '提交过于频繁，请稍后再试' }, 429);
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登录后再提交转载授权申请' }, 401);
  const body = await readJson(request);
  const docId = String(body.docId || '').trim();
  const doc = await loadDoc(env, docId);
  if (!doc) return json({ ok: false, error: '资料不存在或已下架' }, 404);

  const owner = String(doc.owner || '');
  const me = scopeOf(s);
  if (me === owner) return json({ ok: false, error: '这是你自己的资料，无需申请授权' }, 400);

  const type = String(body.type || 'repost');
  if (!LICENSE_REQUEST_TYPES.some((x) => x.id === type)) return json({ ok: false, error: '请选择授权用途' }, 400);

  const org = String(body.org || '').trim();
  const contact = String(body.contact || '').trim();
  const purpose = String(body.purpose || '').trim();
  if (org.length < 2 || org.length > 60) return json({ ok: false, error: '请填写被授权方名称（2–60 字）' }, 400);
  if (contact.length < 3 || contact.length > 80) return json({ ok: false, error: '请填写联系方式（3–80 字）' }, 400);
  if (purpose.length < 10 || purpose.length > 300) return json({ ok: false, error: '请说明使用范围与方式（10–300 字）' }, 400);

  const bind = body.bind !== false && s.role === 'node';
  const id = 'LR' + randStr(8);
  const rec = {
    id,
    docId: doc.id,
    docTitle: doc.title,
    owner,
    requester: viewerNameOf(s),
    requesterScope: me,
    type,
    org,
    contact,
    purpose,
    bind,
    status: 'pending',
    grantNo: '',
    note: '',
    createdAt: Date.now(),
    handledAt: 0
  };
  await kvxPut(env, 'lr:' + id, JSON.stringify(rec), { expirationTtl: LR_TTL });
  await audit(env, 'license.request', `${me} 就 ${doc.id} 提交转载授权申请`);
  return json({ ok: true, request: publicLicenseRequest(rec), msg: '申请已提交，等待资料上传者或网站管理员处理' });
}

async function listLicenseRequests(request, env, url) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登录' }, 401);
  const scope = scopeOf(s);
  const mode = url.searchParams.get('mode') || 'inbox';
  const rows = [];
  const list = await kvxList(env, { prefix: 'lr:', limit: 1000 });
  for (const k of list.keys.slice(-400)) {
    const rec = await kvxGet(env, k.name, 'json');
    if (!rec) continue;
    if (mode === 'mine' && rec.requesterScope !== scope) continue;
    if (mode === 'inbox' && s.role !== 'platform' && rec.owner !== scope) continue;
    if (mode === 'inbox' && s.role === 'platform') {
      /* 平台可看全部 */
    }
    rows.push(publicLicenseRequest(rec));
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return json({ ok: true, rows: rows.slice(0, 60), licenseTypes: LICENSE_REQUEST_TYPES });
}

async function handleLicenseRequest(request, env, p) {
  const id = (p.split('/')[2] || '').trim();
  if (await tooMany(env, request, 'licdoc', 20, 600)) return json({ ok: false, error: '操作过于频繁' }, 429);
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登录' }, 401);
  const rec = await kvxGet(env, 'lr:' + id, 'json');
  if (!rec) return json({ ok: false, error: '申请不存在或已过期' }, 404);

  const scope = scopeOf(s);
  const isOwner = rec.owner === scope;
  const isPlatform = s.role === 'platform';
  if (!isOwner && !isPlatform) return json({ ok: false, error: '只有资料上传者或网站管理员可以处理该申请' }, 403);
  if (rec.status !== 'pending') return json({ ok: false, error: '该申请已处理完毕' }, 400);

  const body = await readJson(request);
  const action = String(body.action || '');
  const note = String(body.note || '').trim().slice(0, 300);

  if (action === 'approve') {
    const grantNo = 'LK-' + randStr(8);
    rec.status = 'approved';
    rec.grantNo = grantNo;
    rec.note = note;
    rec.handledAt = Date.now();
    await kvxPut(env, 'lr:' + id, JSON.stringify(rec), { expirationTtl: LR_TTL });
    if (rec.bind && rec.requesterScope) {
      await kvxPut(env, `grant:${rec.docId}:${rec.requesterScope}`, JSON.stringify({ grantNo, requestId: id, at: rec.handledAt }), {
        expirationTtl: 365 * 24 * 3600
      });
    }
    await audit(env, 'license.approve', `${scope} 批准 ${rec.docId} 的转载授权（${grantNo}）`);
    return json({
      ok: true,
      request: publicLicenseRequest(rec),
      grant: {
        grantNo,
        docId: rec.docId,
        docTitle: rec.docTitle,
        org: rec.org,
        contact: rec.contact,
        purpose: rec.purpose,
        at: rec.handledAt,
        verifyUrl: `${SITE_URL}/v/${grantNo}`
      },
      msg: `已授权，许可编号 ${grantNo}`
    });
  }

  if (action === 'reject') {
    if (note.length < 2) return json({ ok: false, error: '请填写拒绝原因（至少 2 字）' }, 400);
    rec.status = 'rejected';
    rec.note = note;
    rec.handledAt = Date.now();
    await kvxPut(env, 'lr:' + id, JSON.stringify(rec), { expirationTtl: LR_TTL });
    await audit(env, 'license.reject', `${scope} 驳回 ${rec.docId} 的转载授权申请`);
    return json({ ok: true, request: publicLicenseRequest(rec), msg: '已驳回该申请' });
  }

  return json({ ok: false, error: '未知操作' }, 400);
}

/** 下载前查一次：这个账号是否持有该资料的转载许可 */
export async function grantOf(env, docId, scope) {
  try {
    const rec = await kvxGet(env, `grant:${docId}:${scope}`, 'json');
    return rec && rec.grantNo ? rec.grantNo : '';
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------ 资料身份页 */

const ID_PAGE_CSS = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;background:#0f1216;color:#e8eaed;font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:760px;margin:0 auto;padding:28px 18px 64px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:.4px;color:#9fb4c7;font-size:13px;text-transform:uppercase}
.brand i{width:8px;height:8px;border-radius:50%;background:#4fd1c5;display:inline-block}
h1{font-size:24px;line-height:1.4;margin:18px 0 6px}
.sub{color:#8b98a5;font-size:13px;margin:0 0 22px}
.card{background:#161b22;border:1px solid #232b35;border-radius:14px;padding:18px 18px 6px;margin:0 0 16px}
.card h2{font-size:13px;letter-spacing:.6px;color:#7f8c99;text-transform:uppercase;margin:0 0 12px;font-weight:600}
.row{display:flex;justify-content:space-between;gap:16px;padding:7px 0;border-bottom:1px dashed #232b35;font-size:14px}
.row:last-child{border-bottom:0}
.row span:first-child{color:#8b98a5;flex:0 0 auto}
.row span:last-child{text-align:right;word-break:break-all;color:#dfe4ea}
.tag{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;border:1px solid #2f6f68;color:#5fd3c4;background:rgba(79,209,197,.08)}
.tag.warn{border-color:#7a5a20;color:#e0b45c;background:rgba(224,180,92,.08)}
.notice{color:#c6ced6;font-size:13.5px;line-height:1.8;margin:8px 0 14px}
.qr{display:flex;gap:16px;align-items:center}
.qr svg{background:#fff;padding:6px;border-radius:10px}
.qr .hint{font-size:12.5px;color:#8b98a5;line-height:1.6}
.acts{display:flex;flex-wrap-wrap:wrap;gap:10px;margin-top:6px}
.acts{display:flex;flex-wrap:wrap;gap:10px}
a.btn{display:inline-block;padding:9px 16px;border-radius:10px;font-size:13.5px;text-decoration:none;border:1px solid #2a333f;color:#dbe2e9;background:#1b222b}
a.btn.primary{background:#4fd1c5;border-color:#4fd1c5;color:#07110f;font-weight:600}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;letter-spacing:.3px}
.foot{color:#6f7b87;font-size:12px;text-align:center;margin-top:26px;line-height:1.8}
@media (prefers-color-scheme:light){
 body{background:#f6f7f9;color:#1b2026}
 .card{background:#fff;border-color:#e3e7ec}
 .row{border-color:#eef1f4}
 .row span:first-child{color:#6b7580}
 .row span:last-child{color:#22282f}
 .sub,.foot{color:#7b8794}
 .mono{color:#2c333a}
 a.btn{background:#fff;border-color:#d8dee5;color:#22282f}
 a.btn.primary{background:#0f9b8e;border-color:#0f9b8e;color:#fff}
}
`;

function pageShell(title, bodyHtml, extraHead) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="robots" content="noindex,nofollow">
<style>${ID_PAGE_CSS}</style>
${extraHead || ''}
</head>
<body><div class="wrap">
<div class="brand"><i></i>${SITE_NAME} · 逆流-方舟</div>
${bodyHtml}
<div class="foot">${SITE_HOST} · 公益资料分发平台 · 原创资料请勿擅自转载</div>
</div></body></html>`;
}

export function renderIdentityPage(env, doc, cert) {
  const lic = licenseOf(doc.license);
  const pageUrl = `${SITE_URL}/d/${doc.id}`;
  const verifyUrl = cert ? `${SITE_URL}/v/${cert.code}` : pageUrl;
  let qr = '';
  try {
    qr = qrSvg(verifyUrl, { module: 4, border: 3, dark: '#0f1216' });
  } catch (err) {
    qr = '<div class="mono" style="font-size:12px;color:#8b98a5">二维码内容过长，请直接访问核验链接</div>';
  }
  const body = `
<h1>${esc(doc.title)}${fingerprintOf(doc)}</h1>
<p class="sub">资料身份页 · 编号 <span class="mono">${esc(doc.id)}</span> · 第 ${Number(doc.version || 1)} 版</p>

<div class="card">
  <h2>资料信息</h2>
  <div class="row"><span>资料编号</span><span class="mono">${esc(doc.id)}</span></div>
  <div class="row"><span>分类</span><span>${doc.kind === 'exam' ? '题库' : '学习资料'} · ${esc(doc.grade || '')} · ${esc(doc.province || '')}</span></div>
  <div class="row"><span>原始出处</span><span>${esc(doc.source || '未标注出处')}${fingerprintOf(doc)}</span></div>
  <div class="row"><span>整理者</span><span>${esc(doc.uploaderName || '未署名')}</span></div>
  <div class="row"><span>上传时间</span><span>${esc(fmtTime(doc.createdAt))}</span></div>
  <div class="row"><span>文件大小</span><span>${(Number(doc.size || 0) / 1024).toFixed(1)} KB</span></div>
</div>

<div class="card">
  <h2>授权方式</h2>
  <div class="row"><span>许可类型</span><span><span class="tag">${esc(lic.label)}</span></span></div>
  <p class="notice">${esc(lic.notice)}</p>
</div>

<div class="card">
  <h2>原创存证</h2>
  <div class="row"><span>存证编号</span><span class="mono">${esc(cert ? cert.code : '-')}</span></div>
  <div class="row"><span>存证时间</span><span>${esc(fmtTime(cert ? cert.at : doc.certAt))}</span></div>
  <div class="row"><span>内容指纹</span><span class="mono">${esc(String(doc.sha || '').slice(0, 32) || '-')}</span></div>
  <div class="row"><span>站点签名</span><span class="mono">${esc(cert ? cert.sig : '-')}</span></div>
  <p class="notice">存证编号由资料内容指纹、存档时间与整理者共同派生，站内可随时核验。资料被改动一个字节，编号即对不上；若在站外看到以本平台名义流传的同一份资料，可凭编号回站核验真伪与原始出处。</p>
</div>

<div class="card">
  <h2>溯源二维码</h2>
  <div class="qr">
    ${qr}
    <div class="hint">
      扫码或访问 <span class="mono">${esc(verifyUrl)}</span> 可实时核验本资料的存证信息。<br>
      下载的 PDF 每页都带站点水印与本次下载的追踪码；页面正文另嵌有不可见的零宽指纹，整段复制也能反查资料编号。
    </div>
  </div>
  <div class="acts" style="margin:14px 0 12px">
    <a class="btn primary" href="${SITE_URL}/#/library">进入资料库</a>
    <a class="btn" href="${esc(verifyUrl)}">核验存证</a>
    <a class="btn" href="${SITE_URL}/#/complaint?doc=${esc(doc.id)}">侵权投诉</a>
    <a class="btn" href="${SITE_URL}/#/library?id=${esc(doc.id)}&apply=1">申请转载授权</a>
  </div>
</div>`;
  return pageShell(`${doc.title} · 资料身份页 | ${SITE_NAME}`, body);
}

export function renderVerifyPage(result) {
  if (!result.ok) {
    return pageShell(
      `存证核验 | ${SITE_NAME}`,
      `<h1>存证核验</h1>
       <p class="sub">${esc(result.error || '核验失败')}</p>
       <div class="acts"><a class="btn primary" href="${SITE_URL}/">返回首页</a></div>`
    );
  }
  const d = result.doc;
  const body = `
<h1>存证核验${result.valid ? '通过' : '异常'}</h1>
<p class="sub">编号 <span class="mono">${esc(result.code)}</span> ${result.valid ? '与站内存档一致' : '与站内存档不一致，请谨慎对待'}</p>
<div class="card">
  <h2>核验结果</h2>
  <div class="row"><span>状态</span><span>${result.valid ? '<span class="tag">有效</span>' : '<span class="tag warn">存在差异</span>'}</span></div>
  <div class="row"><span>资料名称</span><span>${esc(d.title)}${fingerprintOf({ id: d.id, certCode: result.code })}</span></div>
  <div class="row"><span>资料编号</span><span class="mono">${esc(d.id)}</span></div>
  <div class="row"><span>整理者</span><span>${esc(d.uploader || '未署名')}</span></div>
  <div class="row"><span>原始出处</span><span>${esc(d.source || '未标注出处')}</span></div>
  <div class="row"><span>授权方式</span><span>${esc(d.licenseLabel)}</span></div>
  <div class="row"><span>存证时间</span><span>${esc(fmtTime(d.certAt))}</span></div>
  <div class="row"><span>内容指纹</span><span class="mono">${esc(String(d.sha || '').slice(0, 32))}</span></div>
  <div class="acts" style="margin:14px 0 12px">
    <a class="btn primary" href="${esc(d.pageUrl)}">查看资料身份页</a>
    <a class="btn" href="${SITE_URL}/#/library">进入资料库</a>
  </div>
</div>`;
  return pageShell(`存证核验 ${result.code} | ${SITE_NAME}`, body);
}

/* ------------------------------------------------------------ API 路由 */

/* 团队协作者在这套版权治理链路里只保留「看」的权利：
   转载授权申请的提交与审批、批量下载告警、存证补建一律不允许，
   否则成员会被 scopeOf() 当成节点所有者，误拿到审批权。 */
const RIGHTS_MEMBER_DENY = [
  [/^\/license-requests$/, 'POST'],
  [/^\/license-requests$/, 'GET'],
  [/^\/license-requests\/[^/]+$/, 'POST'],
  [/^\/rights\/alerts$/, 'GET'],
  [/^\/rights\/backfill-certs$/, 'POST'],
  [/^\/rights\/guard-reset$/, 'POST']
];

async function rightsMemberGate(request, env, p, method) {
  if (!RIGHTS_MEMBER_DENY.some(([re, m]) => re.test(p) && m === method)) return null;
  const s = await session(env, request);
  if (s && s.role === 'member') {
    return json(
      {
        ok: false,
        code: 'member_denied',
        error: '团队协作者不参与转载授权与版权核查，相关事务请交给节点管理员'
      },
      403
    );
  }
  return null;
}

export async function handleRightsRoutes(request, env, p, method, url) {
  if (
    !p.startsWith('/library/') &&
    p !== '/license-requests' &&
    !p.startsWith('/license-requests/') &&
    p !== '/rights/alerts' &&
    p !== '/rights/backfill-certs' &&
    p !== '/rights/guard-reset' &&
    p !== '/verify/cert' &&
    p !== '/verify/text' &&
    p !== '/rights/meta'
  ) {
    return null;
  }

  /* 团队协作者只借阅、只下载、只上传：转载授权审批、批量下载告警、存证补建都属于管理员事务 */
  const mgate = await rightsMemberGate(request, env, p, method);
  if (mgate) return mgate;

  /* 上传/表单需要的授权类型清单 */
  if (p === '/rights/meta' && method === 'GET') {
    return json({
      ok: true,
      licenseTypes: LICENSE_TYPES.map((x) => ({ id: x.id, label: x.label, short: x.short, notice: x.notice, badge: x.badge })),
      defaultLicense: DEFAULT_LICENSE,
      licenseRequestTypes: LICENSE_REQUEST_TYPES,
      ticketTtl: TICKET_TTL_SEC
    });
  }

  /* 存证核验（允许未登录，限流防刷） */
  if (p === '/verify/cert' && method === 'POST') {
    if (await tooMany(env, request, 'verify', 30, 600)) return json({ ok: false, error: '核验过于频繁，请稍后再试' }, 429);
    const body = await readJson(request);
    const r = await verifyCert(env, body.code);
    return json(r, r.ok ? 200 : 404);
  }

  /* 零宽指纹反查（需登录） */
  if (p === '/verify/text' && method === 'POST') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录后再反查来源' }, 401);
    if (await tooMany(env, request, 'fptext', 20, 600)) return json({ ok: false, error: '操作过于频繁' }, 429);
    const body = await readJson(request);
    const hit = decodeFingerprint(body.text);
    if (!hit) return json({ ok: false, error: '这段文字里没有检测到本站指纹' });
    const doc = await loadDoc(env, hit.docId);
    if (!doc) return json({ ok: false, error: '指纹指向的资料已下架', docId: hit.docId });
    return json({
      ok: true,
      doc: {
        id: doc.id,
        title: doc.title,
        uploader: doc.uploaderName || '',
        source: doc.source,
        license: doc.license || DEFAULT_LICENSE,
        licenseLabel: licenseOf(doc.license).label,
        pageUrl: `${SITE_URL}/d/${doc.id}`
      }
    });
  }

  /* 签名下载票据 */
  if (p.startsWith('/library/') && p.endsWith('/ticket') && method === 'POST') {
    const s = await session(env, request);
    if (!s) return json({ ok: false, error: '请先登录后再下载' }, 401);
    if (await tooMany(env, request, 'ticket', 120, 60)) return json({ ok: false, error: '请求过于频繁，请稍后再试' }, 429);
    const id = p.split('/')[2];
    const doc = await loadDoc(env, id);
    if (!doc) return json({ ok: false, error: '资料不存在或已下架' }, 404);
    /* 正在核查的资料只有管理员和这份资料的上传者能取件；协作者只认自己上传的那一份 */
    const holdsOwn =
      s.role === 'platform' ||
      (s.role === 'member' ? !!s.memberId && doc.uploaderId === s.memberId : scopeOf(s) === doc.owner);
    if (doc.reviewHold && !holdsOwn) {
      return json({ ok: false, error: '该资料因版权投诉正在核查，暂不可下载' }, 423);
    }
    const scope = scopeOf(s);
    const guard = await downloadGuard(env, request, scope, s.role);
    if (guard.blocked) {
      if (guard.alert) await raiseAlert(env, guard.alert);
      return json(
        {
          ok: false,
          error: `检测到短时间大量下载，已临时冷却 ${Math.ceil((guard.coolFor || 900) / 60)} 分钟。如确有批量需求请联系网站管理员。`,
          code: 'cooling',
          coolFor: guard.coolFor || 900
        },
        429
      );
    }
    const lic = await grantOf(env, doc.id, scope);
    const ticket = await makeTicket(env, doc, s, lic);
    return json({
      ok: true,
      ...ticket,
      licenseType: doc.license || DEFAULT_LICENSE,
      licenseLabel: licenseOf(doc.license).label,
      licenseNotice: licenseNotice(doc.license),
      title: doc.title,
      fileName: doc.fileName,
      source: doc.source || ''
    });
  }

  /* 存证信息（登录可读，返回结构化数据供页面展示） */
  if (p.startsWith('/library/') && p.endsWith('/cert') && method === 'GET') {
    const id = p.split('/')[2];
    const doc = await loadDoc(env, id);
    if (!doc) return json({ ok: false, error: '资料不存在' }, 404);
    const cert = await certOf(env, doc);
    return json({
      ok: true,
      cert,
      license: { id: doc.license || DEFAULT_LICENSE, label: licenseOf(doc.license).label, notice: licenseNotice(doc.license) },
      identityUrl: `${SITE_URL}/d/${doc.id}`,
      verifyUrl: `${SITE_URL}/v/${cert.code}`
    });
  }

  /* 转载授权申请 */
  if (p === '/license-requests' && method === 'POST') return createLicenseRequest(request, env);
  if (p === '/license-requests' && method === 'GET') return listLicenseRequests(request, env, url);
  if (p.startsWith('/license-requests/') && method === 'POST') return handleLicenseRequest(request, env, p);

  /* 存量资料补建存证索引（仅网站管理员，一次性）：
     早期上传的资料没有 certCode，也没写 cert: 索引，核验页会查不到。
     这里给它们派生编号、落库并补索引，编号从此固定。 */
  if (p === '/rights/backfill-certs' && method === 'POST') {
    const s = await session(env, request);
    if (!s || s.role !== 'platform') return json({ ok: false, error: '仅网站管理员可执行' }, 403);
    const listed = await kvxList(env, { prefix: 'doc:' });
    let patched = 0;
    let skipped = 0;
    let failed = 0;
    for (const item of listed.keys) {
      try {
        const doc = await kvxGet(env, item.name, 'json');
        if (!doc || !doc.id) {
          skipped++;
          continue;
        }
        const cert = await certOf(env, { ...doc, certCode: '' });
        const indexed = await kvxGet(env, 'cert:' + cert.code);
        if (doc.certCode === cert.code && indexed) {
          skipped++;
          continue;
        }
        doc.certCode = cert.code;
        doc.certAt = Number(doc.certAt || doc.createdAt || Date.now());
        doc.certSig = cert.sig;
        await kvxPut(env, 'doc:' + doc.id, JSON.stringify(doc));
        await kvxPut(env, 'cert:' + cert.code, JSON.stringify({ docId: doc.id, sha: doc.sha || '' }));
        patched++;
      } catch (err) {
        failed++;
      }
    }
    return json({ ok: true, total: listed.keys.length, patched, skipped, failed });
  }

  /* 批量下载告警（仅网站管理员） */
  /* 误冷却自救：管理员可清掉批量下载计数（也用于验证告警链路后的复位） */
  if (p === '/rights/guard-reset' && method === 'POST') {
    const s0 = await session(env, request);
    if (!s0 || s0.role !== 'platform') return json({ ok: false, error: '仅网站管理员可操作' }, 403);
    let removed = 0;
    try {
      const l = await env.FILES.list({ prefix: 'guard/', limit: 100 });
      for (const o of l.objects || []) {
        await env.FILES.delete(o.key);
        removed += 1;
      }
    } catch (err) {
      return json({ ok: false, error: '清除失败：' + (err && err.message) }, 500);
    }
    await audit(env, 'guard.reset', `${scopeOf(s0)} 清除了 ${removed} 条下载计数`);
    return json({ ok: true, removed });
  }

  if (p === '/rights/alerts' && method === 'GET') return listAlerts(env, request);

  return null;
}

/* ------------------------------------------------------------ 公开页面路由 */

const PUBLIC_PATH = /^\/(d|v)\/[A-Za-z0-9-]{1,32}$/;

export async function handleRightsPublic(request, env, url) {
  const p = url.pathname;
  if (!PUBLIC_PATH.test(p)) return null;
  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD') return new Response('Method Not Allowed', { status: 405 });

  const [, kind, rawId] = p.match(/^\/(d|v)\/([A-Za-z0-9-]{1,32})$/);

  if (kind === 'd') {
    const doc = await loadDoc(env, rawId.toUpperCase());
    if (!doc) {
      return new Response(
        pageShell('资料不存在', `<h1>资料不存在</h1><p class="sub">该资料可能已下架或被移除。</p>
        <div class="acts"><a class="btn primary" href="${SITE_URL}/#/library">返回资料库</a></div>`),
        { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } }
      );
    }
    if (doc.reviewHold) {
      return new Response(
        pageShell('核查中', `<h1>该资料正在核查</h1><p class="sub">因收到版权相关投诉，本资料暂时隐藏，管理员核查完成后会恢复或下架。</p>
        <div class="acts"><a class="btn primary" href="${SITE_URL}/#/library">返回资料库</a></div>`),
        { status: 423, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } }
      );
    }
    const cert = await certOf(env, doc);
    return new Response(renderIdentityPage(env, doc, cert), {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }
    });
  }

  // /v/:code 既是存证编号，也可能是许可编号 LK-XXXXXXXX
  const code = rawId.toUpperCase();
  if (code.startsWith('LK-')) {
    const rows = await kvxList(env, { prefix: 'lr:', limit: 1000 });
    let hit = null;
    for (const k of rows.keys.slice(-300)) {
      const rec = await kvxGet(env, k.name, 'json');
      if (rec && rec.grantNo === code) {
        hit = rec;
        break;
      }
    }
    if (!hit) {
      return new Response(
        pageShell('许可不存在', `<h1>未找到该许可编号</h1><p class="sub">请核对编号后重试，或联系资料上传者。</p>
        <div class="acts"><a class="btn primary" href="${SITE_URL}/">返回首页</a></div>`),
        { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } }
      );
    }
    return new Response(
      pageShell(
        `转载许可 ${code} | ${SITE_NAME}`,
        `<h1>转载许可凭证</h1>
         <p class="sub">许可编号 <span class="mono">${esc(code)}</span></p>
         <div class="card">
           <h2>许可信息</h2>
           <div class="row"><span>被授权方</span><span>${esc(hit.org)}</span></div>
           <div class="row"><span>授权资料</span><span>${esc(hit.docTitle)}（<span class="mono">${esc(hit.docId)}</span>）</span></div>
           <div class="row"><span>使用方式</span><span>${esc((LICENSE_REQUEST_TYPES.find((x) => x.id === hit.type) || {}).label || hit.type)}</span></div>
           <div class="row"><span>使用范围</span><span>${esc(hit.purpose)}</span></div>
           <div class="row"><span>授权时间</span><span>${esc(fmtTime(hit.handledAt))}</span></div>
         </div>
         <p class="notice">本许可仅覆盖上述用途与范围，超出范围使用仍视为侵权。</p>`
      ),
      { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } }
    );
  }

  const result = await verifyCert(env, code);
  return new Response(renderVerifyPage(result), {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }
  });
}

export const RIGHTS_CONSTANTS = {
  LICENSE_TYPES,
  LICENSE_REQUEST_TYPES,
  COPYRIGHT_COMPLAINT_TYPES,
  TICKET_TTL_SEC,
  /* 前端表单用的授权申请用途清单 */
  licenseRequestTypes: LICENSE_REQUEST_TYPES
};
