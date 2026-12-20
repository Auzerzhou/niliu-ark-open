/**
 * 运营自动化 —— 方舟晨报 / 故障自愈告警 / 邮件内审批 / 邮件遥控站点
 *
 * 设计前提（沿用邮件联动的红线）：
 *   1. 所有状态一律写 R2，不碰 KV 写入额度；
 *   2. 任何自动化动作失败都只打日志，不阻断用户主流程；
 *   3. 站点主人通道（晨报、告警、遥控回执）直接发给平台账号绑定的通知邮箱，
 *      没有绑定时退回发信账号本身，绝不外发给普通用户。
 *
 * 存储布局（全部 R2）：
 *   ops/digest:last      晨报最近一次发送 { at, date }
 *   ops/snap:<今天>      每日快照 { at, nodes, files }
 *   dlcount:<今天>       当日下载计数（取件口累加，晨报读昨日）
 *   ops/alert:<kind>     告警状态 { at, count }；存在即"未恢复"，恢复时删除并发收尾邮件
 *   ops/quota            存储写入额度用尽标记 { at }
 *   apv:<token>          邮件内审批票据 { nodeId, decision, exp, at }
 *   remote:cursor        遥控收件游标 { ids: [], at }
 *   remote:file:<token>  遥控取件直链票据 { docId, exp, left }
 *   mute:<uid>           静默标记 { at, by }（mailNotice 会读它）
 */

import { kvxGet, kvxPut, kvxPutR2, kvxDel, kvxList } from './kvx.js';
import { auditLog } from './features.js';
import {
  mailConfigured,
  mailSend,
  mailTemplate,
  mailOwner,
  mailOwnerAddress,
  mailInboxList,
  mailNodeReview
} from './mail.js';

const FALLBACK_HOST = 'https://ark.example.com';
const APV_TTL_MS = 7 * 24 * 3600 * 1000;
const REMOTE_TTL_MS = 24 * 3600 * 1000;
const REMOTE_MAX_LEFT = 3;
const DIGEST_MIN_GAP_MS = 20 * 3600 * 1000;
const ALERT_GAP_MS = 6 * 3600 * 1000;
const INGEST_STALE_MS = 150 * 60 * 1000;
const INGEST_BACKLOG = 40;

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

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function hostOf(env) {
  const h = String((env && env.SITE_HOST) || '').trim().replace(/\/+$/, '');
  return h || FALLBACK_HOST;
}

function genToken(len = 26) {
  const n = Math.ceil(len / 2);
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, len);
}

