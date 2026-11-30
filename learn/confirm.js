// The confirmation surface of the web learning client. This is the ONLY module
// allowed to call core.approveConfirmation — everything else goes through
// learn/nk.js, which delegates here (same rule as the mini program).
//
// The dialog is a native <dialog>; a click on "确认" mints the single-use token.

function approve(core, actor, confirmationId) {
  return core.approveConfirmation({ confirmationId, actor });
}

function summarizeConsentFields(descriptor, input) {
  const fields = descriptor.confirmationFields ?? [];
  const lines = fields
    .filter((field) => input[field] !== undefined)
    .map((field) => {
      const value = input[field];
      const text = Array.isArray(value) ? `${value.length} 项` : String(value).slice(0, 60);
      return `${field}: ${text}`;
    });
  return lines.length ? lines.join("\n") : "（无参数）";
}

let dialogElement = null;

function dialog() {
  if (dialogElement) return dialogElement;
  const element = document.createElement("dialog");
  element.className = "learn-dialog";
  element.innerHTML = `
    <form method="dialog" class="learn-dialog-form">
      <h2 data-role="title"></h2>
      <pre data-role="body"></pre>
      <div class="learn-dialog-actions">
        <button type="button" class="button secondary" value="cancel" data-role="cancel">取消</button>
        <button type="submit" class="button primary" value="confirm" data-role="confirm">确认</button>
      </div>
    </form>`;
  document.body.append(element);
  dialogElement = element;
  return element;
}

// Generic yes/no dialog. Resolves true on confirm, false on cancel/escape.
export function askConfirm({ title, body = "", confirmLabel = "确认", danger = false }) {
  const element = dialog();
  element.querySelector('[data-role="title"]').textContent = title;
  element.querySelector('[data-role="body"]').textContent = body;
  const confirmButton = element.querySelector('[data-role="confirm"]');
  confirmButton.textContent = confirmLabel;
  confirmButton.classList.toggle("danger", danger);
  confirmButton.classList.toggle("primary", !danger);
  return new Promise((resolve) => {
    const finish = (value) => {
      element.removeEventListener("close", onClose);
      element.querySelector('[data-role="cancel"]').removeEventListener("click", onCancel);
      resolve(value);
    };
    const onClose = () => finish(element.returnValue === "confirm");
    const onCancel = () => element.close("cancel");
    element.addEventListener("close", onClose);
    element.querySelector('[data-role="cancel"]').addEventListener("click", onCancel);
    element.returnValue = "";
    element.showModal();
  });
}

// Modal confirmation for durable writes / data egress. Resolves the token on
// approval, null on cancel; rejects if the core refuses the approval.
export async function confirmWithDialog(core, actor, descriptor, input, confirmationId) {
  const ok = await askConfirm({
    title: `确认：${descriptor.title}`,
    body: `风险等级：${descriptor.riskLevel}\n${summarizeConsentFields(descriptor, input)}`,
  });
  if (!ok) {
    return null; // pending confirmation expires via TTL
  }
  return approve(core, actor, confirmationId).token;
}

// Ruling (2026-07-05): for review.answer / practice.record the rating click is
// the confirmation surface — no second dialog, full token protocol.
export function confirmWithGesture(core, actor, confirmationId) {
  return approve(core, actor, confirmationId).token;
}
