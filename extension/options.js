/* global browser */

async function refreshStatus() {
  const info = await browser.wbBridge.getServerInfo();
  const statusEl = document.getElementById("status");
  if (info && info.running) {
    statusEl.className = "status ok";
    statusEl.textContent = "Bridge running.";
    document.getElementById("port").textContent = info.port ?? "—";
    document.getElementById("conn-file").textContent = info.connectionFile ?? "—";
    document.getElementById("build").textContent = info.buildVersion
      ? `${info.buildVersion} (${info.buildDate || "?"})`
      : "(unknown)";
  } else {
    statusEl.className = "status deny";
    statusEl.textContent = "Bridge is not running. Restart Thunderbird.";
  }
}

function renderAccounts(accounts) {
  const root = document.getElementById("accounts");
  root.innerHTML = "";
  if (!accounts.length) {
    root.textContent = "No mail accounts configured in Thunderbird.";
    return;
  }
  for (const a of accounts) {
    const row = document.createElement("div");
    row.className = "row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.id = a.id;
    cb.checked = !!a.allowed;
    const label = document.createElement("label");
    label.appendChild(cb);
    const text = document.createElement("span");
    text.textContent = ` ${a.name}`;
    label.appendChild(text);
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = ` (${a.type}, ${a.id})`;
    row.appendChild(label);
    row.appendChild(meta);
    root.appendChild(row);
  }
}

async function refreshAccounts() {
  const cfg = await browser.wbBridge.getAccountAccessConfig();
  renderAccounts(cfg.accounts || []);
}

async function save() {
  const allowed = Array.from(document.querySelectorAll("input[type=checkbox]"))
    .filter(cb => cb.checked)
    .map(cb => cb.dataset.id);
  const result = await browser.wbBridge.setAccountAccess(allowed);
  const msg = document.getElementById("save-msg");
  if (result && result.success) {
    msg.textContent = allowed.length
      ? `Saved. ${allowed.length} account(s) allowed.`
      : "Saved. No accounts allowed (default-deny).";
  } else {
    msg.textContent = `Error: ${result?.error || "unknown"}`;
  }
}

async function clearAll() {
  await browser.wbBridge.setAccountAccess([]);
  await refreshAccounts();
  document.getElementById("save-msg").textContent =
    "Cleared. Bridge is now denying all account access.";
}

document.addEventListener("DOMContentLoaded", () => {
  refreshStatus();
  refreshAccounts();
  document.getElementById("save").addEventListener("click", save);
  document.getElementById("clear").addEventListener("click", clearAll);
});
