// 界面层：渲染页面与交互，所有数据操作都经过 store.js，同步只调 sync.js
import * as store from './store.js';
import * as sync from './sync.js';
import { ALL, OWNERS, TYPES, ownerName, typeName } from './model.js';
import { isDue, masteryLabel } from './rules.js';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
const modalEl = document.getElementById('modal');

const OWNER_EMOJI = { tina: '🦄', kaka: '🚀' };
const TYPE_EMOJI = { word: '🔤', math: '🔢', scene: '🌍' };

let objectUrls = new Set();
let lastQuery = '';
let form = null;

export function resetPageState() {
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls.clear();
  form = null;
}

function objUrl(blob) {
  const url = URL.createObjectURL(blob);
  objectUrls.add(url);
  return url;
}

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function setPage(html) {
  app.innerHTML = html;
  window.scrollTo(0, 0);
}

export function toast(message) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { toastEl.hidden = true; }, 2400);
}

export function dialog({ title, message = '', buttons, variant = '' }) {
  return new Promise(resolve => {
    modalEl.innerHTML = `
      <div class="modal-card ${variant}" role="dialog" aria-modal="true">
        <div class="modal-title">${esc(title)}</div>
        ${message ? `<div class="modal-msg">${esc(message)}</div>` : ''}
        <div class="modal-actions">
          ${buttons.map((b, i) => `<button class="btn ${b.kind === 'danger' ? 'btn-danger' : b.kind === 'primary' ? 'btn-primary' : 'btn-outline'}" data-i="${i}">${esc(b.text)}</button>`).join('')}
        </div>
      </div>`;
    modalEl.hidden = false;
    const close = value => {
      modalEl.hidden = true;
      modalEl.innerHTML = '';
      modalEl.onclick = null;
      resolve(value);
    };
    modalEl.querySelectorAll('button[data-i]').forEach(btn => {
      btn.onclick = () => close(buttons[Number(btn.dataset.i)].value);
    });
    modalEl.onclick = event => { if (event.target === modalEl) close(null); };
  });
}

function confirmDialog({ title, message, okText = '确定', danger = false }) {
  return dialog({
    title,
    message,
    buttons: [
      { text: '取消', value: false },
      { text: okText, value: true, kind: danger ? 'danger' : 'primary' },
    ],
  });
}

function actionSheet(title, actions) {
  return dialog({
    title,
    variant: 'sheet',
    buttons: actions.concat([{ text: '取消', value: null }]),
  });
}

function promptDialog({ title, message = '', value = '', placeholder = '', inputMode = 'text' }) {
  return new Promise(resolve => {
    modalEl.innerHTML = `
      <div class="modal-card">
        <div class="modal-title">${esc(title)}</div>
        ${message ? `<div class="modal-msg">${esc(message)}</div>` : ''}
        <input class="prompt-input" id="prompt-input" type="text" inputmode="${esc(inputMode)}" autocomplete="off" placeholder="${esc(placeholder)}" value="${esc(value)}">
        <div class="modal-actions">
          <button class="btn btn-outline" data-act="cancel" type="button">取消</button>
          <button class="btn btn-primary" data-act="ok" type="button">确定</button>
        </div>
      </div>`;
    modalEl.hidden = false;
    const input = document.getElementById('prompt-input');
    const close = value => {
      modalEl.hidden = true;
      modalEl.innerHTML = '';
      modalEl.onclick = null;
      resolve(value);
    };
    modalEl.querySelector('[data-act="cancel"]').onclick = () => close(null);
    modalEl.querySelector('[data-act="ok"]').onclick = () => close(input.value.trim() || null);
    input.onkeydown = event => { if (event.key === 'Enter') close(input.value.trim() || null); };
    modalEl.onclick = event => { if (event.target === modalEl) close(null); };
    setTimeout(() => input.focus(), 60);
  });
}

