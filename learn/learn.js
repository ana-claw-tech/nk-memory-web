// Web learning client UI: the mini program's 今日 / 复习 / 练习 / 牌组 / 收件箱 /
// 添加 / 数据 on a desktop screen. Pure DOM, rendered into #learn-view; every
// business call goes through ./nk.js (never the core or the server directly).
import * as nk from "./nk.js";
import { askConfirm } from "./confirm.js";

const TASK_EMOJI = { new: "🎧", due: "🧠", shadow: "🗣", weak: "🌱" };
const TABS = [
  { key: "today", label: "今日", icon: "☀️" },
  { key: "decks", label: "牌组", icon: "🗂" },
  { key: "inbox", label: "收件箱", icon: "📥" },
  { key: "add", label: "添加", icon: "✍️" },
  { key: "data", label: "数据", icon: "💾" },
];

const state = {
  root: null,
  nav: null,
  showToast: (message) => console.log(message),
  ready: false,
  tab: "today",
  session: null, // active review/practice session
  conflict: false,
  busy: false,
  pack: null, // opened pack awaiting confirmation
  audio: null,
};

// ---- helpers ----

function h(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// Card HTML comes from the learner's own notes/packs. CSP already blocks inline
// script; this strips active content so a pasted template cannot inject markup
// that fights the page either.
function sanitizeCardHtml(html) {
  const doc = new DOMParser().parseFromString(`<div>${html ?? ""}</div>`, "text/html");
  const root = doc.body.firstElementChild;
  root.querySelectorAll("script, style, iframe, object, embed, link, meta, form, input, button").forEach((node) => node.remove());
  root.querySelectorAll("*").forEach((node) => {
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim().toLowerCase();
      if (name.startsWith("on") || ((name === "href" || name === "src" || name === "xlink:href") && value.startsWith("javascript:"))) {
        node.removeAttribute(attr.name);
      }
    }
  });
  return root.innerHTML;
}

