/**
 * 分享海报 —— /p/:资料ID
 *
 * 用途：把一份资料变成一张可以直接发进微信群的图。
 * 海报上只有「资料信息 + 二维码」，不含文件本体；扫码/点链接进的是资料身份页，
 * 需要登录才能下载，所以传得再广也不会把文件本体漏出去。
 *
 * 实现取舍：
 *   - 海报画布（1080×1440）由浏览器 canvas 现场绘制，服务端只输出数据（含二维码矩阵），
 *     不放任何外部字体、图片、脚本，离线可用、不依赖 CDN，也不会有跨域污染画布的问题。
 *   - 二维码矩阵直接复用 src/qr.js 的 buildMatrix，前端逐格 fillRect，避免 SVG 转图片的异步时序。
 *   - 页面本身跟随 /d/:id 的口径：公开、noindex，海报只是资料的公开名片。
 */
import { __internal } from './qr.js';
import { kvxGet } from './kvx.js';
import { SITE_HOST, SITE_NAME, SITE_URL, licenseOf } from './rights.js';

const { buildMatrix } = __internal;
const PATH_RE = /^\/p\/([A-Za-z0-9-]{1,32})$/;

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* JSON 内联进 <script> 时，必须切断 </script> 与行分隔符 */
function jsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function fmtDay(ms) {
  const d = new Date(Number(ms) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const PAGE_CSS = `
*{box-sizing:border-box}
body{margin:0;background:#070b14;color:#e2e8f0;font-family:-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;border-bottom:1px solid rgba(56,189,248,.16);background:rgba(9,14,24,.92);position:sticky;top:0;z-index:5;backdrop-filter:blur(8px)}
.brand{display:flex;align-items:center;gap:10px;font-size:14px;letter-spacing:1px;color:#cbe9ff}
.brand i{width:12px;height:12px;border-radius:3px;background:#38bdf8;box-shadow:0 0 14px rgba(56,189,248,.9);display:block;transform:rotate(45deg)}
.acts{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}
.btn{appearance:none;border:1px solid rgba(56,189,248,.3);background:rgba(15,23,42,.9);color:#dbeafe;border-radius:10px;padding:9px 14px;font-size:13px;text-decoration:none;cursor:pointer;white-space:nowrap}
.btn.primary{background:#38bdf8;border-color:#38bdf8;color:#04121f;font-weight:700}
.btn:active{transform:translateY(1px)}
.stage{padding:18px 14px 8px;display:flex;justify-content:center}
canvas{width:min(92vw,520px);height:auto;border-radius:16px;box-shadow:0 24px 60px rgba(2,8,23,.75)}
.tip{max-width:560px;margin:6px auto 30px;padding:0 18px;font-size:12px;line-height:1.9;color:#7f8ea3;text-align:center}
.tip b{color:#a8c6e0;font-weight:600}
.err{max-width:520px;margin:60px auto;padding:24px;border:1px solid rgba(248,113,113,.35);border-radius:16px;background:rgba(30,12,16,.6);text-align:center;line-height:2}
`;

function shell(title, inner, extraHead) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="robots" content="noindex,nofollow">
<style>${PAGE_CSS}</style>
${extraHead || ''}
</head>
<body>
<div class="top">
  <div class="brand"><i></i>${SITE_NAME} · 逆流-方舟</div>
  <div class="acts">
    <a class="btn" href="${SITE_URL}/#/library">资料库</a>
    <button class="btn primary" type="button" id="dl">下载海报</button>
  </div>
</div>
${inner}
</body>
</html>`;
}

function errPage(status, title, text) {
  return new Response(
    shell(title, `<div class="err"><b>${esc(title)}</b><br>${esc(text)}</div>`, '').replace(
      '<button class="btn primary" type="button" id="dl">下载海报</button>',
      ''
    ),
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex'
      }
    }
  );
}

/* 画布绘制脚本：全部内联，无外部依赖 */
const DRAW_JS = `
(function(){
  var D = window.__POSTER__;
  var cv = document.getElementById('pm');
  if (!cv) return;
  var W = 1080, H = 1440;
  var c = cv.getContext('2d');
  var FONT = '"PingFang SC","Microsoft YaHei","Hiragino Sans GB",sans-serif';

  function rr(ctx, x, y, w, h, r) {
    var rad = typeof r === 'number' ? [r, r, r, r] : r;
    ctx.beginPath();
    ctx.moveTo(x + rad[0], y);
    ctx.lineTo(x + w - rad[1], y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad[1]);
    ctx.lineTo(x + w, y + h - rad[2]);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad[2], y + h);
    ctx.lineTo(x + rad[3], y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad[3]);
    ctx.lineTo(x, y + rad[0]);
    ctx.quadraticCurveTo(x, y, x + rad[0], y);
    ctx.closePath();
  }

  function wrap(ctx, text, maxWidth, maxLines) {
    var chars = Array.from(String(text || ''));
    var lines = [], cur = '';
    for (var i = 0; i < chars.length; i++) {
      var ch = chars[i];
      if (cur && ctx.measureText(cur + ch).width > maxWidth) {
        lines.push(cur);
        cur = ch;
        if (lines.length === maxLines) {
          var last = lines[maxLines - 1];
          while (last.length > 1 && ctx.measureText(last + '…').width > maxWidth) last = last.slice(0, -1);
          lines[maxLines - 1] = last + '…';
          return lines;
        }
      } else {
        cur += ch;
      }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  function ellipsis(ctx, text, maxWidth) {
    var s = String(text || '');
    if (ctx.measureText(s).width <= maxWidth) return s;
    while (s.length > 1 && ctx.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
    return s + '…';
  }

  /* ---------- 底：深空渐变 + 网格 + 光晕 ---------- */
  var g = c.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#060c17');
  g.addColorStop(0.5, '#0b1526');
  g.addColorStop(1, '#061622');
  c.fillStyle = g;
  c.fillRect(0, 0, W, H);

  c.strokeStyle = 'rgba(56,189,248,0.07)';
  c.lineWidth = 1;
  for (var x = 0; x <= W; x += 60) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); }
  for (var y = 0; y <= H; y += 60) { c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); }

  var rg = c.createRadialGradient(900, 140, 0, 900, 140, 700);
  rg.addColorStop(0, 'rgba(56,189,248,0.26)');
  rg.addColorStop(0.55, 'rgba(56,189,248,0.06)');
  rg.addColorStop(1, 'rgba(56,189,248,0)');
  c.fillStyle = rg;
  c.fillRect(0, 0, W, H);

  var rg2 = c.createRadialGradient(120, 1300, 0, 120, 1300, 560);
  rg2.addColorStop(0, 'rgba(45,212,191,0.16)');
  rg2.addColorStop(1, 'rgba(45,212,191,0)');
  c.fillStyle = rg2;
  c.fillRect(0, 0, W, H);

  /* 斜向扫束：呼应站点的科技脉冲 */
  c.save();
  c.globalAlpha = 0.16;
  var beam = c.createLinearGradient(0, 240, W, 640);
  beam.addColorStop(0, 'rgba(56,189,248,0)');
  beam.addColorStop(0.5, 'rgba(125,211,252,0.9)');
  beam.addColorStop(1, 'rgba(56,189,248,0)');
  c.fillStyle = beam;
  c.beginPath();
  c.moveTo(-80, 420); c.lineTo(W * 0.62, 200); c.lineTo(W * 0.78, 262); c.lineTo(-80, 500);
  c.closePath();
  c.fill();
  c.restore();

  /* 水印：斜向站点名，压在最底层之上、内容之下 */
  c.save();
  c.translate(W / 2, H / 2);
  c.rotate(-Math.PI / 9);
  c.fillStyle = 'rgba(148,163,184,0.045)';
  c.font = '700 30px ' + FONT;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  for (var wy = -H; wy < H; wy += 108) {
    for (var wx = -W; wx < W; wx += 320) c.fillText('NILIU-ARK · 逆流方舟', wx, wy);
  }
  c.restore();

  /* 外框 */
  c.strokeStyle = 'rgba(56,189,248,0.26)';
  c.lineWidth = 2;
  rr(c, 34, 34, W - 68, H - 68, 30);
  c.stroke();
  /* 四角科技切角 */
  c.strokeStyle = 'rgba(125,211,252,0.75)';
  c.lineWidth = 4;
  [[34, 34, 1, 1], [W - 34, 34, -1, 1], [34, H - 34, 1, -1], [W - 34, H - 34, -1, -1]].forEach(function (p) {
    c.beginPath();
    c.moveTo(p[0] + p[2] * 60, p[1]);
    c.lineTo(p[0], p[1]);
    c.lineTo(p[0], p[1] + p[3] * 60);
    c.stroke();
  });

  /* ---------- 顶部品牌 ---------- */
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';

  /* logo：旋转方块 + 逆流箭头 */
  c.save();
  c.translate(112, 132);
  c.fillStyle = 'rgba(56,189,248,0.16)';
  rr(c, -34, -34, 68, 68, 18);
  c.fill();
  c.strokeStyle = '#38bdf8';
  c.lineWidth = 3;
  rr(c, -34, -34, 68, 68, 18);
  c.stroke();
  c.strokeStyle = '#7dd3fc';
  c.lineWidth = 6;
  c.lineCap = 'round';
  c.beginPath();
  c.moveTo(-16, 14); c.lineTo(2, -6); c.lineTo(10, 2); c.lineTo(18, -12);
  c.stroke();
  c.beginPath();
  c.moveTo(12, -16); c.lineTo(20, -14); c.lineTo(18, -6);
  c.stroke();
  c.restore();

  c.fillStyle = '#eaf6ff';
  c.font = '700 46px ' + FONT;
  c.fillText('逆流 · 方舟', 176, 122);
  c.fillStyle = 'rgba(148,163,184,0.95)';
  c.font = '400 24px ' + FONT;
  c.fillText('NILIU-ARK · 公益资料分发', 176, 162);

  /* 右上角徽章 */
  c.textAlign = 'right';
  c.fillStyle = 'rgba(56,189,248,0.14)';
  rr(c, W - 34 - 24 - 208, 92, 208, 52, 26);
  c.fill();
  c.strokeStyle = 'rgba(56,189,248,0.45)';
  c.lineWidth = 2;
  rr(c, W - 34 - 24 - 208, 92, 208, 52, 26);
  c.stroke();
  c.fillStyle = '#8ed8ff';
  c.font = '600 24px ' + FONT;
  c.fillText('资料分享 · 扫码可取', W - 34 - 24 - 24, 126);
  c.textAlign = 'left';

  /* 分割线 */
  c.strokeStyle = 'rgba(56,189,248,0.22)';
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(74, 214);
  c.lineTo(W - 74, 214);
  c.stroke();

  /* ---------- 标题 ---------- */
  var TITLE_X = 86, TITLE_W = W - 172;

  /* 类型标签 */
  var tagColor = D.kind === 'exam' ? '#fbbf24' : '#38bdf8';
  var tagBg = D.kind === 'exam' ? 'rgba(251,191,36,0.16)' : 'rgba(56,189,248,0.16)';
  c.font = '600 26px ' + FONT;
  var tagW = c.measureText(D.kindLabel).width + 52;
  c.fillStyle = tagBg;
  rr(c, TITLE_X, 268, tagW, 54, 27);
  c.fill();
  c.fillStyle = tagColor;
  c.textBaseline = 'middle';
  c.fillText(D.kindLabel, TITLE_X + 26, 268 + 29);
  c.textBaseline = 'alphabetic';

  var chipX = TITLE_X + tagW + 16;
  [D.grade, D.province].forEach(function (t) {
    if (!t) return;
    c.font = '500 24px ' + FONT;
    var w = c.measureText(t).width + 44;
    c.fillStyle = 'rgba(148,163,184,0.16)';
    rr(c, chipX, 268, w, 54, 27);
    c.fill();
    c.fillStyle = '#c3d3e3';
    c.textBaseline = 'middle';
    c.fillText(t, chipX + 22, 268 + 29);
    c.textBaseline = 'alphabetic';
    chipX += w + 12;
  });

  /* 标题：最多 3 行 */
  c.fillStyle = '#f8fafc';
  c.font = '700 62px ' + FONT;
  var lines = wrap(c, D.title, TITLE_W - 40, 3);
  var ty = 400;
  /* 左侧发光竖条 */
  c.fillStyle = '#38bdf8';
  rr(c, TITLE_X - 30, ty - 52, 8, Math.max(56, lines.length * 82 - 12), 4);
  c.fill();

  lines.forEach(function (line, i) {
    c.fillText(line, TITLE_X, ty + i * 82);
  });

  /* ---------- 信息面板 ---------- */
  var boxY = ty + (lines.length - 1) * 82 + 62;
  var boxH = 300;
  c.fillStyle = 'rgba(11,20,34,0.78)';
  rr(c, 86, boxY, W - 172, boxH, 24);
  c.fill();
  c.strokeStyle = 'rgba(56,189,248,0.22)';
  c.lineWidth = 2;
  rr(c, 86, boxY, W - 172, boxH, 24);
  c.stroke();

  var rows = [
    ['原始出处', D.source || '未标注出处'],
    ['整理者', D.uploader || '未署名'],
    ['版本 / 下载', '第 ' + D.version + ' 版 · 已下载 ' + D.downloads + ' 次'],
    ['存证编号', D.certCode || '—']
  ];
  var ry = boxY + 62;
  rows.forEach(function (r, i) {
    c.fillStyle = 'rgba(148,163,184,0.95)';
    c.font = '400 24px ' + FONT;
    c.fillText(r[0], 122, ry + i * 68);
    c.fillStyle = i === 3 ? '#7dd3fc' : '#e2e8f0';
    c.font = (i === 3 ? '600 28px ' : '500 28px ') + FONT;
    var val = ellipsis(c, r[1], W - 172 - 300);
    c.fillText(val, 122 + 220, ry + i * 68);
    if (i < rows.length - 1) {
      c.strokeStyle = 'rgba(148,163,184,0.12)';
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(122, ry + i * 68 + 26);
      c.lineTo(W - 122, ry + i * 68 + 26);
      c.stroke();
    }
  });

  /* 授权说明 */
  c.fillStyle = 'rgba(148,163,184,0.85)';
  c.font = '400 22px ' + FONT;
  c.fillText(ellipsis(c, D.license, W - 240), 122, boxY + boxH - 26);

  /* ---------- 底部：二维码 + 标语 ---------- */
  var footY = H - 330;
  var qrBox = 268;
  c.fillStyle = '#ffffff';
  rr(c, 86, footY, qrBox, qrBox, 22);
  c.fill();

  if (D.mods && D.n) {
    var pad = 26;
    var inner = qrBox - pad * 2;
    var unit = inner / D.n;
    c.fillStyle = '#06121d';
    for (var qr = 0; qr < D.n; qr++) {
      for (var qc = 0; qc < D.n; qc++) {
        if (!D.mods[qr][qc]) continue;
        c.fillRect(
          86 + pad + Math.floor(qc * unit),
          footY + pad + Math.floor(qr * unit),
          Math.ceil(unit),
          Math.ceil(unit)
        );
      }
    }
  }

  var rx = 86 + qrBox + 44;
  var rw = W - rx - 86;
  c.fillStyle = '#f8fafc';
  c.font = '700 44px ' + FONT;
  c.fillText('逆流而上，', rx, footY + 92);
  c.fillText('你我皆是黑马。', rx, footY + 150);
  c.fillStyle = '#7dd3fc';
  c.font = '600 26px ' + FONT;
  c.fillText('扫码查看资料身份页', rx, footY + 208);
  c.fillStyle = 'rgba(148,163,184,0.95)';
  c.font = '400 24px ' + FONT;
  c.fillText(D.host, rx, footY + 248);

  /* 底部说明 */
  c.strokeStyle = 'rgba(56,189,248,0.2)';
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(86, H - 62);
  c.lineTo(W - 86, H - 62);
  c.stroke();
  c.fillStyle = 'rgba(148,163,184,0.8)';
  c.font = '400 21px ' + FONT;
  c.fillText('资料编号 ' + D.id + ' · 原图 ' + D.createdAt + ' 入库 · 版权归原始出处所有', 86, H - 28);

  /* 隐形水印：极淡的资料编号，用于追溯截图来源 */
  c.save();
  c.globalAlpha = 0.05;
  c.fillStyle = '#ffffff';
  c.font = '400 18px ' + FONT;
  c.translate(W - 120, H / 2);
  c.rotate(-Math.PI / 2);
  c.fillText(D.id, 0, 0);
  c.restore();

  /* ---------- 下载 ---------- */
  var dl = document.getElementById('dl');
  if (dl) {
    dl.addEventListener('click', function () {
      try {
        cv.toBlob(function (blob) {
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = D.fileName;
          document.body.appendChild(a);
          a.click();
          setTimeout(function () {
            URL.revokeObjectURL(a.href);
            a.remove();
          }, 1500);
        }, 'image/png');
      } catch (e) {
        alert('当前浏览器不支持直接保存，请长按海报图片保存到相册');
      }
    });
  }
})();
`;

export function renderPosterPage(env, doc) {
  const host = String((env && env.SITE_HOST) || SITE_HOST).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const base = `https://${host}`;
  const identityUrl = `${base}/d/${doc.id}`;
  const lic = licenseOf(doc.license);

  /* 二维码内容用身份页链接：容量在 qr.js 的版本 1–4（≤106 字节）之内，
     超长时优雅回退成不画二维码，海报其余部分照常可用 */
  let mods = null;
  let n = 0;
  try {
    const m = buildMatrix(identityUrl);
    n = m.length;
    mods = m.map((row) => row.map((v) => (v ? 1 : 0)));
  } catch (err) {
    mods = null;
    n = 0;
  }

  const data = {
    id: String(doc.id || ''),
    title: String(doc.title || '未命名资料').slice(0, 90),
    kind: doc.kind === 'exam' ? 'exam' : 'study',
    kindLabel: doc.kind === 'exam' ? '题库' : '学习资料',
    grade: String(doc.grade || ''),
    province: String(doc.province || ''),
    source: String(doc.source || '').slice(0, 60),
    uploader: String(doc.uploaderName || '').slice(0, 20),
    version: Number(doc.version || 1),
    downloads: Number(doc.downloads || 0),
    certCode: String(doc.certCode || ''),
    license: lic ? `授权方式：${lic.label}` : '',
    createdAt: fmtDay(doc.createdAt),
    host: host,
    mods,
    n,
    fileName: `逆流方舟-${String(doc.title || '资料')
      .replace(/[\\/:*?"<>|\s]+/g, '')
      .slice(0, 24)}-海报.png`
  };

  const inner = `
<div class="stage"><canvas id="pm" width="1080" height="1440"></canvas></div>
<p class="tip">
  手机上可<b>长按海报保存到相册</b>，电脑上点右上角「下载海报」。<br>
  海报只包含资料信息与二维码，不含文件本体；扫码进入<b>资料身份页</b>，登录后才能在站内下载。
</p>
<script>window.__POSTER__=${jsonForScript(data)};${DRAW_JS}</script>`;

  return new Response(shell(`分享海报 · ${String(doc.title || '').slice(0, 40)}`, inner), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex'
    }
  });
}

/**
 * /p/:id 的公开入口：与 /d/:id 同口径（公开、noindex）。
 * 返回 null 表示这条路径不归它管，交回主路由。
 */
export async function handlePosterPublic(request, env, url) {
  const p = url.pathname;
  const hit = p.match(PATH_RE);
  if (!hit) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const id = hit[1].toUpperCase();
  /* 与站内一致：走 kvx 读写封装（先 R2 后 KV），避免额外消耗 KV 读 */
  const doc = await kvxGet(env, 'doc:' + id, 'json').catch(() => null);

  if (!doc) return errPage(404, '资料不存在', '该资料可能已下架或被移除，海报也随之失效。');
  if (doc.reviewHold) return errPage(423, '该资料正在核查', '因收到版权相关投诉，本资料的海报暂时停用，核查完成后恢复。');

  return renderPosterPage(env, doc);
}
