/**
 * 站内私信（DM）
 *
 * 存储模型（一律只写 R2，绝不动 KV 写入额度）：
 *   dm:t:<threadId>  → 一个会话的全部内容，最近 120 条消息内联在对象里
 *                      列表页靠 R2 的 customMetadata 摘要展示，不读正文
 *
 * 设计取舍：
 *   - 「一个会话一个对象」意味着发一条消息只有 1 次读 + 1 次写，比「一条消息一个对象」
 *     省掉一次写，也让会话列表的 list 一次就能拿到最后一条摘要与未读数。
 *   - 未读、强制确认状态都记在会话对象里，不再单独开计数 key。
 *   - 强制弹窗的已确认状态按消息 id 记在会话对象的 msgs[i].ackAt 上，换设备也一致。
 */

import { kvxGet, kvxPutR2, kvxList } from './kvx.js';
import { sha256hex, auditLog } from './features.js';
import { memberRecord } from './team.js';
import { mailDmNotice } from './mail.js';

const THREAD_PREFIX = 'dm:t:';
const MSG_KEEP = 120;
const BODY_MAX = 500;
const BROADCAST_MAX = 50;

const PLATFORM_UID = 'p';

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

/* uid → 可展示的身份；不存在或已失效返回 null */
async function descOf(env, uid) {
  const u = String(uid || '');
  if (u === PLATFORM_UID) {
    return { uid: PLATFORM_UID, kind: 'platform', name: '网站管理员', label: '网站管理员' };
  }
  if (u.startsWith('n:')) {
    const id = u.slice(2).toUpperCase();
    if (!id) return null;
    const node = await kvxGet(env, 'node:' + id, 'json');
    if (!node) return null;
    return {
      uid: 'n:' + id,
      kind: 'node',
      nodeId: id,
      name: node.school || id,
      label: `${node.school || id} · 节点管理员`
    };
  }
  if (u.startsWith('m:')) {
    const parts = u.split(':');
    const nodeId = String(parts[1] || '').toUpperCase();
    const memberId = String(parts[2] || '');
    if (!nodeId || !memberId) return null;
    const rec = await memberRecord(env, nodeId, memberId);
    if (!rec || rec.active === false) return null;
    const node = await kvxGet(env, 'node:' + nodeId, 'json');
    const nm = rec.name || '协作者';
    return {
      uid: `m:${nodeId}:${memberId}`,
      kind: 'member',
      nodeId,
      memberId,
      name: nm,
      label: `${node ? (node.school || nodeId) + ' · ' : ''}${nm}（团队协作者）`
    };
  }
  return null;
}

async function threadIdOf(a, b) {
  const pair = [a, b].sort();
  /* sha256hex 只接受二进制：字符串必须显式 UTF-8 编码，否则会退化成空串哈希，导致所有会话撞同一个 id */
  const h = await sha256hex(new TextEncoder().encode(pair.join('|')));
  return 'T' + String(h).slice(0, 22).toUpperCase();
}

function otherOf(t, uid) {
  return t.u.find((x) => x !== uid) || '';
}

function pendingForceMap(t) {
  const out = {};
  for (const m of t.msgs || []) {
    if (!m.force || m.ackAt) continue;
    const to = otherOf(t, m.from);
    if (!to) continue;
    out[to] = (out[to] || 0) + 1;
  }
  return out;
}

function threadMeta(t) {
  const last = t.last || null;
  return {
    u: t.u,
    nm: t.names || {},
    at: Number(t.updatedAt || 0),
    f: last ? String(last.from || '') : '',
    b: last ? String(last.body || '').slice(0, 40) : '',
    lat: last ? Number(last.at || 0) : 0,
    un: t.un || {},
    pfc: pendingForceMap(t)
  };
}

async function loadThread(env, tid) {
  const t = await kvxGet(env, THREAD_PREFIX + tid, 'json');
  if (!t || !Array.isArray(t.u) || !Array.isArray(t.msgs)) return null;
  t.un = t.un && typeof t.un === 'object' ? t.un : {};
  t.names = t.names && typeof t.names === 'object' ? t.names : {};
  return t;
}