// Plain text of a card face (for quiz classification); <br> becomes a newline so
// "(a) … \n(b) …" answer lines stay separable.
function plainText(html) {
  const doc = new DOMParser().parseFromString(`<div>${String(html ?? "").replace(/<br\s*\/?>/gi, "\n")}</div>`, "text/html");
  return (doc.body.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

// Answer faces: first 3 lines visible (释义 / 词性 / 例句), the rest — folded
// 📎 补充 and extra lines — behind "展开". Faces with block markup are left whole.
const COLLAPSE_AFTER = 3;
function splitFace(html) {
  const safe = sanitizeCardHtml(html);
  if (/<\s*(?:div|p|table|ul|ol|li|img)\b/i.test(safe)) return null;
  const lines = safe.split(/(?:<br\s*\/?>\s*)+/i).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const items = lines.map((line, index) => {
    const fold = /^(?:📎|&#128206;)/.test(line) || line.replace(/<[^>]+>/g, "").trim().startsWith("📎");
    return { html: line, fold, hidden: index >= COLLAPSE_AFTER || fold };
  });
  let hiddenCount = items.filter((item) => item.hidden).length;
  if (hiddenCount < 2 && !items.some((item) => item.fold)) {
    for (const item of items) item.hidden = false;
    hiddenCount = 0;
  }
  return { items, hiddenCount };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function pickFile({ accept, multiple = false }) {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.addEventListener("change", () => resolve(multiple ? [...input.files] : input.files[0] ?? null));
    input.addEventListener("cancel", () => resolve(multiple ? [] : null));
    input.click();
  });
}

function greetingFor(hour) {
  if (hour < 5) return "夜深了";
  if (hour < 11) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

// Task chain wording — mirrors apps/weapp/utils/coach-nav.js.
function taskLine(task) {
  const left = Math.max(task.target - task.done, 0);
  if (left === 0) return "完成啦";
  switch (task.key) {
    case "new": return `认识 ${left} 张新卡`;
    case "due": return left <= 9 ? `复习 ${left} 张` : "复习一小叠";
    case "shadow": return `跟读 ${left} 分钟`;
    case "weak": return `照顾 ${left} 张薄弱卡`;
    default: return task.title;
  }
}

function estimateMinutes(tasks) {
  let minutes = 0;
  for (const task of tasks) {
    const left = Math.max(task.target - task.done, 0);
    if (task.key === "due" || task.key === "weak") minutes += left * 0.5;
    else minutes += left;
  }
  return Math.max(Math.ceil(minutes), 1);
}

function nextTaskOf(tasks) {
  return tasks.find((task) => task.target > 0 && task.done < task.target) ?? null;
}

function startTask(task) {
  const left = Math.max(task.target - task.done, 1);
  if (task.key === "due") return startReview({ queue: "due" });
  if (task.key === "new") return startReview({ queue: "new", limit: left });
  if (task.key === "shadow") return startPractice({ mode: "shadow", minutes: left });
  if (task.key === "weak") return startPractice({ mode: "drill" });
  return null;
}

function player() {
  if (!state.audio) {
    state.audio = new Audio();
    state.audio.preload = "auto";
  }
  return state.audio;
}

function playMedia(name) {
  if (!name || !nk.hasMedia(name)) return false;
  const audio = player();
  audio.src = nk.mediaUrl(name);
  audio.play().catch(() => state.showToast("浏览器阻止了自动播放，点一下 🔊 再听"));
  return true;
}

function stopMedia() {
  if (state.audio) {
    state.audio.pause();
    state.audio.removeAttribute("src");
  }
}

// ---- lifecycle (called by app.js) ----

export function initLearn({ root, nav, showToast }) {
  state.root = root;
  state.nav = nav;
  state.showToast = showToast;
  root.addEventListener("click", onClick);
  root.addEventListener("submit", onSubmit);
  root.addEventListener("change", onChange);
  root.addEventListener("input", (event) => {
    const session = state.session;
    if (!session) return;
    if (event.target.matches("[data-quiz-index]")) {
      session.quizInputs[Number(event.target.dataset.quizIndex)] = event.target.value;
    } else if (event.target.matches("[data-quiz-note]")) {
      session.quizNote = event.target.value;
    }
  });
  nav.addEventListener("click", (event) => {
    const button = event.target.closest("[data-learn-tab]");
    if (button) showTab(button.dataset.learnTab);
  });
  nk.on("conflict", () => {
    state.conflict = true;
    render();
  });
  document.addEventListener("keydown", onKeydown);
  // Usage log: one session per foreground stay of the learning view.
  document.addEventListener("visibilitychange", () => {
    if (!state.ready || state.root.hidden) return;
    if (document.visibilityState === "hidden") nk.closeSession().catch(() => {});
    else nk.openSession("web", state.session ? state.session.kind : state.tab).catch(() => {});
  });
  window.addEventListener("pagehide", () => {
    if (state.ready) nk.closeSession().catch(() => {});
  });
}

export async function enterLearn({ csrfToken, memoryApi } = {}) {
  state.ready = false;
  state.conflict = false;
  state.session = null;
  renderLoading("正在打开你的记忆库...");
  try {
    await nk.bootstrap({ csrfToken, memoryApi });
    state.ready = true;
    nk.openSession("web", state.tab).catch(() => {});
    await render();
  } catch (error) {
    state.root.innerHTML = `<div class="learn-empty"><strong>记忆库暂时打不开</strong><p>${h(error.message)}</p></div>`;
  }
}

export function leaveLearn() {
  stopMedia();
  if (state.ready) nk.closeSession().catch(() => {});
}

export function resetLearn() {
  stopMedia();
  state.ready = false;
  state.session = null;
  state.pack = null;
  nk.reset();
  if (state.root) state.root.innerHTML = "";
}

export function showTab(tab) {
  state.tab = tab;
  state.session = null;
  stopMedia();
  nk.noteScreen(tab);
  render();
}

// ---- rendering ----

function renderLoading(text) {
  state.root.innerHTML = `<div class="learn-empty"><p>${h(text)}</p></div>`;
}

function renderNav() {
  state.nav.innerHTML = TABS.map((tab) => `
    <button type="button" class="learn-nav-item ${tab.key === state.tab && !state.session ? "active" : ""}" data-learn-tab="${tab.key}">
      <span aria-hidden="true">${tab.icon}</span>${tab.label}
    </button>`).join("");
}

async function render() {
  if (!state.ready || !state.root) return;
  renderNav();
  const banner = state.conflict ? `
    <section class="conflict-banner learn-conflict" aria-live="assertive">
      <div><strong>记忆库在别处被修改了</strong><p>另一个标签页或设备刚保存过。这里已停止自动保存，重新载入后继续。</p></div>
      <div class="banner-actions"><button class="button danger compact" type="button" data-learn-action="reload-memory">重新载入</button></div>
    </section>` : "";
  try {
    let body = "";
    if (state.session?.kind === "review") body = renderReview();
    else if (state.session?.kind === "practice") body = renderPractice();
    else if (state.tab === "today") body = await renderToday();
    else if (state.tab === "decks") body = renderDecks();
    else if (state.tab === "inbox") body = renderInbox();
    else if (state.tab === "add") body = renderAdd();
    else if (state.tab === "data") body = await renderData();
    state.root.innerHTML = banner + body;
    // CSP forbids inline style attributes; widths are applied through the CSSOM.
    for (const fill of state.root.querySelectorAll(".learn-progress-fill[data-percent]")) {
      fill.style.width = `${fill.dataset.percent}%`;
    }
  } catch (error) {
    state.root.innerHTML = banner + `<div class="learn-empty"><strong>页面没能渲染</strong><p>${h(error.message)}</p></div>`;
  }
}

function scopeChips(scope) {
  if (scope.chips.length < 2) return "";
  return `<div class="learn-scope" role="tablist" aria-label="学习范围">
    <button type="button" class="learn-chip ${scope.allSelected ? "active" : ""}" data-learn-action="select-scope" data-id="__all__">全部${scope.allDue ? `<span class="learn-chip-badge">${scope.allDue}</span>` : ""}</button>
    ${scope.chips.map((chip) => `<button type="button" class="learn-chip ${chip.selected ? "active" : ""}" data-learn-action="select-scope" data-id="${h(chip.id)}" title="${h(chip.name)}">${h(chip.short)}${chip.dueCount ? `<span class="learn-chip-badge">${chip.dueCount}</span>` : ""}</button>`).join("")}
  </div>`;
}

async function renderToday() {
  const today = await nk.getTodayPlan();
  const scope = nk.getDeckScope();
  const tasks = today.tasks.filter((task) => task.target > 0);
  const next = nextTaskOf(tasks);
  const done = tasks.reduce((sum, task) => sum + Math.min(task.done, task.target), 0);
  const garden = today.completed
    ? { emoji: "🌸", line: "今天的花园照顾好了" }
    : done > 0
      ? { emoji: "🌿", line: "长出了一片新叶子，继续吗？" }
      : today.debt.overdueCards > 0
        ? { emoji: "🌱", line: "小苗有点安静，有几张卡等你回来" }
        : { emoji: "🌱", line: "小苗在等今天的第一课" };
  const cared = tasks.filter((t) => t.key === "due" || t.key === "weak").reduce((sum, t) => sum + t.done, 0);
  const tomorrow = today.tomorrowDue > 0 && today.tomorrowDue <= 9
    ? `明天有 ${today.tomorrowDue} 张卡到期` : today.tomorrowDue > 9 ? "明天有一些卡到期" : "明天见";
  const more = nk.getContinueOptions();
  const newTask = today.tasks.find((task) => task.key === "new");
  const overLine = newTask && newTask.done > more.newPerDay ? ` · 今天已学 ${newTask.done} 张新卡（计划 ${more.newPerDay}）` : "";
  const moreBlock = more.totalCards > 0 ? `
    <section class="learn-card learn-more">
      <p class="section-label">计划是保底，不是上限 · 想多学随时来</p>
      <div class="learn-button-row">
        ${more.moreCount > 0 ? `<button class="button secondary" type="button" data-learn-action="learn-more">再学 ${more.moreCount} 张新卡</button>` : ""}
        ${more.aheadCount > 0 ? `<button class="button secondary" type="button" data-learn-action="review-ahead">提前复习 ${more.aheadCount} 张</button>` : ""}
        <button class="button secondary" type="button" data-learn-action="browse">翻翻卡片</button>
      </div>
      <form class="learn-inline-form" data-learn-form="new-per-day">
        <label>每天新学 <input name="newPerDay" type="number" min="1" max="500" value="${more.newPerDay}"> 张</label>
        <button class="button secondary compact" type="submit">改数量</button>
        <span class="muted">${h(overLine)}</span>
      </form>
    </section>` : "";
  return `
    <header class="learn-header">
      <div>
        <p class="eyebrow">${h(greetingFor(new Date().getHours()))} 👋 · ${h(today.deckName)}</p>
        <h1>${today.streakDays > 0 ? `🔥 火苗第 ${today.streakDays} 天 · 本周点亮 ${today.weekActiveDays}/7` : "今天开始，点亮第一天"}</h1>
      </div>
    </header>
    ${scopeChips(scope)}
    <section class="learn-card learn-garden ${today.completed ? "bloom" : ""}">
      <div class="learn-garden-emoji" aria-hidden="true">${garden.emoji}</div>
      <h2>${h(garden.line)}</h2>
      ${today.completed
        ? `<p class="muted">${cared > 0 ? `你今天把 ${cared} 张卡照顾回来了` : "今天的小计划都完成了"}。明天会更轻松一点。${h(tomorrow)}。</p>
           ${tasks.some((t) => t.key === "shadow") ? `<button class="button secondary" type="button" data-learn-action="encore">再轻声读一张 🎧</button>` : ""}`
        : `${next ? `<p class="muted">今天只要约 ${estimateMinutes(tasks)} 分钟，先${h(taskLine(next))}就好</p>
           <button class="button primary learn-start" type="button" data-learn-action="start-next">开始今天的学习</button>` : `<p class="muted">这个范围里还没有卡片。去「数据」导入一个卡包，或在「添加」写第一张。</p>`}`}
    </section>
    ${!today.completed && tasks.length ? `<section class="learn-card">
      <p class="section-label">今日小计划</p>
      ${tasks.map((task) => `
        <button type="button" class="learn-task ${task.done >= task.target ? "done" : ""}" data-learn-action="start-task" data-key="${task.key}">
          <span>${TASK_EMOJI[task.key] ?? "•"} ${h(task.title)}</span>
          <span class="learn-task-line">${task.done >= task.target ? "✓ " : ""}${h(taskLine(task))}</span>
        </button>`).join("")}
    </section>` : ""}
    ${moreBlock}
    <p class="learn-footnote">${nk.storageKind() === "browser" ? "记忆库只保存在这个浏览器里 · 换设备或备份请用「数据 → 导出卡包（含进度）」" : "记忆库保存在你的 NK 账户里 · 手机上继续学请用「数据 → 导出卡包（含进度）」"}</p>`;
}

function renderDecks() {
  const library = nk.getDeckLibrary();
  return `
    <header class="learn-header"><div><p class="eyebrow">牌组</p><h1>学习范围 · ${h(library.activeName)}</h1></div></header>
    <p class="muted learn-hint">点一个牌组只学它；「全部牌组」混合复习。删除会连同卡片和学习记录一起移除。</p>
    <section class="learn-card learn-deck-list">
      <button type="button" class="learn-deck ${library.allSelected ? "active" : ""}" data-learn-action="select-scope" data-id="__all__">
        <span class="learn-deck-mark">${library.allSelected ? "✓" : ""}</span>
        <span class="learn-deck-copy"><strong>全部牌组</strong><small>${library.totalCards} 张卡片</small></span>
      </button>
      ${library.decks.map((deck) => `
        <div class="learn-deck-row">
          <button type="button" class="learn-deck ${deck.selected ? "active" : ""}" data-learn-action="select-scope" data-id="${h(deck.id)}">
            <span class="learn-deck-mark">${deck.selected ? "✓" : ""}</span>
            <span class="learn-deck-copy"><strong>${h(deck.name)}</strong><small>${deck.cardCount} 张卡片 · ${deck.newCount} 张未学${deck.dueCount ? ` · ${deck.dueCount} 张到期` : ""}</small></span>
          </button>
          ${deck.name === "Default" ? "" : `<button type="button" class="icon-button learn-deck-delete" data-learn-action="delete-deck" data-id="${h(deck.id)}" data-name="${h(deck.name)}" data-count="${deck.cardCount}" aria-label="删除牌组 ${h(deck.name)}" title="删除牌组">🗑</button>`}
        </div>`).join("")}
    </section>`;
}

function renderInbox() {
  const drafts = nk.listDrafts();
  return `
    <header class="learn-header"><div><p class="eyebrow">收件箱</p><h1>先放进来，确认了再成为卡片</h1></div></header>
    <form class="learn-card learn-form" data-learn-form="propose">
      <label for="learn-propose">粘贴一段文字，AI 草稿会按「Q: … / A: …」拆成候选卡</label>
      <textarea id="learn-propose" name="text" rows="5" placeholder="Q: What does accommodate mean?&#10;A: 容纳；适应"></textarea>
      <div class="learn-form-actions"><button class="button primary" type="submit">生成草稿</button></div>
    </form>
    <section class="learn-card">
      <p class="section-label">待确认草稿 · ${drafts.length}</p>
      ${drafts.length ? drafts.map((draft) => `
        <div class="learn-draft">
          <div><strong>${h(draft.front)}</strong><p>${h(draft.back)}</p></div>
          <div class="learn-draft-actions">
            <button class="button secondary compact" type="button" data-learn-action="discard-draft" data-id="${h(draft.id)}">丢弃</button>
            <button class="button primary compact" type="button" data-learn-action="commit-draft" data-id="${h(draft.id)}">入库到「${h(nk.learningDeck().name)}」</button>
          </div>
        </div>`).join("") : `<p class="muted">还没有草稿。草稿不是卡片：只有你确认入库的才会进入复习。</p>`}
    </section>`;
}

function renderAdd() {
  return `
    <header class="learn-header"><div><p class="eyebrow">添加</p><h1>写一张新卡 · 存到「${h(nk.learningDeck().name)}」</h1></div></header>
    <form class="learn-card learn-form" data-learn-form="add-note">
      <label for="learn-front">正面</label>
      <textarea id="learn-front" name="front" rows="3" required placeholder="accommodate"></textarea>
      <label for="learn-back">背面</label>
      <textarea id="learn-back" name="back" rows="3" required placeholder="v. 容纳；适应；为…提供住处"></textarea>
      <label for="learn-tags">标签（空格分隔，可选）</label>
      <input id="learn-tags" name="tags" placeholder="ielts verb">
      <div class="learn-form-actions"><button class="button primary" type="submit">保存这张卡</button></div>
    </form>
    <p class="muted learn-hint">想换牌组，先去「牌组」选一个学习范围。</p>`;
}

async function renderData() {
  const plan = nk.currentPlan();
  const settings = nk.getLocalSettings();
  const media = nk.mediaReport();
  const estimate = nk.estimatePackExport();
  const status = await nk.getLearningStatus();
  const audits = nk.getAuditLogs(20);
  const study = await nk.getStudyDays(14);
  const studyRows = study.days.filter((day) => day.opens || day.reviews || day.practices);
  let archiveLine = `审计日志超过 7 天后归档到${nk.storageKind() === "browser" ? "浏览器本地" : "服务器上"}的按月文件，只追加不删除。`;
  try {
    const archive = await nk.auditArchiveReport();
    if (archive.months.length) {
      archiveLine = `审计归档 ${archive.months.length} 个月 · ${formatBytes(archive.bytes)} · ` + archive.months.map((item) => `<a href="${h(archive.url(item.month))}" download>${h(item.month)}</a>`).join(" ");
    }
  } catch (error) {
    // listing is a convenience
  }
  return `
    <header class="learn-header"><div><p class="eyebrow">数据</p><h1>计划、材料与备份</h1></div></header>
    <form class="learn-card learn-form learn-plan" data-learn-form="plan">
      <p class="section-label">学习计划</p>
      <div class="learn-plan-grid">
        <label>每天新学 <input name="newPerDay" type="number" min="1" value="${plan.newPerDay}"> 张</label>
        <label>每天跟读 <input name="shadowMinutesPerDay" type="number" min="1" value="${plan.shadowMinutesPerDay}"> 分钟</label>
        <label>每天照顾薄弱卡 <input name="weakPerDay" type="number" min="1" value="${plan.weakPerDay}"> 张</label>
      </div>
      <div class="learn-form-actions">
        <label class="learn-toggle"><input type="checkbox" data-learn-setting="autoPlayAudio" ${settings.autoPlayAudio ? "checked" : ""}> 复习时自动播放音频</label>
        <button class="button secondary" type="submit">保存计划</button>
      </div>
    </form>
    <section class="learn-card">
      <p class="section-label">学习材料</p>
      <p class="muted">音频：${media.fileCount} 个文件 · ${formatBytes(media.usageBytes)}${media.missing.length ? ` · 缺失引用 ${media.missing.length} 个` : ""}</p>
      <div class="learn-button-row">
        <button class="button primary" type="button" data-learn-action="import-pack">导入卡包 (zip)</button>
        <button class="button secondary" type="button" data-learn-action="import-notes">导入卡片 (TSV/CSV)</button>
        <button class="button secondary" type="button" data-learn-action="import-audio">导入音频</button>
      </div>
      <p class="muted">推荐用卡包：手机上「导出卡包（含进度）」的 zip、Studio 或 Anki 转换出的 zip，都能直接导入，已学过的卡不会被覆盖。</p>
    </section>
    <section class="learn-card">
      <p class="section-label">备份与迁移</p>
      <p class="muted">当前范围：${h(estimate.scopeName)} · ${estimate.deckCount} 个牌组 · ${estimate.noteCount} 张卡 · ${estimate.progressCardCount} 张带进度${estimate.audioCount ? ` · 音频 ${estimate.audioCount} 个 (${formatBytes(estimate.audioBytes)})` : ""}</p>
      <div class="learn-button-row">
        <button class="button primary" type="button" data-learn-action="export-pack" data-audio="0">导出卡包（含进度）</button>
        <button class="button secondary" type="button" data-learn-action="export-pack" data-audio="1" ${estimate.audioCount && estimate.audioFits ? "" : "disabled"}>含音频一起导出</button>
      </div>
      <p class="muted">把 zip 发到手机微信，在小程序「我的 → 导入卡包」接着学。</p>
      <div class="learn-button-row">
        <button class="button secondary" type="button" data-learn-action="export-json">导出记忆库 (JSON)</button>
        <button class="button secondary" type="button" data-learn-action="import-json">从 JSON 恢复</button>
      </div>
    </section>
    <section class="learn-card">
      <p class="section-label">学习足迹</p>
      <p class="muted">新卡 ${status.states.new} · 学习中 ${status.states.learning} · 复习 ${status.states.review} · 待确认草稿 ${status.totals.pendingDrafts} · 近 ${status.sinceDays} 天复习 ${status.reviews.count} 次</p>
      <p class="muted">最近 14 天：打开 ${study.totals.opens} 次 · 学习 ${study.totals.minutes} 分钟 · 复习 ${study.totals.reviews} 张 · 新学 ${study.totals.newLearned} 张 · 活跃 ${study.totals.activeDays} 天</p>
      ${studyRows.length ? `<table class="learn-days">
        <thead><tr><th>日期</th><th>打开</th><th>分钟</th><th>复习</th><th>新学</th><th>跟读/弱点</th></tr></thead>
        <tbody>${studyRows.map((day) => `<tr><td>${h(day.date)}</td><td>${day.opens}</td><td>${day.minutes}</td><td>${day.reviews}</td><td>${day.newLearned}</td><td>${day.practices}</td></tr>`).join("")}</tbody>
      </table>` : ""}
    </section>
    <section class="learn-card">
      <p class="section-label">审计日志（最近 20 条）</p>
      <p class="muted">${archiveLine}</p>
      ${audits.length ? `<ul class="learn-audit">${audits.map((log) => `<li><code>${h(log.capability)}</code> · ${h(log.result)}${log.confirmedByUser ? " · 已确认" : ""} · <span class="muted">${h(new Date(log.createdAt).toLocaleString("zh-CN"))}</span></li>`).join("")}</ul>` : `<p class="muted">还没有记录。</p>`}
    </section>`;
}

// ---- review session ----

// aheadDays: review cards due within N days; browse: everything, shuffled, no ratings.
async function startReview({ queue, limit, aheadDays = 0, browse = false }) {
  nk.noteScreen(browse ? "browse" : "review");
  const cards = browse
    ? await nk.getDueReviews("all", limit ?? 50, { aheadDays: 3650, order: "random" })
    : await nk.getDueReviews(queue, limit ?? 50, { aheadDays });
  state.session = {
    kind: "review",
    queue,
    aheadDays,
    browse,
    items: cards.map((card) => ({ cardId: card.id })),
    index: 0,
    answered: 0,
    showAnswer: false,
    rendered: null,
    audioName: null,
    replays: 0,
    finished: cards.length === 0,
    chain: null,
    answering: false,
  };
  if (state.session.finished) await prepareChain();
  else await loadCurrentCard();
  render();
}

async function loadCurrentCard() {
  const session = state.session;
  const item = session.items[session.index];
  const rendered = await nk.renderCard(item.cardId);
  session.rendered = rendered;
  session.showAnswer = session.kind === "practice" && session.mode === "shadow";
  session.replays = 0;
  session.startedAt = Date.now();
  session.faceExpanded = false;
  session.quizReview = null;
  session.suggestedRating = "";
  const classified = session.kind === "review" && !session.browse
    ? nk.classifyQuiz(plainText(rendered.question), plainText(rendered.answer))
    : null;
  session.quiz = classified && classified.type !== "none" ? classified : null;
  session.quizInputs = session.quiz ? session.quiz.blanks.map(() => "") : [];
  session.quizJudge = null;
  session.quizNote = "";
  session.audioName = session.kind === "review"
    ? rendered.questionAudio[0] ?? null
    : rendered.questionAudio[0] ?? rendered.answerAudio[0] ?? null;
  if (nk.getLocalSettings().autoPlayAudio && session.audioName && nk.hasMedia(session.audioName)) {
    playMedia(session.audioName);
    if (session.kind === "practice") session.plays = 1;
  }
}

async function prepareChain() {
  try {
    const today = await nk.getTodayPlan();
    const next = nextTaskOf(today.tasks.filter((task) => task.target > 0));
    state.session.chain = next ? { task: next, label: `接着${taskLine(next)}` } : null;
  } catch (error) {
    state.session.chain = null;
  }
  // 计划是保底，不是上限: one more stack is always one click away.
  try {
    const more = nk.getContinueOptions();
    state.session.more = null;
    if (state.session.browse && more.totalCards > 0) {
      state.session.more = { label: "再翻一叠", start: () => startReview({ browse: true }) };
    } else if (!state.session.browse && more.moreCount > 0) {
      state.session.more = { label: `再学 ${more.moreCount} 张新卡`, start: () => startReview({ queue: "new", limit: more.moreCount }) };
    }
  } catch (error) {
    state.session.more = null;
  }
}

function renderCardFace(session) {
  const html = session.showAnswer ? session.rendered.answer : session.rendered.question;
  const audioMissing = Boolean(session.audioName) && !nk.hasMedia(session.audioName);
  const split = session.showAnswer ? splitFace(html) : null;
  let body = sanitizeCardHtml(html);
  if (split && split.hiddenCount) {
    body = split.items
      .map((item) => `<div class="learn-face-line ${item.fold ? "learn-fold" : ""}" ${item.hidden && !session.faceExpanded ? "hidden" : ""}>${item.html}</div>`)
      .join("") + `<button type="button" class="text-button learn-face-more" data-learn-action="toggle-face">${session.faceExpanded ? "收起 ▴" : `展开 ${split.hiddenCount} 行 ▾`}</button>`;
  }
  return `
    <section class="learn-card learn-face">${body}</section>
    ${session.audioName ? `<div class="learn-audio-row">${audioMissing
      ? `<span class="muted">这张卡的音频还没导入（数据 → 导入音频）</span>`
      : `<button class="button secondary" type="button" data-learn-action="replay">🔊 再听一遍</button>`}</div>` : ""}`;
}

function renderReview() {
  const session = state.session;
  if (session.finished) {
    return `
      <section class="learn-card learn-center">
        <div class="learn-done">${session.browse ? "翻完啦 🎉" : "这一叠完成啦 🎉"}</div>
        <p class="muted">${session.answered > 0 ? `${session.browse ? "你翻看了" : "你认真看过了"} ${session.answered} 张卡` : session.browse ? "这个范围里还没有卡片" : "现在没有要复习的卡"}</p>
        <div class="learn-button-row center">
          ${session.chain ? `<button class="button primary" type="button" data-learn-action="chain">${h(session.chain.label)}</button>` : ""}
          ${session.more ? `<button class="button secondary" type="button" data-learn-action="learn-more-again">${h(session.more.label)}</button>` : ""}
          <button class="button ${session.chain ? "secondary" : "primary"}" type="button" data-learn-action="back-today">${session.chain ? "今天到这里" : "回到今天"}</button>
        </div>
      </section>`;
  }
  const percent = Math.round((session.index / session.items.length) * 100);
  return `
    <div class="learn-session-bar">
      <button class="text-button" type="button" data-learn-action="back-today">← 回到今天</button>
      <span class="muted">${session.index + 1} / ${session.items.length}</span>
    </div>
    <div class="learn-progress"><div class="learn-progress-fill" data-percent="${percent}"></div></div>
    ${session.browse ? `<p class="muted learn-listen">翻翻卡片 · 不计分，随便看</p>` : session.aheadDays ? `<p class="muted learn-listen">提前复习 · ${session.aheadDays} 天内到期</p>` : ""}
    ${session.audioName && !session.showAnswer && nk.hasMedia(session.audioName) ? `<p class="muted learn-listen">♪ 先听一遍</p>` : ""}
    ${renderCardFace(session)}
    ${renderQuiz(session)}
    ${session.showAnswer && session.browse ? `<button class="button primary learn-start" type="button" data-learn-action="browse-next">下一张<kbd>空格</kbd></button>` : session.showAnswer ? `
      <div class="learn-ratings">
        ${[["again", "想不起来了", "1"], ["hard", "有点吃力", "2"], ["good", "记住了", "3"], ["easy", "太简单了", "4"]].map(([key, label, k]) =>
          `<button class="learn-rate ${key} ${session.suggestedRating === key ? "suggested" : ""}" type="button" data-learn-action="rate" data-rating="${key}">${label}<kbd>${k}</kbd></button>`).join("")}
      </div>` : `<button class="button primary learn-start" type="button" data-learn-action="show-answer">${session.quiz ? "提交，看答案" : "我想好了，看看答案"}<kbd>${session.quiz && session.quiz.type === "fill" ? "回车" : "空格"}</kbd></button>`}`;
}

// 题型互动: commit before the reveal (judge / fill / one-line explanation), then
// the review line shows ✓✗ where the answer could be checked.
function renderQuiz(session) {
  const quiz = session.quiz;
  if (!quiz) return "";
  if (!session.showAnswer) {
    if (quiz.type === "fill") {
      return `<section class="learn-card learn-quiz"><p class="muted">先填，再看答案</p>${quiz.blanks.map((blank, index) =>
        `<label class="learn-quiz-row"><span class="learn-quiz-label">(${h(blank.label)})</span><input class="learn-quiz-input" data-quiz-index="${index}" value="${h(session.quizInputs[index] ?? "")}" placeholder="你的答案" autocomplete="off" ${index === 0 ? "autofocus" : ""}></label>`).join("")}</section>`;
    }
    if (quiz.type === "judge") {
      return `<section class="learn-card learn-quiz"><p class="muted">先判断，再看答案</p><div class="learn-quiz-judge">
        <button type="button" class="button secondary ${session.quizJudge === true ? "active" : ""}" data-learn-action="quiz-judge" data-value="true">对</button>
        <button type="button" class="button secondary ${session.quizJudge === false ? "active" : ""}" data-learn-action="quiz-judge" data-value="false">不对</button>
      </div></section>`;
    }
    return `<section class="learn-card learn-quiz"><textarea class="learn-quiz-note" data-quiz-note rows="2" maxlength="200" placeholder="先用一句话说说你的理解（可跳过）">${h(session.quizNote)}</textarea></section>`;
  }
  const review = session.quizReview;
  if (!review) return "";
  const cls = (result) => (result === true ? "ok" : result === false ? "bad" : "");
  if (review.type === "fill") {
    return `<section class="learn-card learn-quiz-review">${review.items.map((item) =>
      `<div class="${cls(item.result)}">(${h(item.label)}) 你填：${h(item.given)}${item.result === true ? " ✓" : item.result === false ? ` ✗ · 答案：${h(item.answer)}` : item.answer ? ` · 答案：${h(item.answer)}` : ""}</div>`).join("")}</section>`;
  }
  if (review.type === "judge") {
    return `<section class="learn-card learn-quiz-review"><div class="${cls(review.result)}">你判断：${h(review.given)}${review.result === true ? " ✓" : review.result === false ? " ✗" : ""}</div></section>`;
  }
  return `<section class="learn-card learn-quiz-review"><div class="muted">你的理解：${h(review.note)}</div></section>`;
}

function gradeQuiz(session) {
  const quiz = session.quiz;
  if (!quiz) return { review: null, suggested: "" };
  if (quiz.type === "fill") {
    const results = nk.checkFill(quiz.blanks, session.quizInputs);
    const items = quiz.blanks.map((blank, index) => ({ label: blank.label, given: (session.quizInputs[index] ?? "").trim() || "（空）", answer: blank.answer, result: results[index] }));
    return { review: { type: "fill", items }, suggested: nk.suggestRating(results) ?? "" };
  }
  if (quiz.type === "judge") {
    const result = nk.checkJudge(quiz.expected, session.quizJudge);
    return { review: { type: "judge", given: session.quizJudge === null ? "（未判断）" : session.quizJudge ? "对" : "不对", result }, suggested: nk.suggestRating([result]) ?? "" };
  }
  const note = (session.quizNote ?? "").trim();
  return { review: note ? { type: "explain", note } : null, suggested: "" };
}

// 翻翻卡片: no rating, no scheduling change — just the next card.
async function browseNext() {
  const session = state.session;
  if (!session?.browse || session.answering) return;
  session.answering = true;
  try {
    session.answered += 1;
    const next = session.index + 1;
    if (next >= session.items.length) {
      session.finished = true;
      stopMedia();
      await prepareChain();
    } else {
      session.index = next;
      await loadCurrentCard();
    }
    render();
  } finally {
    session.answering = false;
  }
}

async function rate(rating) {
  const session = state.session;
  if (!session || session.answering || !session.showAnswer || session.browse) return;
  session.answering = true;
  try {
    const { cardId } = session.items[session.index];
    await nk.answerReview(cardId, rating, { replayCount: session.replays });
    session.answered += 1;
    const next = session.index + 1;
    if (next >= session.items.length) {
      session.finished = true;
      stopMedia();
      await prepareChain();
    } else {
      session.index = next;
      await loadCurrentCard();
    }
    render();
  } catch (error) {
    state.showToast(error.message);
  } finally {
    session.answering = false;
  }
}

// ---- practice session (shadow / drill) ----

function careLineFor(reasons = []) {
  if (!reasons.length) return "这张卡最近有点吃力，多见一次";
  return `最近 ${reasons.join("、")}，今天再照顾一下`;
}

async function startPractice({ mode, minutes }) {
  nk.noteScreen(mode);
  const plan = nk.currentPlan();
  const items = await nk.getPracticeQueue(mode, mode === "shadow" ? 20 : undefined);
  state.session = {
    kind: "practice",
    mode,
    items,
    index: 0,
    doneCount: 0,
    sessionMs: 0,
    minutesTarget: minutes ?? plan.shadowMinutesPerDay,
    plays: 0,
    showAnswer: mode === "shadow",
    rendered: null,
    audioName: null,
    finished: items.length === 0,
    chain: null,
    answering: false,
  };
  if (state.session.finished) await prepareChain();
  else await loadCurrentCard();
  render();
}

function renderPractice() {
  const session = state.session;
  const minutesDone = Math.floor(session.sessionMs / 60000);
  if (session.finished) {
    return `
      <section class="learn-card learn-center">
        <div class="learn-done">${session.mode === "shadow" ? "跟读完成啦 🎉" : "照顾好啦 🌱"}</div>
        <p class="muted">${session.mode === "shadow" && session.doneCount > 0 ? `你陪它们读了 ${minutesDone} 分钟`
          : session.mode === "drill" && session.doneCount > 0 ? `你照顾了 ${session.doneCount} 张薄弱卡，明天会更轻松一点` : "现在没有要练的卡"}</p>
        <div class="learn-button-row center">
          ${session.chain ? `<button class="button primary" type="button" data-learn-action="chain">${h(session.chain.label)}</button>` : ""}
          <button class="button ${session.chain ? "secondary" : "primary"}" type="button" data-learn-action="back-today">${session.chain ? "今天到这里" : "回到今天"}</button>
        </div>
      </section>`;
  }
  const item = session.items[session.index];
  return `
    <div class="learn-session-bar">
      <button class="text-button" type="button" data-learn-action="back-today">← 回到今天</button>
      <span class="muted">${session.mode === "shadow" ? `已经陪你练了 ${minutesDone} / ${session.minutesTarget} 分钟` : `${session.index + 1} / ${session.items.length}`}</span>
    </div>
    <p class="muted learn-listen">${session.mode === "shadow" ? "跟着读一遍就好" : h(careLineFor(item.reasons))}</p>
    ${renderCardFace(session)}
    ${session.mode === "drill" && !session.showAnswer
      ? `<button class="button primary learn-start" type="button" data-learn-action="show-answer">我想好了，看看答案<kbd>空格</kbd></button>`
      : session.mode === "shadow"
        ? `<div class="learn-ratings two">
            <button class="learn-rate good" type="button" data-learn-action="self-rate" data-rating="good">我跟上了<kbd>3</kbd></button>
            <button class="learn-rate hard" type="button" data-learn-action="self-rate" data-rating="hard">想再练一次<kbd>2</kbd></button>
          </div>`
        : `<div class="learn-ratings two">
            <button class="learn-rate good" type="button" data-learn-action="self-rate" data-rating="good">记起来了<kbd>3</kbd></button>
            <button class="learn-rate hard" type="button" data-learn-action="self-rate" data-rating="hard">还需要多见几次<kbd>2</kbd></button>
          </div>`}`;
}

async function selfRate(rating) {
  const session = state.session;
  if (!session || session.answering) return;
  session.answering = true;
  try {
    const item = session.items[session.index];
    const durationMs = Date.now() - session.startedAt;
    await nk.recordPractice(item.cardId, session.mode, rating, { playCount: session.plays, durationMs });
    session.sessionMs += durationMs;
    session.doneCount += 1;
    const next = session.index + 1;
    const timeUp = session.mode === "shadow" && session.sessionMs >= session.minutesTarget * 60000;
    if (next >= session.items.length || timeUp) {
      session.finished = true;
      stopMedia();
      await prepareChain();
    } else {
      session.index = next;
      session.plays = 0;
      await loadCurrentCard();
    }
    render();
  } catch (error) {
    state.showToast(error.message);
  } finally {
    session.answering = false;
  }
}

// ---- actions ----

async function onClick(event) {
  const target = event.target.closest("[data-learn-action]");
  if (!target || state.busy) return;
  const action = target.dataset.learnAction;
  try {
    if (action === "reload-memory") await reloadMemory();
    else if (action === "select-scope") {
      nk.selectDeck(target.dataset.id === "__all__" ? null : target.dataset.id);
      await render();
      state.showToast(`范围：${nk.getDeckLibrary().activeName}`);
    } else if (action === "start-next" || action === "start-task") {
      const today = await nk.getTodayPlan();
      const tasks = today.tasks.filter((task) => task.target > 0);
      const task = action === "start-task" ? tasks.find((item) => item.key === target.dataset.key) : nextTaskOf(tasks);
      if (task) await startTask(task);
    } else if (action === "encore") await startPractice({ mode: "shadow", minutes: 1 });
    else if (action === "learn-more") {
      const more = nk.getContinueOptions();
      if (more.moreCount > 0) await startReview({ queue: "new", limit: more.moreCount });
    } else if (action === "review-ahead") await startReview({ queue: "due", aheadDays: nk.getContinueOptions().aheadDays });
    else if (action === "browse") await startReview({ browse: true });
    else if (action === "browse-next") await browseNext();
    else if (action === "learn-more-again") await state.session.more?.start();
    else if (action === "show-answer") showAnswer();
    else if (action === "toggle-face") {
      state.session.faceExpanded = !state.session.faceExpanded;
      render();
    } else if (action === "quiz-judge") {
      state.session.quizJudge = target.dataset.value === "true";
      render();
    }
    else if (action === "replay") replay();
    else if (action === "rate") await rate(target.dataset.rating);
    else if (action === "self-rate") await selfRate(target.dataset.rating);
    else if (action === "chain") await startTask(state.session.chain.task);
    else if (action === "back-today") showTab("today");
    else if (action === "delete-deck") await deleteDeck(target.dataset);
    else if (action === "commit-draft") {
      const result = await nk.commitDraft(target.dataset.id);
      if (result) state.showToast("已入库，进入复习队列");
      await render();
    } else if (action === "discard-draft") {
      await nk.discardDraft(target.dataset.id);
      await render();
    } else if (action === "import-pack") await importPack();
    else if (action === "import-notes") await importNotes();
    else if (action === "import-audio") await importAudio();
    else if (action === "export-pack") await exportPack(target.dataset.audio === "1");
    else if (action === "export-json") await exportJson();
    else if (action === "import-json") await importJson();
  } catch (error) {
    state.showToast(error.message);
  }
}

function showAnswer() {
  const session = state.session;
  if (!session || session.showAnswer) return;
  const graded = gradeQuiz(session);
  session.quizReview = graded.review;
  session.suggestedRating = graded.suggested;
  session.faceExpanded = false;
  session.showAnswer = true;
  if (session.kind === "review") {
    const extra = session.rendered.answerAudio.find((name) => !session.rendered.questionAudio.includes(name));
    if (extra) {
      session.audioName = extra;
      if (nk.getLocalSettings().autoPlayAudio) playMedia(extra);
    }
  }
  render();
}

function replay() {
  const session = state.session;
  if (!session?.audioName) return;
  if (playMedia(session.audioName)) {
    if (session.kind === "review") session.replays += 1;
    else session.plays += 1;
  }
}

function onKeydown(event) {
  const session = state.session;
  if (!session || session.finished || !state.root || state.root.hidden) return;
  if (event.target.matches("[data-quiz-index]") && event.key === "Enter" && !session.showAnswer) {
    event.preventDefault();
    showAnswer();
    return;
  }
  if (event.target.matches("input, textarea, select")) return;
  if (event.key === " " && !session.showAnswer) {
    event.preventDefault();
    showAnswer();
  } else if (event.key === " " && session.browse) {
    event.preventDefault();
    browseNext();
  } else if (session.kind === "review" && session.showAnswer && ["1", "2", "3", "4"].includes(event.key)) {
    rate(["again", "hard", "good", "easy"][Number(event.key) - 1]);
  } else if (session.kind === "practice" && session.showAnswer && ["2", "3"].includes(event.key)) {
    selfRate(event.key === "3" ? "good" : "hard");
  } else if (event.key.toLowerCase() === "r") {
    replay();
  }
}

async function onSubmit(event) {
  const form = event.target.closest("[data-learn-form]");
  if (!form) return;
  event.preventDefault();
  const data = new FormData(form);
  try {
    if (form.dataset.learnForm === "add-note") {
      const tags = String(data.get("tags") ?? "").split(/\s+/).map((t) => t.trim()).filter(Boolean);
      const result = await nk.addNote({ front: String(data.get("front")).trim(), back: String(data.get("back")).trim(), tags });
      if (result) {
        form.reset();
        state.showToast("已保存，进入新学队列");
      }
    } else if (form.dataset.learnForm === "propose") {
      const text = String(data.get("text") ?? "").trim();
      if (!text) return;
      const drafts = await nk.proposeDrafts(text);
      state.showToast(`生成了 ${drafts.length} 条草稿`);
      await render();
    } else if (form.dataset.learnForm === "new-per-day") {
      const value = Number(data.get("newPerDay"));
      if (!Number.isInteger(value) || value < 1 || value > 500) throw new Error("请输入 1–500 的整数");
      const result = await nk.updateNewPerDay(value);
      if (result) state.showToast(`每天新学 ${value} 张`);
      await render();
    } else if (form.dataset.learnForm === "plan") {
      const patch = { planId: nk.currentPlan().id };
      for (const key of ["newPerDay", "shadowMinutesPerDay", "weakPerDay"]) {
        const value = Number(data.get(key));
        if (!Number.isInteger(value) || value <= 0) throw new Error("计划数值必须是正整数");
        patch[key] = value;
      }
      const result = await nk.updatePlan(patch);
      if (result) state.showToast("计划已保存");
      await render();
    }
  } catch (error) {
    state.showToast(error.message);
  }
}

function onChange(event) {
  const setting = event.target.closest("[data-learn-setting]");
  if (setting) {
    nk.saveLocalSettings({ [setting.dataset.learnSetting]: setting.checked });
    state.showToast(setting.checked ? "复习时会自动播放音频" : "已关闭自动播放");
  }
}

async function reloadMemory() {
  state.conflict = false;
  state.session = null;
  renderLoading("正在重新载入...");
  await nk.bootstrap();
  render();
}

async function deleteDeck({ id, name, count }) {
  const ok = await askConfirm({
    title: `删除牌组「${name}」？`,
    body: `会一起删除它的 ${count} 张卡片和全部学习记录，无法撤销。`,
    confirmLabel: "删除",
    danger: true,
  });
  if (!ok) return;
  const result = await nk.deleteDeck(id);
  if (result) {
    state.showToast(`已删除「${result.deckName}」和 ${result.deletedCardCount} 张卡`);
    await render();
  }
}

async function importPack() {
  const file = await pickFile({ accept: ".zip,application/zip" });
  if (!file) return;
  state.busy = true;
  try {
    const pack = await nk.openPack(file);
    const { groups } = nk.packGroups(pack);
    const lines = groups.map((group) => `${group.name}：${group.notes.length} 张`);
    const progress = pack.progress ? `\n带学习进度：${pack.progress.matchedCards} 张卡（导出于 ${new Date(pack.progress.exportedAt).toLocaleDateString("zh-CN")}）` : "";
    const audio = pack.plan.audioEntries.length ? `\n音频：${pack.plan.audioEntries.length} 个文件` : "";
    const ok = await askConfirm({
      title: `导入「${file.name}」？`,
      body: `${lines.join("\n")}${progress}${audio}\n\n已学过的卡不会被覆盖。`,
      confirmLabel: "导入",
    });
    if (!ok) return;
    const result = await nk.commitPack(pack);
    if (!result) return;
    const { noteResult, audioResult } = result;
    state.showToast(`导入完成：新增 ${noteResult.addedCount} · 更新 ${noteResult.updatedCount ?? 0} · 音频 ${audioResult.imported.length}${audioResult.skipped.length ? ` · 跳过 ${audioResult.skipped.length}` : ""}`);
    showTab("today");
  } finally {
    state.busy = false;
  }
}

async function importNotes() {
  const file = await pickFile({ accept: ".tsv,.csv,.txt,text/plain,text/tab-separated-values,text/csv" });
  if (!file) return;
  const parsed = nk.parseNotesFile(await file.text(), { fileName: file.name });
  const deck = nk.learningDeck();
  const ok = await askConfirm({
    title: `导入 ${parsed.notes.length} 张卡到「${deck.name}」？`,
    body: parsed.skipped?.length ? `有 ${parsed.skipped.length} 行被跳过（空行或格式不完整）。` : "",
    confirmLabel: "导入",
  });
  if (!ok) return;
  const result = await nk.importNotes(deck.id, parsed.notes.map(({ deckName: _d, ...row }) => row));
  if (result) {
    state.showToast(`导入完成：新增 ${result.addedCount} · 更新 ${result.updatedCount ?? 0} · 未变 ${result.unchangedCount ?? 0}`);
    await render();
  }
}

async function importAudio() {
  const files = await pickFile({ accept: ".mp3,.m4a,audio/mpeg,audio/mp4", multiple: true });
  if (!files.length) return;
  state.busy = true;
  try {
    const result = await nk.importAudioFiles(files);
    state.showToast(`音频：新增 ${result.imported} · 覆盖 ${result.overwritten}${result.rejected.length ? ` · 文件名不合规 ${result.rejected.length}` : ""}`);
    await render();
  } finally {
    state.busy = false;
  }
}

async function exportPack(includeAudio) {
  state.busy = true;
  try {
    const result = await nk.exportPack({ includeAudio });
    if (!result) return;
    downloadBlob(result.blob, result.fileName);
    state.showToast(`已导出 ${result.noteCount} 张卡 · ${result.progressCardCount} 张带进度${result.audioIncluded ? ` · 音频 ${result.audioIncluded} 个` : ""} · ${formatBytes(result.bytes)}`);
  } finally {
    state.busy = false;
  }
}

async function exportJson() {
  const result = await nk.exportAll();
  if (!result) return;
  downloadBlob(result.blob, result.fileName);
  state.showToast("记忆库 JSON 已下载");
}

async function importJson() {
  const file = await pickFile({ accept: ".json,application/json" });
  if (!file) return;
  const raw = await file.text();
  const check = nk.sanityCheckSnapshot(raw);
  if (!check.ok) throw new Error(`导入校验失败：${check.reason}`);
  const first = await askConfirm({
    title: "用这个 JSON 覆盖整个记忆库？",
    body: `文件包含 ${check.data.notes.length} 条笔记、${check.data.cards.length} 张卡。\n${nk.storageKind() === "browser" ? "这个浏览器里的全部卡片和学习记录会被替换，且没有自动备份——建议先导出一份。" : "当前账户里的全部卡片和学习记录会被替换（服务器会保留上一份作为备份）。"}`,
    confirmLabel: "继续",
    danger: true,
  });
  if (!first) return;
  const second = await askConfirm({ title: "再确认一次", body: "这一步无法在页面内撤销。", confirmLabel: "确定覆盖", danger: true });
  if (!second) return;
  state.busy = true;
  try {
    await nk.importSnapshot(raw);
    state.showToast("记忆库已恢复");
    showTab("today");
  } finally {
    state.busy = false;
  }
}
