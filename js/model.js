// 领域词表与 v2 约定：归属人、类型、通配符、确定性 id。放在最底层，db/store/sync/migrate/页面都依赖它
export const OWNERS = [
  { id: 'tina', name: 'Tina' },
  { id: 'kaka', name: '卡卡' },
];

export const TYPES = [
  { id: 'word', name: '英语单词' },
  { id: 'math', name: '数学知识' },
  { id: 'scene', name: '场景话题' },
];

export const ownerName = id => (OWNERS.find(o => o.id === id) || { name: id }).name;
export const typeName = id => (TYPES.find(t => t.id === id) || { name: id }).name;

// 计划挂钩条目里 tagId/type 的"全部"
export const ALL = '*';

export const DEFAULT_RANGES = { discarded: false, due: true, mastered: false };

// 迁移与 v1 备份导入都要生成同名对象，id 必须确定性，否则两台手机各迁一次会出现两套同名计划、进度永久分裂
export const kbIdFor = owner => `kb-${owner}`;
export const defaultPlanIdFor = owner => `plan-${owner}-default`;
export const DEFAULT_KB_NAME = owner => `${ownerName(owner)}的知识库`;
export const DEFAULT_PLAN_NAME = '默认计划';
