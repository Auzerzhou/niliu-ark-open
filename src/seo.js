/* ============================================================
   SEO 模块
   ------------------------------------------------------------
   1) SPA_PAGES：首页 / 创建节点 / 隐私协议，复用 SPA 外壳，
      由 Worker 替换 head 里的 meta 块，给出各自的 title、
      description、canonical，避免所有路径都共用首页元信息。
   2) STATIC_PAGES：关于 / 常见问题，服务端直接渲染正文，
      不依赖 JS，中文搜索引擎也能读到完整内容。
   3) 两者共同决定 sitemap.xml 的内容，避免清单与页面脱节。
   ============================================================ */

export const SITE = 'https://ark.example.com';
export const TODAY = '2026-12-13';

const DEFAULT_TITLE = '逆流-方舟 · 公益资料分发平台 | 中小学学习资料与题库免费下载';
const DEFAULT_DESC =
  '逆流-方舟是公益性质的中小学资料分发平台，按地区与年级归档学习资料与题库，一所学校一个节点，教师与班主任可免费上传、下载、共建共享，全程不收费。';
const DEFAULT_KEYWORDS =
  '公益资料库,学习资料,题库,中小学资料,班主任资料,教案,试卷,免费下载,逆流-方舟,逆流而上你我皆是黑马';
/* Bing 站长验证码：部署后换成自己的；留空则不输出 msvalidate.01 */
const BING_VERIFY = '';

export const SPA_PAGES = {
  '/': {
    title: DEFAULT_TITLE,
    description: DEFAULT_DESC,
    keywords: DEFAULT_KEYWORDS,
    canonical: SITE + '/',
    changefreq: 'weekly',
    priority: '1.0'
  },
  '/create': {
    title: '创建学校节点 · 逆流-方舟 | 免费搭建本校资料库入口',
    description:
      '三步创建逆流-方舟学校节点：选择年级与省份学校、设置节点独立密码、阅读并同意协议即可开通。一所学校一个节点，本校教师共用同一入口上传与下载资料，全程免费。',
    keywords:
      '创建节点,学校资料库,班级资料,免费资料库搭建,教师资料共享,逆流-方舟节点,学校资料入口',
    canonical: SITE + '/create',
    changefreq: 'monthly',
    priority: '0.8'
  },
  '/privacy': {
    title: '隐私协议与免责声明 · 逆流-方舟',
    description:
      '逆流-方舟隐私协议与免责声明全文：说明节点创建时收集的年级、省份、学校名称与密码的处理方式（密码仅存加盐哈希），资料版权归属、禁止商业牟利与侵权处理规则。',
    keywords: '隐私协议,免责声明,资料版权,公益资料库规则,逆流-方舟协议',
    canonical: SITE + '/privacy',
    changefreq: 'yearly',
    priority: '0.4'
  }
};

/* ------------------------------------------------------------ 工具 */
function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const SHARED_HEAD = `<!-- 站长平台验证，与页面无关，勿删 -->
<meta name="msvalidate.01" content="${BING_VERIFY}">
<meta name="theme-color" content="#111111">`;

