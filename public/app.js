/* =========================================================
   代号：逆流-方舟 · 前端应用
   ========================================================= */

const API = '/api';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  token: localStorage.getItem('ark.token') || '',
  identity: null,
  meta: null,
  role: 'platform',
  flash: '',
  allowHome: false,
  lib: {
    kind: '',
    province: '',
    grade: '',
    q: '',
    offset: 0,
    limit: 30,
    total: 0,
    docs: [],
    counts: { all: 0, study: 0, exam: 0 },
    loading: false
  },
  wizard: { step: 1, grade: '', province: '', school: '', password: '' }
};

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------------------------------------------------------- 基础 */

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (state.token) headers.Authorization = `Bearer ${state.token}`;

  let res;
  try {
    res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    return { ok: false, error: '网络异常，请检查连接后重试' };
  }
  try {
    return await res.json();
  } catch {
    return { ok: false, error: `服务器返回异常（HTTP ${res.status}）` };
  }
}

function setStage(html) {
  const home = $('#view-home');
  const stage = $('#view-stage');
  home.hidden = true;
  stage.hidden = false;
  stage.innerHTML = html;
  stampPage();
  window.scrollTo(0, 0);
}

/* ---------------------------------------------------------- 内页 HUD 顶栏 */
/* 每个内页顶部补一条"当前段位"读数条，让资料库 / 控制台 / 拓扑这些
   和首页驾驶舱、登录终端共用同一套视觉语言。纯装饰，不参与任何业务状态。 */
const PAGE_SEC = [
  ['/library/batch', '02.2', 'BATCH INGEST', '批量接入'],
  ['/library/upload', '02.1', 'INGEST', '上传资料'],
  ['/library', '02', 'ARCHIVE', '资料库'],
  ['/dashboard', '03', 'CONSOLE', '控制台'],
  ['/network', '04', 'TOPOLOGY', '节点拓扑'],
  ['/feedback', '05', 'FEEDBACK', '反馈'],
  ['/fingerprints', '06', 'FINGERPRINT', '指纹'],
  ['/privacy', '07', 'POLICY', '隐私'],
  ['/dav', '08', 'MOUNT', '挂载'],
  ['/member-login', '10', 'COOP', '协作台'],
  ['/create', '01', 'ONBOARD', '节点接入']
];

let secClockTimer = null;

function stampPage() {
  clearInterval(secClockTimer);
  secClockTimer = null;

  const pool = ['.page', '.net', '.share-page'];
  let page = null;
  for (const sel of pool) {
    const el = document.querySelector('#view-stage ' + sel);
    if (el) { page = el; break; }
  }
  if (!page || page.querySelector('.sec-bar')) return;

  const path = parsePath();
  let hit = null;
  for (const row of PAGE_SEC) {
    if (path === row[0] || path.startsWith(row[0] + '/')) {
      hit = row;
      break;
    }
  }
  if (!hit) {
    if (path.startsWith('/n/')) hit = ['', '09', 'NODE', '节点'];
    else if (path.startsWith('/join/')) hit = ['', '11', 'JOIN', '加入'];
    else if (path.startsWith('/s/')) hit = ['', '12', 'SHARE', '分享'];
  }
  if (!hit) hit = ['', '00', 'PAGE', '页面'];

  const bar = document.createElement('div');
  bar.className = 'sec-bar';
  bar.innerHTML =
    `<span class="sec-id">SEC.${hit[1]}</span>` +
    `<span class="sec-rule" aria-hidden="true"></span>` +
    `<span class="sec-en">${hit[2]}</span>` +
    `<span class="sec-cn">${hit[3]}</span>` +
    `<span class="sec-clock">--:--:--</span>`;
  page.insertBefore(bar, page.firstChild);

  const clock = bar.querySelector('.sec-clock');
  const tick = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    clock.textContent = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  tick();
  secClockTimer = setInterval(tick, 1000);
}

let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.dataset.show = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.dataset.show = '0'; }, 2800);
}

function clearSession() {
  state.token = '';
  state.identity = null;
  localStorage.removeItem('ark.token');
  // 私信状态跟着会话一起收掉，避免退出后还留着别人的信封
  stopMailPoll();
  closeMailPanel();
  const mb = mailBtn();
  if (mb) mb.hidden = true;
}

/* 记住上次是以什么身份进来的：成员凭证失效时才能把他送回「协作台登入」
   而不是管理员密码页 —— 团队协作者从来没有密码 */
function rememberRole(role) {
  try {
    if (role) localStorage.setItem('ark.role', role);
  } catch {}
}
function lastRole() {
  try {
    return localStorage.getItem('ark.role') || '';
  } catch {
    return '';
  }
}

function setTopbar(text) {
  $('#topbar-status').textContent = text;
}

function fmtDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ---------------------------------------------------------- 路由 */

function parsePath() {
  const raw = location.hash.replace(/^#/, '');
  return raw || '/';
}

// 异步页面的竞态保护：请求返回时若路由已切走，就不再用旧数据覆盖新页面
function routeStill(expected) {
  return parsePath() === expected;
}

async function router() {
  const path = parsePath();

  if (path === '/' || path === '') {
    await renderHome();
    return;
  }
  if (path === '/login') {
    renderLogin();
    return;
  }
  if (path === '/member-login') {
    renderMemberLogin();
    return;
  }
  if (path === '/create') {
    await renderWizardRoute();
    return;
  }
  if (path === '/dashboard') {
    await renderDashboard();
    return;
  }
  if (path === '/library') {
    await renderLibrary();
    return;
  }
  if (path === '/library/upload') {
    await renderUpload();
    return;
  }
  if (path === '/library/batch') {
    await renderBatchUpload();
    return;
  }
  if (path.startsWith('/n/')) {
    await renderNode(decodeURIComponent(path.slice(3)));
    return;
  }
  if (path.startsWith('/join/')) {
    await renderJoinPage(decodeURIComponent(path.slice(6)));
    return;
  }
  if (path.startsWith('/s/')) {
    await renderSharePage(decodeURIComponent(path.slice(3)));
    return;
  }
  if (path === '/network') {
    await renderNetwork();
    return;
  }
  if (path === '/dav') {
    renderDav();
    return;
  }
  if (path === '/feedback') {
    await renderFeedback();
    return;
  }
  if (path === '/fingerprints') {
    await renderFingerprints();
    return;
  }
  if (path === '/privacy') {
    renderPrivacyPage();
    return;
  }
  location.hash = '#/';
}

/* ---------------------------------------------------------- 首页 */

async function renderHome() {
  const home = $('#view-home');

  // 已登入的用户默认不再停留在首页，直接进入仪表盘；
  // 只有用户主动点「返回首页 / 公开首页」时才允许停留（state.allowHome）
  if ((state.identity || state.token) && !state.allowHome) {
    location.hash = '#/dashboard';
    return;
  }

  home.hidden = false;
  $('#view-stage').hidden = true;
  setTopbar(state.identity ? `已登录 · ${state.identity.name}` : '公益 · 非商业 · 共建');
  syncHomePrimary();
  window.scrollTo(0, 0);
  bridgeStart();

  const s = await api('/stats');
  // 期间路由已变化则放弃本次渲染，避免异步返回覆盖新页面
  if (!routeStill('/')) return;
  if (s.ok) {
    $('#stat-nodes').textContent = String(s.nodes).padStart(2, '0');
    $('#stat-schools').textContent = String(s.schools).padStart(2, '0');
    const files = Number(s.files || 0);
    const filesEl = $('#stat-files');
    if (filesEl && files > 0) {
      filesEl.textContent = files >= 1000 ? `${Math.floor(files / 1000)}K+` : files.toLocaleString('en-US');
    }
    startUptime(s.since);
    bridgeTicker();
  }
  if (!home.querySelector('.home-strip').dataset.bound) {
    home.querySelector('.home-strip').dataset.bound = '1';
  }
  /* 公告条单独请求，失败也不影响首页其它数字 */
  loadHomeAnnounce();
}

/* 首页主按钮随登录态切换：未登录=管理员登入，已登录=进入控制台 -------- */

function syncHomePrimary() {
  const btn = $('#home-primary');
  if (!btn) return;
  const signed = !!(state.token && state.identity);
  const label = $('#home-primary-label');
  const glyph = $('#home-primary-glyph');
  btn.setAttribute('href', signed ? '#/dashboard' : '#/login');
  btn.setAttribute('title', signed ? '已登录，直接进入控制台' : '');
  if (label) label.textContent = signed ? '进入控制台' : '管理员登入';
  if (glyph) glyph.textContent = '→';
}

/* 运行时长 ---------------------------------------------------- */

let uptimeTimer = null;

function formatUptime(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (d > 0) return `${d} 天 ${h} 小时 ${m} 分`;
  if (h > 0) return `${h} 小时 ${m} 分 ${sec} 秒`;
  if (m > 0) return `${m} 分 ${sec} 秒`;
  return `${sec} 秒`;
}

function startUptime(since) {
  const el = $('#stat-uptime');
  if (!el) return;
  const start = since ? new Date(since).getTime() : NaN;
  if (Number.isNaN(start)) {
    el.textContent = '—';
    return;
  }
  const tick = () => { el.textContent = formatUptime(Date.now() - start); };
  tick();
  clearInterval(uptimeTimer);
  uptimeTimer = setInterval(tick, 1000);
}

/* ---------------------------------------------------------- 登录 */

function renderLogin() {
  setTopbar('身份验证');

  setStage(`
    <section class="auth" id="auth">
      <div class="auth-veil" aria-hidden="true"><i></i></div>
      <div class="auth-top">
        <span class="auth-ch">AUTH TERMINAL<i>/</i>CH-02 私有认证通道</span>
        <span class="auth-clock" id="auth-clock">--:--:--</span>
      </div>

      <div class="auth-grid">
        <div class="auth-main">
          <div class="auth-steps" id="auth-steps" aria-hidden="true">
            <span class="auth-step" data-step="1"><b>01</b>识别</span>
            <span class="auth-step" data-step="2"><b>02</b>校验</span>
            <span class="auth-step" data-step="3"><b>03</b>授权</span>
          </div>

          <div class="role-switch" role="tablist" aria-label="身份选择">
            <button class="role-tab" role="tab" type="button" data-role="platform" aria-selected="true">网站管理员</button>
            <button class="role-tab" role="tab" type="button" data-role="node" aria-selected="false">节点管理员</button>
            <button class="role-tab" role="tab" type="button" data-role="member" aria-selected="false">团队协作者</button>
          </div>

          <form class="form auth-form" id="login-form" novalidate>
            <div class="field">
              <label class="field-label" for="identifier" id="identifier-label">管理员账号</label>
              <input class="input" id="identifier" name="identifier" autocomplete="username"
                     placeholder="admin" spellcheck="false">
              <span class="field-hint" id="identifier-hint">由部署时配置的网站管理员账号</span>
            </div>

            <div class="field">
              <label class="field-label" for="password">管理员密码</label>
              <input class="input" id="password" name="password" type="password"
                     autocomplete="current-password" placeholder="••••••••">
            </div>

            <p class="form-error" id="login-error" role="alert"></p>

            <div class="wizard-actions">
              <button class="btn btn-solid" type="submit" style="min-width:200px">
                <span id="login-submit-text">登入</span><span class="btn-glyph" aria-hidden="true">→</span>
              </button>
            </div>
          </form>

          <p class="auth-note">
            团队协作者无需注册，凭邀请链接进入；密码仅以哈希形式存储。节点管理员绑定通知邮箱后可自助重置密码，网站管理员密码由你自己维护、无法自助找回。
          </p>

          <p class="auth-note auth-findback" id="findback-row" hidden>
            忘记密码？<button class="auth-link" type="button" id="findback-open">用绑定邮箱自助重置</button>
          </p>
        </div>

        <aside class="auth-scope" aria-label="接入范围">
          <div class="scope-head">
            <span>接入范围</span>
            <em id="auth-role-name">网站管理员</em>
          </div>
          <ul class="scope-list" id="auth-scope-list"></ul>
          <div class="scope-level" id="auth-scope-level" aria-hidden="true">
            <span>授权等级</span>
            <i></i><i></i><i></i>
          </div>
          <p class="scope-note" id="auth-scope-note"></p>
        </aside>
      </div>

      <div class="auth-foot">
        <span>逆流—方舟</span><i></i><span>公益性质资料分发网站</span><i></i><span>身份验证入口</span>
      </div>
    </section>
  `);

  let role = 'platform';
  const tabs = $$('.role-tab');
  const idLabel = $('#identifier-label');
  const idInput = $('#identifier');
  const idHint = $('#identifier-hint');
  const errorBox = $('#login-error');

  const SCOPE = {
    platform: {
      name: '网站管理员',
      rows: [['覆盖节点', '全部'], ['可见资料', '全库'], ['操作权限', '节点创建与全平台运维']],
      level: 3,
      note: '用于查看全平台节点总量、学校覆盖与节点清单，是平台的运维身份。'
    },
    node: {
      name: '节点管理员',
      rows: [['覆盖节点', '仅本校'], ['可见资料', '本校资料'], ['操作权限', '本校节点管理与资料上传']],
      level: 2,
      note: '账号为节点编号（如 ARK-7K3M9Q）或学校全称，仅对本校节点生效。'
    }
  };

  const scopeName = $('#auth-role-name');
  const scopeList = $('#auth-scope-list');
  const scopeNote = $('#auth-scope-note');
  const scopeLevel = $('#auth-scope-level');
  const authSteps = $$('#auth-steps .auth-step');

  const paintScope = (key) => {
    const cfg = SCOPE[key];
    if (!cfg) return;
    if (scopeName) scopeName.textContent = cfg.name;
    if (scopeList) {
      scopeList.innerHTML = cfg.rows
        .map((r) => `<li><span>${r[0]}</span><b>${r[1]}</b></li>`)
        .join('');
    }
    if (scopeNote) scopeNote.textContent = cfg.note;
    if (scopeLevel) {
      $$('#auth-scope-level i').forEach((el, idx) =>
        el.setAttribute('data-on', idx < cfg.level ? '1' : '0')
      );
    }
    if (authSteps && authSteps.length) {
      authSteps.forEach((el) => el.setAttribute('data-on', el.dataset.step === '1' ? '1' : '0'));
    }
  };

  const markStep = (n) => {
    if (!authSteps || !authSteps.length) return;
    const max = Math.min(3, n);
    authSteps.forEach((el) => el.setAttribute('data-on', Number(el.dataset.step) <= max ? '1' : '0'));
  };

  const applyRole = (next) => {
    role = next;
    tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.role === next)));
    if (next === 'platform') {
      idLabel.textContent = '管理员账号';
      idInput.placeholder = 'admin';
      idHint.textContent = '由部署时配置的网站管理员账号';
    } else {
      idLabel.textContent = '节点编号 / 学校全称';
      idInput.placeholder = 'ARK-XXXXXX 或 学校全称';
      idHint.textContent = '节点编号可在创建完成页查看';
    }
    paintScope(next);
    const fbRow = $('#findback-row');
    if (fbRow) fbRow.hidden = next !== 'node';
    showError('');
  };

  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.dataset.show = msg ? '1' : '0';
  };

  /* 团队协作者没有账号密码，表单字段完全不同，所以这一格直接切到独立的登入页 */
  tabs.forEach((t) =>
    t.addEventListener('click', () => {
      if (t.dataset.role === 'member') {
        location.hash = '#/member-login';
        return;
      }
      applyRole(t.dataset.role);
    })
  );

  /* 节点管理员忘记密码：用后台绑定的通知邮箱收验证码自助重置（网站管理员走部署配置，不提供重置） */
  const findbackBtn = $('#findback-open');
  if (findbackBtn) {
    findbackBtn.addEventListener('click', () => openFindbackSheet(idInput.value.trim()));
  }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const identifier = idInput.value.trim();
    const password = $('#password').value;
    if (!identifier || !password) {
      showError('请填写账号与密码');
      return;
    }
    const btn = $('#login-form button[type="submit"]');
    btn.disabled = true;
    $('#login-submit-text').textContent = '验证中…';
    markStep(2);
    showError('');

    const r = await api('/auth/login', { method: 'POST', body: { role, identifier, password } });
    btn.disabled = false;
    $('#login-submit-text').textContent = '登入';

    if (!r.ok) {
      showError(r.error || '登入失败');
      return;
    }
    markStep(3);
    state.token = r.token;
    state.identity = r.identity;
    state.allowHome = false;
    localStorage.setItem('ark.token', r.token);
    afterLoginMail();
    rememberRole((r.identity && r.identity.role) || (state.identity && state.identity.role));
    toast('登入成功');
    // 登入即进入仪表盘（若已在 #/dashboard 则手动触发一次渲染）
    if (parsePath() === '/dashboard') router();
    else location.hash = '#/dashboard';
  });

  applyRole('platform');

  /* 终端时钟：节点被移除后自动停止，避免路由切换堆积定时器 */
  (() => {
    let timer;
    const tick = () => {
      const el = document.getElementById('auth-clock');
      if (!el) return clearInterval(timer);
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      el.textContent = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };
    tick();
    timer = setInterval(tick, 1000);
  })();
}

/* ---------------------------------------------------------- 向导 */

async function renderWizardRoute() {
  if (!state.meta) {
    const r = await api('/meta');
    if (!r.ok) {
      setStage(`<div class="page"><p class="empty">基础数据加载失败，请刷新重试。</p></div>`);
      return;
    }
    state.meta = r;
  }
  setTopbar('创建新节点');
  renderWizard();
}

function renderWizard() {
  const w = state.wizard;
  const steps = ['就读年级', '省份学校', '管理员密码', '确认信息'];

  setStage(`
    <div class="page">
      <a class="back" href="#/">← 返回首页</a>
      <div class="page-head">
        <h1 class="page-title">创建新节点</h1>
        <p class="page-sub">节点是本校资料分发的独立单元。完成四步即可开通，创建完成后你将自动成为该节点的管理员。</p>
      </div>

      <div class="wizard-steps">
        ${steps
          .map((s, i) => {
            const idx = i + 1;
            const st = idx < w.step ? 'done' : idx === w.step ? 'active' : '';
            return `<div class="wstep" data-state="${st}"><span class="wstep-num">0${idx}</span>${s}</div>`;
          })
          .join('')}
      </div>

      <div class="wizard-body" id="wizard-body"></div>
    </div>
  `);

  renderStep();
}

function renderStep() {
  const body = $('#wizard-body');
  if (!body) return;
  const w = state.wizard;

  if (w.step === 1) body.innerHTML = stepGrade(w);
  if (w.step === 2) body.innerHTML = stepSchool(w);
  if (w.step === 3) body.innerHTML = stepPassword(w);
  if (w.step === 4) body.innerHTML = stepConfirm(w);

  bindStep();
  requestAnimationFrame(() => body.scrollIntoView({ block: 'nearest' }));
}

function stepGrade(w) {
  const groups = state.meta.grades
    .map(
      (g) => `
      <div class="grade-group">
        <div class="grade-group-head">${esc(g.group)}</div>
        <div class="grade-grid">
          ${g.items
            .map(
              (v) =>
                `<button type="button" class="choice" data-grade="${esc(v)}" aria-pressed="${w.grade === v}">${esc(v)}</button>`
            )
            .join('')}
        </div>
      </div>`
    )
    .join('');

  return `
    <h2 class="step-title">你现在就读于哪个年级？</h2>
    <p class="step-desc">年级决定该节点的默认资料分区，创建后不可自行更改。</p>
    <div class="grade-groups">${groups}</div>
    <div class="wizard-actions">
      <a class="btn btn-quiet" href="#/">取消</a>
      <button class="btn btn-solid" type="button" id="step-next" ${w.grade ? '' : 'disabled'}>
        下一步<span class="btn-glyph" aria-hidden="true">→</span>
      </button>
    </div>
  `;
}

function stepSchool(w) {
  return `
    <h2 class="step-title">你所在的省份与学校</h2>
    <p class="step-desc">省份与学校将作为节点的公开标识，用于同校同学识别归属。</p>
    <div class="form" style="max-width:580px">
      <div class="field">
        <label class="field-label" for="province">省份 / 地区</label>
        <select class="input" id="province">
          <option value="">请选择</option>
          ${state.meta.provinces
            .map((p) => `<option value="${esc(p)}"${w.province === p ? ' selected' : ''}>${esc(p)}</option>`)
            .join('')}
        </select>
      </div>
      <div class="field">
        <label class="field-label" for="school">学校全称</label>
        <input class="input" id="school" maxlength="60" autocomplete="off" spellcheck="false"
               placeholder="例如：天津市第一中学" value="${esc(w.school)}">
        <span class="field-hint">请填写学校的完整规范名称，便于同校同学检索。</span>
        <div class="suggest" id="suggest"></div>
      </div>
    </div>
    <div class="wizard-actions">
      <button class="btn btn-quiet" type="button" id="step-prev">上一步</button>
      <button class="btn btn-solid" type="button" id="step-next" ${w.province && w.school.trim() ? '' : 'disabled'}>
        下一步<span class="btn-glyph" aria-hidden="true">→</span>
      </button>
    </div>
  `;
}

function stepPassword(w) {
  return `
    <h2 class="step-title">设置节点管理员密码</h2>
    <p class="step-desc">该密码仅用于登入本节点，平台以哈希形式存储，无法找回，请务必牢记。</p>
    <div class="form" style="max-width:580px">
      <div class="field">
        <label class="field-label" for="pw">管理员密码</label>
        <input class="input" id="pw" type="password" autocomplete="new-password" placeholder="至少 8 位" value="${esc(w.password)}">
        <div class="strength" id="strength">
          <span class="strength-bar"></span><span class="strength-bar"></span>
          <span class="strength-bar"></span><span class="strength-bar"></span>
        </div>
        <div class="strength-text" id="strength-text">建议混合字母、数字与符号</div>
      </div>
      <div class="field">
        <label class="field-label" for="pw2">确认密码</label>
        <input class="input" id="pw2" type="password" autocomplete="new-password" placeholder="再次输入">
      </div>
      <p class="form-error" id="pw-error" role="alert"></p>
    </div>
    <div class="wizard-actions">
      <button class="btn btn-quiet" type="button" id="step-prev">上一步</button>
      <button class="btn btn-solid" type="button" id="step-next" disabled>
        下一步<span class="btn-glyph" aria-hidden="true">→</span>
      </button>
    </div>
  `;
}

function stepConfirm(w) {
  return `
    <h2 class="step-title">确认节点信息</h2>
    <p class="step-desc">请核对以下信息，确认后仍需阅读并同意协议方可完成创建。</p>
    <div class="summary">
      <div class="summary-row"><span class="summary-key">就读年级</span><span class="summary-val">${esc(w.grade)}</span></div>
      <div class="summary-row"><span class="summary-key">省份 / 地区</span><span class="summary-val">${esc(w.province)}</span></div>
      <div class="summary-row"><span class="summary-key">学校全称</span><span class="summary-val">${esc(w.school)}</span></div>
      <div class="summary-row"><span class="summary-key">管理员密码</span><span class="summary-val">${'•'.repeat(Math.min(w.password.length, 14))}</span></div>
      <div class="summary-row"><span class="summary-key">节点编号</span><span class="summary-val">创建后由系统分配</span></div>
    </div>
    <div class="notice">
      提交后需完整阅读《隐私协议与免责声明》并勾选同意，方可完成节点创建。节点信息将作为公开标识展示，请勿填写个人身份信息。
    </div>
    <div class="wizard-actions">
      <button class="btn btn-quiet" type="button" id="step-prev">上一步</button>
      <button class="btn btn-solid" type="button" id="to-agreement">
        阅读协议并创建<span class="btn-glyph" aria-hidden="true">→</span>
      </button>
    </div>
  `;
}

function passwordScore(pw) {
  let s = 0;
  if (pw.length >= 8) s++;
  if (pw.length >= 12) s++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) s++;
  if (/\d/.test(pw)) s++;
  if (/[^A-Za-z0-9]/.test(pw)) s++;
  return Math.min(s, 4);
}

function bindStep() {
  const w = state.wizard;
  const next = $('#step-next');
  const prev = $('#step-prev');

  if (prev) {
    prev.addEventListener('click', () => {
      state.wizard.step = Math.max(1, state.wizard.step - 1);
      renderWizard();
    });
  }

  /* 步骤一 */
  if (w.step === 1) {
    $$('.choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        w.grade = btn.dataset.grade;
        $$('.choice').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        if (next) next.disabled = false;
      });
    });
  }

  /* 步骤二 */
  if (w.step === 2) {
    const provinceSel = $('#province');
    const schoolInput = $('#school');
    const suggest = $('#suggest');

    const refreshNext = () => {
      if (next) next.disabled = !(w.province && w.school.trim().length >= 2);
    };

    const loadSuggest = async () => {
      if (!w.province) {
        suggest.innerHTML = '';
        return;
      }
      const r = await api('/schools?province=' + encodeURIComponent(w.province));
      if (!r.ok || !r.schools.length) {
        suggest.innerHTML = '';
        return;
      }
      suggest.innerHTML = r.schools
        .slice(0, 8)
        .map((s) => `<button type="button" class="suggest-item" data-school="${esc(s)}">${esc(s)}</button>`)
        .join('');
      $$('.suggest-item', suggest).forEach((b) => {
        b.addEventListener('click', () => {
          schoolInput.value = b.dataset.school;
          w.school = b.dataset.school;
          refreshNext();
        });
      });
    };

    provinceSel.addEventListener('change', () => {
      w.province = provinceSel.value;
      refreshNext();
      loadSuggest();
    });
    schoolInput.addEventListener('input', () => {
      w.school = schoolInput.value;
      refreshNext();
    });

    if (w.province) loadSuggest();
  }

  /* 步骤三 */
  if (w.step === 3) {
    const pw = $('#pw');
    const pw2 = $('#pw2');
    const bars = $$('#strength .strength-bar');
    const text = $('#strength-text');
    const error = $('#pw-error');

    const showError = (msg) => {
      error.textContent = msg;
      error.dataset.show = msg ? '1' : '0';
    };

    const validate = () => {
      const score = passwordScore(pw.value);
      bars.forEach((b, i) => b.dataset.on = String(i < score));
      const labels = ['过短', '较弱', '一般', '较强', '很强'];
      text.textContent = pw.value ? `强度：${labels[score]}` : '建议混合字母、数字与符号';

      let ok = true;
      if (pw.value.length < 8) { ok = false; showError(pw.value ? '密码至少 8 位' : ''); }
      else if (pw2.value && pw.value !== pw2.value) { ok = false; showError('两次输入的密码不一致'); }
      else showError('');
      if (!pw2.value || pw.value !== pw2.value) ok = false;

      if (next) next.disabled = !ok;
    };

    pw.addEventListener('input', () => { w.password = pw.value; validate(); });
    pw2.addEventListener('input', validate);
    validate();
  }

  /* 步骤四 */
  if (w.step === 4) {
    $('#to-agreement').addEventListener('click', openAgreement);
  }

  if (next) {
    next.addEventListener('click', () => {
      if (next.disabled) return;
      state.wizard.step = Math.min(4, state.wizard.step + 1);
      renderWizard();
    });
  }
}

/* ---------------------------------------------------------- 协议弹层 */

function openAgreement() {
  const overlay = $('#agreement');
  const body = $('#agreement-body');
  const check = $('#agree-check');
  const submit = $('#agree-submit');
  const hint = $('#agreement-hint');
  const label = $('#agree-label');
  const cancel = $('#agree-cancel');

  overlay.hidden = false;
  document.body.style.overflow = 'hidden';

  check.checked = false;
  check.disabled = true;
  submit.disabled = true;
  label.dataset.locked = '1';
  hint.dataset.ready = '0';
  hint.textContent = '请向下滚动阅读完整内容';
  body.scrollTop = 0;

  let unlocked = false;

  const nearBottom = () => {
    const max = body.scrollHeight - body.clientHeight;
    if (max <= 8) return true; /* 内容不足一屏，视为已读完 */
    return body.scrollTop >= max - 12;
  };

  const unlock = () => {
    if (unlocked || overlay.hidden) return;
    unlocked = true;
    check.disabled = false;
    label.dataset.locked = '0';
    hint.dataset.ready = '1';
    hint.textContent = '已阅读至末尾，请勾选同意';
  };

  const onScroll = () => {
    if (nearBottom()) unlock();
  };

  body.addEventListener('scroll', onScroll, { passive: true });

  /* 等布局稳定后再判断内容是否不足一屏，避免打开瞬间误判为已读完 */
  const probe = setTimeout(() => {
    if (nearBottom()) unlock();
  }, 400);

  const close = () => {
    overlay.hidden = true;
    document.body.style.overflow = '';
    clearTimeout(probe);
    body.removeEventListener('scroll', onScroll);
    check.onchange = null;
    submit.onclick = null;
    cancel.onclick = null;
  };

  check.onchange = () => { submit.disabled = !check.checked; };
  cancel.onclick = () => {
    close();
    toast('已取消创建');
  };

  submit.onclick = async () => {
    if (!unlocked || !check.checked) return;
    submit.disabled = true;
    const original = submit.textContent;
    submit.textContent = '创建中…';

    const w = state.wizard;
    const r = await api('/nodes', {
      method: 'POST',
      body: { grade: w.grade, province: w.province, school: w.school.trim(), password: w.password, agreed: true }
    });

    submit.textContent = original;

    if (!r.ok) {
      submit.disabled = false;
      toast(r.error || '创建失败，请重试');
      return;
    }

    state.token = r.token;
    state.identity = { role: 'node', name: r.node.school };
    state.allowHome = false;
    localStorage.setItem('ark.token', r.token);
    afterLoginMail();
    rememberRole((r.identity && r.identity.role) || (state.identity && state.identity.role));
    state.wizard = { step: 1, grade: '', province: '', school: '', password: '' };
    state.flash = 'created';
    close();
    toast(
      r.pending
        ? `节点 ${r.node.id} 已提交，等待网站管理员认证`
        : `节点 ${r.node.id} 创建完成，已为你登入节点后台`
    );
    // 创建即登录，直接进入仪表盘，不停留在首页或公开页
    location.hash = '#/dashboard';
  };
}

/* ---------------------------------------------------------- 节点页 */

async function renderNode(id) {
  setTopbar('节点信息');
  const r = await api('/nodes/' + encodeURIComponent(id));

  if (!r.ok) {
    setStage(`
      <div class="page">
        <a class="back" href="#/">← 返回首页</a>
        <h1 class="page-title">节点不存在</h1>
        <p class="page-sub">该节点可能已被删除，或编号输入有误。</p>
      </div>
    `);
    return;
  }

  const n = r.node;
  const created = state.flash === 'created';
  state.flash = '';

  setStage(`
    <div class="page">
      <a class="back" href="#/">← 返回首页</a>
      <div class="page-head">
        <h1 class="page-title">${esc(n.school)}</h1>
        <p class="page-sub">${esc(n.province)} · ${esc(n.grade)} · 节点运行中</p>
      </div>

      ${created ? `<p class="notice">节点已创建完成，你已成为该节点的管理员。请妥善保管密码，并为节点配置资料库。</p>` : ''}

      <div class="node-ticket">
        <div class="aside-title">节点编号</div>
        <div class="ticket-id">${esc(n.id)}</div>
        <div class="ticket-meta">
          <span>就读年级：${esc(n.grade)}</span>
          <span>省份 / 地区：${esc(n.province)}</span>
          <span>创建时间：${esc(fmtDate(n.createdAt))}</span>
          <span>状态：运行中</span>
        </div>
      </div>

      <div class="wizard-actions">
        <a class="btn btn-solid" href="#/dashboard">进入节点后台<span class="btn-glyph" aria-hidden="true">→</span></a>
        <button class="btn btn-quiet" type="button" id="copy-id">复制节点编号</button>
      </div>

      <div class="page-head" style="margin-top:clamp(40px,7vh,72px)">
        <h2 class="page-title" style="font-size:clamp(1.4rem,2.6vw,1.9rem)">资料库</h2>
        <p class="page-sub">本节点尚未上传任何资料。资料上传、目录管理与权限分配将在下一阶段开放。</p>
      </div>
      <div class="empty">暂无资料 · 等待管理员上传</div>
    </div>
  `);

  $('#copy-id').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(n.id);
      toast('节点编号已复制');
    } catch {
      toast('复制失败，请手动选择');
    }
  });
}

