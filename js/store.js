// 业务操作：页面只调这里，不直接碰 IndexedDB
// 二期模型：人 → 知识库 → 标签(章节) → 知识；计划用「人+知识库+标签+类型」条目挂钩，进度属于计划
import * as db from './db.js';
import {
  applyAction, matchPlan, matchRange, matchScope, planQueue, queueInsert, queueRemove, withPlanQueue,
} from './rules.js';
import { mergeBundles, repairPlans } from './merge.js';
import { DEFAULT_RANGES } from './model.js';
import { touch } from './sync.js';

const now = () => Date.now();
const newId = () => crypto.randomUUID();

const TOMB_PREFIX = { knowledge: 'k', plan: 'p', kb: 'kb', tag: 't', image: 'i' };

function tombstone(entity, id, at) {
  return { key: `${TOMB_PREFIX[entity]}:${id}`, entity, deletedAt: at, syncedAt: 0 };
}

// ---------- 知识库 ----------

export async function listKbs(owner) {
  const rows = owner ? await db.getByIndex('kbs', 'owner', owner) : await db.getAll('kbs');
  return rows.sort((a, b) => (a.sort - b.sort) || (a.createdAt - b.createdAt));
}

export async function getKb(id) {
  return db.get('kbs', id);
}

export async function addKb({ owner, name }) {
  const at = now();
  const kb = {
    id: newId(), owner, name: name.trim(),
    sort: (await listKbs(owner)).length,
    createdAt: at, updatedAt: at, syncedAt: 0,
  };
  await db.put('kbs', kb);
  touch();
  return kb;
}

export async function renameKb(id, name) {
  const kb = await db.get('kbs', id);
  if (!kb) throw new Error('知识库不存在');
  kb.name = name.trim();
  kb.updatedAt = now();
  await db.put('kbs', kb);
  touch();
  return kb;
}

export async function kbCounts(id) {
  const [tags, knowledge] = await Promise.all([
    db.getByIndex('tags', 'kbId', id),
    db.getByIndex('knowledge', 'kbId', id),
  ]);
  return { tags: tags.length, knowledge: knowledge.length };
}

// mode='cascade' 才连标签与知识一起删；非空且未指定 cascade 时抛错，由界面先问清去向
export async function removeKb(id, mode) {
  const kb = await db.get('kbs', id);
  if (!kb) return;
  const counts = await kbCounts(id);
  if ((counts.tags || counts.knowledge) && mode !== 'cascade') {
    throw new Error(`知识库下还有 ${counts.tags} 个标签、${counts.knowledge} 条知识`);
  }
  const at = now();
  if (mode === 'cascade') {
    const [tags, knowledge] = await Promise.all([
      db.getByIndex('tags', 'kbId', id),
      db.getByIndex('knowledge', 'kbId', id),
    ]);
    for (const item of knowledge) await removeKnowledge(item.id);
    for (const item of tags) await removeTag(item.id, 'empty-only');
  }
  const plans = await db.getAll('plans');
  const stripped = plans.map(plan => dropScopeEntries(plan, entry => entry.kbId === id, at)).filter(Boolean);
  await db.write(
    [['plans', stripped], ['deletes', [tombstone('kb', id, at)]]],
    [['kbs', [id]]]
  );
  touch();
}

// ---------- 标签（章节） ----------

export async function listTags(kbId) {
  const rows = await db.getByIndex('tags', 'kbId', kbId);
  return rows.sort((a, b) => (a.sort - b.sort) || (a.createdAt - b.createdAt));
}

export async function listAllTags() {
  return db.getAll('tags');
}

export async function getTag(id) {
  return db.get('tags', id);
}

export async function addTag({ kbId, name }) {
  const at = now();
  const tag = {
    id: newId(), kbId, name: name.trim(),
    sort: (await listTags(kbId)).length,
    createdAt: at, updatedAt: at, syncedAt: 0,
  };
  await db.put('tags', tag);
  touch();
  return tag;
}