/* 生成 head 里的整块 meta（含 title），给 SPA 外壳与静态页共用 */
export function metaBlock(page, opts = {}) {
  const lines = [`<title>${esc(page.title)}</title>`];
  lines.push(`<meta name="description" content="${esc(page.description)}">`);
  if (page.keywords) lines.push(`<meta name="keywords" content="${esc(page.keywords)}">`);
  lines.push(`<meta name="robots" content="${opts.robots || 'index,follow'}">`);
  lines.push(SHARED_HEAD);
  if (page.canonical) lines.push(`<link rel="canonical" href="${page.canonical}">`);
  lines.push(`<meta property="og:type" content="website">`);
  lines.push(`<meta property="og:site_name" content="逆流-方舟">`);
  lines.push(`<meta property="og:title" content="${esc(page.title)}">`);
  lines.push(`<meta property="og:description" content="${esc(page.description)}">`);
  if (page.canonical) lines.push(`<meta property="og:url" content="${page.canonical}">`);
  lines.push(`<meta property="og:locale" content="zh_CN">`);
  lines.push(`<meta name="twitter:card" content="summary">`);
  lines.push(`<meta name="twitter:title" content="${esc(page.title)}">`);
  lines.push(`<meta name="twitter:description" content="${esc(page.description)}">`);
  if (opts.jsonLd) {
    lines.push('<script type="application/ld+json">');
    lines.push(JSON.stringify(opts.jsonLd, null, 2));
    lines.push('</script>');
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------ 关于 */
const ABOUT_SECTIONS = [
  {
    h: '一、这艘船是做什么的',
    ps: [
      '「代号：逆流-方舟」是一个公益性质的中小学资料分发平台。它装不下宏大的野心，只想解决一件具体的小事：让一所学校的老师，在需要一份试卷、一份教案的时候，不必再从零开始问人。',
      '这里没有付费墙，没有会员等级，没有广告位，也没有需要点掉的弹窗。资料由本校老师自愿上传，供同行免费取用；按地区与年级归档，一所学校一个节点。站点只做一件事：把散落在各个群聊、网盘里的教案、试卷与题库收拢起来，让下一个人少走一点弯路。'
    ]
  },
  {
    h: '二、名字的意思',
    ps: [
      '「逆流」取自「逆流而上，你我皆是黑马」。教育这件事大多是慢的、安静的、不被看见的：备一节课，改一遍卷子，把一个反复讲不通的知识点再讲一遍。这些动作不会立刻有回响，但它们确实在改变一些东西。',
      '「方舟」是我们对它的期待——一座能在信息洪流里稳住的小小载体。它不生产内容，只负责把值得留下的东西存好，等下一个需要它的人来取。'
    ]
  },
  {
    h: '三、我们对资料与版权的态度',
    ps: [
      '本站是内容的归档者，不是作者。节点内上传、传播的全部资料，其著作权及其他权利归原作者或权利人所有。上传前请确认已获得合法授权，或属于可以合法传播的范围。',
      '因此我们在上传界面标了红字：请清晰注明资料与试题的出处。出了纠纷，出处是第一份证据，也是对原作者最基本的尊重。本站为每份下载的 PDF 嵌入站点标志、原始出处、资料编号、下载者与下载时间的溯源水印，只为标明来源，不为限制使用。',
      '严禁把本站用于商业牟利，包括但不限于售卖资料、设置付费门槛、发布广告、引流至商业平台。若权利人认为内容侵犯其合法权益，可点击上传界面或资料卡片上的「侵权投诉」，也可直接发信至站长邮箱；投诉会同时送达网站管理员与该资料的上传者，我们会核实并采取删除、屏蔽等必要措施。'
    ]
  },
  {
    h: '四、为什么以学校为单位建节点',
    ps: [
      '同一所学校的老师，面对的是同一套教材进度、同一批考试安排。以学校为单位建节点，资料不会混进陌生的公共大池子：本校老师打开同一个入口，看到的就是本校在用的东西，不需要先筛掉一半无关内容。'
    ]
  },
  {
    h: '五、怎么加入',
    ps: [
      '01 创建节点：选择就读年级与省份学校，设置节点独立密码，阅读并同意《隐私协议与免责声明》，即创建完成，通常三分钟内可以做完。',
      '02 提交认证：新节点默认「待认证」，此时可以浏览资料库、可以下载资料，暂不能上传与生成分享链接。',
      '03 解锁全部权限：网站管理员核对通过后，节点自动解锁上传、分享、反馈跟进等全部功能，当前状态在控制台随时可见。'
    ]
  },
  {
    h: '六、我们收集什么，不收集什么',
    ps: [
      '创建节点时只收集三项：就读年级、所在省份、学校名称，以及由你自己设置的节点管理员密码。年级、省份与学校名称作为该节点的公开标识，用于同校用户的归属识别与资料检索；其中不包含真实姓名、学号、联系方式等个人身份信息，平台也不会主动索要。',
      '密码仅以加盐哈希（PBKDF2-SHA256）形式存储，平台无法还原、无法查看原始密码，也无法通过任何方式向你索取明文密码。上述信息不会被出售、出租或以其他方式提供给第三方，也不用于广告投放与商业推广。数据存放于 Cloudflare 提供的边缘网络与 KV 存储中。'
    ]
  },
  {
    h: '七、边界在哪里',
    ps: [
      '本站不保证任何一份资料的准确性。资料由上传者提供，可能过时、可能有笔误，甚至可能有错误。使用前请自行判断；涉及考试、评级等重要场合，请以教材与官方口径为准。',
      '本站由个人维护、公益运营，服务器与存储都由一个人负担。它可能变慢、可能中断，也可能在某个时刻安静地关站。真到那一天，希望它已经完成了它该做的事。'
    ]
  },
  {
    h: '八、怎么联系站长',
    ps: [
      '站长：Auzer　邮箱：Ark@example.com（版权投诉、节点认证、合作与问题反馈均可）。',
      '站内「反馈中心」是另一条正式通道（需节点登入），处理进度可在其中跟进。本平台由个人维护，回复可能不够及时，请见谅。'
    ]
  }
];

/* ------------------------------------------------------------ 常见问题 */
const FAQ_ITEMS = [
  {
    q: '逆流-方舟收费吗？',
    a: '不收费。本站为公益性质、非商业运营，不设会员、不卖资料、不放广告，也不会要求你充值或购买激活码。如果有人以本站名义向你收费，那不是我们。'
  },
  {
    q: '一个节点对应多大的范围？',
    a: '一所学校一个节点。节点就是这所学校老师的资料入口：从同一个入口浏览、下载、上传资料，并按年级与地区各归各位。'
  },
  {
    q: '创建节点需要准备什么？',
    a: '只需要三项：就读年级、所在省份与学校名称，以及你自己设置的节点密码。不需要真实姓名、学号、手机号或任何第三方账号。'
  },
  {
    q: '为什么上传入口用不了？',
    a: '新节点默认处于「待认证」状态，此时可以浏览资料库、可以下载资料，但不能上传，也不能生成分享链接。网站管理员核对通过后会自动解锁上传、分享与反馈跟进等全部功能，当前状态在控制台随时可见。'
  },
  {
    q: '节点密码存在哪里？会不会被看到？',
    a: '密码仅以加盐哈希（PBKDF2-SHA256）形式存储。平台无法还原、无法查看原始密码，也不会通过任何方式向你索取明文密码，请自行妥善保管。'
  },
  {
    q: '分享出去的链接会一直有效吗？',
    a: '不会。分享链接是限时只读的，到期自动失效；由分享页导出的 PDF 带有站点域名与溯源标记，用来标明资料来源。'
  },
  {
    q: '资料可以拿去售卖或发到付费社群吗？',
    a: '不可以。节点内资料的著作权及其他权利归原作者或权利人所有，平台明确禁止任何商业牟利行为，包括售卖资料、设置付费门槛与引流至商业平台。'
  },
  {
    q: '发现资料有误或侵权怎么办？',
    a: '资料页可以直接发起「举报」或「有误上报」，也可以在反馈中心跟进处理进度。权利人主张侵权时，平台将依法采取删除、屏蔽等必要措施。'
  },
  {
    q: '站内的资料会被搜索引擎搜到吗？',
    a: '不会。robots 已禁止抓取 /api/ 与 /share/，资料库与节点内容需要登入后才能访问；能被检索到的只有公开说明页，例如首页、创建节点、隐私协议、关于与常见问题。'
  }
];

const FAQ_JSONLD = {
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: FAQ_ITEMS.map((it) => ({
    '@type': 'Question',
    name: it.q,
    acceptedAnswer: { '@type': 'Answer', text: it.a }
  }))
};

const ABOUT_JSONLD = {
  '@context': 'https://schema.org',
  '@type': 'AboutPage',
  name: '关于逆流-方舟',
  url: SITE + '/about',
  inLanguage: 'zh-CN',
  isAccessibleForFree: true,
  about: {
    '@type': 'EducationalOrganization',
    name: '逆流-方舟',
    alternateName: 'NILIU·ARK',
    url: SITE + '/',
    email: 'Ark@example.com',
    founder: { '@type': 'Person', name: 'Auzer' },
    description:
      '公益性质的中小学资料分发平台，一所学校一个节点，教师可免费上传与下载学习资料与题库。'
  }
};

/* ------------------------------------------------------------ 创作者权益保护 */

const COPYRIGHT_MAIL = 'ark@example.com';

const RIGHTS_SECTIONS = [
  {
    h: '先讲清楚一件事：我们不靠"声明"保护版权，靠机制',
    ps: [
      '公益不等于可以随便用别人的东西。逆流-方舟上的每一份资料，权利仍然归原作者与权利人所有；平台只是把它收拢、标注出处、让同一所学校的老师少走几步路。',
      '所以下面写的不是承诺，而是站内已经跑起来的机制：上传那一刻起，资料就有了身份、有了溯源、有了可以被外部核验的凭据。'
    ]
  },
  {
    h: '一、上传即存证：每份资料都有唯一编号与指纹',
    ps: [
      '任何一份资料上传完成时，系统会立刻生成一条存证记录：存证编号（如 DHXA9SDHY3S）、文件 SHA-256 摘要、服务器侧的存证时间、上传者署名，以及站点签名。',
      '这条记录可以被任何第三方核验：打开 /v/存证编号 或资料身份页 /d/资料ID，即可看到该文件当时的内容指纹与登记时间。文件哪怕被改过一个字节，指纹都会对不上。',
      '需要说明边界：存证证明的是"这份内容在某年某月某日以这个指纹存在于本站"，它不代替著作权登记，也不直接证明著作权归属。它是你在维权时说清"我什么时候就有这份东西"的一手材料。'
    ]
  },
  {
    h: '二、授权分级：能不能往外传，标签上写明白',
    ps: [
      '上传时必须选择授权类型，四类标签直接展示在资料卡片与下载页上：原创（本站首次公开）、已获授权（权利人许可转载）、CC 授权（按对应协议使用）、仅内部教学（不得外传、不得公开）。',
      '标签不是装饰。下载者在拿走文件之前就能看到它属于哪一类，后续出现越界传播，责任边界也清晰：是使用者无视了标注，而不是平台默许了滥用。'
    ]
  },
  {
    h: '三、PDF 逐页水印：每一页都写着它从哪来',
    ps: [
      '从本站下载的 PDF，每一页都会嵌入溯源水印，内容包括原始出处、站点地址、资料授权类型、存证编号与本次下载的追踪号。',
      '追踪号能定位到具体是哪一次下载流出的文件，协作者的下载还会带 M- 开头的成员标记。也就是说，一份文件被截图、转发、上传到别处，仍然能从纸面上读回它的来源。',
      '同样说清局限：水印可以被裁剪、被重新排版。它提高的是搬运成本、留下的是线索，不是不可破解的锁。'
    ]
  },
  {
    h: '四、零宽指纹：看不见的那一层来源标记',
    ps: [
      '除了看得见的水印，资料标题、出处、身份页与存证核验页里还嵌入了零宽字符指纹——肉眼完全不可见，复制粘贴却会一起带走。',
      '资料库提供「来源反查」：把从别处拿到的一段文字粘进来，就能判断它是否出自本站某份资料、出自哪一份。',
      '这一层专门对付"改个标题就说是自己的"这类搬运。'
    ]
  },
  {
    h: '五、转载要走流程，许可可以核验',
    ps: [
      '想转载、改编或把资料用进公开出版物，站内有正式通道：提交转载授权申请，写清用途与范围，由节点管理员或平台审批。通过后生成 LK- 开头的许可凭证，许可页可被第三方查验。',
      '没有许可凭证的转载，一律视为未授权转载——不管转载者是不是老师，也不管是不是"只发在班级群里"。'
    ]
  },
  {
    h: '六、投诉不需要登录，版权投诉先隐后核',
    ps: [
      '任何人（包括不是本站用户的权利人）都可以提交侵权投诉，不需要注册、不需要账号。投诉类型涵盖版权侵权、未授权转载、试题版权争议、署名或出处错误。',
      '涉及版权的投诉会触发「先隐后核」：相关资料的下载入口立即暂停，进入核查状态；核查期间管理员会联系上传者补充授权材料。核查结果只有两种——材料成立则恢复下载，不成立则下架该资料。',
      '处理全程留痕，投诉人可以凭工单跟进进度，平台也会给出明确结论，不会"看完就没了"。'
    ]
  },
  {
    h: '七、分享链接可控：能限时、限次、一次性、可吊销',
    ps: [
      '站内的分享链接不是永久公开地址，生成时可以设定有效期、访问次数上限、是否一次性（打开一次即失效）、是否绑定首位访问者，随时可以手动吊销。',
      '真正的文件下载也不走裸链接：点击下载先领取一张 5 分钟有效的签名票据，过期即废。链接被贴到公开论坛，也不会变成长期免费下载点。'
    ]
  },
  {
    h: '八、抓取与扩散控制',
    ps: [
      '搜索引擎被明确挡在资料之外：robots 禁止抓取文件取件路径、资料身份页与存证页，资料库与节点内容需要登入才能访问。能被搜到的只有公开说明页。',
      '批量下载设有阈值保护：同一账号短时间大量拉取会触发冷却，避免有人把整个资料库打包搬走。',
      '每一条对外分享出去的链接都带站点落款——这既是传播，也是把来源钉在原处。'
    ]
  },
  {
    h: '九、我们做不到什么（这部分也照实写）',
    ps: [
      '平台不是执法机关：没有强制下架全网内容的能力，也不能替你起诉侵权方。我们能做的是保存证据、快速处置站内侵权、提供可核验的凭据，剩下的需要你通过协商、平台投诉或法律途径主张。',
      '水印与指纹提高搬运成本，但不能阻止恶意裁剪与二次录入。',
      '存证不等于著作权登记。想要更强的法律效力，建议同步做正式的版权登记或时间戳存证。'
    ]
  },
  {
    h: '十、发现侵权、需要维权，直接写信给我们',
    ps: [
      '如果你是在本站发现自己的资料被他人以"原创"名义上传，或者你是在站外发现本站资料被越界使用，都可以直接联系创作者维权邮箱。',
      '请在邮件中尽量写清：资料名称或存证编号、你认为被侵权的具体内容、你的权利依据（原始文件、发布时间、版权登记等），以及你希望的处置方式。',
      '我们会在收到邮件后尽快核实：站内资料先按「先隐后核」暂停下载，再与上传者核对授权来源；查实即下架并记录，查不实会向你说明理由。'
    ]
  }
];

const RIGHTS_JSONLD = {
  '@context': 'https://schema.org',
  '@type': 'WebPage',
  name: '我们全力保护创作者的权益 · 逆流-方舟',
  description:
    '逆流-方舟创作者权益保护说明：上传即存证、授权分级、PDF 逐页水印、零宽指纹反查、转载许可、先隐后核的侵权投诉、可控分享链接与抓取控制，以及创作者维权邮箱。',
  url: SITE + '/rights',
  inLanguage: 'zh-CN',
  isPartOf: { '@type': 'WebSite', name: '逆流-方舟', url: SITE },
  publisher: { '@type': 'Organization', name: '逆流-方舟', email: COPYRIGHT_MAIL }
};

export const STATIC_PAGES = {
  '/about': {
    title: '关于逆流-方舟 · 公益资料分发平台的定位与规则',
    description:
      '逆流-方舟（NILIU·ARK）关于页：站点标识与中英文名称、站长 Auzer 与联系邮箱 Ark@example.com、已创建节点清单，以及平台性质、内容边界、资料版权与初衷。',
    keywords:
      '关于逆流-方舟,NILIU ARK,站长Auzer,Ark@example.com,公益资料平台,学校节点,已创建节点,资料共享规则,非商业,逆流而上你我皆是黑马',
    canonical: SITE + '/about',
    changefreq: 'monthly',
    priority: '0.6',
    h1: '关于逆流-方舟',
    sub: '一个不收费、不放广告的学校资料分发入口：它是怎么运转的，边界又在哪里。',
    sections: ABOUT_SECTIONS,
    jsonLd: ABOUT_JSONLD
  },
  '/faq': {
    title: '常见问题 · 逆流-方舟 | 收费、节点认证、资料版权与收录范围',
    description:
      '逆流-方舟常见问题：是否收费、节点范围与创建所需信息、待认证状态为何不能上传、密码如何存储、分享链接有效期、资料能否商用、侵权如何处理、站内资料是否会被搜索引擎收录。',
    keywords: '逆流-方舟常见问题,节点认证,待认证,资料版权,分享链接有效期,公益资料库FAQ',
    canonical: SITE + '/faq',
    changefreq: 'monthly',
    priority: '0.6',
    h1: '常见问题',
    sub: '关于收费、节点认证、密码存储、分享链接与资料版权的常见疑问。',
    faq: FAQ_ITEMS,
    jsonLd: FAQ_JSONLD
  },
  '/rights': {
    title: '我们全力保护创作者的权益 · 逆流-方舟',
    description:
      '逆流-方舟如何保护创作者权益：上传即生成存证编号与 SHA-256 指纹、四类授权分级标注、PDF 逐页溯源水印、零宽指纹来源反查、转载授权与 LK 许可凭证、免登录的侵权投诉与「先隐后核」、可控分享链接与抓取控制。创作者维权邮箱 ark@example.com。',
    keywords:
      '创作者权益保护,资料版权,原创存证,存证编号,SHA-256,PDF水印,零宽指纹,来源反查,转载授权,侵权投诉,先隐后核,维权邮箱,ark@example.com,逆流-方舟',
    canonical: SITE + '/rights',
    changefreq: 'monthly',
    priority: '0.7',
    h1: '我们全力保护创作者的权益',
    sub: '公益免费与"权利可追溯"并不冲突：这里写下我们真正在用的保护手段、它们能做到什么，以及做不到什么。',
    sections: RIGHTS_SECTIONS,
    mail: { label: '创作者维权邮箱', address: COPYRIGHT_MAIL, note: '侵权投诉、授权核实、下架申请，都可以直接写信到这里。' },
    jsonLd: RIGHTS_JSONLD
  },
  '/changelog': {
    title: '更新日志 · 逆流-方舟 | 每一次真实改动的记录',
    description:
      '逆流-方舟公开更新日志：从开站的节点与资料库，到团队协作、原创权益保护，再到更新日志、帮助中心、资料指纹矩阵与公告系统，按版本逐条记录站点真实改动与设计取舍。',
    keywords:
      '逆流-方舟更新日志,版本记录,功能上线,团队协作,原创权益保护,资料指纹矩阵,公告系统,公益资料库',
    canonical: SITE + '/changelog',
    changefreq: 'weekly',
    priority: '0.7',
    h1: '更新日志',
    sub: '只记真实改动：改了什么、为什么改、改完在站上哪里能看到。',
    dynamic: true
  },
  '/help': {
    title: '帮助中心 · 逆流-方舟 | 节点、上传下载、团队协作与版权说明',
    description:
      '逆流-方舟帮助中心：节点是什么、如何创建与认证、支持的上传格式与配额、重复文件如何判定、下载链接时效、团队协作邀请与协作者登入、存证编号与侵权投诉流程，以及常见故障的排查方法。',
    keywords:
      '逆流-方舟帮助,节点是什么,如何创建节点,上传格式,上传配额,团队协作邀请,协作者登入,存证编号,侵权投诉,下载链接时效',
    canonical: SITE + '/help',
    changefreq: 'weekly',
    priority: '0.7',
    h1: '帮助中心',
    sub: '按场景整理的说明：第一次来、准备上传、要分享、遇到问题，都能在这里找到对应答案。',
    dynamic: true
  },
  '/announcements': {
    title: '平台公告 · 逆流-方舟 | 维护通知、功能上线与规则调整',
    description:
      '逆流-方舟平台公告：站点维护安排、功能上线、规则调整与重要提醒，按发布时间倒序排列，重要公告置顶显示，同步显示在站点首页。',
    keywords: '逆流-方舟公告,平台通知,站点维护,功能上线,规则调整,公益资料库',
    canonical: SITE + '/announcements',
    changefreq: 'daily',
    priority: '0.6',
    h1: '平台公告',
    sub: '平台要统一告知的事都在这里：维护、上线、规则调整。重要公告会置顶，也会出现在首页。',
    dynamic: true
  }
};

/* 可索引路径清单，供 sitemap 使用 */
export function indexableUrls() {
  const rows = [];
  for (const [path, page] of Object.entries(SPA_PAGES)) {
    rows.push({ path, ...page });
  }
  for (const [path, page] of Object.entries(STATIC_PAGES)) {
    rows.push({
      path,
      title: page.title,
      changefreq: page.changefreq,
      priority: page.priority
    });
  }
  return rows;
}

export function renderSitemap() {
  const urls = indexableUrls()
    .map(
      (u) => `  <url>
    <loc>${u.canonical || SITE + u.path}</loc>
    <lastmod>${TODAY}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

/* ------------------------------------------------------------ 静态页渲染 */
const SITE_FOOT = `<footer class="foot">
  <span>代号：逆流-方舟 · 公益性质资料分发平台</span>
  <span class="foot-host">ark.example.com</span>
  <span class="foot-right">
    <a href="/announcements">公告</a>
    <a href="/changelog">更新日志</a>
    <a href="/help">帮助中心</a>
    <a href="/rights">创作者权益保护</a>
    <a href="/about">关于</a>
    <a href="/faq">常见问题</a>
    <a href="/privacy">隐私协议</a>
  </span>
</footer>`;

const SITE_HEADER = `<header class="topbar">
  <a class="brand" href="/">
    <span class="brand-cn">逆流</span>
    <span class="brand-sep">/</span>
    <span class="brand-en">ARK</span>
  </a>
  <div class="topbar-meta">
    <span class="pulse" aria-hidden="true"></span>
    <span>公益 · 非商业 · 共建</span>
  </div>
</header>`;

/* ------------------------------------------------------------ 关于页专属区块 */

function aboutHeroHtml() {
  return `<section class="about-hero">
    <img class="about-logo" src="/logo.png" alt="逆流-方舟 站点标识" width="120" height="120">
    <div class="about-title">
      <h1 class="about-name-cn">逆流-方舟</h1>
      <p class="about-name-en">NILIU<span class="about-dot">·</span>ARK</p>
      <p class="about-tagline">逆流而上，你我皆是黑马</p>
    </div>
    <dl class="about-meta">
      <div><dt>站长</dt><dd>Auzer</dd></div>
      <div><dt>联系邮箱</dt><dd><a href="mailto:Ark@example.com">Ark@example.com</a></dd></div>
    </dl>
  </section>`;
}

function aboutNodesHtml(nodes, nodesError) {
  const list = Array.isArray(nodes) ? nodes : [];
  const schools = new Set(list.map((n) => String(n.province || '') + '/' + String(n.school || ''))).size;

  let inner;
  if (nodesError) {
    inner = '<div class="empty">节点清单读取失败，稍后刷新即可恢复</div>';
  } else if (!list.length) {
    inner = '<div class="empty">还没有节点。成为第一个，把本校资料收拢起来。</div>';
  } else {
    inner =
      '<ul class="about-node-list">' +
      list
        .map((n) => {
          const st = n.status || 'verified';
          const label =
            n.statusLabel || (st === 'verified' ? '已认证' : st === 'pending' ? '待认证' : '已驳回');
          return `<li>
        <span class="an-school">${esc(n.school || '未命名学校')}</span>
        <span class="an-meta">${esc(n.province || '')} · ${esc(n.grade || '')}</span>
        <span class="badge badge-${esc(st)}">${esc(label)}</span>
      </li>`;
        })
        .join('') +
      '</ul>';
  }

  return `<section class="about-nodes">
    <div class="about-sec-head">
      <h2>已创建的节点</h2>
      <span>${list.length} 个节点 · ${schools} 所学校</span>
    </div>
    ${inner}
  </section>`;
}

export function renderStaticPage(path, opts = {}) {
  const page = STATIC_PAGES[path];
  if (!page) return null;

  /* 动态内容页（更新日志 / 帮助中心 / 公告）：正文由调用方生成后传入。
     这样公告这种需要读存储的页面，也能复用静态页的骨架与 no-store 策略 */
  if (page.dynamic) return renderStaticDocument(page, opts.bodyHtml || '');

  const isAbout = path === '/about';

  let body = '';
  if (page.sections) {
    body = page.sections
      .map(
        (sec) =>
          `      <h3>${esc(sec.h)}</h3>` + sec.ps.map((p) => `      <p>${esc(p)}</p>`).join('\n')
      )
      .join('\n');
  }
  if (page.faq) {
    body = page.faq
      .map((it) => `      <h3>${esc(it.q)}</h3>\n      <p>${esc(it.a)}</p>`)
      .join('\n');
  }
  if (page.mail) {
    body +=
      `\n      <section class="creator-mail">` +
      `\n        <p class="creator-mail-label">${esc(page.mail.label)}</p>` +
      `\n        <a class="creator-mail-addr" href="mailto:${esc(page.mail.address)}">${esc(page.mail.address)}</a>` +
      `\n        <p class="creator-mail-note">${esc(page.mail.note)}</p>` +
      `\n      </section>`;
  }

  const css = 'max-height:none;overflow:visible;mask-image:none;-webkit-mask-image:none';

  const headBlock = isAbout
    ? aboutHeroHtml() + '\n' + aboutNodesHtml(opts.nodes, opts.nodesError)
    : `  <div class="page-head">
    <h1 class="page-title">${esc(page.h1)}</h1>
    <p class="page-sub">${esc(page.sub)}</p>
  </div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${metaBlock(page, { jsonLd: page.jsonLd })}
<link rel="stylesheet" href="/styles.css">
<link rel="icon" href="/favicon.png">
<link rel="apple-touch-icon" href="/icon-180.png">
</head>
<body>

<div class="grid-veil" aria-hidden="true"></div>

${SITE_HEADER}

<main class="page${isAbout ? ' page-about' : ''}">
  <a class="back" href="/">← 返回首页</a>
${headBlock}
  <div class="agreement-body about-body" style="${css}">
${body}
  </div>
</main>

${SITE_FOOT}

</body>
</html>
`;
}

/* 动态内容页骨架：与静态页共用 header / 页脚 / meta，
   区别只在正文容器不加滚动限制（内容可以任意长）。 */
export function renderStaticDocument(page, bodyHtml) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${metaBlock(page, { jsonLd: page.jsonLd })}
<link rel="stylesheet" href="/styles.css">
<link rel="icon" href="/favicon.png">
<link rel="apple-touch-icon" href="/icon-180.png">
</head>
<body>

<div class="grid-veil" aria-hidden="true"></div>

${SITE_HEADER}

<main class="page doc-page">
  <a class="back" href="/">← 返回首页</a>
  <div class="page-head">
    <h1 class="page-title">${esc(page.h1)}</h1>
    <p class="page-sub">${esc(page.sub)}</p>
  </div>
${bodyHtml}
</main>

${SITE_FOOT}

</body>
</html>
`;
}
