// 两个数据包的并集合并：远端同步与"导入合并"共用同一套规则，避免两份实现慢慢分叉。
// 规则：同 id 比 updatedAt 新者胜；墓碑 deletedAt ≥ 记录 updatedAt 时两边都视为已删除。
import { matchPlan, queueInsert, queueRemove } from './rules.js';

const ENTITIES = [
  { name: 'knowledge', prefix: 'k' },
  { name: 'plans', prefix: 'p' },
  { name: 'kbs', prefix: 'kb' },
  { name: 'tags', prefix: 't' },
];

function mergeDeletes(base, incoming) {
  const out = { ...(base || {}) };
  for (const [key, tomb] of Object.entries(incoming || {})) {
    const prev = out[key];
    if (!prev || (tomb.deletedAt || 0) > (prev.deletedAt || 0)) out[key] = tomb;
  }
  return out;
}

function mergeList(baseList, incomingList, deletes, prefix) {
  const out = new Map();
  for (const row of [...(baseList || []), ...(incomingList || [])]) {
    if (!row || !row.id) continue;
    const prev = out.get(row.id);
    if (!prev || (row.updatedAt || 0) > (prev.updatedAt || 0)) out.set(row.id, row);
  }
  const head = prefix + ':';
  for (const [key, tomb] of Object.entries(deletes)) {
    if (!key.startsWith(head)) continue;
    const id = key.slice(head.length);
    const row = out.get(id);
    if (row && (tomb.deletedAt || 0) >= (row.updatedAt || 0)) out.delete(id);
  }
  return [...out.values()];
}

// 合并后的队列修复：清掉已删除/不再命中的知识（进度相应前移），再把命中的补到进度之后。
// 遍历原队列快照、每次按当前队列重算下标，重复 id 也会被顺带去重。
export function repairPlans(plans, knowledge) {
  const byId = new Map(knowledge.map(k => [k.id, k]));
  return plans.map(plan => {
    const snapshot = plan.queue || [];
    let queue = snapshot.slice();
    let progress = plan.progress || 0;
    let changed = false;

    for (const id of snapshot) {
      const item = byId.get(id);
      if (item && matchPlan(item, plan)) continue;
      const result = queueRemove(queue, progress, id);
      if (!result) continue;
      queue = result.queue;
      progress = result.progress;
      changed = true;
    }

    for (const item of knowledge) {
      if (item.owner !== plan.owner || !matchPlan(item, plan) || queue.includes(item.id)) continue;
      const next = queueInsert(queue, progress, item.id);
      if (!next) continue;
      queue = next;
      changed = true;
    }

    if (!changed) return plan;
    return { ...plan, queue, progress: Math.min(progress, queue.length) };
  });
}

export function mergeBundles(base, incoming) {
  const deletes = mergeDeletes(base.deletes, incoming.deletes);
  const merged = { deletes };
  for (const entity of ENTITIES) {
    merged[entity.name] = mergeList(base[entity.name], incoming[entity.name], deletes, entity.prefix);
  }
  merged.plans = repairPlans(merged.plans, merged.knowledge);
  merged.images = { ...(base.images || {}), ...(incoming.images || {}) };
  return merged;
}