/* ---------------------------------------------------------- 资料库 */

const LIB_KIND_LABEL = { study: '学习资料', exam: '题库' };
const MAX_UPLOAD_MB = 60;

function fmtSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function gradeOptionsHtml() {
  const groups = (state.meta && state.meta.grades) || [];
  const inner = groups
    .map(
      (g) =>
        `<optgroup label="${esc(g.group)}">${g.items
          .map((i) => `<option value="${esc(i)}">${esc(i)}</option>`)
          .join('')}</optgroup>`
    )
    .join('');
  return `<option value="">全部年级</option><option value="通用">通用</option>${inner}`;
}

function provinceOptionsHtml(allLabel = '全部地区') {
  const list = (state.meta && state.meta.provinces) || [];
  return `<option value="">${esc(allLabel)}</option><option value="全国">全国</option>${list
    .map((p) => `<option value="${esc(p)}">${esc(p)}</option>`)
    .join('')}`;
}

function libQuery(lib) {
  const p = new URLSearchParams();
  if (lib.kind) p.set('kind', lib.kind);
  if (lib.province) p.set('province', lib.province);
  if (lib.grade) p.set('grade', lib.grade);
  if (lib.q) p.set('q', lib.q);
  p.set('limit', String(lib.limit));
  p.set('offset', String(lib.offset));
  return p.toString();
}

/* 网站管理员可撤下任意资料；节点管理员仅能撤下本节点资料（由接口校验） */
function canRemoveAny() {
  return !!(state.identity && state.identity.role === 'platform');
}

/* 团队协作者：只查阅、只下载、只上传。撤下、分享、转载授权审批、举报与侵权处理一律不给。 */
function isMember() {
  return !!(state.identity && state.identity.role === 'member');
}

function canManageNode() {
  return !!(state.identity && (state.identity.role === 'node' || state.identity.role === 'platform'));
}

function docCard(d) {
  const ver = Number(d.version || 1);
  const lic = licenseMeta(d.license);
  const member = isMember();
  /* 本人上传：管理员看 mine（整节点维度），协作者看 mineUpload（具体到人） */
  const myUpload = !!(d.mineUpload || d.mine);
  const canReplace = myUpload || canRemoveAny();
  const canShare = !member && (d.mine || canRemoveAny());
  const canRemove = !member && (d.mine || canRemoveAny());
  const tags = [
    `<span class="tag tag-${esc(d.kind)}">${esc(d.kindLabel)}</span>`,
    `<span class="tag tag-soft">${esc(d.grade)}</span>`,
    `<span class="tag tag-soft">${esc(d.province)}</span>`
  ];
  /* 原创 / 已获授权 / CC / 仅内部教学：一眼看清能不能往外传 */
  if (lic.badge) tags.push(`<span class="tag tag-lic">${esc(lic.badge)}</span>`);
  if (myUpload) tags.push('<span class="tag tag-mine">我上传的</span>');
  if (ver > 1) tags.push(`<span class="tag tag-ver">第 ${ver} 版</span>`);
  if (d.reviewHold) tags.push('<span class="tag doc-flag">版权核查中</span>');

  const copies = Number(d.copies || 0);
  const reports = Number(d.reportCount || 0);
  const issues = Number(d.issueCount || 0);
  if (copies > 0) tags.push(`<span class="tag tag-soft doc-copies">${copies + 1} 个节点在传</span>`);
  if (reports > 0) tags.push(`<span class="tag doc-flag">被举报 ${reports}</span>`);
  if (issues > 0) tags.push(`<span class="tag doc-flag">${issues} 条待更正</span>`);

  const attrs = `data-id="${esc(d.id)}" data-title="${esc(d.title)}" data-source="${esc(d.source)}"`;

  return `
    <article class="doc" data-id="${esc(d.id)}">
      <div class="doc-main">
        <div class="doc-tags">${tags.join('')}</div>
        <h3 class="doc-title">${esc(withFp(d.title, d))}</h3>
        <p class="doc-source">资料来源于 <b>${esc(withFp(d.source, d))}</b></p>
        ${d.note ? `<p class="doc-note">${esc(d.note)}</p>` : ''}
        <p class="doc-credit">
          <span>整理者 <b>${esc(d.uploaderName)}</b></span>
          <span class="doc-lic-text">${esc(lic.label)}</span>
          ${d.certCode ? `<span>存证编号 <b>${esc(d.certCode)}</b></span>` : ''}
          <a class="doc-link" href="/d/${esc(d.id)}" target="_blank" rel="noopener">资料身份页</a>
          ${d.certCode ? `<a class="doc-link" href="/v/${esc(d.certCode)}" target="_blank" rel="noopener">核验存证</a>` : ''}
        </p>
        <p class="doc-meta">${esc(d.fileName)} · ${fmtSize(d.size)} · 上传于 ${esc(fmtDate(d.createdAt))} · 已下载 ${Number(d.downloads || 0)} 次</p>
      </div>
      <div class="doc-actions">
        <button class="btn btn-solid doc-dl" type="button" data-id="${esc(d.id)}">
          <span>下载</span><span class="btn-glyph" aria-hidden="true">↓</span>
        </button>
        <a class="btn btn-quiet" href="/p/${esc(d.id)}" target="_blank" rel="noopener">分享海报</a>
        ${
          ver > 1
            ? `<button class="btn btn-quiet doc-versions" type="button" data-id="${esc(d.id)}" data-title="${esc(d.title)}">版本记录 ${ver}</button>`
            : ''
        }
        ${
          canReplace
            ? `<button class="btn btn-quiet doc-replace" type="button" data-id="${esc(d.id)}" data-title="${esc(d.title)}">上传新版</button>`
            : ''
        }
        ${
          canShare
            ? `<button class="btn btn-quiet doc-share" type="button" ${attrs}>分享链接</button>`
            : ''
        }
        ${
          member
            ? ''
            : `<button class="btn btn-quiet doc-lic-req" type="button" ${attrs}>申请转载授权</button>`
        }
        ${
          myUpload
            ? ''
            : `<button class="btn btn-quiet doc-issue" type="button" ${attrs}>有误上报</button>
               <button class="btn btn-quiet doc-report" type="button" ${attrs}>举报</button>`
        }
        ${
          canRemove
            ? `<button class="btn btn-quiet doc-del" type="button" data-id="${esc(d.id)}" data-title="${esc(d.title)}">撤下</button>`
            : ''
        }
      </div>
    </article>`;
}

/* 通用操作面板 ------------------------------------------------ */

function bindSheet() {
  const sheet = $('#sheet');
  if (!sheet || sheet.dataset.bound) return;
  sheet.dataset.bound = '1';
  $('#sheet-close').addEventListener('click', closeSheet);
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !sheet.hidden) closeSheet();
  });
  $('#sheet-foot').addEventListener('click', (e) => {
    if (e.target.closest('#sheet-cancel')) closeSheet();
  });
}

function openSheet({ title, body, foot, onMount }) {
  const sheet = $('#sheet');
  if (!sheet) return;
  bindSheet();
  $('#sheet-title').textContent = title;
  $('#sheet-body').innerHTML = body;
  $('#sheet-foot').innerHTML =
    foot === null ? '' : foot || '<button class="btn btn-quiet" type="button" id="sheet-cancel">关闭</button>';
  sheet.hidden = false;
  document.body.style.overflow = 'hidden';
  if (onMount) onMount();
}

function closeSheet() {
  const sheet = $('#sheet');
  if (!sheet) return;
  sheet.hidden = true;
  document.body.style.overflow = '';
}

/* ---------------------------------------------------------- 自愿捐赠 */

const DONATE_SEEN_KEY = 'ark.donate.seen.v1';
let donateBound = false;

function openDonate() {
  bindDonate();
  const box = $('#donate');
  if (!box) return;
  box.hidden = false;
  document.body.style.overflow = 'hidden';
  const ok = box.querySelector('#donate-ok');
  if (ok) {
    try {
      ok.focus({ preventScroll: true });
    } catch {
      ok.focus();
    }
  }
}

function closeDonate() {
  const box = $('#donate');
  if (!box) return;
  box.hidden = true;
  document.body.style.overflow = '';
}

function bindDonate() {
  if (donateBound) return;
  const box = $('#donate');
  if (!box) return;
  donateBound = true;

  const btn = $('#donate-btn');
  if (btn) btn.addEventListener('click', openDonate);

  // 不强制：点遮罩、右上角、Esc 都能关，不阻断任何操作
  box.addEventListener('click', (e) => {
    if (e.target === box) closeDonate();
  });
  const x = box.querySelector('#donate-close');
  if (x) x.addEventListener('click', closeDonate);
  const ok = box.querySelector('#donate-ok');
  if (ok) ok.addEventListener('click', closeDonate);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !box.hidden) closeDonate();
  });
}

function donateAutoSeen() {
  try {
    return localStorage.getItem(DONATE_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markDonateAutoSeen() {
  try {
    localStorage.setItem(DONATE_SEEN_KEY, '1');
  } catch {
    /* 隐私模式下存不了，就每次访问各弹一次，不影响使用 */
  }
}

// 首次访问自动出现一次；遇上强制公告 / 强制私信门禁时排队等它关掉再弹，最多等 90 秒
function maybeAutoDonate(tries = 0) {
  if (donateAutoSeen()) return;
  bindDonate();
  if (document.getElementById('ann-gate') || document.getElementById('dm-gate')) {
    if (tries < 90) setTimeout(() => maybeAutoDonate(tries + 1), 1000);
    return;
  }
  markDonateAutoSeen();
  openDonate();
}

function uploadHintHtml() {
  const ext = metaList('uploadExtAllow', []);
  const extText = ext.length ? ext.map((x) => String(x).toUpperCase()).join(' / ') : 'PDF / Word / 图片 / 压缩包';
  const quota = (state.meta && state.meta.uploadQuota) || {};
  const isPlatform = !!(state.identity && state.identity.role === 'platform');
  const limit = isPlatform ? quota.platform : quota.node;
  const quotaText = isPlatform
    ? '，网站管理员账号不限上传数量'
    : limit
    ? `，每个账号每日最多上传 ${limit} 份`
    : '';
  return `支持 ${extText}，单个文件不超过 ${MAX_UPLOAD_MB}MB${quotaText}；相同内容的文件会自动归并去重。`;
}

function ticketBadge(status) {
  const map = {
    pending: '待核查',
    reviewing: '核查中',
    resolved: '已处理',
    dismissed: '不予处理',
    open: '待处理',
    fixed: '已修正',
    rejected: '无需处理'
  };
  const cls =
    status === 'resolved' || status === 'fixed'
      ? 'badge badge-verified'
      : status === 'dismissed' || status === 'rejected'
      ? 'badge badge-rejected'
      : status === 'pending' || status === 'open'
      ? 'badge badge-pending'
      : 'badge';
  return `<span class="${cls}">${esc(map[status] || status)}</span>`;
}

function nodeBadge(node) {
  const st = node.status || 'verified';
  const label = node.statusLabel || { pending: '待认证', verified: '已认证', rejected: '已驳回' }[st] || '已认证';
  const cls =
    st === 'verified' ? 'badge badge-verified' : st === 'rejected' ? 'badge badge-rejected' : 'badge badge-pending';
  return `<span class="${cls}">${esc(label)}</span>`;
}

function metaList(key, fallback) {
  const v = state.meta && state.meta[key];
  return Array.isArray(v) && v.length ? v : fallback;
}

/* 限时只读链接 ------------------------------------------------ */

function shareHoursLabel(h) {
  if (h === 168) return '7 天';
  if (h === 72) return '3 天';
  if (h === 24) return '1 天';
  return `${h} 小时`;
}

function openShareSheet(doc) {
  const hoursList = metaList('shareHours', [1, 6, 24, 72, 168]);
  const maxDl = Number((state.meta && state.meta.shareMaxDownloads) || 200);
  let hours = 24;

  const body = `
    <p class="sheet-hint">访客无需登录即可通过该链接下载，链接到期或用尽次数后自动失效，可随时撤销。</p>
    <div class="sheet-field">
      <span class="sheet-label">有效期</span>
      <div class="opt-list" id="sh-hours">
        ${hoursList
          .map(
            (h) =>
              `<button class="opt${h === hours ? ' is-on' : ''}" type="button" data-h="${h}">${shareHoursLabel(h)}</button>`
          )
          .join('')}
      </div>
    </div>
    <div class="sheet-field">
      <span class="sheet-label">可下载次数</span>
      <input class="input" id="sh-max" type="number" min="1" max="${maxDl}" value="10">
      <span class="sheet-hint">上限 ${maxDl} 次</span>
    </div>
    <div class="sheet-field">
      <span class="sheet-label">链接强度</span>
      <label class="sheet-check"><input type="checkbox" id="sh-one"> 一次性链接（下载 1 次后立即失效）</label>
      <label class="sheet-check"><input type="checkbox" id="sh-bind"> 绑定首个访问者（换网络或换人即失效）</label>
      <span class="sheet-hint">默认只做限时次数限制；勾选后链接更难被二次转发扩散。</span>
    </div>
    <div id="sh-result"></div>
    <div class="sheet-field">
      <span class="sheet-label">已有链接</span>
      <div id="sh-list"><div class="empty">正在读取…</div></div>
    </div>`;

  openSheet({
    title: `限时只读链接 · ${doc.title}`,
    body,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">关闭</button>
           <button class="btn btn-solid" type="button" id="sh-create">生成链接</button>`,
    onMount: () => {
      $$('#sh-hours .opt').forEach((b) => {
        b.addEventListener('click', () => {
          hours = Number(b.dataset.h);
          $$('#sh-hours .opt').forEach((x) => x.classList.toggle('is-on', x === b));
        });
      });

      const renderShares = (rows) => {
        const box = $('#sh-list');
        if (!box) return;
        if (!rows.length) {
          box.innerHTML = '<div class="empty">还没有创建过链接</div>';
          return;
        }
        box.innerHTML = rows
          .map(
            (r) => `
          <div class="share-row" data-token="${esc(r.token)}">
            <div class="share-meta">
              <b>${esc(shareHoursLabel(r.hours))}</b> · 剩余 ${Number(r.left)}/${Number(r.maxDownloads)} 次 ·
              ${r.active ? '有效' : r.expired ? '已过期' : '次数用尽'} · ${esc(fmtDate(r.createdAt))}${
              r.oneTime ? ' · 一次性' : ''
            }${r.bindFirst ? ' · 绑定首位访问者' : ''}
            </div>
            <div class="share-url mono">${esc(`${location.origin}/#/s/${r.token}`)}</div>
            <div class="share-acts">
              <button class="btn btn-quiet sh-copy" type="button" data-url="${esc(`${location.origin}/#/s/${r.token}`)}">复制</button>
              <button class="btn btn-quiet sh-revoke" type="button" data-token="${esc(r.token)}">撤销</button>
            </div>
          </div>`
          )
          .join('');
      };

      const loadShares = async () => {
        const r = await api(`/library/${encodeURIComponent(doc.id)}/shares`);
        renderShares(r.ok ? r.shares || [] : []);
      };

      loadShares();

      $('#sh-list').addEventListener('click', async (e) => {
        const copy = e.target.closest('.sh-copy');
        if (copy) {
          copyText(copy.dataset.url);
          return;
        }
        const rev = e.target.closest('.sh-revoke');
        if (rev) {
          if (!window.confirm('确认撤销该链接？撤销后访客将无法再通过它下载。')) return;
          const r = await api(`/share/${encodeURIComponent(rev.dataset.token)}`, { method: 'DELETE' });
          toast(r.ok ? '链接已撤销' : r.error || '撤销失败');
          if (r.ok) loadShares();
        }
      });

      $('#sh-create').addEventListener('click', async () => {
        const btn = $('#sh-create');
        const oneEl = $('#sh-one');
        const bindEl = $('#sh-bind');
        const oneTime = !!(oneEl && oneEl.checked);
        const bindFirst = !!(bindEl && bindEl.checked);
        const max = oneTime ? 1 : Math.min(Math.max(Number($('#sh-max').value) || 10, 1), maxDl);
        btn.disabled = true;
        const r = await api(`/library/${encodeURIComponent(doc.id)}/share`, {
          method: 'POST',
          body: { hours, maxDownloads: max, oneTime, bindFirst }
        });
        btn.disabled = false;
        if (!r.ok) {
          toast(r.error || '生成失败，请稍后重试');
          return;
        }
        $('#sh-result').innerHTML = `
          <div class="share-row is-new">
            <div class="share-meta">新链接已生成，${esc(shareHoursLabel(r.share.hours))}内有效，可下载 ${Number(
          r.share.maxDownloads
        )} 次${oneTime ? ' · 一次性' : ''}${bindFirst ? ' · 绑定首位访问者' : ''}</div>
            <div class="share-url mono">${esc(r.url)}</div>
            <div class="share-acts">
              <button class="btn btn-solid sh-copy" type="button" data-url="${esc(r.url)}">复制链接</button>
            </div>
          </div>`;
        toast('链接已生成');
        loadShares();
      });
    }
  });
}

// 复制文本：优先 Clipboard API，失败退回 execCommand；返回是否成功。
// 注意本文件以 type="module" 加载，顶层重复声明会整体解析失败，全站路由随之失效。
async function copyText(text) {
  let ok = false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch {
      ok = false;
    }
  }
  if (ok) toast('已复制到剪贴板');
  return ok;
}

/* 转载授权申请 ---------------------------------------------- */

function openLicenseRequestSheet(doc) {
  const types = metaList('licenseRequestTypes', [
    { id: 'repost', label: '转载到其他渠道' },
    { id: 'adapt', label: '改编或二次整理' },
    { id: 'commercial', label: '商业用途' },
    { id: 'other', label: '其他用途' }
  ]);

  const body = `
    <p class="sheet-hint">本站资料默认只允许内部教学参考。需要转载、改编或商业使用，请在此提交申请；上传者或管理员通过后会签发带许可编号的授权凭证，溯源水印会带上该编号，站外也能查证。</p>
    <div class="sheet-field">
      <span class="sheet-label">授权用途</span>
      <div class="opt-list" id="lr-type">
        ${types
          .map(
            (t, i) =>
              `<button class="opt${i === 0 ? ' is-on' : ''}" type="button" data-v="${esc(t.id)}">${esc(t.label)}</button>`
          )
          .join('')}
      </div>
    </div>
    <div class="sheet-field">
      <span class="sheet-label">被授权方名称</span>
      <input class="input" id="lr-org" maxlength="60" placeholder="学校 / 机构 / 个人名称（2–60 字）">
    </div>
    <div class="sheet-field">
      <span class="sheet-label">联系方式</span>
      <input class="input" id="lr-contact" maxlength="80" placeholder="手机号 / 邮箱 / 微信（3–80 字）">
    </div>
    <div class="sheet-field">
      <span class="sheet-label">使用范围与方式</span>
      <textarea class="input" id="lr-purpose" rows="4" maxlength="300" placeholder="说明用途、渠道、是否会二次传播（至少 10 字）"></textarea>
    </div>
    <div id="lr-result"></div>
    <div class="sheet-field">
      <span class="sheet-label">我的申请</span>
      <div id="lr-list"><div class="empty">正在读取…</div></div>
    </div>`;

  openSheet({
    title: `申请转载授权 · ${doc.title}`,
    body,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">关闭</button>
           <button class="btn btn-solid" type="button" id="lr-submit">提交申请</button>`,
    onMount: () => {
      let type = (types[0] && types[0].id) || 'repost';
      $$('#lr-type .opt').forEach((b) => {
        b.addEventListener('click', () => {
          type = b.dataset.v;
          $$('#lr-type .opt').forEach((x) => x.classList.toggle('is-on', x === b));
        });
      });

      const renderMine = (rows) => {
        const box = $('#lr-list');
        if (!box) return;
        const mine = rows.filter((r) => r.docId === doc.id);
        if (!mine.length) {
          box.innerHTML = '<div class="empty">还没有提交过申请</div>';
          return;
        }
        box.innerHTML = mine
          .map(
            (r) => `
          <div class="share-row">
            <div class="share-meta">
              ${esc(r.typeLabel)} · ${ticketBadge(r.status === 'approved' ? 'resolved' : r.status === 'rejected' ? 'rejected' : 'pending')}
              ${r.grantNo ? `许可编号 <b>${esc(r.grantNo)}</b>` : ''} · ${esc(fmtDate(r.createdAt))}
            </div>
            ${r.note ? `<div class="share-note">${esc(r.note)}</div>` : ''}
            ${
              r.grantNo
                ? `<div class="share-acts"><a class="btn btn-quiet" href="/v/${esc(r.grantNo)}" target="_blank" rel="noopener">查看授权凭证</a></div>`
                : ''
            }
          </div>`
          )
          .join('');
      };

      const loadMine = async () => {
        const r = await api('/license-requests?mode=mine');
        renderMine(r.ok ? r.rows || [] : []);
      };

      loadMine();

      $('#lr-submit').addEventListener('click', async () => {
        const btn = $('#lr-submit');
        const org = ($('#lr-org').value || '').trim();
        const contact = ($('#lr-contact').value || '').trim();
        const purpose = ($('#lr-purpose').value || '').trim();
        if (org.length < 2) return toast('请填写被授权方名称');
        if (contact.length < 3) return toast('请填写联系方式');
        if (purpose.length < 10) return toast('请说明使用范围与方式（至少 10 字）');
        btn.disabled = true;
        const r = await api('/license-requests', {
          method: 'POST',
          body: { docId: doc.id, type, org, contact, purpose }
        });
        btn.disabled = false;
        if (!r.ok) {
          toast(r.error || '提交失败，请稍后重试');
          return;
        }
        $('#lr-result').innerHTML = `
          <div class="share-row is-new">
            <div class="share-meta">申请已提交，等待资料整理者或网站管理员处理，结果可在下方“我的申请”查看。</div>
          </div>`;
        toast(r.msg || '申请已提交');
        loadMine();
      });
    }
  });
}

/* 资源举报 ------------------------------------------------ */

function optListHtml(items, name) {
  return `<div class="opt-list" id="${name}">${items
    .map((t, i) => `<button class="opt${i === 0 ? ' is-on' : ''}" type="button" data-v="${esc(t)}">${esc(t)}</button>`)
    .join('')}</div>`;
}

function bindOptList(sel) {
  let value = '';
  const first = $(`${sel} .opt`);
  if (first) value = first.dataset.v;
  $$(`${sel} .opt`).forEach((b) => {
    b.addEventListener('click', () => {
      value = b.dataset.v;
      $$(`${sel} .opt`).forEach((x) => x.classList.toggle('is-on', x === b));
    });
  });
  return { get: () => value };
}

/* 上传页红色警示 ---------------------------------------------- */

function upAlertHtml() {
  return `<div class="up-alert" role="alert">
        <i class="up-alert-mark" aria-hidden="true">!</i>
        <p class="up-alert-text"><b>请您清晰注明资料 / 试题出处，以免发生纠纷。</b>出处不明、来源无法核实的资料请勿上传；上传即视为你已确认拥有传播权或已获得权利人授权。</p>
        <button class="up-alert-act" type="button" id="up-complaint">侵权投诉</button>
      </div>`;
}

/* 侵权投诉 ---------------------------------------------------- */

function openComplaintSheet(presetDoc) {
  const types = metaList('complaintTypes', [
    '侵犯著作权 / 版权',
    '未经授权转载或传播',
    '试题、试卷版权争议',
    '署名权或出处标注问题',
    '其他侵权情形'
  ]);
  const doc = presetDoc || null;

  openSheet({
    title: '侵权投诉',
    body: `
      <p class="sheet-hint">投诉会同时送达网站管理员${doc ? '与该资料的上传者' : '与相关上传者'}。核实后会删除或屏蔽侵权内容，并通过你留下的联系方式回执处理结果。</p>
      <div class="sheet-field">
        <span class="sheet-label">投诉类型</span>
        ${optListHtml(types, 'cp-types')}
      </div>
      <div class="sheet-field">
        <label class="sheet-label" for="cp-doc">资料编号或链接（便于定位）</label>
        <input class="input" id="cp-doc" maxlength="120" spellcheck="false" placeholder="如 DHXA9SDHY3S，或资料的完整链接" value="${esc(doc ? doc.id : '')}">
      </div>
      <div class="sheet-field">
        <label class="sheet-label" for="cp-work">被侵权作品名称（选填）</label>
        <input class="input" id="cp-work" maxlength="120" spellcheck="false" placeholder="如：《××同步练习》××出版社 2024 版">
      </div>
      <div class="sheet-field">
        <label class="sheet-label" for="cp-detail">投诉说明</label>
        <textarea class="input up-textarea" id="cp-detail" rows="4" maxlength="500" placeholder="请说明侵权事实、权利归属，以及你希望的处理方式（5–500 字）"></textarea>
      </div>
      <div class="sheet-field">
        <label class="sheet-label" for="cp-contact">联系方式（必填）</label>
        <input class="input" id="cp-contact" maxlength="80" spellcheck="false" placeholder="邮箱或手机号，仅用于回执处理结果">
      </div>
      <p class="form-error" id="cp-error" role="alert"></p>`,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">取消</button>
           <button class="btn btn-solid" type="button" id="cp-submit">提交投诉</button>`,
    onMount: () => {
      const pick = bindOptList('#cp-types');
      $('#cp-submit').addEventListener('click', async () => {
        const errBox = $('#cp-error');
        const showErr = (m) => {
          errBox.textContent = m;
          errBox.dataset.show = m ? '1' : '0';
        };
        showErr('');

        const type = pick.get();
        const docRef = $('#cp-doc').value.trim();
        const workName = $('#cp-work').value.trim();
        const detail = $('#cp-detail').value.trim();
        const contact = $('#cp-contact').value.trim();

        if (!type) return showErr('请选择投诉类型');
        if (!docRef && !workName) return showErr('请填写资料编号或链接');
        if (detail.length < 5) return showErr('请说明侵权情况（至少 5 个字）');
        if (detail.length > 500) return showErr('投诉说明请控制在 500 字以内');
        if (contact.length < 3) return showErr('请填写可用的联系方式');

        const btn = $('#cp-submit');
        btn.disabled = true;
        const r = await api('/complaints', {
          method: 'POST',
          body: { docRef, workName, type, detail, contact }
        });
        btn.disabled = false;
        if (!r.ok) {
          showErr(r.error || '提交失败，请稍后重试');
          return;
        }
        closeSheet();
        if (r.held) {
          toast('投诉已受理，该资料的下载已临时暂停，等待上传者或管理员核查');
        } else {
          toast(r.routed === 'admin+uploader' ? '投诉已送达网站管理员与上传者' : '投诉已进入网站管理员核查队列');
        }
      });
    }
  });
}

function openReportSheet(doc) {
  const reasons = metaList('reportReasons', ['侵权或版权问题', '违规或不当内容', '重复上传', '含个人隐私信息', '其他问题']);
  openSheet({
    title: `举报资料 · ${doc.title}`,
    body: `
      <p class="sheet-hint">举报将进入网站管理员核查队列，处理进度可在「反馈中心」跟进。</p>
      <div class="sheet-field">
        <span class="sheet-label">举报原因</span>
        ${optListHtml(reasons, 'rp-reasons')}
      </div>
      <div class="sheet-field">
        <span class="sheet-label">补充说明（选填）</span>
        <textarea class="input up-textarea" id="rp-detail" rows="3" maxlength="300" placeholder="说明具体情况，便于核查"></textarea>
      </div>
      <p class="form-error" id="rp-error" role="alert"></p>`,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">取消</button>
           <button class="btn btn-solid" type="button" id="rp-submit">提交举报</button>`,
    onMount: () => {
      const pick = bindOptList('#rp-reasons');
      $('#rp-submit').addEventListener('click', async () => {
        const errBox = $('#rp-error');
        const showErr = (m) => {
          errBox.textContent = m;
          errBox.dataset.show = m ? '1' : '0';
        };
        showErr('');
        const detail = $('#rp-detail').value.trim();
        if (!pick.get()) return showErr('请选择举报原因');
        if (detail.length > 300) return showErr('补充说明请控制在 300 字以内');

        const btn = $('#rp-submit');
        btn.disabled = true;
        const r = await api(`/library/${encodeURIComponent(doc.id)}/report`, {
          method: 'POST',
          body: { reason: pick.get(), detail }
        });
        btn.disabled = false;
        if (!r.ok) {
          showErr(r.error || '提交失败，请稍后重试');
          return;
        }
        closeSheet();
        toast('举报已提交，可在反馈中心跟进进度');
        const item = state.lib.docs.find((x) => x.id === doc.id);
        if (item) item.reportCount = Number(item.reportCount || 0) + 1;
        if ($('#lib-list')) renderLibList();
      });
    }
  });
}

/* 资源有误上报 ------------------------------------------------ */

function openIssueSheet(doc) {
  const types = metaList('issueTypes', ['内容缺失或不完整', '答案或知识点有误', '版本与描述不符', '文件损坏无法打开', '其他问题']);
  openSheet({
    title: `有误上报 · ${doc.title}`,
    body: `
      <p class="sheet-hint">上报会直接送达上传者（${esc(doc.uploaderName || '上传者')}）处理，处理结果可在「反馈中心」查看。</p>
      <div class="sheet-field">
        <span class="sheet-label">问题类型</span>
        ${optListHtml(types, 'is-types')}
      </div>
      <div class="sheet-field">
        <span class="sheet-label">问题说明</span>
        <textarea class="input up-textarea" id="is-detail" rows="3" maxlength="300" placeholder="如：第 3 页答案与题目不对应（2–300 字）"></textarea>
      </div>
      <p class="form-error" id="is-error" role="alert"></p>`,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">取消</button>
           <button class="btn btn-solid" type="button" id="is-submit">提交上报</button>`,
    onMount: () => {
      const pick = bindOptList('#is-types');
      $('#is-submit').addEventListener('click', async () => {
        const errBox = $('#is-error');
        const showErr = (m) => {
          errBox.textContent = m;
          errBox.dataset.show = m ? '1' : '0';
        };
        showErr('');
        const detail = $('#is-detail').value.trim();
        if (!pick.get()) return showErr('请选择问题类型');
        if (detail.length < 2) return showErr('请填写问题说明（至少 2 个字）');
        if (detail.length > 300) return showErr('问题说明请控制在 300 字以内');

        const btn = $('#is-submit');
        btn.disabled = true;
        const r = await api(`/library/${encodeURIComponent(doc.id)}/issue`, {
          method: 'POST',
          body: { type: pick.get(), detail }
        });
        btn.disabled = false;
        if (!r.ok) {
          showErr(r.error || '提交失败，请稍后重试');
          return;
        }
        closeSheet();
        toast('已上报给上传者，可在反馈中心跟进');
        const item = state.lib.docs.find((x) => x.id === doc.id);
        if (item) item.issueCount = Number(item.issueCount || 0) + 1;
        if ($('#lib-list')) renderLibList();
      });
    }
  });
}

/* 下载授权弹窗 ------------------------------------------------ */

let pendingDownload = null;

/* 授权类型：决定下载确认弹窗里那句“能不能传出去”的措辞 */
function licenseMeta(id) {
  const list = (state.meta && state.meta.licenseTypes) || [];
  return (
    list.find((x) => x.id === id) || {
      id: id || 'internal',
      label: '未标注授权方式',
      badge: '',
      notice: '该资料未标注授权方式，未经权利人许可不得转载或二次上传。'
    }
  );
}

/* 正文隐形指纹：贴到卡片文字里，整段复制也会把来源一起带走 */
function withFp(text, doc) {
  const fp = doc && doc.fp ? String(doc.fp) : '';
  return fp ? `${text}${fp}` : text;
}

function licenseOptionsHtml(selected) {
  const list = (state.meta && state.meta.licenseTypes) || [];
  const cur = selected || (state.meta && state.meta.defaultLicense) || (list[0] && list[0].id) || 'internal';
  return list
    .map(
      (x) =>
        `<button class="opt${x.id === cur ? ' is-on' : ''}" type="button" data-v="${esc(x.id)}" title="${esc(
          x.notice || ''
        )}">${esc(x.label)}</button>`
    )
    .join('');
}

function bindLicensePick(sel) {
  let value = '';
  const on = $(`${sel} .opt.is-on`) || $(`${sel} .opt`);
  if (on) value = on.dataset.v;
  $$(`${sel} .opt`).forEach((b) => {
    b.addEventListener('click', () => {
      value = b.dataset.v;
      $$(`${sel} .opt`).forEach((x) => x.classList.toggle('is-on', x === b));
    });
  });
  return { get: () => value };
}

/* ---------------------------------------------------------- 存证核验 / 来源反查 */

/* 输入存证编号或核验链接，回查这份内容在什么时候、被谁、以什么授权方式存证 */
function openCertVerifySheet(prefill) {
  openSheet({
    title: '核验原创存证',
    body: `
      <p class="sheet-hint">输入资料卡片上的存证编号，或直接粘贴核验链接。存证编号由资料内容派生，内容被改动一个字节编号就对不上。</p>
      <div class="sheet-field">
        <span class="sheet-label">存证编号</span>
        <input class="input" id="cv-code" maxlength="60" placeholder="如 9D995F8E2C1A" value="${esc(prefill || '')}" spellcheck="false">
      </div>
      <div id="cv-out"></div>`,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">关闭</button>
           <button class="btn btn-solid" type="button" id="cv-submit">核验</button>`,
    onMount: () => {
      const out = $('#cv-out');
      const run = async () => {
        const code = ($('#cv-code').value || '')
          .trim()
          .replace(/^.*\/v\//i, '')
          .replace(/[^A-Za-z0-9-]/g, '')
          .toUpperCase();
        if (!code) {
          out.innerHTML = '<p class="share-note">请先输入存证编号</p>';
          return;
        }
        out.innerHTML = '<p class="share-note">正在核验…</p>';
        const r = await api('/verify/cert', { method: 'POST', body: { code } });
        if (!r.ok) {
          out.innerHTML = `<p class="share-note">${esc(r.error || '核验失败，请稍后重试')}</p>`;
          return;
        }
        const d = r.doc || {};
        out.innerHTML = `
          <div class="share-row">
            <div>
              <p class="share-note"><b>${r.valid ? '存证有效 · 内容与存证一致' : '存证编号存在，但当前内容与存证指纹不一致'}</b></p>
              <p class="share-note">${esc(d.title || '')}（${esc(d.id || '')}）· 第 ${Number(d.version || 1)} 版</p>
              <p class="share-note">${esc(d.kindLabel || '')} · ${esc(d.province || '')} · ${esc(d.grade || '')} · 整理者 ${esc(d.uploader || '—')}</p>
              <p class="share-note">原始出处 ${esc(d.source || '—')} · 授权方式 ${esc(d.licenseLabel || '—')}</p>
              <p class="share-note">存证时间 ${esc(fmtDate(d.certAt))} · SHA-256 <span class="mono">${esc(String(d.sha || '').slice(0, 24))}${String(d.sha || '').length > 24 ? '…' : ''}</span></p>
            </div>
            ${d.id ? `<a class="btn btn-quiet" href="/d/${esc(d.id)}" target="_blank" rel="noopener">身份页</a>` : ''}
          </div>`;
      };
      $('#cv-submit').addEventListener('click', run);
      $('#cv-code').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') run();
      });
    }
  });
}

/* 别人把正文整段复制走时，粘贴回来即可反查到出自本站哪份资料 */
function openFpHuntSheet() {
  openSheet({
    title: '正文来源反查',
    body: `
      <p class="sheet-hint">把可疑转载的正文整段粘贴进来。站内展示的标题、出处正文里带有隐形指纹，整段复制也会一起被带走，据此可以反查到出自本站哪一份资料。</p>
      <div class="sheet-field">
        <span class="sheet-label">粘贴正文</span>
        <textarea class="input up-textarea" id="fp-text" rows="5" maxlength="8000" placeholder="直接粘贴从别处复制来的文字"></textarea>
        <span class="field-hint">请连同标点整段粘贴，不要在中间删改字符。</span>
      </div>
      <div id="fp-out"></div>`,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">关闭</button>
           <button class="btn btn-solid" type="button" id="fp-submit">反查来源</button>`,
    onMount: () => {
      const out = $('#fp-out');
      $('#fp-submit').addEventListener('click', async () => {
        const text = ($('#fp-text').value || '').trim();
        if (text.length < 4) {
          out.innerHTML = '<p class="share-note">请至少粘贴一小段正文</p>';
          return;
        }
        out.innerHTML = '<p class="share-note">正在反查…</p>';
        const r = await api('/verify/text', { method: 'POST', body: { text } });
        if (!r.ok) {
          out.innerHTML = `<p class="share-note">${esc(r.error || '反查失败，请稍后重试')}</p>`;
          return;
        }
        const d = r.doc || {};
        out.innerHTML = `
          <div class="share-row">
            <div>
              <p class="share-note"><b>命中本站资料 ${esc(d.id || '')}</b></p>
              <p class="share-note">${esc(d.title || '')}</p>
              <p class="share-note">原始出处 ${esc(d.source || '—')} · 整理者 ${esc(d.uploader || '—')} · 授权方式 ${esc(d.licenseLabel || '—')}</p>
            </div>
            ${d.id ? `<a class="btn btn-quiet" href="/d/${esc(d.id)}" target="_blank" rel="noopener">身份页</a>` : ''}
          </div>`;
      });
    }
  });
}

function openDownloadGate(doc) {
  pendingDownload = doc;
  const gate = $('#dl-gate');
  if (!gate) return;
  const lic = licenseMeta(doc.license);
  $('#dl-gate-source').textContent = `[${doc.source || '未标注出处'}]`;
  const tail = $('#dl-gate-tail');
  if (tail) {
    tail.textContent =
      {
        original: '，系上传者原创整理，未经其书面许可不得转载或二次上传。',
        authorized: '，已获权利人授权在本站发布，转载仍需另行取得许可。',
        cc: '，按 CC 协议共享，转载请保留署名与出处并遵守协议条款。',
        internal: '，仅供内部教学参考，未经授权不得传播。'
      }[lic.id] || '，仅供内部教学参考，未经授权不得传播。';
  }
  $('#dl-gate-name').textContent = `${doc.kindLabel} · ${doc.fileName} · ${fmtSize(doc.size)}`;
  $('#dl-gate-size').textContent = `${doc.province} · ${doc.grade} · 整理者 ${doc.uploaderName}`;
  const box = $('#dl-gate-license');
  if (box) {
    box.hidden = false;
    box.textContent = `授权方式：${lic.label}${doc.certCode ? ` · 存证编号 ${doc.certCode}` : ''}｜${lic.notice}`;
  }
  gate.hidden = false;
  document.body.style.overflow = 'hidden';
  const ok = $('#dl-gate-ok');
  if (ok) ok.focus();
}

function closeDownloadGate() {
  const gate = $('#dl-gate');
  if (!gate) return;
  gate.hidden = true;
  pendingDownload = null;
  document.body.style.overflow = '';
}

function bindDownloadGate() {
  const gate = $('#dl-gate');
  if (!gate || gate.dataset.bound) return;
  gate.dataset.bound = '1';

  $('#dl-gate-cancel').addEventListener('click', closeDownloadGate);
  gate.addEventListener('click', (e) => {
    if (e.target === gate) closeDownloadGate();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !gate.hidden) closeDownloadGate();
  });

  $('#dl-gate-ok').addEventListener('click', async () => {
    const doc = pendingDownload;
    closeDownloadGate();
    if (!doc) return;

    if (!state.token) {
      toast('资料库仅对已登录的管理员开放，请先登入');
      location.hash = '#/login';
      return;
    }

    toast(`开始下载 · 资料来源于${doc.source}`);

    try {
      /* 第一步：换取 5 分钟内有效的签名直链（拿不到就是没权限/在核查/太频繁） */
      const ticket = await api(`/library/${encodeURIComponent(doc.id)}/download`, { method: 'GET' });
      if (!ticket || !ticket.ok || !ticket.url) {
        const msg = (ticket && ticket.error) || '下载链接签发失败，请稍后重试';
        toast(msg);
        if (/登入|登录|失效/.test(msg)) location.hash = '#/login';
        return;
      }

      /* 第二步：凭直链取件，水印里会写入本次下载身份（票据地址在根路径下，不带 /api） */
      const res = await fetch(`${ticket.url}`, {
        headers: { Authorization: `Bearer ${state.token}` }
      });
      if (!res.ok) {
        let msg = '下载失败，请稍后重试';
        try {
          const j = await res.json();
          if (j && j.error) msg = j.error;
        } catch {}
        toast(msg);
        if (res.status === 401) location.hash = '#/login';
        return;
      }

      let name = doc.fileName || 'download';
      const cd = res.headers.get('Content-Disposition') || '';
      const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
      if (star) {
        try {
          name = decodeURIComponent(star[1]);
        } catch {}
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);

      const traceCode = res.headers.get('X-Ark-Trace-Code') || ticket.traceCode || '';
      if (traceCode) toast(`已开始下载 · 溯源码 ${traceCode}`);

      const item = state.lib.docs.find((x) => x.id === doc.id);
      if (item) item.downloads = Number(item.downloads || 0) + 1;
      if ($('#lib-list')) renderLibList();
    } catch {
      toast('网络异常，下载失败，请重试');
    }
  });
}

/* 资料库主页面 ------------------------------------------------ */

async function renderLibrary() {
  if (!state.token || !state.identity) {
    toast('资料库仅对已登录的管理员开放，请先登入');
    location.hash = '#/login';
    return;
  }

  setTopbar(`已登录 · ${state.identity.name}`);

  if (!state.meta) {
    const r = await api('/meta');
    if (r.ok) state.meta = r;
  }

  const lib = state.lib;

  setStage(`
    <div class="page page-lib">
      <a class="back" href="#/">← 返回首页</a>

      <div class="lib-head">
        <div>
          <h1 class="page-title">资料库</h1>
          <p class="page-sub">资料由网站管理员与节点管理员上传，按地区与年级归档，分为学习资料与题库两类。下载前请确认原始出处与使用范围，仅限内部教学参考。</p>
        </div>
        <div class="lib-head-actions">
          <button class="btn btn-quiet" type="button" id="lib-verify"><span>核验存证</span></button>
          <button class="btn btn-quiet" type="button" id="lib-fp"><span>来源反查</span></button>
          <button class="btn btn-quiet" type="button" id="lib-feed"><span>订阅新资料</span></button>
          <a class="btn btn-quiet" href="#/library/batch"><span>批量上传</span></a>
          <a class="btn btn-solid" href="#/library/upload"><span>上传资料</span><span class="btn-glyph" aria-hidden="true">＋</span></a>
        </div>
      </div>

      <div class="lib-filter">
        <div class="role-switch lib-tabs" role="tablist" aria-label="资料分类">
          <button class="role-tab" type="button" role="tab" data-kind="" aria-selected="${lib.kind === ''}">全部<em class="lib-num" id="lb-all">${lib.counts.all}</em></button>
          <button class="role-tab" type="button" role="tab" data-kind="study" aria-selected="${lib.kind === 'study'}">学习资料<em class="lib-num" id="lb-study">${lib.counts.study}</em></button>
          <button class="role-tab" type="button" role="tab" data-kind="exam" aria-selected="${lib.kind === 'exam'}">题库<em class="lib-num" id="lb-exam">${lib.counts.exam}</em></button>
        </div>

        <div class="lib-selects">
          <select class="input lib-select" id="lib-province" aria-label="按地区筛选">${provinceOptionsHtml()}</select>
          <select class="input lib-select" id="lib-grade" aria-label="按年级筛选">${gradeOptionsHtml()}</select>
          <input class="input lib-search" id="lib-q" type="search" placeholder="搜索标题 / 出处 / 上传者" value="${esc(lib.q)}">
        </div>
      </div>

      <div class="lib-list" id="lib-list">
        <div class="empty">正在载入资料…</div>
      </div>

      <div class="lib-foot">
        <button class="btn btn-quiet" type="button" id="lib-more" hidden>载入更多</button>
      </div>
    </div>
  `);

  bindDownloadGate();

  $('#lib-verify').addEventListener('click', () => openCertVerifySheet(''));
  $('#lib-fp').addEventListener('click', () => openFpHuntSheet());
  $('#lib-feed').addEventListener('click', () => openFeedSheet());

  $('#lib-province').value = lib.province;
  $('#lib-grade').value = lib.grade;

  const resetAndLoad = () => {
    lib.offset = 0;
    loadLibrary();
  };

  $$('.lib-tabs .role-tab').forEach((t) => {
    t.addEventListener('click', () => {
      lib.kind = t.dataset.kind;
      $$('.lib-tabs .role-tab').forEach((x) => x.setAttribute('aria-selected', String(x === t)));
      resetAndLoad();
    });
  });

  $('#lib-province').addEventListener('change', (e) => {
    lib.province = e.target.value;
    resetAndLoad();
  });

  $('#lib-grade').addEventListener('change', (e) => {
    lib.grade = e.target.value;
    resetAndLoad();
  });

  let searchTimer = null;
  $('#lib-q').addEventListener('input', (e) => {
    const v = e.target.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      lib.q = v;
      resetAndLoad();
    }, 320);
  });

  $('#lib-more').addEventListener('click', () => {
    lib.offset = lib.docs.length;
    loadLibrary({ append: true });
  });

  $('#lib-list').addEventListener('click', async (e) => {
    const dlBtn = e.target.closest('.doc-dl');
    if (dlBtn) {
      const doc = state.lib.docs.find((x) => x.id === dlBtn.dataset.id);
      if (doc) openDownloadGate(doc);
      return;
    }

    const licBtn = e.target.closest('.doc-lic-req');
    if (licBtn) {
      const doc = state.lib.docs.find((x) => x.id === licBtn.dataset.id);
      if (doc) openLicenseRequestSheet(doc);
      return;
    }

    const shareBtn = e.target.closest('.doc-share');
    if (shareBtn) {
      const doc = state.lib.docs.find((x) => x.id === shareBtn.dataset.id);
      if (doc) openShareSheet(doc);
      return;
    }

    const issueBtn = e.target.closest('.doc-issue');
    if (issueBtn) {
      const doc = state.lib.docs.find((x) => x.id === issueBtn.dataset.id);
      if (doc) openIssueSheet(doc);
      return;
    }

    const reportBtn = e.target.closest('.doc-report');
    if (reportBtn) {
      const doc = state.lib.docs.find((x) => x.id === reportBtn.dataset.id);
      if (doc) openReportSheet(doc);
      return;
    }

    const verBtn = e.target.closest('.doc-versions');
    if (verBtn) {
      const doc = state.lib.docs.find((x) => x.id === verBtn.dataset.id);
      if (doc) openVersionsSheet(doc);
      return;
    }

    const repBtn = e.target.closest('.doc-replace');
    if (repBtn) {
      const doc = state.lib.docs.find((x) => x.id === repBtn.dataset.id);
      if (doc) openReplaceSheet(doc);
      return;
    }

    const delBtn = e.target.closest('.doc-del');
    if (delBtn) {
      const title = delBtn.dataset.title || '该资料';
      if (!window.confirm(`确认撤下「${title}」？文件将从平台存储中删除，下载链接随即失效。`)) return;
      const r = await api(`/library/${encodeURIComponent(delBtn.dataset.id)}`, { method: 'DELETE' });
      toast(r.ok ? '已撤下该资料' : r.error || '撤下失败');
      if (r.ok) {
        state.lib.offset = 0;
        loadLibrary();
      }
    }
  });

  await loadLibrary();
}

