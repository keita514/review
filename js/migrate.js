// v1 → v2 迁移：旧库 review-db（plans 主键 owner）只读，写入 review-db-v2 后校验一致才删旧库。
// 启动时在路由前跑一次，幂等。
import * as db from './db.js';
import {
  ALL, OWNERS, DEFAULT_RANGES, DEFAULT_KB_NAME, DEFAULT_PLAN_NAME,
  kbIdFor, defaultPlanIdFor,
} from './model.js';

function readLegacy(legacy, storeName) {
  return new Promise((resolve, reject) => {
    if (!legacy.objectStoreNames.contains(storeName)) return resolve([]);
    const request = legacy.transaction(storeName, 'readonly').objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// 一期没有知识库/标签，v1 数据要落成"每人一个默认知识库 + 一条默认计划"。
// id 全部确定性生成：两台手机各迁一次也会得到同一批 id，同步时才对得上。
export function fromV1({ knowledge = [], plans = [], images = [] }) {
  const now = Date.now();
  const owners = new Set(knowledge.map(k => k.owner).concat(plans.map(p => p && p.owner)));
  OWNERS.forEach(o => owners.add(o.id));

  const kbs = [...owners].filter(Boolean).map(owner => ({
    id: kbIdFor(owner),
    owner,
    name: DEFAULT_KB_NAME(owner),
    sort: 0,
    createdAt: now,
    updatedAt: now,
    syncedAt: 0,
  }));

  const migratedKnowledge = knowledge.map(k => ({
    ...k,
    kbId: kbIdFor(k.owner),
    tagId: k.tagId || null,
    syncedAt: 0,
  }));
  const alive = new Set(migratedKnowledge.map(k => k.id));

  const outPlans = plans.filter(plan => plan && (plan.queue || []).length).map(plan => {
    // 旧队列里可能留着已删知识的死链，迁移时顺手清掉，并相应前移进度
    let droppedBefore = 0;
    plan.queue.forEach((id, index) => {
      if (!alive.has(id) && index < plan.progress) droppedBefore += 1;
    });
    const queue = plan.queue.filter(id => alive.has(id));
    return {
      id: defaultPlanIdFor(plan.owner),
      owner: plan.owner,
      name: DEFAULT_PLAN_NAME,
      scope: [{ kbId: kbIdFor(plan.owner), tagId: ALL, type: ALL }],
      ranges: { ...DEFAULT_RANGES },
      queue,
      progress: Math.max(0, Math.min(plan.progress - droppedBefore, queue.length)),
      createdAt: plan.createdAt || now,
      updatedAt: plan.updatedAt || now,
      syncedAt: 0,
    };
  });

  return {
    knowledge: migratedKnowledge,
    plans: outPlans,
    kbs,
    tags: [],
    images: images.map(image => ({ id: image.id, blob: image.blob, pushedAt: 0 })),
    deletes: [],
  };
}

async function verify(result) {
  const [knowledge, plans, kbs, images] = await Promise.all([
    db.getAll('knowledge'), db.getAll('plans'), db.getAll('kbs'), db.getAll('images'),
  ]);
  const sameIds = (before, after, pick) => {
    const a = new Set(before.map(pick));
    const b = new Set(after.map(pick));
    return a.size === b.size && [...a].every(id => b.has(id));
  };
  if (!sameIds(result.knowledge, knowledge, k => k.id)) return '知识条数对不上';
  if (!sameIds(result.plans, plans, p => p.id)) return '计划条数对不上';
  if (!sameIds(result.images, images, i => i.id)) return '图片条数对不上';
  if (!sameIds(result.kbs, kbs, k => k.id)) return '知识库条数对不上';
  return null;
}

// 幂等：全新安装也要有默认知识库，否则新增知识时无处可选；id 确定性，两台手机各建一次不会变成两套
async function ensureDefaultKbs() {
  const rows = [];
  const at = Date.now();
  for (const owner of OWNERS) {
    if (await db.get('kbs', kbIdFor(owner.id))) continue;
    rows.push({
      id: kbIdFor(owner.id), owner: owner.id, name: DEFAULT_KB_NAME(owner.id),
      sort: 0, createdAt: at, updatedAt: at, syncedAt: 0,
    });
  }
  if (rows.length) await db.putMany('kbs', rows);
}

export async function migrateIfNeeded() {
  if (await db.metaGet('migratedAt', 0)) return null;

  const legacy = await db.openLegacy();
  if (!legacy) {
    await ensureDefaultKbs();
    await db.metaSet('schemaVersion', 2);
    await db.metaSet('migratedAt', Date.now());
    return null;
  }

  try {
    const [knowledge, plans, images] = await Promise.all([
      readLegacy(legacy, 'knowledge'),
      readLegacy(legacy, 'plans'),
      readLegacy(legacy, 'images'),
    ]);
    const lastExportAt = await readLegacy(legacy, 'meta').then(rows => {
      const row = rows.find(r => r.key === 'lastExportAt');
      return row ? row.value : 0;
    });

    const result = fromV1({ knowledge, plans, images });
    await db.write([
      ['knowledge', result.knowledge],
      ['plans', result.plans],
      ['kbs', result.kbs],
      ['images', result.images],
    ]);

    const problem = await verify(result);
    if (problem) throw new Error('迁移校验失败：' + problem);

    if (lastExportAt) await db.metaSet('lastExportAt', lastExportAt);
    await db.metaSet('schemaVersion', 2);
    await ensureDefaultKbs();
    await db.metaSet('migratedAt', Date.now());
    await db.dropLegacy();

    return {
      knowledge: result.knowledge.length,
      plans: result.plans.length,
      images: result.images.length,
    };
  } catch (error) {
    // 校验不通过时保留旧库：数据还在原处，用户可以关页面重试或手工导出
    throw new Error(error.message || String(error));
  } finally {
    legacy.close();
  }
}
