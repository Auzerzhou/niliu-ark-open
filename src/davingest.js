/**
 * 上传区自动入库
 * ------------------------------------------------------------
 * WebDAV 上传区（R2 的 dav/ 前缀）本身只是暂存盘：拖进去的文件不会自动出现在资料库。
 * 本模块负责把这些文件按目录约定归类后走一遍正规入库流程（与网页上传完全同源）：
 *
 *   上传区/<省份>/<年级>/<学习资料|题库>/<文件名>
 *   上传区/<省份>/<年级>/<文件名>
 *   上传区/<任意子目录>/<文件名>
 *
 * 目录决定归属，目录写不准也不会丢：认不出的省份落到「全国」，认不出的年级落到「通用」，
 * 分类按目录名判断，目录里没有则按文件名关键词猜（试卷/真题/答案 → 题库）。
 *
 * 三条工程约束（延续站点的存储洁癖）：
 *   1. 少写 KV：调度模式只写「文档记录 + 最近队列 + 内容指纹」，不写配额、不写版本链、不写计数；
 *      平台身份入库本来就免配额，故配额 KV 完全不碰。
 *   2. 幂等：每处理成功一个文件，在 R2 写一个 davmark/<hash> 标记对象（R2 写入不进 KV 额度），
 *      下次扫描凭标记跳过；同一份内容重复入库也会被内容指纹挡下。
 *   3. 可回看：每次扫描把结果落成 R2 的 davmeta/status.json，控制台直接读这份状态，不需要额外存储。
 */

import { DEFAULT_LICENSE } from './rights.js';

/* 上传区在 R2 里的前缀，必须与 dav.js 的 DAV_PREFIX 保持一致 */
export const UP_PREFIX = 'dav/';
/* 入库完成的标记前缀：一个文件一个标记对象，只存 docId 与时间 */
const MARK_PREFIX = 'davmark/';
/* 最近一次扫描的结果快照 */
const STATUS_KEY = 'davmeta/status.json';

const LIST_PAGE = 1000;
const LIST_MAX_PAGES = 6;

/* 单次扫描默认最多入库几份：自动扫描每次 8 份，手点最多 30 份。
   控制单次写入量，避免一次拖入几十份把 KV 写额度打穿 */
const RUN_MAX_DEFAULT = 8;
const RUN_MAX_CEIL = 30;

const SKIP_FILE_NAMES = new Set(['.keep', '.ds_store', 'thumbs.db', 'desktop.ini']);

const KIND_LABEL = { study: '学习资料', exam: '题库' };

/* 年级的常见别名：老师传文件时常写「八年级」「高二上」这类 */
const GRADE_ALIAS = {
  七年级: '初一',
  八年级: '初二',
  九年级: '初三',
  初中一年级: '初一',
  初中二年级: '初二',
  初中三年级: '初三',
  高中一年级: '高一',
  高中二年级: '高二',
  高中三年级: '高三',
  高1: '高一',
  高2: '高二',
  高3: '高三'
};

function cleanSeg(s) {
  return String(s || '')
    .replace(/[\u3000]/g, ' ')
    .trim();
}

/* 省份：先去掉行政区后缀再比对，再退化为包含匹配 */
function matchProvince(seg, provinces, anyProvince) {
  const s = cleanSeg(seg);
  if (!s) return '';
  if (s === anyProvince || s === '全国' || s === '通用' || s === '不限') return anyProvince;
  const bare = s.replace(/(省|市|自治区|特别行政区|壮族|回族|维吾尔|自治州|地区)/g, '');
  const hit = provinces.find((p) => p === s || p === bare);
  if (hit) return hit;
  const loose = provinces.find((p) => p.length >= 2 && (s.includes(p) || bare.includes(p)));
  return loose || '';
}

/* 年级：精确 → 别名 → 前缀包含（「高二上」「小学三年级下册」都能收） */
function matchGrade(seg, grades) {
  const s = cleanSeg(seg).replace(/\s/g, '');
  if (!s) return '';
  const exact = grades.find((g) => g === s);
  if (exact) return exact;
  const alias = GRADE_ALIAS[s.replace(/(上|下|上册|下册|全册|全一册)/g, '')];
  if (alias) return alias;
  const sorted = grades.slice().sort((a, b) => b.length - a.length);
  const pre = sorted.find((g) => s.startsWith(g));
  if (pre) return pre;
  const inside = sorted.find((g) => g.length >= 2 && s.includes(g));
  return inside || '';
}

function matchKind(seg) {
  const s = cleanSeg(seg);
  if (!s) return '';
  if (/题库|试题|试卷|真题|答案|解析|exam|quiz/i.test(s)) return 'exam';
  if (/学习|资料|笔记|讲义|课件|教辅|study|material/i.test(s)) return 'study';
  return '';
}

