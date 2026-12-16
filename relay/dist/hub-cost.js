/* Session-spend + alias overlay for the guest client, served by the relay.
 * It asks the hub (same origin, /hub/) for the session cost and hub alias by the
 * stable room id; the hub requires the owner's SSO session, so guests without
 * hub auth see only the native OMP UI. */
(() => {
  const ROOM_RE = /^[A-Za-z0-9_-]{10,64}$/;

  function parseRoom() {
    const candidates = [];
    let hash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
    if (hash) {
      try {
        hash = decodeURIComponent(hash);
      } catch {}
      candidates.push(hash);
    }
    candidates.push(location.pathname);
    for (let candidate of candidates) {
      if (/^https?:\/\//i.test(candidate)) {
        try {
          candidate = new URL(candidate).pathname;
        } catch {
          continue;
        }
      }
      const withPath = /(?:^|\/)r\/([A-Za-z0-9_-]{10,64})(?:[.#/]|$)/.exec(candidate);
      if (withPath) return withPath[1];
      const bare = /^([A-Za-z0-9_-]{10,64})(?:[.#/]|$)/.exec(candidate);
      if (bare) return bare[1];
    }
    return null;
  }

  const room = parseRoom();
  if (!room || !ROOM_RE.test(room)) return;

  const style = document.createElement("style");
  style.textContent =
    "@media (max-width:640px){#hub-cost-chip.hub-cost-float{position:fixed;top:calc(env(safe-area-inset-top,0px) + 58px);right:12px;z-index:40;pointer-events:none;background:var(--bg-raised);font-variant-numeric:tabular-nums}}" +
    "#hub-cost-chip{font-variant-numeric:tabular-nums}" +
    "#hub-title-edit{display:inline-flex;align-items:center;justify-content:center;flex:none;width:22px;height:22px;padding:0;border:1px solid var(--border);border-radius:999px;background:var(--bg-raised);color:var(--fg-muted);font:12px/1 var(--font-mono);cursor:pointer;box-shadow:none}" +
    "#hub-title-edit:hover{color:var(--fg);border-color:var(--fg-muted)}" +
    "@media (max-width:640px){#hub-title-edit{width:20px;height:20px;font-size:11px}}";
  document.head.append(style);

  let text = "";
  let alias = null;
  let hubOk = false;
  let originalTitle = null;
  let originalDocumentTitle = null;
  let aliasApplied = false;

  function formatCost(value) {
    if (!(value >= 0) || !Number.isFinite(value)) return "";
    if (value >= 0.01) return "$" + value.toFixed(2);
    if (value > 0) return "$" + value.toFixed(4);
    return "$0.00";
  }

  function ensureCostChip() {
    if (!text) return;
    const mobile = window.matchMedia("(max-width: 640px)").matches;
    const right = document.querySelector(".sh-header-right");
    const parent = mobile ? document.body : right;
    if (!parent) return;
    let chip = document.getElementById("hub-cost-chip");
    const wantedClass = mobile ? "sh-chip hub-cost-float" : "sh-chip";
    if (!chip || chip.parentElement !== parent || chip.className !== wantedClass) {
      if (chip) chip.remove();
      chip = document.createElement("span");
      chip.id = "hub-cost-chip";
      chip.className = wantedClass;
      chip.title = "Session spend (USD)";
      parent.append(chip);
    }
    chip.textContent = text;
    chip.setAttribute("aria-label", "Session spend: " + text + " USD");
  }

  async function renameFromChat() {
    const titleNode = document.querySelector(".sh-title");
    const current = alias || titleNode?.textContent || "";
    let next;
    try {
      next = window.prompt("Название сессии (пусто — вернуть название OMP)", current);
    } catch {
      return;
    }
    if (next === null) return;
    next = next.trim();
    try {
      const response = await fetch("/hub/api/alias-room", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ room, alias: next }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        window.alert("Не удалось переименовать: " + (data.message || data.error || response.status));
        return;
      }
      alias = typeof data.alias === "string" && data.alias.trim() ? data.alias.trim() : null;
      ensureHeader();
    } catch {
      window.alert("Не удалось переименовать: hub недоступен");
    }
  }

  function ensureEditButton(titleNode) {
    let button = document.getElementById("hub-title-edit");
    if (!button) {
      button = document.createElement("button");
      button.id = "hub-title-edit";
      button.type = "button";
      button.textContent = "✎";
      button.title = "Переименовать сессию";
      button.setAttribute("aria-label", "Переименовать сессию");
      button.addEventListener("click", renameFromChat);
    }
    if (button.previousElementSibling !== titleNode) {
      titleNode.insertAdjacentElement("afterend", button);
    }
  }

  function ensureHeader() {
    ensureCostChip();
    if (!hubOk) return;
    const titleNode = document.querySelector(".sh-title");
    if (!titleNode) return;
    if (alias) {
      if (originalTitle === null) {
        originalTitle = titleNode.textContent || "";
        originalDocumentTitle = document.title;
      }
      if (titleNode.textContent !== alias) titleNode.textContent = alias;
      titleNode.title = alias;
      aliasApplied = true;
      document.title = alias + " · omp collab";
    } else if (aliasApplied) {
      if (originalTitle !== null) {
        titleNode.textContent = originalTitle;
        titleNode.title = originalTitle;
      }
      if (originalDocumentTitle !== null) document.title = originalDocumentTitle;
      aliasApplied = false;
    }
    ensureEditButton(titleNode);
  }

  async function refresh() {
    try {
      const response = await fetch("/hub/api/cost?room=" + encodeURIComponent(room), {
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!response.ok) return;
      const data = await response.json();
      if (typeof data.cost !== "number" || !Number.isFinite(data.cost)) return;
      text = formatCost(data.cost);
      alias = typeof data.alias === "string" && data.alias.trim() ? data.alias.trim() : null;
      hubOk = true;
      ensureHeader();
    } catch {
      // not logged into the hub, hub down, or page opened outside /hub deployment
    }
  }

  setInterval(ensureHeader, 1000);
  setInterval(refresh, 5000);
  refresh();
})();