async function saveThread(env, t) {
  await kvxPutR2(env, THREAD_PREFIX + t.id, JSON.stringify(t), { metadata: threadMeta(t) });
}

/* 会话只存在于 R2（KV 里从来没有私信数据），删除直接打 R2，不打 KV，省写额度 */
async function dropThread(env, tid) {
  try {
    await env.FILES.delete('kv/' + encodeURIComponent(THREAD_PREFIX + tid));
    return true;
  } catch (e) {
    return false;
  }
}

function cleanBody(raw) {
  const s = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').trim();
  if (!s) return '';
  return s.slice(0, BODY_MAX);
}

/* 发送频率：内存滑动窗口，正常使用完全碰不到 */
const SEND_HITS = new Map();
function sendTooFast(uid) {
  const now = Date.now();
  const win = 60 * 1000;
  const arr = (SEND_HITS.get(uid) || []).filter((x) => now - x < win);
  if (arr.length >= 20) {
    SEND_HITS.set(uid, arr);
    return true;
  }
  arr.push(now);
  SEND_HITS.set(uid, arr);
  if (SEND_HITS.size > 2000) {
    for (const [k, v] of SEND_HITS) {
      if (!v.length || now - v[v.length - 1] > win) SEND_HITS.delete(k);
    }
  }
  return false;
}

/* 谁能给谁发：成员只能碰同节点的人和网站管理员，节点管理员可碰全网管理员 + 本节点成员 */
function canReach(fromDesc, toDesc) {
  if (!fromDesc || !toDesc) return false;
  if (fromDesc.uid === toDesc.uid) return false;
  if (fromDesc.kind === 'platform') return true;
  if (fromDesc.kind === 'node') {
    if (toDesc.kind === 'platform') return true;
    if (toDesc.kind === 'node') return true;
    return toDesc.nodeId === fromDesc.nodeId;
  }
  if (fromDesc.kind === 'member') {
    if (toDesc.kind === 'platform') return true;
    return toDesc.nodeId === fromDesc.nodeId;
  }
  return false;
}

/* 真正把一条消息写进会话：1 次读 + 1 次写 */
async function pushMessage(env, fromDesc, toDesc, body, force) {
  const tid = await threadIdOf(fromDesc.uid, toDesc.uid);
  const now = Date.now();
  let t = await loadThread(env, tid);
  if (!t) {
    t = {
      id: tid,
      u: [fromDesc.uid, toDesc.uid].sort(),
      names: {},
      msgs: [],
      un: {},
      total: 0,
      createdAt: now,
      updatedAt: now,
      last: null
    };
  }
  t.names[fromDesc.uid] = fromDesc.name;
  t.names[toDesc.uid] = toDesc.name;

  const msg = {
    id: 'M' + now.toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, '0'),
    from: fromDesc.uid,
    body,
    at: now,
    force: !!force,
    ackAt: 0
  };
  t.msgs.push(msg);
  if (t.msgs.length > MSG_KEEP) t.msgs = t.msgs.slice(-MSG_KEEP);
  t.total = Number(t.total || 0) + 1;
  t.updatedAt = now;
  t.last = { from: fromDesc.uid, body: body.slice(0, 60), at: now };
  t.un[toDesc.uid] = Number(t.un[toDesc.uid] || 0) + 1;

  await saveThread(env, t);
  return { tid, msg };
}

function threadSummary(t, uid, meta) {
  const peerUid = otherOf(t, uid);
  const nm = (meta && meta.nm) || t.names || {};
  const last = meta || threadMeta(t);
  return {
    id: t.id,
    peer: { uid: peerUid, name: nm[peerUid] || '未知用户' },
    last: {
      from: last.f || '',
      body: last.b || '',
      at: Number(last.lat || 0),
      mine: String(last.f || '') === uid
    },
    unread: Number(((last.un || {})[uid] || 0)),
    forcePending: Number(((last.pfc || {})[uid] || 0)),
    updatedAt: Number(last.at || 0)
  };
}

/* ---------------------------------------------------------------- 联系人 */