function guessKindFromName(name) {
  const s = String(name || '');
  if (/试卷|真题|答案|解析|模拟|月考|期中|期末|联考|题|exam/i.test(s)) return 'exam';
  return 'study';
}

function stripExt(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  return i > 0 ? s.slice(0, i) : s;
}

function extOf(name) {
  const lower = String(name || '').toLowerCase();
  return lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : '';
}

/**
 * 解析上传区里的相对路径，得到资料库字段。
 * rel 形如「湖南/高三/题库/2024 长郡月考.pdf」
 */
export function parseUploadRel(rel, limits) {
  const segs = String(rel || '')
    .split('/')
    .map(cleanSeg)
    .filter(Boolean);
  const fileName = segs.pop() || '';
  if (!fileName) return { ok: false, reason: '缺少文件名' };
  if (SKIP_FILE_NAMES.has(fileName.toLowerCase())) return { ok: false, skip: true, reason: '占位文件' };

  const ext = extOf(fileName);
  if (!ext || !limits.EXT_ALLOW.includes(ext)) {
    return { ok: false, reason: `不支持的文件类型 ${ext || '(无扩展名)'}`, fileName };
  }

  let province = '';
  let grade = '';
  let kind = '';
  for (const seg of segs) {
    if (!province) {
      const p = matchProvince(seg, limits.PROVINCES, limits.ANY_PROVINCE);
      if (p) {
        province = p;
        continue;
      }
    }
    if (!grade) {
      const g = matchGrade(seg, limits.GRADES);
      if (g) {
        grade = g;
        continue;
      }
    }
    if (!kind) {
      const k = matchKind(seg);
      if (k) kind = k;
    }
  }

  if (!kind) kind = guessKindFromName(fileName);
  if (!province) province = limits.ANY_PROVINCE;
  if (!grade) grade = limits.ANY_GRADE;

  let title = stripExt(fileName).replace(/\s+/g, ' ').trim().slice(0, 80);
  if (title.length < 2) title = (title + ' 资料').slice(0, 80);

  const dirPath = segs.join(' / ');
  const source = `上传区 / ${dirPath || '根目录'}`.slice(0, 120);

  return {
    ok: true,
    fileName,
    ext,
    title,
    kind,
    province,
    grade,
    source,
    note: `由上传区自动入库 · 原始路径 ${rel}`.slice(0, 300),
    license: DEFAULT_LICENSE,
    licenseNote: ''
  };
}

async function tagOf(key) {
  const buf = new TextEncoder().encode(String(key));
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const bytes = new Uint8Array(digest).subarray(0, 12);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

async function listAll(env, prefix, maxPages) {
  const out = [];
  let cursor;
  let pages = 0;
  do {
    const page = await env.FILES.list({ prefix, cursor, limit: LIST_PAGE });
    for (const o of page.objects || []) out.push(o);
    cursor = page.truncated ? page.cursor : undefined;
    pages += 1;
  } while (cursor && pages < maxPages);
  return out;
}

async function readStatus(env) {
  try {
    const obj = await env.FILES.get(STATUS_KEY);
    if (!obj) return null;
    return await obj.json();
  } catch (_) {
    return null;
  }
}

async function writeStatus(env, status) {
  try {
    await env.FILES.put(STATUS_KEY, JSON.stringify(status), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' }
    });
  } catch (_) {
    /* 状态快照写失败不影响入库本身 */
  }
}

/**
 * 扫描上传区并把新文件送进资料库。
 * deps.ingest(env, parsed, file, opts) 由 index.js 注入（复用网页上传的同一条落库链路）
 * deps.onIngested(env, doc) 可选：入库成功后的联动（拓扑脉冲等）
 */