async function loadLibrary({ append = false } = {}) {
  const lib = state.lib;
  const list = $('#lib-list');
  if (!list || lib.loading) return;

  lib.loading = true;
  if (!append) list.innerHTML = '<div class="empty">正在载入资料…</div>';

  const r = await api(`/library?${libQuery(lib)}`);
  lib.loading = false;

  if (!r.ok) {
    if (!state.token || /登入/.test(r.error || '')) {
      toast(r.error || '资料库仅对已登录的管理员开放，请先登入');
      location.hash = '#/login';
      return;
    }
    list.innerHTML = `<div class="empty">${esc(r.error || '资料载入失败，请稍后重试')}</div>`;
    const more = $('#lib-more');
    if (more) more.hidden = true;
    return;
  }

  if (r.counts) {
    lib.counts = r.counts;
    const set = (id, v) => {
      const el = $(id);
      if (el) el.textContent = v;
    };
    set('#lb-all', r.counts.all);
    set('#lb-study', r.counts.study);
    set('#lb-exam', r.counts.exam);
  }

  lib.total = r.total;
  lib.docs = append ? lib.docs.concat(r.docs || []) : r.docs || [];
  renderLibList();
}

function renderLibList() {
  const lib = state.lib;
  const list = $('#lib-list');
  const more = $('#lib-more');
  if (!list) return;

  if (!lib.docs.length) {
    list.innerHTML = '<div class="empty">暂无符合条件的资料 · 你可以上传第一份</div>';
    if (more) more.hidden = true;
    return;
  }

  list.innerHTML = lib.docs.map(docCard).join('');
  if (more) more.hidden = lib.docs.length >= lib.total;
}

/* 上传页面 ---------------------------------------------------- */

async function renderUpload() {
  if (!state.token || !state.identity) {
    toast('请先登入后再上传资料');
    location.hash = '#/login';
    return;
  }

  setTopbar(`已登录 · ${state.identity.name}`);

  if (!state.meta) {
    const r = await api('/meta');
    if (r.ok) state.meta = r;
  }

  setStage(`
    <div class="page page-upload">
      <a class="back" href="#/library">← 返回资料库</a>
      <div class="page-head">
        <h1 class="page-title">上传资料</h1>
        <p class="page-sub">当前身份：${esc(state.identity.name)} · 仅网站管理员与节点管理员可上传。请确保资料来源合法、可公开分发。</p>
        <p class="page-sub">一次要传好几份？<a class="inline-link" href="#/library/batch">用批量上传</a>，共用一套分类与出处，逐份可改标题。</p>
      </div>

      ${upAlertHtml()}

      <form class="form up-form" id="up-form" novalidate>
        <div class="field">
          <label class="field-label" for="up-title">资料标题</label>
          <input class="input" id="up-title" maxlength="80" placeholder="如：初二物理 第一章 声现象 知识点梳理" spellcheck="false">
        </div>

        <div class="field">
          <span class="field-label">资料分类</span>
          <div class="role-switch up-kind" role="tablist" aria-label="资料分类">
            <button class="role-tab" type="button" role="tab" data-kind="study" aria-selected="true">学习资料</button>
            <button class="role-tab" type="button" role="tab" data-kind="exam" aria-selected="false">题库</button>
          </div>
        </div>

        <div class="up-row">
          <div class="field">
            <label class="field-label" for="up-province">地区</label>
            <select class="input" id="up-province">${provinceOptionsHtml('请选择地区')}</select>
          </div>
          <div class="field">
            <label class="field-label" for="up-grade">年级</label>
            <select class="input" id="up-grade">${gradeOptionsHtml()}</select>
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="up-source">原始出处</label>
          <input class="input" id="up-source" maxlength="120" placeholder="如：某某市教研院 / 某校初二年级组 / 本人整理" spellcheck="false">
          <span class="field-hint">下载者点击下载时会看到「资料来源于[此处内容]，仅供内部教学参考，未经授权不得传播」</span>
        </div>

        <div class="field">
          <span class="field-label">授权类型</span>
          <div class="opt-list opt-wrap" id="up-license">${licenseOptionsHtml()}</div>
          <input class="input" id="up-license-note" maxlength="120" placeholder="授权说明（选填，如「已获某教研院书面授权」）" spellcheck="false">
          <span class="field-hint">原创会生成原创存证凭证并挂原创徽章；其余类型决定下载确认文案与水印里的授权声明。</span>
        </div>

        <div class="field">
          <label class="field-label" for="up-note">补充说明（选填）</label>
          <textarea class="input up-textarea" id="up-note" rows="3" maxlength="300" placeholder="适用范围、版本、命题来源等"></textarea>
        </div>

        <div class="field">
          <label class="field-label" for="up-file">选择文件</label>
          <input class="input up-file" id="up-file" type="file">
          <span class="field-hint">${uploadHintHtml()}</span>
        </div>

        <p class="form-error" id="up-error" role="alert"></p>

        <div class="up-progress" id="up-progress" hidden>
          <span class="up-progress-bar" id="up-bar"></span>
          <em class="up-progress-text" id="up-percent">0%</em>
        </div>

        <div class="wizard-actions">
          <button class="btn btn-solid" type="submit" style="min-width:200px">
            <span id="up-submit-text">开始上传</span><span class="btn-glyph" aria-hidden="true">↑</span>
          </button>
          <a class="btn btn-quiet" href="#/library">取消</a>
        </div>
      </form>
    </div>
  `);

  let kind = 'study';
  const licPicker = bindLicensePick('#up-license');
  const cpBtn = $('#up-complaint');
  if (cpBtn) cpBtn.addEventListener('click', () => openComplaintSheet());
  $$('.up-kind .role-tab').forEach((t) => {
    t.addEventListener('click', () => {
      kind = t.dataset.kind;
      $$('.up-kind .role-tab').forEach((x) => x.setAttribute('aria-selected', String(x === t)));
    });
  });

  const errorBox = $('#up-error');
  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.dataset.show = msg ? '1' : '0';
  };

  $('#up-form').addEventListener('submit', (e) => {
    e.preventDefault();
    showError('');

    const title = $('#up-title').value.trim();
    const province = $('#up-province').value;
    const grade = $('#up-grade').value;
    const source = $('#up-source').value.trim();
    const note = $('#up-note').value.trim();
    const licenseNote = ($('#up-license-note').value || '').trim();
    const file = $('#up-file').files[0];

    if (title.length < 2) return showError('请填写资料标题（至少 2 个字）');
    if (!province) return showError('请选择地区');
    if (!grade) return showError('请选择年级');
    if (source.length < 2) return showError('请填写资料原始出处');
    if (!file) return showError('请选择要上传的文件');
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) return showError(`单个文件不能超过 ${MAX_UPLOAD_MB}MB`);

    const fd = new FormData();
    fd.append('title', title);
    fd.append('kind', kind);
    fd.append('province', province);
    fd.append('grade', grade);
    fd.append('source', source);
    fd.append('note', note);
    fd.append('license', licPicker.get());
    fd.append('licenseNote', licenseNote);
    fd.append('file', file);

    const btn = $('#up-form button[type="submit"]');
    const text = $('#up-submit-text');
    const progress = $('#up-progress');
    const bar = $('#up-bar');
    const percent = $('#up-percent');

    btn.disabled = true;
    text.textContent = '上传中…';
    progress.hidden = false;
    bar.style.width = '0%';
    percent.textContent = '0%';

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API}/library`);
    if (state.token) xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const p = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
      bar.style.width = `${p}%`;
      percent.textContent = p < 100 ? `${p}%` : '处理中…';
    };

    xhr.onerror = () => {
      btn.disabled = false;
      text.textContent = '开始上传';
      progress.hidden = true;
      showError('网络异常，上传失败，请重试');
    };

    xhr.onload = () => {
      let r = {};
      try {
        r = JSON.parse(xhr.responseText);
      } catch {
        r = { ok: false, error: `服务器返回异常（HTTP ${xhr.status}）` };
      }
      if (!r.ok) {
        btn.disabled = false;
        text.textContent = '开始上传';
        progress.hidden = true;
        if (r.code === 'node_pending' || r.code === 'node_rejected') {
          showError(`${r.error}（可在「反馈中心」查看节点认证进度）`);
        } else {
          showError(r.error || '上传失败，请稍后重试');
        }
        return;
      }
      bar.style.width = '100%';
      percent.textContent = '已完成';
      toast(r.dupeGroup ? '上传成功，已与同内容资料归为同一份' : '资料上传成功');
      setTimeout(() => {
        state.lib.offset = 0;
        location.hash = '#/library';
        if (parsePath() === '/library') loadLibrary();
      }, 420);
    };

    xhr.send(fd);
  });
}

/* ---------------------------------------------------------- 批量上传 */

function batchFileNameTitle(file) {
  const raw = String(file.name || '').replace(/\.[^.]+$/, '').trim();
  const title = raw.slice(0, 80);
  return title.length >= 2 ? title : String(file.name || '未命名资料').slice(0, 80);
}

function uploadOneFile(item, fields) {
  return new Promise((resolve) => {
    const fd = new FormData();
    fd.append('title', item.title);
    fd.append('kind', fields.kind);
    fd.append('province', fields.province);
    fd.append('grade', fields.grade);
    fd.append('source', fields.source);
    fd.append('note', fields.note);
    fd.append('license', fields.license || '');
    fd.append('licenseNote', fields.licenseNote || '');
    fd.append('file', item.file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API}/library`);
    if (state.token) xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const p = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
      setBatchRow(item.index, 'up', `上传中 ${p}%`);
    };

    xhr.onerror = () => resolve({ ok: false, error: '网络异常，上传失败，请重试' });
    xhr.onload = () => {
      let r = {};
      try {
        r = JSON.parse(xhr.responseText);
      } catch {
        r = { ok: false, error: `服务器返回异常（HTTP ${xhr.status}）` };
      }
      resolve(r);
    };

    xhr.send(fd);
  });
}

const BATCH_STATE_TEXT = {
  wait: '待上传',
  up: '上传中',
  done: '已完成',
  copy: '已归并',
  dup: '已存在',
  fail: '失败',
  skip: '已跳过'
};

function setBatchRow(i, st, extra) {
  const row = document.querySelector(`.batch-row[data-i="${i}"]`);
  if (!row) return;
  const badge = row.querySelector('.batch-status');
  if (badge) {
    badge.dataset.state = st;
    badge.textContent = extra || BATCH_STATE_TEXT[st] || '';
  }
  row.dataset.state = st;
}

async function renderBatchUpload() {
  if (!state.token || !state.identity) {
    toast('请先登入后再上传资料');
    location.hash = '#/login';
    return;
  }

  setTopbar(`已登录 · ${state.identity.name}`);

  if (!state.meta) {
    const r = await api('/meta');
    if (r.ok) state.meta = r;
  }

  const quotaR = await api('/library/quota');
  const quotaText = quotaR.ok
    ? quotaR.unlimited
      ? '网站管理员账号不限上传数量'
      : `今日还可上传 ${Number(quotaR.left)} 份（每日上限 ${Number(quotaR.limit)} 份）`
    : '';

  setStage(`
    <div class="page page-upload page-batch">
      <a class="back" href="#/library">← 返回资料库</a>
      <div class="page-head">
        <h1 class="page-title">批量上传</h1>
        <p class="page-sub">当前身份：${esc(state.identity.name)} · 一次选择多份资料，共用同一分类、地区、年级与出处。标题默认取文件名，可在队列里逐个修改；每份资料单独校验与去重，某一份失败不影响其他文件。</p>
      </div>

      ${upAlertHtml()}

      <form class="form up-form" id="batch-form" novalidate>
        <div class="field">
          <span class="field-label">资料分类</span>
          <div class="role-switch up-kind" role="tablist" aria-label="资料分类">
            <button class="role-tab" type="button" role="tab" data-kind="study" aria-selected="true">学习资料</button>
            <button class="role-tab" type="button" role="tab" data-kind="exam" aria-selected="false">题库</button>
          </div>
        </div>

        <div class="up-row">
          <div class="field">
            <label class="field-label" for="bp-province">地区</label>
            <select class="input" id="bp-province">${provinceOptionsHtml('请选择地区')}</select>
          </div>
          <div class="field">
            <label class="field-label" for="bp-grade">年级</label>
            <select class="input" id="bp-grade">${gradeOptionsHtml()}</select>
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="bp-source">原始出处</label>
          <input class="input" id="bp-source" maxlength="120" placeholder="如：某某市教研院 / 某校初二年级组 / 本人整理" spellcheck="false">
          <span class="field-hint">同批资料共用这一出处；下载者会看到「资料来源于[此处内容]，仅供内部教学参考，未经授权不得传播」</span>
        </div>

        <div class="field">
          <span class="field-label">授权类型（同批共用）</span>
          <div class="opt-list opt-wrap" id="bp-license">${licenseOptionsHtml()}</div>
          <input class="input" id="bp-license-note" maxlength="120" placeholder="授权说明（选填，如「已获某教研院书面授权」）" spellcheck="false">
          <span class="field-hint">选原创会为该批资料逐份生成原创存证凭证；其他类型按对应授权声明写入水印与下载提示。</span>
        </div>

        <div class="field">
          <label class="field-label" for="bp-note">补充说明（选填，同批共用）</label>
          <textarea class="input up-textarea" id="bp-note" rows="2" maxlength="300" placeholder="适用范围、版本、命题来源等"></textarea>
        </div>

        <div class="field">
          <label class="field-label" for="bp-file">选择文件（可多选）</label>
          <input class="input up-file" id="bp-file" type="file" multiple>
          <span class="field-hint">${uploadHintHtml()}</span>
        </div>

        <p class="batch-quota" id="bp-quota">${esc(quotaText)}</p>

        <div class="batch-queue" id="bp-queue" hidden></div>

        <p class="form-error" id="bp-error" role="alert"></p>

        <div class="batch-summary" id="bp-summary" hidden></div>

        <div class="wizard-actions">
          <button class="btn btn-solid" type="submit" id="bp-submit" style="min-width:200px">
            <span id="bp-submit-text">开始批量上传</span><span class="btn-glyph" aria-hidden="true">↑</span>
          </button>
          <a class="btn btn-quiet" href="#/library">取消</a>
        </div>
      </form>
    </div>
  `);

  let kind = 'study';
  const licPicker = bindLicensePick('#bp-license');
  const cpBtn = $('#up-complaint');
  if (cpBtn) cpBtn.addEventListener('click', () => openComplaintSheet());
  $$('.up-kind .role-tab').forEach((t) => {
    t.addEventListener('click', () => {
      kind = t.dataset.kind;
      $$('.up-kind .role-tab').forEach((x) => x.setAttribute('aria-selected', String(x === t)));
    });
  });

  const errorBox = $('#bp-error');
  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.dataset.show = msg ? '1' : '0';
  };

  const queue = $('#bp-queue');
  const summary = $('#bp-summary');
  let items = [];

  const renderQueue = () => {
    if (!items.length) {
      queue.hidden = true;
      queue.innerHTML = '';
      return;
    }
    queue.hidden = false;
    queue.innerHTML = items
      .map(
        (it, i) => `
      <div class="batch-row" data-i="${i}" data-state="wait">
        <div class="batch-row-main">
          <input class="input batch-title" type="text" data-i="${i}" maxlength="80" value="${esc(it.title)}"
                 placeholder="资料标题（2–80 字）" aria-label="第 ${i + 1} 份资料的标题">
          <span class="batch-file">${esc(it.file.name)} · ${fmtSize(it.file.size)}</span>
        </div>
        <span class="batch-status" data-state="wait">待上传</span>
      </div>`
      )
      .join('');
    queue.querySelectorAll('.batch-title').forEach((inp) => {
      inp.addEventListener('input', () => {
        const i = Number(inp.dataset.i);
        if (items[i]) items[i].title = inp.value.trim();
      });
    });
  };

  $('#bp-file').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    showError('');
    summary.hidden = true;
    summary.innerHTML = '';
    if (files.length > 40) {
      showError('一次最多选择 40 份文件，请分批上传');
      items = [];
      renderQueue();
      return;
    }
    items = files.map((file, index) => ({ file, index, title: batchFileNameTitle(file), state: 'wait' }));
    renderQueue();
    const tooBig = files.filter((f) => f.size > MAX_UPLOAD_MB * 1024 * 1024);
    if (tooBig.length) {
      showError(`有 ${tooBig.length} 份文件超过 ${MAX_UPLOAD_MB}MB 上限，这些文件会在上传时被跳过`);
    }
  });

  $('#batch-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showError('');
    summary.hidden = true;

    const province = $('#bp-province').value;
    const grade = $('#bp-grade').value;
    const source = $('#bp-source').value.trim();
    const note = $('#bp-note').value.trim();
    const licenseNote = ($('#bp-license-note').value || '').trim();

    if (!items.length) return showError('请先选择要上传的文件');
    if (!province) return showError('请选择地区');
    if (!grade) return showError('请选择年级');
    if (source.length < 2) return showError('请填写资料原始出处');
    if (source.length > 120) return showError('出处请控制在 120 字以内');
    if (note.length > 300) return showError('补充说明请控制在 300 字以内');

    const bad = items.findIndex((it) => (it.title || '').length < 2);
    if (bad >= 0) {
      setBatchRow(bad, 'wait', '请补标题');
      return showError(`第 ${bad + 1} 份资料的标题不足 2 个字`);
    }

    const btn = $('#bp-submit');
    const btnText = $('#bp-submit-text');
    btn.disabled = true;
    $('#bp-file').disabled = true;

    const fields = { kind, province, grade, source, note, license: licPicker.get(), licenseNote };
    const counts = { done: 0, copy: 0, dup: 0, fail: 0, skip: 0 };
    let quotaFull = false;

    for (const it of items) {
      if (it.state === 'done' || it.state === 'copy' || it.state === 'dup') continue;
      if (quotaFull) {
        it.state = 'skip';
        setBatchRow(it.index, 'skip', '配额已满');
        counts.skip += 1;
        continue;
      }
      btnText.textContent = `上传中 ${it.index + 1} / ${items.length}`;

      if (it.file.size > MAX_UPLOAD_MB * 1024 * 1024) {
        it.state = 'fail';
        setBatchRow(it.index, 'fail', `超过 ${MAX_UPLOAD_MB}MB`);
        counts.fail += 1;
        continue;
      }

      it.state = 'up';
      setBatchRow(it.index, 'up', '上传中 0%');
      const r = await uploadOneFile(it, fields);

      if (r.ok) {
        if (r.dupeGroup) {
          it.state = 'copy';
          setBatchRow(it.index, 'copy', '已归并');
          counts.copy += 1;
        } else {
          it.state = 'done';
          setBatchRow(it.index, 'done', '已完成');
          counts.done += 1;
        }
        continue;
      }

      if (r.code === 'duplicate') {
        it.state = 'dup';
        setBatchRow(it.index, 'dup', '已上传过');
        counts.dup += 1;
      } else if (r.code === 'quota') {
        it.state = 'fail';
        setBatchRow(it.index, 'fail', '配额已满');
        counts.fail += 1;
        quotaFull = true;
      } else {
        it.state = 'fail';
        setBatchRow(it.index, 'fail', String(r.error || '上传失败').slice(0, 24));
        counts.fail += 1;
      }
    }

    btn.disabled = false;
    $('#bp-file').disabled = false;
    btnText.textContent = '再次批量上传';

    const okCount = counts.done + counts.copy + counts.dup;
    summary.hidden = false;
    summary.innerHTML = `
      <b>本次批量上传结果</b>
      <span>成功 ${okCount} 份${counts.copy ? `（其中 ${counts.copy} 份与已有资料内容相同，已归并）` : ''}${
        counts.dup ? ` · ${counts.dup} 份此前已上传过` : ''
      } · 失败 ${counts.fail} 份${counts.skip ? ` · 跳过 ${counts.skip} 份` : ''}</span>
      <a class="btn btn-quiet" href="#/library" id="bp-goto" style="margin-top:10px">查看资料库</a>`;

    const q2 = await api('/library/quota');
    if (q2.ok) {
      $('#bp-quota').textContent = q2.unlimited
        ? '网站管理员账号不限上传数量'
        : `今日还可上传 ${Number(q2.left)} 份（每日上限 ${Number(q2.limit)} 份）`;
    }

    if (okCount) {
      state.lib.offset = 0;
      toast(`批量上传完成：成功 ${okCount} 份，失败 ${counts.fail} 份`);
    } else {
      toast('本次没有文件上传成功，请看每份文件的失败原因');
    }
  });
}

