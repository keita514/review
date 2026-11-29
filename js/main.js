import * as ui from './ui.js';
import * as migrate from './migrate.js';
import * as sync from './sync.js';

const routes = [
  [/^#\/?$/, () => ui.renderHome()],
  [/^#\/new$/, () => ui.renderForm(null)],
  [/^#\/edit\/(.+)$/, m => ui.renderForm(decodeURIComponent(m[1]))],
  [/^#\/manage$/, () => ui.renderManage()],
  [/^#\/kb\/(tina|kaka)$/, m => ui.renderKb(m[1])],
  [/^#\/plan\/new\/(tina|kaka)$/, m => ui.renderPlanEdit(null, m[1])],
  [/^#\/plan\/edit\/(.+)$/, m => ui.renderPlanEdit(decodeURIComponent(m[1]))],
  [/^#\/plan\/restart\/(.+)$/, m => ui.renderRestart(decodeURIComponent(m[1]))],
  [/^#\/review\/(.+)$/, m => ui.renderReview(decodeURIComponent(m[1]))],
  [/^#\/backup$/, () => ui.renderBackup()],
  [/^#\/sync$/, () => ui.renderSync()],
];

let booted = false;

async function route() {
  if (!booted) return;
  const hash = location.hash || '#/';
  for (const [pattern, handler] of routes) {
    const match = hash.match(pattern);
    if (!match) continue;
    ui.resetPageState();
    try {
      await handler(match);
    } catch (error) {
      document.getElementById('app').innerHTML = `<div class="page"><main class="content"><p class="form-error">页面出错：${ui.esc(error.message || error)}</p><a class="btn btn-outline btn-block" href="#/">回首页</a></main></div>`;
    }
    return;
  }
  // 一期留下的 #/review/tina 一类别再访问的旧链接，统一回首页
  location.hash = '#/';
}

function fatal(message) {
  document.getElementById('app').innerHTML = `
    <div class="page">
      <header class="topbar"><h1>启动失败</h1></header>
      <main class="content center-box">
        <div class="done-emoji">😥</div>
        <p class="done-title">数据没能升级好</p>
        <p class="muted">${ui.esc(message)}</p>
        <p class="muted small">旧数据还在原处，没有删掉。关掉其他标签页后刷新重试；若反复失败，请用一期的「备份与恢复」导出后再试。</p>
      </main>
    </div>`;
}

async function boot() {
  try {
    const result = await migrate.migrateIfNeeded();
    if (result) ui.toast(`已升级到新结构：${result.knowledge} 条知识`);
  } catch (error) {
    fatal(error.message || String(error));
    return;
  }
  try {
    await sync.init();
  } catch (error) {
    // 同步初始化失败不影响本地使用
    console.warn('sync init failed', error);
  }
  booted = true;
  route();
}

window.addEventListener('hashchange', route);
boot();

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