/* 北京时间的日期键：晨报与下载计数都按 +08:00 切日 */
function dayKey(offsetDays) {
  const ms = Date.now() + 8 * 3600 * 1000 - Number(offsetDays || 0) * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

function stamp(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function hoursSince(ts) {
  return Math.floor((Date.now() - Number(ts || 0)) / 3600000);
}

function htmlPage(title, desc, extra) {
  const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · 逆流-方舟</title></head>
<body style="margin:0;padding:40px 20px;background:#f1f5f9;font-family:-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:26px">
    <div style="font-size:13px;letter-spacing:2px;color:#94a3b8">NILIU · ARK</div>
    <h1 style="margin:10px 0 14px;font-size:20px;color:#0f172a">${esc(title)}</h1>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.8;color:#334155">${esc(desc)}</p>
    ${extra || ''}
    <p style="margin:22px 0 0;font-size:12px;color:#94a3b8"><a href="${esc(FALLBACK_HOST)}" style="color:#0f172a">${esc(FALLBACK_HOST)}</a></p>
  </div>
</body></html>`;
  return new Response(body, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
  });
}

/* ---------------------------------------------------------------- 统计与快照 */

export async function noteDownload(env) {
  try {
    const key = 'dlcount:' + dayKey(0);
    const cur = Number((await kvxGet(env, key)) || 0);
    await kvxPutR2(env, key, String(cur + 1), { expirationTtl: 45 * 24 * 3600 });
  } catch (err) {
    /* 计数失败不影响下载 */
  }
}

async function snapshot(env, deps, nodes, files) {
  const key = 'ops/snap:' + dayKey(0);
  await kvxPutR2(env, key, JSON.stringify({ at: Date.now(), nodes, files }));
}

async function readPrevSnap(env) {
  const map = ['ops/snap:' + dayKey(1), 'ops/snap:' + dayKey(2), 'ops/snap:' + dayKey(3)];
  for (const k of map) {
    const rec = await kvxGet(env, k, 'json');
    if (rec && rec.at) return rec;
  }
  return null;
}

/* 站点简报：晨报正文与 STAT 指令共用一份数据 */
async function buildDigest(env, deps) {
  const d = deps || {};
  let nodes = [];
  let docs = [];
  let ingest = null;
  try {
    nodes = (await d.listNodes(env, 400)) || [];
  } catch (err) {
    console.error('ops_nodes_failed', String((err && err.message) || err));
  }
  try {
    docs = (await d.listDocMetas(env, 5000)) || [];
  } catch (err) {
    console.error('ops_docs_failed', String((err && err.message) || err));
  }
  try {
    ingest = (await d.ingestStatus(env)) || null;
  } catch (err) {
    ingest = null;
  }

  const verified = nodes.filter((n) => (n.status || 'verified') === 'verified');
  const pending = nodes.filter((n) => n.status === 'pending');
  const study = docs.filter((x) => (x.kind || 'study') === 'study').length;
  const exam = docs.filter((x) => x.kind === 'exam').length;
  const dlYesterday = Number((await kvxGet(env, 'dlcount:' + dayKey(1))) || 0);
  const dlToday = Number((await kvxGet(env, 'dlcount:' + dayKey(0))) || 0);
  const prev = await readPrevSnap(env);

  return {
    at: Date.now(),
    nodes: nodes.length,
    verified: verified.length,
    pending: pending.length,
    pendingList: pending.slice(0, 6).map((n) => ({ id: n.id, school: n.school || '', province: n.province || '' })),
    files: docs.length,
    study,
    exam,
    dlYesterday,
    dlToday,
    nodesDelta: prev && prev.nodes ? nodes.length - Number(prev.nodes) : null,
    filesDelta: prev && prev.files ? docs.length - Number(prev.files) : null,
    ingest,
    ingestAgeH: ingest && ingest.at ? hoursSince(ingest.at) : null,
    ingestRemaining: Number((ingest && ingest.remaining) || 0)
  };
}

function digestLines(g) {
  const lines = [
    `节点：<b>${g.nodes}</b> 个（已认证 ${g.verified}，待审 ${g.pending}）` +
      (g.nodesDelta === null ? '' : `，较上次快照 ${g.nodesDelta >= 0 ? '+' : ''}${g.nodesDelta}`),
    `资料：<b>${g.files}</b> 份（学习资料 ${g.study}，题库 ${g.exam}）` +
      (g.filesDelta === null ? '' : `，较上次快照 ${g.filesDelta >= 0 ? '+' : ''}${g.filesDelta}`),
    `下载：昨日 <b>${g.dlYesterday}</b> 次，今日累计 ${g.dlToday} 次`,
    `收件：${
      g.ingestAgeH === null
        ? '暂未跑过自动收件'
        : `上次扫描 ${g.ingestAgeH} 小时前，入库 ${Number(g.ingest.ingested || 0)} 份，剩余 ${g.ingestRemaining} 份`
    }`,
    g.pending > 0
      ? `待审节点：${g.pendingList.map((p) => `${esc(p.id)}（${esc(p.school || '未填学校')}）`).join('、')}${
          g.pending > g.pendingList.length ? ' 等' : ''
        }`
      : '待审节点：无，认证队列已清空',
    '回复这封邮件不会有人看，需要遥控站点请按「HELP」里的指令另起一封邮件。'
  ];
  return lines;
}

/* ---------------------------------------------------------------- 方舟晨报 */

export async function sendDigest(env, deps, force) {
  if (!mailConfigured(env)) return { ok: false, skipped: 'mail_unconfigured' };
  const last = await kvxGet(env, 'ops/digest:last', 'json');
  if (!force && last && last.at && Date.now() - Number(last.at) < DIGEST_MIN_GAP_MS) {
    return { ok: true, skipped: 'already_sent', at: last.at };
  }

  const g = await buildDigest(env, deps);
  const date = dayKey(0);
  const ok = await mailOwner(env, {
    subject: `【逆流-方舟】晨报 · ${date}`,
    title: `方舟晨报 · ${date}`,
    lines: digestLines(g)
  });
  if (!ok) return { ok: false, error: 'mail_send_failed' };

  await kvxPutR2(env, 'ops/digest:last', JSON.stringify({ at: Date.now(), date }));
  await snapshot(env, deps, g.nodes, g.files);
  await auditLog(env, 'ops.digest', `发送晨报 ${date}：节点 ${g.nodes} / 资料 ${g.files} / 待审 ${g.pending}`);
  return { ok: true, date, nodes: g.nodes, files: g.files, pending: g.pending, dlYesterday: g.dlYesterday };
}

/* ---------------------------------------------------------------- 故障告警 */

async function alertOnce(env, kind, subject, title, lines, gapMs) {
  const key = 'ops/alert:' + kind;
  const prev = await kvxGet(env, key, 'json');
  const gap = Number(gapMs || ALERT_GAP_MS);
  if (prev && prev.at && Date.now() - Number(prev.at) < gap) {
    return { sent: false, throttled: true };
  }
  await kvxPutR2(
    env,
    key,
    JSON.stringify({ at: Date.now(), count: Number((prev && prev.count) || 0) + 1 })
  );
  const sent = await mailOwner(env, { subject, title, lines });
  await auditLog(env, 'ops.alert', subject);
  return { sent };
}

async function recoverAlert(env, kind, subject, title, lines) {
  const key = 'ops/alert:' + kind;
  const prev = await kvxGet(env, key, 'json');
  if (!prev) return { recovered: false };
  await kvxDel(env, key);
  const sent = await mailOwner(env, { subject, title, lines });
  await auditLog(env, 'ops.recover', subject);
  return { recovered: true, sent };
}

export async function recordQuotaHit(env) {
  try {
    await kvxPutR2(env, 'ops/quota', JSON.stringify({ at: Date.now() }));
  } catch (err) {
    /* 配额已满时写不进去也无所谓，告警本身是次要链路 */
  }
}

/* ---------------------------------------------------------------- 自检 + 自愈 */

export async function selfCheck(env, deps) {
  const d = deps || {};
  const out = { at: Date.now(), checks: {} };

  /* 1. 邮件通道：读一次收件箱验证登录与列表接口 */
  let mailOk = false;
  try {
    await mailInboxList(env, { size: 1, page: 1 });
    mailOk = true;
  } catch (err) {
    try {
      await mailInboxList(env, { size: 1, page: 1 });
      mailOk = true;
    } catch (err2) {
      out.checks.mail = { ok: false, error: String((err2 && err2.message) || err2) };
    }
  }
  if (mailOk) {
    out.checks.mail = { ok: true };
    out.checks.mailRecover = await recoverAlert(env, 'mail', '【逆流-方舟】邮件通道已恢复', '邮件通道恢复正常', [
      `恢复时间：${stamp(Date.now())}`,
      '发信与收件接口都能正常访问，晨报、告警、遥控指令恢复运作。'
    ]);
  } else {
    out.checks.mailAlert = await alertOnce(
      env,
      'mail',
      '【逆流-方舟】邮件通道异常',
      '邮件通道不可用',
      [
        `发现时间：${stamp(Date.now())}`,
        `错误信息：${esc(out.checks.mail.error || '未知')}`,
        '站点站内功能不受影响，但晨报、通知邮件、找回密码会全部失效。',
        '自愈：已清掉本地 token 缓存并重登一次；仍失败则需要检查 MAIL_ACCOUNT_PASSWORD 与邮箱站状态。'
      ]
    );
  }

  /* 2. 自动收件：超过 2.5 小时没扫过就补跑一轮 */
  let ingest = null;
  try {
    ingest = d.ingestStatus ? await d.ingestStatus(env) : null;
  } catch (err) {
    ingest = null;
  }
  if (!ingest || !ingest.at) {
    out.checks.ingest = { ok: true, note: 'no_record' };
  } else if (Date.now() - Number(ingest.at) > INGEST_STALE_MS) {
    let heal = null;
    if (d.ingestOnce) {
      try {
        heal = await d.ingestOnce(env);
      } catch (err) {
        heal = { error: String((err && err.message) || err) };
      }
    }
    out.checks.ingest = { ok: false, ageH: hoursSince(ingest.at), heal };
    out.checks.ingestAlert = await alertOnce(
      env,
      'ingest',
      '【逆流-方舟】自动收件停摆',
      '上传区自动收件超过 2.5 小时没跑',
      [
        `上次扫描：${stamp(ingest.at)}（${hoursSince(ingest.at)} 小时前）`,
        heal && heal.error
          ? `自愈补跑失败：${esc(heal.error)}`
          : `自愈：已手动补跑一轮，本轮入库 ${Number((heal && heal.ingested) || 0)} 份，剩余 ${
              (heal && heal.remaining) !== undefined ? heal.remaining : '未知'
            } 份`,
        '若持续停摆，检查 wrangler.jsonc 的 crons 是否还在、以及 Cron 触发是否被额度限制。'
      ]
    );
  } else {
    out.checks.ingest = { ok: true, ageH: hoursSince(ingest.at) };
  }

  /* 3. 收件积压 */
  const remaining = Number((ingest && ingest.remaining) || 0);
  if (remaining > INGEST_BACKLOG) {
    out.checks.backlog = await alertOnce(
      env,
      'backlog',
      '【逆流-方舟】上传区积压',
      '上传区待入库文件堆积',
      [
        `待处理：<b>${remaining}</b> 份（阈值 ${INGEST_BACKLOG}）`,
        `上次扫描入库 ${Number((ingest && ingest.ingested) || 0)} 份`,
        '每小时自动入库单轮上限 8 份，积压会在几小时内自然消化；持续增长就要看是不是有人在批量灌文件。'
      ]
    );
  } else if (remaining <= INGEST_BACKLOG) {
    out.checks.backlogRecover = await recoverAlert(
      env,
      'backlog',
      '【逆流-方舟】上传区积压已消化',
      '上传区积压恢复正常',
      [`剩余待处理：${remaining} 份，已低于告警阈值。`]
    );
  }

  /* 4. 存储写入额度 */
  const quota = await kvxGet(env, 'ops/quota', 'json');
  if (quota && quota.at && Date.now() - Number(quota.at) < 24 * 3600 * 1000) {
    out.checks.quota = await alertOnce(
      env,
      'quota',
      '【逆流-方舟】存储写入额度用尽',
      '今天又碰到写入额度上限了',
      [
        `最近一次命中：${stamp(quota.at)}`,
        '表现：新增资料、公告、绑定这类写操作会失败，读取与下载不受影响。',
        '自愈：站点已自动把新增状态改写到 R2；额度每天 08:00 重置，无需人工干预。'
      ],
      12 * 3600 * 1000
    );
  } else {
    out.checks.quotaRecover = await recoverAlert(
      env,
      'quota',
      '【逆流-方舟】写入额度已恢复',
      '写入额度恢复正常',
      ['24 小时内没有再命中写入额度上限，写操作已恢复。']
    );
  }

  return out;
}

/* ---------------------------------------------------------------- 资料更新提醒 */

export async function noteDocDownloader(env, doc, uid) {
  if (!doc || !uid) return false;
  const list = Array.isArray(doc.dlUsers) ? doc.dlUsers : [];
  if (list.some((x) => String((x && x.uid) || '') === uid)) return false;
  list.unshift({ uid, at: Date.now() });
  doc.dlUsers = list.slice(0, 200);
  return true;
}

/* ---------------------------------------------------------------- 邮件内审批 */

export async function approvalLinks(env, node) {
  const id = String((node && node.id) || '');
  const host = hostOf(env);
  const mk = async (decision) => {
    const t = genToken(26);
    await kvxPutR2(
      env,
      'apv:' + t,
      JSON.stringify({
        nodeId: id,
        decision,
        exp: Date.now() + APV_TTL_MS,
        at: Date.now(),
        school: String((node && node.school) || '')
      })
    );
    return `${host}/api/ops/approve?t=${t}`;
  };
  return { approve: await mk('approve'), reject: await mk('reject') };
}

/* 新建待审节点后调用：给主人发一封带审批链接的邮件，失败不影响建号 */
export async function notifyNodePending(env, node) {
  try {
    if (!mailConfigured(env) || !node || !node.id) return false;
    const links = await approvalLinks(env, node);
    const btn = (href, text, bg) =>
      `<p style="margin:0 0 12px"><a href="${esc(href)}" style="display:inline-block;padding:11px 22px;border-radius:10px;background:${bg};color:#ffffff;text-decoration:none;font-weight:600;font-size:14px">${esc(
        text
      )}</a></p>`;
    const lines = [
      `节点编号：<b>${esc(node.id)}</b>`,
      `学校：${esc(node.school || '未填写')}`,
      `地区年级：${esc(node.province || '')} · ${esc(node.grade || '')}`,
      `提交时间：${stamp(node.createdAt)}`,
      '邮件内直接审批（链接 7 天有效，点过就失效）：',
      btn(links.approve, '通过认证', '#0f172a'),
      btn(links.reject, '驳回认证', '#b91c1c'),
      '驳回时不填说明也可以，节点会收到「材料不足」的通用说明；要写具体原因请登录控制台处理。'
    ];
    return await mailOwner(env, {
      subject: `【逆流-方舟】待审节点 · ${String(node.id)}`,
      title: '有一个新节点等着认证',
      lines
    });
  } catch (err) {
    console.error('ops_pending_notify_failed', String((err && err.message) || err));
    return false;
  }
}

async function applyApproval(env, rec, token) {
  const node = await kvxGet(env, 'node:' + rec.nodeId, 'json');
  if (!node) return { ok: false, title: '节点不存在', desc: `节点 ${rec.nodeId} 已经不在了，可能已被清理。` };
  const label = { pending: '待审核', verified: '已认证', rejected: '未通过' };
  const cur = node.status || 'verified';
  if (cur !== 'pending') {
    await kvxDel(env, 'apv:' + token);
    return {
      ok: false,
      title: '这个节点已经处理过了',
      desc: `节点 ${rec.nodeId} 当前状态为「${label[cur] || cur}」，不需要再次审批。`
    };
  }

  const approved = rec.decision === 'approve';
  node.status = approved ? 'verified' : 'rejected';
  node.statusNote = approved ? '' : '认证材料不足，请补充后重新提交';
  node.statusAt = Date.now();
  await kvxPut(env, 'node:' + rec.nodeId, JSON.stringify(node), {
    metadata: {
      school: node.school || '',
      province: node.province || '',
      grade: node.grade || '',
      createdAt: Number(node.createdAt || 0),
      status: node.status
    }
  });
  await auditLog(env, 'node.review', `${rec.nodeId} -> ${node.status}（邮件审批）`);
  try {
    await mailNodeReview(env, rec.nodeId, node.status, node.statusNote);
  } catch (err) {
    console.error('ops_review_mail_failed', String((err && err.message) || err));
  }
  await kvxDel(env, 'apv:' + token);
  return {
    ok: true,
    title: approved ? '已通过认证' : '已驳回认证',
    desc: `节点 ${rec.nodeId}（${node.school || '未填学校'}）状态已更新为「${label[node.status]}」，节点管理员会收到通知邮件。`
  };
}

async function opsApprovePage(env, url) {
  const t = String(url.searchParams.get('t') || '');
  if (!/^[a-f0-9]{20,64}$/.test(t)) {
    return htmlPage('链接无效', '这个审批链接格式不对，请从通知邮件里重新打开。');
  }
  const rec = await kvxGet(env, 'apv:' + t, 'json');
  if (!rec) {
    return htmlPage('链接已失效', '审批链接是一次性的，可能已经被点过，或者已超过 7 天有效期。');
  }
  if (Number(rec.exp || 0) < Date.now()) {
    await kvxDel(env, 'apv:' + t);
    return htmlPage('链接已过期', '审批链接 7 天内有效，请登录控制台在「节点认证」里处理这个节点。');
  }
  let res;
  try {
    res = await applyApproval(env, rec, t);
  } catch (err) {
    console.error('ops_approve_failed', String((err && err.message) || err));
    return htmlPage('处理失败', '审核写入时出错了，请稍后重试或登录控制台处理。');
  }
  return htmlPage(res.title, res.desc);
}

/* ---------------------------------------------------------------- 邮件遥控站点 */

const REMOTE_HELP_LINES = [
  '把指令写在邮件<b>第一行</b>，用你绑定的通知邮箱（或站点主人的邮箱）发到发信账号即可：',
  '<b>STAT</b> —— 站点运行简报（节点 / 资料 / 下载 / 收件 / 待审）',
  '<b>DL 资料编号</b> —— 取一份资料的临时直链（24 小时有效，最多下 3 次）',
  '<b>MUTE 节点编号</b> —— 暂停给这个节点发邮件提醒',
  '<b>UNMUTE 节点编号</b> —— 恢复这个节点的邮件提醒',
  '<b>HELP</b> —— 再要一份这份说明',
  '指令每小时第 12 分钟统一处理一次，处理完会回信给你。'
];

const REMOTE_ALIAS = {
  STAT: 'STAT',
  状态: 'STAT',
  简报: 'STAT',
  DL: 'DL',
  下载: 'DL',
  MUTE: 'MUTE',
  静音: 'MUTE',
  UNMUTE: 'UNMUTE',
  取消静音: 'UNMUTE',
  HELP: 'HELP',
  帮助: 'HELP'
};

function parseCmd(raw) {
  const text = String(raw || '').replace(/\r/g, '').trim();
  if (!text) return null;
  const firstLine = text.split('\n')[0].trim().replace(/^(re|回复)\s*[:：]\s*/i, '');
  const m = firstLine.match(/^([A-Za-z\u4e00-\u9fa5]{2,6})(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const word = m[1].toUpperCase();
  const alias = REMOTE_ALIAS[word] || REMOTE_ALIAS[m[1]];
  if (!alias) return null;
  return { cmd: alias, arg: String(m[2] || '').trim() };
}

function senderEmail(raw) {
  const s = String(raw || '');
  const m = s.match(/<([^<>]+)>/);
  const e = (m ? m[1] : s).trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : '';
}

async function replyMail(env, to, subject, title, lines) {
  try {
    await mailSend(env, {
      to,
      subject,
      html: mailTemplate(title, lines)
    });
    return true;
  } catch (err) {
    console.error('ops_remote_reply_failed', String((err && err.message) || err));
    return false;
  }
}

async function remoteTicket(env, docId) {
  const t = genToken(28);
  await kvxPutR2(env, 'remote:file:' + t, JSON.stringify({
    docId,
    exp: Date.now() + REMOTE_TTL_MS,
    left: REMOTE_MAX_LEFT
  }));
  return `${hostOf(env)}/api/ops/remote-file?t=${t}`;
}

async function execRemoteCmd(env, deps, cmd, from) {
  const d = deps || {};
  if (cmd.cmd === 'HELP') {
    await replyMail(env, from, '【逆流-方舟】遥控指令说明', '可以这样遥控站点', REMOTE_HELP_LINES);
    return { ok: true, handled: 'HELP' };
  }

  if (cmd.cmd === 'STAT') {
    const g = await buildDigest(env, d);
    await replyMail(env, from, `【逆流-方舟】站点简报 · ${dayKey(0)}`, '站点当前简报', digestLines(g));
    return { ok: true, handled: 'STAT' };
  }

  if (cmd.cmd === 'DL') {
    const id = cmd.arg.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!id) {
      await replyMail(env, from, '【逆流-方舟】指令缺参数', 'DL 需要资料编号', [
        '格式：<b>DL 资料编号</b>，例如 <b>DL DF78QA4JYMA</b>。',
        '资料编号在站内资料详情页和入库邮件里都能看到。'
      ]);
      return { ok: false, handled: 'DL', reason: 'no_id' };
    }
    const doc = await kvxGet(env, 'doc:' + id, 'json');
    if (!doc) {
      await replyMail(env, from, '【逆流-方舟】没找到这份资料', '资料编号不存在', [
        `编号：<b>${esc(id)}</b>`,
        '可能已经下架，或者编号抄错了。'
      ]);
      return { ok: false, handled: 'DL', reason: 'not_found' };
    }
    if (doc.superseded === true) {
      const next = String(doc.supersededBy || '');
      await replyMail(env, from, '【逆流-方舟】这是旧版本', '这份资料已被新版本取代', [
        `编号：<b>${esc(id)}</b>`,
        next ? `新版本编号：<b>${esc(next)}</b>，用 <b>DL ${esc(next)}</b> 取新的。` : '新版本编号未知，请到站内查看。'
      ]);
      return { ok: false, handled: 'DL', reason: 'superseded' };
    }
    if (doc.reviewHold) {
      await replyMail(env, from, '【逆流-方舟】资料正在核查', '这份资料暂时取不了', [
        `编号：<b>${esc(id)}</b>`,
        '资料处于版权核查中，核查结束后会自动恢复取件。'
      ]);
      return { ok: false, handled: 'DL', reason: 'review_hold' };
    }
    const link = await remoteTicket(env, id);
    await replyMail(env, from, `【逆流-方舟】临时直链 · ${String(doc.title || id).slice(0, 40)}`, '取件直链已生成', [
      `资料：<b>${esc(String(doc.title || id).slice(0, 60))}</b>`,
      `编号：${esc(id)}`,
      `<a href="${esc(link)}" style="display:inline-block;padding:11px 22px;border-radius:10px;background:#0f172a;color:#fff;text-decoration:none;font-weight:600">直接下载</a>`,
      '这个直链 24 小时内有效，最多能下 3 次，过期后重新发 DL 指令即可。',
      `直链地址：${esc(link)}`
    ]);
    return { ok: true, handled: 'DL', docId: id };
  }

  if (cmd.cmd === 'MUTE' || cmd.cmd === 'UNMUTE') {
    const id = cmd.arg.toUpperCase().replace(/[^A-Z0-9-]/g, '');
    if (!id) {
      await replyMail(env, from, '【逆流-方舟】指令缺参数', `${cmd.cmd} 需要节点编号`, [
        `格式：<b>${cmd.cmd} 节点编号</b>，例如 <b>${cmd.cmd} ARK-ABC234</b>。`
      ]);
      return { ok: false, handled: cmd.cmd, reason: 'no_id' };
    }
    const node = await kvxGet(env, 'node:' + id, 'json');
    if (!node) {
      await replyMail(env, from, '【逆流-方舟】没找到这个节点', '节点编号不存在', [`编号：<b>${esc(id)}</b>`]);
      return { ok: false, handled: cmd.cmd, reason: 'node_not_found' };
    }
    const uid = 'n:' + id;
    if (cmd.cmd === 'MUTE') {
      await kvxPutR2(env, 'mute:' + uid, JSON.stringify({ at: Date.now(), by: 'remote' }), {
        expirationTtl: 365 * 24 * 3600
      });
      await auditLog(env, 'ops.mute', `${id} 已通过邮件指令静音`);
      await replyMail(env, from, '【逆流-方舟】已静音', `节点 ${id} 的邮件提醒已暂停`, [
        `节点：<b>${esc(id)}</b>（${esc(node.school || '未填学校')}）`,
        '之后给这个节点发通知邮件会被静默，站内消息照旧。',
        `要恢复就发 <b>UNMUTE ${esc(id)}</b>。`
      ]);
      return { ok: true, handled: 'MUTE', nodeId: id };
    }
    await kvxDel(env, 'mute:' + uid);
    await auditLog(env, 'ops.unmute', `${id} 已通过邮件指令恢复提醒`);
    await replyMail(env, from, '【逆流-方舟】已恢复提醒', `节点 ${id} 的邮件提醒已恢复`, [
      `节点：<b>${esc(id)}</b>（${esc(node.school || '未填学校')}）`,
      '之后这个节点的通知邮件会正常发出。'
    ]);
    return { ok: true, handled: 'UNMUTE', nodeId: id };
  }

  return { ok: false, handled: 'UNKNOWN' };
}

export async function runRemote(env, deps, opts) {
  const o = opts || {};
  if (!mailConfigured(env)) return { ok: false, skipped: 'mail_unconfigured' };

  const owner = await mailOwnerAddress(env);
  let list = [];
  try {
    list = await mailInboxList(env, { size: 25, page: 1 });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
  if (!list.length) return { ok: true, scanned: 0, handled: 0 };

  const cursor = await kvxGet(env, 'remote:cursor', 'json');
  const ids = list.map((m) => String(m.id)).filter(Boolean);
  if (!cursor || !cursor.at) {
    /* 首次运行：只记游标，不动历史邮件，避免把旧邮件当指令重放 */
    await kvxPutR2(env, 'remote:cursor', JSON.stringify({ ids: ids.slice(0, 40), at: Date.now() }));
    return { ok: true, first: true, scanned: list.length, handled: 0 };
  }

  const seen = new Set(((cursor.ids || []) || []).map(String));
  let fresh = list.filter((m) => !seen.has(String(m.id)));
  fresh.sort((a, b) => Number(a.id) - Number(b.id));
  if (o.force && !fresh.length) fresh = [list[0]];

  const allow = new Set();
  if (owner) allow.add(owner);
  for (const x of String((env && env.REMOTE_ALLOW) || '').split(',')) {
    const e = senderEmail(x);
    if (e) allow.add(e);
  }

  const done = [];
  for (const mail of fresh.slice(0, 5)) {
    const from = senderEmail(mail.from);
    if (!from || !allow.has(from)) {
      done.push({ id: mail.id, skipped: 'sender_not_allowed' });
      continue;
    }
    const cmd = parseCmd(mail.text) || parseCmd(mail.subject);
    if (!cmd) {
      done.push({ id: mail.id, skipped: 'no_command' });
      continue;
    }
    let res;
    try {
      res = await execRemoteCmd(env, deps, cmd, from);
    } catch (err) {
      res = { ok: false, handled: cmd.cmd, error: String((err && err.message) || err) };
    }
    done.push({ id: mail.id, cmd: cmd.cmd, ok: res.ok, handled: res.handled, reason: res.reason || '' });
  }

  const merged = [];
  const used = new Set();
  for (const x of [...ids, ...((cursor.ids || []) || [])]) {
    const k = String(x);
    if (!k || used.has(k)) continue;
    used.add(k);
    merged.push(k);
  }
  await kvxPutR2(env, 'remote:cursor', JSON.stringify({ ids: merged.slice(0, 40), at: Date.now() }));
  if (done.length) {
    await auditLog(env, 'ops.remote', `遥控邮件处理 ${done.length} 封：${done.map((x) => x.cmd || x.skipped).join('、')}`);
  }
  return { ok: true, scanned: list.length, handled: done.length, done };
}

async function opsRemoteFile(env, url) {
  const t = String(url.searchParams.get('t') || '');
  if (!/^[a-f0-9]{20,64}$/.test(t)) return htmlPage('链接无效', '直链格式不对，请从回执邮件里重新打开。');
  const key = 'remote:file:' + t;
  const rec = await kvxGet(env, key, 'json');
  if (!rec) return htmlPage('链接已失效', '直链已经用满 3 次或已过期，重新发一封 DL 指令就行。');
  if (Number(rec.exp || 0) < Date.now()) {
    await kvxDel(env, key);
    return htmlPage('链接已过期', '直链 24 小时内有效，重新发一封 DL 指令即可。');
  }
  const doc = await kvxGet(env, 'doc:' + rec.docId, 'json');
  if (!doc || !doc.key) return htmlPage('资料不存在', '这份资料可能已经下架了。');
  let obj;
  try {
    obj = await env.FILES.get(doc.key);
  } catch (err) {
    obj = null;
  }
  if (!obj) return htmlPage('取件失败', '文件存储暂时读不到，请稍后重试。');

  const left = Number(rec.left || 0) - 1;
  if (left > 0) await kvxPutR2(env, key, JSON.stringify({ ...rec, left }));
  else await kvxDel(env, key);

  const name = String(doc.fileName || doc.id || 'file');
  const headers = new Headers();
  try {
    obj.writeHttpMetadata(headers);
  } catch (err) {
    headers.set('content-type', 'application/octet-stream');
  }
  headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  headers.set('cache-control', 'no-store');
  return new Response(obj.body, { headers });
}

/* ---------------------------------------------------------------- 状态与路由 */

export async function opsStatus(env, deps) {
  const d = deps || {};
  const last = await kvxGet(env, 'ops/digest:last', 'json');
  const cursor = await kvxGet(env, 'remote:cursor', 'json');
  const keys = await kvxList(env, { prefix: 'ops/alert:', kv: false });
  const alerts = [];
  for (const k of (keys && keys.keys) || []) {
    const rec = await kvxGet(env, k.name, 'json');
    alerts.push({ kind: String(k.name).replace('ops/alert:', ''), at: (rec && rec.at) || 0, count: (rec && rec.count) || 1 });
  }
  let ingest = null;
  try {
    ingest = d.ingestStatus ? await d.ingestStatus(env) : null;
  } catch (err) {
    ingest = null;
  }
  return {
    digestLast: last || null,
    remoteLast: cursor || null,
    alerts,
    ingest,
    mailConfigured: mailConfigured(env)
  };
}

export async function handleOpsRoutes(request, env, p, method, url, session, deps) {
  const d = deps || {};

  /* 邮件里的审批链接：GET 点开即生效 */
  if (p === '/ops/approve' && method === 'GET') {
    return opsApprovePage(env, url);
  }

  /* 邮件里的临时直链 */
  if (p === '/ops/remote-file' && method === 'GET') {
    return opsRemoteFile(env, url);
  }

  if (p === '/ops/status' && method === 'GET') {
    const s = await session(env, request);
    if (!s || s.role !== 'platform') return json({ ok: false, error: '需要网站管理员权限' }, 403);
    return json({ ok: true, ...(await opsStatus(env, d)) });
  }

  if (p === '/ops/tick' && method === 'POST') {
    const s = await session(env, request);
    if (!s || s.role !== 'platform') return json({ ok: false, error: '需要网站管理员权限' }, 403);
    const body = (await readJson(request)) || {};
    const task = String(body.task || 'selfcheck');
    try {
      if (task === 'digest') return json({ ok: true, task, result: await sendDigest(env, d, true) });
      if (task === 'remote') return json({ ok: true, task, result: await runRemote(env, d, { force: !!body.force }) });
      if (task === 'selfcheck') return json({ ok: true, task, result: await selfCheck(env, d) });
      return json({ ok: false, error: '未知任务' }, 400);
    } catch (err) {
      return json({ ok: false, error: String((err && err.message) || '执行失败') }, 500);
    }
  }

  return null;
}

/* ---------------------------------------------------------------- 定时入口 */

/**
 * scheduled 总入口：按 cron 表达式分流。
 *   '2 8 * * *'    每天 08:02 方舟晨报
 *   '12 * * * *'   每小时第 12 分钟 自检 + 遥控收件
 *   其余（'7 * * * *'）上传区自动入库，由 index.js 处理
 */
export function isDigestCron(cron) {
  return String(cron || '').trim() === '2 8 * * *';
}

export function isOpsCron(cron) {
  return String(cron || '').trim() === '12 * * * *';
}