export async function renameTag(id, name) {
  const tag = await db.get('tags', id);
  if (!tag) throw new Error('标签不存在');
  tag.name = name.trim();
  tag.updatedAt = now();
  await db.put('tags', tag);
  touch();
  return tag;
}

export async function tagCounts(id) {
  const rows = await db.getByIndex('knowledge', 'tagId', id);
  return rows.length;
}

// mode='to-none' 其下知识移到未分章节并重挂；'cascade' 连同知识删除；'empty-only' 只删空标签
export async function removeTag(id, mode) {
  const tag = await db.get('tags', id);
  if (!tag) return { moved: 0, removed: 0 };
  const rows = await db.getByIndex('knowledge', 'tagId', id);

  if (mode === 'cascade') {
    for (const item of rows) await removeKnowledge(item.id);
    await removeTagRow(id);
    return { moved: 0, removed: rows.length };
  }
  if (mode === 'empty-only') {
    await removeTagRow(id);
    return { moved: 0, removed: 0 };
  }

  const at = now();
  const updated = rows.map(item => ({ ...item, tagId: null, updatedAt: at }));
  const plans = await db.getAll('plans');
  await db.write(
    [['knowledge', updated], ['plans', rehangAll(updated, plans, at)]],
    [['tags', [id]]]
  );
  await db.put('deletes', tombstone('tag', id, at));
  await stripPlanScopeEntries(entry => entry.tagId === id);
  touch();
  return { moved: rows.length, removed: 0 };
}

async function removeTagRow(id) {
  await db.write([['deletes', [tombstone('tag', id, now())]]], [['tags', [id]]]);
  await stripPlanScopeEntries(entry => entry.tagId === id);
}

async function stripPlanScopeEntries(test) {
  const at = now();
  const plans = await db.getAll('plans');
  const rows = plans.map(plan => dropScopeEntries(plan, test, at)).filter(Boolean);
  if (rows.length) await db.putMany('plans', rows);
}

function dropScopeEntries(plan, test, at) {
  const scope = plan.scope || [];
  const kept = scope.filter(entry => !test(entry));
  if (kept.length === scope.length) return null;
  return { ...plan, scope: kept, updatedAt: at };
}

// ---------- 知识 ----------