function fmtDate(ts) {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtTime(ts) {
  const d = new Date(ts);
  return `${fmtDate(ts)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function optionsHtml(list, value) {
  return list.map(item => `<option value="${esc(item.value)}" ${item.value === value ? 'selected' : ''}>${esc(item.label)}</option>`).join('');
}

async function compressImage(blob, maxSide = 1600, quality = 0.8) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  if (bitmap.close) bitmap.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob(result => (result ? resolve(result) : reject(new Error('图片转换失败'))), 'image/jpeg', quality);
  });
}

function openViewer(url) {
  const layer = document.createElement('div');
  layer.className = 'viewer';
  layer.innerHTML = `<img src="${esc(url)}" alt="">`;
  layer.onclick = () => layer.remove();
  document.body.appendChild(layer);
}

// ---------- 首页 ----------

function planCardHtml(plan, tagsById, kbsById) {
  const total = plan.queue.length;
  const done = Math.min(plan.progress || 0, total);
  const left = Math.max(total - done, 0);
  const finished = total > 0 && left === 0;
  const meta = !total
    ? '还没有符合范围的知识'
    : finished ? '已到计划末尾' : `还剩 ${left} 张 · 当前位置 ${done + 1}/${total}`;
  return `
    <section class="plan-card">
      <div class="plan-head">
        <a class="plan-name" href="#/review/${esc(plan.id)}">${esc(plan.name)}</a>
        <a class="icon-btn" href="#/plan/edit/${esc(plan.id)}" aria-label="编辑计划">✏️</a>
      </div>
      <div class="plan-meta">${esc(meta)}</div>
      <div class="plan-scope">${esc(scopeSummary(plan, kbsById, tagsById))}</div>
      <div class="plan-actions">
        <a class="btn btn-play" href="#/review/${esc(plan.id)}">${finished ? '再看一遍' : '继续复习'} ▶</a>
        <a class="btn btn-round" href="#/plan/restart/${esc(plan.id)}" aria-label="重新开始">↻</a>
      </div>
    </section>`;
}

function scopeSummary(plan, kbsById, tagsById) {
  if (plan.batch) {
    const round = plan.batch.round || 1;
    return `分批练 · ${round > 1 ? `第 ${round} 轮 ` : ''}${plan.batch.progress}/${plan.batch.items.length} 张`;
  }
  if (!(plan.scope || []).length) return '还没设置范围';
  const parts = plan.scope.map(entry => {
    const kb = kbsById.get(entry.kbId);
    let tag;
    if (entry.tagId === ALL) tag = '全部章节';
    else if (!entry.tagId) tag = '未分章节';
    else {
      const found = tagsById.get(entry.tagId);
      tag = found ? found.name : '已删章节';
    }
    const type = entry.type === ALL ? '全部类型' : typeName(entry.type);
    return `${kb ? kb.name : '已删库'} · ${tag} · ${type}`;
  });
  return '📎 ' + parts.join('　|　');
}

export async function renderHome() {
  await store.cleanAllPlans();
  const [kbs, tags] = await Promise.all([store.listKbs(), store.listAllTags()]);
  const kbsById = new Map(kbs.map(kb => [kb.id, kb]));
  const tagsById = new Map(tags.map(tag => [tag.id, tag]));
  const blocks = [];
  for (const owner of OWNERS) {
    const plans = await store.listPlans(owner.id);
    const cards = plans.map(plan => planCardHtml(plan, tagsById, kbsById)).join('');
    const left = plans.reduce((sum, plan) => sum + Math.max(plan.queue.length - Math.min(plan.progress || 0, plan.queue.length), 0), 0);
    const meta = plans.length
      ? `${plans.length} 份计划 · 共剩 ${left} 张`
      : '还没有复习计划';
    blocks.push(`
      <section class="owner-card owner-${owner.id}">
        <div class="owner-head">
          <div class="owner-avatar">${OWNER_EMOJI[owner.id] || '🐣'}</div>
          <div class="owner-title">
            <div class="owner-name">${esc(owner.name)}</div>
            <div class="owner-meta">${esc(meta)}</div>
          </div>
          <a class="icon-btn icon-btn-dark" href="#/kb/${owner.id}" aria-label="知识库管理">📚</a>
        </div>
        <div class="plan-list">${cards}</div>
        <a class="btn btn-ghost" href="#/plan/new/${owner.id}">➕ 新建复习计划</a>
      </section>`);
  }
  const syncInfo = await sync.status();
  const syncNote = !syncInfo.configured
    ? '☁️ 远端同步：未配置'
    : syncInfo.pending || syncInfo.pendingImages
      ? `☁️ 待上传 ${syncInfo.pending + syncInfo.pendingImages} 项`
      : '☁️ 已和远端一致';
  setPage(`
    <div class="page home-page">
      <header class="topbar"><h1>复习工具 🎈</h1></header>
      <main class="content home">
        <div class="home-actions">
          <a class="btn btn-add" href="#/new">➕ 知识新增</a>
          <a class="btn btn-soft" href="#/manage">🗂️ 知识维护</a>
        </div>
        <div class="owner-list">${blocks.join('')}</div>
      </main>
      <footer class="footer-link">
        <a href="#/sync">${esc(syncNote)}</a>
        <a href="#/backup">💾 备份与恢复</a>
      </footer>
    </div>
  `);
}

// ---------- 新增 / 编辑知识 ----------

export async function renderForm(id) {
  const editing = Boolean(id);
  const knowledge = editing ? await store.getKnowledge(id) : null;
  if (editing && !knowledge) {
    toast('知识不存在');
    location.hash = '#/manage';
    return;
  }
  const items = [];
  for (const imageId of (knowledge ? knowledge.imageIds : [])) {
    const record = await store.getImage(imageId);
    if (record) items.push({ kind: 'id', id: imageId, url: objUrl(record.blob) });
  }
  form = {
    editing,
    id,
    owner: knowledge ? knowledge.owner : 'kaka',
    kbId: knowledge ? knowledge.kbId : '',
    tagId: knowledge ? (knowledge.tagId || '') : '',
    type: knowledge ? knowledge.type : TYPES[0].id,
    items,
    kbs: [],
    tags: [],
  };
  await loadFormKbs();
  await loadFormTags();

  setPage(`
    <div class="page">
      <header class="topbar">
        <a class="back" href="${editing ? '#/manage' : '#/'}">←</a>
        <h1>${editing ? '编辑知识' : '新增知识'}</h1>
      </header>
      <main class="content form">
        <label class="field">
          <span class="field-label">👧 归属</span>
          <select id="f-owner" ${editing ? 'disabled' : ''}>
            ${optionsHtml(OWNERS.map(o => ({ value: o.id, label: `${OWNER_EMOJI[o.id] || ''} ${o.name}` })), form.owner)}
          </select>
          ${editing ? '<span class="hint">归属不能修改</span>' : ''}
        </label>
        <div id="cascade">${cascadeHtml()}</div>
        <label class="field">
          <span class="field-label">🏷️ 类型</span>
          <select id="f-type">
            ${optionsHtml(TYPES.map(t => ({ value: t.id, label: `${TYPE_EMOJI[t.id] || ''} ${t.name}` })), form.type)}
          </select>
        </label>
        <label class="field">
          <span class="field-label">✏️ 知识名 *</span>
          <input id="f-name" type="text" autocomplete="off" placeholder="例如 apple" value="${esc(knowledge ? knowledge.name : '')}">
          <span class="hint">可用输入法的语音键直接说</span>
        </label>
        <div class="field">
          <span class="field-label">📖 知识内容</span>
          <textarea id="f-text" rows="4" placeholder="释义、例句、备注……">${esc(knowledge ? knowledge.text : '')}</textarea>
        </div>
        <div class="field">
          <span class="field-label">🖼️ 图片（<span id="img-count">0</span>/6）</span>
          <div class="thumbs" id="thumbs"></div>
          <div class="btn-row">
            <button class="btn btn-outline" id="btn-photo" type="button">📷 拍照</button>
            <button class="btn btn-outline" id="btn-hand" type="button">✍️ 手写</button>
          </div>
          <input type="file" id="file-input" accept="image/*" hidden>
        </div>
        <p class="form-error" id="form-error" hidden></p>
      </main>
      <div class="bottombar">
        <button class="btn btn-primary btn-block" id="btn-save" type="button">${editing ? '✔️ 保存修改' : '✔️ 保存'}</button>
      </div>
    </div>
  `);

  bindCascade();
  bindFormImages();
  document.getElementById('f-owner').onchange = async event => {
    form.owner = event.target.value;
    form.kbId = '';
    form.tagId = '';
    await loadFormKbs();
    await loadFormTags();
    repaintCascade();
  };
  document.getElementById('f-type').onchange = event => { form.type = event.target.value; };
  document.getElementById('btn-save').onclick = saveForm;
}

async function loadFormKbs() {
  form.kbs = await store.listKbs(form.owner);
  if (!form.kbs.some(kb => kb.id === form.kbId)) form.kbId = form.kbs.length ? form.kbs[0].id : '';
}

async function loadFormTags() {
  form.tags = form.kbId ? await store.listTags(form.kbId) : [];
  if (form.tagId && !form.tags.some(tag => tag.id === form.tagId)) form.tagId = '';
}

function cascadeHtml() {
  const kbOptions = form.kbs.length
    ? optionsHtml(form.kbs.map(kb => ({ value: kb.id, label: kb.name })), form.kbId)
    : '<option value="">还没有知识库</option>';
  const tagOptions = optionsHtml(
    [{ value: '', label: '（未分章节）' }].concat(form.tags.map(tag => ({ value: tag.id, label: tag.name }))),
    form.tagId
  );
  return `
    <div class="field">
      <span class="field-label">📚 知识库</span>
      <div class="pick-row">
        <select id="f-kb" ${form.kbs.length ? '' : 'disabled'}>${kbOptions}</select>
        <button class="btn btn-mini" id="btn-new-kb" type="button" title="新建知识库">＋</button>
      </div>
    </div>
    <div class="field">
      <span class="field-label">📑 章节 / 标签</span>
      <div class="pick-row">
        <select id="f-tag" ${form.kbId ? '' : 'disabled'}>${tagOptions}</select>
        <button class="btn btn-mini" id="btn-new-tag" type="button" title="新建章节" ${form.kbId ? '' : 'disabled'}>＋</button>
      </div>
      <span class="hint">章节用来对应课本的课 / 单元</span>
    </div>`;
}

function repaintCascade() {
  const box = document.getElementById('cascade');
  box.innerHTML = cascadeHtml();
  bindCascade();
}

function bindCascade() {
  document.getElementById('f-kb').onchange = async event => {
    form.kbId = event.target.value;
    form.tagId = '';
    await loadFormTags();
    repaintCascade();
  };
  document.getElementById('f-tag').onchange = event => { form.tagId = event.target.value; };
  document.getElementById('btn-new-kb').onclick = async () => {
    const name = await promptDialog({ title: '新建知识库', placeholder: '例如 新概念第一册', value: '' });
    if (!name) return;
    const kb = await store.addKb({ owner: form.owner, name });
    await loadFormKbs();
    form.kbId = kb.id;
    repaintCascade();
    toast('已新建知识库');
  };
  document.getElementById('btn-new-tag').onclick = async () => {
    if (!form.kbId) { toast('先选一个知识库'); return; }
    const name = await promptDialog({ title: '新建章节', placeholder: '例如 Lesson 3', value: '' });
    if (!name) return;
    const tag = await store.addTag({ kbId: form.kbId, name });
    await loadFormTags();
    form.tagId = tag.id;
    repaintCascade();
    toast('已新建章节');
  };
}

function bindFormImages() {
  const thumbsEl = document.getElementById('thumbs');
  const countEl = document.getElementById('img-count');
  const paint = () => {
    thumbsEl.innerHTML = form.items.map((item, index) => `
      <div class="thumb">
        <img src="${esc(item.url)}" alt="" data-view="${index}">
        <button class="thumb-del" data-del="${index}" aria-label="删除图片" type="button">✕</button>
      </div>`).join('');
    countEl.textContent = String(form.items.length);
  };
  paint();

  thumbsEl.onclick = event => {
    const del = event.target.closest('[data-del]');
    if (del) {
      const index = Number(del.dataset.del);
      const [removed] = form.items.splice(index, 1);
      if (removed.url) URL.revokeObjectURL(removed.url);
      paint();
      return;
    }
    const view = event.target.closest('[data-view]');
    if (view) openViewer(form.items[Number(view.dataset.view)].url);
  };

  document.getElementById('btn-photo').onclick = () => document.getElementById('file-input').click();
  document.getElementById('file-input').onchange = event => {
    const files = Array.from(event.target.files || []);
    for (const file of files) {
      if (form.items.length >= 6) { toast('最多 6 张图片'); break; }
      form.items.push({ kind: 'new', blob: file, url: objUrl(file) });
    }
    event.target.value = '';
    paint();
  };

  document.getElementById('btn-hand').onclick = async () => {
    if (form.items.length >= 6) { toast('最多 6 张图片'); return; }
    const blob = await openHandwriting();
    if (!blob) return;
    form.items.push({ kind: 'new', blob, url: objUrl(blob) });
    paint();
  };
}

async function saveForm() {
  const errorEl = document.getElementById('form-error');
  const nameInput = document.getElementById('f-name');
  const name = nameInput.value.trim();
  if (!name) {
    errorEl.textContent = '请填写知识名';
    errorEl.hidden = false;
    nameInput.focus();
    return;
  }
  if (!form.kbId) {
    errorEl.textContent = '先选一个知识库（点右边的 ＋ 新建）';
    errorEl.hidden = false;
    return;
  }
  errorEl.hidden = true;
  const btn = document.getElementById('btn-save');
  btn.disabled = true;
  try {
    const imageIds = [];
    for (const item of form.items) {
      if (item.kind === 'id') imageIds.push(item.id);
      else imageIds.push(await store.saveImage(await compressImage(item.blob)));
    }
    const type = document.getElementById('f-type').value;
    const text = document.getElementById('f-text').value;
    if (form.editing) {
      await store.updateKnowledge(form.id, { type, name, text, kbId: form.kbId, tagId: form.tagId, imageIds });
      toast('已保存修改');
    } else {
      await store.addKnowledge({ owner: form.owner, kbId: form.kbId, tagId: form.tagId, type, name, text, imageIds });
      toast('已保存，并加入命中的复习计划');
    }
    location.hash = form.editing ? '#/manage' : '#/';
  } catch (error) {
    errorEl.textContent = '保存失败：' + (error.message || error);
    errorEl.hidden = false;
    btn.disabled = false;
  }
}

// ---------- 知识维护 ----------

export async function renderManage() {
  const scrollY = window.scrollY;
  const filter = { owner: '', kbId: '', tagId: '' };
  const kbs = await store.listKbs();
  const tags = await store.listAllTags();
  const kbName = new Map(kbs.map(kb => [kb.id, kb.name]));
  const tagName = new Map(tags.map(tag => [tag.id, tag.name]));
  setPage(`
    <div class="page">
      <header class="topbar">
        <a class="back" href="#/">←</a>
        <h1>知识维护</h1>
        <span class="topbar-meta" id="count"></span>
      </header>
      <main class="content list-page">
        <input class="search" id="q" type="search" placeholder="🔍 搜一搜知识名" value="${esc(lastQuery)}">
        <div class="filter-row">
          <select id="fl-owner">
            ${optionsHtml([{ value: '', label: '全部人' }].concat(OWNERS.map(o => ({ value: o.id, label: o.name }))), '')}
          </select>
          <select id="fl-kb">${optionsHtml([{ value: '', label: '全部知识库' }].concat(kbs.map(kb => ({ value: kb.id, label: kb.name }))), '')}</select>
          <select id="fl-tag">${optionsHtml([{ value: '', label: '全部章节' }], '')}</select>
        </div>
        <ul class="klist" id="klist"></ul>
      </main>
    </div>
  `);

  const listEl = document.getElementById('klist');
  const countEl = document.getElementById('count');
  const tagSelect = document.getElementById('fl-tag');
  const kbSelect = document.getElementById('fl-kb');
  const kbOwner = new Map(kbs.map(kb => [kb.id, kb.owner]));
  let list = [];

  const repaintTags = () => {
    const scoped = tags.filter(tag => (filter.kbId
      ? tag.kbId === filter.kbId
      : !filter.owner || kbOwner.get(tag.kbId) === filter.owner));
    tagSelect.innerHTML = optionsHtml(
      [{ value: '', label: '全部章节' }, { value: '__none', label: '未分章节' }].concat(scoped.map(tag => ({ value: tag.id, label: tag.name }))),
      filter.tagId
    );
    if (filter.tagId && !scoped.some(tag => tag.id === filter.tagId)) {
      filter.tagId = filter.tagId === '__none' ? filter.tagId : '';
      tagSelect.value = filter.tagId;
    }
    const kbOptions = kbs.filter(kb => !filter.owner || kb.owner === filter.owner);
    kbSelect.innerHTML = optionsHtml([{ value: '', label: '全部知识库' }].concat(kbOptions.map(kb => ({ value: kb.id, label: kb.name }))), filter.kbId);
  };

  const load = async () => {
    list = await store.listKnowledge({ owner: filter.owner, kbId: filter.kbId });
    if (filter.tagId) {
      const want = filter.tagId === '__none' ? '' : filter.tagId;
      list = list.filter(knowledge => (knowledge.tagId || '') === want);
    }
    paint();
  };

  const paint = () => {
    countEl.textContent = `共 ${list.length} 条`;
    const query = lastQuery.trim().toLowerCase();
    const filtered = query ? list.filter(k => k.name.toLowerCase().includes(query)) : list;
    if (!list.length) {
      listEl.innerHTML = '<li class="empty">🧺 这里空空的<br>去首页点「知识新增」吧</li>';
      return;
    }
    if (!filtered.length) {
      listEl.innerHTML = `<li class="empty">🔍 没有找到「${esc(lastQuery)}」</li>`;
      return;
    }
    listEl.innerHTML = filtered.map(k => {
      const label = masteryLabel(k.mastery);
      const sub = [
        `${OWNER_EMOJI[k.owner] || ''} ${ownerName(k.owner)}`,
        kbName.get(k.kbId) || '未归库',
        k.tagId ? (tagName.get(k.tagId) || '已删章节') : '未分章节',
        typeName(k.type),
        fmtDate(k.createdAt),
        k.imageIds.length ? `🖼 ${k.imageIds.length}` : '',
      ].filter(Boolean).join(' · ');
      return `
        <li class="krow" data-id="${esc(k.id)}">
          <div class="krow-main">
            <div class="krow-name">${esc(k.name)}</div>
            <div class="krow-sub">${esc(sub)}</div>
          </div>
          <span class="chip chip-${label.tone}">${esc(label.text)}</span>
          <button class="more" data-more="${esc(k.id)}" aria-label="更多操作" type="button">⋯</button>
        </li>`;
    }).join('');
  };

  repaintTags();
  load();

  document.getElementById('q').oninput = event => {
    lastQuery = event.target.value;
    paint();
  };
  document.getElementById('fl-owner').onchange = async event => {
    filter.owner = event.target.value;
    filter.kbId = '';
    filter.tagId = '';
    await repaintTags();
    load();
  };
  document.getElementById('fl-kb').onchange = async event => {
    filter.kbId = event.target.value;
    filter.tagId = '';
    await repaintTags();
    load();
  };
  tagSelect.onchange = event => {
    filter.tagId = event.target.value;
    load();
  };

  listEl.onclick = event => {
    const more = event.target.closest('[data-more]');
    if (more) {
      event.stopPropagation();
      openRowActions(more.dataset.more);
      return;
    }
    const row = event.target.closest('[data-id]');
    if (row) location.hash = '#/edit/' + row.dataset.id;
  };

  window.scrollTo(0, scrollY);
}

async function openRowActions(id) {
  const knowledge = await store.getKnowledge(id);
  if (!knowledge) return;
  const value = await actionSheet(knowledge.name, [
    { text: '✏️ 编辑', value: 'edit' },
    { text: '🏆 设为熟练', value: 'master' },
    { text: '🙈 废弃', value: 'discard' },
    { text: '🗑️ 删除', value: 'delete', kind: 'danger' },
  ]);
  if (value === 'edit') {
    location.hash = '#/edit/' + id;
  } else if (value === 'master') {
    await store.rate(knowledge, 'master');
    toast('已设为熟练');
    renderManage();
  } else if (value === 'discard') {
    const ok = await confirmDialog({
      title: '废弃知识',
      message: `废弃「${knowledge.name}」后，它不再进入需复习范围。`,
      okText: '废弃',
    });
    if (ok) {
      await store.rate(knowledge, 'discard');
      toast('已废弃');
      renderManage();
    }
  } else if (value === 'delete') {
    const ok = await confirmDialog({
      title: '删除知识',
      message: `删除「${knowledge.name}」后，它会在所有复习计划里消失，并同步到其他设备。`,
      okText: '删除',
      danger: true,
    });
    if (ok) {
      await store.removeKnowledge(id);
      toast('已删除');
      renderManage();
    }
  }
}

// ---------- 知识库与章节管理 ----------

export async function renderKb(owner) {
  const state = { owner: OWNERS.some(o => o.id === owner) ? owner : OWNERS[0].id };

  const page = () => {
    setPage(`
      <div class="page">
        <header class="topbar">
          <a class="back" href="#/">←</a>
          <h1>知识库 · 章节</h1>
        </header>
        <main class="content form">
          <div class="chip-row">
            ${OWNERS.map(ownerItem => `<button class="switch ${ownerItem.id === state.owner ? `switch-on owner-${ownerItem.id}` : ''}" data-owner="${ownerItem.id}" type="button">${OWNER_EMOJI[ownerItem.id] || ''} ${esc(ownerItem.name)}</button>`).join('')}
          </div>
          <div id="kb-list"></div>
        </main>
        <div class="bottombar">
          <button class="btn btn-primary btn-block" id="btn-new-kb" type="button">➕ 新建知识库</button>
        </div>
      </div>
    `);
    document.querySelectorAll('[data-owner]').forEach(btn => {
      btn.onclick = () => {
        state.owner = btn.dataset.owner;
        page();
      };
    });
    document.getElementById('btn-new-kb').onclick = async () => {
      const name = await promptDialog({ title: '新建知识库', placeholder: '例如 口算题卡 / 英语课本' });
      if (!name) return;
      await store.addKb({ owner: state.owner, name });
      toast('已新建');
      paint();
    };
    paint();
  };

  const paint = async () => {
    const box = document.getElementById('kb-list');
    const kbs = await store.listKbs(state.owner);
    if (!kbs.length) {
      box.innerHTML = '<p class="empty">🧺 还没有知识库<br>点下面的「新建知识库」开始</p>';
      return;
    }
    const parts = [];
    for (const kb of kbs) {
      const counts = await store.kbCounts(kb.id);
      const tags = await store.listTags(kb.id);
      const tagRows = tags.length
        ? (await Promise.all(tags.map(async tag => {
            const used = await store.tagCounts(tag.id);
            return `
              <div class="tag-row" data-tag="${esc(tag.id)}">
                <span class="tag-name">${esc(tag.name)}</span>
                <span class="tag-count">${used} 条</span>
                <button class="icon-btn" data-tag-act="rename" type="button" aria-label="重命名">✏️</button>
                <button class="icon-btn" data-tag-act="remove" type="button" aria-label="删除">🗑️</button>
              </div>`;
          }))).join('')
        : '<p class="hint">这个知识库还没有章节，可以在下面添加，或直接新增知识时选「未分章节」</p>';
      parts.push(`
        <section class="kb-card">
          <div class="kb-head">
            <span class="kb-name">${esc(kb.name)}</span>
            <span class="tag-count">${counts.tags} 章节 · ${counts.knowledge} 知识</span>
            <button class="icon-btn" data-kb="rename" data-id="${esc(kb.id)}" type="button" aria-label="重命名">✏️</button>
            <button class="icon-btn" data-kb="remove" data-id="${esc(kb.id)}" type="button" aria-label="删除">🗑️</button>
          </div>
          ${tagRows}
          <button class="btn btn-mini btn-inline" data-kb="add-tag" data-id="${esc(kb.id)}" type="button">＋ 新建章节</button>
        </section>`);
    }
    box.innerHTML = parts.join('');

    box.onclick = async event => {
      const tagBtn = event.target.closest('[data-tag-act]');
      if (tagBtn) {
        const row = tagBtn.closest('[data-tag]');
        const tagId = row.dataset.tag;
        const tag = await store.getTag(tagId);
        if (!tag) return;
        if (tagBtn.dataset.tagAct === 'rename') {
          const name = await promptDialog({ title: '重命名章节', value: tag.name });
          if (name) { await store.renameTag(tagId, name); paint(); }
          return;
        }
        const used = await store.tagCounts(tagId);
        const choice = await dialog({
          title: `删除章节「${tag.name}」`,
          message: used ? `下面有 ${used} 条知识，选一种处理方式。` : '这个章节还没有知识。',
          variant: 'sheet',
          buttons: used
            ? [
                { text: '知识移到未分章节', value: 'to-none' },
                { text: `连同 ${used} 条知识一起删除`, value: 'cascade', kind: 'danger' },
                { text: '取消', value: null },
              ]
            : [{ text: '删除章节', value: 'empty-only', kind: 'danger' }, { text: '取消', value: null }],
        });
        if (!choice) return;
        const result = await store.removeTag(tagId, choice);
        toast(choice === 'cascade' ? `已删除章节和 ${result.removed} 条知识` : choice === 'to-none' ? `已把 ${result.moved} 条移到未分章节` : '已删除章节');
        paint();
        return;
      }
      const kbBtn = event.target.closest('[data-kb]');
      if (!kbBtn) return;
      const kbId = kbBtn.dataset.id;
      const kb = await store.getKb(kbId);
      if (!kb) return;
      if (kbBtn.dataset.kb === 'rename') {
        const name = await promptDialog({ title: '重命名知识库', value: kb.name });
        if (name) { await store.renameKb(kbId, name); paint(); }
        return;
      }
      if (kbBtn.dataset.kb === 'add-tag') {
        const name = await promptDialog({ title: `在「${kb.name}」下新建章节`, placeholder: '例如 Lesson 3' });
        if (name) { await store.addTag({ kbId, name }); paint(); }
        return;
      }
      const counts = await store.kbCounts(kbId);
      if (!counts.tags && !counts.knowledge) {
        const ok = await confirmDialog({ title: '删除知识库', message: `删除「${kb.name}」`, okText: '删除', danger: true });
        if (ok) { await store.removeKb(kbId); toast('已删除'); paint(); }
        return;
      }
      const choice = await confirmDialog({
        title: '删除知识库',
        message: `「${kb.name}」下有 ${counts.tags} 个章节、${counts.knowledge} 条知识。删除会把它们全部清掉，且会同步到另一台手机。`,
        okText: '连同一并删除',
        danger: true,
      });
      if (choice) {
        await store.removeKb(kbId, 'cascade');
        toast('已删除知识库及其内容');
        paint();
      }
    };
  };

  page();
}

// ---------- 计划编辑 ----------

let planForm = null;

export async function renderPlanEdit(planId, owner) {
  const plan = planId ? await store.getPlan(planId) : null;
  if (planId && !plan) {
    toast('计划不存在');
    location.hash = '#/';
    return;
  }
  const useOwner = plan ? plan.owner : (OWNERS.some(o => o.id === owner) ? owner : OWNERS[0].id);
  const kbs = await store.listKbs(useOwner);
  const tags = await store.listAllTags();
  const tagsOf = kbId => tags.filter(tag => tag.kbId === kbId);
  planForm = {
    id: planId,
    owner: useOwner,
    name: plan ? plan.name : '',
    ranges: { discarded: false, due: true, mastered: false, ...(plan ? plan.ranges || {} : {}) },
    entries: plan ? (plan.scope || []).map(entry => ({ ...entry })) : (kbs.length ? [{ kbId: kbs[0].id, tagId: ALL, type: ALL }] : []),
  };

  setPage(`
    <div class="page screen-page plan-edit" data-owner="${esc(useOwner)}">
      <header class="topbar">
        <a class="back" href="#/" aria-label="回首页">←</a>
        <h1>${planId ? '编辑计划' : '新建计划'}</h1>
        ${planId ? `<button class="icon-btn" id="btn-del-plan" type="button" aria-label="删除计划">🗑️</button>` : ''}
      </header>
      <main class="content screen-content">
        <div class="form screen-inner">
          <div class="owner-static"><span class="owner-avatar" aria-hidden="true">${OWNER_EMOJI[useOwner] || ''}</span><strong>归属：${esc(ownerName(useOwner))}</strong><span class="hint">计划属于一个人</span></div>
          <label class="field plan-panel">
            <span class="field-label">计划名 <span class="required">*</span></span>
            <input id="p-name" type="text" autocomplete="off" aria-required="true" placeholder="例如 新概念 Lesson3 生词" value="${esc(planForm.name)}">
          </label>
          <section class="field plan-panel" aria-labelledby="plan-scope-label">
            <h2 class="field-label" id="plan-scope-label">复习范围</h2>
            <p class="hint">命中任一条范围的知识都会加入。</p>
            <div id="entries"></div>
            <button class="btn btn-mini btn-inline" id="btn-add-entry" type="button" ${kbs.length ? '' : 'disabled'}>＋ 再加一条范围</button>
            ${kbs.length ? '' : '<span class="hint">这个还没有知识库，先去「📚 知识库 · 章节」建一个</span>'}
          </section>
          <section class="field plan-panel" aria-labelledby="plan-ranges-label">
            <h2 class="field-label" id="plan-ranges-label">熟练度范围</h2>
            <div class="check-list" id="ranges">
              ${[['due', '⭐ 需复习（0–10）'], ['mastered', '🏆 熟练（100）'], ['discarded', '🙈 废弃（-1）']]
                .map(([key, label]) => `
                  <label class="check-row">
                    <input type="checkbox" data-range="${key}" ${planForm.ranges[key] ? 'checked' : ''}>
                    <span>${label}</span>
                  </label>`).join('')}
            </div>
          </section>
          <p class="form-error" id="plan-error" role="alert" hidden></p>
        </div>
      </main>
      <div class="bottombar">
        <button class="btn btn-primary btn-block" id="btn-save-plan" type="button">${planId ? '✔️ 保存计划' : '✔️ 创建计划'}</button>
      </div>
    </div>
  `);

  const entriesEl = document.getElementById('entries');
  const paintEntries = () => {
    entriesEl.innerHTML = planForm.entries.length
      ? planForm.entries.map((entry, index) => {
          const tagList = [{ value: ALL, label: '全部章节' }, { value: '', label: '未分章节' }]
            .concat(tagsOf(entry.kbId).map(tag => ({ value: tag.id, label: tag.name })));
          return `
            <div class="entry-row" data-index="${index}">
              <label class="entry-library">知识库<select data-field="kbId">
                ${optionsHtml(kbs.map(kb => ({ value: kb.id, label: kb.name })), entry.kbId)}
              </select></label>
              <label>章节<select data-field="tagId">${optionsHtml(tagList, entry.tagId)}</select></label>
              <label>类型<select data-field="type">
                ${optionsHtml([{ value: ALL, label: '全部类型' }].concat(TYPES.map(t => ({ value: t.id, label: t.name }))), entry.type)}
              </select></label>
              <button class="icon-btn" data-del="${index}" type="button" aria-label="删掉这一条">✕</button>
            </div>`;
        }).join('')
        : '<p class="hint">还没有范围，点下面的「再加一条范围」</p>';
    entriesEl.querySelectorAll('[data-del]').forEach(btn => {
      btn.onclick = () => {
        planForm.entries.splice(Number(btn.dataset.del), 1);
        paintEntries();
      };
    });
    entriesEl.querySelectorAll('.entry-row').forEach(row => {
      const index = Number(row.dataset.index);
      row.querySelectorAll('select').forEach(select => {
        select.onchange = () => {
          const field = select.dataset.field;
          planForm.entries[index][field] = select.value;
          if (field === 'kbId') {
            planForm.entries[index].tagId = ALL;
            paintEntries();
          }
        };
      });
    });
  };
  paintEntries();
  document.getElementById('btn-add-entry').onclick = () => {
    if (!kbs.length) return;
    planForm.entries.push({ kbId: kbs[0].id, tagId: ALL, type: ALL });
    paintEntries();
  };
  document.querySelectorAll('[data-range]').forEach(input => {
    input.onchange = () => { planForm.ranges[input.dataset.range] = input.checked; };
  });
  const delBtn = document.getElementById('btn-del-plan');
  if (delBtn) {
    delBtn.onclick = async () => {
      const ok = await confirmDialog({ title: '删除计划', message: `只删「${plan.name}」这条计划，知识本身保留。`, okText: '删除', danger: true });
      if (!ok) return;
      await store.removePlan(plan.id);
      toast('已删除计划');
      location.hash = '#/';
    };
  }

  document.getElementById('btn-save-plan').onclick = async () => {
    const errorEl = document.getElementById('plan-error');
    const btn = document.getElementById('btn-save-plan');
    const showError = message => {
      errorEl.textContent = message;
      errorEl.hidden = false;
      errorEl.scrollIntoView({ block: 'nearest' });
    };
    const name = document.getElementById('p-name').value.trim();
    if (!name) return showError('给计划起个名字吧');
    if (!planForm.entries.length) return showError('至少选一条范围');
    if (!Object.values(planForm.ranges).some(Boolean)) return showError('熟练度范围至少勾一个');
    errorEl.hidden = true;
    btn.disabled = true;
    try {
      if (planId) {
        const result = await store.updatePlan(planId, { name, scope: planForm.entries, ranges: planForm.ranges });
        toast(`已保存 · 新增 ${result.added} 条、移出 ${result.dropped} 条`);
      } else {
        const created = await store.addPlan({ owner: useOwner, name, scope: planForm.entries, ranges: planForm.ranges });
        toast(`已创建，共 ${created.queue.length} 张`);
      }
      location.hash = '#/';
    } catch (error) {
      showError('保存失败：' + (error.message || error));
      btn.disabled = false;
    }
  };
}

// ---------- 重建计划 ----------

export async function renderRestart(planId) {
  const plan = await store.getPlan(planId);
  if (!plan) {
    toast('计划不存在');
    location.hash = '#/';
    return;
  }
  const counts = await store.planCounts(plan.id);
  const state = { ranges: { discarded: false, due: true, mastered: false, ...(plan.ranges || {}) } };
  const rows = [
    ['due', '⭐ 需复习（0–10）', counts.due],
    ['mastered', '🏆 熟练（100）', counts.mastered],
    ['discarded', '🙈 废弃（-1）', counts.discarded],
  ];

  setPage(`
    <div class="page">
      <header class="topbar">
        <a class="back" href="#/">←</a>
        <h1>重新开始</h1>
      </header>
      <main class="content form">
        <div class="owner-static">${OWNER_EMOJI[plan.owner] || ''} ${esc(plan.name)}<span class="hint">${esc(ownerName(plan.owner))}</span></div>
        <div class="field">
          <span class="field-label">✅ 重新出题的范围（可多选）</span>
          <div class="check-list">
            ${rows.map(([key, label, count]) => `
              <label class="check-row">
                <input type="checkbox" data-range="${key}" ${state.ranges[key] ? 'checked' : ''}>
                <span>${label}</span>
                <span class="check-count">${count} 条</span>
              </label>`).join('')}
          </div>
        </div>
        <div class="summary" id="summary"></div>
        <p class="hint">计数只统计这条计划范围内的知识，不含其他知识库。</p>
      </main>
      <div class="bottombar">
        <button class="btn btn-primary btn-block" id="btn-rebuild" type="button">重建复习计划</button>
      </div>
    </div>
  `);

  const btn = document.getElementById('btn-rebuild');
  const summaryEl = document.getElementById('summary');
  const refresh = () => {
    const total = rows.reduce((sum, [key, , count]) => sum + (state.ranges[key] ? count : 0), 0);
    summaryEl.innerHTML = `✨ 将把「${esc(plan.name)}」打乱重出<br>共 ${total} 张，进度从 0 开始`;
    btn.disabled = total === 0;
  };
  document.querySelectorAll('[data-range]').forEach(input => {
    input.onchange = () => {
      state.ranges[input.dataset.range] = input.checked;
      refresh();
    };
  });
  refresh();

  btn.onclick = async () => {
    btn.disabled = true;
    const ok = await confirmDialog({
      title: '重建复习计划',
      message: `「${plan.name}」的当前进度会被清空，熟练度不变。`,
      okText: '重建',
    });
    if (!ok) { refresh(); return; }
    const result = await store.rebuildPlan(plan.id, state.ranges);
    if (!result.count) {
      toast('没有符合条件的知识');
      refresh();
      return;
    }
    toast(`已重建，共 ${result.count} 张`);
    location.hash = '#/review/' + plan.id;
  };
}

// ---------- 复习 ----------

function reviewPosition(plan) {
  if (plan.batch?.items.length) {
    const position = Math.min(plan.batch.progress, plan.batch.items.length - 1);
    const index = plan.queue.indexOf(plan.batch.items[position]);
    if (index !== -1) return index + 1;
  }
  return Math.min(plan.progress + 1, plan.queue.length);
}

const WORD_SIZE_MAX = 44;
const WORD_SIZE_MIN = 22;

// 44px 下长单词会被迫从字母中间断开，按最长的整词逐级缩到能一行放下为止
function fitCardWord(el) {
  el.style.fontSize = '';
  const longest = (el.textContent.match(/\S+/g) || []).reduce((a, w) => (w.length > a.length ? w : a), '');
  const avail = el.getBoundingClientRect().width;
  if (!longest || avail <= 0) return;
  const probe = document.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;white-space:nowrap';
  probe.textContent = longest;
  el.appendChild(probe);
  const fits = () => probe.getBoundingClientRect().width <= avail - 1;
  let size = WORD_SIZE_MAX;
  while (!fits() && size > WORD_SIZE_MIN) {
    size -= 2;
    el.style.fontSize = size + 'px';
  }
  probe.remove();
}

function batchProgressText(batch) {
  const round = batch.round || 1;
  const answered = Math.min(batch.progress, batch.items.length);
  return round === 1
    ? `本批 ${batch.items.length} 张 · 已答 ${answered}`
    : `第 ${round} 轮 · ${batch.items.length} 张重练 · 已答 ${answered}`;
}

function reviewSeekHtml(plan) {
  const total = plan.queue.length;
  if (total < 2) return '';
  const position = reviewPosition(plan);
  return `<div class="progress-wrap seek-wrap">
    <input class="review-seek" id="review-seek" type="range" min="1" max="${total}" step="1" value="${position}"
      style="--seek-fill:${(position - 1) * 100 / (total - 1)}%" aria-label="拖动跳题" aria-valuetext="第 ${position} / ${total} 张">
  </div>`;
}

function bindReviewActions(plan, route, knowledge) {
  const buttons = [...document.querySelectorAll('[data-review]')];
  const seek = document.getElementById('review-seek');
  const positionLabel = document.getElementById('review-position');
  const total = plan.queue.length;
  const page = app.firstElementChild;
  const stillHere = () => page.isConnected && location.hash === route;
  let busy = false;

  function preview(position) {
    const text = `第 ${position} / ${total} 张`;
    positionLabel.textContent = text;
    seek.style.setProperty('--seek-fill', `${(position - 1) * 100 / (total - 1)}%`);
    seek.setAttribute('aria-valuetext', text);
  }

  function resetSeek() {
    seek.value = reviewPosition(plan);
    preview(seek.valueAsNumber);
  }

  async function run(command, { action, position } = {}) {
    if (busy || !stillHere()) return;
    busy = true;
    const keepFocus = command === 'seek' && seek && document.activeElement === seek;
    buttons.forEach(btn => { btn.disabled = true; });
    if (seek) seek.disabled = true;
    try {
      if (command === 'seek') {
        if (plan.batch) {
          const decision = confirmDialog({
            title: '退出当前分批？',
            message: `将跳到第 ${position} / ${total} 张。已答题的熟练度不变。`,
            okText: '退出并跳题',
          });
          const [cancel, confirm] = modalEl.querySelectorAll('button');
          cancel.focus();
          cancel.closest('.modal-card').onkeydown = event => {
            if (event.key === 'Escape') cancel.click();
            if (event.key === 'Tab' && document.activeElement === (event.shiftKey ? cancel : confirm)) {
              event.preventDefault();
              (event.shiftKey ? confirm : cancel).focus();
            }
          };
          if (!await decision || !stillHere()) return;
        }
        const saved = await store.updateReview(plan.id, plan.updatedAt, 'seek', { id: plan.queue[position - 1], exitBatch: !!plan.batch });
        if (!saved && stillHere()) toast('计划位置已更新，请重新选择');
      } else if (command === 'start') {
        const value = await promptDialog({ title: '每批练几个？', value: '10', inputMode: 'numeric' });
        if (!value || !stillHere()) return;
        const size = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(size) || size < 1) {
          toast('每批数量请输入正整数');
          return;
        }
        await store.updateReview(plan.id, plan.updatedAt, 'start', { size });
      } else {
        if (action === 'discard') {
          const ok = await confirmDialog({
            title: '废弃这张卡？',
            message: `「${knowledge?.name}」不再进入需复习范围。`,
            okText: '废弃',
          });
          if (!ok || !stillHere()) return;
        }
        await store.updateReview(plan.id, plan.updatedAt, command, { id: knowledge?.id, action });
      }
      if (stillHere()) await renderReview(plan.id);
    } catch (error) {
      if (stillHere()) toast('操作失败：' + (error.message || error));
    } finally {
      busy = false;
      buttons.forEach(btn => { btn.disabled = false; });
      if (seek?.isConnected) {
        seek.disabled = false;
        resetSeek();
      }
      if (keepFocus && location.hash === route) document.getElementById('review-seek')?.focus({ preventScroll: true });
    }
  }

  if (seek) {
    seek.oninput = () => preview(seek.valueAsNumber);
    seek.onpointercancel = resetSeek;
    seek.onchange = () => {
      const position = seek.valueAsNumber;
      if (position !== reviewPosition(plan)) run('seek', { position });
    };
  }
  for (const button of buttons) {
    button.onclick = () => button.dataset.review === 'seek-last'
      ? run('seek', { position: total })
      : run(button.dataset.review, { action: button.dataset.action });
  }
}

export async function renderReview(planId) {
  // 每翻一张都会重建图片 URL，这里先回收上一张的，避免长会话内存增长
  resetPageState();
  const route = location.hash;
  const plan = await store.cleanPlan(planId);
  if (location.hash !== route) return;
  if (!plan) {
    toast('计划不存在');
    location.hash = '#/';
    return;
  }
  const { batch, progress } = plan;
  const total = plan.queue.length;
  if (batch && batch.progress >= batch.items.length) return renderBatchDone(plan, route);
  if (!total) return renderReviewEmpty(plan);
  if (progress >= total) return renderReviewDone(plan);

  const knowledge = await store.getKnowledge(batch ? batch.items[batch.progress] : plan.queue[progress]);
  if (location.hash !== route) return;
  if (!knowledge) return renderReview(plan.id);

  let expanded = false;
  const label = masteryLabel(knowledge.mastery);
  const actions = isDue(knowledge.mastery)
    ? `<button class="btn act-unknown" data-review="rate" data-action="unknown" type="button">❌ 不会</button>
       <button class="btn act-know" data-review="rate" data-action="know" type="button">✅ 会</button>`
    : `<button class="btn act-know" data-review="rate" data-action="know" type="button">✅ 会</button>
       <button class="btn act-text" data-review="rate" data-action="relearn" type="button">重新复习</button>`;

  setPage(`
    <div class="page screen-page review owner-${plan.owner}">
      <header class="topbar">
        <a class="back" href="#/" aria-label="回首页">←</a>
        <h1>${OWNER_EMOJI[plan.owner] || ''} ${esc(plan.name)}</h1>
        <span class="topbar-meta" id="review-position">第 ${reviewPosition(plan)} / ${total} 张</span>
      </header>
      ${reviewSeekHtml(plan)}
      <div class="batch-strip">${batch
        ? `<span class="batch-progress">${batchProgressText(batch)}</span>`
        : '<button class="btn btn-mini" data-review="start" type="button">分批练</button>'}</div>
      <main class="content screen-content">
        <div class="screen-inner">
          <div class="card-wrap">
            <button class="card-name" id="card-name" type="button" aria-expanded="false" aria-controls="card-content">
              <span class="buddy" aria-hidden="true">${TYPE_EMOJI[knowledge.type] || '📚'}</span>
              <span class="card-word" id="card-word">${esc(knowledge.name)}</span>
              <span class="card-tip" id="card-tip">点一下看内容</span>
            </button>
            <div class="card-content" id="card-content" hidden>
              ${knowledge.text ? `<p class="card-text">${esc(knowledge.text)}</p>` : ''}
              <div class="card-images" id="card-images"></div>
              ${!knowledge.text && !knowledge.imageIds.length ? '<p class="muted">还没有写内容哦</p>' : ''}
              <button class="card-discard" data-review="rate" data-action="discard" type="button">🙈 废弃这张</button>
            </div>
          </div>
          <div class="card-state"><span class="chip chip-${label.tone}">${esc(label.text)}</span></div>
        </div>
      </main>
      <div class="actions">${actions}</div>
    </div>
  `);

  const nameEl = document.getElementById('card-name');
  const wordEl = document.getElementById('card-word');
  const tipEl = document.getElementById('card-tip');
  const contentEl = document.getElementById('card-content');
  const imagesEl = document.getElementById('card-images');

  fitCardWord(wordEl);

  for (const imageId of knowledge.imageIds) {
    const record = await store.getImage(imageId);
    if (location.hash !== route || !nameEl.isConnected) return;
    if (!record) continue;
    const url = objUrl(record.blob);
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    img.onclick = () => openViewer(url);
    imagesEl.appendChild(img);
  }

  const toggle = () => {
    expanded = !expanded;
    contentEl.hidden = !expanded;
    nameEl.setAttribute('aria-expanded', String(expanded));
    tipEl.textContent = expanded ? '👆 点一下收起' : '👆 点一下看内容';
  };
  nameEl.onclick = toggle;

  bindReviewActions(plan, route, knowledge);
}

function renderReviewResult(plan, content, actions) {
  const seek = reviewSeekHtml(plan);
  setPage(`
    <div class="page screen-page review-result owner-${esc(plan.owner)}">
      <header class="topbar">
        <a class="back" href="#/" aria-label="回首页">←</a>
        <h1>${esc(plan.name)}</h1>
        ${seek ? `<span class="topbar-meta" id="review-position">第 ${reviewPosition(plan)} / ${plan.queue.length} 张</span>` : ''}
      </header>
      ${seek}
      <main class="content screen-content">
        <div class="screen-inner center-box">${content}</div>
      </main>
      <div class="bottombar result-actions">
        ${actions}
        <a class="btn btn-outline" href="#/">🏠 回首页</a>
      </div>
    </div>
  `);
}

function renderBatchDone(plan, route) {
  const count = (plan.batch.origin || plan.batch.items).length;
  const rounds = plan.batch.round || 1;
  const total = plan.queue.length;
  const hasNext = plan.progress + count < total;
  renderReviewResult(plan, `
    <p class="done-title">${count ? '这一批全部学会啦！' : '这一批已没有卡片'}</p>
    ${total ? `<p class="done-sub">本批 ${count} 张 · 练了 ${rounds} 轮</p>` : ''}
    ${count ? '<p class="muted">点过「不会」的都重练到会了，真棒！</p>' : ''}
  `, `
    ${count ? '<button class="btn btn-outline" data-review="repeat" type="button">再练这批</button>' : ''}
    <button class="btn btn-primary" data-review="next" type="button">${hasNext ? '下一批' : '完成计划'}</button>
  `);
  bindReviewActions(plan, route);
}

function renderReviewEmpty(plan) {
  renderReviewResult(plan, `
    <div class="done-emoji">🧩</div>
    <p class="done-title">这份计划还没有内容</p>
    <p class="muted">去加知识，或者重新选一遍范围～</p>
  `, `
    <a class="btn btn-primary" href="#/plan/restart/${esc(plan.id)}">🔄 重建范围</a>
    <a class="btn btn-outline" href="#/new">➕ 加一条知识</a>
  `);
}

function renderReviewDone(plan) {
  const total = plan.queue.length;
  renderReviewResult(plan, `
    <div class="done-emoji">🎉</div>
    <p class="done-title">到计划末尾啦！</p>
    <p class="done-sub">${total} / ${total} 张</p>
    ${total > 1 ? '<p class="muted small">可以拖动进度条，回看前面的卡片。</p>' : ''}
  `, `
    <button class="btn btn-outline" data-review="seek-last" type="button">回看最后一张</button>
    <a class="btn btn-primary" href="#/plan/restart/${esc(plan.id)}">🔄 再来一轮</a>
  `);
  bindReviewActions(plan, location.hash);
}

// ---------- 备份与恢复 ----------

export async function renderBackup() {
  const lastExport = await store.lastExportAt();
  const syncInfo = await sync.status();
  setPage(`
    <div class="page">
      <header class="topbar">
        <a class="back" href="#/">←</a>
        <h1>备份与恢复</h1>
      </header>
      <main class="content form">
        <p class="notice">💾 数据先存在这台手机上，再同步到远端。清除浏览器数据会丢本机副本，重要节点仍建议导出一份文件。</p>
        <button class="btn btn-primary btn-block" id="btn-export" type="button">📤 导出备份文件</button>
        <button class="btn btn-outline btn-block" id="btn-import" type="button">📥 从备份文件恢复</button>
        <p class="muted small">上次导出：${lastExport ? esc(fmtTime(lastExport)) : '从未导出'}</p>
        <input type="file" id="backup-file" accept="application/json,.json" hidden>
        <a class="btn btn-soft btn-block" href="#/sync">☁️ 远端同步 ${syncInfo.configured ? `（${esc(syncInfo.repo)}）` : '（未配置）'}</a>
      </main>
    </div>
  `);

  document.getElementById('btn-export').onclick = async () => {
    const btn = document.getElementById('btn-export');
    btn.disabled = true;
    try {
      const data = await store.exportData();
      const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      const link = document.createElement('a');
      link.href = url;
      link.download = `review-backup-${stamp}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      toast('已导出备份文件');
      renderBackup();
    } catch (error) {
      btn.disabled = false;
      toast('导出失败：' + (error.message || error));
    }
  };

  document.getElementById('btn-import').onclick = () => document.getElementById('backup-file').click();

  document.getElementById('backup-file').onchange = async event => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      toast('文件不是有效的 JSON');
      return;
    }
    const mode = await dialog({
      title: '恢复备份',
      message: `共 ${data.knowledge ? data.knowledge.length : '?'} 条知识。「覆盖」会清空当前全部数据，「合并」两边都不丢。`,
      buttons: [
        { text: '取消', value: null },
        { text: '合并', value: 'merge' },
        { text: '覆盖', value: 'replace', kind: 'danger' },
      ],
    });
    if (!mode) return;
    try {
      const result = await store.importData(data, mode);
      toast(`已导入 ${result.knowledge} 条知识 · ${result.images} 张图片`);
      location.hash = '#/';
    } catch (error) {
      toast('导入失败：' + (error.message || error));
    }
  };
}