/* ---------------------------------------------------------- 资料版本链与直接替换 */

function openVersionsSheet(doc) {
  openSheet({
    title: `版本记录 · ${doc.title}`,
    body: '<div class="ver-wrap" id="ver-wrap"><div class="empty">正在读取版本记录…</div></div>',
    onMount: async () => {
      const wrap = $('#ver-wrap');
      if (!wrap) return;
      const r = await api(`/library/${encodeURIComponent(doc.id)}/versions`);
      if (!r.ok) {
        wrap.innerHTML = `<div class="empty">${esc(r.error || '版本记录读取失败，请稍后重试')}</div>`;
        return;
      }
      const rows = Array.isArray(r.versions) ? r.versions.slice() : [];
      if (rows.length <= 1) {
        wrap.innerHTML = `
          <p class="sheet-hint">这份资料目前只有第 1 版。上传者点「上传新版」后，旧版本会在这里留档，可继续下载核对，资料库列表中只保留最新版本。</p>`;
        return;
      }
      rows.sort((a, b) => Number(b.version || 1) - Number(a.version || 1));
      wrap.innerHTML = `
        <p class="sheet-hint">共 ${rows.length} 个版本，按版本从新到旧排列。旧版本仅留档，不占资料库列表位置，下载仍计入下载次数。</p>
        <div class="ver-list">
          ${rows
            .map(
              (v) => `
            <div class="ver-row${v.current ? ' is-current' : ''}">
              <div class="ver-row-main">
                <span class="ver-badge">v${Number(v.version || 1)}</span>
                <div class="ver-row-text">
                  <b>${esc(v.title)}</b>
                  <span class="ver-row-meta">${esc(v.fileName)} · ${fmtSize(v.size)} · ${esc(v.uploaderName)} · ${esc(
                    fmtDate(v.createdAt)
                  )} · 已下载 ${Number(v.downloads || 0)} 次</span>
                  ${v.note ? `<span class="ver-row-note">${esc(v.note)}</span>` : ''}
                </div>
              </div>
              <div class="ver-row-actions">
                ${v.current ? '<span class="tag tag-ver">当前版本</span>' : '<span class="tag tag-soft">历史版本</span>'}
                <button class="btn btn-quiet ver-dl" type="button" data-id="${esc(v.id)}">下载</button>
              </div>
            </div>`
            )
            .join('')}
        </div>`;

      wrap.querySelectorAll('.ver-dl').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = rows.find((x) => x.id === btn.dataset.id);
          if (!target) return;
          closeSheet();
          openDownloadGate(target);
        });
      });
    }
  });
}

function openReplaceSheet(doc) {
  const ver = Number(doc.version || 1);
  openSheet({
    title: `上传新版 · ${doc.title}`,
    body: `
      <p class="sheet-hint">当前为第 ${ver} 版。上传后生成第 ${ver + 1} 版：新版本成为资料库中的当前版本，旧版本留档可查，已有下载记录与分享链接不受影响。</p>
      <div class="sheet-field">
        <span class="sheet-label">新版本文件</span>
        <input class="input" id="rp-file" type="file">
        <span class="field-hint">${uploadHintHtml()}</span>
      </div>
      <div class="sheet-field">
        <span class="sheet-label">变更说明（必填）</span>
        <textarea class="input up-textarea" id="rp-note" rows="3" maxlength="300" placeholder="如：修正第 3 页答案错误，重排版式"></textarea>
      </div>
      <div class="sheet-field">
        <span class="sheet-label">原始出处（选填）</span>
        <input class="input" id="rp-source" maxlength="120" placeholder="留空沿用「${esc(doc.source)}」" spellcheck="false">
      </div>
      <div class="sheet-field">
        <span class="sheet-label">授权类型</span>
        <div class="opt-list opt-wrap" id="rp-license">${licenseOptionsHtml(doc.license)}</div>
        <span class="field-hint">默认沿用原授权方式；如新版取得新的授权请在此更新。</span>
      </div>
      <div class="up-progress" id="rp-progress" hidden>
        <span class="up-progress-bar" id="rp-bar"></span>
        <em class="up-progress-text" id="rp-percent">0%</em>
      </div>
      <p class="form-error" id="rp-error" role="alert"></p>`,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">取消</button>
           <button class="btn btn-solid" type="button" id="rp-submit">上传新版</button>`,
    onMount: () => {
      const rpLicPicker = bindLicensePick('#rp-license');
      const errBox = $('#rp-error');
      const showErr = (m) => {
        errBox.textContent = m;
        errBox.dataset.show = m ? '1' : '0';
      };

      $('#rp-submit').addEventListener('click', () => {
        showErr('');
        const file = $('#rp-file').files[0];
        const note = $('#rp-note').value.trim();
        const source = $('#rp-source').value.trim();

        if (!file) return showErr('请选择新版本文件');
        if (file.size > MAX_UPLOAD_MB * 1024 * 1024) return showErr(`单个文件不能超过 ${MAX_UPLOAD_MB}MB`);
        if (note.length < 2) return showErr('请填写本次替换的变更说明（至少 2 个字）');
        if (note.length > 300) return showErr('变更说明请控制在 300 字以内');

        const fd = new FormData();
        fd.append('note', note);
        if (source) fd.append('source', source);
        fd.append('license', rpLicPicker.get());
        fd.append('file', file);

        const btn = $('#rp-submit');
        const progress = $('#rp-progress');
        const bar = $('#rp-bar');
        const percent = $('#rp-percent');
        btn.disabled = true;
        btn.textContent = '上传中…';
        progress.hidden = false;

        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API}/library/${encodeURIComponent(doc.id)}/replace`);
        if (state.token) xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);

        xhr.upload.onprogress = (ev) => {
          if (!ev.lengthComputable) return;
          const p = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
          bar.style.width = `${p}%`;
          percent.textContent = p < 100 ? `${p}%` : '处理中…';
        };

        xhr.onerror = () => {
          btn.disabled = false;
          btn.textContent = '上传新版';
          progress.hidden = true;
          showErr('网络异常，上传失败，请重试');
        };

        xhr.onload = () => {
          let r = {};
          try {
            r = JSON.parse(xhr.responseText);
          } catch {
            r = { ok: false, error: `服务器返回异常（HTTP ${xhr.status}）` };
          }
          if (!r.ok) {
            btn.disabled = false;
            btn.textContent = '上传新版';
            progress.hidden = true;
            showErr(r.error || '替换失败，请稍后重试');
            return;
          }
          bar.style.width = '100%';
          percent.textContent = '已完成';
          toast(`已上传第 ${Number(r.doc.version || ver + 1)} 版，旧版本已留档`);

          const item = state.lib.docs.find((x) => x.id === doc.id);
          if (item && r.doc) Object.assign(item, r.doc);
          if ($('#lib-list')) renderLibList();

          setTimeout(() => {
            closeSheet();
            if (parsePath() === '/library') {
              state.lib.offset = 0;
              loadLibrary();
            }
          }, 420);
        };

        xhr.send(fd);
      });
    }
  });
}

/* ---------------------------------------------------------- 仪表盘 */

/* 原创权益面板：转载授权申请 + 批量下载告警 */
async function mountRightsPanels(root) {
  if (!root) return;

  const lrBox = root.querySelector('#lr-inbox');
  if (lrBox) {
    const r = await api('/license-requests?mode=inbox');
    const rows = r.ok ? r.rows || [] : [];
    if (!r.ok) lrBox.innerHTML = `<div class="empty">${esc(r.error || '读取失败')}</div>`;
    else if (!rows.length) lrBox.innerHTML = '<div class="empty">暂无转载授权申请</div>';
    else
      lrBox.innerHTML = rows
        .map((x) => {
          const st = x.status === 'approved' ? 'resolved' : x.status === 'rejected' ? 'rejected' : 'pending';
          return `<div class="share-row">
          <div class="share-meta">
            <b>${esc(x.docTitle || x.docId)}</b> · ${esc(x.typeLabel)} · ${ticketBadge(st)} · ${esc(fmtDate(x.createdAt))}
          </div>
          <div class="share-note">${esc(x.org)} · ${esc(x.contact)}<br>${esc(x.purpose)}</div>
          ${
            x.grantNo
              ? `<div class="share-note">许可编号 <b>${esc(x.grantNo)}</b> · <a class="doc-link" href="/v/${esc(
                  x.grantNo
                )}" target="_blank" rel="noopener">查看凭证</a></div>`
              : ''
          }
          ${
            x.status === 'pending'
              ? `<div class="share-acts">
                   <button class="btn btn-solid lr-act" type="button" data-id="${esc(x.id)}" data-act="approve">批准授权</button>
                   <button class="btn btn-quiet lr-act" type="button" data-id="${esc(x.id)}" data-act="reject">驳回</button>
                 </div>`
              : ''
          }
        </div>`;
        })
        .join('');
  }

  const ab = root.querySelector('#dl-alerts');
  if (ab) {
    const r = await api('/rights/alerts');
    const rows = r.ok ? r.rows || [] : [];
    if (!r.ok) ab.innerHTML = `<div class="empty">${esc(r.error || '读取失败')}</div>`;
    else if (!rows.length) ab.innerHTML = '<div class="empty">暂无超量下载告警</div>';
    else
      ab.innerHTML = rows
        .map(
          (x) => `<div class="share-row">
          <div class="share-meta"><b>${esc(x.scope || '-')}</b> · ${esc(x.role || '')} · 10 分钟内 ${Number(
            x.count
          )} 份 · ${esc(fmtDate(x.at))}</div>
          <div class="share-note">IP ${esc(x.ip || '-')} · 已冷却 ${Number(x.coldMin || 15)} 分钟</div>
        </div>`
        )
        .join('');
  }
}

async function renderDashboard() {
  if (!state.token) {
    // 上次是团队协作者：凭证到期/清了浏览器数据时先送到协作台登入，
    // 让他用「邀请链接 + 用户名」认回身份，而不是面对一张没有密码的表格
    location.hash = lastRole() === 'member' ? '#/member-login' : '#/login';
    return;
  }

  setTopbar('控制台');
  const me = await api('/auth/me');

  if (!routeStill('/dashboard')) return;

  if (!me.ok) {
    const wasMember = !!(state.identity && state.identity.role === 'member') || lastRole() === 'member';
    const errText = me.error || '登录状态已失效';
    clearSession();
    toast(errText);
    // 成员没有密码，登入入口在 /member-login；管理员继续去 /login
    location.hash = wasMember ? '#/member-login' : '#/login';
    return;
  }

  state.identity = me.identity;

  if (me.identity.role === 'platform') {
    await renderPlatformDashboard(me);
  } else if (me.identity.role === 'member') {
    await renderMemberDashboard(me);
  } else {
    await renderNodeDashboard(me);
  }
}

async function renderPlatformDashboard(me) {
  setTopbar(`已登录 · ${me.identity.name}`);
  const [r, stats, rp, au, cp] = await Promise.all([
    api('/nodes'),
    api('/stats'),
    api('/reports'),
    api('/audit'),
    api('/complaints')
  ]);
  if (!routeStill('/dashboard')) return;
  const nodes = r.ok ? r.nodes : [];
  const files = stats.ok ? Number(stats.files || 0) : 0;
  const examDocs = stats.ok ? Number(stats.exam || 0) : 0;
  const reports = rp.ok ? rp.rows || [] : [];
  const pendingReports = rp.ok ? Number(rp.pending || 0) : 0;
  const audit = au.ok ? au.rows || [] : [];
  const complaints = cp.ok ? cp.rows || [] : [];
  const openComplaints = cp.ok ? Number(cp.open || 0) : 0;
  const pendingNodes = nodes.filter((n) => (n.status || 'verified') === 'pending').length;

  const rows = nodes.length
    ? nodes
        .map(
          (n) => `
        <tr>
          <td class="mono">${esc(n.id)}</td>
          <td>${esc(n.school)}</td>
          <td>${esc(n.province)}</td>
          <td>${esc(n.grade)}</td>
          <td class="mono">${esc(fmtDate(n.createdAt))}</td>
          <td>${nodeBadge(n)}</td>
          <td>
            ${
              (n.status || 'verified') === 'pending'
                ? `<div class="review-box">
                     <button class="btn btn-solid node-review" type="button" data-id="${esc(n.id)}" data-decision="approve">通过</button>
                     <button class="btn btn-quiet node-review" type="button" data-id="${esc(n.id)}" data-decision="reject">驳回</button>
                   </div>`
                : (n.status || 'verified') === 'rejected'
                ? `<div class="review-box">
                     <button class="btn btn-quiet node-review" type="button" data-id="${esc(n.id)}" data-decision="approve">恢复认证</button>
                   </div>`
                : '<span class="ticket-meta">—</span>'
            }
          </td>
        </tr>`
        )
        .join('')
    : '';

  const reportHtml = reports.length
    ? reports
        .map(
          (t) => `
      <article class="ticket" data-id="${esc(t.id)}">
        <div class="ticket-head">
          <div>
            <h3 class="ticket-title">${esc(t.docTitle || '（资料已撤下）')}</h3>
            <p class="ticket-meta">${esc(t.reason || '')} · 举报人 ${esc((t.reporter && t.reporter.name) || '—')} · ${esc(
            fmtDateShort(t.createdAt)
          )}</p>
          </div>
          ${ticketBadge(t.status)}
        </div>
        ${t.detail ? `<p class="ticket-detail">${esc(t.detail)}</p>` : ''}
        ${
          t.status === 'pending' || t.status === 'reviewing'
            ? `<div class="ticket-act">
                 <button class="btn btn-quiet rp-act" type="button" data-id="${esc(t.id)}" data-act="reviewing">标记核查中</button>
                 <button class="btn btn-solid rp-act" type="button" data-id="${esc(t.id)}" data-act="resolved" data-remove="1">处理并撤下资料</button>
                 <button class="btn btn-quiet rp-act" type="button" data-id="${esc(t.id)}" data-act="resolved" data-remove="0">标记已处理</button>
                 <button class="btn btn-quiet rp-act" type="button" data-id="${esc(t.id)}" data-act="dismissed">不予处理</button>
               </div>`
            : ''
        }
      </article>`
        )
        .join('')
    : '<div class="empty">暂无待核查举报</div>';

  const complaintHtml = complaints.length
    ? complaints.map((t) => ticketOf('complaint', { ...t, canHandle: true })).join('')
    : '<div class="empty">暂无侵权投诉</div>';

  const auditHtml = audit.length
    ? `<ul class="audit-list">${audit
        .map((a) => `<li><b>${esc(a.kind)}</b> · ${esc(fmtDateShort(a.at))}<br>${esc(a.detail || '')}</li>`)
        .join('')}</ul>`
    : '<div class="empty">暂无风控记录</div>';

  setStage(`
    <div class="page">
      <a class="back" href="#/library">← 资料库</a>
      <div class="page-head">
        <h1 class="page-title">网站管理员控制台</h1>
        <p class="page-sub">当前身份：${esc(me.identity.name)} · 平台总览 · 节点认证与举报核查</p>
      </div>

      <div class="stat-row">
        <div class="stat-cell"><div class="stat-key">节点总数</div><div class="stat-num">${String(nodes.length).padStart(2, '0')}</div></div>
        <div class="stat-cell"><div class="stat-key">待认证节点</div><div class="stat-num">${String(pendingNodes).padStart(2, '0')}</div></div>
        <div class="stat-cell"><div class="stat-key">资料总量</div><div class="stat-num">${String(files).padStart(2, '0')}</div></div>
        <div class="stat-cell"><div class="stat-key">待核查举报</div><div class="stat-num">${String(pendingReports).padStart(2, '0')}</div></div>
        <div class="stat-cell"><div class="stat-key">待处理投诉</div><div class="stat-num">${String(openComplaints).padStart(2, '0')}</div></div>
      </div>

      <div class="page-head" style="margin-bottom:20px">
        <h2 class="page-title" style="font-size:clamp(1.3rem,2.4vw,1.7rem)">节点认证与清单</h2>
        <p class="page-sub">新创建的节点默认为待认证状态，仅可浏览与下载资料；通过认证后解锁上传与分享权限。</p>
      </div>

      ${
        nodes.length
          ? `<div class="table-wrap"><table class="nodes">
              <thead><tr><th>节点编号</th><th>学校</th><th>省份</th><th>年级</th><th>创建时间</th><th>状态</th><th>认证操作</th></tr></thead>
              <tbody>${rows}</tbody>
            </table></div>`
          : `<div class="empty">暂无节点 · 在首页创建第一个节点</div>`
      }

      <div class="fb-grid">
        <section>
          <div class="fb-head">
            <h2>举报核查队列</h2>
            <span>${pendingReports} 条待核查 / 共 ${reports.length} 条</span>
          </div>
          <div id="rp-list">${reportHtml}</div>
        </section>

        <section>
          <div class="fb-head">
            <h2>侵权投诉队列</h2>
            <span>${openComplaints} 条待处理 / 共 ${complaints.length} 条</span>
          </div>
          <div id="cp-list">${complaintHtml}</div>
        </section>

        <section>
          <div class="fb-head">
            <h2>风控与审计记录</h2>
            <span>最近 ${audit.length} 条</span>
          </div>
          ${auditHtml}
        </section>

        <section>
          <div class="fb-head">
            <h2>转载授权申请</h2>
            <span>通过后签发带许可编号的授权凭证</span>
          </div>
          <div id="lr-inbox"><div class="empty">正在读取…</div></div>
        </section>

        <section>
          <div class="fb-head">
            <h2>批量下载告警</h2>
            <span>10 分钟内超量下载会被冷却 15 分钟</span>
          </div>
          <div id="dl-alerts"><div class="empty">正在读取…</div></div>
        </section>

        <section>
          <div class="fb-head">
            <h2>公告发布</h2>
            <span>发一条只写一次存储，首页与 /announcements 同步</span>
          </div>
          <div id="ann-admin"><div class="empty">正在读取…</div></div>
        </section>

        <section>
          <div class="fb-head">
            <h2>站内私信</h2>
            <span>勾选「强制弹窗」后，对方进站会全屏看到并需确认</span>
          </div>
          <div id="dm-admin"><div class="empty">正在读取…</div></div>
        </section>

        <section>
          <div class="fb-head">
            <h2>上传区收件</h2>
            <span>WebDAV 上传区 · 每小时自动收一次</span>
          </div>
          <div id="dav-inbox"><div class="empty">正在读取…</div></div>
        </section>
      </div>

      ${mailBoxHtml()}

      <div class="wizard-actions" style="margin-top:32px">
        <a class="btn btn-solid" href="#/library/upload">上传资料<span class="btn-glyph" aria-hidden="true">↑</span></a>
        <a class="btn btn-ghost" href="#/library">进入资料库</a>
        <a class="btn btn-quiet" href="#/fingerprints">资料指纹矩阵</a>
        <a class="btn btn-quiet" href="#/feedback">反馈中心</a>
        <a class="btn btn-quiet" href="/changelog">更新日志</a>
        <a class="btn btn-quiet" href="/help">帮助中心</a>
        <a class="btn btn-quiet" href="#/create">创建新节点</a>
        <button class="btn btn-quiet" type="button" id="logout">退出登录</button>
      </div>
    </div>
  `);

  mountRightsPanels($('.page'));
  mountAnnouncePanel($('.page'));
  mountDmAdminPanel($('.page'));
  mountDavInbox($('.page'));
  mountMailBox();

  $('.page').addEventListener('click', async (e) => {
    const rv = e.target.closest('.node-review');
    if (rv) {
      const id = rv.dataset.id;
      const decision = rv.dataset.decision;
      let note = '';
      if (decision === 'reject') {
        note = window.prompt('请填写驳回原因（会展示给节点管理员）', '') ?? null;
        if (note === null) return;
        if (!note.trim()) {
          toast('驳回需要填写原因');
          return;
        }
      }
      rv.disabled = true;
      const res = await api(`/nodes/${encodeURIComponent(id)}/review`, {
        method: 'POST',
        body: { decision, note: note.trim() }
      });
      rv.disabled = false;
      toast(res.ok ? (decision === 'approve' ? '已通过认证' : '已驳回该节点') : res.error || '操作失败');
      if (res.ok) renderDashboard();
      return;
    }

    const lrAct = e.target.closest('.lr-act');
    if (lrAct) {
      const id = lrAct.dataset.id;
      const action = lrAct.dataset.act;
      let note = '';
      if (action === 'reject') {
        note = window.prompt('请填写驳回原因（会展示给申请人）', '') ?? null;
        if (note === null) return;
        if (note.trim().length < 2) {
          toast('驳回需要填写原因（至少 2 字）');
          return;
        }
      }
      lrAct.disabled = true;
      const res = await api(`/license-requests/${encodeURIComponent(id)}`, {
        method: 'POST',
        body: { action, note: note.trim() }
      });
      lrAct.disabled = false;
      if (!res.ok) {
        toast(res.error || '操作失败');
        return;
      }
      toast(res.msg || '已更新授权申请');
      mountRightsPanels($('.page'));
      return;
    }

    const act = e.target.closest('.rp-act');
    if (act) {
      const id = act.dataset.id;
      const action = act.dataset.act;
      const removeDoc = act.dataset.remove === '1';
      if (removeDoc && !window.confirm('确认同时撤下该资料？文件将从存储中删除。')) return;
      if (action === 'dismissed' && !window.confirm('确认标记为不予处理？')) return;
      act.disabled = true;
      const res = await api(`/reports/${encodeURIComponent(id)}`, {
        method: 'POST',
        body: { action, removeDoc }
      });
      act.disabled = false;
      toast(res.ok ? '已更新举报状态' : res.error || '操作失败');
      if (res.ok) renderDashboard();
      return;
    }

    const cmp = e.target.closest('.cmp-act');
    if (cmp) {
      const id = cmp.dataset.id;
      const action = cmp.dataset.act;
      const removeDoc = action === 'resolved' && window.confirm('确认同时撤下该资料？文件将从存储中删除。');
      if (action === 'resolved' && !removeDoc && !window.confirm('不撤下资料，仅标记为已处理？')) return;
      let note = '';
      if (action !== 'reviewing') {
        note = window.prompt('给投诉人的处理说明（必填）', '') ?? null;
        if (note === null) return;
        if (!note.trim()) {
          toast('请填写处理说明');
          return;
        }
      }
      cmp.disabled = true;
      const res = await api(`/complaints/${encodeURIComponent(id)}`, {
        method: 'POST',
        body: { action, note: note.trim(), removeDoc: !!removeDoc }
      });
      cmp.disabled = false;
      toast(res.ok ? '已更新投诉状态' : res.error || '操作失败');
      if (res.ok) renderDashboard();
    }
  });

  $('#logout').addEventListener('click', () => {
    clearSession();
    toast('已退出登录');
    location.hash = '#/';
  });
}

async function renderNodeDashboard(me) {
  const n = me.node;
  if (!n) {
    clearSession();
    location.hash = '#/login';
    return;
  }

  setTopbar(`已登录 · ${n.school}`);

  let mine = { ok: false, docs: [], total: 0 };
  const [mineRes, ib, teamRes] = await Promise.all([
    api('/library/mine'),
    api('/issues/inbox'),
    api('/team/members')
  ]);
  if (mineRes.ok) mine = mineRes;
  const inboxOpen = ib.ok ? Number(ib.open || 0) : 0;
  const verified = n.verified !== false && (n.status || 'verified') === 'verified';

  /* 团队协作名单：节点从"一个人的后台"变成"一个小组的工作台" */
  const team = teamRes.ok ? teamRes : { members: [], maxMembers: 30 };
  const members = team.members || [];
  const memberHtml = members.length
    ? members
        .map(
          (m) => `
        <article class="ticket">
          <div class="ticket-head">
            <b>${esc(m.name)}</b>
            <span class="mono">${esc(m.id)}</span>
          </div>
          <div class="ticket-meta">加入于 ${esc(fmtDate(m.createdAt))} · 最近活跃 ${esc(fmtDate(m.lastSeenAt || m.createdAt))}</div>
          <div class="ticket-act">
            <button class="btn btn-quiet team-remove" type="button" data-id="${esc(m.id)}" data-name="${esc(m.name)}">取消协作</button>
          </div>
        </article>`
        )
        .join('')
    : '<div class="empty">还没有协作成员 · 生成一条邀请链接，发到备课组或年级组群里即可</div>';

  const listHtml = mine.docs.length
    ? mine.docs.map(docCard).join('')
    : '<div class="empty">本节点暂无资料 · 点击下方按钮上传</div>';

  setStage(`
    <div class="page">
      <a class="back" href="#/library">← 资料库</a>
      <div class="page-head">
        <h1 class="page-title">节点后台</h1>
        <p class="page-sub">${esc(n.school)} · ${esc(n.province)} · ${esc(n.grade)}</p>
      </div>

      <div class="stat-row">
        <div class="stat-cell"><div class="stat-key">节点编号</div><div class="stat-num mono" style="font-size:1.25rem">${esc(n.id)}</div></div>
        <div class="stat-cell"><div class="stat-key">协作成员</div><div class="stat-num">${String(members.length).padStart(2, '0')}</div></div>
        <div class="stat-cell"><div class="stat-key">本节点资料</div><div class="stat-num">${String(mine.total || mine.docs.length).padStart(2, '0')}</div></div>
        <div class="stat-cell"><div class="stat-key">待处理反馈</div><div class="stat-num">${String(inboxOpen).padStart(2, '0')}</div></div>
        <div class="stat-cell"><div class="stat-key">认证状态</div><div class="stat-num" style="font-size:1.1rem">${nodeBadge(n)}</div></div>
      </div>

      ${
        verified
          ? ''
          : `<p class="notice-warn">${esc(n.statusMsg || '')}${
              n.statusNote ? `<br>网站管理员备注：${esc(n.statusNote)}` : ''
            }<br>如需补充材料或说明情况，可在「反馈中心」查看处理进度，或联系网站管理员。</p>`
      }

      <div class="page-head" style="margin-bottom:20px">
        <h2 class="page-title" style="font-size:clamp(1.3rem,2.4vw,1.7rem)">团队协作</h2>
        <p class="page-sub">节点就是一个团队。一键生成邀请链接发给同事，对方打开后只需填一个用户名即可加入，不用注册、不用密码、不占学校名额。协作成员可以查阅资料库、下载资料、上传资料；撤下资料、生成分享链接、处理举报与侵权投诉、审批转载授权仍由节点管理员负责。</p>
      </div>

      <div class="wizard-actions" style="margin-bottom:22px">
        <button class="btn btn-solid" type="button" id="team-invite">一键生成邀请链接<span class="btn-glyph" aria-hidden="true">→</span></button>
        <button class="btn btn-quiet" type="button" id="team-rotate">重置全部邀请链接</button>
      </div>

      <div class="fb-grid" style="margin-top:0">
        <section>
          <div class="fb-head">
            <h2>协作成员（${members.length}${team.maxMembers ? ` / ${team.maxMembers}` : ''}）</h2>
            <span>仅可查阅、下载、上传</span>
          </div>
          <div id="team-members">${memberHtml}</div>
        </section>
      </div>

      ${mailBoxHtml()}

      <div class="page-head" style="margin-bottom:20px">
        <h2 class="page-title" style="font-size:clamp(1.3rem,2.4vw,1.7rem)">资料管理</h2>
        <p class="page-sub">你上传的资料将进入公共资料库，按地区与年级归档，分为学习资料与题库；下载者会在下载前看到你填写的原始出处。相同内容的资料只会展示一份，其余记为副本。</p>
      </div>

      <div class="lib-list" id="my-docs">${listHtml}</div>

      <div class="fb-grid" style="margin-top:26px">
        <section>
          <div class="fb-head">
            <h2>转载授权申请</h2>
            <span>其他教师申请转载或改编本节点资料</span>
          </div>
          <div id="lr-inbox"><div class="empty">正在读取…</div></div>
        </section>
      </div>

      <div class="wizard-actions" style="margin-top:32px">
        <a class="btn btn-solid" href="#/library/upload">上传资料<span class="btn-glyph" aria-hidden="true">↑</span></a>
        <a class="btn btn-ghost" href="#/feedback">反馈中心${inboxOpen ? `（${inboxOpen}）` : ''}</a>
        <a class="btn btn-quiet" href="#/n/${encodeURIComponent(n.id)}">查看节点公开页</a>
        <button class="btn btn-quiet" type="button" id="logout">退出登录</button>
      </div>
    </div>
  `);

  bindDownloadGate();
  mountRightsPanels($('.page'));
  bindLicenseActs($('.page'));
  bindTeamPanel();
  mountMailBox();

  $('#my-docs').addEventListener('click', async (e) => {
    const dlBtn = e.target.closest('.doc-dl');
    if (dlBtn) {
      const doc = mine.docs.find((x) => x.id === dlBtn.dataset.id);
      if (doc) openDownloadGate(doc);
      return;
    }
    const shareBtn = e.target.closest('.doc-share');
    if (shareBtn) {
      const doc = mine.docs.find((x) => x.id === shareBtn.dataset.id);
      if (doc) openShareSheet(doc);
      return;
    }
    const delBtn = e.target.closest('.doc-del');
    if (delBtn) {
      const title = delBtn.dataset.title || '该资料';
      if (!window.confirm(`确认撤下「${title}」？文件将从平台存储中删除，下载链接随即失效。`)) return;
      const res = await api(`/library/${encodeURIComponent(delBtn.dataset.id)}`, { method: 'DELETE' });
      toast(res.ok ? '已撤下该资料' : res.error || '撤下失败');
      if (res.ok) renderDashboard();
    }
  });

  $('#logout').addEventListener('click', () => {
    clearSession();
    toast('已退出登录');
    location.hash = '#/';
  });
}

/* 通知邮箱：与自建邮箱系统互通 ------------------------------ */
/* 绑定关系与验证码全部落在 R2（mailbind: / mailcode:），不消耗 KV 写入额度。
   绑定成功后，站内私信、审核结果这类重要提醒可以顺带发到这个邮箱。 */

function mailBoxHtml() {
  return `
      <div class="fb-grid" style="margin-top:26px" id="notice-mail">
        <section>
          <div class="fb-head">
            <h2>通知邮箱</h2>
            <span>与自建邮箱系统互通</span>
          </div>
          <div id="notice-mail-body"><div class="empty">正在读取绑定状态…</div></div>
        </section>
      </div>`;
}

async function mountMailBox() {
  const box = $('#notice-mail-body');
  if (!box) return;
  const r = await api('/mail/status');
  if (!r.ok) {
    box.innerHTML = `<div class="empty">${esc(r.error || '读取绑定状态失败，请刷新重试')}</div>`;
    return;
  }
  if (!r.channel) {
    box.innerHTML = '<div class="empty">邮件通道尚未配置，暂时无法绑定通知邮箱</div>';
    return;
  }
  if (!r.bound) {
    box.innerHTML = `
      <p class="sheet-hint">绑定后，站内私信、资料审核结果这类重要提醒会同时发到这个邮箱；换设备、清浏览器数据都不会漏。</p>
      <div class="wizard-actions" style="border-top:none;margin:0;padding-top:0">
        <button class="btn btn-solid" type="button" id="mail-bind">绑定通知邮箱</button>
      </div>`;
    $('#mail-bind').addEventListener('click', () => openMailBindSheet(''));
    return;
  }

  const prefs = r.prefs || { dm: true, ann: true, sys: true, upd: true, feed: true };
  box.innerHTML = `
    <p class="sheet-hint">已绑定 <b>${esc(r.emailMasked)}</b> · 验证于 ${esc(fmtDate(r.verifiedAt))}</p>
    <div class="sheet-field" style="margin-top:16px">
      <span class="sheet-label">提醒项目</span>
      <div class="wizard-actions" style="border-top:none;margin:0;padding:0;flex-wrap:wrap" id="mail-prefs">
        ${[
          ['dm', '私信到达'],
          ['ann', '公告推送'],
          ['sys', '资料与账号'],
          ['upd', '资料更新提醒'],
          ['feed', '新资料订阅']
        ]
          .map(
            ([k, label]) =>
              `<button class="btn ${prefs[k] ? 'btn-solid' : 'btn-quiet'}" type="button" data-pref="${k}" data-on="${
                prefs[k] ? '1' : '0'
              }">${label}</button>`
          )
          .join('')}
      </div>
      <p class="sheet-hint">点一下即可开关，立即生效；关掉只是在邮箱里静默，站内消息照旧。</p>
      <p class="sheet-hint">资料更新提醒：你下载过的资料被上传者更新版本时，会收到一封新版本通知。</p>
    </div>
    <div class="sheet-field" style="margin-top:18px">
      <span class="sheet-label">新资料订阅</span>
      <p class="sheet-hint" id="feed-summary">关注年级 / 资料类型 / 学科关键词，命中条件的新资料入库后会发到这个邮箱；条件可随时改。</p>
      <div class="wizard-actions" style="border-top:none;margin:0;padding:0">
        <button class="btn btn-quiet" type="button" id="feed-open">设置订阅条件</button>
        <button class="btn btn-quiet" type="button" id="feed-clear">取消订阅</button>
      </div>
    </div>
    <div class="wizard-actions" style="border-top:none;margin:0;padding-top:0">
      <button class="btn btn-solid" type="button" id="mail-test">发一封测试邮件</button>
      <button class="btn btn-quiet" type="button" id="mail-rebind">换绑邮箱</button>
      <button class="btn btn-quiet" type="button" id="mail-unbind">解绑</button>
    </div>`;

  $('#mail-prefs').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-pref]');
    if (!btn || btn.disabled) return;
    const key = btn.dataset.pref;
    const next = btn.dataset.on !== '1';
    btn.disabled = true;
    const payload = {};
    payload[key] = next;
    const t = await api('/mail/prefs', { method: 'POST', body: payload });
    btn.disabled = false;
    if (!t.ok) {
      toast(t.error || '设置失败，请稍后重试');
      return;
    }
    btn.dataset.on = next ? '1' : '0';
    btn.className = 'btn ' + (next ? 'btn-solid' : 'btn-quiet');
    toast(next ? '已开启该提醒' : '已关闭该提醒');
  });

  $('#mail-test').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '正在发送…';
    const t = await api('/mail/test', { method: 'POST', body: {} });
    btn.disabled = false;
    btn.textContent = '发一封测试邮件';
    toast(t.ok ? `测试邮件已发到 ${t.emailMasked || '你的邮箱'}` : t.error || '发送失败，请稍后重试');
  });

  $('#mail-rebind').addEventListener('click', () => openMailBindSheet(''));

  $('#feed-open').addEventListener('click', () => openFeedSheet());

  $('#feed-clear').addEventListener('click', async () => {
    if (!window.confirm('取消后不再收到新资料订阅邮件，站内消息与其他提醒不受影响。确认取消？')) return;
    const t = await api('/mail/feed', { method: 'POST', body: { off: true } });
    toast(t.ok ? '已取消新资料订阅' : t.error || '取消失败');
    if (t.ok) mountMailBox();
  });

  /* 订阅条件单独取一次：只影响一行提示文案，失败就不显示，不打扰用户 */
  api('/mail/feed')
    .then((f) => {
      const el = $('#feed-summary');
      if (!el || !f.ok) return;
      const g = f.feed || {};
      const on = !!(g.grade || g.subject || (g.kind && g.kind !== 'any'));
      el.textContent = on
        ? `当前订阅：${f.label}。命中条件的新资料入库后会发到这个邮箱。`
        : '还没有设置订阅条件，点「设置订阅条件」选年级 / 资料类型 / 学科。';
      const clr = $('#feed-clear');
      if (clr) clr.disabled = !on;
    })
    .catch(() => {});

  $('#mail-unbind').addEventListener('click', async () => {
    if (!window.confirm('解绑后不再收到邮件提醒，站内消息不受影响。确认解绑？')) return;
    const t = await api('/mail/unbind', { method: 'POST', body: {} });
    toast(t.ok ? '已解绑通知邮箱' : t.error || '解绑失败');
    if (t.ok) mountMailBox();
  });
}

/* 新资料订阅：只填自己关心的年级 / 类型 / 学科，命中条件的新资料入库后发一封邮件 */
async function openFeedSheet() {
  const r = await api('/mail/feed');
  if (!r.ok) {
    if (r.bound === false) {
      openMailBindSheet('');
      toast('先绑定通知邮箱，才能订阅新资料');
      return;
    }
    toast(r.error || '读取订阅设置失败，请稍后重试');
    return;
  }

  const feed = r.feed || {};
  const curGrade = feed.grade || '';
  const curKind = feed.kind || '';
  const curSubject = feed.subject || '';
  const gradeGroups = ((state.meta && state.meta.grades) || [])
    .map(
      (g) =>
        `<optgroup label="${esc(g.group)}">${g.items
          .map((i) => `<option value="${esc(i)}"${i === curGrade ? ' selected' : ''}>${esc(i)}</option>`)
          .join('')}</optgroup>`
    )
    .join('');
  const kindOpts = [
    ['', '全部类型'],
    ['study', '学习资料'],
    ['exam', '题库']
  ]
    .map(([v, t]) => `<option value="${v}"${v === curKind ? ' selected' : ''}>${t}</option>`)
    .join('');

  openSheet({
    title: '订阅新资料',
    body: `
      <p class="sheet-hint">三项至少填一项。只选年级，这个年级的新资料都会推给你；再加学科关键词，只推标题、出处、备注或文件名里带这个词的资料。</p>
      <div class="sheet-field">
        <span class="sheet-label">年级</span>
        <select class="input" id="feed-grade">
          <option value="">不限年级</option>
          <option value="通用"${curGrade === '通用' ? ' selected' : ''}>通用</option>
          ${gradeGroups}
        </select>
      </div>
      <div class="sheet-field">
        <span class="sheet-label">资料类型</span>
        <select class="input" id="feed-kind">${kindOpts}</select>
      </div>
      <div class="sheet-field">
        <span class="sheet-label">学科关键词</span>
        <input class="input" id="feed-subject" type="text" maxlength="20" placeholder="如 数学 / 物理 / 英语" value="${esc(curSubject)}" spellcheck="false">
      </div>
      <p class="sheet-hint">${curGrade || curKind || curSubject ? `当前订阅：${esc(r.label || '')}` : '当前还没有设置订阅条件。'}</p>
      <p class="sheet-hint">新资料入库时按条件发信，每份资料最多推一次；上传区批量入库的资料不推，免得刷屏。</p>`,
    foot: `<button class="btn btn-solid" type="button" id="feed-save">保存订阅</button><button class="btn btn-quiet" type="button" id="sheet-cancel">关闭</button>`,
    onMount() {
      const save = $('#feed-save');
      save.addEventListener('click', async () => {
        const payload = {
          grade: $('#feed-grade').value,
          kind: $('#feed-kind').value,
          subject: $('#feed-subject').value.trim()
        };
        if (!payload.grade && !payload.kind && !payload.subject) {
          toast('至少选一个年级、类型或填学科关键词');
          return;
        }
        save.disabled = true;
        const t = await api('/mail/feed', { method: 'POST', body: payload });
        save.disabled = false;
        if (!t.ok) {
          toast(t.error || '保存失败，请稍后重试');
          return;
        }
        toast(`已订阅：${t.label}`);
        closeSheet();
        mountMailBox();
      });
    }
  });
}

function openMailBindSheet(prefill) {
  openSheet({
    title: '绑定通知邮箱',
    body: `
      <p class="sheet-hint">验证码由站内自建邮箱系统发出，10 分钟内有效；同一账号 60 秒内只能发送一次。</p>
      <div class="sheet-field">
        <span class="sheet-label">邮箱地址</span>
        <input class="input" id="mb-email" type="email" maxlength="100" placeholder="name@example.com" value="${esc(prefill || '')}" spellcheck="false" autocomplete="email">
      </div>
      <div id="mb-step2" hidden>
        <div class="sheet-field">
          <span class="sheet-label">验证码</span>
          <input class="input" id="mb-code" inputmode="numeric" maxlength="6" placeholder="6 位数字" spellcheck="false" autocomplete="one-time-code">
        </div>
      </div>
      <div id="mb-out"></div>`,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">取消</button>
           <button class="btn btn-solid" type="button" id="mb-send">发送验证码</button>
           <button class="btn btn-solid" type="button" id="mb-ok" hidden>确认绑定</button>`,
    onMount: () => {
      const out = $('#mb-out');
      const sendBtn = $('#mb-send');
      const okBtn = $('#mb-ok');
      const emailEl = $('#mb-email');
      const codeEl = $('#mb-code');
      const step2 = $('#mb-step2');

      sendBtn.addEventListener('click', async () => {
        const email = (emailEl.value || '').trim();
        if (!email) {
          out.innerHTML = '<p class="share-note">请先填写邮箱地址</p>';
          return;
        }
        sendBtn.disabled = true;
        out.innerHTML = '<p class="share-note">正在发送验证码…</p>';
        const r = await api('/mail/bind/request', { method: 'POST', body: { email } });
        sendBtn.disabled = false;
        if (!r.ok) {
          out.innerHTML = `<p class="share-note">${esc(r.error || '发送失败，请稍后重试')}</p>`;
          return;
        }
        step2.hidden = false;
        okBtn.hidden = false;
        emailEl.readOnly = true;
        out.innerHTML = `<p class="share-note">验证码已发到 ${esc(r.emailMasked || '')}，${Math.round(
          Number(r.ttl || 600) / 60
        )} 分钟内有效</p>`;
        codeEl.focus();
      });

      const verify = async () => {
        const code = (codeEl.value || '').replace(/\D/g, '');
        if (code.length !== 6) {
          out.innerHTML = '<p class="share-note">请填入 6 位数字验证码</p>';
          return;
        }
        okBtn.disabled = true;
        out.innerHTML = '<p class="share-note">正在校验…</p>';
        const r = await api('/mail/bind/verify', { method: 'POST', body: { code } });
        okBtn.disabled = false;
        if (!r.ok) {
          out.innerHTML = `<p class="share-note">${esc(r.error || '验证失败')}</p>`;
          return;
        }
        closeSheet();
        toast(`已绑定通知邮箱 ${r.emailMasked || ''}`);
        mountMailBox();
      };

      okBtn.addEventListener('click', verify);
      codeEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') verify();
      });
      emailEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') sendBtn.click();
      });
    }
  });
}

