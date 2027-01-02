// 熟练度状态机与计划队列生成：纯函数，不碰存储，便于手算核对
import { ALL } from './model.js';

export const DISCARDED = -1;
export const MASTERED = 100;
export const MAX_LEVEL = 10;
export const FAMILIAR_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

export function isDue(mastery) {
  return mastery >= 0 && mastery <= MAX_LEVEL;
}

export function applyAction(mastery, action, createdAt, now = Date.now()) {
  switch (action) {
    case 'know': {
      // 熟练知识再按"会"只推进，不降级；否则 +1 后封顶 10 会把它打回不熟练
      if (mastery >= MASTERED) return MASTERED;
      const next = Math.min(mastery + 1, MAX_LEVEL);
      if (next >= MAX_LEVEL && now - createdAt >= FAMILIAR_AFTER_MS) return MASTERED;
      return next;
    }
    case 'unknown':
      return Math.max(mastery - 1, 0);
    case 'discard':
      return DISCARDED;
    case 'master':
      return MASTERED;
    case 'relearn':
      return 5;
    default:
      throw new Error('未知操作: ' + action);
  }
}

export function matchRange(knowledge, ranges) {
  const { discarded = false, due = false, mastered = false } = ranges || {};
  if (knowledge.mastery === DISCARDED) return discarded;
  if (knowledge.mastery === MASTERED) return mastered;
  return due;
}

export function shuffle(items, random = Math.random) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// 新知识只落在"当前进度之后"的剩余区段里，已复习过的部分不受影响
export function insertIndex(progress, length, random = Math.random) {
  const start = Math.max(0, Math.min(progress, length));
  return start + Math.floor(random() * (length - start + 1));
}

export function planQueue(knowledgeList, ranges, random = Math.random) {
  const ids = knowledgeList.filter(k => matchRange(k, ranges)).map(k => k.id);
  return shuffle(ids, random);
}

export function masteryLabel(mastery) {
  if (mastery === DISCARDED) return { text: '🙈 废弃', tone: 'discard' };
  if (mastery === MASTERED) return { text: '🏆 熟练', tone: 'mastered' };
  return { text: '⭐ ' + mastery, tone: 'due' };
}

// ---------- 二期：知识库 / 标签 / 多计划 ----------

// 一条挂钩条目 = { kbId, tagId, type }，tagId 与 type 可为 '*'（全部）；kbId 恒为具体值。
// 标签为 null（未分章节）时也要被 '*' 命中，故把 null 归一成 '' 比较。
export function matchEntry(knowledge, entry) {
  if (!entry || entry.kbId !== knowledge.kbId) return false;
  const tagId = knowledge.tagId || '';
  if (entry.tagId !== ALL && entry.tagId !== tagId) return false;
  if (entry.type !== ALL && entry.type !== knowledge.type) return false;
  return true;
}

export function matchScope(knowledge, scope) {
  return (scope || []).some(entry => matchEntry(knowledge, entry));
}

export function matchPlan(knowledge, plan) {
  if (plan.owner !== knowledge.owner) return false;
  return plan.batch?.items.includes(knowledge.id)
    || (matchScope(knowledge, plan.scope) && matchRange(knowledge, plan.ranges));
}

export function withPlanQueue(plan, queue, progress) {
  const { batch } = plan;
  if (!batch) return { ...plan, queue, progress };
  const remaining = new Set(queue.slice(progress));
  const items = batch.items.filter(id => remaining.has(id));
  const reviewed = batch.items.slice(0, batch.progress);
  const batchProgress = reviewed.filter(id => remaining.has(id)).length;
  // 同步或旧设备插入的卡片不能挤进已经开始的批次（重练轮的卡本来就散在批次区间内，不再强制连续）
  if ((batch.round || 1) === 1 && !items.every((id, index) => queue[progress + index] === id)) {
    const active = new Set(items);
    queue = queue.slice(0, progress).concat(items, queue.slice(progress).filter(id => !active.has(id)));
  }
  return { ...plan, queue, progress, batch: { ...batch, items, progress: batchProgress } };
}

export function plansFor(knowledge, plans) {
  return plans.filter(plan => matchPlan(knowledge, plan));
}

// 插入到"该计划进度之后"的随机位；同 id 已在队列里就不再插（重叠条目会重复插入）
export function queueInsert(queue, progress, id, random = Math.random) {
  if (queue.includes(id)) return null;
  const next = queue.slice();
  next.splice(insertIndex(progress, next.length, random), 0, id);
  return next;
}

// 移除并返回新进度：被删项在进度之前时进度前移一位，且不超过新队列长度
export function queueRemove(queue, progress, id) {
  const index = queue.indexOf(id);
  if (index === -1) return null;
  const next = queue.slice();
  next.splice(index, 1);
  return { queue: next, progress: Math.max(0, Math.min(progress - (index < progress ? 1 : 0), next.length)) };
}