async function listAllUsers(env, limit) {
  const out = [];
  // 节点管理员
  const nodeKeys = await kvxList(env, { prefix: 'node:', kv: false });
  for (const k of nodeKeys.keys) {
    const m = k.metadata || {};
    const id = String(m.id || k.name.slice('node:'.length)).toUpperCase();
    if (!id) continue;
    out.push({ uid: 'n:' + id, kind: 'node', nodeId: id, name: m.school || id, label: `${m.school || id} · 节点管理员` });
    if (out.length >= limit) break;
  }
  // 团队成员
  const memberKeys = await kvxList(env, { prefix: 'team:', kv: false });
  const ids = memberKeys.keys
    .filter((k) => k.name.includes(':m:'))
    .map((k) => {
      const parts = k.name.split(':');
      return { nodeId: parts[1], memberId: parts[3] };
    })
    .filter((x) => x.nodeId && x.memberId);
  const recs = await Promise.all(
    ids.slice(0, limit).map(async (x) => {
      const rec = await memberRecord(env, x.nodeId, x.memberId);
      if (!rec || rec.active === false) return null;
      return { nodeId: x.nodeId, memberId: x.memberId, name: rec.name || '协作者' };
    })
  );
  const nodeName = new Map(out.filter((x) => x.kind === 'node').map((x) => [x.nodeId, x.name]));
  for (const r of recs) {
    if (!r) continue;
    if (out.length >= limit) break;
    out.push({
      uid: `m:${r.nodeId}:${r.memberId}`,
      kind: 'member',
      nodeId: r.nodeId,
      name: r.name,
      label: `${nodeName.get(r.nodeId) || r.nodeId} · ${r.name}（协作者）`
    });
  }
  return out;
}

async function contactsFor(env, me) {
  const out = [];
  if (me.kind === 'platform') {
    const all = await listAllUsers(env, 300);
    return all;
  }
  // 网站管理员永远在列
  out.push({ uid: PLATFORM_UID, kind: 'platform', name: '网站管理员', label: '网站管理员 · 站方' });
  const ownNode = await kvxGet(env, 'node:' + me.nodeId, 'json');
  if (me.kind === 'member') {
    // 本节点节点管理员
    out.push({
      uid: 'n:' + me.nodeId,
      kind: 'node',
      nodeId: me.nodeId,
      name: (ownNode && ownNode.school) || me.nodeId,
      label: `${(ownNode && ownNode.school) || me.nodeId} · 节点管理员`
    });
  }
  // 本节点其他成员
  const keys = await kvxList(env, { prefix: `team:${me.nodeId}:m:`, kv: false });
  const recs = await Promise.all(
    keys.keys.slice(0, 80).map(async (k) => {
      const mid = k.name.slice(`team:${me.nodeId}:m:`.length);
      const rec = await memberRecord(env, me.nodeId, mid);
      if (!rec || rec.active === false) return null;
      return { mid, name: rec.name || '协作者' };
    })
  );
  for (const r of recs) {
    if (!r) continue;
    const uid = `m:${me.nodeId}:${r.mid}`;
    if (uid === me.uid) continue;
    out.push({
      uid,
      kind: 'member',
      nodeId: me.nodeId,
      name: r.name,
      label: `${(ownNode && ownNode.school) || me.nodeId} · ${r.name}（协作者）`
    });
  }
  return out;
}

/* ---------------------------------------------------------------- 路由 */

