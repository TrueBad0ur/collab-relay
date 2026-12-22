import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { connect } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { isRecord } from "./guards";

const PORT = Number(process.env.PORT ?? 7467);
const HOST = process.env.BIND ?? "0.0.0.0";
const HOME = process.env.HOME ?? "/home/omp";
const REG_DIR = process.env.OMP_REGISTRY_DIR ?? join(HOME, ".omp", "run", "collab-hosts");
const OMP_HOME = process.env.OMP_HOME ?? "/home/omp";
const SESSIONS_DIR = process.env.OMP_SESSIONS_DIR ?? join(OMP_HOME, ".omp", "agent", "sessions");
const ALIASES_FILE = process.env.ALIASES_FILE ?? "/data/aliases.json";
const REPOS_DIR = process.env.REPOS_DIR ?? join(OMP_HOME, "repos");
const LAUNCHER_SOCKET = process.env.LAUNCHER_SOCKET ?? join(OMP_HOME, ".omp", "run", "collab-launcher.sock");
const START_WAIT_MS = Number(process.env.START_WAIT_MS ?? 25000);
const GATEWAY_TOKEN = (process.env.HUB_GATEWAY_TOKEN ?? "").trim();
const DEV_BYPASS_AUTH = process.env.DEV_BYPASS_AUTH === "1";
const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const ALLOWED_LINK_HOSTS = (process.env.ALLOWED_LINK_HOSTS ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const REGISTRY_TIMEOUT_MS = Number(process.env.REGISTRY_TIMEOUT_MS ?? 1500);
const MAX_HOSTS = Number(process.env.MAX_HOSTS ?? 64);
const CACHE_MS = Number(process.env.SNAPSHOT_CACHE_MS ?? 750);
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const INSTANCE_RE = /^[a-z0-9-]{8,64}$/;
const TOKEN_RE = /^[0-9a-f]{32,128}$/i;
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SESSION_FILE_RE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{10,64}$/;

interface Meta {
  version: 1;
  instanceId: string;
  pid: number;
  endpoint: string;
  token: string;
  createdAt: number;
}

type Access = "view" | "control";
type InputKind = "approval" | "ask" | "dialog" | null;

interface Snapshot {
  instanceId: string;
  generation: number;
  sessionId: string;
  sessionName: string | null;
  cwd: string;
  model: { provider: string; id: string } | null;
  startedAt: number;
  participants: number;
  relayConnected: boolean;
  inputRequired: boolean;
  inputKind: InputKind;
  busy: boolean | null;
  access: Access;
  lastResponseAt: number;
}

class HubError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const JSON_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "permissions-policy": "geolocation=(), microphone=(), camera=()",
};

const HTML_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "permissions-policy": "geolocation=(), microphone=(), camera=()",
};

