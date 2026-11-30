// Static (pages.dev) entry: the Studio's learning mode on browser-local
// storage. No login, no server — see docs/22-static-web.md.
import { enterLearn, initLearn, showTab } from "./learn/learn.js";
import { createLocalMemoryApi } from "./learn/memory-local.js";

const $ = (id) => document.getElementById(id);
const sidebar = $("project-sidebar");
const scrim = $("sidebar-scrim");
const mobile = window.matchMedia("(max-width: 900px)");
let toastTimer = null;

function showToast(message) {
  clearTimeout(toastTimer);
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 2800);
}

function toggleSidebar(open) {
  const visible = mobile.matches && open;
  sidebar.classList.toggle("open", visible);
  sidebar.toggleAttribute("inert", mobile.matches && !visible);
  if (mobile.matches && !visible) sidebar.setAttribute("aria-hidden", "true");
  else sidebar.removeAttribute("aria-hidden");
  scrim.hidden = !visible;
}

document.addEventListener("click", (event) => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "open-sidebar") toggleSidebar(true);
  if (action === "close-sidebar") toggleSidebar(false);
  if (event.target.closest("[data-learn-tab]")) toggleSidebar(false);
});
mobile.addEventListener("change", () => toggleSidebar(false));

async function main() {
  toggleSidebar(false);
  if (!("indexedDB" in window)) {
    $("learn-view").innerHTML = '<div class="learn-empty"><strong>这个浏览器不能保存数据</strong><p>请关闭无痕/隐私模式，或换用 Chrome、Safari、Edge。</p></div>';
    return;
  }
  // Ask the browser not to evict the memory under storage pressure.
  const persisted = await navigator.storage?.persist?.().catch(() => false);
  if (!persisted) $("storage-note").textContent = "数据只存在这里 · 记得定期导出备份";
  initLearn({ root: $("learn-view"), nav: $("learn-nav"), showToast });
  await enterLearn({ memoryApi: createLocalMemoryApi() });
  const tab = location.hash.slice(1);
  if (["today", "decks", "inbox", "add", "data"].includes(tab)) showTab(tab);
}

main();