/* 节点管理员忘记密码：验证码发到该节点后台绑定的通知邮箱，两步完成重置 */
function openFindbackSheet(prefill) {
  openSheet({
    title: '重置节点管理员密码',
    body: `
      <p class="sheet-hint">验证码会发到该节点在后台绑定的通知邮箱，15 分钟内有效；没绑定邮箱的节点请找网站管理员处理。</p>
      <div class="sheet-field">
        <span class="sheet-label">节点编号 / 学校全称</span>
        <input class="input" id="fb-id" maxlength="60" placeholder="ARK-XXXXXX 或 学校全称"
               value="${esc(prefill || '')}" spellcheck="false" autocomplete="off">
      </div>
      <div id="fb-step2" hidden>
        <div class="sheet-field">
          <span class="sheet-label">验证码</span>
          <input class="input" id="fb-code" inputmode="numeric" maxlength="6" placeholder="6 位数字"
                 spellcheck="false" autocomplete="one-time-code">
        </div>
        <div class="sheet-field">
          <span class="sheet-label">新密码</span>
          <input class="input" id="fb-pwd" type="password" maxlength="64" placeholder="至少 8 位"
                 autocomplete="new-password">
        </div>
        <div class="sheet-field">
          <span class="sheet-label">再输一次</span>
          <input class="input" id="fb-pwd2" type="password" maxlength="64" placeholder="确认新密码"
                 autocomplete="new-password">
        </div>
      </div>
      <div id="fb-out"></div>`,
    foot: `<button class="btn btn-quiet" type="button" id="sheet-cancel">取消</button>
           <button class="btn btn-solid" type="button" id="fb-send">发送验证码</button>
           <button class="btn btn-solid" type="button" id="fb-ok" hidden>重置密码</button>`,
    onMount: () => {
      const out = $('#fb-out');
      const sendBtn = $('#fb-send');
      const okBtn = $('#fb-ok');
      const idEl = $('#fb-id');
      const codeEl = $('#fb-code');
      const pwdEl = $('#fb-pwd');
      const pwd2El = $('#fb-pwd2');
      const step2 = $('#fb-step2');

      sendBtn.addEventListener('click', async () => {
        const identifier = (idEl.value || '').trim();
        if (!identifier) {
          out.innerHTML = '<p class="share-note">请先填写节点编号或学校全称</p>';
          return;
        }
        sendBtn.disabled = true;
        out.innerHTML = '<p class="share-note">正在发送验证码…</p>';
        const r = await api('/mail/findback/request', { method: 'POST', body: { identifier } });
        sendBtn.disabled = false;
        if (!r.ok) {
          out.innerHTML = `<p class="share-note">${esc(r.error || '发送失败，请稍后重试')}</p>`;
          return;
        }
        step2.hidden = false;
        okBtn.hidden = false;
        idEl.readOnly = true;
        sendBtn.textContent = '重新发送';
        out.innerHTML = `<p class="share-note">验证码已发到 ${esc(r.emailMasked || '')}，${Math.round(
          Number(r.ttl || 900) / 60
        )} 分钟内有效</p>`;
        codeEl.focus();
      });

      const submit = async () => {
        const identifier = (idEl.value || '').trim();
        const code = (codeEl.value || '').replace(/\D/g, '');
        const password = pwdEl.value || '';
        const again = pwd2El.value || '';
        if (code.length !== 6) {
          out.innerHTML = '<p class="share-note">请填入 6 位数字验证码</p>';
          return;
        }
        if (password.length < 8) {
          out.innerHTML = '<p class="share-note">新密码至少 8 位</p>';
          return;
        }
        if (password !== again) {
          out.innerHTML = '<p class="share-note">两次输入的密码不一致</p>';
          return;
        }
        okBtn.disabled = true;
        out.innerHTML = '<p class="share-note">正在重置…</p>';
        const r = await api('/mail/findback/verify', {
          method: 'POST',
          body: { identifier, code, password }
        });
        okBtn.disabled = false;
        if (!r.ok) {
          out.innerHTML = `<p class="share-note">${esc(r.error || '重置失败')}</p>`;
          return;
        }
        closeSheet();
        toast('密码已重置，请用新密码登录');
      };

      okBtn.addEventListener('click', submit);
      pwd2El.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submit();
      });
      idEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') sendBtn.click();
      });
    }
  });
}

/* 节点后台：团队协作（邀请链接 / 成员名单） ------------------- */