const PAGE = readFileSync(new URL("./page.html", import.meta.url), "utf8");
const MANIFEST = JSON.stringify({
  name: "omp collab sessions",
  short_name: "collab",
  description: "All local omp collab sessions",
  start_url: "./",
  scope: "./",
  display: "standalone",
  background_color: "#0b0d10",
  theme_color: "#0b0d10",
  icons: [{ src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
});
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#0b0d10"/><path d="M136 168l88 88-88 88" fill="none" stroke="#7ee787" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"/><path d="M248 344h128" stroke="#d6deeb" stroke-width="40" stroke-linecap="round"/></svg>`;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function error(code: string, status: number): Response {
  return json({ error: code }, status);
}

function errorPage(status: number, code: string): Response {
  const messages: Record<string, string> = {
    not_found: "The session has already ended.",
    access_unavailable: "The session is published as view-only.",
    unreachable: "The session is not responding.",
    timeout: "The host did not respond in time.",
    stale_generation: "The session switched. Return to the list.",
    forbidden: "Access denied.",
  };
  const message = messages[code] ?? "Failed to get the link.";
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>collab-hub</title><body style="font:16px system-ui;padding:24px;max-width:560px;margin:auto"><h1>Failed to open the session</h1><p>${message}</p><p><a href="/hub/">Back to the list</a></p>`;
  return new Response(body, { status, headers: HTML_HEADERS });
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function isMeta(value: unknown): value is Meta {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.instanceId === "string" &&
    INSTANCE_RE.test(value.instanceId) &&
    Number.isInteger(value.pid) &&
    Number(value.pid) > 0 &&
    typeof value.endpoint === "string" &&
    value.endpoint.startsWith("/") &&
    typeof value.token === "string" &&
    TOKEN_RE.test(value.token)
  );
}

function readMetas(): Meta[] {
  let names: string[];
  try {
    names = readdirSync(REG_DIR);
  } catch {
    return [];
  }
  const metas: Meta[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const value: unknown = JSON.parse(readFileSync(join(REG_DIR, name), "utf8"));
      if (isMeta(value)) metas.push(value);
    } catch {
      // A host may be rewriting its metadata; skip this scan.
    }
    if (metas.length >= MAX_HOSTS) break;
  }
  return metas;
}

function queryHost(
  meta: Meta,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
  let done = false;
  let buffer = "";
  const socket = connect({ path: meta.endpoint });

  const finish = (err: Error | null, value?: Record<string, unknown>) => {
    if (done) return;
    done = true;
    socket.destroy();
    if (err) reject(err);
    else resolve(value ?? {});
  };

  socket.setTimeout(REGISTRY_TIMEOUT_MS, () => finish(new Error("registry timeout")));
  socket.setEncoding("utf8");
  socket.on("connect", () => {
    socket.write(JSON.stringify({ v: 1, token: meta.token, ...request }) + "\n");
  });
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    const newline = buffer.indexOf("\n");
    if (newline < 0) {
      if (buffer.length > 64 * 1024) finish(new Error("registry response too large"));
      return;
    }
    try {
      const parsed: unknown = JSON.parse(buffer.slice(0, newline));
      if (!isRecord(parsed)) throw new Error("bad registry response");
      finish(null, parsed);
    } catch (err) {
      finish(err instanceof Error ? err : new Error("bad registry response"));
    }
  });
  socket.on("error", (err) => finish(err));
  socket.on("close", () => finish(new Error("registry socket closed")));
  return promise;
}

function normalizeSnapshot(raw: unknown, meta: Meta): Snapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.instanceId !== meta.instanceId) return null;
  const generation = Number(raw.generation);
  if (!Number.isInteger(generation) || generation < 1) return null;
  const access: Access | null =
    raw.access === "view" || raw.access === "control" ? raw.access : null;
  if (!access) return null;
  const inputKind: InputKind =
    raw.inputKind === "approval" || raw.inputKind === "ask" || raw.inputKind === "dialog"
      ? raw.inputKind
      : null;
  const model =
    isRecord(raw.model) &&
    typeof raw.model.provider === "string" &&
    typeof raw.model.id === "string"
      ? { provider: raw.model.provider, id: raw.model.id }
      : null;
  const readText = (value: unknown, max: number) =>
    typeof value === "string" ? value.slice(0, max) : "";
  const readNumber = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return {
    instanceId: meta.instanceId,
    generation,
    sessionId: readText(raw.sessionId, 1024),
    sessionName: typeof raw.sessionName === "string" ? raw.sessionName.slice(0, 1024) : null,
    cwd: readText(raw.cwd, 4096),
    model,
    startedAt: readNumber(raw.startedAt),
    participants: Math.max(0, Math.trunc(readNumber(raw.participants))),
    relayConnected: raw.relayConnected === true,
    inputRequired: raw.inputRequired === true,
    inputKind,
    busy: raw.busy === true ? true : raw.busy === false ? false : null,
    access,
    lastResponseAt: 0,
  };
}

async function fetchSnapshot(meta: Meta): Promise<Snapshot | null> {
  try {
    const response = await queryHost(meta, { op: "snapshot" });
    if (response.ok !== true || response.v !== 1) return null;
    return normalizeSnapshot(response.snapshot, meta);
  } catch {
    return null;
  }
}

function sessionDirName(cwd: string): string {
  const relative = cwd === OMP_HOME || cwd.startsWith(OMP_HOME + "/") ? cwd.slice(OMP_HOME.length) : cwd;
  return relative.replace(/\//g, "-");
}

const sessionFileCache = new Map<string, string>();

function findSessionFile(sessionId: string, cwd: string): string | null {
  if (!sessionId) return null;
  const key = sessionId + "\0" + cwd;
  const cached = sessionFileCache.get(key);
  if (cached && existsSync(cached)) return cached;

  const direct = join(SESSIONS_DIR, sessionDirName(cwd));
  try {
    const name = readdirSync(direct).find((entry) => entry.endsWith("_" + sessionId + ".jsonl"));
    if (name) {
      const file = join(direct, name);
      sessionFileCache.set(key, file);
      return file;
    }
  } catch {
    // Fall through to a scan; the directory name may have been sanitized differently.
  }

  try {
    for (const entry of readdirSync(SESSIONS_DIR)) {
      const dir = join(SESSIONS_DIR, entry);
      try {
        const name = readdirSync(dir).find((item) => item.endsWith("_" + sessionId + ".jsonl"));
        if (name) {
          const file = join(dir, name);
          sessionFileCache.set(key, file);
          return file;
        }
      } catch {
        // Not a session directory.
      }
    }
  } catch {
    // Sessions directory is absent.
  }
  return null;
}

interface ResponseCache {
  size: number;
  mtimeMs: number;
  at: number;
}

const responseCache = new Map<string, ResponseCache>();
const TAIL_BYTES = 512 * 1024;

function readAssistantTail(file: string, size: number): number | null {
  const length = Math.min(size, TAIL_BYTES);
  if (length === 0) return null;
  const start = size - length;
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  let bytes = 0;
  try {
    bytes = readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  const lines = buffer.subarray(0, bytes).toString("utf8").split("\n");
  if (start > 0) lines.shift();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const message = entry.message;
    if (entry.type !== "message" || !isRecord(message) || message.role !== "assistant") continue;
    if (typeof entry.timestamp !== "string") continue;
    const at = Date.parse(entry.timestamp);
    if (Number.isFinite(at)) return at;
  }
  return null;
}

function readLastResponse(sessionId: string, cwd: string): number | null {
  const file = findSessionFile(sessionId, cwd);
  if (!file) return null;
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  const cached = responseCache.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.at;
  const at = readAssistantTail(file, stat.size) ?? stat.mtimeMs;
  responseCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, at });
  return at;
}

const aliases: Record<string, string> = {};

function loadAliases() {
  try {
    const raw: unknown = JSON.parse(readFileSync(ALIASES_FILE, "utf8"));
    if (!isRecord(raw)) return;
    for (const [key, value] of Object.entries(raw)) {
      if (!INSTANCE_RE.test(key) || typeof value !== "string") continue;
      const alias = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
      if (alias) aliases[key] = alias;
    }
  } catch {
    // No aliases yet.
  }
}

function saveAliases() {
  const temporary = ALIASES_FILE + ".tmp";
  writeFileSync(temporary, JSON.stringify(aliases, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, ALIASES_FILE);
}

try {
  mkdirSync(dirname(ALIASES_FILE), { recursive: true });
} catch {
  // The volume may be absent; saving aliases will fail later.
}
loadAliases();

// roomId -> sessionId, filled whenever the hub generates a link. If a guest
// page asks for a room the hub did not generate (e.g. an older link), discover
// it lazily from active hosts (room ids are stable for the host lifetime).
const roomSessions = new Map<string, string>();

interface CostFileCache {
  size: number;
  mtimeMs: number;
  cost: number;
  tokens: number;
}
interface CostCache {
  signature: string;
  cost: number;
  tokens: number;
  updatedAt: number;
}
const costCache = new Map<string, CostCache>();
const costFileCache = new Map<string, CostFileCache>();

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return out;
}

async function listSnapshots(): Promise<Snapshot[]> {
  const metas = readMetas();
  if (metas.length === 0) return [];
  const snapshots = (
    await mapLimit(metas, 8, async (meta) => fetchSnapshot(meta))
  ).filter((snapshot): snapshot is Snapshot => snapshot !== null);
  const best = new Map<string, Snapshot>();
  for (const snapshot of snapshots) {
    const current = best.get(snapshot.instanceId);
    if (!current || snapshot.generation > current.generation) best.set(snapshot.instanceId, snapshot);
  }
  const result = [...best.values()].sort(
    (a, b) => a.startedAt - b.startedAt || a.instanceId.localeCompare(b.instanceId),
  );
  for (const snapshot of result) {
    snapshot.lastResponseAt = readLastResponse(snapshot.sessionId, snapshot.cwd) ?? 0;
  }
  return result;
}

let cache: { at: number; hosts: Snapshot[] } | null = null;
let inflight: Promise<Snapshot[]> | null = null;

async function getSnapshots(force = false): Promise<Snapshot[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.hosts;
  if (inflight) return inflight;
  inflight = listSnapshots()
    .then((hosts) => {
      cache = { at: Date.now(), hosts };
      return hosts;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

interface CatalogSession {
  sessionId: string;
  title: string;
  alias: string | null;
  startedAt: number;
  lastResponseAt: number;
  activeInstanceId: string | null;
  activeAccess: Access | null;
}

interface CatalogProject {
  cwd: string;
  name: string;
  exists: boolean;
  sessions: CatalogSession[];
}

function readSessionHeader(file: string): { title: string | null; cwd: string | null; startedAt: number } {
  const fd = openSync(file, "r");
  const buffer = Buffer.alloc(64 * 1024);
  let bytes = 0;
  try {
    bytes = readSync(fd, buffer, 0, buffer.length, 0);
  } finally {
    closeSync(fd);
  }
  const lines = buffer.subarray(0, bytes).toString("utf8").split("\n");
  let title: string | null = null;
  let cwd: string | null = null;
  let startedAt = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    if (entry.type === "title" && typeof entry.title === "string" && title === null) {
      title = entry.title.slice(0, 1024);
    }
    if (entry.type === "session") {
      if (typeof entry.cwd === "string") cwd = entry.cwd;
      if (typeof entry.timestamp === "string") {
        const parsed = Date.parse(entry.timestamp);
        if (Number.isFinite(parsed)) startedAt = parsed;
      }
      break;
    }
  }
  return { title, cwd, startedAt };
}

async function listCatalog(): Promise<{ updatedAt: number; reposDir: string; projects: CatalogProject[] }> {
  const activeHosts = await getSnapshots();
  const activeBySession = new Map<string, Snapshot>();
  for (const host of activeHosts) {
    if (host.sessionId) activeBySession.set(host.sessionId, host);
  }
  const projectMap = new Map<string, { cwd: string; sessions: Map<string, CatalogSession> }>();
  const ensureProject = (cwd: string) => {
    let project = projectMap.get(cwd);
    if (!project) {
      project = { cwd, sessions: new Map() };
      projectMap.set(cwd, project);
    }
    return project;
  };

  let dirs: string[] = [];
  try {
    dirs = readdirSync(SESSIONS_DIR);
  } catch {
    // No session history yet.
  }
  for (const dir of dirs) {
    const full = join(SESSIONS_DIR, dir);
    let files: string[];
    try {
      files = readdirSync(full);
    } catch {
      continue;
    }
    for (const file of files) {
      const match = SESSION_FILE_RE.exec(file);
      if (!match) continue;
      const sessionId = match[1]!;
      const header = readSessionHeader(join(full, file));
      if (!header.cwd) continue;
      const host = activeBySession.get(sessionId);
      const lastResponseAt = Math.max(readLastResponse(sessionId, header.cwd) ?? 0, host?.lastResponseAt ?? 0);
      const project = ensureProject(header.cwd);
      project.sessions.set(sessionId, {
        sessionId,
        title: host?.sessionName || header.title || sessionId,
        alias: aliases[sessionId] ?? null,
        startedAt: header.startedAt || host?.startedAt || 0,
        lastResponseAt,
        activeInstanceId: host?.instanceId ?? null,
        activeAccess: host?.access ?? null,
      });
    }
  }

  try {
    for (const entry of readdirSync(REPOS_DIR)) {
      const full = join(REPOS_DIR, entry);
      try {
        if (statSync(full).isDirectory()) ensureProject(full);
      } catch {
        // Ignore broken entries.
      }
    }
  } catch {
    // Repos mount is unavailable.
  }

  for (const host of activeHosts) {
    if (!host.cwd || !host.sessionId) continue;
    const project = ensureProject(host.cwd);
    const existing = project.sessions.get(host.sessionId);
    if (existing) {
      existing.title = host.sessionName || existing.title;
      existing.lastResponseAt = Math.max(existing.lastResponseAt, host.lastResponseAt);
      existing.activeInstanceId = host.instanceId;
      existing.activeAccess = host.access;
      existing.alias = aliases[host.sessionId] ?? aliases[host.instanceId] ?? null;
    } else {
      project.sessions.set(host.sessionId, {
        sessionId: host.sessionId,
        title: host.sessionName || "new session",
        alias: aliases[host.sessionId] ?? aliases[host.instanceId] ?? null,
        startedAt: host.startedAt,
        lastResponseAt: host.lastResponseAt,
        activeInstanceId: host.instanceId,
        activeAccess: host.access,
      });
    }
  }

  const projects: CatalogProject[] = [...projectMap.values()].map((project) => ({
    cwd: project.cwd,
    name: basename(project.cwd) || project.cwd,
    exists: true,
    sessions: [...project.sessions.values()].sort(
      (a, b) => (b.lastResponseAt || b.startedAt) - (a.lastResponseAt || a.startedAt),
    ),
  }));
  projects.sort((a, b) => {
    const al = Math.max(0, ...a.sessions.map((s) => s.lastResponseAt || s.startedAt));
    const bl = Math.max(0, ...b.sessions.map((s) => s.lastResponseAt || s.startedAt));
    return bl - al || a.cwd.localeCompare(b.cwd);
  });
  return { updatedAt: Date.now(), reposDir: REPOS_DIR, projects };
}

function roomIdFromLink(link: string): string | null {
  const candidates: string[] = [];
  try {
    const url = new URL(link);
    if (url.hash) {
      let hash = url.hash.slice(1);
      try {
        hash = decodeURIComponent(hash);
      } catch {
        // keep raw hash
      }
      candidates.push(hash);
    }
    candidates.push(url.pathname);
  } catch {
    return null;
  }
  for (let candidate of candidates) {
    if (/^https?:\/\//i.test(candidate)) {
      try {
        candidate = new URL(candidate).pathname;
      } catch {
        continue;
      }
    }
    const withPath = /(?:^|\/)r\/([A-Za-z0-9_-]{10,64})(?:[.#/]|$)/.exec(candidate);
    if (withPath) return withPath[1]!;
    const bare = /^([A-Za-z0-9_-]{10,64})(?:[.#/]|$)/.exec(candidate);
    if (bare) return bare[1]!;
  }
  return null;
}

function rememberRoom(link: string, sessionId: string): void {
  if (!SESSION_UUID_RE.test(sessionId)) return;
  const roomId = roomIdFromLink(link);
  if (roomId && ROOM_RE.test(roomId)) roomSessions.set(roomId, sessionId);
}

function findSessionFileById(sessionId: string): string | null {
  try {
    for (const entry of readdirSync(SESSIONS_DIR)) {
      const dir = join(SESSIONS_DIR, entry);
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.endsWith(`_${sessionId}.jsonl`)) return join(dir, name);
      }
    }
  } catch {
    // sessions directory absent
  }
  return null;
}

function collectJsonlFiles(root: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...collectJsonlFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

function parseCostFile(file: string, stat: { size: number; mtimeMs: number }): CostFileCache | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let cost = 0;
  let tokens = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    let usage: unknown = null;
    if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant") {
      usage = entry.message.usage;
    } else if (entry.type === "model_usage") {
      usage = entry.usage;
    } else {
      continue;
    }
    if (!isRecord(usage)) continue;
    const c = usage.cost;
    if (isRecord(c) && typeof c.total === "number" && Number.isFinite(c.total)) cost += c.total;
    if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) tokens += usage.totalTokens;
  }
  return { size: stat.size, mtimeMs: stat.mtimeMs, cost, tokens };
}

function getSessionCost(sessionId: string): CostCache | null {
  const main = findSessionFileById(sessionId);
  if (!main) return null;
  const files = [main, ...collectJsonlFiles(main.slice(0, -".jsonl".length))];
  const parts: string[] = [];
  let cost = 0;
  let tokens = 0;
  for (const file of files) {
    let stat;
    try {
      stat = statSync(file);
    } catch {
      if (file === main) return null;
      continue;
    }
    parts.push(`${file}\0${stat.size}\0${stat.mtimeMs}`);
    let cachedFile = costFileCache.get(file);
    if (!cachedFile || cachedFile.size !== stat.size || cachedFile.mtimeMs !== stat.mtimeMs) {
      const parsed = parseCostFile(file, stat);
      if (!parsed) {
        if (file === main) return null;
        continue;
      }
      cachedFile = parsed;
      costFileCache.set(file, cachedFile);
      if (costFileCache.size > 1024) {
        const oldest = costFileCache.keys().next().value;
        if (typeof oldest === "string") costFileCache.delete(oldest);
      }
    }
    cost += cachedFile.cost;
    tokens += cachedFile.tokens;
  }
  const signature = parts.join("\n");
  const cached = costCache.get(sessionId);
  if (cached && cached.signature === signature) return cached;
  const result: CostCache = { signature, cost, tokens, updatedAt: Date.now() };
  costCache.set(sessionId, result);
  if (costCache.size > 64) {
    const oldest = costCache.keys().next().value;
    if (typeof oldest === "string") costCache.delete(oldest);
  }
  return result;
}

function shareLink(raw: string): string {
  const url = new URL(raw);
  if (url.hash || !url.pathname.startsWith("/r/")) return raw;
  return `${url.origin}/#${url.toString()}`;
}

async function discoverRoom(roomId: string): Promise<string | null> {
  const known = roomSessions.get(roomId);
  if (known) return known;
  let hosts: Snapshot[] = [];
  try {
    hosts = await getSnapshots(true);
  } catch {
    return null;
  }
  for (const host of hosts) {
    if (roomSessions.has(roomId)) break;
    try {
      // Room ids are stable per host; this only learns the id and registers it.
      await generateLink(host.instanceId, "view");
    } catch {
      // host may be unavailable or closing
    }
  }
  return roomSessions.get(roomId) ?? null;
}

function validateLink(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096 || /[\r\n]/.test(raw)) {
    throw new HubError(502, "invalid_link");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HubError(502, "invalid_link");
  }
  const local =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new HubError(502, "invalid_link");
  }
  if (url.username || url.password) throw new HubError(502, "invalid_link");
  if (ALLOWED_LINK_HOSTS.length > 0 && !ALLOWED_LINK_HOSTS.includes(url.hostname.toLowerCase())) {
    throw new HubError(502, "invalid_link");
  }
  return url.toString();
}

