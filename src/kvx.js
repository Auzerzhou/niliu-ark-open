/**
 * KV 存储的可降级封装。
 *
 * 背景：Cloudflare KV 免费计划限制「每天写入次数」，一旦超限，put/delete 全部返回
 * 10048 (your account has reached the free usage limit for this operation for today)，
 * 于是上传、替换、删除、配额计数等一切需要写 KV 的链路整体不可用。
 * R2 的免费额度（每月 100 万次 A 类 / 1000 万次 B 类操作）宽裕得多，所以这里把
 * R2 当作可靠落地层，KV 退化为尽力而为的缓存：
 *
 *   写：先落 R2（必须成功），再尽力同步 KV（失败静默忽略，不影响业务）
 *   读：先读 R2，R2 没有（改造前的存量数据）再回退 KV
 *   删：两边都删，KV 删失败也不影响结果
 *   列：R2 与 KV 结果合并去重，同名以 R2 为准
 *
 * R2 侧 key 统一加 `kv/` 前缀并 URI 编码，避免和资料文件本体（files/ 等）冲突，
 * 同时保证前缀编码后仍保持「前缀关系」，list 过滤才有效。
 * 过期时间（expirationTtl）由 customMetadata.e 承载，读取与列表时惰性判定。
 */
const R2_PREFIX = 'kv/';

const encKey = (key) => R2_PREFIX + encodeURIComponent(key);

function expOf(opts) {
  const ttl = opts && Number(opts.expirationTtl);
  return ttl > 0 ? Date.now() + ttl * 1000 : 0;
}

function metaRaw(opts) {
  if (!opts || !opts.metadata) return 'null';
  try {
    return JSON.stringify(opts.metadata);
  } catch (e) {
    return 'null';
  }
}

/**
 * 只写 R2，完全不碰 KV。
 *
 * 用于高频写入的数据（例如站内私信：每发一条都要落地一次），
 * 避免把 KV 每日写入额度耗在聊天记录上。读路径仍走 kvxGet，兼容 KV 回退。
 */
export async function kvxPutR2(env, key, value, opts) {
  const body = typeof value === 'string' ? value : String(value);
  const exp = expOf(opts);
  await env.FILES.put(encKey(key), body, {
    customMetadata: { m: metaRaw(opts), e: String(exp) }
  });
}

export async function kvxPut(env, key, value, opts) {
  const body = typeof value === 'string' ? value : String(value);
  const exp = expOf(opts);
  await env.FILES.put(encKey(key), body, {
    customMetadata: { m: metaRaw(opts), e: String(exp) }
  });
  try {
    await env.NODES.put(key, body, opts || {});
  } catch (e) {
    // KV 今日写入额度可能已用尽；R2 已落地，忽略即可
  }
}

export async function kvxGet(env, key, type) {
  let obj = null;
  try {
    obj = await env.FILES.get(encKey(key));
  } catch (e) {
    obj = null;
  }
  if (obj) {
    const cm = obj.customMetadata || {};
    // 墓碑：KV 侧删不掉时留下的删除标记，直接视为不存在
    if (cm.t === '1') return null;
    const exp = Number(cm.e || 0);
    if (exp && exp < Date.now()) return null;
    const text = await obj.text();
    if (type === 'json') {
      try {
        return JSON.parse(text);
      } catch (e) {
        return null;
      }
    }
    return text;
  }
  // 兼容改造前只存在于 KV 的存量数据
  try {
    return await env.NODES.get(key, type);
  } catch (e) {
    return null;
  }
}

/**
 * 只回填 R2 侧的列表元数据（customMetadata.m），正文原样保留。
 *
 * 用途：改造前的存量对象只有正文、没有列表元数据，列表与统计会读成
 * 「无分类 / 无指纹 / 未过期」的残缺记录。回填时只写 R2，不写 KV，
 * 免得为修历史数据消耗 KV 每日写入额度。
 * 返回 true 表示已回填，false 表示没有正文可回填。
 */
export async function kvxPutMeta(env, key, metadata) {
  const raw = JSON.stringify(metadata || {});
  let obj = null;
  try {
    obj = await env.FILES.get(encKey(key));
  } catch (e) {
    obj = null;
  }
  if (obj) {
    const cm = obj.customMetadata || {};
    // 墓碑记录（删除标记）不参与回填，否则等于把已删除的 key 复活
    if (cm.t === '1') return false;
    const text = await obj.text();
    await env.FILES.put(encKey(key), text, {
      customMetadata: { m: raw, e: String(cm.e || 0) }
    });
    return true;
  }
  // R2 里没有正文（改造前只存在 KV 的存量）→ 从 KV 取正文顺带落到 R2
  let text = null;
  try {
    text = await env.NODES.get(key);
  } catch (e) {
    text = null;
  }
  if (text === null || text === undefined) return false;
  await env.FILES.put(encKey(key), text, {
    customMetadata: { m: raw, e: '0' }
  });
  return true;
}

export async function kvxDel(env, key) {
  let kvOk = false;
  try {
    await env.NODES.delete(key);
    kvOk = true;
  } catch (e) {
    kvOk = false;
  }
  if (kvOk) {
    try {
      await env.FILES.delete(encKey(key));
    } catch (e) {
      // ignore
    }
    return;
  }
  // KV 删除失败（写入额度用尽）时，必须在 R2 留下墓碑：
  // 否则该 key 在 KV 里的旧值会在读取回退时“复活”，表现为删了还在。
  try {
    await env.FILES.put(encKey(key), '', {
      customMetadata: { m: 'null', e: '0', t: '1' }
    });
  } catch (e) {
    // ignore
  }
}

export async function kvxList(env, opts) {
  const o = opts || {};
  const prefix = o.prefix || '';
  const keys = [];
  const seen = new Set();

  let cursor;
  while (true) {
    let page;
    try {
      page = await env.FILES.list({
        prefix: encKey(prefix),
        cursor,
        include: ['customMetadata'],
        limit: 1000
      });
    } catch (e) {
      break;
    }
    for (const item of page.objects) {
      const name = decodeURIComponent(item.key.slice(R2_PREFIX.length));
      const cm = item.customMetadata || {};
      if (cm.t === '1') continue;
      const exp = Number(cm.e || 0);
      if (exp && exp < Date.now()) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      let metadata = null;
      if (cm.m && cm.m !== 'null') {
        try {
          metadata = JSON.parse(cm.m);
        } catch (e) {
          metadata = null;
        }
      }
      keys.push({ name, metadata });
    }
    if (!page.truncated) break;
    cursor = page.cursor;
  }

  try {
    if (o.kv === false) return { keys, list_complete: true };
    let kcursor;
    while (true) {
      const page = await env.NODES.list({ prefix, cursor: kcursor, limit: 1000 });
      for (const k of page.keys) {
        if (seen.has(k.name)) continue;
        seen.add(k.name);
        keys.push({ name: k.name, metadata: k.metadata || null });
      }
      if (page.list_complete) break;
      kcursor = page.cursor;
    }
  } catch (e) {
    // KV 读失败时仅用 R2 结果
  }

  return { keys, list_complete: true };
}
