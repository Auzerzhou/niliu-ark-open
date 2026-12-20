/**
 * IndexNow 主动推送脚本
 *
 * 用途：把站点公开页面（或指定 URL）主动推给 Bing / Yandex 等参与
 * IndexNow 的搜索引擎，跳过「等爬虫自己发现」的等待期。
 *
 * 用法：
 *   node scripts/indexnow.mjs                  # 推送 sitemap 中的全部公开页
 *   node scripts/indexnow.mjs /about /faq      # 只推送指定路径
 *   node scripts/indexnow.mjs https://ark.example.com/about   # 也支持完整 URL
 *
 * key 文件位于 public/<KEY>.txt，必须能通过 https://<host>/<KEY>.txt 访问，
 * 否则搜索引擎会拒绝（202 后的校验会失败）。
 */

const HOST = process.env.INDEXNOW_HOST || '';
const KEY = process.env.INDEXNOW_KEY || '';
const ORIGIN = `https://${HOST}`;
const KEY_LOCATION = `${ORIGIN}/${KEY}.txt`;

/** 从线上 sitemap 读取公开 URL 清单 */
async function urlsFromSitemap() {
  const res = await fetch(`${ORIGIN}/sitemap.xml`);
  if (!res.ok) throw new Error(`sitemap 读取失败：HTTP ${res.status}`);
  const xml = await res.text();
  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  if (!urls.length) throw new Error('sitemap 中没有找到 <loc>');
  return urls;
}

function normalize(arg) {
  if (/^https?:\/\//i.test(arg)) return arg;
  return `${ORIGIN}${arg.startsWith('/') ? arg : `/${arg}`}`;
}

async function submit(urlList) {
  const payload = {
    host: HOST,
    key: KEY,
    keyLocation: KEY_LOCATION,
    urlList,
  };

  const endpoints = ['https://api.indexnow.org/indexnow', 'https://www.bing.com/indexnow'];
  let lastOk = false;

  for (const ep of endpoints) {
    const res = await fetch(ep, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
    });
    console.log(`[indexnow] ${ep} -> ${res.status} ${res.statusText}`);
    if (res.status === 200 || res.status === 202) lastOk = true;
  }

  if (!lastOk) throw new Error('IndexNow 推送失败：所有端点均未返回 200/202');
  return true;
}

/** 推送前先确认 key 文件可访问，避免无效提交 */
async function assertKeyReachable() {
  const res = await fetch(KEY_LOCATION, { cache: 'no-store' });
  const text = (await res.text()).trim();
  if (!res.ok || text !== KEY) {
    throw new Error(`key 文件校验失败：${KEY_LOCATION} 返回 ${res.status}，内容不匹配`);
  }
  console.log(`[indexnow] key 校验通过：${KEY_LOCATION}`);
}

const args = process.argv.slice(2);
const targets = args.length ? args.map(normalize) : await urlsFromSitemap();

await assertKeyReachable();
console.log(`[indexnow] 待推送 ${targets.length} 条：`);
targets.forEach((u) => console.log(`  - ${u}`));
await submit(targets);
console.log('[indexnow] 推送完成。收录结果请用 site:' + HOST + ' 复测，通常数小时至数天生效。');
