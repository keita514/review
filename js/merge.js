// 两个数据包的并集合并：远端同步与"导入合并"共用同一套规则，避免两份实现慢慢分叉。
// 规则：同 id 比 updatedAt 新者胜；墓碑 deletedAt ≥ 记录 updatedAt 时两边都视为已删除。
import { matchPlan, queueInsert, queueRemove, withPlanQueue } from './rules.js';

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

// 分批期间保留已确认的存活项，避免熟练度变化让同步退回整份计划的进度。
export function repairPlans(plans, knowledge) {
  const byId = new Map(knowledge.map(k => [k.id, k]));
  return plans.map(plan => {
    const snapshot = plan.queue || [];
    let queue = snapshot.slice();
    let progress = plan.progress || 0;
    let changed = false;

    for (const [index, id] of snapshot.entries()) {
      const item = byId.get(id);
      const confirmed = plan.batch && index < plan.progress && item?.owner === plan.owner;
      if (confirmed || (item && matchPlan(item, plan))) continue;
      const result = queueRemove(queue, progress, id);
      if (!result) continue;
      queue = result.queue;
      progress = result.progress;
      changed = true;
    }

    const repaired = withPlanQueue(plan, queue, Math.min(progress, queue.length));
    queue = repaired.queue;
    const batch = repaired.batch;
    const insertAt = repaired.progress + ((batch?.origin || batch?.items)?.length || 0);
    for (const item of knowledge) {
      if (!matchPlan(item, repaired) || queue.includes(item.id)) continue;
      const next = queueInsert(queue, insertAt, item.id);
      if (!next) continue;
      queue = next;
      changed = true;
    }

    return changed || plan.batch ? { ...repaired, queue } : plan;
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