// ---------- 远端同步 ----------

export async function renderSync() {
  const config = await sync.getConfig();
  const status = await sync.status();
  setPage(`
    <div class="page">
      <header class="topbar">
        <a class="back" href="#/">←</a>
        <h1>远端同步 ☁️</h1>
      </header>
      <main class="content form">
        <p class="notice">数据放在 GitHub 私有仓库里，改完自动上传；另一台手机点「从远端全量同步」就能拿到最全的数据。</p>
        <label class="field">
          <span class="field-label">📦 私有仓库</span>
          <input id="s-repo" type="text" autocomplete="off" placeholder="keita514/review-data" value="${esc(config ? config.repo : '')}">
        </label>
        <label class="field">
          <span class="field-label">🌿 分支</span>
          <input id="s-branch" type="text" autocomplete="off" placeholder="main" value="${esc(config ? config.branch : 'main')}">
        </label>
        <label class="field">
          <span class="field-label">🔑 Access Token</span>
          <input id="s-token" type="password" autocomplete="off" placeholder="github_pat_..." value="${esc(config ? config.token : '')}">
          <span class="hint">fine-grained PAT，只给这个仓库的 Contents: Read and write。Token 只存在这台手机里。</span>
        </label>
        <div class="btn-row">
          <button class="btn btn-outline" id="btn-test" type="button">🔌 测试连接</button>
          <button class="btn btn-outline" id="btn-forget" type="button">🧹 清除配置</button>
        </div>
        <div class="sync-state" id="sync-state"></div>
        <div class="btn-row">
          <button class="btn btn-primary" id="btn-pull" type="button">⬇️ 从远端全量同步</button>
          <button class="btn btn-outline" id="btn-push" type="button">⬆️ 立即推送</button>
        </div>
        <p class="form-error" id="sync-error" hidden></p>
      </main>
    </div>
  `);

  const stateEl = document.getElementById('sync-state');
  const errorEl = document.getElementById('sync-error');
  const paintState = info => {
    const rows = [
      ['仓库', info.configured ? `${info.repo} · ${info.branch}` : '未配置'],
      ['待上传', info.pending ? `${info.pending} 条改动` : '没有改动'],
      ['图片待传', info.pendingImages ? `${info.pendingImages} 张` : '都传好了'],
      ['最近同步', info.lastSyncAt ? fmtTime(info.lastSyncAt) : '还没同步过'],
      ['上次失败', info.lastError || '无'],
    ];
    stateEl.innerHTML = rows.map(([key, value]) => `<div class="sync-row"><span>${esc(key)}</span><b>${esc(value)}</b></div>`).join('');
  };
  paintState(status);

  const currentConfig = () => ({
    repo: document.getElementById('s-repo').value,
    branch: document.getElementById('s-branch').value,
    token: document.getElementById('s-token').value,
  });

  document.getElementById('btn-test').onclick = async () => {
    errorEl.hidden = true;
    const btn = document.getElementById('btn-test');
    btn.disabled = true;
    btn.textContent = '连接中…';
    try {
      await sync.setConfig(currentConfig());
      const result = await sync.testConnection();
      toast(result.hasState ? '仓库可读写 ✓' : '仓库可读写 ✓（远端还是空的，推送后即创建）');
      paintState(await sync.status());
    } catch (error) {
      errorEl.textContent = error.message || String(error);
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = '🔌 测试连接';
    }
  };

  document.getElementById('btn-forget').onclick = async () => {
    const ok = await confirmDialog({ title: '清除配置', message: '只清掉本机保存的仓库和 token，数据不会丢。', okText: '清除' });
    if (!ok) return;
    await sync.clearConfig();
    toast('已清除');
    renderSync();
  };

  document.getElementById('btn-push').onclick = async () => {
    const btn = document.getElementById('btn-push');
    btn.disabled = true;
    btn.textContent = '上传中…';
    errorEl.hidden = true;
    try {
      await sync.setConfig(currentConfig());
      await sync.pushPending();
      const info = await sync.status();
      paintState(info);
      if (info.pending || info.pendingImages) toast(`还剩 ${info.pending + info.pendingImages} 项没传上去`);
      else toast('已全部上传 ✓');
    } catch (error) {
      errorEl.textContent = error.message || String(error);
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = '⬆️ 立即推送';
    }
  };

  document.getElementById('btn-pull').onclick = async () => {
    const btn = document.getElementById('btn-pull');
    btn.disabled = true;
    errorEl.hidden = true;
    const say = text => { btn.textContent = text; };
    try {
      await sync.setConfig(currentConfig());
      say('拉取中…');
      const result = await sync.pullAll(progress => {
        if (progress.phase === 'images') say(`图片 ${progress.done}/${progress.total}`);
      });
      paintState(await sync.status());
      toast(result.firstUpload ? '远端原来是空的，已把本机数据传上去' : `新增 ${result.added || 0} · 更新 ${result.updated || 0} · 删除 ${result.removed || 0} · 图片 ${result.images || 0}`);
    } catch (error) {
      errorEl.textContent = error.message || String(error);
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = '⬇️ 从远端全量同步';
    }
  };
}