export async function autoIngestUploadArea(env, deps, opts = {}) {
  const limits = deps.limits;
  const dryRun = opts.dryRun === true;
  const requested = Number(opts.max);
  const max = Math.min(Math.max(Number.isFinite(requested) && requested > 0 ? requested : RUN_MAX_DEFAULT, 1), RUN_MAX_CEIL);

  const startedAt = Date.now();
  const objects = await listAll(env, UP_PREFIX, LIST_MAX_PAGES);
  const marks = await listAll(env, MARK_PREFIX, LIST_MAX_PAGES);
  const done = new Set(marks.map((m) => m.key.slice(MARK_PREFIX.length)));

  const skip = { done: 0, placeholder: 0, ext: 0, size: 0, empty: 0 };
  const queue = [];

  for (const o of objects) {
    const rel = o.key.slice(UP_PREFIX.length);
    if (!rel) continue;
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    /* 目录占位与系统垃圾文件：静默略过 */
    if (!base || SKIP_FILE_NAMES.has(base.toLowerCase())) {
      skip.placeholder += 1;
      continue;
    }
    const tag = await tagOf(o.key);
    if (done.has(tag)) {
      skip.done += 1;
      continue;
    }
    const parsed = parseUploadRel(rel, limits);
    if (!parsed.ok) {
      if (parsed.skip) skip.placeholder += 1;
      else skip.ext += 1;
      queue.push({ key: o.key, rel, fileName: base, size: o.size || 0, action: 'skip', reason: parsed.reason || '已跳过' });
      continue;
    }
    if (Number(o.size || 0) > limits.MAX_BYTES) {
      skip.size += 1;
      queue.push({
        key: o.key,
        rel,
        fileName: base,
        size: o.size || 0,
        action: 'skip',
        reason: `超过 ${Math.round(limits.MAX_BYTES / 1024 / 1024)}MB，请用网页上传`
      });
      continue;
    }
    queue.push({
      key: o.key,
      rel,
      fileName: base,
      size: o.size || 0,
      action: 'pending',
      parsed
    });
  }

  const pendings = queue.filter((x) => x.action === 'pending');
  const report = {
    ok: true,
    at: startedAt,
    dryRun,
    scanned: objects.length,
    ingested: 0,
    pending: pendings.length,
    skipped: skip,
    items: [],
    truncated: pendings.length > max
  };

  if (dryRun) {
    report.items = pendings.slice(0, 40).map((x) => ({
      key: x.key,
      rel: x.rel,
      title: x.parsed.title,
      province: x.parsed.province,
      grade: x.parsed.grade,
      kind: x.parsed.kind,
      size: x.size,
      action: 'pending'
    }));
    const prev = await readStatus(env);
    report.lastRun = prev && prev.at ? prev.at : 0;
    report.lastIngested = prev ? Number(prev.ingested || 0) : 0;
    return report;
  }

  let picked = 0;
  for (const item of queue) {
    if (item.action !== 'pending') {
      report.items.push({ key: item.key, rel: item.rel, action: 'skip', reason: item.reason });
      continue;
    }
    if (picked >= max) {
      report.items.push({ key: item.key, rel: item.rel, action: 'deferred', reason: '本轮已达上限，下次继续' });
      continue;
    }
    picked += 1;

    let obj;
    try {
      obj = await env.FILES.get(item.key);
    } catch (err) {
      report.items.push({ key: item.key, rel: item.rel, action: 'failed', reason: '读取失败' });
      continue;
    }
    if (!obj) {
      report.items.push({ key: item.key, rel: item.rel, action: 'gone', reason: '文件已不存在' });
      continue;
    }

    let buf;
    try {
      buf = await obj.arrayBuffer();
    } catch (_) {
      report.items.push({ key: item.key, rel: item.rel, action: 'failed', reason: '读取失败' });
      continue;
    }

    const type = (obj.httpMetadata && obj.httpMetadata.contentType) || '';
    const file = {
      name: item.fileName,
      size: buf.byteLength,
      type,
      arrayBuffer: async () => buf
    };

    let r;
    try {
      r = await deps.ingest(env, item.parsed, file, { lean: true, davKey: item.key });
    } catch (err) {
      console.error('dav_ingest_failed', item.key, err && err.message);
      r = { ok: false, error: '入库异常' };
    }

    if (r && r.ok) {
      report.ingested += 1;
      await env.FILES.put(MARK_PREFIX + (await tagOf(item.key)), JSON.stringify({
        docId: r.doc.id,
        key: item.key,
        at: Date.now()
      }), { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
      report.items.push({
        key: item.key,
        rel: item.rel,
        action: 'ingested',
        docId: r.doc.id,
        title: r.doc.title,
        province: r.doc.province,
        grade: r.doc.grade,
        kind: r.doc.kind,
        size: r.doc.size
      });
      if (typeof deps.onIngested === 'function') {
        try {
          await deps.onIngested(env, r.doc);
        } catch (_) {}
      }
    } else if (r && (r.code === 'duplicate' || r.code === 'same_content')) {
      /* 内容已在库里：打标记，下次不再重复尝试 */
      await env.FILES.put(MARK_PREFIX + (await tagOf(item.key)), JSON.stringify({
        docId: '',
        key: item.key,
        at: Date.now(),
        dup: true
      }), { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
      report.items.push({ key: item.key, rel: item.rel, action: 'duplicate', reason: r.error || '库中已有同一份内容' });
    } else {
      report.items.push({ key: item.key, rel: item.rel, action: 'failed', reason: (r && r.error) || '入库失败' });
    }
  }

  report.durationMs = Date.now() - startedAt;
  report.remaining = Math.max(0, pendings.length - report.ingested);
  await writeStatus(env, {
    at: report.at,
    ingested: report.ingested,
    pending: report.pending,
    remaining: report.remaining,
    scanned: report.scanned,
    durationMs: report.durationMs
  });
  return report;
}

/* 供控制台展示「上次扫描」用的轻量读取 */
export async function readIngestStatus(env) {
  return await readStatus(env);
}

export const DAV_INGEST_LABEL = KIND_LABEL;