export async function handleDmRoutes(request, env, p, method, url, sessionFn) {
  if (!p.startsWith('/dm')) return null;

  // 复用主模块的会话校验，避免两套签名逻辑漂移
  const s = sessionFn ? await sessionFn(env, request) : null;

  if (!s) return json({ ok: false, error: '私信需要登入后使用' }, 401);
  const me = await descOf(env, uidOf(s));
  if (!me) return json({ ok: false, error: '当前身份已失效，请重新登入' }, 401);

  /* 未读角标：list 一次 R2 即可，不读会话正文 */
  if (p === '/dm/badge' && method === 'GET') {
    const page = await kvxList(env, { prefix: THREAD_PREFIX, kv: false });
    let unread = 0;
    let force = 0;
    for (const k of page.keys) {
      const m = k.metadata || {};
      const u = m.u;
      if (!Array.isArray(u) || !u.includes(me.uid)) continue;
      unread += Number((m.un || {})[me.uid] || 0);
      force += Number((m.pfc || {})[me.uid] || 0);
    }
    return json({ ok: true, unread, force, me: { uid: me.uid, name: me.name, kind: me.kind } });
  }

  /* 会话列表 */
  if (p === '/dm/threads' && method === 'GET') {
    const page = await kvxList(env, { prefix: THREAD_PREFIX, kv: false });
    const rows = [];
    for (const k of page.keys) {
      const m = k.metadata || {};
      const u = m.u;
      if (!Array.isArray(u) || !u.includes(me.uid)) continue;
      const peerUid = u.find((x) => x !== me.uid) || '';
      rows.push({
        id: k.name.slice(THREAD_PREFIX.length),
        peer: { uid: peerUid, name: (m.nm || {})[peerUid] || '未知用户' },
        last: {
          from: m.f || '',
          body: m.b || '',
          at: Number(m.lat || 0),
          mine: String(m.f || '') === me.uid
        },
        unread: Number((m.un || {})[me.uid] || 0),
        forcePending: Number((m.pfc || {})[me.uid] || 0),
        updatedAt: Number(m.at || 0)
      });
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    return json({ ok: true, threads: rows });
  }

  /* 未确认的管理员强制私信（进站后排队弹出） */
  if (p === '/dm/pending' && method === 'GET') {
    const page = await kvxList(env, { prefix: THREAD_PREFIX, kv: false });
    const hits = [];
    for (const k of page.keys) {
      const m = k.metadata || {};
      const u = m.u;
      if (!Array.isArray(u) || !u.includes(me.uid)) continue;
      if (!Number((m.pfc || {})[me.uid] || 0)) continue;
      hits.push(k.name.slice(THREAD_PREFIX.length));
    }
    const items = [];
    for (const tid of hits.slice(0, 10)) {
      const t = await loadThread(env, tid);
      if (!t) continue;
      const peerUid = otherOf(t, me.uid);
      for (const msg of t.msgs) {
        if (!msg.force || msg.ackAt) continue;
        if (msg.from === me.uid) continue;
        items.push({
          tid: t.id,
          msgId: msg.id,
          from: msg.from,
          fromName: (t.names || {})[msg.from] || (peerUid === msg.from ? '网站管理员' : '用户'),
          body: msg.body,
          at: msg.at
        });
      }
    }
    items.sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    return json({ ok: true, items });
  }

  /* 会话详情：顺带把未读清零（1 读 + 1 写） */
  if (p.startsWith('/dm/threads/') && method === 'GET') {
    const tid = decodeURIComponent(p.slice('/dm/threads/'.length));
    const t = await loadThread(env, tid);
    if (!t || !t.u.includes(me.uid)) return json({ ok: false, error: '会话不存在' }, 404);
    const peerUid = otherOf(t, me.uid);
    const peer = (await descOf(env, peerUid)) || { uid: peerUid, name: (t.names || {})[peerUid] || '未知用户' };
    const out = {
      ok: true,
      thread: {
        id: t.id,
        peer: { uid: peer.uid, name: peer.name, label: peer.label || peer.name },
        msgs: t.msgs.map((m) => ({
          id: m.id,
          from: m.from,
          mine: m.from === me.uid,
          body: m.body,
          at: m.at,
          force: !!m.force,
          ackAt: Number(m.ackAt || 0)
        })),
        total: Number(t.total || t.msgs.length)
      }
    };
    const un = Number(t.un[me.uid] || 0);
    if (un > 0 && url.searchParams.get('mark') !== '0') {
      t.un[me.uid] = 0;
      await saveThread(env, t);
      out.cleared = un;
    }
    return json(out);
  }

  /* 可私聊对象 */
  if (p === '/dm/contacts' && method === 'GET') {
    const list = await contactsFor(env, me);
    return json({ ok: true, me: { uid: me.uid, name: me.name, kind: me.kind }, contacts: list });
  }

  /* 发送（管理员可带 force，管理员也可 to='all' 广播） */
  if (p === '/dm/send' && method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ ok: false, error: '请求格式有误' }, 400);
    const text = cleanBody(body.body);
    if (!text) return json({ ok: false, error: '写点内容再发' }, 400);
    if (sendTooFast(me.uid)) return json({ ok: false, error: '发得太快了，歇一会儿再发' }, 429);

    const wantForce = !!body.force;
    if (wantForce && me.kind !== 'platform') return json({ ok: false, error: '只有网站管理员可以发强制私信' }, 403);

    const to = String(body.to || '');

    /* 广播给全部用户 */
    if (to === 'all') {
      if (me.kind !== 'platform') return json({ ok: false, error: '只有网站管理员可以群发私信' }, 403);
      const all = await listAllUsers(env, BROADCAST_MAX);
      let sent = 0;
      for (const c of all) {
        try {
          await pushMessage(env, me, c, text, wantForce);
          sent += 1;
        } catch (e) {
          console.error('dm_broadcast_failed', c.uid, e && e.message);
        }
      }
      try {
        await auditLog(env, 'dm.broadcast', `${me.name} · ${sent} 人${wantForce ? ' · 强制' : ''}`);
      } catch (e) {
        /* 审计失败不影响发送 */
      }
      return json({ ok: true, sent, broadcast: true });
    }

    const target = await descOf(env, to);
    if (!target) return json({ ok: false, error: '收件人不存在或已失效' }, 404);
    if (!canReach(me, target)) return json({ ok: false, error: '不能给这个用户发私信' }, 403);

    const res = await pushMessage(env, me, target, text, wantForce);

    /* 私信到达邮件提醒：会自己查绑定、看开关、做 5 分钟会话去重，失败不影响私信本身 */
    await mailDmNotice(env, {
      toUid: target.uid,
      threadId: res.tid,
      fromName: me.name,
      preview: text
    });

    return json({ ok: true, threadId: res.tid, msgId: res.msg.id, force: wantForce });
  }

  /* 确认收到强制私信 */
  if (p === '/dm/ack' && method === 'POST') {
    const body = await readJson(request);
    const tid = String((body && body.tid) || '');
    const msgId = String((body && body.msgId) || '');
    if (!tid || !msgId) return json({ ok: false, error: '参数不全' }, 400);
    const t = await loadThread(env, tid);
    if (!t || !t.u.includes(me.uid)) return json({ ok: false, error: '会话不存在' }, 404);
    const msg = t.msgs.find((m) => m.id === msgId);
    if (!msg) return json({ ok: false, error: '消息不存在' }, 404);
    if (msg.from === me.uid) return json({ ok: true, noop: true });
    if (!msg.ackAt) {
      msg.ackAt = Date.now();
      await saveThread(env, t);
    }
    return json({ ok: true });
  }

  /* 仅网站管理员：清理私信会话（例：删除测试数据）。只动 R2，不写 KV */
  if (p === '/dm/purge' && method === 'POST') {
    if (me.kind !== 'platform') return json({ ok: false, error: '只有网站管理员可以清理私信' }, 403);
    const body = await readJson(request);
    if (body && body.all === true) {
      if (body.confirm !== 'PURGE') return json({ ok: false, error: '清空全部私信需要确认参数' }, 400);
      const { keys } = await kvxList(env, { prefix: THREAD_PREFIX, kv: false });
      let n = 0;
      for (const k of keys) {
        const tid = String(k.name || '').slice(THREAD_PREFIX.length);
        if (!tid) continue;
        if (await dropThread(env, tid)) n += 1;
      }
      return json({ ok: true, removed: n });
    }
    const tid = String((body && body.tid) || '').trim();
    if (!tid) return json({ ok: false, error: '参数不全' }, 400);
    const t = await loadThread(env, tid);
    if (!t) return json({ ok: false, error: '会话不存在' }, 404);
    const done = await dropThread(env, tid);
    if (!done) return json({ ok: false, error: '删除失败，稍后再试' }, 500);
    return json({ ok: true, removed: 1 });
  }

  return null;
}