// ---------- 手写板 ----------

function openHandwriting() {
  return new Promise(resolve => {
    const layer = document.createElement('div');
    layer.className = 'hw-layer';
    layer.innerHTML = `
      <div class="hw-bar">
        <button class="btn btn-outline" data-act="cancel" type="button">✕ 取消</button>
        <span class="hw-title">✍️ 手写</span>
      </div>
      <canvas class="hw-canvas"></canvas>
      <div class="hw-actions">
        <button class="btn btn-outline" data-act="undo" type="button">↩️ 撤销</button>
        <button class="btn btn-outline" data-act="clear" type="button">🧽 清空</button>
        <button class="btn btn-primary" data-act="done" type="button" disabled>✅ 完成</button>
      </div>`;
    document.body.appendChild(layer);

    const canvas = layer.querySelector('canvas');
    const ctx = canvas.getContext('2d');
    const dpr = 2;
    const strokes = [];
    let current = null;

    const redraw = () => {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.clientWidth, canvas.clientHeight);
      ctx.strokeStyle = '#111827';
      for (const stroke of strokes) {
        if (stroke.length < 2) {
          ctx.beginPath();
          ctx.arc(stroke[0][0], stroke[0][1], 2, 0, Math.PI * 2);
          ctx.fillStyle = '#111827';
          ctx.fill();
          continue;
        }
        ctx.beginPath();
        ctx.moveTo(stroke[0][0], stroke[0][1]);
        for (let i = 1; i < stroke.length; i++) ctx.lineTo(stroke[i][0], stroke[i][1]);
        ctx.stroke();
      }
    };

    const resize = () => {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      redraw();
    };

    const point = event => {
      const rect = canvas.getBoundingClientRect();
      return [event.clientX - rect.left, event.clientY - rect.top];
    };

    canvas.addEventListener('pointerdown', event => {
      event.preventDefault();
      // 触摸时锁住指针，手指滑出画布也能连续画；个别环境不支持时忽略即可
      try { canvas.setPointerCapture(event.pointerId); } catch {}
      current = [point(event)];
      strokes.push(current);
      layer.querySelector('[data-act="done"]').disabled = false;
    });
    canvas.addEventListener('pointermove', event => {
      if (!current) return;
      current.push(point(event));
      redraw();
    });
    const end = () => { current = null; };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);

    layer.onclick = async event => {
      const button = event.target.closest('[data-act]');
      if (!button) return;
      const act = button.dataset.act;
      if (act === 'cancel') {
        layer.remove();
        resolve(null);
      } else if (act === 'undo') {
        strokes.pop();
        layer.querySelector('[data-act="done"]').disabled = strokes.length === 0;
        redraw();
      } else if (act === 'clear') {
        const ok = await confirmDialog({ title: '清空手写', message: '会清掉当前画布上的全部笔迹。', okText: '清空' });
        if (!ok) return;
        strokes.length = 0;
        layer.querySelector('[data-act="done"]').disabled = true;
        redraw();
      } else if (act === 'done') {
        canvas.toBlob(blob => {
          layer.remove();
          resolve(blob);
        }, 'image/jpeg', 0.9);
      }
    };

    requestAnimationFrame(resize);
  });
}