export async function listKnowledge({ owner = '', kbId = '', tagId } = {}) {
  let rows;
  if (kbId) rows = await db.getByIndex('knowledge', 'kbId', kbId);
  else if (owner) rows = await db.getByIndex('knowledge', 'owner', owner);
  else rows = await db.getAll('knowledge');
  if (tagId !== undefined) {
    const want = tagId || '';
    rows = rows.filter(k => (k.tagId || '') === want);
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getKnowledge(id) {
  return db.get('knowledge', id);
}

// 命中集合重算：该进的插到"该计划进度之后"的随机位（同 id 不重复插），该出的移除（进度前移）
function rehangAll(knowledgeRows, plans, at) {
  const state = plans.map(plan => ({ ...plan }));
  for (const knowledge of knowledgeRows) {
    for (const plan of state) {
      if (plan.owner !== knowledge.owner) continue;
      const index = plan.queue.indexOf(knowledge.id);
      const inQueue = index >= 0;
      const should = (plan.batch && inQueue && index < plan.progress) || matchPlan(knowledge, plan);
      if (should === inQueue) continue;
      if (should) {
        const queue = queueInsert(plan.queue, plan.progress + (plan.batch?.items.length || 0), knowledge.id);
        if (!queue) continue;
        plan.queue = queue;
      } else {
        const result = queueRemove(plan.queue, plan.progress, knowledge.id);
        if (!result) continue;
        plan.queue = result.queue;
        plan.progress = result.progress;
      }
      plan._changed = true;
    }
  }
  const rows = state.filter(plan => plan._changed);
  rows.forEach(plan => delete plan._changed);
  return rows.map(plan => ({ ...plan, updatedAt: nextPlanTime(plan, at) }));
}

export async function addKnowledge({ owner, kbId, tagId, type, name, text, imageIds }) {
  const at = now();
  const knowledge = {
    id: newId(), owner, kbId, tagId: tagId || null, type,
    name: name.trim(), text: text.trim(),
    imageIds: imageIds.slice(),
    mastery: 0, createdAt: at, updatedAt: at, syncedAt: 0,
  };
  const plans = await db.getAll('plans');
  await db.write([['knowledge', [knowledge]], ['plans', rehangAll([knowledge], plans, at)]]);
  touch();
  return knowledge;
}

export async function updateKnowledge(id, patch) {
  const current = await db.get('knowledge', id);
  if (!current) throw new Error('知识不存在');
  const at = now();
  const next = {
    ...current,
    type: patch.type ?? current.type,
    name: patch.name.trim(),
    text: patch.text.trim(),
    imageIds: (patch.imageIds ?? current.imageIds).slice(),
    kbId: patch.kbId ?? current.kbId,
    tagId: patch.tagId === undefined ? current.tagId : (patch.tagId || null),
    updatedAt: at,
  };
  // 只有四元组真变了才重挂：否则改个错别字会让知识从"按熟练度重建"的计划里凭空消失
  const tupleChanged = next.kbId !== current.kbId
    || (next.tagId || '') !== (current.tagId || '')
    || next.type !== current.type;
  const plans = await db.getAll('plans');
  const droppedImages = await orphanImageIds(
    (current.imageIds || []).filter(imageId => !next.imageIds.includes(imageId)),
    [id]
  );
  await db.write([
    ['knowledge', [next]],
    ['plans', tupleChanged ? rehangAll([next], plans, at) : []],
    ['deletes', droppedImages.map(imageId => tombstone('image', imageId, at))],
  ], [['images', droppedImages]]);
  touch();
  return next;
}

// 没有任何知识引用时才真删，共用图片不会被误删
async function orphanImageIds(candidateIds, ignoreKnowledgeIds) {
  if (!candidateIds.length) return [];
  const ignore = new Set(ignoreKnowledgeIds);
  const all = await db.getAll('knowledge');
  const referenced = new Set();
  for (const knowledge of all) {
    if (ignore.has(knowledge.id)) continue;
    (knowledge.imageIds || []).forEach(imageId => referenced.add(imageId));
  }
  return candidateIds.filter(imageId => !referenced.has(imageId));
}

export async function removeKnowledge(id) {
  const knowledge = await db.get('knowledge', id);
  if (!knowledge) return;
  const at = now();
  const plans = await db.getAll('plans');
  const orphans = await orphanImageIds(knowledge.imageIds || [], [id]);
  await db.write([
    ['plans', removeFromPlans(plans, [id], at)],
    ['deletes', [tombstone('knowledge', id, at), ...orphans.map(imageId => tombstone('image', imageId, at))]],
  ], [['knowledge', [id]], ['images', orphans]]);
  touch();
}

function removeFromPlans(plans, ids, at) {
  const rows = [];
  for (const plan of plans) {
    let queue = plan.queue;
    let progress = plan.progress;
    let changed = false;
    for (const id of ids) {
      const result = queueRemove(queue, progress, id);
      if (!result) continue;
      queue = result.queue;
      progress = result.progress;
      changed = true;
    }
    if (changed) rows.push({ ...withPlanQueue(plan, queue, progress), updatedAt: nextPlanTime(plan, at) });
  }
  return rows;
}

// 打分只改全局熟练度，不重挂队列：否则孩子正复习的一条会当场从队列里消失
export async function rate(knowledge, action) {
  const at = now();
  knowledge.mastery = applyAction(knowledge.mastery, action, knowledge.createdAt, at);
  knowledge.updatedAt = at;
  await db.put('knowledge', knowledge);
  touch();
  return knowledge;
}

// ---------- 复习计划 ----------

export async function listPlans(owner) {
  const rows = owner ? await db.getByIndex('plans', 'owner', owner) : await db.getAll('plans');
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function getPlan(planId) {
  return db.get('plans', planId);
}

function knowledgeOfOwner(owner) {
  return db.getByIndex('knowledge', 'owner', owner);
}

export async function addPlan({ owner, name, scope, ranges }) {
  const at = now();
  const useRanges = ranges || DEFAULT_RANGES;
  const matched = (await knowledgeOfOwner(owner)).filter(k => matchScope(k, scope) && matchRange(k, useRanges));
  const plan = {
    id: newId(), owner, name: name.trim(),
    scope: scope.map(entry => ({ ...entry })),
    ranges: { ...useRanges },
    queue: planQueue(matched, useRanges),
    progress: 0,
    createdAt: at, updatedAt: at, syncedAt: 0,
  };
  await db.put('plans', plan);
  touch();
  return plan;
}

function nextPlanTime(plan, at = now()) {
  return Math.max(at, (plan.updatedAt || 0) + 1);
}

function makeBatch(queue, progress, size) {
  const items = queue.slice(progress, progress + size);
  // origin 是这批的原始全部卡；items 是当前轮要练的卡，点过不会的在下一轮重练
  return items.length ? { size, start: progress, origin: items.slice(), items, progress: 0, missed: [], round: 1 } : null;
}

// 一批要整轮全部点「会」才算完：不会/重新复习的卡在整轮结束后重练
function advanceBatch(batch, action, id) {
  const missed = (batch.missed || []).slice();
  if ((action === 'unknown' || action === 'relearn') && !missed.includes(id)) missed.push(id);
  if (action === 'discard') {
    const index = missed.indexOf(id);
    if (index !== -1) missed.splice(index, 1);
  }
  const progress = batch.progress + 1;
  if (progress >= batch.items.length && missed.length) {
    return { ...batch, origin: batch.origin || batch.items, items: missed, progress: 0, missed: [], round: (batch.round || 1) + 1 };
  }
  return { ...batch, progress, missed };
}

export async function updateReview(planId, expectedAt, command, { size, id, action, exitBatch } = {}) {
  if (command === 'start' && (!Number.isSafeInteger(size) || size < 1)) {
    throw new Error('每批数量必须是正整数');
  }
  const saved = await db.update(['plans', 'knowledge'], ({ plans, knowledge }) => {
    const current = plans.find(row => row.id === planId);
    if (!current || current.updatedAt !== expectedAt) return {};
    const byId = new Map(knowledge.filter(row => row.owner === current.owner).map(row => [row.id, row]));
    const dead = current.queue.filter(key => !byId.has(key));
    const next = removeFromPlans([current], dead, now())[0]
      || withPlanQueue(current, current.queue, current.progress);
    const batch = next.batch;
    let scored;
    if (command === 'start') {
      if (batch || next.progress >= next.queue.length) return {};
      next.batch = makeBatch(next.queue, next.progress, size);
    } else if (command === 'rate') {
      const currentId = batch ? batch.items[batch.progress] : next.queue[next.progress];
      const item = byId.get(id);
      if (currentId !== id || !item) return {};
      const at = Math.max(now(), (item.updatedAt || 0) + 1);
      scored = { ...item, mastery: applyAction(item.mastery, action, item.createdAt, at), updatedAt: at };
      if (batch) next.batch = advanceBatch(batch, action, id);
      else next.progress += 1;
    } else if (command === 'seek') {
      if (batch && exitBatch !== true) return {};
      const index = next.queue.indexOf(id);
      if (index < 0 || (!batch && index === next.progress)) return {};
      next.progress = index;
      delete next.batch;
    } else {
      if (!batch || batch.progress < batch.items.length) return {};
      if (command === 'repeat') {
        const origin = batch.origin || batch.items;
        if (!origin.length) return {};
        next.batch = { ...batch, items: origin.slice(), origin: origin.slice(), progress: 0, missed: [], round: 1 };
      } else if (command === 'next') {
        const span = (batch.origin || batch.items).length;
        next.progress = (batch.start ?? next.progress) + span;
        next.batch = makeBatch(next.queue, next.progress, batch.size);
      } else return {};
    }
    next.updatedAt = nextPlanTime(current);
    const puts = [['plans', [next]]];
    if (scored) puts.push(['knowledge', [scored]]);
    return { puts, result: next };
  });
  if (saved) touch();
  return saved;
}

// 改挂钩条件：保留已复习段与原顺序，剔除不再命中，新命中的插到进度之后
export async function updatePlan(planId, { name, scope, ranges }) {
  const plan = await db.get('plans', planId);
  if (!plan) throw new Error('计划不存在');
  const at = now();
  const next = {
    ...plan,
    name: name.trim() || plan.name,
    scope: scope.map(entry => ({ ...entry })),
    ranges: { ...(ranges || plan.ranges || DEFAULT_RANGES) },
    updatedAt: nextPlanTime(plan, at),
  };
  const knowledge = await knowledgeOfOwner(plan.owner);
  const repaired = repairPlans([next], knowledge)[0];
  const kept = (plan.queue || []).filter(id => repaired.queue.includes(id)).length;
  await db.put('plans', repaired);
  touch();
  return {
    plan: repaired,
    dropped: (plan.queue || []).length - kept,
    added: repaired.queue.filter(id => !(plan.queue || []).includes(id)).length,
  };
}

// 删计划只删计划本身，知识不动
export async function removePlan(planId) {
  await db.write([['deletes', [tombstone('plan', planId, now())]]], [['plans', [planId]]]);
  touch();
}

// 重建：只覆盖 queue/progress/ranges/updatedAt，id/name/scope/owner/createdAt 必须留着
export async function rebuildPlan(planId, ranges) {
  const plan = await db.get('plans', planId);
  if (!plan) return { plan: null, count: 0 };
  const list = (await knowledgeOfOwner(plan.owner)).filter(k => matchScope(k, plan.scope));
  const queue = planQueue(list, ranges);
  if (!queue.length) return { plan: null, count: 0 };
  const next = { ...plan, queue, progress: 0, ranges: { ...ranges }, updatedAt: nextPlanTime(plan) };
  delete next.batch;
  await db.put('plans', next);
  touch();
  return { plan: next, count: queue.length };
}

export async function cleanPlan(planId) {
  const plan = await db.get('plans', planId);
  if (!plan || !plan.queue.length) return plan;
  const alive = new Set((await knowledgeOfOwner(plan.owner)).map(k => k.id));
  const dead = plan.queue.filter(id => !alive.has(id));
  if (!dead.length) return plan;
  const rows = removeFromPlans([plan], dead, now());
  if (!rows.length) return plan;
  await db.put('plans', rows[0]);
  touch();
  return rows[0];
}

export async function cleanAllPlans() {
  const plans = await db.getAll('plans');
  if (!plans.length) return 0;
  const alive = new Set((await db.getAll('knowledge')).map(k => k.id));
  const dead = [];
  plans.forEach(plan => plan.queue.forEach(id => { if (!alive.has(id)) dead.push(id); }));
  if (!dead.length) return 0;
  await db.putMany('plans', removeFromPlans(plans, [...new Set(dead)], now()));
  touch();
  return dead.length;
}

export async function planCounts(planId) {
  const plan = await db.get('plans', planId);
  const counts = { discarded: 0, due: 0, mastered: 0 };
  if (!plan) return counts;
  const list = (await knowledgeOfOwner(plan.owner)).filter(k => matchScope(k, plan.scope));
  for (const k of list) {
    if (k.mastery < 0) counts.discarded++;
    else if (k.mastery >= 100) counts.mastered++;
    else counts.due++;
  }
  return counts;
}

// ---------- 图片 ----------

export async function saveImage(blob) {
  const id = newId();
  await db.put('images', { id, blob, pushedAt: 0 });
  touch();
  return id;
}

export async function getImage(id) {
  return db.get('images', id);
}

// ---------- 备份与导入 ----------

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function readBundle(withImages = true) {
  const [knowledge, plans, kbs, tags, imageRows, deleteRows] = await Promise.all([
    db.getAll('knowledge'), db.getAll('plans'), db.getAll('kbs'), db.getAll('tags'),
    withImages ? db.getAll('images') : [], db.getAll('deletes'),
  ]);
  const images = {};
  if (withImages) {
    for (const image of imageRows) images[image.id] = await blobToDataUrl(image.blob);
  }
  const deletes = {};
  for (const row of deleteRows) deletes[row.key] = row;
  return { knowledge, plans, kbs, tags, images, deletes };
}

export async function exportData() {
  const bundle = await readBundle();
  const data = { schemaVersion: 2, exportedAt: now(), ...bundle };
  await db.metaSet('lastExportAt', data.exportedAt);
  return data;
}

function bundleFromV2(data) {
  const deletes = {};
  for (const [key, tomb] of Object.entries(data.deletes || {})) {
    deletes[key] = {
      key,
      entity: tomb.entity || 'knowledge',
      deletedAt: tomb.deletedAt || 0,
      syncedAt: 0,
    };
  }
  // 导入进来的记录一律算脏，否则从备份恢复后永远不会推给远端
  const dirty = list => (list || []).map(row => ({ ...row, syncedAt: 0 }));
  return {
    knowledge: dirty(data.knowledge),
    plans: dirty(data.plans),
    kbs: dirty(data.kbs),
    tags: dirty(data.tags),
    images: data.images || {},
    deletes,
  };
}

async function bundleFromV1(data) {
  const { fromV1 } = await import('./migrate.js');
  const rows = fromV1({
    knowledge: data.knowledge,
    plans: data.plans || [],
    images: Object.entries(data.images || {}).map(([id, url]) => ({ id, blob: url })),
  });
  const images = {};
  rows.images.forEach(image => { images[image.id] = image.blob; });
  return { ...rows, images, deletes: {} };
}

export async function importData(data, mode) {
  if (!data || ![1, 2].includes(data.schemaVersion) || !Array.isArray(data.knowledge)) {
    throw new Error('不是有效的备份文件');
  }
  const incoming = data.schemaVersion === 1 ? await bundleFromV1(data) : bundleFromV2(data);

  if (mode === 'replace') {
    for (const name of ['knowledge', 'plans', 'kbs', 'tags', 'images', 'deletes']) await db.clear(name);
    await writeBundle(incoming);
    return summarize(incoming);
  }

  const local = await readBundle(false);
  const merged = mergeBundles(local, incoming);
  await writeBundle(merged);
  return summarize(merged);
}

async function writeBundle(bundle) {
  await db.write([
    ['knowledge', bundle.knowledge],
    ['plans', bundle.plans],
    ['kbs', bundle.kbs],
    ['tags', bundle.tags],
    ['deletes', Object.values(bundle.deletes || {})],
  ]);
  for (const [id, value] of Object.entries(bundle.images || {})) {
    if (await db.get('images', id)) continue;
    const blob = value instanceof Blob ? value : await (await fetch(value)).blob();
    await db.put('images', { id, blob, pushedAt: 0 });
  }
  await db.metaSet('schemaVersion', 2);
  touch();
}

function summarize(bundle) {
  return {
    knowledge: bundle.knowledge.length,
    plans: bundle.plans.length,
    kbs: bundle.kbs.length,
    tags: bundle.tags.length,
    images: Object.keys(bundle.images || {}).length,
  };
}

export async function lastExportAt() {
  return db.metaGet('lastExportAt', 0);
}
