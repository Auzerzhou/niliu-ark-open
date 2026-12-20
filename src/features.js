/**
 * 逆流-方舟 · 扩展能力模块
 *
 * 覆盖：
 *   1) 限时只读链接（带时效与下载次数、可撤销、访客免登录）
 *   2) 资源举报（提交 → 网站管理员核查 → 用户跟进进度）
 *   3) 资源有误上报（提交 → 直达上传者处理）
 *   4) 节点准入认证（新建节点需网站管理员认证后才解锁全部权限）
 *   5) 风控审计日志与 PDF 溯源水印
 *
 * 说明：本文件独立实现会话校验与限流所需的底层工具，
 * 以避免与 index.js 形成循环引用；两边实现保持一致。
 */

import { kvxGet, kvxPut, kvxDel, kvxList } from './kvx.js';
import { mailNodeReview, mailDocNotice } from './mail.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

const SHARE_HOURS_ALLOW = [1, 6, 24, 72, 168];
const SHARE_MAX_DOWNLOADS = 200;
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
  pending: '待核查',
  reviewing: '核查中',
  resolved: '已处理',
  dismissed: '不予处理',
  open: '待处理',
  fixed: '已修正',
  rejected: '无需处理'
};
const NODE_STATUS_LABEL = { pending: '待认证', verified: '已认证', rejected: '已驳回' };
const NODE_STATUS_MSG = {
  pending: '节点已创建，正在等待网站管理员认证。认证通过前可浏览与下载资料，暂不能上传资料或创建分享链接。',
  verified: '节点已完成认证，已解锁全部权限。',
  rejected: '节点认证未通过，仅可浏览与下载资料。如有疑问请联系网站管理员。'
};

const TICKET_TTL = 90 * 24 * 3600;
const AUDIT_TTL = 30 * 24 * 3600;

/* ------------------------------------------------------------ 基础工具 */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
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

