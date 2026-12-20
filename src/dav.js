/* 逆流-方舟 · WebDAV 网关
 *
 * 把站内东西映射成标准 WebDAV 目录，供 Windows / macOS 直接映射网络驱动器：
 *   根
 *   ├── 资料库/         只读，映射站内资料库真实结构：省份 / 年级 / 分类 / 文件名
 *   └── 上传区/         可读写，映射 R2 的 dav/ 前缀（暂存，不进站内列表）
 *
 * 只读磁盘读取的是 doc/ 下的真实对象，不额外写任何 KV；索引在实例内存里缓存 60 秒。
 */

const DAV_PREFIX = 'dav/';
const DOC_PREFIX = 'doc/';
const LIB_DIR = '资料库';
const UP_DIR = '上传区';
const DAV_MAX_BYTES = 200 * 1024 * 1024; // 单文件 200MB
const LIB_TTL_MS = 60 * 1000;

/* ------------------------------------------------------------ 工具 */

function davXmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodePathSegment(s) {
  try {
    return decodeURIComponent(s);
  } catch (err) {
    return s;
  }
}

/* 解析 /dav 之后的路径段，拦住路径穿越 */
function parseSegs(pathname) {
  const rest = pathname.replace(/^\/dav\/?/, '');
  const segs = [];
  for (const raw of rest.split('/')) {
    const seg = decodePathSegment(raw);
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    segs.push(seg);
  }
  return segs;
}

function davHref(segs, isDir) {
  const encoded = segs.map((s) => encodeURIComponent(s)).join('/');
  let href = '/dav/' + encoded;
  if (isDir && !href.endsWith('/')) href += '/';
  if (!encoded) href = '/dav/';
  return href;
}

function httpDate(ts) {
  return new Date(ts || Date.now()).toUTCString();
}

function basicAuthUser(request) {
  const h = request.headers.get('Authorization') || '';
  if (!/^Basic /i.test(h)) return null;
  let decoded = '';
  try {
    decoded = atob(h.slice(6).trim());
  } catch (err) {
    return null;
  }
  const i = decoded.indexOf(':');
  if (i < 0) return null;
  return { user: decoded.slice(0, i), pass: decoded.slice(i + 1) };
}

function unauthorized() {
  return new Response('Unauthorized', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="Niliu Ark WebDAV", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8'
    }
  });
}

function guessType(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  const map = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed'
  };
  return map[ext] || 'application/octet-stream';
}

/* ------------------------------------------------------------ 资料库索引 */

let LIB_CACHE = null;
let LIB_CACHE_AT = 0;

