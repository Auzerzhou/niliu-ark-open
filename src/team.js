/**
 * 节点 · 团队协作（Node as Team）
 *
 * 设计取向：
 * 1) 「节点」这个名字保留不变，只是它从一个人的后台，变成一个小团队的工作台。
 * 2) 节点管理员一键生成邀请链接，受邀人打开链接只填一个用户名就进来，不注册、不要密码。
 * 3) 成员权限只有三件事：查阅资料库、下载、上传。不能撤下（删除）、不能处理侵权与举报、
 *    不能创建分享链接、不能审批转载授权。前端隐藏入口，后端逐接口硬拦。
 * 4) 邀请令牌走无状态签名（HMAC + 过期时间），生成链接不落任何存储 ——
 *    本站的 Cloudflare KV 免费写入额度是硬约束，能少写一次就少写一次。
 *    唯一的写操作发生在「有人真的加入」和「管理员轮换/移除成员」时。
 */

import { kvxGet, kvxPut, kvxDel } from './kvx.js';

export const SITE_ORIGIN = 'https://ark.example.com';

/* 邀请链接默认 30 天有效；节点上限 30 人（一个年级组/备课组的规模够用） */
export const INVITE_TTL_MS = 30 * 24 * 3600 * 1000;
export const MAX_MEMBERS = 30;
export const MEMBER_NAME_MIN = 2;
export const MEMBER_NAME_MAX = 16;

const enc = new TextEncoder();
const dec = new TextDecoder();

/* ---------------------------------------------------------------- 基础工具 */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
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

/* scope 为空表示会话签名：必须与 index.js 的 sign() 完全同构，否则成员令牌不被全局 session() 认可 */
async function sign(env, data, scope = '') {
  const base = env.SESSION_SECRET || 'niliu-ark-dev-only-secret-SET-SESSION_SECRET-IN-PROD';
  const secret = scope ? `${base}|${scope}` : base;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64url(new Uint8Array(sig));
}

/* 会话令牌与 index.js 保持同构（同 secret、同算法、同 body.sig 形态），
   这样成员的登录态能被全局 session() 直接识别，不需要为成员另开一套鉴权。
   协作者没有密码可输，令牌给 30 天，过期后重新点一次邀请链接、填同一个用户名即可续上。 */
const MEMBER_SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

async function makeSessionToken(env, payload) {
  const body = b64url(enc.encode(JSON.stringify({ ...payload, exp: Date.now() + MEMBER_SESSION_TTL_MS })));
  return `${body}.${await sign(env, body)}`;
}

/* 邀请令牌：iv1.<payload>.<sig> —— 无状态，链路里不产生任何存储写入 */
async function makeInviteToken(env, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  return `iv1.${body}.${await sign(env, body, 'invite')}`;
}

async function readInviteToken(env, token) {
  const raw = String(token || '');
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== 'iv1') return { ok: false, error: '邀请链接格式不正确' };
  const [, body, sig] = parts;
  if (!safeEqual(sig, await sign(env, body, 'invite'))) return { ok: false, error: '邀请链接无效，请联系节点管理员重新生成' };
  let payload;
  try {
    payload = JSON.parse(dec.decode(b64urlDecode(body)));
  } catch {
    return { ok: false, error: '邀请链接无效，请联系节点管理员重新生成' };
  }
  if (!payload || !payload.n || !payload.x) return { ok: false, error: '邀请链接无效' };
  if (Number(payload.x) < Date.now()) return { ok: false, error: '邀请链接已过期，请让节点管理员重新生成一个' };
  return { ok: true, payload };
}

/* ---------------------------------------------------------------- 成员存储 */

const idsKey = (nodeId) => `team:${nodeId}:ids`;
const memberKey = (nodeId, memberId) => `team:${nodeId}:m:${memberId}`;

function genMemberId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  for (const b of buf) out += alphabet[b % alphabet.length];
  return 'M' + out;
}

export async function memberRecord(env, nodeId, memberId) {
  if (!nodeId || !memberId) return null;
  return (await kvxGet(env, memberKey(String(nodeId), String(memberId)), 'json')) || null;
}

/** 会话里的成员是否仍然有效（被节点管理员移除后立刻失效） */
export async function memberValid(env, s) {
  if (!s || s.role !== 'member') return { ok: false };
  const rec = await memberRecord(env, s.nodeId, s.memberId);
  if (!rec || rec.active === false) return { ok: false, error: '你的团队协作者身份已被节点管理员取消，请联系节点管理员' };
  return { ok: true, member: rec };
}

async function listMemberIds(env, nodeId) {
  const ids = await kvxGet(env, idsKey(nodeId), 'json');
  return Array.isArray(ids) ? ids : [];
}

