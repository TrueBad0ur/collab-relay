/* Session-spend overlay for the guest client, served by the relay.
 * It asks the hub (same origin, /hub/) for the session cost by the stable room id;
 * the hub requires the owner's SSO session, so guests without hub auth see nothing. */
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
  style.textContent = "@media (max-width:640px){#hub-cost-chip.hub-cost-float{position:fixed;top:calc(env(safe-area-inset-top,0px) + 58px);right:12px;z-index:40;pointer-events:none;background:var(--bg-raised);font-variant-numeric:tabular-nums}}#hub-cost-chip{font-variant-numeric:tabular-nums}";
  document.head.append(style);

  let text = "";

  function ensureChip() {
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

  function formatCost(value) {
    if (!(value >= 0) || !Number.isFinite(value)) return "";
    if (value >= 0.01) return "$" + value.toFixed(2);
    if (value > 0) return "$" + value.toFixed(4);
    return "$0.00";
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
      ensureChip();
    } catch {
      // not logged into the hub, hub down, or page opened outside /hub deployment
    }
  }

  setInterval(ensureChip, 1000);
  setInterval(refresh, 5000);
  refresh();
})();