function bindTeamPanel() {
  const invite = $('#team-invite');
  if (invite) {
    invite.addEventListener('click', async () => {
      invite.disabled = true;
      const r = await api('/team/invite', { method: 'POST', body: {} });
      invite.disabled = false;
      if (!r.ok) {
        toast(r.error || '生成邀请链接失败');
        return;
      }
      openInviteSheet(r);
    });
  }

  const rotate = $('#team-rotate');
  if (rotate) {
    rotate.addEventListener('click', async () => {
      if (!window.confirm('重置后，此前发出的所有邀请链接会立刻失效，已经加入的成员不受影响。确认重置？')) return;
      rotate.disabled = true;
      const r = await api('/team/rotate', { method: 'POST', body: {} });
      rotate.disabled = false;
      toast(r.ok ? r.msg || '旧的邀请链接已全部失效' : r.error || '重置失败');
    });
  }

  const box = $('#team-members');
  if (box) {
    box.addEventListener('click', async (e) => {
      const btn = e.target.closest('.team-remove');
      if (!btn) return;
      const name = btn.dataset.name || '该成员';
      if (!window.confirm(`确认取消「${name}」的协作权限？对方之后无法再用原登录态进入本节点。`)) return;
      btn.disabled = true;
      const r = await api(`/team/members/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE', body: {} });
      btn.disabled = false;
      toast(r.ok ? r.msg || '已取消协作权限' : r.error || '操作失败');
      if (r.ok) renderDashboard();
    });
  }
}

/* 邀请链接面板：一条链接、一次复制，发到群里就完事 */
function openInviteSheet(r) {
  const url = r.url || '';
  const school = (r.node && r.node.school) || '本节点';
  openSheet({
    title: '邀请成员加入节点协作',
    body: `
      <p class="page-sub">把这条链接发到备课组或年级组群里。对方打开后只需要填一个用户名就能进来，不用注册、不用密码、不用等审核。</p>
      <div class="notice-warn" style="margin-top:14px">
        <b>${esc(school)}</b> · 链接有效期至 ${esc(r.expText || '—')}<br>
        协作成员可以查阅资料库、下载资料、上传资料；不能撤下资料、不能生成分享链接、不能处理举报与侵权投诉。
      </div>
      <p class="page-sub" style="margin-top:16px;word-break:break-all">${esc(url)}</p>
      <div class="wizard-actions" style="margin-top:14px">
        <button class="btn btn-solid" type="button" id="iv-copy">复制邀请链接</button>
        <a class="btn btn-quiet" href="${esc(url)}" target="_blank" rel="noopener">预览邀请页</a>
      </div>
      <p class="page-sub" style="margin-top:12px">当前成员 ${Number(r.memberCount || 0)} / ${Number(r.maxMembers || 30)} 人。链接被外传时，点「重置全部邀请链接」即可让旧链接立刻失效。</p>
    `,
    foot: '<button class="btn btn-quiet" type="button" id="sheet-cancel">关闭</button>',
    onMount: () => {
      const btn = $('#iv-copy');
      if (!btn) return;
      btn.addEventListener('click', async () => {
        const ok = await copyText(url);
        if (!ok) toast('复制失败，请手动选中链接复制');
      });
    }
  });
}

/* 团队协作者后台：只给查阅、下载、上传三件事 --------------- */

async function renderMemberDashboard(me) {
  const n = me.node || {};
  const name = me.identity.name || '协作者';
  setTopbar(`已登录 · ${name}`);

  const [mineRes] = await Promise.all([api('/library/mine')]);
  const mine = mineRes.ok ? mineRes : { docs: [], total: 0 };
  const docs = mine.docs || [];
  const listHtml = docs.length
    ? docs.map(docCard).join('')
    : '<div class="empty">你还没有上传过资料 · 点击下方按钮上传第一份</div>';

  setStage(`
    <div class="page">
      <a class="back" href="#/library">← 资料库</a>
      <div class="page-head">
        <h1 class="page-title">团队协作</h1>
        <p class="page-sub">${esc(name)} · ${esc(n.school || me.identity.nodeSchool || '节点')} · ${esc(
    me.identity.roleLabel || '团队协作者'
  )}</p>
      </div>

      <div class="stat-row">
        <div class="stat-cell"><div class="stat-key">协作节点</div><div class="stat-num mono" style="font-size:1.15rem">${esc(n.id || me.identity.nodeId || '—')}</div></div>
        <div class="stat-cell"><div class="stat-key">我的上传</div><div class="stat-num">${String(mine.total || docs.length).padStart(2, '0')}</div></div>
        <div class="stat-cell"><div class="stat-key">可用权限</div><div class="stat-num" style="font-size:1rem">查阅 · 下载 · 上传</div></div>
      </div>

      <div class="notice-warn">
        你的身份是<b>团队协作者</b>。撤下资料、生成分享链接、处理举报与侵权投诉、审批转载授权由节点管理员负责；如需下架某份资料，请在资料卡片上「举报」或联系节点管理员。
      </div>

      <div class="notice">
        <b>下次怎么进来</b>：本机会记住你 30 天，期间打开就是协作台。凭证到期、换设备或清了浏览器数据后，到 <a href="#/member-login">团队协作者登入</a> 填写「节点邀请链接 + 用户名 <b>${esc(name)}</b>」就能回到这个身份，不需要密码，资料与上传记录都还在。
      </div>

      <div class="page-head" style="margin-bottom:20px">
        <h2 class="page-title" style="font-size:clamp(1.3rem,2.4vw,1.7rem)">我上传的资料</h2>
        <p class="page-sub">这些资料已经进入本节点的公共资料库，同一份资料只会展示一次。你可以上传新版，但不能撤下它。</p>
      </div>

      <div class="lib-list" id="my-docs">${listHtml}</div>

      ${mailBoxHtml()}

      <div class="wizard-actions" style="margin-top:32px">
        <a class="btn btn-solid" href="#/library/upload">上传资料<span class="btn-glyph" aria-hidden="true">↑</span></a>
        <a class="btn btn-ghost" href="#/library">进入资料库</a>
        <a class="btn btn-quiet" href="#/n/${encodeURIComponent(n.id || me.identity.nodeId || '')}">查看节点公开页</a>
        <button class="btn btn-quiet" type="button" id="member-leave">退出协作</button>
      </div>
    </div>
  `);

  bindDownloadGate();
  mountMailBox();

  const box = $('#my-docs');
  if (box) {
    box.addEventListener('click', async (e) => {
      const dlBtn = e.target.closest('.doc-dl');
      if (dlBtn) {
        const doc = docs.find((x) => x.id === dlBtn.dataset.id);
        if (doc) openDownloadGate(doc);
        return;
      }
      const rpBtn = e.target.closest('.doc-replace');
      if (rpBtn) {
        const doc = docs.find((x) => x.id === rpBtn.dataset.id);
        if (doc) openReplaceSheet(doc);
        return;
      }
    });
  }

  const leave = $('#member-leave');
  if (leave) {
    leave.addEventListener('click', async () => {
      if (!window.confirm('退出后需要重新拿到邀请链接才能再次加入协作，确认退出？')) return;
      const r = await api('/team/leave', { method: 'POST', body: {} });
      toast(r.ok ? r.msg || '已退出该节点的团队协作' : r.error || '退出失败');
      if (r.ok) {
        clearSession();
        // 主动退出就把这条入群凭证一起忘掉，下次要重新向管理员要链接
        try {
          localStorage.removeItem('ark.role');
          localStorage.removeItem('ark.team.invite');
          localStorage.removeItem('ark.team.name');
        } catch {}
        location.hash = '#/';
      }
    });
  }
}

/* 邀请落地页：填个用户名就进来 ------------------------------ */

async function renderJoinPage(token) {
  setTopbar('加入节点协作');
  const info = await api(`/team/invite/${encodeURIComponent(token)}`);

  if (!info.ok) {
    setStage(`
      <div class="share-page">
        <div class="share-card">
          <p class="kicker">逆流 · 方舟 · 节点团队协作</p>
          <h1 class="share-title">邀请链接不可用</h1>
          <p class="page-sub">${esc(info.error || '链接无效或已过期，请让节点管理员重新生成一条')}</p>
          <div class="wizard-actions" style="margin-top:20px">
            <a class="btn btn-solid" href="#/">返回首页</a>
          </div>
        </div>
      </div>
    `);
    return;
  }

  const node = info.node || {};
  const full = !!info.full;

  setStage(`
    <div class="share-page">
      <div class="share-card">
        <p class="kicker">逆流 · 方舟 · 节点团队协作</p>
        <h1 class="share-title">加入「${esc(node.school || '节点')}」</h1>
        <p class="page-sub">${
          full
            ? '该节点的协作成员已满，请联系节点管理员移除不再协作的成员后再加入。'
            : '填一个用户名就能进入协作，不用注册、不用密码、不用邮箱。'
        }</p>

        ${
          full
            ? ''
            : `<div class="field" style="margin-top:22px">
                 <label class="field-label" for="join-name">你的用户名</label>
                 <input class="input" id="join-name" type="text" maxlength="16" placeholder="例如：李老师 / 高一数学-王" autocomplete="off">
                 <p class="field-hint">成员名单里显示这个名字，建议用真名或学科+姓氏，方便同事辨认。下次用同一个名字还能回到原来的身份。</p>
               </div>
               <div class="wizard-actions" style="margin-top:18px">
                 <button class="btn btn-solid" type="button" id="join-go">加入协作<span class="btn-glyph" aria-hidden="true">→</span></button>
                 <a class="btn btn-quiet" href="#/">先看看这个站</a>
               </div>`
        }

        <div class="notice-warn" style="margin-top:22px">
          加入后你可以：<b>查阅资料库 · 下载资料 · 上传资料</b><br>
          你不可以：撤下资料、生成分享链接、处理举报与侵权投诉、审批转载授权。
        </div>

        <p class="page-sub" style="margin-top:16px">当前已有 ${Number(info.memberCount || 0)} / ${Number(
    info.maxMembers || 30
  )} 位协作者。${esc(node.province || '')}${node.grade ? ` · ${esc(node.grade)}` : ''}</p>
      </div>
    </div>
  `);

  if (full) return;

  const go = $('#join-go');
  const input = $('#join-name');
  const submit = async () => {
    const name = (input.value || '').trim();
    if (name.length < 2 || name.length > 16) {
      toast('用户名需为 2–16 个字');
      input.focus();
      return;
    }
    go.disabled = true;
    const r = await api('/team/join', { method: 'POST', body: { token, name } });
    go.disabled = false;
    if (!r.ok) {
      toast(r.error || '加入失败');
      return;
    }
    state.token = r.token;
    state.identity = r.identity;
    localStorage.setItem('ark.token', r.token);
    afterLoginMail();
    rememberRole((r.identity && r.identity.role) || (state.identity && state.identity.role));
    rememberTeamInvite(token, r.identity.name);
    toast(`欢迎，${r.identity.name} · 已加入团队协作`);
    location.hash = '#/dashboard';
  };
  go.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
  input.focus();
}

/* ---------------------------------------------------------- 协作者凭证 */

/* 本机记住这条入群凭证：成员下次登入只需补一个用户名 */
function rememberTeamInvite(token, name) {
  try {
    localStorage.setItem('ark.team.invite', token);
    localStorage.setItem('ark.team.name', name || '');
  } catch {}
}

/* 成员可能整条链接粘进来，也可能只贴了 iv1. 开头的那一段 */
function parseInviteToken(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  const i = v.indexOf('/join/');
  if (i >= 0) return v.slice(i + 6).split(/[?#]/)[0];
  return v;
}

/* 团队协作者登入：没有密码，凭「邀请链接 + 用户名」回到原来的身份 ---------- */
function renderMemberLogin() {
  setTopbar('团队协作者登入');

  let savedToken = '';
  let savedName = '';
  try {
    savedToken = localStorage.getItem('ark.team.invite') || '';
    savedName = localStorage.getItem('ark.team.name') || '';
  } catch {}

  setStage(`
    <div class="page">
      <a class="back" href="#/login">← 换个身份登入</a>
      <div class="page-head">
        <h1 class="page-title">团队协作者登入</h1>
        <p class="page-sub">协作身份没有密码。凭「节点邀请链接 + 加入时填的用户名」就能回到原来的身份，上传记录、署名和权限都还在。</p>
      </div>

      <form class="form" id="member-login-form" novalidate>
        <div class="field">
          <label class="field-label" for="ml-link">节点邀请链接</label>
          <input class="input" id="ml-link" type="text" spellcheck="false" autocomplete="off"
                 placeholder="https://ark.example.com/#/join/iv1..." value="${esc(savedToken)}">
          <span class="field-hint">就是节点管理员发给你的那条链接，本机已自动记住；也可以只粘贴链接后半段。</span>
        </div>

        <div class="field">
          <label class="field-label" for="ml-name">加入时用的用户名</label>
          <input class="input" id="ml-name" type="text" maxlength="16" autocomplete="username"
                 placeholder="例如：李老师 / 高一数学-张" value="${esc(savedName)}">
          <span class="field-hint">要和当初加入时填的名字一致，改一个字就会被当成另一个人。</span>
        </div>

        <p class="form-error" id="ml-error" role="alert"></p>

        <div class="wizard-actions">
          <button class="btn btn-solid" type="submit" style="min-width:200px">
            <span id="ml-submit-text">回到协作台</span><span class="btn-glyph" aria-hidden="true">→</span>
          </button>
          <a class="btn btn-quiet" href="#/">先看看这个站</a>
        </div>
      </form>

      <div class="notice" style="margin-top:24px">
        <b>链接失效了怎么办</b>：邀请链接有效期 30 天；节点管理员重置邀请链接后，旧链接会立刻作废。这两种情况只需向管理员要当前那条链接，再用同一个用户名登入，身份与上传记录都不变。
      </div>
    </div>
  `);

  const link = $('#ml-link');
  const nameInput = $('#ml-name');
  const errorBox = $('#ml-error');
  const btn = $('#member-login-form button[type="submit"]');
  const btnText = $('#ml-submit-text');

  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.dataset.show = msg ? '1' : '0';
  };

  const submit = async () => {
    const token = parseInviteToken(link.value);
    const name = nameInput.value.trim();
    if (!token) {
      showError('请粘贴节点管理员给你的邀请链接');
      link.focus();
      return;
    }
    if (name.length < 2 || name.length > 16) {
      showError('用户名需为 2–16 个字');
      nameInput.focus();
      return;
    }

    btn.disabled = true;
    btnText.textContent = '核验中…';
    showError('');

    const r = await api('/team/resume', { method: 'POST', body: { token, name } });

    btn.disabled = false;
    btnText.textContent = '回到协作台';

    if (!r.ok) {
      showError(r.error || '登入失败');
      return;
    }

    state.token = r.token;
    state.identity = r.identity;
    state.allowHome = false;
    localStorage.setItem('ark.token', r.token);
    afterLoginMail();
    rememberRole((r.identity && r.identity.role) || (state.identity && state.identity.role));
    rememberTeamInvite(token, r.identity.name);
    toast(`欢迎回来，${r.identity.name}`);
    if (parsePath() === '/dashboard') router();
    else location.hash = '#/dashboard';
  };

  $('#member-login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
}

/* 节点后台：授权申请批准/驳回 */
function bindLicenseActs(root) {
  if (!root) return;
  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('.lr-act');
    if (!btn) return;
    const action = btn.dataset.act;
    let note = '';
    if (action === 'reject') {
      note = window.prompt('请填写驳回原因（会展示给申请人）', '') ?? null;
      if (note === null) return;
      if (note.trim().length < 2) {
        toast('驳回需要填写原因（至少 2 字）');
        return;
      }
    }
    btn.disabled = true;
    const res = await api(`/license-requests/${encodeURIComponent(btn.dataset.id)}`, {
      method: 'POST',
      body: { action, note: note.trim() }
    });
    btn.disabled = false;
    toast(res.ok ? res.msg || '已更新授权申请' : res.error || '操作失败');
    if (res.ok) mountRightsPanels(root);
  });
}

/* ---------------------------------------------------------- 限时只读链接页 */

function fmtDateShort(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '—';
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/* 分享页品牌落款：让每一条被转发出去的链接都带回站点信息 */
function brandFootHtml() {
  const host = location.host || 'ark.example.com';
  return `
    <div class="share-brand">
      <div class="share-brand-mark">逆流 · 方舟 · 公益资料分发</div>
      <p class="share-brand-text">本链接由「逆流-方舟」生成。这是一个公益性质的中小学资料分发平台，按地区与年级归档学习资料与题库，无需注册即可通过分享链接下载，全程不收取任何费用。</p>
      <p class="share-brand-url">
        <b>${esc(host)}</b>
        <span>一所学校一个节点 · 创建约 3 分钟</span>
      </p>
      <div class="share-brand-actions">
        <a class="btn btn-quiet" href="#/" data-home>了解逆流-方舟</a>
        <a class="btn btn-quiet" href="#/create">创建本校节点</a>
      </div>
    </div>
  `;
}

async function renderSharePage(token) {
  setTopbar('限时只读链接');
  const r = await api(`/share/${encodeURIComponent(token)}`);

  if (!r.ok) {
    setStage(`
      <div class="share-page">
        <div class="share-card">
          <p class="kicker">逆流 · 方舟</p>
          <h1 class="share-title">链接暂不可用</h1>
          <p class="page-sub">${esc(r.error || '链接无效或已过期')}</p>
          <div class="share-actions">
            <a class="btn btn-solid" href="#/">返回首页</a>
          </div>

          ${brandFootHtml()}
        </div>
      </div>
    `);
    return;
  }

  const sh = r.share;
  const doc = r.doc;
  const stateText = sh.active ? '有效' : sh.expired ? '已过期' : '次数已用尽';

  setStage(`
    <div class="share-page">
      <div class="share-card">
        <p class="kicker">逆流 · 方舟 · 限时只读链接</p>
        <h1 class="share-title">${esc(doc.title)}</h1>
        <p class="page-sub">该链接由 ${esc(doc.uploaderName || '资料上传者')} 分享，无需登录即可下载。请在有效期内使用，勿对外传播。</p>

        <div class="share-rows">
          <div class="summary-row"><span>资料分类</span><b>${esc(
            { study: '学习资料', exam: '题库' }[doc.kind] || doc.kind
          )}</b></div>
          <div class="summary-row"><span>地区 / 年级</span><b>${esc(doc.province)} · ${esc(doc.grade)}</b></div>
          <div class="summary-row"><span>原始出处</span><b>${esc(doc.source)}</b></div>
          <div class="summary-row"><span>文件名</span><b>${esc(doc.fileName)}</b></div>
          <div class="summary-row"><span>大小</span><b>${esc(fmtSize(Number(doc.size) || 0))}</b></div>
          <div class="summary-row"><span>剩余次数</span><b>${Number(sh.left)} / ${Number(sh.maxDownloads)}</b></div>
          <div class="summary-row"><span>链接状态</span><b>${esc(stateText)}</b></div>
        </div>

        ${
          doc.note
            ? `<p class="notice">${esc(doc.note)}</p>`
            : ''
        }

        <p class="notice-warn">资料来源于${esc(doc.source)}，仅供内部教学参考，未经授权不得传播。</p>

        <p class="notice">下载的 PDF 会在每页嵌入溯源水印：站点标志、资料原始出处、资料编号、下载者与下载时间，用于追溯外传来源。</p>

        <p class="form-error" id="sp-error" role="alert"></p>

        <div class="share-actions">
          <button class="btn btn-solid" type="button" id="sp-dl" ${sh.active ? '' : 'disabled'}>
            ${sh.active ? '下载资料' : `链接${esc(stateText)}`}
          </button>
          <a class="btn btn-quiet" href="#/">返回首页</a>
        </div>

        ${brandFootHtml()}
      </div>
    </div>
  `);

  const btn = $('#sp-dl');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const errBox = $('#sp-error');
    const showErr = (m) => {
      errBox.textContent = m;
      errBox.dataset.show = m ? '1' : '0';
    };
    showErr('');
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = '正在准备文件…';
    try {
      const res = await fetch(`${API}/share/${encodeURIComponent(token)}/download`);
      if (!res.ok) {
        let msg = `下载失败（HTTP ${res.status}）`;
        try {
          const j = await res.json();
          if (j && j.error) msg = j.error;
        } catch {}
        showErr(msg);
        btn.disabled = false;
        btn.textContent = original;
        return;
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
      const name = m ? decodeURIComponent(m[1]) : doc.fileName || 'download';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      btn.textContent = '已开始下载';
      const shareTrace = res.headers.get('X-Ark-Trace-Code') || '';
      toast(shareTrace ? `文件已开始下载 · 溯源码 ${shareTrace}` : '文件已开始下载');
    } catch {
      showErr('网络异常，下载失败，请重试');
      btn.disabled = false;
      btn.textContent = original;
    }
  });
}

/* ---------------------------------------------------------- 反馈中心 */

function ticketOf(kind, t) {
  const title = t.docTitle || t.workName || '（资料已撤下）';
  const head =
    kind === 'report'
      ? `举报 · ${esc(t.reason || '')}`
      : kind === 'complaint'
        ? `侵权投诉 · ${esc(t.type || '')}`
        : `${esc(t.type || '问题反馈')}`;
  const timeline = Array.isArray(t.timeline) ? t.timeline : [];
  const canAct = kind === 'issue' && t.status === 'open' && t.canHandle;
  const canActComplaint = kind === 'complaint' && t.status === 'open' && t.canHandle;
  return `
    <article class="ticket" data-id="${esc(t.id)}">
      <div class="ticket-head">
        <div>
          <h3 class="ticket-title">${esc(title)}</h3>
          <p class="ticket-meta">${head} · ${esc(fmtDateShort(t.createdAt))}</p>
        </div>
        ${ticketBadge(t.status)}
      </div>
      ${t.detail ? `<p class="ticket-detail">${esc(t.detail)}</p>` : ''}
      ${
        timeline.length
          ? `<button class="ticket-toggle" type="button" data-toggle="1">查看处理进度（${timeline.length}）</button>
             <ul class="ticket-timeline" hidden>
               ${timeline
                 .map(
                   (x) =>
                     `<li>${esc(fmtDateShort(x.at))} · ${esc(x.text || '')}${
                       x.by ? `（${esc(x.by)}）` : ''
                     }</li>`
                 )
                 .join('')}
             </ul>`
          : `<p class="ticket-meta">暂无处理记录，等待对方查看</p>`
      }
      ${
        canAct
          ? `<div class="ticket-act">
               <button class="btn btn-solid iss-act" type="button" data-id="${esc(t.id)}" data-act="fixed">标记已修正</button>
               <button class="btn btn-quiet iss-act" type="button" data-id="${esc(t.id)}" data-act="rejected">无需处理</button>
             </div>`
          : ''
      }
      ${
        canActComplaint
          ? `<div class="ticket-act">
               <button class="btn btn-solid cmp-act" type="button" data-id="${esc(t.id)}" data-act="resolved">说明已处理</button>
               <button class="btn btn-quiet cmp-act" type="button" data-id="${esc(t.id)}" data-act="reviewing">标记核查中</button>
             </div>`
          : ''
      }
    </article>`;
}

async function renderFeedback() {
  if (!state.token || !state.identity) {
    toast('请先登入后再查看反馈中心');
    location.hash = '#/login';
    return;
  }

  setTopbar('反馈中心');

  if (!state.meta) {
    const m = await api('/meta');
    if (m.ok) state.meta = m;
  }

  const [rp, mi, ib, cm, ci] = await Promise.all([
    api('/reports/mine'),
    api('/issues/mine'),
    api('/issues/inbox'),
    api('/complaints/mine'),
    api('/complaints/inbox')
  ]);
  if (!routeStill('/feedback')) return;

  const myReports = rp.ok ? rp.rows || [] : [];
  const myIssues = mi.ok ? mi.rows || [] : [];
  const inbox = ib.ok ? ib.rows || [] : [];
  const inboxOpen = ib.ok ? Number(ib.open || 0) : 0;
  const myComplaints = cm.ok ? cm.rows || [] : [];
  const cmpInbox = ci.ok ? ci.rows || [] : [];
  const cmpInboxOpen = ci.ok ? Number(ci.open || 0) : 0;

  setStage(`
    <div class="page page-feedback">
      <a class="back" href="#/library">← 返回资料库</a>
      <div class="page-head">
        <h1 class="page-title">反馈中心</h1>
        <p class="page-sub">这里汇总你提交的举报、有误上报、侵权投诉，以及需要你作为上传者处理的反馈。处理进度会随时间更新。</p>
      </div>

      <div class="fb-grid">
        <section class="fb-block">
          <div class="fb-head">
            <h2>需要我处理的有误反馈</h2>
            <span>${inboxOpen} 条待处理 / 共 ${inbox.length} 条</span>
          </div>
          <div id="fb-inbox">
            ${
              inbox.length
                ? inbox.map((t) => ticketOf('issue', { ...t, canHandle: true })).join('')
                : '<div class="empty">暂时没有需要你处理的反馈</div>'
            }
          </div>
        </section>

        <section class="fb-block">
          <div class="fb-head">
            <h2>需要我处理的侵权投诉</h2>
            <span>${cmpInboxOpen} 条待处理 / 共 ${cmpInbox.length} 条</span>
          </div>
          <div id="fb-cmp-inbox">
            ${
              cmpInbox.length
                ? cmpInbox.map((t) => ticketOf('complaint', { ...t, canHandle: true })).join('')
                : '<div class="empty">暂时没有需要你处理的侵权投诉</div>'
            }
          </div>
        </section>

        <section class="fb-block">
          <div class="fb-head">
            <h2>我提交的举报</h2>
            <span>共 ${myReports.length} 条</span>
          </div>
          <div id="fb-reports">
            ${
              myReports.length
                ? myReports.map((t) => ticketOf('report', t)).join('')
                : '<div class="empty">你还没有提交过举报</div>'
            }
          </div>
        </section>

        <section class="fb-block">
          <div class="fb-head">
            <h2>我提交的有误上报</h2>
            <span>共 ${myIssues.length} 条</span>
          </div>
          <div id="fb-issues">
            ${
              myIssues.length
                ? myIssues.map((t) => ticketOf('issue', t)).join('')
                : '<div class="empty">你还没有上报过资料问题</div>'
            }
          </div>
        </section>

        <section class="fb-block">
          <div class="fb-head">
            <h2>我提交的侵权投诉</h2>
            <span>共 ${myComplaints.length} 条</span>
          </div>
          <div id="fb-complaints">
            ${
              myComplaints.length
                ? myComplaints.map((t) => ticketOf('complaint', t)).join('')
                : '<div class="empty">你还没有提交过侵权投诉</div>'
            }
          </div>
        </section>
      </div>
    </div>
  `);

  $('.page-feedback').addEventListener('click', async (e) => {
    const tg = e.target.closest('.ticket-toggle');
    if (tg) {
      const list = tg.nextElementSibling;
      if (list && list.classList.contains('ticket-timeline')) {
        if (!tg.dataset.label) tg.dataset.label = tg.textContent;
        list.hidden = !list.hidden;
        tg.textContent = list.hidden ? tg.dataset.label : '收起处理进度';
      }
      return;
    }

    const act = e.target.closest('.iss-act');
    if (act) {
      const note = window.prompt('给上报者回复一句处理说明（可留空）', '') ?? null;
      if (note === null) return;
      act.disabled = true;
      const r = await api(`/issues/${encodeURIComponent(act.dataset.id)}`, {
        method: 'POST',
        body: { action: act.dataset.act, reply: note.trim() }
      });
      act.disabled = false;
      toast(r.ok ? '已处理，上报者可在反馈中心看到结果' : r.error || '处理失败');
      if (r.ok) renderFeedback();
      return;
    }

    const cmp = e.target.closest('.cmp-act');
    if (cmp) {
      const note = window.prompt('给投诉人回复处理说明（必填，投诉人会看到这段文字）', '') ?? null;
      if (note === null) return;
      if (!note.trim()) {
        toast('请填写处理说明');
        return;
      }
      cmp.disabled = true;
      const r = await api(`/complaints/${encodeURIComponent(cmp.dataset.id)}`, {
        method: 'POST',
        body: { action: cmp.dataset.act, note: note.trim() }
      });
      cmp.disabled = false;
      toast(r.ok ? '已回执投诉人' : r.error || '处理失败');
      if (r.ok) renderFeedback();
    }
  });
}

/* ---------------------------------------------------------- 公告 */

const ANN_LEVEL_TEXT = { info: '动态', notice: '通知', urgent: '重要' };

function annLevelText(a) {
  return a.levelLabel || ANN_LEVEL_TEXT[a.level] || '动态';
}

function annDay(ts) {
  return ts ? fmtDate(ts).slice(0, 10) : '—';
}

function annExpireText(a) {
  const exp = Number(a.expiresAt || 0);
  if (!exp) return '长期有效';
  return exp > Date.now() ? `${annDay(exp)} 到期` : '已过期';
}

/* ---------- 强制阅读：通知 / 重要 级别必须读完并点同意 ---------- */

// 只有「动态」是可选阅读；「通知」与「重要」在站内一律全屏强制，
// 覆盖层没有关闭按钮、点背景和 Esc 都关不掉，只能点「我已阅读并同意」。
const ANN_FORCE_LEVELS = ['notice', 'urgent'];
const ANN_READ_KEY = 'ark.ann.read';
const ANN_READ_MAX = 200;

function annReadMap() {
  try {
    const raw = localStorage.getItem(ANN_READ_KEY);
    const o = raw ? JSON.parse(raw) : {};
    return o && typeof o === 'object' ? o : {};
  } catch (e) {
    return {};
  }
}

// 已读记录的键带上 updatedAt：公告被改过就要重新读一遍，不会因为旧记录被跳过
function annReadKey(a) {
  return `${a.id}@${Number(a.updatedAt || a.createdAt || 0)}`;
}

function annMarkRead(a) {
  const map = annReadMap();
  map[annReadKey(a)] = Date.now();
  const keys = Object.keys(map);
  if (keys.length > ANN_READ_MAX) {
    keys.sort((x, y) => (map[x] || 0) - (map[y] || 0));
    for (const k of keys.slice(0, keys.length - ANN_READ_MAX)) delete map[k];
  }
  try {
    localStorage.setItem(ANN_READ_KEY, JSON.stringify(map));
  } catch (e) {
    /* 隐私模式下写不进去也不阻断阅读流程 */
  }
}

function annNeedForceRead(a) {
  const lv = String(a.level || '');
  if (!ANN_FORCE_LEVELS.includes(lv)) return false;
  return !annReadMap()[annReadKey(a)];
}

const ANN_FORCE_WEIGHT = { urgent: 0, notice: 1 };

let annGateQueue = [];
let annGateBusy = false;

/* 拉一次公告，筛出还没确认过的通知/重要公告，按「重要 → 通知 → 置顶 → 时间新」排队 */
async function checkForceAnnounce() {
  if (annGateBusy) return;
  const r = await api('/announcements');
  const items = r && r.ok && Array.isArray(r.items) ? r.items : [];
  const todo = items.filter(annNeedForceRead);
  todo.sort((x, y) => {
    const wx = ANN_FORCE_WEIGHT[x.level] == null ? 9 : ANN_FORCE_WEIGHT[x.level];
    const wy = ANN_FORCE_WEIGHT[y.level] == null ? 9 : ANN_FORCE_WEIGHT[y.level];
    if (wx !== wy) return wx - wy;
    if (!!y.pinned !== !!x.pinned) return y.pinned ? 1 : -1;
    return Number(y.createdAt || 0) - Number(x.createdAt || 0);
  });
  annGateQueue = todo;
  nextAnnGate();
}

function nextAnnGate() {
  if (annGateBusy) return;
  const a = annGateQueue.shift();
  if (!a) {
    document.body.style.overflow = '';
    return;
  }
  annGateBusy = true;
  showAnnGate(a);
}

function showAnnGate(a) {
  const old = document.getElementById('ann-gate');
  if (old) old.remove();

  const rest = annGateQueue.length;
  const gate = document.createElement('div');
  gate.className = 'ann-gate';
  gate.id = 'ann-gate';
  gate.setAttribute('role', 'dialog');
  gate.setAttribute('aria-modal', 'true');
  gate.setAttribute('aria-labelledby', 'ann-gate-title');
  gate.innerHTML = `
    <div class="ann-gate-inner">
      <div class="ann-gate-top">
        <span class="ann-gate-lv lv-${esc(a.level || 'info')}">${esc(annLevelText(a))}</span>
        <span class="ann-gate-kicker">强制阅读 · 需确认后才可继续</span>
        ${rest ? `<span class="ann-gate-rest">还有 ${rest} 条待阅读</span>` : ''}
      </div>
      <div class="ann-gate-scroll" id="ann-gate-scroll" tabindex="0">
        <p class="ann-gate-meta">${esc(annDay(a.createdAt))}${a.author ? ' · ' + esc(a.author) : ''}</p>
        <h2 class="ann-gate-title" id="ann-gate-title">${esc(a.title)}</h2>
        <div class="ann-gate-body">${esc(a.body).replace(/\n/g, '<br>')}</div>
        <p class="ann-gate-foot">本公告级别为「${esc(annLevelText(a))}」，阅读完并确认同意后才能继续使用本站。</p>
      </div>
      <div class="ann-gate-act">
        <button class="btn btn-solid" type="button" id="ann-gate-ok" disabled>请向下滚动阅读全文</button>
      </div>
    </div>
  `;
  document.body.appendChild(gate);
  document.body.style.overflow = 'hidden';

  const scroller = gate.querySelector('#ann-gate-scroll');
  const okBtn = gate.querySelector('#ann-gate-ok');

  const syncOk = () => {
    const over = scroller.scrollHeight - scroller.clientHeight > 12;
    const atEnd = !over || scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 12;
    okBtn.disabled = !atEnd;
    okBtn.textContent = atEnd ? '我已阅读并同意' : '请向下滚动阅读全文';
  };
  scroller.addEventListener('scroll', syncOk, { passive: true });
  requestAnimationFrame(syncOk);
  window.addEventListener('resize', syncOk);

  okBtn.addEventListener('click', () => {
    if (okBtn.disabled) return;
    annMarkRead(a);
    window.removeEventListener('resize', syncOk);
    gate.remove();
    document.body.style.overflow = '';
    annGateBusy = false;
    nextAnnGate();
  });

  // 遮罩期间按键一律拦下：Esc 关不掉，Tab 也不会跑到背后的页面上
  gate.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      okBtn.focus();
    }
  });

  setTimeout(() => okBtn.focus({ preventScroll: true }), 30);
}

/* =========================================================
   站内私信
   ---------------------------------------------------------
   普通私信：导航栏信封图标 → 抽屉面板里收发。
   管理员私信：带 force 标记的，进站后直接全屏弹出，与「通知/重要公告」
              同一套门禁逻辑（Esc / 点背景都关不掉，要读到确认按钮可用）。
   ========================================================= */

const MAIL_POLL_MS = 45000;
const mail = { timer: null, threads: [], cur: null, contacts: [] };
let dmGateQueue = [];
let dmGateBusy = false;

function mailBtn() {
  return $('#mail-btn');
}

function setMailBadge(unread, force) {
  const btn = mailBtn();
  if (!btn) return;
  const badge = $('#mail-badge', btn);
  const n = Number(unread || 0);
  if (badge) {
    badge.hidden = n <= 0;
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.toggle('is-force', Number(force || 0) > 0);
  }
  btn.classList.toggle('has-new', n > 0);
  btn.setAttribute('aria-label', n > 0 ? `私信（${n} 条未读）` : '私信');
}

async function refreshMailBadge() {
  const btn = mailBtn();
  if (!btn) return;
  if (!state.token) {
    btn.hidden = true;
    return;
  }
  const r = await api('/dm/badge');
  if (!r || !r.ok) return;
  btn.hidden = false;
  setMailBadge(r.unread, r.force);
}

function startMailPoll() {
  stopMailPoll();
  if (!state.token) return;
  mail.timer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    if (mailEl()) return;
    refreshMailBadge();
  }, MAIL_POLL_MS);
}

function stopMailPoll() {
  if (mail.timer) clearInterval(mail.timer);
  mail.timer = null;
}

/* 登入成功后立刻点亮信封，并补一次强制私信检查 */
function afterLoginMail() {
  refreshMailBadge();
  startMailPoll();
  checkForceDmAfterAnnounce();
}

function mailEl() {
  return $('#mail-panel');
}

function mailAva(name) {
  const ch = String(name || '?').trim().slice(0, 1) || '?';
  return `<span class="mail-ava" aria-hidden="true">${esc(ch)}</span>`;
}

function mailTime(ts) {
  const n = Number(ts || 0);
  if (!n) return '';
  const d = new Date(n);
  const p2 = (x) => String(x).padStart(2, '0');
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? `${p2(d.getHours())}:${p2(d.getMinutes())}` : `${d.getMonth() + 1}/${d.getDate()}`;
}

function closeMailPanel() {
  const el = mailEl();
  if (el) el.remove();
  document.body.classList.remove('mail-open');
}

function openMailPanel() {
  closeMailPanel();
  const el = document.createElement('aside');
  el.className = 'mail-panel';
  el.id = 'mail-panel';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-label', '站内私信');
  el.innerHTML = `
    <div class="mail-head">
      <b class="mail-title">私信</b>
      <span class="mail-head-act">
        <button class="btn btn-quiet btn-xs" type="button" id="mail-new">写信</button>
        <button class="btn btn-quiet btn-xs" type="button" id="mail-close">关闭</button>
      </span>
    </div>
    <div class="mail-body" id="mail-body"></div>
  `;
  document.body.appendChild(el);
  document.body.classList.add('mail-open');

  el.addEventListener('click', (e) => {
    if (e.target.closest('#mail-close')) {
      closeMailPanel();
      return;
    }
    if (e.target.closest('#mail-new')) {
      mailCompose();
      return;
    }
    if (e.target.closest('#mail-back')) {
      mailList();
      return;
    }
    if (e.target.closest('#mail-send')) {
      mailSend();
      return;
    }
    const item = e.target.closest('.mail-item');
    if (item) {
      if (item.dataset.uid) mailOpenNew(item.dataset.uid, item.dataset.name || '');
      else if (item.dataset.tid) mailOpenThread(item.dataset.tid);
    }
  });

  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeMailPanel();
      return;
    }
    if (e.target && e.target.id === 'mail-input' && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      mailSend();
    }
  });

  mailList();
}

async function mailList() {
  const body = $('#mail-body');
  if (!body) return;
  body.innerHTML = '<div class="empty">正在读取…</div>';
  const r = await api('/dm/threads');
  if (!mailEl()) return;
  if (!r.ok) {
    body.innerHTML = `<div class="empty">${esc(r.error || '读取失败')}</div>`;
    return;
  }
  mail.threads = Array.isArray(r.threads) ? r.threads : [];
  if (!mail.threads.length) {
    body.innerHTML = '<div class="empty">还没有私信。点右上角「写信」找个人聊聊。</div>';
    return;
  }
  const rows = mail.threads
    .map(
      (t) => `
    <button class="mail-item${t.unread ? ' is-unread' : ''}" type="button" data-tid="${esc(t.id)}">
      ${mailAva(t.peer.name)}
      <span class="mail-item-main">
        <span class="mail-item-top">
          <b class="mail-item-name">${esc(t.peer.name)}</b>
          <span class="mail-item-time">${esc(mailTime(t.updatedAt))}</span>
        </span>
        <span class="mail-item-last">${t.last.mine ? '我：' : ''}${esc(String(t.last.body || '（暂无消息）'))}</span>
      </span>
      ${t.unread ? `<span class="mail-un">${t.unread > 99 ? '99+' : t.unread}</span>` : ''}
    </button>`
    )
    .join('');
  body.innerHTML = `<div class="mail-list">${rows}</div>`;
}

async function mailCompose() {
  const body = $('#mail-body');
  if (!body) return;
  body.innerHTML = '<div class="empty">正在读取…</div>';
  const r = await api('/dm/contacts');
  if (!mailEl()) return;
  if (!r.ok) {
    body.innerHTML = `<div class="empty">${esc(r.error || '读取失败')}</div>`;
    return;
  }
  mail.contacts = Array.isArray(r.contacts) ? r.contacts : [];
  const rows = mail.contacts
    .map(
      (c) => `
    <button class="mail-item" type="button" data-uid="${esc(c.uid)}" data-name="${esc(c.name || '')}">
      ${mailAva(c.name)}
      <span class="mail-item-main">
        <b class="mail-item-name">${esc(c.name)}</b>
        <span class="mail-item-last">${esc(c.label || '')}</span>
      </span>
    </button>`
    )
    .join('');
  body.innerHTML = `
    <div class="mail-thread-head">
      <button class="btn btn-quiet btn-xs" type="button" id="mail-back">返回</button>
      <b class="mail-thread-name">选择收件人</b>
    </div>
    <div class="mail-list">${rows || '<div class="empty">暂无可私聊对象。</div>'}</div>
  `;
}

async function mailOpenThread(tid) {
  const body = $('#mail-body');
  if (!body) return;
  body.innerHTML = '<div class="empty">正在读取…</div>';
  const r = await api('/dm/threads/' + encodeURIComponent(tid));
  if (!mailEl()) return;
  if (!r.ok) {
    body.innerHTML = `<div class="empty">${esc(r.error || '会话打不开')}</div>`;
    return;
  }
  mail.cur = r.thread;
  renderMailThread();
  refreshMailBadge();
}

/* 还没有会话历史时先开一个空壳，发第一条时才真正落存储 */
function mailOpenNew(uid, name) {
  mail.cur = { id: '', peer: { uid, name, label: '' }, msgs: [] };
  renderMailThread();
}

function mailMsgHtml(m) {
  return `<div class="mail-msg ${m.mine ? 'me' : 'peer'}">
    ${m.force ? '<span class="mail-tag">管理员强制私信</span>' : ''}
    <div class="mail-bubble">${esc(m.body).replace(/\n/g, '<br>')}</div>
    <div class="mail-msg-meta">${esc(mailTime(m.at))}</div>
  </div>`;
}

function renderMailThread() {
  const body = $('#mail-body');
  const t = mail.cur;
  if (!body || !t) return;
  body.innerHTML = `
    <div class="mail-thread">
      <div class="mail-thread-head">
        <button class="btn btn-quiet btn-xs" type="button" id="mail-back">返回</button>
        <b class="mail-thread-name">${esc(t.peer.name)}</b>
        ${t.peer.label ? `<span class="mail-thread-label">${esc(t.peer.label)}</span>` : ''}
      </div>
      <div class="mail-msgs" id="mail-msgs">${
        t.msgs.length ? t.msgs.map(mailMsgHtml).join('') : '<div class="empty">还没有消息，说句话吧。</div>'
      }</div>
      <div class="mail-compose">
        <textarea class="mail-input" id="mail-input" rows="2" maxlength="500" placeholder="输入内容，Enter 发送，Shift + Enter 换行"></textarea>
        <button class="btn btn-solid btn-xs" type="button" id="mail-send">发送</button>
      </div>
    </div>
  `;
  const box = $('#mail-msgs');
  if (box) box.scrollTop = box.scrollHeight;
}

async function mailSend() {
  const t = mail.cur;
  const input = $('#mail-input');
  if (!t || !input) return;
  const text = String(input.value || '').trim();
  if (!text) return;
  const btn = $('#mail-send');
  if (btn) btn.disabled = true;
  const r = await api('/dm/send', { method: 'POST', body: { to: t.peer.uid, body: text } });
  if (btn) btn.disabled = false;
  if (!r.ok) {
    toast(r.error || '发送失败');
    return;
  }
  input.value = '';
  const tid = r.threadId || t.id;
  if (tid) mailOpenThread(tid);
  else mailList();
}

/* ---------------- 管理员强制私信（全屏门禁） ---------------- */

/* 公告门禁优先：公告队列还没走完就先等着，避免两层全屏叠在一起 */
function annGateIdle() {
  return !annGateBusy && !annGateQueue.length;
}

function checkForceDmAfterAnnounce(tries) {
  const n = Number(tries || 0);
  if (!state.token) return;
  if (!annGateIdle() && n < 200) {
    setTimeout(() => checkForceDmAfterAnnounce(n + 1), 400);
    return;
  }
  checkForceDm();
}

async function checkForceDm() {
  if (dmGateBusy) return;
  if (!state.token) return;
  if (document.getElementById('dm-gate')) return;
  const r = await api('/dm/pending');
  const items = r && r.ok && Array.isArray(r.items) ? r.items : [];
  if (!items.length) return;
  dmGateQueue = items;
  nextDmGate();
}

function nextDmGate() {
  if (dmGateBusy) return;
  const it = dmGateQueue.shift();
  if (!it) {
    document.body.style.overflow = '';
    return;
  }
  dmGateBusy = true;
  showDmGate(it);
}

function showDmGate(it) {
  const old = document.getElementById('dm-gate');
  if (old) old.remove();

  const rest = dmGateQueue.length;
  const gate = document.createElement('div');
  gate.className = 'ann-gate dm-gate';
  gate.id = 'dm-gate';
  gate.setAttribute('role', 'dialog');
  gate.setAttribute('aria-modal', 'true');
  gate.setAttribute('aria-labelledby', 'dm-gate-title');
  gate.innerHTML = `
    <div class="ann-gate-inner">
      <div class="ann-gate-top">
        <span class="ann-gate-lv lv-urgent">管理员私信</span>
        <span class="ann-gate-kicker">强制查看 · 需确认后才可继续</span>
        ${rest ? `<span class="ann-gate-rest">还有 ${rest} 条待查看</span>` : ''}
      </div>
      <div class="ann-gate-scroll" id="dm-gate-scroll" tabindex="0">
        <p class="ann-gate-meta">${esc(mailTime(it.at))}${it.fromName ? ' · 来自 ' + esc(it.fromName) : ' · 来自网站管理员'}</p>
        <h2 class="ann-gate-title" id="dm-gate-title">网站管理员给你发了一条私信</h2>
        <div class="ann-gate-body">${esc(it.body).replace(/\n/g, '<br>')}</div>
        <p class="ann-gate-foot">这条私信由网站管理员发出，确认查看后才能继续使用本站；确认后仍可在右上角信封里回看。</p>
      </div>
      <div class="ann-gate-act">
        <button class="btn btn-solid" type="button" id="dm-gate-ok" disabled>请向下滚动阅读全文</button>
      </div>
    </div>
  `;
  document.body.appendChild(gate);
  document.body.style.overflow = 'hidden';

  const scroller = gate.querySelector('#dm-gate-scroll');
  const okBtn = gate.querySelector('#dm-gate-ok');

  const syncOk = () => {
    const over = scroller.scrollHeight - scroller.clientHeight > 12;
    const atEnd = !over || scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 12;
    okBtn.disabled = !atEnd;
    okBtn.textContent = atEnd ? '我已知悉' : '请向下滚动阅读全文';
  };
  scroller.addEventListener('scroll', syncOk, { passive: true });
  requestAnimationFrame(syncOk);
  // 字体/样式晚到、图片撑高都会让首次测量偏小，补测几次，避免长内容时按钮被误点亮
  [120, 300, 600, 1200, 2000, 3200].forEach((d) =>
    setTimeout(() => {
      if (gate.isConnected) syncOk();
    }, d)
  );
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => gate.isConnected && syncOk());
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (!gate.isConnected) {
        ro.disconnect();
        return;
      }
      syncOk();
    });
    ro.observe(scroller);
    const content = scroller.querySelector('.ann-gate-body');
    if (content) ro.observe(content);
  }
  window.addEventListener('resize', syncOk);

  const dismiss = async () => {
    if (okBtn.disabled) return;
    okBtn.disabled = true;
    window.removeEventListener('resize', syncOk);
    const r = await api('/dm/ack', { method: 'POST', body: { tid: it.tid, msgId: it.msgId } });
    gate.remove();
    document.body.style.overflow = '';
    dmGateBusy = false;
    if (!r.ok) toast(r.error || '确认失败，稍后会再提醒你');
    refreshMailBadge();
    nextDmGate();
  };

  okBtn.addEventListener('click', dismiss);

  // 遮罩期间 Esc 关不掉，Tab 也留在门禁内
  gate.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      okBtn.focus();
    }
  });

  setTimeout(() => okBtn.focus({ preventScroll: true }), 30);
}

/* 管理员控制台：发站内私信（可强制弹窗、可群发） */
async function mountDmAdminPanel(root) {
  const box = root && root.querySelector ? root.querySelector('#dm-admin') : null;
  if (!box) return;
  box.innerHTML = '<div class="empty">正在读取联系人…</div>';
  const r = await api('/dm/contacts');
  if (!box.isConnected) return;
  const contacts = r && r.ok && Array.isArray(r.contacts) ? r.contacts : [];
  const opts = contacts
    .map((c) => `<option value="${esc(c.uid)}">${esc(c.label || c.name)}</option>`)
    .join('');
  box.innerHTML = `
    <div class="dm-form">
      <label class="dm-field">
        <span>收件人</span>
        <select id="dm-to">
          <option value="all">全部用户（节点管理员 + 团队协作者）</option>
          ${opts}
        </select>
      </label>
      <label class="dm-field">
        <span>内容</span>
        <textarea id="dm-body" rows="4" maxlength="500" placeholder="写清楚要通知的事，最多 500 字"></textarea>
      </label>
      <label class="dm-check">
        <input type="checkbox" id="dm-force" checked>
        <span>强制弹窗查看（对方进站后全屏弹出，必须确认，关不掉）</span>
      </label>
      <div class="dm-act">
        <button class="btn btn-solid" type="button" id="dm-send-admin">发送私信</button>
        <span class="dm-hint" id="dm-hint"></span>
      </div>
      <p class="dm-note">私信只写 R2 存储，不消耗 KV 写入额度；群发按每人一个会话分别落盘。</p>
    </div>
  `;

  const to = box.querySelector('#dm-to');
  const body = box.querySelector('#dm-body');
  const force = box.querySelector('#dm-force');
  const send = box.querySelector('#dm-send-admin');
  const hint = box.querySelector('#dm-hint');

  send.addEventListener('click', async () => {
    const text = String(body.value || '').trim();
    if (!text) {
      toast('先写点内容');
      body.focus();
      return;
    }
    const target = to.value;
    const isAll = target === 'all';
    if (isAll) {
      const n = contacts.length;
      const cap = n > 50 ? '（单次最多发前 50 位）' : '';
      if (!window.confirm(`将给 ${n} 位用户各发一条私信${force.checked ? '（强制弹窗，对方必须确认）' : ''}${cap}，确认发送？`))
        return;
    }
    send.disabled = true;
    hint.textContent = '发送中…';
    const res = await api('/dm/send', {
      method: 'POST',
      body: { to: target, body: text, force: !!force.checked }
    });
    send.disabled = false;
    if (!res.ok) {
      hint.textContent = '';
      toast(res.error || '发送失败');
      return;
    }
    body.value = '';
    hint.textContent = res.broadcast ? `已发送给 ${res.sent} 位用户` : '已发送';
    toast(res.broadcast ? `已发送给 ${res.sent} 位用户` : '私信已发出');
    refreshMailBadge();
  });
}

function bindMailEntry() {
  const btn = mailBtn();
  if (!btn || btn.dataset.bound === '1') return;
  btn.dataset.bound = '1';
  btn.addEventListener('click', () => {
    if (mailEl()) {
      closeMailPanel();
      return;
    }
    if (!state.token) {
      toast('先登入才能看私信');
      return;
    }
    openMailPanel();
  });
}

/* 首页顶部公告条：有公告才出现，点开看全文 */
async function loadHomeAnnounce() {
  const box = $('#home-announce');
  if (!box) return;
  const r = await api('/announcements');
  if (!routeStill('/')) return;
  const items = r.ok && Array.isArray(r.items) ? r.items : [];
  if (!items.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const a = items[0];
  box.hidden = false;
  box.innerHTML = `
    <span class="ann-bar-lv lv-${esc(a.level || 'info')}">${esc(annLevelText(a))}</span>
    <span class="ann-bar-title">${esc(a.title)}</span>
    ${a.pinned ? '<span class="ann-bar-pin">置顶</span>' : ''}
    <span class="ann-bar-date">${esc(annDay(a.createdAt))}</span>
    <span class="ann-bar-more">共 ${items.length} 条 · 查看全部 →</span>
  `;
  box.onclick = () => {
    // 未确认的通知/重要公告，点公告条也走强制全屏流程，不能只弹个普通浮层
    if (annNeedForceRead(a)) {
      annGateBusy = true;
      showAnnGate(a);
      return;
    }
    openSheet({
      title: `平台公告 · ${annLevelText(a)}`,
      body: `
        <p class="page-sub" style="margin-bottom:10px">${esc(annDay(a.createdAt))}${a.author ? ' · ' + esc(a.author) : ''}</p>
        <h3 class="sheet-subject">${esc(a.title)}</h3>
        <p class="ann-sheet-body">${esc(a.body).replace(/\n/g, '<br>')}</p>
        <p class="sheet-hint">全部公告与历史通知都在 <a href="/announcements">/announcements</a>。</p>
      `,
      foot: '<button class="btn btn-quiet" type="button" id="sheet-cancel">关闭</button>'
    });
  };
}

/* 上传区收件面板：显示上传区里待入库的件，支持一键收件。
   数据来自 /dav/ingest 的预演结果（GET 只看不写，POST 才真正入库）。 */
async function mountDavInbox(root) {
  const box = root.querySelector('#dav-inbox');
  if (!box) return;

  const kindText = { study: '学习资料', exam: '题库' };
  const actionText = {
    ingested: '已入库',
    pending: '待入库',
    deferred: '留到下次',
    duplicate: '内容已在库',
    skip: '跳过',
    gone: '已不存在',
    failed: '失败'
  };
  const actionKey = { ingested: 'ok', pending: 'wait', deferred: 'wait', duplicate: 'warn', failed: 'bad', skip: 'warn' };

  let busy = false;

  /* 扫描结果里带上一次的状态快照，避免额外请求 */
  const lastMarkOf = (r) => (r.lastRun ? { at: r.lastRun, ingested: r.lastIngested } : null);

  const paint = (r) => {
    if (!r.ok) {
      box.innerHTML = `<div class="empty">${esc(r.error || '读取上传区失败')}</div>`;
      return;
    }
    const pending = Number(r.pending || 0);
    const items = Array.isArray(r.items) ? r.items : [];
    const mark = lastMarkOf(r);
    const rows = items.length
      ? items
          .slice(0, 8)
          .map((it) => {
            const title = it.title || it.rel || it.key || '';
            const where =
              it.province && it.grade
                ? `${it.province} · ${it.grade}${it.kind ? ' · ' + (kindText[it.kind] || it.kind) : ''}`
                : it.reason || '';
            const act = actionText[it.action] || it.action || '';
            return (
              `<li class="dav-inbox-item" data-k="${actionKey[it.action] || 'wait'}">` +
              `<span class="dav-inbox-title">${esc(title)}</span>` +
              `<span class="dav-inbox-meta">${esc(where)}</span>` +
              `<span class="dav-inbox-act">${esc(act)}</span>` +
              `</li>`
            );
          })
          .join('')
      : '';
    const more = items.length > 8 ? `<p class="ticket-meta">另有 ${items.length - 8} 条未列出</p>` : '';
    const lastTxt = mark && mark.at
      ? `上次收件 ${esc(fmtDateShort(mark.at))} · 入库 ${Number(mark.ingested || 0)} 份`
      : '还没有收件记录';
    box.innerHTML =
      `<div class="dav-inbox-stat">` +
      `<span class="dav-inbox-num">${String(pending).padStart(2, '0')}</span>` +
      `<span class="dav-inbox-cap">份待入库 · 上传区共 ${Number(r.scanned || 0)} 个文件</span>` +
      `</div>` +
      `<p class="ticket-meta">${lastTxt}${r.truncated ? ' · 本轮只收前 ' + 8 + ' 份，其余下次继续' : ''}</p>` +
      (rows ? `<ul class="dav-inbox-list">${rows}</ul>` : '<div class="empty">上传区已清空，没有待入库的文件</div>') +
      more +
      `<p class="ticket-meta">目录决定归属：<code>上传区/省份/年级/学习资料或题库/文件名</code>，省略也能入库。</p>` +
      `<div class="dav-inbox-act-row">` +
      `<button class="btn btn-solid" type="button" id="dav-ingest-run"${busy || !pending ? ' disabled' : ''}>立即收件</button>` +
      `<a class="btn btn-quiet" href="#/dav">挂载说明</a>` +
      `</div>`;
    const btn = box.querySelector('#dav-ingest-run');
    if (btn) {
      btn.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        btn.disabled = true;
        btn.textContent = '正在收件…';
        const res = await api('/dav/ingest', { method: 'POST', body: { max: 8 } });
        busy = false;
        if (!routeStill('/dashboard')) return;
        if (!res.ok) {
          toast(res.error || '收件失败');
          btn.disabled = false;
          btn.textContent = '立即收件';
          return;
        }
        toast(`已入库 ${res.ingested} 份${res.remaining ? '，还有 ' + res.remaining + ' 份待下次' : ''}`);
        await refresh();
        renderDashboard();
      });
    }
  };

  const refresh = async () => {
    const r = await api('/dav/ingest');
    if (!routeStill('/dashboard')) return;
    paint(r);
  };

  await refresh();
}

/* 平台控制台的公告发布面板：列表 + 就地编辑 */
function mountAnnouncePanel(root) {
  const box = root.querySelector('#ann-admin');
  if (!box) return;

  let cache = [];
  let editing = null;

  const daysOptions = () => `
    <option value="keep">${editing ? '保持原样' : '长期有效'}</option>
    <option value="7">7 天</option>
    <option value="30">30 天</option>
    <option value="90">90 天</option>
  `;

  const lvTip = (lv) =>
    lv === 'info'
      ? '「动态」只在首页公告条和 /announcements 展示，不打断阅读。'
      : `「${ANN_LEVEL_TEXT[lv] || lv}」会强制全屏弹出，用户滚到底部点「我已阅读并同意」后才能继续。`;

  function formHtml(a) {
    const it = a || {};
    const levels = ['info', 'notice', 'urgent']
      .map((k) => `<option value="${k}"${(it.level || 'info') === k ? ' selected' : ''}>${ANN_LEVEL_TEXT[k]}</option>`)
      .join('');
    return `
      <div class="ann-form">
        <div class="ann-form-row">
          <label class="ann-lab" for="ann-title">标题</label>
          <input class="ann-input" id="ann-title" maxlength="60" placeholder="一句话说清是什么事" value="${esc(it.title || '')}">
        </div>
        <div class="ann-form-row">
          <label class="ann-lab" for="ann-level">级别</label>
          <select class="ann-input ann-input-sm" id="ann-level">${levels}</select>
          <label class="ann-lab" for="ann-days">有效期</label>
          <select class="ann-input ann-input-sm" id="ann-days">${daysOptions()}</select>
          <span class="ann-lv-tip" id="ann-lv-tip">${esc(lvTip(it.level || 'info'))}</span>
        </div>
        <div class="ann-form-row">
          <label class="ann-lab" for="ann-body">内容</label>
          <textarea class="ann-input ann-textarea" id="ann-body" rows="3" maxlength="600" placeholder="交代清楚时间点、影响范围、需要谁做什么">${esc(it.body || '')}</textarea>
        </div>
        <div class="ann-form-foot">
          <label class="ann-check"><input type="checkbox" id="ann-pinned"${it.pinned ? ' checked' : ''}> 置顶</label>
          <span class="ann-hint">标题 60 字、内容 600 字以内；首页只展示最新一条。</span>
          <button class="btn btn-solid" type="button" id="ann-save">${a ? '保存修改' : '发布公告'}</button>
          ${a ? '<button class="btn btn-quiet" type="button" id="ann-cancel">取消编辑</button>' : ''}
        </div>
      </div>
    `;
  }

  function listHtml() {
    if (!cache.length) {
      return '<div class="empty">还没有发过公告。发第一条之后，首页顶部与 /announcements 会同步出现。</div>';
    }
    return cache
      .map(
        (a) => `
      <article class="ann-row${a.visible === false ? ' ann-row-off' : ''}" data-id="${esc(a.id)}">
        <div class="ann-row-head">
          <span class="ann-lv lv-${esc(a.level || 'info')}">${esc(annLevelText(a))}</span>
          ${a.pinned ? '<span class="ann-pin">置顶</span>' : ''}
          <b class="ann-row-title">${esc(a.title)}</b>
          ${a.visible === false ? '<span class="tag">已隐藏</span>' : ''}
        </div>
        <p class="ann-row-body">${esc(a.body).replace(/\n/g, '<br>')}</p>
        <div class="ann-row-foot">
          <span class="ann-row-meta">${esc(annDay(a.createdAt))} · ${esc(annExpireText(a))}${a.author ? ' · ' + esc(a.author) : ''}</span>
          <span class="ann-row-act">
            <button class="btn btn-quiet btn-xs" type="button" data-act="toggle" data-field="pinned">${a.pinned ? '取消置顶' : '置顶'}</button>
            <button class="btn btn-quiet btn-xs" type="button" data-act="toggle" data-field="visible">${a.visible === false ? '显示' : '隐藏'}</button>
            <button class="btn btn-quiet btn-xs" type="button" data-act="edit">编辑</button>
            <button class="btn btn-quiet btn-xs" type="button" data-act="delete">删除</button>
          </span>
        </div>
      </article>`
      )
      .join('');
  }

  function render() {
    box.innerHTML = `${formHtml(editing)}<div class="ann-list">${listHtml()}</div>`;
  }

  // 级别一改就更新提示，让发布者清楚这一条会不会强制全屏
  box.addEventListener('change', (e) => {
    const sel = e.target.closest('#ann-level');
    if (!sel) return;
    const tip = box.querySelector('#ann-lv-tip');
    if (tip) tip.textContent = lvTip(sel.value);
  });

  async function send(payload, okMsg) {
    const r = await api('/announcements', { method: 'POST', body: payload });
    if (!r.ok) {
      toast(r.error || '操作失败');
      return false;
    }
    toast(okMsg);
    cache = Array.isArray(r.items) ? r.items : cache;
    return true;
  }

  box.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act], #ann-save, #ann-cancel');
    if (!btn) return;

    if (btn.id === 'ann-cancel') {
      editing = null;
      render();
      return;
    }

    if (btn.id === 'ann-save') {
      const title = ($('#ann-title').value || '').trim();
      const body = ($('#ann-body').value || '').trim();
      if (!title || !body) {
        toast('标题和内容都要填');
        return;
      }
      const days = $('#ann-days').value;
      const payload = {
        action: editing ? 'update' : 'create',
        title,
        body,
        level: $('#ann-level').value,
        pinned: $('#ann-pinned').checked
      };
      if (days !== 'keep') payload.expiresInDays = Number(days);
      if (editing) payload.id = editing.id;
      btn.disabled = true;
      const ok = await send(payload, editing ? '公告已更新' : '公告已发布');
      btn.disabled = false;
      if (ok) {
        editing = null;
        render();
      }
      return;
    }

    const row = btn.closest('.ann-row');
    const id = row && row.dataset.id;
    if (!id) return;
    const item = cache.find((a) => String(a.id) === String(id));
    const act = btn.dataset.act;

    if (act === 'edit') {
      editing = item || null;
      render();
      return;
    }

    if (act === 'delete') {
      if (!window.confirm(`确认删除公告「${(item && item.title) || ''}」？删除后首页与公告页会立即消失。`)) return;
      btn.disabled = true;
      const ok = await send({ action: 'delete', id }, '公告已删除');
      btn.disabled = false;
      if (ok) {
        if (editing && editing.id === id) editing = null;
        render();
      }
      return;
    }

    if (act === 'toggle') {
      const field = btn.dataset.field === 'pinned' ? 'pinned' : 'visible';
      btn.disabled = true;
      const ok = await send({ action: 'toggle', id, field }, field === 'pinned' ? '置顶状态已更新' : '显示状态已更新');
      btn.disabled = false;
      if (ok) render();
    }
  });

  render();
  api('/announcements?all=1').then((r) => {
    if (!r.ok) {
      box.innerHTML = `<div class="empty">${esc(r.error || '读取公告失败')}</div>`;
      return;
    }
    cache = Array.isArray(r.items) ? r.items : [];
    render();
  });
}

/* ---------------------------------------------------------- 资料指纹矩阵 */

/* 把 SHA-256 前 64 个十六进制字符画成 8×8 点阵：同一串哈希永远画成同一张图 */
function fpDots(sha) {
  const hex = String(sha || '').toLowerCase().replace(/[^0-9a-f]/g, '').padEnd(64, '0').slice(0, 64);
  let out = '';
  for (let i = 0; i < 64; i += 1) {
    const v = parseInt(hex[i], 16);
    if (!v) {
      out += '<i class="fp-dot"></i>';
      continue;
    }
    const lv = Math.min(3, Math.ceil(v / 4));
    out += `<i class="fp-dot on lv${lv}"></i>`;
  }
  return out;
}

function fpCell(row) {
  return `
    <button class="fp-cell${row.hold ? ' fp-cell-hold' : ''}" type="button" data-id="${esc(row.id)}" title="${esc(row.title)}">
      <span class="fp-dots" aria-hidden="true">${fpDots(row.sha)}</span>
      <span class="fp-cell-sha">${esc(row.sha8 || '--------')}</span>
      <span class="fp-cell-title">${esc(row.title)}</span>
    </button>
  `;
}

function fpDetailHtml(row) {
  return `
    <div class="fp-detail-head">
      <span class="fp-sha">${esc(row.sha8 || '--------')}…</span>
      <b>${esc(row.title)}</b>
    </div>
    <div class="fp-detail-meta">
      <span>${esc(row.kindLabel)}</span>
      <span>${esc(row.licenseLabel)}</span>
      <span>第 ${Number(row.version || 1)} 版</span>
      <span>${esc(fmtSize(row.size))}</span>
      <span>下载 ${Number(row.downloads || 0)}</span>
      <span>整理者 ${esc(row.uploaderName || '—')}</span>
      <span>${esc(annDay(row.createdAt))}</span>
      ${row.copies ? `<span class="fp-flag">同内容副本 ${Number(row.copies)}</span>` : ''}
      ${row.hold ? '<span class="fp-flag fp-flag-hold">版权核查中</span>' : ''}
      ${row.certCode ? `<span class="fp-flag fp-flag-cert">存证 ${esc(row.certCode)}</span>` : '<span class="fp-flag fp-flag-nocert">未存证</span>'}
    </div>
    <div class="fp-detail-foot">
      <code class="fp-fullsha">SHA-256 ${esc(row.sha || '—')}</code>
      <a class="btn btn-quiet btn-xs" href="${esc(row.identityUrl)}" target="_blank" rel="noopener">资料身份页</a>
    </div>
  `;
}

async function renderFingerprints() {
  if (!state.token) {
    toast('请先登入后再查看资料指纹矩阵');
    location.hash = '#/login';
    return;
  }
  setTopbar('资料指纹矩阵');
  setStage(`
    <div class="page">
      <a class="back" href="#/dashboard">← 返回控制台</a>
      <div class="page-head">
        <h1 class="page-title">资料指纹矩阵</h1>
        <p class="page-sub">每一格是一份资料的 SHA-256 内容指纹。同一份内容重复上传只占一格，副本数单独记；点开任意一格看它的存证与身份页。</p>
      </div>
      <div id="fp-body"><div class="empty">正在读取…</div></div>
    </div>
  `);

  const r = await api('/fingerprints');
  if (!routeStill('/fingerprints')) return;
  const box = $('#fp-body');
  if (!box) return;
  if (!r.ok) {
    box.innerHTML = `<div class="empty">${esc(r.error || '读取失败')}</div>`;
    return;
  }

  const rows = Array.isArray(r.rows) ? r.rows : [];
  const st = r.stats || {};
  const licenseText = (k) => ({ original: '原创', authorized: '授权转载', cc: 'CC 共享', internal: '内部教研' }[k] || k);

  box.innerHTML = `
    <div class="stat-row fp-stats">
      <div class="stat-cell"><div class="stat-key">唯一指纹</div><div class="stat-num">${Number(st.unique || 0)}</div></div>
      <div class="stat-cell"><div class="stat-key">可见资料</div><div class="stat-num">${Number(st.docs || 0)}</div></div>
      <div class="stat-cell"><div class="stat-key">重复副本</div><div class="stat-num">${Number(st.copies || 0)}</div></div>
      <div class="stat-cell"><div class="stat-key">已存证</div><div class="stat-num">${Number(st.certified || 0)}</div></div>
      <div class="stat-cell"><div class="stat-key">矩阵容量</div><div class="stat-num" style="font-size:1.35rem">${esc(fmtSize(Number(st.bytes || 0)))}</div></div>
      <div class="stat-cell"><div class="stat-key">原创资料</div><div class="stat-num">${Number((st.byLicense || {}).original || 0)}</div></div>
    </div>

    <div class="fp-tools">
      <input class="ann-input fp-search" id="fp-q" type="search" placeholder="按标题、上传者或指纹前缀搜">
      <select class="ann-input ann-input-sm" id="fp-kind">
        <option value="">全部类型</option>
        <option value="study">学习资料</option>
        <option value="exam">题库试卷</option>
      </select>
      <span class="fp-count" id="fp-count">共 ${rows.length} 格</span>
    </div>

    <div class="fp-grid" id="fp-grid"></div>
    <div class="fp-detail" id="fp-detail"><div class="empty">点任意一格查看这份资料的指纹与存证信息</div></div>
    <p class="fp-license-note">授权构成：${['original', 'authorized', 'cc', 'internal']
      .map((k) => `${licenseText(k)} ${Number((st.byLicense || {})[k] || 0)}`)
      .join(' · ')}</p>
  `;

  const grid = $('#fp-grid');
  const detail = $('#fp-detail');
  const counter = $('#fp-count');

  function paint() {
    const q = ($('#fp-q').value || '').trim().toLowerCase();
    const kind = $('#fp-kind').value;
    const list = rows.filter((row) => {
      if (kind && row.kind !== kind) return false;
      if (!q) return true;
      return [row.title, row.uploaderName, row.sha, row.sha8].join(' ').toLowerCase().includes(q);
    });
    counter.textContent = `共 ${list.length} 格`;
    grid.innerHTML = list.length
      ? list.map(fpCell).join('')
      : '<div class="empty">没有匹配的资料指纹</div>';
  }

  grid.addEventListener('click', (e) => {
    const cell = e.target.closest('.fp-cell');
    if (!cell) return;
    const row = rows.find((x) => String(x.id) === String(cell.dataset.id));
    if (!row) return;
    grid.querySelectorAll('.fp-cell.is-on').forEach((el) => el.classList.remove('is-on'));
    cell.classList.add('is-on');
    detail.innerHTML = fpDetailHtml(row);
  });

  $('#fp-q').addEventListener('input', paint);
  $('#fp-kind').addEventListener('change', paint);
  paint();
}

/* ---------------------------------------------------------- 协议独立页 */

function renderPrivacyPage() {
  setTopbar('协议全文');
  const source = $('#agreement-body');
  setStage(`
    <div class="page">
      <a class="back" href="#/">← 返回首页</a>
      <div class="page-head">
        <h1 class="page-title">隐私协议与免责声明</h1>
        <p class="page-sub">本页为完整条款，创建节点时需阅读至末尾并勾选同意。</p>
      </div>
      <div class="agreement-body" style="max-height:none;overflow:visible;mask-image:none;-webkit-mask-image:none">
        ${source.innerHTML}
      </div>
    </div>
  `);
}

/* ---------------------------------------------------------- 启动 */

let booted = false;

// 公开路径页（/create、/privacy）由 Worker 直接以真实路径返回，
// 目的是让搜索引擎拿到独立的 title 与 canonical。
// 进入应用后把地址还原成既有的 hash 形式，后续站内跳转都走哈希，不产生整页刷新。
const PATH_ROUTES = ['/create', '/privacy'];

// 静态公开页（服务端直出，正常不会加载本脚本）。
// 若某天这些路径又被 edge 缓存成 SPA 外壳，本脚本会在外壳里执行，
// 此时带版本参数重取一次真实页面，用户不会停在首页。
// 注意只列真正服务端直出的页面，/privacy 属于 SPA 路由，不能进来（否则多一次跳转）。
const STATIC_PAGES_HEAL = ['/about', '/faq', '/rights', '/changelog', '/help', '/announcements'];

(function healStaticPath() {
  const p = (location.pathname || '/').replace(/\/+$/, '') || '/';
  if (!STATIC_PAGES_HEAL.includes(p)) return;
  if (location.search) return;
  location.replace(p + '?v=2' + (location.hash || ''));
})();

function syncPathToHash() {
  if (location.hash) return;
  const p = (location.pathname || '/').replace(/\/+$/, '') || '/';
  if (PATH_ROUTES.includes(p)) {
    history.replaceState(null, '', '/#' + p);
  }
}

async function boot() {
  if (booted) return;
  booted = true;

  syncPathToHash();

  // 用户主动点「返回首页 / 公开首页」时允许在首页停留（否则已登录会被送往仪表盘）
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href="#/"], a[data-home]');
    if (a) state.allowHome = true;
  });

  // 先恢复会话，再决定首页/仪表盘走向，避免"显示已登录却停在首页"
  if (state.token) {
    const me = await api('/auth/me');
    if (me.ok) {
      state.identity = me.identity;
    } else {
      clearSession();
    }
  }
  await router();

  // 首屏渲染完再检查未确认的「通知 / 重要」公告，避免和路由渲染抢焦点
  checkForceAnnounce();

  // 私信：点亮信封角标、开始低频轮询，管理员强制私信排在公告门禁之后弹
  bindMailEntry();
  refreshMailBadge();
  startMailPoll();
  checkForceDmAfterAnnounce();

  // 捐赠：顶栏按钮常驻可用；首次访问在首屏与门禁之后自动提示一次
  bindDonate();
  setTimeout(() => maybeAutoDonate(), 2000);
}

window.addEventListener('hashchange', router);
window.addEventListener('DOMContentLoaded', boot);

/* 首屏启动延后到文件末尾：拓扑 / WebDAV 模块里的常量需先完成初始化，避免 TDZ */

/* ==========================================================
   节点拓扑 · 实时脉冲
   ========================================================== */

const NET_GEO = {
  北京: [116.4, 39.9], 天津: [117.2, 39.1], 河北: [114.5, 38.0], 山西: [112.5, 37.9],
  内蒙古: [111.7, 40.8], 辽宁: [123.4, 41.8], 吉林: [125.3, 43.9], 黑龙江: [126.6, 45.8],
  上海: [121.5, 31.2], 江苏: [118.8, 32.1], 浙江: [120.2, 30.3], 安徽: [117.3, 31.9],
  福建: [119.3, 26.1], 江西: [115.9, 28.7], 山东: [117.0, 36.7], 河南: [113.6, 34.8],
  湖北: [114.3, 30.6], 湖南: [113.0, 28.2], 广东: [113.3, 23.1], 广西: [108.3, 22.8],
  海南: [110.3, 20.0], 重庆: [106.5, 29.6], 四川: [104.1, 30.7], 贵州: [106.7, 26.6],
  云南: [102.7, 25.0], 西藏: [91.1, 29.6], 陕西: [108.9, 34.3], 甘肃: [103.8, 36.1],
  青海: [101.8, 36.6], 宁夏: [106.3, 38.5], 新疆: [87.6, 43.8], 香港: [114.2, 22.3],
  澳门: [113.5, 22.2], 台湾: [121.5, 25.0], 全国: [104.5, 33.5]
};

const NET_W = 1240;
const NET_H = 680;

let netTimer = null;
let netSig = '';
let netSeenT = 0;
let netNameOf = new Map();

function netProject(province) {
  const g = NET_GEO[province] || NET_GEO['全国'];
  const x = ((g[0] - 73) / 63) * (NET_W - 190) + 95;
  const y = ((54 - g[1]) / 37) * (NET_H - 160) + 80;
  return [Math.round(x), Math.round(y)];
}

function stopNetPoll() {
  if (netTimer) {
    clearInterval(netTimer);
    netTimer = null;
  }
}

function netAgo(t) {
  const d = Math.max(0, Date.now() - Number(t || 0));
  if (d < 60000) return '刚刚';
  if (d < 3600000) return `${Math.floor(d / 60000)} 分钟前`;
  if (d < 86400000) return `${Math.floor(d / 3600000)} 小时前`;
  return `${Math.floor(d / 86400000)} 天前`;
}

function netEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function renderNetwork() {
  stopNetPoll();
  netSig = '';
  netSeenT = 0;
  netNameOf = new Map();

  setStage(`
    <div class="net">
      <header class="net-head">
        <p class="net-kicker">NODE TOPOLOGY · LIVE</p>
        <h1 class="net-title">节点拓扑</h1>
        <p class="net-desc">每一个方块都是一所学校节点的现场。有新资料落地时，方块会扩散波纹，连线短暂变实——整张图是一块正在运行的电路板。</p>
      </header>
      <div class="net-kpis" id="net-kpis"></div>
      <div class="net-body">
        <div class="net-stage">
          <div class="net-grid" aria-hidden="true"></div>
          <div class="net-scan" aria-hidden="true"></div>
          <svg class="net-svg" id="net-svg" viewBox="0 0 ${NET_W} ${NET_H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="节点拓扑图"></svg>
          <div class="net-empty" id="net-empty" hidden>
            <p class="net-empty-t">还没有已建立的节点</p>
            <p class="net-empty-s">拓扑会在第一个节点认证通过后亮起</p>
            <a class="btn btn-solid" href="#/create">创建新节点</a>
          </div>
        </div>
        <aside class="net-feed">
          <p class="net-feed-title">实时事件</p>
          <div class="net-feed-list" id="net-feed-list">
            <p class="net-feed-empty">正在接入…</p>
          </div>
          <p class="net-feed-foot" id="net-feed-foot">每 5 秒同步一次</p>
        </aside>
      </div>
      <p class="dav-back"><a href="#/dav">把资料库挂载成网络磁盘 →</a></p>
    </div>
  `);

  document.title = '节点拓扑 · 逆流-方舟';
  setTopbar('节点拓扑 · 实时');

  await netRefresh();
  netTimer = setInterval(() => {
    if (parsePath() !== '/network') {
      stopNetPoll();
      return;
    }
    netRefresh();
  }, 5000);
}

async function netRefresh() {
  if (parsePath() !== '/network') {
    stopNetPoll();
    return;
  }
  const r = await api('/nodes/pulse');
  const svg = document.getElementById('net-svg');
  if (!svg) return;

  if (!r || !r.ok) {
    const empty = document.getElementById('net-empty');
    if (empty) {
      empty.hidden = false;
      empty.querySelector('.net-empty-t').textContent = '拓扑连接失败';
      empty.querySelector('.net-empty-s').textContent = (r && r.error) || '请稍后重试';
    }
    return;
  }

  netNameOf = new Map(r.nodes.map((n) => [n.id, n.school]));

  /* KPI */
  const kpis = document.getElementById('net-kpis');
  if (kpis) {
    const t = r.total || {};
    kpis.innerHTML = [
      ['节点', t.nodes || 0],
      ['学校', t.schools || 0],
      ['省份', t.provinces || 0],
      ['资料', t.docs || 0]
    ]
      .map(
        ([label, n]) =>
          `<div class="net-kpi"><span class="net-kpi-n">${String(n).padStart(2, '0')}</span><span class="net-kpi-l">${label}</span></div>`
      )
      .join('');
  }

  /* 节点集合变化才整体重绘，其余只做增量，避免每一轮都打断脉冲动画 */
  const sig = r.nodes.map((n) => n.id).sort().join(',');
  if (sig !== netSig) {
    drawNet(r.nodes);
    netSig = sig;
  }
  drawNetValues(r.nodes);

  const empty = document.getElementById('net-empty');
  if (empty) empty.hidden = r.nodes.length > 0;

  /* 第一轮只对齐时间基线，不把历史事件全部炸一遍 */
  if (!netSeenT) {
    netSeenT = Number(r.now || Date.now());
  } else {
    for (const ev of r.events || []) {
      if (Number(ev.t) > netSeenT) netPulse(ev.nodeId);
    }
    netSeenT = Math.max(netSeenT, Number(r.now || Date.now()));
  }

  renderNetFeed(r);
}

function drawNet(nodes) {
  const svg = document.getElementById('net-svg');
  if (!svg) return;

  const groups = new Map();
  for (const n of nodes) {
    const key = n.province || '全国';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(n);
  }

  /* 平台仓的动静没有省份归属：始终留一个"全国"锚点，作为它的落点 */
  if (!groups.has('全国')) groups.set('全国', []);

  const anchors = [];
  const links = [];
  const marks = [];

  for (const [prov, arr] of groups) {
    const [bx, by] = netProject(prov);
    anchors.push(
      `<g class="net-anchor" id="net-a-${netEsc(prov)}"><circle cx="${bx}" cy="${by}" r="3.5"></circle>` +
        `<text x="${bx}" y="${by - 12}" text-anchor="middle">${netEsc(prov)}</text></g>`
    );

    arr.forEach((n, i) => {
      let x = bx;
      let y = by;
      if (arr.length > 1) {
        const ring = i < 6 ? 0 : 1;
        const perRing = 6;
        const idx = ring === 0 ? i : i - perRing;
        const total = ring === 0 ? Math.min(arr.length, perRing) : arr.length - perRing;
        const a = (Math.PI * 2 * idx) / Math.max(total, 1) - Math.PI / 2;
        const rad = 66 + ring * 62;
        x = Math.round(bx + Math.cos(a) * rad);
        y = Math.round(by + Math.sin(a) * rad * 0.78);
      }
      /* 单节点省：方块压在锚点上会糊，往右上挪一点 */
      if (arr.length === 1) {
        x = bx + 22;
        y = by - 22;
      }

      links.push(
        `<path id="net-l-${n.id}" class="net-link" d="M ${bx} ${by} L ${x} ${y}"></path>`
      );
      marks.push(
        `<g class="net-node" id="net-n-${n.id}" data-id="${n.id}" transform="translate(${x} ${y})">` +
          `<circle class="net-halo" r="30"></circle>` +
          `<circle class="net-ring" r="20"></circle>` +
          `<rect class="net-box" x="-9" y="-9" width="18" height="18" rx="1.5"></rect>` +
          `<text class="net-label" y="36" text-anchor="middle">${netEsc(n.school)}</text>` +
          `<text class="net-sub" id="net-v-${n.id}" y="50" text-anchor="middle"></text>` +
          `<title>${netEsc(n.school)}</title>` +
          `</g>`
      );
    });
  }

  svg.innerHTML =
    `<text class="net-mark" x="${NET_W - 40}" y="${NET_H - 40}" text-anchor="end">ARK · 逆流而上</text>` +
    `<g class="net-links">${links.join('')}</g>` +
    `<g class="net-anchors">${anchors.join('')}</g>` +
    `<g class="net-marks">${marks.join('')}</g>`;
}

function drawNetValues(nodes) {
  for (const n of nodes) {
    const el = document.getElementById('net-v-' + n.id);
    if (el) {
      el.textContent = `${n.grade || '—'} · ${n.docs || 0} 份`;
    }
    const g = document.getElementById('net-n-' + n.id);
    if (g) {
      g.classList.toggle('pending', n.status !== 'verified');
    }
  }
}

function netPulse(nodeId) {
  const g = document.getElementById('net-n-' + nodeId);
  if (g) {
    g.classList.remove('net-pulse');
    /* 强制回流，让同一节点的连续脉冲能重新播放 */
    void g.getBoundingClientRect();
    g.classList.add('net-pulse');
    setTimeout(() => g.classList.remove('net-pulse'), 4600);
  }
  const l = document.getElementById('net-l-' + nodeId);
  if (l) {
    l.classList.add('live');
    setTimeout(() => l.classList.remove('live'), 4600);
  }
  /* 没有归属学校（平台资料库）的动静，点亮全国锚点，别让页面毫无反应 */
  if (!g) {
    const a = document.getElementById('net-a-全国');
    if (a) {
      a.classList.remove('net-pulse');
      void a.getBoundingClientRect();
      a.classList.add('net-pulse');
      setTimeout(() => a.classList.remove('net-pulse'), 4600);
    }
  }
}

function renderNetFeed(r) {
  const box = document.getElementById('net-feed-list');
  if (!box) return;
  const events = (r.events || []).slice(0, 8);
  if (!events.length) {
    box.innerHTML = '<p class="net-feed-empty">暂时还没有动静</p>';
    return;
  }
  const kindLabel = { study: '学习资料', exam: '题库' };
  box.innerHTML = events
    .map((ev) => {
      const name = (ev.nodeId && ev.nodeId !== 'platform') ? (netNameOf.get(ev.nodeId) || '未命名节点') : '平台资料库';
      let main = name;
      let sub = '';
      let kind = 'node';
      if (ev.type === 'upload') {
        kind = 'upload';
        sub = `上传了${kindLabel[ev.kind] || '资料'}${ev.grade ? ' · ' + ev.grade : ''}`;
      } else if (ev.type === 'download') {
        kind = 'download';
        sub = `有人下载了${kindLabel[ev.kind] || '资料'}`;
      } else if (ev.type === 'node-pending') {
        kind = 'pending';
        sub = '节点已创建，等待认证';
      } else {
        sub = '节点完成认证';
      }
      return (
        `<div class="net-feed-item" data-k="${kind}">` +
        `<span class="net-feed-dot"></span>` +
        `<div class="net-feed-txt"><p class="net-feed-main">${netEsc(main)}</p>` +
        `<p class="net-feed-sub">${netEsc(sub)} · ${netAgo(ev.t)}</p></div>` +
        `</div>`
      );
    })
    .join('');

  const foot = document.getElementById('net-feed-foot');
  if (foot) foot.textContent = `每 5 秒同步一次 · 更新于 ${new Date(r.now || Date.now()).toLocaleTimeString('zh-CN', { hour12: false })}`;
}

/* 离开页面时收掉轮询 */
window.addEventListener('hashchange', () => {
  if (parsePath() !== '/network') stopNetPoll();
});

/* ==========================================================
   WebDAV 挂载说明页
   ========================================================== */

const DAV_HOST = 'ark.example.com';
const DAV_URL = `https://${DAV_HOST}/dav`;
const DAV_UNC = `\\\\${DAV_HOST}@SSL\\dav`;

function davCopy(text, btn) {
  const done = () => {
    if (!btn) return;
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = old; }, 1600);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, () => toast('复制失败，请手动选中'));
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch { toast('复制失败，请手动选中'); }
  ta.remove();
}

function davRow(label, value, note) {
  return (
    `<div class="dav-row">` +
    `<p class="dav-row-label">${label}</p>` +
    `<div class="dav-cmd"><code>${netEsc(value)}</code>` +
    `<button type="button" class="dav-copy" data-copy="${netEsc(value)}">复制</button></div>` +
    (note ? `<p class="dav-row-note">${note}</p>` : '') +
    `</div>`
  );
}

function renderDav() {
  stopNetPoll();
  setStage(`
    <div class="net dav">
      <header class="net-head">
        <p class="net-kicker">WEBDAV MOUNT</p>
        <h1 class="net-title">挂载成磁盘</h1>
        <p class="net-desc">把资料库接进系统自带的文件管理器。映射一次，之后在「此电脑」里双击打开，和本地文件夹没有区别：站内资料按省份、年级、分类真实铺开，同时留一块可以随意拖拽的上传区——拖进去的文件会自己按目录名归档进资料库。</p>
      </header>

      <div class="dav-grid">
        <section class="dav-card">
          <p class="dav-card-k">WINDOWS 10 / 11</p>
          <ol class="dav-steps">
            <li>打开「此电脑」→ 顶部「映射网络驱动器」</li>
            <li>文件夹填下面这一行，勾选「使用其他凭据连接」</li>
            <li>账号填网站管理员账号，密码填登录密码</li>
          </ol>
          ${davRow('网络驱动器地址', DAV_UNC, '必须带 <code>@SSL</code>：Windows 不允许明文 HTTP 的 WebDAV。')}
          ${davRow('命令行等价写法', `net use Z: ${DAV_URL} /user:admin *`, '在命令提示符里执行，会提示输入密码；<code>Z:</code> 可换成任意空闲盘符。')}
          <p class="dav-tip">若提示「无法连接」，先在「服务」里确认 <code>WebClient</code> 已启动（默认自启）。</p>
        </section>

        <section class="dav-card">
          <p class="dav-card-k">macOS</p>
          <ol class="dav-steps">
            <li>访达 →「前往」→「连接服务器」（⌘K）</li>
            <li>输入下面的地址</li>
            <li>按提示输入管理员账号与密码</li>
          </ol>
          ${davRow('服务器地址', DAV_URL)}
          <p class="dav-tip">连接后会出现在访达侧边栏，可当作普通目录读写。</p>
        </section>
      </div>

      <div class="dav-grid dav-grid-2">
        <section class="dav-card">
          <p class="dav-card-k">目录结构</p>
          <ul class="dav-list">
            <li><code>资料库/</code> — 只读，就是站内资料库本身，按「省份 / 年级 / 分类 / 文件」铺开，双击即可打开。</li>
            <li><code>上传区/</code> — 可读写，自由新建文件夹、拖拽上传、改名、移动、删除，单文件上限 200 MB。</li>
            <li>资料库随站内更新自动同步，新入库的资料会在 1 分钟内出现在对应目录，不需要重新映射。</li>
            <li>历史版本（已被新版本取代的旧卷）不挂进磁盘，避免同名文件互相覆盖。</li>
            <li><b>上传区里拖进去的文件会自动入库</b>：按所在文件夹归到对应省份 / 年级 / 分类，一小时内进资料库，不需要再走上传页。</li>
            <li>Windows 自带 50 MB 单文件限制，超过会提示磁盘空间不足；大文件请走站内批量上传。</li>
          </ul>
        </section>

        <section class="dav-card dav-card-wide">
          <p class="dav-card-k">自动入库路径规范</p>
          <p class="dav-inline-note">文件夹名就是分类依据，层级可以少写，认不出的会落到「全国 / 通用」而不是被丢掉。</p>
          <div class="dav-tree">
            <div class="dav-tree-row"><span class="dav-tree-k">完整写法</span><code>上传区/湖南省/高三/题库/2024 长郡月考数学.pdf</code></div>
            <div class="dav-tree-row"><span class="dav-tree-k">省略分类</span><code>上传区/北京/八年级/期中物理复习.docx</code></div>
            <div class="dav-tree-row"><span class="dav-tree-k">只丢根目录</span><code>上传区/化学实验安全须知.pdf</code></div>
          </div>
          <ul class="dav-list">
            <li>分类文件夹写 <code>学习资料</code> 或 <code>题库</code>；不写就按文件名判断，出现「试卷 / 真题 / 答案 / 月考」等字样归到题库。</li>
            <li>省份支持「湖南 / 湖南省」两种写法；年级支持「初二 / 八年级」「高二 / 高二上」等写法。</li>
            <li>入库后与网页上传完全一致：同样计算内容指纹去重、写原创存证、标注出处为「上传区 / 原路径」，下载前照样弹来源声明。</li>
            <li>入库成功的文件会打上标记，重复扫描不会重复入库；改名成新路径再放进去才会被当成新资料。</li>
            <li>支持 pdf / word / ppt / excel / csv / txt / md / 压缩包 / 图片 / 音频 / 视频，超过 60 MB 的文件请走站内批量上传。</li>
          </ul>
        </section>

        <section class="dav-card">
          <p class="dav-card-k">权限与安全</p>
          <ul class="dav-list">
            <li>仅网站管理员账号可挂载；资料库目录任何写操作都会被拒绝，只给读。</li>
            <li>全程走 HTTPS，凭证使用标准 Basic 认证，不会明文传输。</li>
            <li>如提示密码错误，请先在站内重新登录确认密码，再回到资源管理器重新输入。</li>
            <li>公共电脑请在使用后断开映射：右键驱动器 →「断开」。</li>
          </ul>
        </section>
      </div>

      <p class="dav-back"><a href="#/network">← 回到节点拓扑</a> · <a href="#/library">进入资料库</a></p>
    </div>
  `);

  document.title = 'WebDAV 挂载 · 逆流-方舟';
  setTopbar('WebDAV 挂载');

  document.querySelectorAll('.dav-copy').forEach((btn) => {
    btn.addEventListener('click', () => davCopy(btn.dataset.copy || '', btn));
  });
}




/* ===== 首页驾驶舱：整屏活体现场 ============================== */

const bridgeState = {
  raf: 0,
  timer: 0,
  ticks: 0,
  nodes: [],
  mx: -999,
  my: -999,
  hover: '',
  sig: '',
  cv: null,
  ctx: null,
  w: 0,
  h: 0,
  bound: false
};

function bridgeClock() {
  const el = document.getElementById('bridge-clock');
  if (!el) return;
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  el.textContent = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

function bridgeResize() {
  const cv = bridgeState.cv;
  if (!cv) return;
  const r = cv.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  bridgeState.w = Math.max(1, Math.round(r.width));
  bridgeState.h = Math.max(1, Math.round(r.height));
  cv.width = Math.round(bridgeState.w * dpr);
  cv.height = Math.round(bridgeState.h * dpr);
  bridgeState.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function bridgeTicker() {
  const tk = document.getElementById('bridge-ticker');
  if (!tk) return;
  const pick = (id) => {
    const el = document.getElementById(id);
    if (!el) return '';
    const v = el.textContent.trim();
    return v && v !== '—' ? v : '';
  };
  const parts = [];
  const nodes = pick('stat-nodes');
  if (nodes) parts.push(`节点 ${nodes} 在线`);
  const prov = pick('stat-provinces');
  if (prov) parts.push(`覆盖 ${prov} 省`);
  const files = pick('stat-files');
  if (files) parts.push(`资料 ${files} 份`);
  parts.push('实时同步中');
  tk.textContent = parts.join(' · ');
}

async function bridgeLoad() {
  if (!document.getElementById('bridge-fx')) return;
  let r = null;
  try {
    r = await api('/nodes/pulse');
  } catch (e) {
    return;
  }
  if (!r || !Array.isArray(r.nodes)) return;

  const list = r.nodes.map((n) => ({
    prov: n.province || '全国',
    school: n.school || n.name || '',
    id: n.id || n.nodeId || ''
  }));

  const total = r.total || {};
  const pEl = document.getElementById('stat-provinces');
  if (pEl && total.provinces != null) pEl.textContent = String(total.provinces).padStart(2, '0');
  bridgeTicker();

  const sig = list.map((x) => x.prov + '|' + x.school).join(',');
  if (sig === bridgeState.sig) return;
  bridgeState.sig = sig;
  bridgeState.nodes = list;
}

function bridgeStop() {
  if (bridgeState.raf) cancelAnimationFrame(bridgeState.raf);
  if (bridgeState.timer) clearInterval(bridgeState.timer);
  bridgeState.raf = 0;
  bridgeState.timer = 0;
}

/* 把省份映射到画布坐标（复用拓扑页的投影，保证两处地理位置一致） */
function bridgeXY(prov, w, h) {
  const k = Math.min(w / NET_W, h / NET_H) * 1.06;
  const ox = (w - NET_W * k) / 2;
  const oy = (h - NET_H * k) / 2;
  const g = netProject(prov);
  return [ox + g[0] * k, oy + g[1] * k];
}

if (typeof window !== 'undefined') window.__bridgeXY = (prov) => bridgeXY(prov, bridgeState.w, bridgeState.h);

/* 背景星群：全屏细密网点，让稀疏的真实节点周围也有"网络在运转"的密度感 */
function bridgeWeb(w, h) {
  const sig = w + 'x' + h;
  if (bridgeState.webSig === sig && bridgeState.web) return bridgeState.web;
  let s = 987654321;
  const rnd = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  const count = w < 720 ? 46 : 88;
  const pts = [];
  for (let i = 0; i < count; i += 1) {
    pts.push([rnd() * w, rnd() * h, 0.6 + rnd() * 0.4, rnd(), rnd() * 6.28]);
  }
  const limit = w < 720 ? 78 : 132;
  const links = [];
  for (let i = 0; i < pts.length; i += 1) {
    for (let j = i + 1; j < pts.length; j += 1) {
      const d = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]);
      if (d < limit) links.push([i, j, d / limit]);
    }
  }
  bridgeState.webSig = sig;
  bridgeState.web = { pts, links };
  return bridgeState.web;
}

function bridgeDraw(t) {
  const ctx = bridgeState.ctx;
  const w = bridgeState.w;
  const h = bridgeState.h;
  if (!ctx || !w || !h) return;

  ctx.clearRect(0, 0, w, h);

  const mx = bridgeState.mx;
  const my = bridgeState.my;
  const hover = bridgeState.hover;
  const hasPtr = mx > -900;

  /* ---------- 坐标纸网格 ---------- */
  const grid = w < 720 ? 28 : 34;
  const px = hasPtr ? (mx - w / 2) * 0.016 : 0;
  const py = hasPtr ? (my - h / 2) * 0.016 : 0;

  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(214, 228, 248, 0.062)';
  ctx.beginPath();
  for (let x = (px % grid); x < w; x += grid) {
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, h);
  }
  for (let y = (py % grid); y < h; y += grid) {
    ctx.moveTo(0, Math.round(y) + 0.5);
    ctx.lineTo(w, Math.round(y) + 0.5);
  }
  ctx.stroke();

  /* 主干线：每 5 格一条稍亮的 */
  ctx.strokeStyle = 'rgba(214, 228, 248, 0.105)';
  ctx.beginPath();
  for (let x = (px % (grid * 5)); x < w; x += grid * 5) {
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, h);
  }
  for (let y = (py % (grid * 5)); y < h; y += grid * 5) {
    ctx.moveTo(0, Math.round(y) + 0.5);
    ctx.lineTo(w, Math.round(y) + 0.5);
  }
  ctx.stroke();

  /* ---------- 背景星群（真实节点之外的网络密度） ---------- */
  const web = bridgeWeb(w, h);
  const cX = w / 2;
  const cY = h / 2;
  const maxR = Math.hypot(cX, cY);
  const attenOf = (x, y) => {
    const d = Math.hypot(x - cX, y - cY) / maxR;
    return Math.min(1, 0.28 + d * 1.5);
  };

  ctx.lineWidth = 1;
  web.links.forEach(([i, j, r]) => {
    const a = web.pts[i];
    const b = web.pts[j];
    const att = Math.min(attenOf(a[0], a[1]), attenOf(b[0], b[1]));
    ctx.strokeStyle = `rgba(178, 206, 244, ${0.055 * (1 - r) * att * 2})`;
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.stroke();
  });

  web.pts.forEach((pt, i) => {
    const blink = 0.5 + 0.5 * Math.sin(t * (0.7 + pt[2] * 0.8) + pt[4]);
    const att = attenOf(pt[0], pt[1]);
    const a = (0.12 + blink * 0.3) * att;
    ctx.fillStyle = `rgba(206, 228, 255, ${a})`;
    ctx.beginPath();
    ctx.arc(pt[0], pt[1], 1.1 + blink * 0.9, 0, Math.PI * 2);
    ctx.fill();
    if (blink > 0.86 && att > 0.5) {
      ctx.strokeStyle = `rgba(196, 222, 255, ${0.3 * att})`;
      ctx.beginPath();
      ctx.arc(pt[0], pt[1], 5 + blink * 5, 0, Math.PI * 2);
      ctx.stroke();
    }
  });

  /* ---------- 扫描光带：被扫过的网格变亮 ---------- */
  const sweepY = ((t * 0.14) % 1.35 - 0.18) * h;
  const bandH = h * 0.16;
  const grad = ctx.createLinearGradient(0, sweepY - bandH, 0, sweepY + bandH);
  grad.addColorStop(0, 'rgba(150, 190, 255, 0)');
  grad.addColorStop(0.5, 'rgba(150, 190, 255, 0.085)');
  grad.addColorStop(1, 'rgba(150, 190, 255, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, sweepY - bandH, w, bandH * 2);

  ctx.strokeStyle = 'rgba(170, 205, 255, 0.26)';
  ctx.beginPath();
  ctx.moveTo(0, Math.round(sweepY) + 0.5);
  ctx.lineTo(w, Math.round(sweepY) + 0.5);
  ctx.stroke();

  /* ---------- 雷达环 + 旋转扫描 ---------- */
  const cxc = w / 2;
  const cyc = h / 2;
  const R = Math.min(w, h) * 0.42;

  ctx.strokeStyle = 'rgba(190, 214, 246, 0.145)';
  ctx.lineWidth = 1;
  [0.42, 0.7, 1].forEach((k) => {
    ctx.beginPath();
    ctx.arc(cxc, cyc, R * k, 0, Math.PI * 2);
    ctx.stroke();
  });

  ctx.strokeStyle = 'rgba(178, 206, 244, 0.05)';
  ctx.lineWidth = 1;
  [0.42, 0.72, 1].forEach((k) => {
    ctx.beginPath();
    ctx.ellipse(cxc, cyc, R * k, R * k * 0.42, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(cxc, cyc, R * k * 0.42, R * k, 0, 0, Math.PI * 2);
    ctx.stroke();
  });

  const ang = t * 0.42;
  const sweep = ctx.createConicGradient ? null : null;
  ctx.save();
  ctx.translate(cxc, cyc);
  ctx.rotate(ang);
  const cone = ctx.createLinearGradient(0, 0, R, 0);
  cone.addColorStop(0, 'rgba(170, 210, 255, 0.17)');
  cone.addColorStop(1, 'rgba(170, 210, 255, 0)');
  ctx.fillStyle = cone;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.arc(0, 0, R, -0.34, 0.02);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = 'rgba(200, 226, 255, 0.34)';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(R, 0);
  ctx.stroke();
  ctx.restore();

  /* ---------- 节点网络 ---------- */
  const hub = bridgeXY('全国', w, h);
  const nodes = bridgeState.nodes;
  const nodePos = nodes.map((n) => bridgeXY(n.prov, w, h));
  const seenProv = {};
  nodePos.forEach((pos, i) => {
    const key = nodes[i].prov || '全国';
    const k = seenProv[key] || 0;
    seenProv[key] = k + 1;
    if (k > 0) {
      const ang = (k * 2.4) % (Math.PI * 2);
      const rad = 30 + k * 10;
      pos[0] += Math.cos(ang) * rad;
      pos[1] += Math.sin(ang) * rad;
    }
  });
  const lit = hover === 'nodes' || hover === 'schools' || hover === 'files';

  /* 数据中心锚点 */
  const pulseHub = 0.5 + 0.5 * Math.sin(t * 1.15);
  ctx.save();
  ctx.translate(hub[0], hub[1]);
  ctx.strokeStyle = `rgba(180, 215, 255, ${0.24 + pulseHub * 0.22})`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(0, 0, 15 + pulseHub * 11, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(180, 215, 255, 0.12)';
  ctx.beginPath();
  ctx.arc(0, 0, 26 + pulseHub * 18, 0, Math.PI * 2);
  ctx.stroke();
  const hg = ctx.createRadialGradient(0, 0, 0, 0, 0, 30);
  hg.addColorStop(0, 'rgba(200, 226, 255, 0.5)');
  hg.addColorStop(1, 'rgba(200, 226, 255, 0)');
  ctx.fillStyle = hg;
  ctx.beginPath();
  ctx.arc(0, 0, 30, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(240, 246, 255, 1)';
  ctx.beginPath();
  ctx.moveTo(0, -5.4);
  ctx.lineTo(5.4, 0);
  ctx.lineTo(0, 5.4);
  ctx.lineTo(-5.4, 0);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  /* 连线 + 流动数据包 */
  nodePos.forEach((p2, i) => {
    const near = hasPtr ? Math.hypot(p2[0] - mx, p2[1] - my) < 190 : false;
    const provFocus = hover === 'provinces';
    const strong = near || lit || provFocus;
    const cx = (hub[0] + p2[0]) / 2 + (p2[1] - hub[1]) * 0.13;
    const cy = (hub[1] + p2[1]) / 2 - (p2[0] - hub[0]) * 0.13;

    ctx.strokeStyle = strong ? 'rgba(206, 230, 255, 0.9)' : 'rgba(196, 214, 240, 0.44)';
    ctx.lineWidth = strong ? 1.9 : 1.2;
    ctx.beginPath();
    ctx.moveTo(hub[0], hub[1]);
    ctx.quadraticCurveTo(cx, cy, p2[0], p2[1]);
    ctx.stroke();

    for (let k = 0; k < 3; k += 1) {
      const phase = ((t * 0.4) + i * 0.31 + k * 0.3333) % 1;
      const u = phase;
      const bx = (1 - u) * (1 - u) * hub[0] + 2 * (1 - u) * u * cx + u * u * p2[0];
      const by = (1 - u) * (1 - u) * hub[1] + 2 * (1 - u) * u * cy + u * u * p2[1];
      const fade = Math.sin(phase * Math.PI);
      ctx.fillStyle = `rgba(226, 240, 255, ${(strong ? 1 : 0.62) * fade})`;
      ctx.beginPath();
      ctx.arc(bx, by, strong ? 2.9 : 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
  });

  /* 节点本体 */
  nodePos.forEach((p2, i) => {
    const n = nodes[i];
    const near = hasPtr ? Math.hypot(p2[0] - mx, p2[1] - my) < 190 : false;
    const strong = near || lit || hover === 'provinces';

    const ph = (t * 0.55 + i * 0.37) % 1;
    ctx.strokeStyle = `rgba(180, 212, 255, ${(1 - ph) * (strong ? 0.5 : 0.24)})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(p2[0], p2[1], 10 + ph * 30, 0, Math.PI * 2);
    ctx.stroke();

    const size = w >= 640 ? (strong ? 11 : 9) : 7.5;

    const glow = ctx.createRadialGradient(p2[0], p2[1], 0, p2[0], p2[1], strong ? 40 : 27);
    glow.addColorStop(0, `rgba(196, 224, 255, ${strong ? 0.62 : 0.4})`);
    glow.addColorStop(0.45, `rgba(186, 216, 255, ${strong ? 0.2 : 0.12})`);
    glow.addColorStop(1, 'rgba(190, 220, 255, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(p2[0], p2[1], strong ? 40 : 27, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = strong ? 'rgba(248, 252, 255, 1)' : 'rgba(228, 240, 255, 0.9)';
    ctx.fillRect(p2[0] - size / 2, p2[1] - size / 2, size, size);

    ctx.strokeStyle = strong ? 'rgba(232, 244, 255, 0.85)' : 'rgba(206, 226, 250, 0.45)';
    ctx.lineWidth = 1;
    const box = size / 2 + (strong ? 7 : 5);
    [
      [-1, -1], [1, -1], [-1, 1], [1, 1]
    ].forEach(([sx, sy]) => {
      const len = strong ? 6 : 4;
      ctx.beginPath();
      ctx.moveTo(p2[0] + sx * box, p2[1] + sy * box - sy * len);
      ctx.lineTo(p2[0] + sx * box, p2[1] + sy * box);
      ctx.lineTo(p2[0] + sx * box - sx * len, p2[1] + sy * box);
      ctx.stroke();
    });

    if (w >= 640) {
      ctx.font = (strong ? '600 11.5px ' : '11.5px ') + 'ui-monospace, "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = strong ? 'rgba(244, 250, 255, 0.98)' : 'rgba(206, 222, 242, 0.72)';
      ctx.fillText(n.prov, p2[0] + box + 7, p2[1] - (strong ? 4 : 3));
      ctx.font = '9.5px ui-monospace, "JetBrains Mono", Consolas, monospace';
      ctx.fillStyle = strong ? 'rgba(178, 206, 240, 0.85)' : 'rgba(160, 184, 214, 0.5)';
      ctx.fillText('ONLINE', p2[0] + box + 7, p2[1] + (strong ? 9 : 8));
    }
  });

  /* 无节点时的呼吸口 */
  if (!nodePos.length) {
    const ph = (t * 0.5) % 1;
    ctx.strokeStyle = `rgba(180, 212, 255, ${(1 - ph) * 0.3})`;
    ctx.beginPath();
    ctx.arc(hub[0], hub[1], 32 + ph * 80, 0, Math.PI * 2);
    ctx.stroke();
  }

  /* ---------- 左右刻度尺 ---------- */
  ctx.strokeStyle = 'rgba(214, 228, 248, 0.2)';
  ctx.beginPath();
  for (let y = 0; y < h; y += 14) {
    const long = y % 70 === 0;
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(long ? 12 : 6, y + 0.5);
    ctx.moveTo(w, y + 0.5);
    ctx.lineTo(w - (long ? 12 : 6), y + 0.5);
  }
  ctx.stroke();
}

function bridgeStart() {
  const cv = document.getElementById('bridge-fx');
  const host = document.getElementById('home-bridge');
  if (!cv || !host || !cv.getContext) return;
  if (!bridgeState.ctx) bridgeState.ctx = cv.getContext('2d');
  bridgeState.cv = cv;
  window.__bridge = bridgeState;

  bridgeStop();
  bridgeResize();
  bridgeClock();
  bridgeLoad();

  bridgeState.mx = -999;
  bridgeState.my = -999;
  bridgeState.hover = '';

  if (!bridgeState.bound) {
    bridgeState.bound = true;

    host.addEventListener('pointermove', (e) => {
      const r = cv.getBoundingClientRect();
      bridgeState.mx = e.clientX - r.left;
      bridgeState.my = e.clientY - r.top;
    });
    host.addEventListener('pointerleave', () => {
      bridgeState.mx = -999;
      bridgeState.my = -999;
    });

    host.querySelectorAll('.hud-cell').forEach((cell, i) => {
      const keys = ['nodes', 'schools', 'provinces', 'files'];
      cell.addEventListener('pointerenter', () => { bridgeState.hover = keys[i] || ''; });
      cell.addEventListener('pointerleave', () => { bridgeState.hover = ''; });
    });

    window.addEventListener('resize', () => {
      if (bridgeState.raf) bridgeResize();
    });
  }

  bridgeState.timer = setInterval(() => {
    bridgeClock();
    bridgeState.ticks += 1;
    if (bridgeState.ticks % 8 === 0) bridgeLoad();
  }, 1000);

  const loop = () => {
    const home = document.getElementById('view-home');
    if (!home || home.hidden || !cv.isConnected) {
      bridgeStop();
      return;
    }
    bridgeDraw(performance.now() / 1000);
    bridgeState.raf = requestAnimationFrame(loop);
  };
  bridgeState.raf = requestAnimationFrame(loop);
}


/* 启动：所有模块常量与函数已就绪后再跑首屏 */
if (document.readyState !== 'loading') boot();