function launcherQuery(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
  let done = false;
  let buffer = "";
  const socket = connect({ path: LAUNCHER_SOCKET });
  const finish = (err: Error | null, value?: Record<string, unknown>) => {
    if (done) return;
    done = true;
    socket.destroy();
    if (err) reject(err);
    else resolve(value ?? {});
  };
  socket.setTimeout(25000, () => finish(new Error("launcher timeout")));
  socket.setEncoding("utf8");
  socket.on("connect", () => {
    socket.write(JSON.stringify(request) + "\n");
  });
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    const newline = buffer.indexOf("\n");
    if (newline < 0) {
      if (buffer.length > 64 * 1024) finish(new Error("launcher response too large"));
      return;
    }
    try {
      const parsed: unknown = JSON.parse(buffer.slice(0, newline));
      if (!isRecord(parsed)) throw new Error("bad launcher response");
      finish(null, parsed);
    } catch (err) {
      finish(err instanceof Error ? err : new Error("bad launcher response"));
    }
  });
  socket.on("error", (err) => finish(err));
  socket.on("close", () => finish(new Error("launcher socket closed")));
  return promise;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function generateLink(
  instanceId: string,
  access: Access,
): Promise<{ url: string; instanceId: string; generation: number; access: Access }> {
  const metas = readMetas()
    .filter((meta) => meta.instanceId === instanceId)
    .sort((a, b) => b.createdAt - a.createdAt);
  if (metas.length === 0) throw new HubError(404, "not_found");

  let lastError: HubError | null = null;
  for (const meta of metas) {
    try {
      let snapshot = await fetchSnapshot(meta);
      if (!snapshot) throw new HubError(502, "unreachable");
      if (access === "control" && snapshot.access !== "control") {
        throw new HubError(409, "access_unavailable");
      }
      let response = await queryHost(meta, {
        op: "link",
        access,
        generation: snapshot.generation,
      });
      if (response.ok === true && response.v === 1) {
        const linkUrl = shareLink(validateLink(response.url));
        rememberRoom(linkUrl, snapshot.sessionId);
        return {
          url: linkUrl,
          instanceId,
          generation: snapshot.generation,
          access,
        };
      }
      if (response.error === "stale_generation") {
        snapshot = await fetchSnapshot(meta);
        if (!snapshot) throw new HubError(502, "unreachable");
        if (access === "control" && snapshot.access !== "control") {
          throw new HubError(409, "access_unavailable");
        }
        response = await queryHost(meta, {
          op: "link",
          access,
          generation: snapshot.generation,
        });
        if (response.ok === true && response.v === 1) {
          return {
            url: shareLink(validateLink(response.url)),
            instanceId,
            generation: snapshot.generation,
            access,
          };
        }
      }
      if (response.error === "access_unavailable") {
        throw new HubError(409, "access_unavailable");
      }
      throw new HubError(502, "registry_error");
    } catch (err) {
      const hubError =
        err instanceof HubError
          ? err
          : new HubError(
              502,
              err instanceof Error && err.message === "registry timeout" ? "timeout" : "unreachable",
            );
      if (hubError.status === 409) throw hubError;
      lastError = hubError;
    }
  }
  throw lastError ?? new HubError(502, "unreachable");
}

