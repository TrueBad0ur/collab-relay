/* Session-spend + alias + upload overlay for the guest client, served by the relay.
 * It asks the hub (same origin, /hub/) for the session cost and hub alias by the
 * stable room id; the hub requires the owner's SSO session, so guests without
 * hub auth see only the native OMP UI. Images are sent through OMP's native
 * collab prompt.images field; other files are uploaded to the session's ./files. */
(() => {
  const ROOM_RE = /^[A-Za-z0-9_-]{10,64}$/;
  const IMAGE_TYPES = /^image\/(png|jpeg|webp|gif)$/i;
  const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
  const MAX_IMAGE_TOTAL_BYTES = 6 * 1024 * 1024;
  const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
  const OV = {
    en: {
      renamePrompt: "Session name (empty restores OMP name)",
      renameFailed: "Failed to rename: ",
      renameFailedHub: "Failed to rename: hub unavailable",
      renameTitle: "Rename session",
      costTitle: "Session spend (USD)",
      costAria: "Session spend: {text} USD",
      imagesCount: "Images: {n}",
      remove: "Remove",
      removeAria: "Remove {name}",
      send: "Send",
      sendTitle: "Send images with the text from the input",
      notReady: "Session is not ready yet",
      defaultImagePrompt: "Look at the image",
      unsupportedFormat: "unsupported format (png/jpeg/webp/gif)",
      imageTooLarge: "file is larger than 4 MB",
      readFailed: "failed to read the image",
      totalTooLarge: "total image size is larger than 6 MB",
      addImageFailed: "Could not add {name}: {msg}",
      uploading: "Uploading files...",
      fileTooLarge: "File {name} is larger than 25 MB",
      uploadFailed: "Could not upload {name}: {msg}",
      uploadedFile: "Uploaded file {path}",
      uploadedOne: "File uploaded to ./files/",
      uploadedMany: "Files uploaded to ./files/",
      attachImageTitle: "Attach image (native)",
      uploadFileTitle: "Upload file to ./files/",
    },
    ru: {
      renamePrompt: "Название сессии (пусто — вернуть название OMP)",
      renameFailed: "Не удалось переименовать: ",
      renameFailedHub: "Не удалось переименовать: hub недоступен",
      renameTitle: "Переименовать сессию",
      costTitle: "Трата сессии (USD)",
      costAria: "Трата сессии: {text} USD",
      imagesCount: "Изображения: {n}",
      remove: "Убрать",
      removeAria: "Убрать {name}",
      send: "Отправить",
      sendTitle: "Отправить изображения с текстом из поля",
      notReady: "Сессия ещё не готова",
      defaultImagePrompt: "Посмотри изображение",
      unsupportedFormat: "неподдерживаемый формат (png/jpeg/webp/gif)",
      imageTooLarge: "файл больше 4 MB",
      readFailed: "не удалось прочитать изображение",
      totalTooLarge: "суммарный размер изображений больше 6 MB",
      addImageFailed: "Не удалось добавить {name}: {msg}",
      uploading: "Загружаю файлы...",
      fileTooLarge: "Файл {name} больше 25 MB",
      uploadFailed: "Не удалось загрузить {name}: {msg}",
      uploadedFile: "Загрузил файл {path}",
      uploadedOne: "Файл загружен в ./files/",
      uploadedMany: "Файлы загружены в ./files/",
      attachImageTitle: "Прикрепить изображение (нативно)",
      uploadFileTitle: "Загрузить файл в ./files/",
    },
  };
  let ovLang = "en";
  try {
    ovLang = localStorage.getItem("hub-lang") === "ru" ? "ru" : "en";
  } catch {}
  function ot(key, vars = {}) {
    let value = (OV[ovLang] && OV[ovLang][key]) ?? OV.en[key] ?? key;
    for (const [name, replacement] of Object.entries(vars)) {
      value = value.split("{" + name + "}").join(String(replacement));
    }
    return value;
  }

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
    "@media (max-width:640px){#hub-title-edit{width:20px;height:20px;font-size:11px}}" +
    "#hub-image-btn,#hub-file-btn{padding:0 7px;font-size:15px;line-height:1;min-width:0;display:inline-flex;align-items:center;justify-content:center}" +
    "#hub-image-btn svg,#hub-file-btn svg{width:16px;height:16px;display:block}" +
    "#hub-attach-bar{position:fixed;left:50%;transform:translateX(-50%);bottom:88px;z-index:65;max-width:min(560px,calc(100vw - 20px));display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 8px;border:1px solid var(--border);border-radius:10px;background:var(--bg-raised);color:var(--fg);font:12px/1.3 var(--font-mono);box-shadow:0 4px 18px rgba(0,0,0,.25)}" +
    "#hub-attach-bar[hidden]{display:none}" +
    ".hub-attach-chip{display:inline-flex;align-items:center;gap:4px;max-width:220px;padding:2px 6px;border:1px solid var(--border);border-radius:999px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".hub-attach-chip button{border:0;background:none;color:var(--fg-muted);cursor:pointer;padding:0 2px;font:inherit}" +
    "#hub-upload-status{position:fixed;left:50%;transform:translateX(-50%);bottom:132px;z-index:66;max-width:min(560px,calc(100vw - 20px));padding:6px 10px;border:1px solid var(--border);border-radius:9px;background:var(--bg-raised);color:var(--fg);font:12px/1.3 var(--font-mono);box-shadow:0 4px 18px rgba(0,0,0,.25)}" +
    "#hub-upload-status[hidden]{display:none}" +
    "#hub-upload-status.error{color:var(--danger, #ff6b6b);border-color:var(--danger, #ff6b6b)}";
  document.head.append(style);

  let text = "";
  let alias = null;
  let hubOk = false;
  let originalTitle = null;
  let originalDocumentTitle = null;
  let aliasApplied = false;
  let pendingImages = [];
  let uploadStatusTimer = null;
  const patchedClients = new WeakSet();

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
      chip.title = ot("costTitle");
      parent.append(chip);
    }
    chip.title = ot("costTitle");
    chip.textContent = text;
    chip.setAttribute("aria-label", ot("costAria", { text }));
  }

  async function renameFromChat() {
    const titleNode = document.querySelector(".sh-title");
    const current = alias || titleNode?.textContent || "";
    let next;
    try {
      next = window.prompt(ot("renamePrompt"), current);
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
        window.alert(ot("renameFailed") + (data.message || data.error || response.status));
        return;
      }
      alias = typeof data.alias === "string" && data.alias.trim() ? data.alias.trim() : null;
      ensureHeader();
    } catch {
      window.alert(ot("renameFailedHub"));
    }
  }

  function ensureEditButton(titleNode) {
    let button = document.getElementById("hub-title-edit");
    if (!button) {
      button = document.createElement("button");
      button.id = "hub-title-edit";
      button.type = "button";
      button.textContent = "✎";
      button.title = ot("renameTitle");
      button.setAttribute("aria-label", ot("renameTitle"));
      button.addEventListener("click", renameFromChat);
    }
    button.title = ot("renameTitle");
    button.setAttribute("aria-label", ot("renameTitle"));
    if (button.previousElementSibling !== titleNode) {
      titleNode.insertAdjacentElement("afterend", button);
    }
  }

  function findClient() {
    const ta = document.querySelector(".sh-composer-input");
    if (!ta) return null;
    const key = Object.keys(ta).find(
      (name) => name.startsWith("__reactFiber$") || name.startsWith("__reactInternalInstance$"),
    );
    let fiber = key ? ta[key] : null;
    for (let depth = 0; fiber && depth < 50; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (!props || typeof props !== "object") continue;
      for (const value of Object.values(props)) {
        if (
          value &&
          typeof value === "object" &&
          typeof value.sendPrompt === "function" &&
          typeof value.sendUiResponse === "function"
        ) {
          return value;
        }
      }
    }
    return null;
  }

  function hookClient() {
    const client = findClient();
    if (!client || patchedClients.has(client)) return client;
    patchedClients.add(client);
    const original = client.sendPrompt;
    client.sendPrompt = function (promptText, images, options) {
      let attach = images;
      if ((!attach || attach.length === 0) && pendingImages.length > 0) {
        attach = pendingImages.map((item) => item.block);
        pendingImages = [];
        renderAttachBar();
      }
      return original.call(this, promptText, attach, options);
    };
    return client;
  }

  function setComposerText(value) {
    const ta = document.querySelector(".sh-composer-input");
    if (!ta) return false;
    const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    if (desc && desc.set) desc.set.call(ta, value);
    else ta.value = value;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    try {
      ta.focus();
      ta.setSelectionRange(value.length, value.length);
    } catch {}
    return true;
  }

  function appendComposerLines(lines) {
    const ta = document.querySelector(".sh-composer-input");
    if (!ta) return;
    const current = ta.value || "";
    const block = lines.join("\n");
    const next = current ? (current.endsWith("\n") ? current : current + "\n") + block + "\n" : block + "\n";
    setComposerText(next);
  }

  function showUploadStatus(message, isError) {
    let el = document.getElementById("hub-upload-status");
    if (!el) {
      el = document.createElement("div");
      el.id = "hub-upload-status";
      document.body.append(el);
    }
    el.textContent = message;
    el.classList.toggle("error", !!isError);
    el.hidden = false;
    if (uploadStatusTimer) clearTimeout(uploadStatusTimer);
    uploadStatusTimer = setTimeout(() => {
      el.hidden = true;
    }, isError ? 6000 : 4000);
  }

  function renderAttachBar() {
    let bar = document.getElementById("hub-attach-bar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "hub-attach-bar";
      bar.hidden = true;
      document.body.append(bar);
    }
    bar.replaceChildren();
    if (pendingImages.length === 0) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const label = document.createElement("span");
    label.textContent = ot("imagesCount", { n: pendingImages.length });
    bar.append(label);
    pendingImages.forEach((item, index) => {
      const chip = document.createElement("span");
      chip.className = "hub-attach-chip";
      chip.title = item.name;
      const name = document.createElement("span");
      name.textContent = item.name;
      chip.append(name);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.title = ot("remove");
      remove.setAttribute("aria-label", ot("removeAria", { name: item.name }));
      remove.addEventListener("click", () => {
        pendingImages.splice(index, 1);
        renderAttachBar();
      });
      chip.append(remove);
      bar.append(chip);
    });
    const send = document.createElement("button");
    send.type = "button";
    send.className = "sh-btn";
    send.textContent = ot("send");
    send.title = ot("sendTitle");
    send.addEventListener("click", sendPendingImages);
    bar.append(send);
  }

  function sendPendingImages() {
    const client = hookClient();
    if (!client) {
      showUploadStatus(ot("notReady"), true);
      return;
    }
    if (pendingImages.length === 0) return;
    const ta = document.querySelector(".sh-composer-input");
    const current = ta && typeof ta.value === "string" ? ta.value.trim() : "";
    const images = pendingImages.map((item) => item.block);
    pendingImages = [];
    renderAttachBar();
    client.sendPrompt(current || ot("defaultImagePrompt"), images);
    if (ta) setComposerText("");
  }

  function readImage(file) {
    return new Promise((resolve, reject) => {
      if (!IMAGE_TYPES.test(file.type)) {
        reject(new Error(ot("unsupportedFormat")));
        return;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        reject(new Error(ot("imageTooLarge")));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const value = String(reader.result || "");
        const comma = value.indexOf(",");
        if (comma < 0) {
          reject(new Error(ot("readFailed")));
          return;
        }
        const data = value.slice(comma + 1);
        const mime = value.slice(5, comma).split(";")[0] || file.type || "image/png";
        resolve({ name: file.name || "image", block: { type: "image", data, mimeType: mime } });
      };
      reader.onerror = () => reject(new Error(ot("readFailed")));
      reader.readAsDataURL(file);
    });
  }

  async function onImagesPicked(event) {
    const input = event.currentTarget;
    const files = [...input.files];
    input.value = "";
    for (const file of files) {
      try {
        const item = await readImage(file);
        const total = pendingImages.reduce((sum, entry) => sum + entry.block.data.length, 0) + item.block.data.length;
        if (total > MAX_IMAGE_TOTAL_BYTES) throw new Error(ot("totalTooLarge"));
        pendingImages.push(item);
      } catch (err) {
        showUploadStatus(
          ot("addImageFailed", { name: file.name || "image", msg: err instanceof Error ? err.message : String(err) }),
          true,
        );
      }
    }
    renderAttachBar();
  }

  async function onFilesPicked(event) {
    const input = event.currentTarget;
    const files = [...input.files];
    input.value = "";
    if (files.length === 0) return;
    showUploadStatus(ot("uploading"), false);
    const uploaded = [];
    for (const file of files) {
      if (file.size > MAX_UPLOAD_BYTES) {
        showUploadStatus(ot("fileTooLarge", { name: file.name }), true);
        continue;
      }
      try {
        const response = await fetch("/hub/api/upload?room=" + encodeURIComponent(room), {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: {
            "content-type": "application/octet-stream",
            "x-file-name": encodeURIComponent(file.name),
          },
          body: file,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || data.error || String(response.status));
        if (typeof data.path !== "string") throw new Error("bad upload response");
        uploaded.push(data);
      } catch (err) {
        showUploadStatus(
          ot("uploadFailed", { name: file.name, msg: err instanceof Error ? err.message : String(err) }),
          true,
        );
      }
    }
    if (uploaded.length > 0) {
      appendComposerLines(uploaded.map((item) => ot("uploadedFile", { path: item.path })));
      showUploadStatus(uploaded.length === 1 ? ot("uploadedOne") : ot("uploadedMany"), false);
    }
  }

  function ensureUploadUi() {
    let imageInput = document.getElementById("hub-image-input");
    if (!imageInput) {
      imageInput = document.createElement("input");
      imageInput.id = "hub-image-input";
      imageInput.type = "file";
      imageInput.accept = "image/png,image/jpeg,image/webp,image/gif";
      imageInput.multiple = true;
      imageInput.style.display = "none";
      imageInput.addEventListener("change", onImagesPicked);
      document.body.append(imageInput);
    }
    let fileInput = document.getElementById("hub-file-input");
    if (!fileInput) {
      fileInput = document.createElement("input");
      fileInput.id = "hub-file-input";
      fileInput.type = "file";
      fileInput.multiple = true;
      fileInput.style.display = "none";
      fileInput.addEventListener("change", onFilesPicked);
      document.body.append(fileInput);
    }
    const actions = document.querySelector(".sh-composer-actions");
    if (!actions) return;
    const ta = document.querySelector(".sh-composer-input");
    const disabled = !ta || ta.disabled;
    const imageIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>';
    const fileIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>';
    const addButton = (id, icon, title, input) => {
      let button = document.getElementById(id);
      if (!button) {
        button = document.createElement("button");
        button.id = id;
        button.type = "button";
        button.className = "sh-btn";
        button.innerHTML = icon;
        button.addEventListener("click", () => {
          if (!button.disabled) input.click();
        });
      }
      button.title = title;
      button.setAttribute("aria-label", title);
      if (!actions.contains(button)) actions.append(button);
      button.disabled = disabled;
    };
    addButton("hub-image-btn", imageIcon, ot("attachImageTitle"), imageInput);
    addButton("hub-file-btn", fileIcon, ot("uploadFileTitle"), fileInput);
    hookClient();
    if (pendingImages.length > 0) renderAttachBar();
  }

  function ensureHeader() {
    ensureCostChip();
    ensureUploadUi();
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

  window.addEventListener("storage", (event) => {
    if (event.key !== "hub-lang") return;
    ovLang = event.newValue === "ru" ? "ru" : "en";
    ensureHeader();
    if (pendingImages.length > 0) renderAttachBar();
  });
  setInterval(ensureHeader, 1000);
  setInterval(refresh, 5000);
  refresh();
})();