async function sign(env, data) {
  const secret = env.SESSION_SECRET || 'niliu-ark-dev-only-secret-SET-SESSION_SECRET-IN-PROD';
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64url(new Uint8Array(sig));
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

// 限流：内存滑动窗口为主，只有真正触发限流时才往 KV 写一条封禁标记。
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

function randStr(len, alphabet) {
  const chars = alphabet || 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let out = '';
  for (const b of buf) out += chars[b % chars.length];
  return out;
}

export async function sha256hex(data) {
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ------------------------------------------------------------ 风控审计 */

export async function auditLog(env, kind, detail) {
  try {
    const id = `audit:${Date.now()}:${randStr(6)}`;
    await kvxPut(env, id, JSON.stringify({ kind, detail, at: Date.now() }), { expirationTtl: AUDIT_TTL });
  } catch (err) {
    console.error('audit_failed', err && err.message);
  }
}

async function listAudit(env, request) {
  const s = await session(env, request);
  if (!s || s.role !== 'platform') return json({ ok: false, error: '仅网站管理员可查看审计日志' }, 403);
  const list = await kvxList(env, { prefix: 'audit:', limit: 200 });
  const keys = list.keys.slice(-40).reverse();
  const rows = [];
  for (const k of keys) {
    const rec = await kvxGet(env, k.name, 'json');
    if (rec) rows.push({ kind: rec.kind, detail: rec.detail, at: rec.at });
  }
  return json({ ok: true, rows: rows.slice(0, 20) });
}

/* ------------------------------------------------------------ 溯源水印 */

// 站点对外地址：写进 PDF 水印与元数据，资料被二次转发时仍能带回来源
export const SITE_HOST = 'ark.example.com';
export const SITE_NAME = 'NILIU-ARK';

// pdf-lib 内置字体只覆盖 Latin-1，非 ASCII 字符会让 drawText 直接抛错，先统一降级
function latin(s) {
  return String(s == null ? '' : s).replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

// 32 位 FNV-1a：页脚水印、斜向水印、PDF 属性、响应头共用同一个追踪码，事后可比对
function traceCode(parts) {
  const str = parts.join('|');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, '0');
}

// 一次下载对应一个溯源标记：哪份资料、谁下载、从哪条链路、第几次、什么时间
export function traceTag(meta) {
  if (typeof meta === 'string') meta = { who: meta };
  const m = meta || {};
  const at = new Date(m.at || Date.now());
  const iso = at.toISOString().replace('T', ' ').slice(0, 16) + 'Z';
  const docId = latin(m.docId || '-');
  const who = latin(m.who || 'GUEST');
  const via = latin(m.via || 'link');
  const seq = Number(m.seq || 0);
  const code = traceCode([docId, who, via, iso, String(seq)]);
  const parts = [`TRACE ${code}`, `DOC ${docId}`, `BY ${who}`, `VIA ${via}`, iso];
  if (seq > 0) parts.push('DL#' + seq);
  // 授权凭证编号与存证编号一并印进水印：站外流传的同一份文件也能凭编号回溯授权链
  if (m.lic) parts.push('LIC ' + latin(m.lic));
  if (m.cert) parts.push('CERT ' + latin(m.cert));
  return { code, iso, docId, who, via, seq, at: at.getTime(), line: parts.join('  |  ') };
}

// 中文子集字体（1.6MB）与站点标志按需加载：只有真正要写水印时才解码进内存
const LOGO_RATIO = 216 / 240;
let wmAssetsPromise = null;

// base64 -> 字节：Workers 与 Node 都有 atob，比依赖运行时新 API 更稳
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function loadWatermarkAssets() {
  if (!wmAssetsPromise) {
    wmAssetsPromise = Promise.all([
      import('@pdf-lib/fontkit'),
      import('./fonts/ark-cn.js'),
      import('./asset/logo-wm.js')
    ])
      .then(([fontkitMod, fontMod, logoMod]) => ({
        fontkit: fontkitMod.default || fontkitMod,
        fontBytes: b64ToBytes(fontMod.default || ''),
        logoBytes: b64ToBytes(logoMod.default || '')
      }))
      .catch((err) => {
        wmAssetsPromise = null;
        throw err;
      });
  }
  return wmAssetsPromise;
}

export async function watermarkPdf(buf, trace, doc) {
  try {
    const { PDFDocument, StandardFonts, rgb, degrees } = await import('pdf-lib');
    const pdf = await PDFDocument.load(buf, { updateMetadata: false });
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    const t = typeof trace === 'string' ? { line: trace } : (trace || {});
    const d = doc || {};
    const line = latin(t.line || '');
    const code = latin(t.code || '');
    const notice = `${SITE_HOST}  |  ${SITE_NAME}  |  FOR INTERNAL TEACHING ONLY - DO NOT REDISTRIBUTE`;

    // 资料原始出处：上传时上传者必填，逐页印出来，截图外传后也能追回来源
    const sourceRaw = String(d.source || '').trim();
    const sourceText = sourceRaw || '未标注出处';

    // 中文字体与站点标志尽力加载，失败则退化成纯 ASCII 水印，绝不阻断下载
    let cn = null;
    let logo = null;
    try {
      const assets = await loadWatermarkAssets();
      pdf.registerFontkit(assets.fontkit);
      cn = await pdf.embedFont(assets.fontBytes, { subset: true });
      logo = await pdf.embedPng(assets.logoBytes);
    } catch (assetErr) {
      console.error('pdf_asset_error', assetErr && assetErr.message);
      cn = null;
      logo = null;
    }
    const cnFont = cn || font;

    // 超宽文本按实际字宽截断，避免小页/横版页溢出到纸张外
    const fit = (text, size, maxW, f) => {
      if (!text) return '';
      const ff = f || font;
      if (ff.widthOfTextAtSize(text, size) <= maxW) return text;
      let s2 = text;
      while (s2.length > 4 && ff.widthOfTextAtSize(s2 + '...', size) > maxW) s2 = s2.slice(0, -1);
      return s2 + '...';
    };

    // 出处最长 120 字，页脚保留整行截断版，斜向水印用更短的版本
    const srcAscii = latin(sourceText).replace(/\?+/g, '?');
    const srcFallback = /[^?\s]/.test(srcAscii) ? `SOURCE: ${srcAscii}` : 'SOURCE: see document properties';
    const srcFooterText = cn ? `原始出处 / SOURCE: ${sourceText}` : srcFallback;
    const srcDiagText = cn ? sourceText : srcAscii;

    for (const page of pdf.getPages()) {
      const { width, height } = page.getSize();
      const logoW = 30;
      const logoH = logoW * LOGO_RATIO;
      const textX = logo ? 16 + logoW + 8 : 16;
      const maxW = Math.max(width - textX - 16, 60);

      // 页脚左侧站点标志
      if (logo) {
        page.drawImage(logo, { x: 16, y: 8, width: logoW, height: logoH, opacity: 0.85 });
      }
      // 1) 页脚首行：资料原始出处
      page.drawText(fit(srcFooterText, 7.5, maxW, cnFont), {
        x: textX,
        y: 30,
        size: 7.5,
        font: cnFont,
        color: rgb(0.3, 0.3, 0.3),
        opacity: 0.95
      });
      // 2) 页脚第二行：来源站点 + 授权范围
      page.drawText(fit(notice, 6.5, maxW, font), {
        x: textX,
        y: 20,
        size: 6.5,
        font,
        color: rgb(0.42, 0.42, 0.42),
        opacity: 0.95
      });
      // 3) 页脚第三行：本次下载的完整溯源信息（追踪码 + 资料 + 下载者 + 链路 + 时间 + 第几次）
      page.drawText(fit(line, 7, maxW, bold), {
        x: textX,
        y: 11,
        size: 7,
        font: bold,
        color: rgb(0.34, 0.34, 0.34),
        opacity: 0.95
      });
      // 4) 页眉细行 + 右上角小标志：只裁掉页脚也仍能回溯来源
      const headText = code ? `${SITE_HOST}  |  TRACE ${code}` : `${SITE_HOST}  |  ${line}`;
      page.drawText(fit(headText, 6, Math.max(width - 80, 60), font), {
        x: 16,
        y: Math.max(height - 14, 4),
        size: 6,
        font,
        color: rgb(0.5, 0.5, 0.5),
        opacity: 0.45
      });
      if (logo) {
        page.drawImage(logo, {
          x: width - 16 - 22,
          y: Math.max(height - 27, 4),
          width: 22,
          height: 22 * LOGO_RATIO,
          opacity: 0.4
        });
      }
      // 5) 页面中部斜向水印：标志 + 站点名 + 域名 + 追踪码 + 原始出处
      if (logo) {
        page.drawImage(logo, {
          x: width * 0.3 - 18,
          y: height * 0.52 + 16,
          width: 196,
          height: 196 * LOGO_RATIO,
          opacity: 0.09,
          rotate: degrees(32)
        });
      }
      page.drawText(SITE_NAME, {
        x: width * 0.3,
        y: height * 0.52,
        size: 24,
        font: bold,
        color: rgb(0.5, 0.5, 0.5),
        opacity: 0.11,
        rotate: degrees(32)
      });
      page.drawText(SITE_HOST, {
        x: width * 0.28,
        y: height * 0.52 - 22,
        size: 13,
        font,
        color: rgb(0.5, 0.5, 0.5),
        opacity: 0.14,
        rotate: degrees(32)
      });
      if (code) {
        page.drawText('#' + code, {
          x: width * 0.28,
          y: height * 0.52 - 40,
          size: 10,
          font: bold,
          color: rgb(0.5, 0.5, 0.5),
          opacity: 0.16,
          rotate: degrees(32)
        });
      }
      if (srcDiagText) {
        page.drawText(fit(srcDiagText, 10.5, width * 0.62, cnFont), {
          x: width * 0.24,
          y: height * 0.52 - 58,
          size: 10.5,
          font: cnFont,
          color: rgb(0.5, 0.5, 0.5),
          opacity: 0.13,
          rotate: degrees(32)
        });
      }
    }

    // 6) 元数据落款：文件被单独拷走后，属性里仍带着出处、上传者、节点与追踪码
    try {
      const titleBits = [d.title, d.source].filter(Boolean).join(' · ');
      const subject = [
        `TRACE ${t.code || '-'}`,
        `DOC ${t.docId || d.id || '-'}`,
        `BY ${t.who || '-'} VIA ${t.via || '-'} AT ${t.iso || '-'}`,
        `SRC ${d.source || '-'}`,
        `UPLOADER ${d.uploaderName || '-'}`,
        `NODE ${d.owner || '-'}`
      ].join(' | ');
      pdf.setProducer(`${SITE_NAME}  ${SITE_HOST}`);
      pdf.setCreator(`${SITE_NAME}  https://${SITE_HOST}`);
      pdf.setAuthor(`${d.uploaderName || SITE_NAME}  via https://${SITE_HOST}`);
      if (titleBits) pdf.setTitle(`${titleBits} | ${SITE_NAME}`);
      pdf.setSubject(subject);
      const kw = [SITE_NAME, SITE_HOST];
      if (t.code) kw.push('trace:' + t.code);
      if (t.docId || d.id) kw.push('doc:' + (t.docId || d.id));
      if (d.version) kw.push('v' + d.version);
      if (d.chainId) kw.push('chain:' + d.chainId);
      if (d.owner) kw.push('node:' + d.owner);
      if (d.sha) kw.push('sha:' + String(d.sha).slice(0, 12));
      pdf.setKeywords(kw);
      const now = new Date();
      pdf.setCreationDate(now);
      pdf.setModificationDate(now);
    } catch (metaErr) {
      console.error('pdf_meta_error', metaErr && metaErr.message);
    }
    return await pdf.save({ useObjectStreams: false });
  } catch (err) {
    console.error('pdf_watermark_error', err && err.message);
    return null;
  }
}

export async function serveDocFile(env, doc, obj, trace) {
  const t = typeof trace === 'string' ? { line: trace, code: '' } : (trace || {});
  const mime = doc.mime || (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream';
  const fileName = String(doc.fileName || 'file');
  const asciiName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const headers = new Headers();
  headers.set('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Ark-Source', encodeURIComponent(doc.source || ''));
  headers.set('X-Ark-Title', encodeURIComponent(doc.title || ''));
  headers.set('X-Ark-Trace', encodeURIComponent(t.line || ''));
  headers.set('X-Ark-Trace-Code', t.code || '');
  headers.set('X-Ark-Doc', encodeURIComponent(doc.id || ''));
  // 文件直链一律不允许被搜索引擎索引或缓存
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  headers.set('X-Ark-License', encodeURIComponent(doc.license || 'internal'));
  if (doc.certCode) headers.set('X-Ark-Cert', String(doc.certCode));

  if (/pdf/i.test(mime) && Number(doc.size || 0) <= 45 * 1024 * 1024) {
    let raw = null;
    try {
      raw = new Uint8Array(await obj.arrayBuffer());
      const marked = await watermarkPdf(raw, t, doc);
      if (marked) {
        headers.set('Content-Type', 'application/pdf');
        headers.set('Content-Length', String(marked.length));
        headers.set('X-Ark-Watermark', 'pdf');
        headers.set('X-Ark-Trace-Time', t.iso || '');
        return new Response(marked, { headers });
      }
    } catch (err) {
      console.error('watermark_failed', err && err.message);
    }
    // 水印失败时 obj.body 可能已被消费，改用已读出的字节返回原文件，保证仍可下载
    if (raw) {
      headers.set('Content-Type', mime);
      headers.set('Content-Length', String(raw.length));
      return new Response(raw, { headers });
    }
  }

  headers.set('Content-Type', mime);
  if (doc.size) headers.set('Content-Length', String(doc.size));
  return new Response(obj.body, { headers });
}

/* ------------------------------------------------------------ 公共小工具 */

function viewerOf(s) {
  return s.role === 'platform' ? 'platform' : String(s.nodeId || '');
}

function viewerName(s) {
  if (s.role === 'platform') return '网站管理员';
  if (s.role === 'member') return String(s.name || '团队协作者');
  return String(s.nodeId || '节点管理员');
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

async function purgeDoc(env, doc) {
  try {
    await env.FILES.delete(doc.key);
  } catch (err) {
    console.error('r2_delete_failed', err && err.message);
  }
  await kvxDel(env, 'doc:' + doc.id);
  if (doc.sha) {
    const rec = await kvxGet(env, 'sha:' + doc.sha, 'json');
    if (rec && Array.isArray(rec.docIds)) {
      const left = rec.docIds.filter((x) => x !== doc.id);
      if (left.length) await kvxPut(env, 'sha:' + doc.sha, JSON.stringify({ ...rec, docIds: left }));
      else await kvxDel(env, 'sha:' + doc.sha);
    }
  }
  const cur = Number((await kvxGet(env, 'stat:files')) || 0);
  await kvxPut(env, 'stat:files', String(Math.max(0, cur - 1)));
  // 同步从最近写入队列里移除，避免列表接口补位时把已删资料又拉出来
  const recent = await kvxGet(env, 'lib:recent', 'json');
  if (Array.isArray(recent) && recent.includes(doc.id)) {
    const left = recent.filter((x) => x !== doc.id);
    if (left.length) await kvxPut(env, 'lib:recent', JSON.stringify(left));
    else await kvxDel(env, 'lib:recent');
  }
}

function publicShare(rec) {
  const now = Date.now();
  return {
    token: rec.token,
    docId: rec.docId,
    docTitle: rec.docTitle,
    hours: rec.hours,
    maxDownloads: rec.maxDownloads,
    left: rec.left,
    downloads: rec.downloads,
    createdBy: rec.createdBy,
    createdAt: rec.createdAt,
    exp: rec.exp,
    oneTime: !!rec.oneTime,
    bindFirst: !!rec.bindFirst,
    boundTo: rec.boundTo || '',
    expired: now > rec.exp,
    exhausted: rec.left <= 0,
    // 绑定型链接一旦被首个访问者占用，对其他人即视为失效
    locked: !!(rec.boundTo && rec.boundTo !== '__probe__'),
    active: now <= rec.exp && rec.left > 0
  };
}

function docIdFromPath(p, suffix) {
  const raw = p.slice('/library/'.length, p.length - suffix.length);
  return decodeURIComponent(raw).replace(/\/$/, '');
}

async function requireVerifiedNode(env, s) {
  /* 团队协作者继承所属节点的认证状态：节点被撤销认证时，成员的上传也要一起停 */
  if (s.role !== 'node' && s.role !== 'member') return { ok: true };
  let node = await kvxGet(env, 'node:' + s.nodeId, 'json');
  for (let i = 0; i < 2 && node && (node.status || 'verified') !== 'verified'; i++) {
    await new Promise((r) => setTimeout(r, 400));
    node = (await kvxGet(env, 'node:' + s.nodeId, 'json')) || node;
  }
  if (!node) return { ok: false, resp: json({ ok: false, error: '节点不存在' }, 404) };
  const st = node.status || 'verified';
  if (st !== 'verified') {
    return {
      ok: false,
      resp: json({ ok: false, error: NODE_STATUS_MSG[st] || '节点尚未通过认证', code: 'node_' + st }, 403)
    };
  }
  return { ok: true, node };
}

/* ------------------------------------------------------------ 路由分发 */

/* 团队协作者的能力边界：查阅资料库、下载、上传。
   分享链接、投诉/举报/问题处理队列、节点审核、风控审计都属于节点管理员与网站管理员的事，
   在路由层先挡一次，避免各接口各自漏判。 */
const MEMBER_DENY = [
  [/^\/library\/[^/]+\/share$/, 'POST'],
  [/^\/library\/[^/]+\/shares$/, 'GET'],
  [/^\/complaints$/, 'GET'],
  [/^\/complaints\/inbox$/, 'GET'],
  [/^\/complaints\/[^/]+$/, 'POST'],
  [/^\/reports$/, 'GET'],
  [/^\/reports\/[^/]+$/, 'POST'],
  [/^\/issues\/inbox$/, 'GET'],
  [/^\/issues\/[^/]+$/, 'POST'],
  [/^\/nodes\/[^/]+\/review$/, 'POST'],
  [/^\/audit$/, 'GET']
];

async function memberGate(request, env, p, method) {
  if (!MEMBER_DENY.some(([re, m]) => re.test(p) && m === method)) return null;
  const s = await session(env, request);
  if (s && s.role === 'member') {
    return json(
      {
        ok: false,
        code: 'member_denied',
        error: '团队协作者仅可查阅、下载与上传资料；分享链接、举报与侵权处理由节点管理员负责'
      },
      403
    );
  }
  return null;
}

export async function handleFeatureRoutes(request, env, p, method, url) {
  if (!p.startsWith('/share/') && !p.startsWith('/library/') && !p.startsWith('/reports') &&
      !p.startsWith('/issues') && !p.startsWith('/complaints') && !p.startsWith('/nodes/') && p !== '/audit') {
    return null;
  }

  const gate = await memberGate(request, env, p, method);
  if (gate) return gate;

  /* 限时只读链接 */
  if (p.startsWith('/library/') && p.endsWith('/share') && method === 'POST') return createShare(request, env, p);
  if (p.startsWith('/library/') && p.endsWith('/shares') && method === 'GET') return listShares(request, env, p);
  if (p.startsWith('/library/') && p.endsWith('/report') && method === 'POST') return createReport(request, env, p);
  if (p.startsWith('/library/') && p.endsWith('/issue') && method === 'POST') return createIssue(request, env, p);
  if (p.startsWith('/share/') && p.endsWith('/download') && method === 'GET') return shareDownload(request, env, p);
  if (p.startsWith('/share/') && method === 'DELETE') return revokeShare(request, env, p);
  if (p.startsWith('/share/') && method === 'GET') return shareInfo(request, env, p);

  /* 侵权投诉（上传界面入口 → 网站管理员 + 被投诉资料的上传者共同处理） */
  if (p === '/complaints' && method === 'POST') return createComplaint(request, env);
  if (p === '/complaints' && method === 'GET') return listComplaints(request, env);
  if (p === '/complaints/mine' && method === 'GET') return myComplaints(request, env);
  if (p === '/complaints/inbox' && method === 'GET') return inboxComplaints(request, env);
  if (p.startsWith('/complaints/') && method === 'POST') return handleComplaint(request, env, p);

  /* 举报核查 */
  if (p === '/reports' && method === 'GET') return listReports(request, env);
  if (p === '/reports/mine' && method === 'GET') return myReports(request, env);
  if (p.startsWith('/reports/') && method === 'POST') return handleReport(request, env, p);

  /* 资源有误上报 */
  if (p === '/issues/mine' && method === 'GET') return myIssues(request, env);
  if (p === '/issues/inbox' && method === 'GET') return inboxIssues(request, env);
  if (p.startsWith('/issues/') && method === 'POST') return handleIssue(request, env, p);

  /* 节点认证 */
  if (p.startsWith('/nodes/') && p.endsWith('/review') && method === 'POST') return reviewNode(request, env, p);

  /* 风控审计 */
  if (p === '/audit' && method === 'GET') return listAudit(env, request);

  return null;
}

/* ------------------------------------------------------------ 限时只读链接 */

async function createShare(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入后再创建分享链接' }, 401);
  if (await tooMany(env, request, 'share.new', 40, 3600)) {
    return json({ ok: false, error: '创建分享链接过于频繁，请稍后再试' }, 429);
  }

  const id = docIdFromPath(p, '/share');
  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在或已被撤下' }, 404);

  const viewer = viewerOf(s);
  if (s.role !== 'platform' && doc.owner !== viewer) {
    return json({ ok: false, error: '只能为自己上传的资料创建分享链接' }, 403);
  }

  const gate = await requireVerifiedNode(env, s);
  if (!gate.ok) return gate.resp;

  const body = await readJson(request);
  const hours = SHARE_HOURS_ALLOW.includes(Number(body.hours)) ? Number(body.hours) : 24;
  const oneTime = !!body.oneTime;
  const bindFirst = !!body.bindFirst;
  // 一次性链接的下载次数恒为 1，跟手动填的次数无关
  const maxDownloads = oneTime ? 1 : Math.min(Math.max(Number(body.maxDownloads) || 10, 1), SHARE_MAX_DOWNLOADS);
  const token = randStr(24, 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  const now = Date.now();
  const rec = {
    token,
    docId: doc.id,
    docTitle: doc.title,
    hours,
    maxDownloads,
    left: maxDownloads,
    downloads: 0,
    oneTime,
    bindFirst,
    boundTo: '',
    createdBy: viewer,
    createdAt: now,
    exp: now + hours * 3600 * 1000
  };

  await kvxPut(env, 'share:' + token, JSON.stringify(rec), {
    expirationTtl: Math.max(hours * 3600, 60)
  });
  await auditLog(
    env,
    'share.create',
    `${viewer} 为 ${doc.id} 创建 ${hours} 小时 / ${maxDownloads} 次链接${oneTime ? '（一次性）' : ''}${bindFirst ? '（绑定首个访问者）' : ''}`
  );

  const origin = new URL(request.url).origin;
  return json({
    ok: true,
    share: publicShare(rec),
    url: `${origin}/#/s/${token}`
  });
}

async function listShares(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const id = docIdFromPath(p, '/shares');
  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在或已被撤下' }, 404);

  const viewer = viewerOf(s);
  if (s.role !== 'platform' && doc.owner !== viewer) {
    return json({ ok: false, error: '只能查看自己资料的分享链接' }, 403);
  }

  const list = await kvxList(env, { prefix: 'share:', limit: 500 });
  const rows = [];
  for (const k of list.keys) {
    const rec = await kvxGet(env, k.name, 'json');
    if (rec && rec.docId === id) rows.push(publicShare(rec));
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return json({ ok: true, shares: rows });
}

async function revokeShare(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const token = decodeURIComponent(p.slice('/share/'.length)).replace(/\/$/, '');
  const rec = await kvxGet(env, 'share:' + token, 'json');
  if (!rec) return json({ ok: false, error: '分享链接不存在或已过期' }, 404);

  const viewer = viewerOf(s);
  if (s.role !== 'platform' && rec.createdBy !== viewer) {
    return json({ ok: false, error: '只能撤销自己创建的分享链接' }, 403);
  }
  await kvxDel(env, 'share:' + token);
  await auditLog(env, 'share.revoke', `${viewer} 撤销链接 ${token.slice(0, 6)}***`);
  return json({ ok: true, token });
}

async function shareInfo(request, env, p) {
  if (await tooMany(env, request, 'share.info', 120, 60)) {
    return json({ ok: false, error: '访问过于频繁，请稍后再试' }, 429);
  }
  const token = decodeURIComponent(p.slice('/share/'.length)).replace(/\/$/, '');
  const rec = await kvxGet(env, 'share:' + token, 'json');
  if (!rec) return json({ ok: false, error: '链接无效或已过期' }, 404);

  const share = publicShare(rec);
  const doc = await kvxGet(env, 'doc:' + rec.docId, 'json');
  if (!doc) return json({ ok: false, error: '资料已被撤下，链接失效', share }, 404);

  return json({
    ok: true,
    share,
    doc: {
      id: doc.id,
      title: doc.title,
      kind: doc.kind,
      province: doc.province,
      grade: doc.grade,
      source: doc.source,
      note: doc.note || '',
      fileName: doc.fileName,
      size: doc.size,
      mime: doc.mime,
      uploaderName: doc.uploaderName,
      createdAt: doc.createdAt
    }
  });
}

async function shareDownload(request, env, p) {
  if (await tooMany(env, request, 'share.dl', 60, 60)) {
    return json({ ok: false, error: '下载过于频繁，请稍后再试' }, 429);
  }
  const token = decodeURIComponent(p.slice('/share/'.length, p.length - '/download'.length)).replace(/\/$/, '');
  const rec = await kvxGet(env, 'share:' + token, 'json');
  if (!rec) return json({ ok: false, error: '链接无效或已过期' }, 404);

  if (Date.now() > rec.exp) return json({ ok: false, error: '链接已过期，请联系分享者重新生成' }, 410);
  if (rec.left <= 0) return json({ ok: false, error: '链接的可下载次数已用完', code: 'exhausted' }, 410);

  // 绑定型链接：只认第一个真正下载的人，别人拿到链接也用不了
  const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  if (rec.bindFirst && rec.boundTo && rec.boundTo !== clientIp) {
    return json({ ok: false, error: '该链接已绑定其他访问者，无法使用', code: 'bound' }, 403);
  }

  const doc = await kvxGet(env, 'doc:' + rec.docId, 'json');
  if (!doc) return json({ ok: false, error: '资料已被撤下，链接失效' }, 404);

  if (doc.reviewHold) {
    return json({ ok: false, error: '该资料因版权投诉正在核查，暂时无法下载', code: 'review_hold' }, 423);
  }

  const obj = await env.FILES.get(doc.key);
  if (!obj) return json({ ok: false, error: '文件存储异常，暂时无法下载' }, 404);

  rec.left -= 1;
  rec.downloads = (rec.downloads || 0) + 1;
  if (rec.bindFirst && !rec.boundTo) rec.boundTo = clientIp;
  if (rec.oneTime) {
    // 一次性链接用完即焚，避免链接被二次转发
    await kvxDel(env, 'share:' + token);
  } else {
    await kvxPut(env, 'share:' + token, JSON.stringify(rec), {
      expirationTtl: Math.max(Math.floor((rec.exp - Date.now()) / 1000), 60)
    });
  }

  doc.downloads = (doc.downloads || 0) + 1;
  const trace = traceTag({ who: 'GUEST', via: 'share', docId: doc.id, seq: doc.downloads, cert: doc.certCode || '' });
  const dlRec = Array.isArray(doc.dlTrace) ? doc.dlTrace : [];
  dlRec.unshift({ code: trace.code, who: 'GUEST', via: 'share', at: trace.iso, share: token.slice(0, 6) });
  doc.dlTrace = dlRec.slice(0, 8);
  await saveDoc(env, doc);
  await auditLog(env, 'share.download', `${doc.id} via ${token.slice(0, 6)}*** 余 ${rec.left} 次`);

  return serveDocFile(env, doc, obj, trace);
}

/* ------------------------------------------------------------ 举报核查 */

async function createReport(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入后再举报' }, 401);
  if (await tooMany(env, request, 'report', 20, 3600)) {
    return json({ ok: false, error: '提交举报过于频繁，请稍后再试' }, 429);
  }

  const id = docIdFromPath(p, '/report');
  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在或已被撤下' }, 404);

  const viewer = viewerOf(s);
  if (doc.owner === viewer) return json({ ok: false, error: '不能举报自己上传的资料' }, 403);

  const body = await readJson(request);
  const reason = String(body.reason || '').trim();
  const detail = String(body.detail || '').trim();
  if (!REPORT_REASONS.includes(reason)) return json({ ok: false, error: '请选择举报原因' }, 400);
  if (detail.length > 300) return json({ ok: false, error: '补充说明请控制在 300 字以内' }, 400);

  const dupKey = `rpt:${doc.id}:${viewer}`;
  if (await kvxGet(env, dupKey)) {
    return json({ ok: false, error: '你已举报过这份资料，可在「反馈进度」中查看处理情况', code: 'duplicate' }, 409);
  }

  const now = Date.now();
  const rec = {
    id: 'R' + randStr(8),
    kind: 'report',
    docId: doc.id,
    docTitle: doc.title,
    docOwner: doc.owner,
    reporter: { owner: viewer, name: viewerName(s), role: s.role },
    reason,
    detail,
    status: 'pending',
    reply: '',
    createdAt: now,
    updatedAt: now,
    timeline: [{ at: now, text: '举报已提交，等待网站管理员核查', by: 'system' }]
  };

  await kvxPut(env, 'report:' + rec.id, JSON.stringify(rec), { expirationTtl: TICKET_TTL });
  await kvxPut(env, dupKey, rec.id, { expirationTtl: TICKET_TTL });

  doc.reportCount = Number(doc.reportCount || 0) + 1;
  await saveDoc(env, doc);
  await auditLog(env, 'report.new', `${rec.id} ${doc.id} ${reason}`);

  return json({ ok: true, report: { ...rec, statusLabel: TICKET_LABEL[rec.status] } });
}

async function listReports(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  if (s.role !== 'platform') return json({ ok: false, error: '仅网站管理员可查看举报队列' }, 403);

  const list = await kvxList(env, { prefix: 'report:', limit: 500 });
  const rows = [];
  for (const k of list.keys) {
    const rec = await kvxGet(env, k.name, 'json');
    if (rec) rows.push({ ...rec, statusLabel: TICKET_LABEL[rec.status] || rec.status });
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return json({
    ok: true,
    total: rows.length,
    pending: rows.filter((r) => r.status === 'pending').length,
    rows: rows.slice(0, 60)
  });
}

async function myReports(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const viewer = viewerOf(s);
  const list = await kvxList(env, { prefix: 'report:', limit: 500 });
  const rows = [];
  for (const k of list.keys) {
    const rec = await kvxGet(env, k.name, 'json');
    if (rec && rec.reporter && rec.reporter.owner === viewer) {
      rows.push({ ...rec, statusLabel: TICKET_LABEL[rec.status] || rec.status });
    }
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return json({ ok: true, total: rows.length, rows });
}

async function handleReport(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  if (s.role !== 'platform') return json({ ok: false, error: '仅网站管理员可处理举报' }, 403);

  const id = decodeURIComponent(p.slice('/reports/'.length)).replace(/\/$/, '');
  const rec = await kvxGet(env, 'report:' + id, 'json');
  if (!rec) return json({ ok: false, error: '举报记录不存在' }, 404);

  const body = await readJson(request);
  const action = String(body.action || '').trim();
  const note = String(body.note || '').trim().slice(0, 200);
  const map = { reviewing: 'reviewing', resolved: 'resolved', dismissed: 'dismissed' };
  if (!map[action]) return json({ ok: false, error: '请选择处理动作' }, 400);
  if (action !== 'reviewing' && !note) return json({ ok: false, error: '请填写处理结论，举报者会看到该说明' }, 400);

  const now = Date.now();
  rec.status = map[action];
  rec.reply = note || rec.reply || '';
  rec.updatedAt = now;
  const label = TICKET_LABEL[rec.status];
  rec.timeline = (rec.timeline || []).concat([{ at: now, text: `${label}${note ? '：' + note : ''}`, by: '网站管理员' }]);
  await kvxPut(env, 'report:' + id, JSON.stringify(rec), { expirationTtl: TICKET_TTL });

  let removed = false;
  if (action === 'resolved' && body.removeDoc) {
    const doc = await kvxGet(env, 'doc:' + rec.docId, 'json');
    if (doc) {
      await purgeDoc(env, doc);
      removed = true;
    }
  }

  await auditLog(env, 'report.handle', `${id} -> ${rec.status}${removed ? ' (资料已撤下)' : ''}`);
  return json({ ok: true, report: { ...rec, statusLabel: label }, removed });
}

/* ------------------------------------------------------------ 侵权投诉 */

async function createComplaint(request, env) {
  /* 投诉人多为站外权利人，允许未登录提交；以 IP 限流 + 必填联系方式约束 */
  if (await tooMany(env, request, 'complaint', 8, 3600)) {
    return json({ ok: false, error: '提交过于频繁，请稍后再试' }, 429);
  }

  const s = await session(env, request);
  const body = await readJson(request);
  const docRef = String(body.docRef || '').trim().slice(0, 120);
  const workName = String(body.workName || '').trim().slice(0, 120);
  const type = String(body.type || '').trim();
  const detail = String(body.detail || '').trim();
  const contact = String(body.contact || '').trim().slice(0, 80);

  if (!COMPLAINT_TYPES.includes(type)) return json({ ok: false, error: '请选择投诉类型' }, 400);
  if (detail.length < 5 || detail.length > 500) {
    return json({ ok: false, error: '请填写投诉说明（5–500 字）' }, 400);
  }
  if (contact.length < 3 || contact.length > 80) {
    return json({ ok: false, error: '请填写有效联系方式（3–80 个字符）' }, 400);
  }

  /* 能从编号或链接里认出资料，就同时送达该资料的上传者；认不出则只进管理员队列 */
  let doc = null;
  const hit = docRef.toUpperCase().match(/[A-Z0-9]{8,16}/);
  if (hit) {
    const found = await kvxGet(env, 'doc:' + hit[0], 'json');
    if (found && found.superseded !== true) doc = found;
  }

  const viewer = s ? viewerOf(s) : 'guest';
  const now = Date.now();
  const complaintId = 'C' + randStr(8);

  /* 先隐后核：版权类投诉一旦能定位到资料，立即转「核查中」并可逆隐藏，
     管理员核实后恢复或下架；命中错杀可一键恢复，不需要投诉人反复催促 */
  const isCopyrightType = /著作权|版权|转载|盗版|侵权/.test(type);
  let held = false;
  if (doc && isCopyrightType) {
    doc.reviewHold = {
      at: now,
      complaintId,
      type,
      until: now + 7 * 24 * 3600 * 1000
    };
    doc.reviewHoldReason = type;
    await saveDoc(env, doc);
    held = true;
    await auditLog(env, 'doc.review_hold', `${doc.id} 因投诉 ${complaintId} 自动转入核查中（先隐后核）`);
    await mailDocNotice(env, doc, 'hold', { reason: `${type}投诉，编号 ${complaintId}` });
  }

  const rec = {
    id: complaintId,
    kind: 'complaint',
    docRef: doc ? doc.id : docRef,
    docId: doc ? doc.id : '',
    docTitle: doc ? doc.title : workName,
    workName: workName || (doc ? doc.title : ''),
    targetOwner: doc ? doc.owner : '',
    targetName: doc ? (doc.uploaderName || doc.owner) : '',
    reporter: { owner: viewer, name: s ? viewerName(s) : '未登入访客', role: s ? s.role : 'guest' },
    type,
    detail,
    contact,
    status: 'open',
    reply: '',
    createdAt: now,
    updatedAt: now,
    timeline: [
      {
        at: now,
        text: held
          ? '投诉已提交，该资料已临时转入「核查中」并暂停下载，核实后恢复或下架'
          : doc
            ? '投诉已提交，已同时送达网站管理员与该资料的上传者'
            : '投诉已提交，已进入网站管理员核查队列',
        by: 'system'
      }
    ]
  };

  await kvxPut(env, 'complaint:' + rec.id, JSON.stringify(rec), { expirationTtl: TICKET_TTL });
  await auditLog(env, 'complaint.new', `${rec.id} ${rec.docId || '未定位资料'} ${type}`);

  return json({
    ok: true,
    complaint: publicComplaint(rec),
    routed: doc ? 'admin+uploader' : 'admin',
    held
  });
}

function publicComplaint(rec) {
  return { ...rec, statusLabel: TICKET_LABEL[rec.status] || rec.status };
}

async function collectComplaints(env, predicate) {
  const list = await kvxList(env, { prefix: 'complaint:', limit: 500 });
  const rows = [];
  for (const k of list.keys) {
    const rec = await kvxGet(env, k.name, 'json');
    if (rec && predicate(rec)) rows.push(publicComplaint(rec));
  }
  rows.sort(
    (a, b) =>
      (a.status === 'open' ? -1 : 0) - (b.status === 'open' ? -1 : 0) || b.createdAt - a.createdAt
  );
  return rows;
}

async function listComplaints(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  if (s.role !== 'platform') return json({ ok: false, error: '仅网站管理员可查看投诉队列' }, 403);

  const rows = await collectComplaints(env, () => true);
  return json({
    ok: true,
    total: rows.length,
    open: rows.filter((r) => r.status === 'open').length,
    rows: rows.slice(0, 60)
  });
}

async function myComplaints(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const viewer = viewerOf(s);
  const rows = await collectComplaints(env, (r) => r.reporter && r.reporter.owner === viewer);
  return json({ ok: true, total: rows.length, rows });
}

async function inboxComplaints(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const viewer = viewerOf(s);
  const rows = await collectComplaints(env, (r) => r.targetOwner && r.targetOwner === viewer);
  return json({
    ok: true,
    total: rows.length,
    open: rows.filter((r) => r.status === 'open').length,
    rows
  });
}

async function handleComplaint(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);

  const id = decodeURIComponent(p.slice('/complaints/'.length)).replace(/\/$/, '');
  const rec = await kvxGet(env, 'complaint:' + id, 'json');
  if (!rec) return json({ ok: false, error: '投诉记录不存在或已过期' }, 404);

  const viewer = viewerOf(s);
  const isAdmin = s.role === 'platform';
  const isTarget = rec.targetOwner && rec.targetOwner === viewer;
  if (!isAdmin && !isTarget) return json({ ok: false, error: '无权处理该投诉' }, 403);

  const body = await readJson(request);
  const action = String(body.action || '').trim();
  const note = String(body.note || '').trim().slice(0, 240);
  if (!['reviewing', 'resolved', 'dismissed'].includes(action)) {
    return json({ ok: false, error: '请选择处理动作' }, 400);
  }
  /* 上传者只能回执说明，不能自行勾选「不予处理」 */
  if (!isAdmin && action === 'dismissed') {
    return json({ ok: false, error: '不予处理需由网站管理员确认' }, 403);
  }
  if (action !== 'reviewing' && !note) {
    return json({ ok: false, error: '请填写处理说明，投诉人会看到该说明' }, 400);
  }

  const now = Date.now();
  rec.status = action;
  rec.reply = note || rec.reply || '';
  rec.updatedAt = now;
  const label = TICKET_LABEL[action] || action;
  rec.timeline = (rec.timeline || []).concat([
    { at: now, text: `${label}${note ? '：' + note : ''}`, by: isAdmin ? '网站管理员' : '上传者' }
  ]);
  await kvxPut(env, 'complaint:' + id, JSON.stringify(rec), { expirationTtl: TICKET_TTL });

  let removed = false;
  let removedDoc = null;
  if (isAdmin && action === 'resolved' && body.removeDoc && rec.docId) {
    const doc = await kvxGet(env, 'doc:' + rec.docId, 'json');
    if (doc) {
      removedDoc = doc;
      await purgeDoc(env, doc);
      removed = true;
    }
  }

  await auditLog(env, 'complaint.handle', `${id} -> ${rec.status}${removed ? ' (资料已撤下)' : ''}`);

  /* 解除「先隐后核」：不予处理（误报）或已核实结案但保留资料时，恢复为正常可见 */
  let released = false;
  if (!removed && rec.docId && (action === 'dismissed' || action === 'resolved')) {
    const held = await kvxGet(env, 'doc:' + rec.docId, 'json');
    if (held && held.reviewHold) {
      delete held.reviewHold;
      delete held.reviewHoldReason;
      held.updatedAt = Date.now();
      await saveDoc(env, held);
      released = true;
      await auditLog(env, 'doc.review_release', `${held.id} 随投诉 ${id} 处理完毕恢复可见`);
      await mailDocNotice(env, held, 'release', { reason: `${TICKET_LABEL[action] || action}` });
    }
  }

  /* 核查后撤下：给上传者发一封下架说明，避免以为文件莫名消失 */
  if (removed && removedDoc) {
    await mailDocNotice(env, removedDoc, 'removed', { reason: note || '投诉核实成立' });
  }

  return json({ ok: true, complaint: publicComplaint(rec), removed, released });
}

/* ------------------------------------------------------------ 资源有误上报 */

async function createIssue(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入后再上报' }, 401);
  if (await tooMany(env, request, 'issue', 30, 3600)) {
    return json({ ok: false, error: '提交过于频繁，请稍后再试' }, 429);
  }

  const id = docIdFromPath(p, '/issue');
  const doc = await kvxGet(env, 'doc:' + id, 'json');
  if (!doc) return json({ ok: false, error: '资料不存在或已被撤下' }, 404);

  const viewer = viewerOf(s);
  if (doc.owner === viewer) return json({ ok: false, error: '这是你自己上传的资料，可直接编辑或撤下' }, 403);

  const body = await readJson(request);
  const type = String(body.type || '').trim();
  const detail = String(body.detail || '').trim();
  if (!ISSUE_TYPES.includes(type)) return json({ ok: false, error: '请选择问题类型' }, 400);
  if (detail.length < 2 || detail.length > 300) return json({ ok: false, error: '请填写问题说明（2–300 字）' }, 400);

  const dupKey = `iss:${doc.id}:${viewer}`;
  if (await kvxGet(env, dupKey)) {
    return json({ ok: false, error: '你已对该资料提交过问题上报，可在「反馈进度」中查看', code: 'duplicate' }, 409);
  }

  const now = Date.now();
  const rec = {
    id: 'I' + randStr(8),
    kind: 'issue',
    docId: doc.id,
    docTitle: doc.title,
    targetOwner: doc.owner,
    reporter: { owner: viewer, name: viewerName(s), role: s.role },
    type,
    detail,
    status: 'open',
    reply: '',
    createdAt: now,
    updatedAt: now,
    timeline: [{ at: now, text: '问题已上报，已直达上传者处理', by: 'system' }]
  };

  await kvxPut(env, 'issue:' + rec.id, JSON.stringify(rec), { expirationTtl: TICKET_TTL });
  await kvxPut(env, dupKey, rec.id, { expirationTtl: TICKET_TTL });

  doc.issueCount = Number(doc.issueCount || 0) + 1;
  await saveDoc(env, doc);
  await auditLog(env, 'issue.new', `${rec.id} ${doc.id} -> ${doc.owner} ${type}`);

  return json({ ok: true, issue: { ...rec, statusLabel: TICKET_LABEL[rec.status] } });
}

async function collectIssues(env, predicate) {
  const list = await kvxList(env, { prefix: 'issue:', limit: 500 });
  const rows = [];
  for (const k of list.keys) {
    const rec = await kvxGet(env, k.name, 'json');
    if (rec && predicate(rec)) rows.push({ ...rec, statusLabel: TICKET_LABEL[rec.status] || rec.status });
  }
  rows.sort((a, b) => (a.status === 'open' ? -1 : 0) - (b.status === 'open' ? -1 : 0) || b.createdAt - a.createdAt);
  return rows;
}

async function myIssues(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const viewer = viewerOf(s);
  const rows = await collectIssues(env, (r) => r.reporter && r.reporter.owner === viewer);
  return json({ ok: true, total: rows.length, rows });
}

async function inboxIssues(request, env) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  const viewer = viewerOf(s);
  const rows = await collectIssues(env, (r) => r.targetOwner === viewer);
  return json({
    ok: true,
    total: rows.length,
    open: rows.filter((r) => r.status === 'open').length,
    rows
  });
}

async function handleIssue(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);

  const id = decodeURIComponent(p.slice('/issues/'.length)).replace(/\/$/, '');
  const rec = await kvxGet(env, 'issue:' + id, 'json');
  if (!rec) return json({ ok: false, error: '上报记录不存在' }, 404);

  const viewer = viewerOf(s);
  if (s.role !== 'platform' && rec.targetOwner !== viewer) {
    return json({ ok: false, error: '仅上传者本人或网站管理员可处理该上报' }, 403);
  }

  const body = await readJson(request);
  const action = String(body.action || '').trim();
  const reply = String(body.reply || '').trim().slice(0, 200);
  if (!['fixed', 'rejected'].includes(action)) return json({ ok: false, error: '请选择处理方式' }, 400);

  const now = Date.now();
  rec.status = action;
  rec.reply = reply;
  rec.updatedAt = now;
  const label = TICKET_LABEL[action];
  rec.timeline = (rec.timeline || []).concat([
    { at: now, text: `${label}${reply ? '：' + reply : ''}`, by: viewerName(s) }
  ]);
  await kvxPut(env, 'issue:' + id, JSON.stringify(rec), { expirationTtl: TICKET_TTL });
  await kvxDel(env, `iss:${rec.docId}:${rec.reporter.owner}`);
  await auditLog(env, 'issue.handle', `${id} -> ${action} by ${viewer}`);

  return json({ ok: true, issue: { ...rec, statusLabel: label } });
}

/* ------------------------------------------------------------ 节点认证 */

async function reviewNode(request, env, p) {
  const s = await session(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  if (s.role !== 'platform') return json({ ok: false, error: '仅网站管理员可认证节点' }, 403);

  const id = decodeURIComponent(p.slice('/nodes/'.length, p.length - '/review'.length)).replace(/\/$/, '');
  const node = await kvxGet(env, 'node:' + id, 'json');
  if (!node) return json({ ok: false, error: '节点不存在' }, 404);

  const body = await readJson(request);
  const decision = String(body.decision || '').trim();
  const note = String(body.note || '').trim().slice(0, 120);
  if (!['approve', 'reject'].includes(decision)) return json({ ok: false, error: '请选择认证结论' }, 400);
  if (decision === 'reject' && !note) return json({ ok: false, error: '驳回时请填写原因，节点管理员会看到该说明' }, 400);

  node.status = decision === 'approve' ? 'verified' : 'rejected';
  node.statusNote = note;
  node.statusAt = Date.now();
  await kvxPut(env, 'node:' + id, JSON.stringify(node), {
    metadata: {
      school: node.school,
      province: node.province,
      grade: node.grade,
      createdAt: node.createdAt,
      status: node.status
    }
  });
  await auditLog(env, 'node.review', `${id} -> ${node.status}${note ? ' (' + note + ')' : ''}`);

  /* 认证结论邮件通知：节点绑定了通知邮箱才发，发不出去不影响审核结果 */
  await mailNodeReview(env, id, node.status, note);

  return json({
    ok: true,
    node: {
      id,
      status: node.status,
      statusLabel: NODE_STATUS_LABEL[node.status],
      statusNote: node.statusNote
    }
  });
}

export const FEATURE_CONSTANTS = {
  SHARE_HOURS_ALLOW,
  SHARE_MAX_DOWNLOADS,
  REPORT_REASONS,
  ISSUE_TYPES,
  COMPLAINT_TYPES,
  TICKET_LABEL
};