async function loadMembers(env, nodeId) {
  const ids = await listMemberIds(env, nodeId);
  if (!ids.length) return [];
  const recs = await Promise.all(ids.slice(0, 60).map((id) => memberRecord(env, nodeId, id)));
  return recs.filter((r) => r && r.active !== false).sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
}

function publicMember(rec) {
  return {
    id: rec.id,
    name: rec.name,
    role: 'member',
    createdAt: rec.createdAt,
    lastSeenAt: rec.lastSeenAt || 0,
    permissions: ['read', 'download', 'upload']
  };
}

function cleanName(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ---------------------------------------------------------------- 限流 */

const JOIN_MEM = new Map();

async function tooManyJoin(request, limit = 60, windowSec = 600) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  const rec = JOIN_MEM.get(ip);
  if (!rec || rec.resetAt <= now) {
    JOIN_MEM.set(ip, { count: 1, resetAt: now + windowSec * 1000 });
    if (JOIN_MEM.size > 3000) {
      for (const [k, v] of JOIN_MEM) if (v.resetAt <= now) JOIN_MEM.delete(k);
    }
    return false;
  }
  rec.count += 1;
  return rec.count > limit;
}

/* ---------------------------------------------------------------- 路由 */

export async function handleTeamRoutes(request, env, p, method, url) {
  if (p !== '/team' && !p.startsWith('/team/')) return null;
  if (!p.startsWith('/team')) return null;

  if (p === '/team/invite' && method === 'POST') return createInvite(request, env);
  if (p.startsWith('/team/invite/') && method === 'GET') return inviteInfo(request, env, p);
  if (p === '/team/join' && method === 'POST') return joinTeam(request, env);
  if (p === '/team/resume' && method === 'POST') return resumeTeam(request, env);
  if (p === '/team/members' && method === 'GET') return listMembers(request, env, url);
  if (p.startsWith('/team/members/') && (method === 'DELETE' || method === 'POST')) return removeMember(request, env, p);
  if (p === '/team/rotate' && method === 'POST') return rotateInvite(request, env);
  if (p === '/team/leave' && method === 'POST') return leaveTeam(request, env);
  return null;
}

/* 一键生成邀请链接：节点管理员（或网站管理员指定节点） */
async function createInvite(request, env) {
  const s = await sessionOf(env, request);
  if (!s) return json({ ok: false, error: '请先登入后再生成邀请链接' }, 401);
  if (s.role === 'member') return json({ ok: false, error: '团队成员不能生成邀请链接' }, 403);

  const body = await readJson(request);
  let nodeId = '';
  if (s.role === 'platform') {
    nodeId = String(body.nodeId || '').toUpperCase();
    if (!nodeId) return json({ ok: false, error: '请指定要邀请成员的节点' }, 400);
  } else if (s.role === 'node') {
    nodeId = String(s.nodeId || '');
  } else {
    return json({ ok: false, error: '需要节点管理员权限' }, 403);
  }

  const node = await kvxGet(env, 'node:' + nodeId, 'json');
  if (!node) return json({ ok: false, error: '节点不存在' }, 404);
  if ((node.status || 'verified') !== 'verified') {
    return json({ ok: false, error: '节点尚未通过认证，认证通过后再邀请成员一起上传资料', code: 'node_' + (node.status || 'verified') }, 403);
  }

  const exp = Date.now() + INVITE_TTL_MS;
  const token = await makeInviteToken(env, { n: nodeId, e: Number(node.inviteEpoch || 0), x: exp, t: Date.now() });
  const members = await loadMembers(env, nodeId);
  return json({
    ok: true,
    token,
    url: `${SITE_ORIGIN}/#/join/${token}`,
    exp,
    expText: new Date(exp).toISOString().slice(0, 10),
    node: { id: node.id, school: node.school },
    memberCount: members.length,
    maxMembers: MAX_MEMBERS
  });
}

/* 打开邀请链接时的落地信息（公开接口，只需要知道"邀请我的是哪个节点"） */
async function inviteInfo(request, env, p) {
  const token = decodeURIComponent(p.slice('/team/invite/'.length));
  const chk = await readInviteToken(env, token);
  if (!chk.ok) return json({ ok: false, error: chk.error }, 400);
  const node = await kvxGet(env, 'node:' + chk.payload.n, 'json');
  if (!node) return json({ ok: false, error: '发起邀请的节点已不存在' }, 404);
  if (Number(node.inviteEpoch || 0) !== Number(chk.payload.e || 0)) {
    return json({ ok: false, error: '这条邀请链接已被节点管理员重置，请索要新的链接' }, 410);
  }
  const members = await loadMembers(env, node.id);
  return json({
    ok: true,
    node: { id: node.id, school: node.school, province: node.province, grade: node.grade },
    exp: chk.payload.x,
    full: members.length >= MAX_MEMBERS,
    memberCount: members.length,
    maxMembers: MAX_MEMBERS,
    permissions: ['查阅资料库', '下载资料', '上传资料']
  });
}