function authorized(req: Request): boolean {
  if (DEV_BYPASS_AUTH) return true;
  const token = req.headers.get("x-collab-hub-token") ?? "";
  if (!GATEWAY_TOKEN || !safeEqual(token, GATEWAY_TOKEN)) return false;
  const email = (req.headers.get("x-auth-request-email") ?? "").trim().toLowerCase();
  if (ALLOWED_EMAILS.length === 0) return false;
  return ALLOWED_EMAILS.includes(email);
}

function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const host = req.headers.get("host");
  if (!host) return false;
  const proto = req.headers.get("x-forwarded-proto") ?? "http";
  try {
    return new URL(origin).origin === `${proto}://${host}`;
  } catch {
    return false;
  }
}

async function readJsonBody(req: Request): Promise<unknown> {
  const length = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > 4096) throw new HubError(413, "too_large");
  const body = await req.text();
  if (body.length > 4096) throw new HubError(413, "too_large");
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new HubError(400, "bad_request");
  }
}

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url);
    let path = url.pathname;
    if (path === "/hub" || path.startsWith("/hub/")) path = path.slice(4) || "/";

    if (path === "/healthz") {
      return new Response("ok", {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (!authorized(req)) return error("forbidden", 403);

    if (req.method === "GET" && path === "/") {
      return new Response(PAGE, { headers: HTML_HEADERS });
    }
    if (req.method === "GET" && path === "/manifest.webmanifest") {
      return new Response(MANIFEST, {
        headers: { ...JSON_HEADERS, "content-type": "application/manifest+json; charset=utf-8" },
      });
    }
    if (req.method === "GET" && path === "/icon.svg") {
      return new Response(ICON, {
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": "public, max-age=86400",
        },
      });
    }
    if (req.method === "GET" && path === "/api/hosts") {
      const hosts = (await getSnapshots()).map((host) => ({
        ...host,
        alias: aliases[host.sessionId] ?? aliases[host.instanceId] ?? null,
      }));
      return json({ updatedAt: Date.now(), hosts });
    }
    if (req.method === "POST" && path === "/api/alias") {
      try {
        if (!originAllowed(req)) throw new HubError(403, "forbidden");
        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
          throw new HubError(415, "unsupported_media_type");
        }
        const fetchSite = req.headers.get("sec-fetch-site");
        if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
          throw new HubError(403, "forbidden");
        }
        const body = await readJsonBody(req);
        if (!isRecord(body)) throw new HubError(400, "bad_request");
        const instanceId = body.instanceId;
        const aliasValue = body.alias;
        if (typeof instanceId !== "string" || !INSTANCE_RE.test(instanceId)) {
          throw new HubError(400, "bad_request");
        }
        if (typeof aliasValue !== "string") throw new HubError(400, "bad_request");
        if (!readMetas().some((meta) => meta.instanceId === instanceId)) {
          throw new HubError(404, "not_found");
        }
        const sessionIdValue = body.sessionId;
        const aliasKey =
          typeof sessionIdValue === "string" && INSTANCE_RE.test(sessionIdValue)
            ? sessionIdValue
            : instanceId;
        const alias = aliasValue.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
        const previous = aliases[aliasKey];
        if (alias) aliases[aliasKey] = alias;
        else delete aliases[aliasKey];
        try {
          saveAliases();
        } catch {
          if (previous) aliases[aliasKey] = previous;
          else delete aliases[aliasKey];
          throw new HubError(500, "alias_write_failed");
        }
        return json({ ok: true, instanceId, alias: alias || null });
      } catch (err) {
        const hubError = err instanceof HubError ? err : new HubError(500, "internal");
        return error(hubError.code, hubError.status);
      }
    }
    if (req.method === "POST" && path === "/api/alias-room") {
      try {
        if (!originAllowed(req)) throw new HubError(403, "forbidden");
        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
          throw new HubError(415, "unsupported_media_type");
        }
        const fetchSite = req.headers.get("sec-fetch-site");
        if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
          throw new HubError(403, "forbidden");
        }
        const body = await readJsonBody(req);
        if (!isRecord(body)) throw new HubError(400, "bad_request");
        const roomId = body.room;
        const aliasValue = body.alias;
        if (typeof roomId !== "string" || !ROOM_RE.test(roomId)) {
          throw new HubError(400, "bad_request");
        }
        if (typeof aliasValue !== "string") throw new HubError(400, "bad_request");
        let sessionId = roomSessions.get(roomId) ?? null;
        if (!sessionId) sessionId = await discoverRoom(roomId);
        if (!sessionId) throw new HubError(404, "not_found");
        const alias = aliasValue.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
        const previous = aliases[sessionId];
        if (alias) aliases[sessionId] = alias;
        else delete aliases[sessionId];
        try {
          saveAliases();
        } catch {
          if (previous) aliases[sessionId] = previous;
          else delete aliases[sessionId];
          throw new HubError(500, "alias_write_failed");
        }
        return json({ ok: true, alias: alias || null });
      } catch (err) {
        const hubError = err instanceof HubError ? err : new HubError(500, "internal");
        return error(hubError.code, hubError.status);
      }
    }
    if (req.method === "GET" && path === "/api/catalog") {
      return json(await listCatalog());
    }
    if (req.method === "GET" && path === "/api/cost") {
      try {
        const roomId = url.searchParams.get("room") ?? "";
        if (!ROOM_RE.test(roomId)) throw new HubError(400, "bad_request");
        let sessionId = roomSessions.get(roomId) ?? null;
        if (!sessionId) sessionId = await discoverRoom(roomId);
        if (!sessionId) return json({ error: "unknown_room" }, 404);
        const alias = aliases[sessionId] ?? null;
        const cost = getSessionCost(sessionId);
        if (!cost) {
          return json({ ok: true, cost: 0, tokens: 0, updatedAt: Date.now(), alias });
        }
        return json({
          ok: true,
          cost: cost.cost,
          tokens: cost.tokens,
          updatedAt: cost.updatedAt,
          alias,
        });
      } catch (err) {
        const hubError = err instanceof HubError ? err : new HubError(500, "internal");
        return error(hubError.code, hubError.status);
      }
    }
    if (req.method === "POST" && path === "/api/upload") {
   try {
     if (!originAllowed(req)) throw new HubError(403, "forbidden");
     const fetchSite = req.headers.get("sec-fetch-site");
     if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
       throw new HubError(403, "forbidden");
     }
     const roomId = url.searchParams.get("room") ?? "";
     if (!ROOM_RE.test(roomId)) throw new HubError(400, "bad_request");
     const rawName = req.headers.get("x-file-name") ?? "";
     let name = "";
     try {
       name = decodeURIComponent(rawName);
     } catch {
       throw new HubError(400, "bad_request");
     }
     if (!name || name.length > 512) throw new HubError(400, "bad_request");
     const lengthHeader = Number(req.headers.get("content-length") ?? "0");
     if (Number.isFinite(lengthHeader) && lengthHeader > MAX_UPLOAD_BYTES) {
       throw new HubError(413, "too_large");
     }
     const bytes = new Uint8Array(await req.arrayBuffer());
     if (bytes.byteLength === 0) throw new HubError(400, "empty_file");
     if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new HubError(413, "too_large");
     let sessionId = roomSessions.get(roomId) ?? null;
     if (!sessionId) sessionId = await discoverRoom(roomId);
     if (!sessionId) throw new HubError(404, "unknown_room");
     let hosts: Snapshot[] = [];
     try {
       hosts = await getSnapshots(true);
     } catch {
       throw new HubError(503, "registry_unavailable");
     }
     const host = hosts.find((item) => item.sessionId === sessionId);
     if (!host) throw new HubError(409, "session_not_active");
     let reply: Record<string, unknown>;
     try {
       reply = await launcherQuery({
         op: "upload",
         sessionId,
         cwd: host.cwd,
         name,
         data: Buffer.from(bytes).toString("base64"),
       });
     } catch {
       return json({ error: "launcher_unavailable", message: "launcher unavailable" }, 503);
     }
     if (reply.ok !== true) {
       const detail = typeof reply.error === "string" ? reply.error.slice(0, 400) : "upload failed";
       return json({ error: "upload_failed", message: detail }, 502);
     }
     if (typeof reply.name !== "string" || typeof reply.path !== "string") {
       throw new HubError(502, "upload_failed");
     }
     return json({ ok: true, name: reply.name, path: reply.path, size: reply.size });
   } catch (err) {
     const hubError = err instanceof HubError ? err : new HubError(500, "internal");
     return error(hubError.code, hubError.status);
   }
 }
 if (req.method === "POST" && path === "/api/start") {
      try {
        if (!originAllowed(req)) throw new HubError(403, "forbidden");
        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
          throw new HubError(415, "unsupported_media_type");
        }
        const fetchSite = req.headers.get("sec-fetch-site");
        if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
          throw new HubError(403, "forbidden");
        }
        const body = await readJsonBody(req);
        if (!isRecord(body)) throw new HubError(400, "bad_request");
        const create = body.create;
        const cwdValue = body.cwd;
        const resume = body.resume;
        const temp = body.temp;
        let request: Record<string, unknown>;
        if (temp === true) {
          if (create !== undefined || cwdValue !== undefined || resume !== undefined) {
            throw new HubError(400, "bad_request");
          }
          request = { op: "start", temp: true };
        } else if (create !== undefined) {
          if (typeof create !== "string" || !SLUG_RE.test(create)) throw new HubError(400, "bad_request");
          if (cwdValue !== undefined || resume !== undefined) throw new HubError(400, "bad_request");
          request = { op: "start", create };
        } else {
          if (
            typeof cwdValue !== "string" ||
            !cwdValue.startsWith("/") ||
            cwdValue.length > 4096 ||
            /[\u0000\r\n]/.test(cwdValue)
          ) {
            throw new HubError(400, "bad_request");
          }
          if (resume !== undefined) {
            if (typeof resume !== "string" || !SESSION_UUID_RE.test(resume)) {
              throw new HubError(400, "bad_request");
            }
            request = { op: "start", cwd: cwdValue, resume };
          } else {
            request = { op: "start", cwd: cwdValue };
          }
        }

        let reply: Record<string, unknown>;
        try {
          reply = await launcherQuery(request);
        } catch {
          return json(
            { error: "launcher_unavailable", message: "launcher unavailable; check cron/service" },
            503,
          );
        }
        if (reply.ok !== true) {
          const detail = typeof reply.error === "string" ? reply.error.slice(0, 600) : "OMP did not start";
          return json({ error: "start_failed", message: detail }, 502);
        }
        const sessionId = reply.sessionId;
        const cwd = reply.cwd;
        if (
          typeof sessionId !== "string" ||
          !SESSION_UUID_RE.test(sessionId) ||
          typeof cwd !== "string" ||
          !cwd.startsWith("/")
        ) {
          return json({ error: "start_failed", message: "launcher returned an invalid response" }, 502);
        }

        const deadline = Date.now() + START_WAIT_MS;
        let host: Snapshot | undefined;
        while (Date.now() < deadline) {
          const hosts = await getSnapshots(true);
          host = hosts.find((item) => item.sessionId === sessionId);
          if (host && host.relayConnected) break;
          await delay(600);
        }
        if (!host || !host.relayConnected) {
          return json({
            ok: true,
            pending: true,
            sessionId,
            cwd,
            tmux: typeof reply.tmux === "string" ? reply.tmux : null,
            message: "OMP started, but the collab host has not appeared yet. Check tmux.",
          });
        }
        const link = await generateLink(host.instanceId, host.access);
        return json({
          ok: true,
          url: link.url,
          instanceId: host.instanceId,
          access: host.access,
          sessionId,
          cwd,
          tmux: typeof reply.tmux === "string" ? reply.tmux : null,
          resumed: reply.resumed === true,
        });
      } catch (err) {
        const hubError = err instanceof HubError ? err : new HubError(500, "internal");
        return error(hubError.code, hubError.status);
      }
    }
    if (req.method === "POST" && path === "/api/stop") {
      try {
        if (!originAllowed(req)) throw new HubError(403, "forbidden");
        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
          throw new HubError(415, "unsupported_media_type");
        }
        const fetchSite = req.headers.get("sec-fetch-site");
        if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
          throw new HubError(403, "forbidden");
        }
        const body = await readJsonBody(req);
        if (!isRecord(body)) throw new HubError(400, "bad_request");
        const instanceId = body.instanceId;
        if (typeof instanceId !== "string" || !INSTANCE_RE.test(instanceId)) {
          throw new HubError(400, "bad_request");
        }
        if (!readMetas().some((meta) => meta.instanceId === instanceId)) {
          throw new HubError(404, "not_found");
        }
        let reply: Record<string, unknown>;
        try {
          reply = await launcherQuery({ op: "stop", instanceId });
        } catch {
          return json(
            { error: "launcher_unavailable", message: "launcher unavailable; check cron/service" },
            503,
          );
        }
        if (reply.ok !== true) {
          const detail = typeof reply.error === "string" ? reply.error.slice(0, 600) : "OMP did not stop";
          return json({ error: "stop_failed", message: detail }, 502);
        }
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          const hosts = await getSnapshots(true);
          if (!hosts.some((host) => host.instanceId === instanceId)) {
            return json({ ok: true, stopped: true, instanceId });
          }
          await delay(250);
        }
        return json({
          ok: true,
          pending: true,
          instanceId,
          message: "OMP is closing, but the host is still visible in the registry.",
        });
      } catch (err) {
        const hubError = err instanceof HubError ? err : new HubError(500, "internal");
        return error(hubError.code, hubError.status);
      }
    }
    if (req.method === "POST" && path === "/api/delete") {
      try {
        if (!originAllowed(req)) throw new HubError(403, "forbidden");
        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
          throw new HubError(415, "unsupported_media_type");
        }
        const fetchSite = req.headers.get("sec-fetch-site");
        if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
          throw new HubError(403, "forbidden");
        }
        const body = await readJsonBody(req);
        if (!isRecord(body)) throw new HubError(400, "bad_request");
        const sessionId = body.sessionId;
        if (typeof sessionId !== "string" || !SESSION_UUID_RE.test(sessionId)) {
          throw new HubError(400, "bad_request");
        }
        const cwdValue = body.cwd;
        if (
          cwdValue !== undefined &&
          (typeof cwdValue !== "string" ||
            !cwdValue.startsWith("/") ||
            cwdValue.length > 4096 ||
            /[\u0000\r\n]/.test(cwdValue))
        ) {
          throw new HubError(400, "bad_request");
        }
        let reply: Record<string, unknown>;
        try {
          reply = await launcherQuery(
            cwdValue !== undefined
              ? { op: "delete", sessionId, cwd: cwdValue }
              : { op: "delete", sessionId },
          );
        } catch {
          return json(
            { error: "launcher_unavailable", message: "launcher unavailable; check cron/service" },
            503,
          );
        }
        if (reply.ok !== true) {
          const detail = typeof reply.error === "string" ? reply.error.slice(0, 600) : "failed to delete session";
          const status = /active/i.test(detail) ? 409 : /not found/i.test(detail) ? 404 : 502;
          return json(
            {
              error: status === 409 ? "session_active" : status === 404 ? "not_found" : "delete_failed",
              message: detail,
            },
            status,
          );
        }
        if (aliases[sessionId]) {
          delete aliases[sessionId];
          try {
            saveAliases();
          } catch {
            // Session files are already gone; alias can be cleaned on next write.
          }
        }
        for (const [roomId, mappedSessionId] of roomSessions) {
          if (mappedSessionId === sessionId) roomSessions.delete(roomId);
        }
        return json({ ok: true, deleted: true, sessionId });
      } catch (err) {
        const hubError = err instanceof HubError ? err : new HubError(500, "internal");
        return error(hubError.code, hubError.status);
      }
    }
    if (req.method === "GET" && path.startsWith("/open/")) {
      try {
        let instanceId: string;
        let access: string | null;
        const rest = path.slice("/open/".length);
        const slash = rest.lastIndexOf("/");
        try {
          if (slash > 0) {
            instanceId = decodeURIComponent(rest.slice(0, slash));
            access = decodeURIComponent(rest.slice(slash + 1));
          } else {
            instanceId = decodeURIComponent(rest);
            access = url.searchParams.get("access");
          }
        } catch {
          throw new HubError(400, "bad_request");
        }
        if (!INSTANCE_RE.test(instanceId) || (access !== "view" && access !== "control")) {
          throw new HubError(400, "bad_request");
        }
        const link = await generateLink(instanceId, access);
        return new Response(null, {
          status: 302,
          headers: {
            location: link.url,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
          },
        });
      } catch (err) {
        const hubError = err instanceof HubError ? err : new HubError(500, "internal");
        return errorPage(hubError.status, hubError.code);
      }
    }
    if (req.method === "POST" && path === "/api/link") {
      try {
        if (!originAllowed(req)) throw new HubError(403, "forbidden");
        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
          throw new HubError(415, "unsupported_media_type");
        }
        const fetchSite = req.headers.get("sec-fetch-site");
        if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
          throw new HubError(403, "forbidden");
        }
        const body = await readJsonBody(req);
        if (!isRecord(body)) throw new HubError(400, "bad_request");
        const instanceId = body.instanceId;
        const access = body.access;
        if (typeof instanceId !== "string" || !INSTANCE_RE.test(instanceId)) {
          throw new HubError(400, "bad_request");
        }
        if (access !== "view" && access !== "control") throw new HubError(400, "bad_request");
        return json(await generateLink(instanceId, access));
      } catch (err) {
        const hubError = err instanceof HubError ? err : new HubError(500, "internal");
        return error(hubError.code, hubError.status);
      }
    }
    return error("not_found", 404);
  },
  error(err) {
    console.error("hub request failed:", err instanceof Error ? err.message : String(err));
    return error("internal", 500);
  },
});

const shutdown = () => {
  server.stop(true);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (!DEV_BYPASS_AUTH && (!GATEWAY_TOKEN || ALLOWED_EMAILS.length === 0)) {
  console.error("HUB_GATEWAY_TOKEN and ALLOWED_EMAILS are required (or set DEV_BYPASS_AUTH=1)");
  process.exit(1);
}

console.log(
  `collab-hub on :${PORT}, registry ${REG_DIR}, auth ${DEV_BYPASS_AUTH ? "bypass" : "gateway"}, allowed emails ${ALLOWED_EMAILS.length}`,
);