/* 文件名里不能出现的字符，换成间隔号，避免客户端解析路径出错 */
function safeName(s, fallback) {
  const v = String(s == null ? '' : s)
    .replace(/[\\/:*?"<>|\r\n\t]/g, '·')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return v || fallback || '未命名';
}

/**
 * 构建资料库虚拟目录树。
 *
 * 两次 R2 list 就够：kv/ 里的 doc 元数据（分类、地区、年级、是否旧版本）
 * 加 doc/ 里的真实对象（标题、原始文件名、MIME、大小、时间）。
 * 结果在实例内存缓存 60 秒，不写 KV、不写 R2。
 */
async function libIndex(env) {
  if (LIB_CACHE && Date.now() - LIB_CACHE_AT < LIB_TTL_MS) return LIB_CACHE;

  const meta = new Map();
  let cursor;
  do {
    const page = await env.FILES.list({
      prefix: 'kv/' + encodeURIComponent('doc:'),
      cursor,
      limit: 1000,
      include: ['customMetadata']
    });
    for (const o of page.objects) {
      const cm = o.customMetadata || {};
      if (cm.t === '1') continue;
      let name = '';
      try {
        name = decodeURIComponent(o.key.slice(3));
      } catch (err) {
        name = '';
      }
      const id = name.slice(4);
      let m = null;
      if (cm.m && cm.m !== 'null') {
        try {
          m = JSON.parse(cm.m);
        } catch (err) {
          m = null;
        }
      }
      if (id && m) meta.set(id, m);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const files = [];
  cursor = undefined;
  do {
    const page = await env.FILES.list({
      prefix: DOC_PREFIX,
      cursor,
      limit: 1000,
      include: ['customMetadata', 'httpMetadata']
    });
    for (const o of page.objects) {
      const id = o.key.slice(DOC_PREFIX.length);
      const m = meta.get(id) || {};
      /* 被新版本取代的历史版本不挂进磁盘，避免老师看到一堆同名旧卷 */
      if (m.superseded === true) continue;
      const cm = o.customMetadata || {};
      const hm = o.httpMetadata || {};
      let fileName = '';
      const hit = /filename\*=UTF-8''([^;]+)/i.exec(hm.contentDisposition || '');
      if (hit) {
        try {
          fileName = decodeURIComponent(hit[1]);
        } catch (err) {
          fileName = '';
        }
      }
      const title = String(cm.title || (fileName ? fileName.replace(/\.[^.]+$/, '') : '')).trim();
      const extMatch = /(\.[A-Za-z0-9]{1,6})$/.exec(fileName);
      files.push({
        id,
        title,
        ext: extMatch ? extMatch[1].toLowerCase() : '',
        mime: hm.contentType || guessType(fileName || title),
        size: o.size,
        at: o.uploaded ? o.uploaded.getTime() : Date.now(),
        province: m.province || '未标注地区',
        grade: m.grade || '未标注年级',
        kind: m.kind === 'exam' ? '题库' : '学习资料'
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const nodes = new Map(); // 路径 -> { type:'dir' } | { type:'file', file }
  const children = new Map(); // 父路径 -> Set(子路径)
  const touch = (p) => {
    const i = p.lastIndexOf('/');
    const parent = i < 0 ? '' : p.slice(0, i);
    if (!children.has(parent)) children.set(parent, new Set());
    children.get(parent).add(p);
  };
  const ensureDir = (p) => {
    nodes.set(p, { type: 'dir' });
    touch(p);
  };

  for (const f of files) {
    const d1 = safeName(f.province, '未标注地区');
    const d2 = d1 + '/' + safeName(f.grade, '未标注年级');
    const d3 = d2 + '/' + safeName(f.kind, '学习资料');
    ensureDir(d1);
    ensureDir(d2);
    ensureDir(d3);

    const base = safeName(f.title || f.id, f.id);
    let name = base + f.ext;
    let full = d3 + '/' + name;
    let n = 2;
    while (nodes.has(full)) {
      name = base + ' (' + n + ')' + f.ext;
      full = d3 + '/' + name;
      n += 1;
    }
    nodes.set(full, { type: 'file', file: f });
    touch(full);
  }

  LIB_CACHE = { nodes, children };
  LIB_CACHE_AT = Date.now();
  return LIB_CACHE;
}

/* ------------------------------------------------------------ PROPFIND */

function propEntry({ href, isDir, name, size, lastModified, etag, mime }) {
  const resourceType = isDir ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>';
  const lock =
    '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope>' +
    '<D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock><D:lockdiscovery/>';
  let extra = '';
  if (!isDir) {
    extra =
      '<D:getcontentlength>' +
      Number(size || 0) +
      '</D:getcontentlength><D:getcontenttype>' +
      davXmlEscape(mime || guessType(name)) +
      '</D:getcontenttype><D:getetag>' +
      davXmlEscape('"' + (etag || String(size || 0)) + '"') +
      '</D:getetag>';
  }
  return (
    '<D:response><D:href>' +
    davXmlEscape(href) +
    '</D:href><D:propstat><D:prop>' +
    '<D:displayname>' +
    davXmlEscape(name || '/') +
    '</D:displayname>' +
    resourceType +
    extra +
    '<D:getlastmodified>' +
    httpDate(lastModified) +
    '</D:getlastmodified>' +
    '<D:creationdate>' +
    new Date(lastModified || Date.now()).toISOString() +
    '</D:creationdate>' +
    lock +
    '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
  );
}

function multiStatus(parts) {
  return new Response(
    '<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">' + parts.join('') + '</D:multistatus>',
    { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' } }
  );
}

/* 资料库只读盘的 PROPFIND */
async function libPropfind(request, env, segs) {
  const idx = await libIndex(env);
  const sub = segs.slice(1); // 去掉「资料库」本身
  const rel = sub.join('/');
  const self = idx.nodes.get(rel);
  if (rel && (!self || self.type !== 'dir')) return new Response('Not Found', { status: 404 });

  const depth = (request.headers.get('Depth') || '1').toLowerCase();
  const parts = [
    propEntry({ href: davHref(segs, true), isDir: true, name: sub.length ? sub[sub.length - 1] : LIB_DIR, lastModified: Date.now() })
  ];
  if (depth !== '0') {
    for (const child of idx.children.get(rel) || []) {
      const node = idx.nodes.get(child);
      if (!node) continue;
      const childSegs = [LIB_DIR].concat(child.split('/'));
      const name = child.slice(child.lastIndexOf('/') + 1);
      if (node.type === 'dir') {
        parts.push(propEntry({ href: davHref(childSegs, true), isDir: true, name, lastModified: Date.now() }));
      } else {
        const f = node.file;
        parts.push(
          propEntry({
            href: davHref(childSegs, false),
            isDir: false,
            name,
            size: f.size,
            lastModified: f.at,
            etag: f.id,
            mime: f.mime
          })
        );
      }
    }
  }
  return multiStatus(parts);
}

/* 上传区的 PROPFIND（R2 dav/ 前缀） */
async function upPropfind(request, env, segs) {
  const rel = segs.slice(1).join('/');
  const key = DAV_PREFIX + rel;
  const depth = (request.headers.get('Depth') || '1').toLowerCase();
  const parts = [];

  if (rel) {
    const head = await env.FILES.head(key);
    if (!head) {
      const probe = await env.FILES.list({ prefix: key + '/', limit: 1 });
      if (!probe.objects || probe.objects.length === 0) return new Response('Not Found', { status: 404 });
    }
    parts.push(
      propEntry({
        href: davHref(segs, !head),
        isDir: !head,
        name: rel.split('/').pop(),
        size: head ? head.size : 0,
        lastModified: head && head.uploaded ? head.uploaded.getTime() : Date.now(),
        etag: head ? head.etag : ''
      })
    );
  } else {
    parts.push(propEntry({ href: davHref(segs, true), isDir: true, name: UP_DIR, lastModified: Date.now() }));
  }

  if (depth !== '0') {
    const prefix = rel ? key + '/' : DAV_PREFIX;
    const listed = await env.FILES.list({ prefix, limit: 1000 });
    const dirs = new Set();
    for (const obj of listed.objects || []) {
      const k = obj.key.slice(DAV_PREFIX.length);
      if (!k || k === rel) continue;
      const remain = rel ? k.slice(rel.length + 1) : k;
      if (!remain) continue;
      const slash = remain.indexOf('/');
      if (slash >= 0) {
        dirs.add(remain.slice(0, slash));
      } else {
        parts.push(
          propEntry({
            href: davHref([UP_DIR, k], false),
            isDir: false,
            name: remain,
            size: obj.size,
            lastModified: obj.uploaded && obj.uploaded.getTime(),
            etag: obj.etag
          })
        );
      }
    }
    for (const d of dirs) {
      const child = rel ? rel + '/' + d : d;
      parts.push(propEntry({ href: davHref([UP_DIR, child], true), isDir: true, name: d, lastModified: Date.now() }));
    }
  }
  return multiStatus(parts);
}

/* ------------------------------------------------------------ 主入口 */

export async function handleDav(request, env, url) {
  const method = request.method.toUpperCase();

  /* 预检不需要认证，客户端靠它判断是否支持 WebDAV */
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 200,
      headers: {
        DAV: '1, 2, 3',
        'MS-Author-Via': 'DAV',
        Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK',
        'Content-Length': '0'
      }
    });
  }

  const cred = basicAuthUser(request);
  const expectUser = env.PLATFORM_ADMIN_USER || 'admin';
  const expectPass = env.PLATFORM_ADMIN_PASSWORD || '';
  if (!cred || cred.user !== expectUser || !expectPass || cred.pass !== expectPass) {
    return unauthorized();
  }

  const segs = parseSegs(url.pathname);
  if (segs === null) return new Response('Bad path', { status: 400 });

  /* 根：只列出两个分区 */
  if (segs.length === 0) {
    if (method === 'PROPFIND') {
      const depth = (request.headers.get('Depth') || '1').toLowerCase();
      const parts = [propEntry({ href: '/dav/', isDir: true, name: '/', lastModified: Date.now() })];
      if (depth !== '0') {
        parts.push(propEntry({ href: davHref([LIB_DIR], true), isDir: true, name: LIB_DIR, lastModified: Date.now() }));
        parts.push(propEntry({ href: davHref([UP_DIR], true), isDir: true, name: UP_DIR, lastModified: Date.now() }));
      }
      return multiStatus(parts);
    }
    if (method === 'PROPPATCH') return multiStatus([]);
    return new Response('Method Not Allowed', { status: 405 });
  }

  const area = segs[0];
  const isLib = area === LIB_DIR;
  const isUp = area === UP_DIR;

  /* ---------------- 资料库：只读 ---------------- */
  if (isLib) {
    if (method === 'PROPFIND') return libPropfind(request, env, segs);
    if (method === 'PROPPATCH') return multiStatus([]);
    if (method === 'GET' || method === 'HEAD') {
      const idx = await libIndex(env);
      const rel = segs.slice(1).join('/');
      const node = idx.nodes.get(rel);
      if (!node || node.type !== 'file') return new Response('Not Found', { status: 404 });
      const f = node.file;
      const obj = await env.FILES.get(DOC_PREFIX + f.id);
      if (!obj) return new Response('Not Found', { status: 404 });
      const headers = new Headers();
      headers.set('Content-Type', f.mime || guessType(f.title));
      headers.set('Content-Length', String(f.size));
      headers.set('ETag', '"' + f.id + '"');
      headers.set('Last-Modified', httpDate(f.at));
      headers.set('Accept-Ranges', 'bytes');
      headers.set('Content-Disposition', "inline; filename*=UTF-8''" + encodeURIComponent(rel.split('/').pop()));
      if (method === 'HEAD') return new Response(null, { status: 200, headers });
      return new Response(obj.body, { status: 200, headers });
    }
    return new Response('资料库目录为只读，请写入 上传区', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }

  /* ---------------- 上传区：读写 R2 dav/ 前缀 ----------------
   * 同时兼容旧的 /dav/<任意路径> 写法，统一按上传区处理。 */
  const rel = isUp ? segs.slice(1).join('/') : segs.join('/');
  const key = DAV_PREFIX + rel;

  if (method === 'PROPFIND') return upPropfind(request, env, isUp ? segs : [UP_DIR].concat(segs));

  if (method === 'PROPPATCH') return multiStatus([]);

  if (method === 'LOCK') {
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    const body =
      '<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' +
      '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth>' +
      '<D:timeout>Second-600</D:timeout><D:locktoken><D:href>' +
      token +
      '</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>';
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/xml; charset=utf-8', LockToken: '<' + token + '>' }
    });
  }

  if (method === 'UNLOCK') return new Response(null, { status: 204 });

  if (method === 'MKCOL') {
    /* R2 没有真实目录，放一个零字节占位对象让前缀成立 */
    if (!rel) return new Response('Already exists', { status: 405 });
    const meta = await env.FILES.head(key + '/.keep');
    if (meta) return new Response('Already exists', { status: 405 });
    await env.FILES.put(key + '/.keep', new Uint8Array(0));
    return new Response(null, { status: 201 });
  }

  if (method === 'GET' || method === 'HEAD') {
    const obj = await env.FILES.get(key);
    if (!obj) return new Response('Not Found', { status: 404 });
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set('Content-Type', headers.get('Content-Type') || guessType(rel));
    headers.set('ETag', obj.httpEtag);
    headers.set('Last-Modified', httpDate(obj.uploaded && obj.uploaded.getTime()));
    headers.set('Accept-Ranges', 'bytes');
    if (method === 'HEAD') {
      headers.set('Content-Length', String(obj.size));
      return new Response(null, { status: 200, headers });
    }
    return new Response(obj.body, { status: 200, headers });
  }

  if (method === 'PUT') {
    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > DAV_MAX_BYTES) return new Response('File too large', { status: 413 });
    const buf = await request.arrayBuffer();
    if (buf.byteLength > DAV_MAX_BYTES) return new Response('File too large', { status: 413 });
    const existed = await env.FILES.head(key);
    await env.FILES.put(key, buf, {
      httpMetadata: { contentType: request.headers.get('Content-Type') || guessType(rel) }
    });
    return new Response(null, { status: existed ? 204 : 201 });
  }

  if (method === 'DELETE') {
    const obj = await env.FILES.head(key);
    if (obj) {
      await env.FILES.delete(key);
      return new Response(null, { status: 204 });
    }
    /* 可能是目录：递归清掉该前缀下的对象 */
    const listed = await env.FILES.list({ prefix: key + '/', limit: 1000 });
    if (!listed.objects || listed.objects.length === 0) return new Response('Not Found', { status: 404 });
    await env.FILES.delete(listed.objects.map((o) => o.key));
    return new Response(null, { status: 204 });
  }

  if (method === 'MOVE' || method === 'COPY') {
    const dest = request.headers.get('Destination') || '';
    let destPath = '';
    try {
      destPath = new URL(dest, url.origin).pathname;
    } catch (err) {
      return new Response('Bad Destination', { status: 400 });
    }
    const destSegs = parseSegs(destPath);
    if (destSegs === null || !destSegs.length) return new Response('Bad Destination', { status: 400 });
    if (destSegs[0] === LIB_DIR) {
      return new Response('资料库目录为只读，请写入 上传区', { status: 403 });
    }
    const destRel = (destSegs[0] === UP_DIR ? destSegs.slice(1) : destSegs).join('/');
    const src = await env.FILES.get(key);
    if (!src) return new Response('Not Found', { status: 404 });
    const buf = await src.arrayBuffer();
    await env.FILES.put(DAV_PREFIX + destRel, buf, {
      httpMetadata: { contentType: (src.httpMetadata && src.httpMetadata.contentType) || guessType(destRel) }
    });
    if (method === 'MOVE') await env.FILES.delete(key);
    return new Response(null, { status: 201 });
  }

  return new Response('Method Not Allowed', {
    status: 405,
    headers: { Allow: 'OPTIONS, PROPFIND, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, LOCK, UNLOCK' }
  });
}