/* 设置用户名即加入：不注册、不要密码、不要邮箱 */
async function joinTeam(request, env) {
  if (await tooManyJoin(request, 60, 600)) return json({ ok: false, error: '操作过于频繁，请稍后再试' }, 429);

  const body = await readJson(request);
  const chk = await readInviteToken(env, body.token);
  if (!chk.ok) return json({ ok: false, error: chk.error }, 400);

  const node = await kvxGet(env, 'node:' + chk.payload.n, 'json');
  if (!node) return json({ ok: false, error: '发起邀请的节点已不存在' }, 404);
  if (Number(node.inviteEpoch || 0) !== Number(chk.payload.e || 0)) {
    return json({ ok: false, error: '这条邀请链接已被节点管理员重置，请索要新的链接' }, 410);
  }

  const name = cleanName(body.name);
  if (name.length < MEMBER_NAME_MIN || name.length > MEMBER_NAME_MAX) {
    return json({ ok: false, error: `用户名需为 ${MEMBER_NAME_MIN}–${MEMBER_NAME_MAX} 个字` }, 400);
  }

  const members = await loadMembers(env, node.id);
  /* 用户名即身份：同名视为同一个人回来（令牌过期后再点一次邀请链接即可，不必换名字）。
     这样成员侧完全不需要密码，也让"重新进入"不会写出一堆重复成员记录。 */
  const existing = members.find((m) => m.name.toLowerCase() === name.toLowerCase());

  let rec;
  if (existing) {
    existing.lastSeenAt = Date.now();
    await kvxPut(env, memberKey(node.id, existing.id), JSON.stringify(existing));
    rec = existing;
  } else {
    if (members.length >= MAX_MEMBERS) {
      return json({ ok: false, error: `该节点协作成员已满（${MAX_MEMBERS} 人），请联系节点管理员`, code: 'team_full' }, 409);
    }
    rec = {
      id: genMemberId(),
      nodeId: node.id,
      nodeSchool: node.school,
      name,
      role: 'member',
      active: true,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      via: 'invite-link'
    };
    const ids = await listMemberIds(env, node.id);
    await kvxPut(env, memberKey(node.id, rec.id), JSON.stringify(rec));
    await kvxPut(env, idsKey(node.id), JSON.stringify(ids.concat(rec.id)));
  }

  const token = await makeSessionToken(env, {
    role: 'member',
    nodeId: node.id,
    memberId: rec.id,
    name: rec.name
  });

  return json({
    ok: true,
    token,
    identity: {
      role: 'member',
      name: rec.name,
      memberId: rec.id,
      nodeId: node.id,
      nodeSchool: node.school,
      roleLabel: '团队协作者'
    },
    node: { id: node.id, school: node.school, province: node.province, grade: node.grade },
    member: publicMember(rec)
  });
}

/* 回到协作身份：凭「邀请链接 + 加入时用的用户名」重新登入。
   不设密码、不做注册 —— 入群凭证就是邀请链接本身，用户名只是在这条链接下认领自己那一份身份。
   与 /team/join 的区别：这里绝不新建成员，名字查不到就让人回去核对，避免输错一个名字凭空多出成员。 */
async function resumeTeam(request, env) {
  if (await tooManyJoin(request, 60, 600)) return json({ ok: false, error: '操作过于频繁，请稍后再试' }, 429);

  const body = await readJson(request);
  const chk = await readInviteToken(env, body.token);
  if (!chk.ok) return json({ ok: false, error: chk.error, code: 'invite_invalid' }, 400);

  const node = await kvxGet(env, 'node:' + chk.payload.n, 'json');
  if (!node) return json({ ok: false, error: '发起邀请的节点已不存在' }, 404);
  if (Number(node.inviteEpoch || 0) !== Number(chk.payload.e || 0)) {
    return json({ ok: false, error: '这条邀请链接已被节点管理员重置，请向管理员索要当前的链接', code: 'invite_stale' }, 410);
  }

  const name = cleanName(body.name);
  if (!name) return json({ ok: false, error: '请填写你加入时使用的用户名' }, 400);

  const members = await loadMembers(env, node.id);
  const rec = members.find((m) => m.name.toLowerCase() === name.toLowerCase());
  if (!rec) {
    return json(
      {
        ok: false,
        error: `这个节点里没有叫「${name}」的协作者。请核对用户名，或直接用这条邀请链接重新加入`,
        code: 'member_not_found'
      },
      404
    );
  }

  rec.lastSeenAt = Date.now();
  await kvxPut(env, memberKey(node.id, rec.id), JSON.stringify(rec));

  const token = await makeSessionToken(env, {
    role: 'member',
    nodeId: node.id,
    memberId: rec.id,
    name: rec.name
  });

  return json({
    ok: true,
    token,
    expiresAt: Date.now() + MEMBER_SESSION_TTL_MS,
    identity: {
      role: 'member',
      name: rec.name,
      memberId: rec.id,
      nodeId: node.id,
      nodeSchool: node.school,
      roleLabel: '团队协作者'
    },
    node: { id: node.id, school: node.school, province: node.province, grade: node.grade },
    member: publicMember(rec)
  });
}

