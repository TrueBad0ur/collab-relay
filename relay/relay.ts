const ROOM_PATH_RE = /^\/r\/([A-Za-z0-9_-]{10,64})$/;
const PORT = Number(process.env.PORT ?? 7466);
const DIST = process.env.DIST_DIR ?? new URL("./dist", import.meta.url).pathname;
const MAX_ROOMS = Number(process.env.MAX_ROOMS ?? 128);
const MAX_GUESTS = Number(process.env.MAX_GUESTS ?? 64);
const MAX_FRAME_BYTES = Number(process.env.MAX_FRAME_BYTES ?? 8 * 1024 * 1024);
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS ?? 30000);

type Role = "host" | "guest";
interface SocketData { roomId: string; role: Role; peerId: number }
type Sock = Bun.ServerWebSocket<SocketData>;
interface Room { host: Sock; guests: Map<number, Sock>; nextPeerId: number }

const rooms = new Map<string, Room>();
const peerOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, false);
const setPeer = (b: Uint8Array, p: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).setUint32(0, p, false);
const text = (t: string) => new Response(t, { headers: { "content-type": "text/plain; charset=utf-8" } });

function closeGuests(room: Room) {
  const closure = JSON.stringify({ t: "room-closed" });
  for (const g of room.guests.values()) { g.send(closure); g.close(4001, "room closed"); }
}

const server = Bun.serve<SocketData>({
  port: PORT,
  fetch(req, srv) {
    const url = new URL(req.url);
    const m = ROOM_PATH_RE.exec(url.pathname);
    if (m) {
      const role = url.searchParams.get("role");
      if (role !== "host" && role !== "guest") return text("role must be host or guest");
      if (srv.upgrade(req, { data: { roomId: m[1]!, role, peerId: 0 } })) return undefined;
      return new Response("websocket upgrade required", { status: 426 });
    }
    if (url.pathname === "/healthz") return text("ok");
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    let p: string;
    try {
      p = decodeURIComponent(url.pathname);
    } catch {
      return new Response("bad path", { status: 400 });
    }
    if (p.includes("..")) return new Response("bad path", { status: 400 });
    if (p === "/" || p === "") p = "/index.html";
    const file = Bun.file(DIST + p);
    return file.exists().then((ok) => ok ? new Response(file) : new Response(Bun.file(DIST + "/index.html")));
  },
  websocket: {
    maxPayloadLength: MAX_FRAME_BYTES,
    open(ws) {
      const { roomId, role } = ws.data;
      if (role === "host") {
        if (rooms.has(roomId)) { ws.close(4009, "a host is already connected for this room"); return; }
        if (rooms.size >= MAX_ROOMS) { ws.close(1013, "relay busy"); return; }
        rooms.set(roomId, { host: ws, guests: new Map(), nextPeerId: 1 });
        return;
      }
      const room = rooms.get(roomId);
      if (!room) { ws.close(4004, "no such room"); return; }
      if (room.guests.size >= MAX_GUESTS) { ws.close(1013, "room full"); return; }
      const peerId = room.nextPeerId++;
      ws.data.peerId = peerId;
      room.guests.set(peerId, ws);
      room.host.send(JSON.stringify({ t: "peer-joined", peer: peerId }));
    },
    message(ws, msg) {
      if (typeof msg === "string") return;
      const room = rooms.get(ws.data.roomId);
      if (!room) return;
      const buf = new Uint8Array(msg);
      if (buf.byteLength < 4) return;
      if (ws.data.role === "host") {
        const peerId = peerOf(buf);
        if (peerId === 0) { for (const g of room.guests.values()) g.send(msg); }
        else room.guests.get(peerId)?.send(msg);
        return;
      }
      setPeer(buf, ws.data.peerId);
      room.host.send(buf);
    },
    close(ws) {
      const { roomId, role, peerId } = ws.data;
      const room = rooms.get(roomId);
      if (!room) return;
      if (role === "host") {
        if (room.host !== ws) return;
        rooms.delete(roomId);
        closeGuests(room);
        room.guests.clear();
        return;
      }
      if (room.guests.delete(peerId)) room.host.send(JSON.stringify({ t: "peer-left", peer: peerId }));
    },
  },
});

// reverse proxy's nginx defaults to proxy_read_timeout 90s and closes idle WebSockets; Bun.serve
// also has a 120s idleTimeout. Browsers and the omp host auto-pong WebSocket pings, so a
// 30s ping keeps both sides of the proxy and the Bun socket alive without app traffic.
function ping(ws: Sock) {
  try {
    if (typeof ws.ping === "function") ws.ping();
  } catch {
    // socket already closing; close handler cleans up
  }
}
const heartbeat = Number.isFinite(HEARTBEAT_MS) && HEARTBEAT_MS >= 5000
  ? setInterval(() => {
      for (const r of rooms.values()) {
        ping(r.host);
        for (const g of r.guests.values()) ping(g);
      }
    }, HEARTBEAT_MS)
  : null;

const shutdown = () => { if (heartbeat) clearInterval(heartbeat); for (const r of rooms.values()) { closeGuests(r); r.host.close(1001, "relay shutting down"); } rooms.clear(); server.stop(true); process.exit(0); };
process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
console.log(`collab relay on :${PORT}, static from ${DIST}`);