async function listMembers(request, env, url) {
  const s = await sessionOf(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  if (s.role === 'member') return json({ ok: false, error: '团队成员不能管理成员名单' }, 403);

  let nodeId = '';
  if (s.role === 'platform') nodeId = String(url.searchParams.get('nodeId') || '').toUpperCase();
  else if (s.role === 'node') nodeId = String(s.nodeId || '');
  if (!nodeId) return json({ ok: false, error: '请指定节点' }, 400);

  const node = await kvxGet(env, 'node:' + nodeId, 'json');
  if (!node) return json({ ok: false, error: '节点不存在' }, 404);

  const members = await loadMembers(env, nodeId);
  return json({
    ok: true,
    node: { id: node.id, school: node.school },
    members: members.map(publicMember),
    maxMembers: MAX_MEMBERS,
    permissions: ['查阅资料库', '下载资料', '上传资料']
  });
}

async function removeMember(request, env, p) {
  const s = await sessionOf(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  if (s.role === 'member') return json({ ok: false, error: '团队成员不能移除成员' }, 403);

  const rest = p.slice('/team/members/'.length).replace(/\/remove$/, '');
  const memberId = decodeURIComponent(rest).toUpperCase();
  if (!memberId) return json({ ok: false, error: '请指定要移除的成员' }, 400);

  const body = await readJson(request);
  let nodeId = '';
  if (s.role === 'platform') nodeId = String(body.nodeId || '').toUpperCase();
  else nodeId = String(s.nodeId || '');
  if (!nodeId) return json({ ok: false, error: '请指定节点' }, 400);

  const rec = await memberRecord(env, nodeId, memberId);
  if (!rec) return json({ ok: false, error: '未找到该成员' }, 404);

  rec.active = false;
  rec.removedAt = Date.now();
  await kvxPut(env, memberKey(nodeId, memberId), JSON.stringify(rec));

  return json({ ok: true, removed: memberId, name: rec.name, msg: `已取消「${rec.name}」的协作权限` });
}

/* 重置邀请：把节点的 inviteEpoch 加一，此前发出的所有链接立刻失效 */
async function rotateInvite(request, env) {
  const s = await sessionOf(env, request);
  if (!s) return json({ ok: false, error: '请先登入' }, 401);
  if (s.role === 'member') return json({ ok: false, error: '团队成员不能重置邀请链接' }, 403);

  const body = await readJson(request);
  let nodeId = '';
  if (s.role === 'platform') nodeId = String(body.nodeId || '').toUpperCase();
  else nodeId = String(s.nodeId || '');
  if (!nodeId) return json({ ok: false, error: '请指定节点' }, 400);

  const node = await kvxGet(env, 'node:' + nodeId, 'json');
  if (!node) return json({ ok: false, error: '节点不存在' }, 404);

  node.inviteEpoch = Number(node.inviteEpoch || 0) + 1;
  node.inviteRotatedAt = Date.now();
  await kvxPut(env, 'node:' + nodeId, JSON.stringify(node));

  return json({ ok: true, msg: '旧的邀请链接已全部失效，请重新生成' });
}

/* 成员自己退出协作 */
async function leaveTeam(request, env) {
  const s = await sessionOf(env, request);
  if (!s || s.role !== 'member') return json({ ok: false, error: '当前身份不是团队协作者' }, 400);
  const rec = await memberRecord(env, s.nodeId, s.memberId);
  if (rec) {
    rec.active = false;
    rec.leftAt = Date.now();
    await kvxPut(env, memberKey(s.nodeId, s.memberId), JSON.stringify(rec));
  }
  return json({ ok: true, msg: '已退出该节点的团队协作' });
}

/* 供 index.js 复用：与 index.js 的 session() 同构 */
async function sessionOf(env, request) {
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

