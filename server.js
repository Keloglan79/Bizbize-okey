const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const root = __dirname;
const port = process.env.PORT || 8787;
const rooms = new Map();
const crypto = require("crypto");
const newToken = () => crypto.randomBytes(12).toString("hex");
// A player whose connection drops (phone locked, app switched) can come back to the same seat
// with their token. Guests and the host both get 15 minutes to come back.
const GUEST_GRACE_MS = 15 * 60 * 1000;
const HOST_GRACE_MS = 15 * 60 * 1000;
function closeRoom(room, text) {
  if (text) broadcast(room, { t: "error", text, closed: true });
  clearTimeout(room.hostTimer);
  rooms.delete(room.code);
}
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".json": "application/json"
};

function roomOf(code) {
  return rooms.get(String(code || "").toUpperCase());
}
function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function broadcast(room, msg, except) {
  const data = JSON.stringify(msg);
  for (const p of room.players) {
    if (p.ws !== except && p.ws.readyState === 1) p.ws.send(data);
  }
}
// Names are shown to everyone at the table: keep them short and free of HTML characters.
function cleanName(s, fallback) {
  const v = String(s || "").replace(/[<>&"'`]/g, "").replace(/\s+/g, " ").trim().slice(0, 12);
  return v || fallback;
}
function sendRoster(room, except) {
  room.players.forEach(p => {
    if (p.ws !== except) send(p.ws, { t: "roster", players: roster(room, p.ws === room.host) });
  });
}
function roster(room, withTokens) {
  if (withTokens) return room.players.map(p => ({ seat: p.seat, name: p.name, avatar: p.avatar, token: p.token }));
  return room.players.map(p => ({ seat: p.seat, name: p.name, avatar: p.avatar }));
}

const server = http.createServer((req, res) => {
  let url;
  // A malformed address (e.g. "/%E0%A4%A") used to throw here and crash the whole server.
  try { url = decodeURIComponent(req.url.split("?")[0]); } catch { return res.writeHead(400).end("bad request"); }
  if (url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
  }
  // Android uygulaması (TWA) için site doğrulama dosyası: .well-known/assetlinks.json
  if (url === "/.well-known/assetlinks.json") {
    return fs.readFile(path.join(root, ".well-known", "assetlinks.json"), (err, data) => {
      if (err) return res.writeHead(404).end("not found");
      res.writeHead(200, { "Content-Type": "application/json" }).end(data);
    });
  }
  const file = path.normalize(path.join(root, url === "/" ? "index.html" : url));
  if (!file.startsWith(root + path.sep)) return res.writeHead(403).end();
  // Only serve the game files, not server.js, package.json or node_modules.
  const rel = path.relative(root, file);
  if (rel.startsWith("node_modules") || rel.startsWith(".") || !types[path.extname(file)] || rel === "package.json" || rel === "server.js") return res.writeHead(404).end("not found");
  fs.readFile(file, (err, buf) => {
    if (err) return res.writeHead(404).end("not found");
    res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
    res.end(buf);
  });
});

const wss = new WebSocketServer({ server });
wss.on("connection", (ws) => {
  ws.room = null;
  ws.alive = true;
  ws.on("pong", () => { ws.alive = true; });
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.t === "create") {
      if (ws.room) return send(ws, { t: "error", text: "Zaten bir masadasın." });
      let code;
      do { code = Math.random().toString(36).slice(2, 6).toUpperCase(); } while (code.length < 4 || rooms.has(code));
      const token = newToken();
      const room = { code, players: [{ ws, seat: 0, name: cleanName(msg.name, "Kurucu"), avatar: cleanName(msg.avatar, ""), token }], host: ws, hostToken: token, away: new Map() };
      rooms.set(code, room);
      ws.room = code;
      ws.seat = 0;
      send(ws, { t: "room", code, seat: 0, host: true, token, players: roster(room, true) });
    }
    if (msg.t === "join") {
      if (ws.room) return send(ws, { t: "error", text: "Zaten bir masadasın." });
      const room = roomOf(msg.code);
      if (!room) return send(ws, { t: "error", text: "Oda yok." });
      if (room.players.length >= 4) return send(ws, { t: "error", text: "Masa dolu." });
      // Seat 0 stays reserved for the host while the host is reconnecting.
      const seat = [1, 2, 3].find(n => !room.players.some(p => p.seat === n));
      if (seat == null) return send(ws, { t: "error", text: "Masa dolu." });
      const token = newToken();
      room.players.push({ ws, seat, name: cleanName(msg.name, "Oyuncu"), avatar: cleanName(msg.avatar, ""), token });
      ws.room = room.code;
      ws.seat = seat;
      send(ws, { t: "room", code: room.code, seat, host: false, token, players: roster(room) });
      sendRoster(room, ws);
    }
    if (msg.t === "ping") return send(ws, { t: "pong" });
    if (msg.t === "resume") {
      // Coming back after the connection dropped.
      const room = roomOf(msg.code);
      // noRoom: the server may have restarted; the host will rebuild the table, guests keep trying.
      if (!room) return send(ws, { t: "error", text: "Masa sunucuda bulunamadı.", resumeFailed: true, noRoom: true });
      const token = String(msg.token || "");
      let p = room.players.find(x => x.token === token);
      if (p) {
        // The old connection may still look alive: replace it quietly.
        if (p.ws !== ws) { p.ws.replaced = true; try { p.ws.terminate(); } catch {} }
        p.ws = ws;
      } else {
        const back = room.away.get(token);
        if (!back) return send(ws, { t: "error", text: "Masaya geri dönülemedi.", resumeFailed: true });
        room.away.delete(token);
        let seat = back.seat;
        if (room.players.some(x => x.seat === seat)) seat = [1, 2, 3].find(n => !room.players.some(x => x.seat === n));
        if (seat == null) return send(ws, { t: "error", text: "Masa dolu.", resumeFailed: true });
        p = { ws, seat, name: back.name, avatar: back.avatar, token };
        room.players.push(p);
      }
      ws.room = room.code;
      ws.seat = p.seat;
      const isHost = token === room.hostToken;
      if (isHost) {
        room.host = ws;
        clearTimeout(room.hostTimer);
        room.hostTimer = null;
        broadcast(room, { t: "hostBack" }, ws);
      }
      send(ws, { t: "room", code: room.code, seat: p.seat, host: isHost, token, resumed: true, players: roster(room, isHost) });
      sendRoster(room, ws);
      broadcast(room, { t: "rejoined", seat: p.seat }, ws);
      return;
    }
    if (msg.t === "leave") {
      // Left on purpose ("Çık"): no waiting.
      const room = roomOf(ws.room);
      if (!room) return;
      ws.leftOnPurpose = true;
      if (room.host === ws) return closeRoom(room, "Masayı açan oyundan çıktı. Masa kapandı.");
      room.players = room.players.filter(p => p.ws !== ws);
      ws.room = null;
      sendRoster(room);
      return;
    }
    if (msg.t === "recreate") {
      // After a server restart (Render can restart free services at any time) the table is gone from
      // the server, but the game is still on the host's phone. The host rebuilds the table with the
      // same code, and the guests' seats are kept free for them with their old return tokens.
      const code = String(msg.code || "").toUpperCase();
      const token = String(msg.token || "");
      if (!/^[A-Z0-9]{4,8}$/.test(code) || token.length < 16) return send(ws, { t: "error", text: "Masa yeniden kurulamadı.", resumeFailed: true });
      if (rooms.has(code)) return send(ws, { t: "error", text: "Bu masa kodu başka bir masada kullanılıyor.", resumeFailed: true });
      const room = { code, players: [{ ws, seat: 0, name: cleanName(msg.name, "Kurucu"), avatar: cleanName(msg.avatar, ""), token }], host: ws, hostToken: token, away: new Map() };
      (Array.isArray(msg.guests) ? msg.guests : []).slice(0, 3).forEach(g => {
        const seat = Number(g.seat);
        if (![1, 2, 3].includes(seat) || typeof g.token !== "string" || g.token.length < 16) return;
        room.away.set(g.token, { seat, name: cleanName(g.name, "Oyuncu"), avatar: cleanName(g.avatar, ""), until: Date.now() + GUEST_GRACE_MS });
      });
      rooms.set(code, room);
      ws.room = code;
      ws.seat = 0;
      send(ws, { t: "room", code, seat: 0, host: true, token, resumed: true, players: roster(room, true) });
      return;
    }
    if (msg.t === "state") {
      // Only the host decides the game state.
      const room = roomOf(ws.room);
      if (!room || room.host !== ws) return;
      broadcast(room, msg, ws);
    }
    if (msg.t === "act") {
      // Moves go only to the host, who checks and applies them.
      const room = roomOf(ws.room);
      if (!room || room.host === ws || !room.host) return;
      send(room.host, Object.assign({}, msg, { seat: ws.seat }));
    }
    if (msg.t === "signal") {
      const room = roomOf(ws.room);
      if (!room) return;
      const target = room.players.find(p => p.seat === msg.to);
      if (target) send(target.ws, { t: "signal", from: ws.seat, data: msg.data });
    }
    if (msg.t === "talk") {
      const room = roomOf(ws.room);
      if (!room) return;
      if (msg.on && room.talker != null && room.talker !== ws.seat) {
        return send(ws, { t: "talk", ok: false, talker: room.talker });
      }
      room.talker = msg.on ? ws.seat : (room.talker === ws.seat ? null : room.talker);
      const out = { t: "talk", seat: ws.seat, on: !!msg.on, talker: room.talker };
      broadcast(room, out);
      send(ws, out);
    }
  });
  ws.on("close", () => {
    if (ws.replaced) return;            // this player already came back on a new connection
    const room = roomOf(ws.room);
    if (!room) return;
    const me = room.players.find(p => p.ws === ws);
    room.players = room.players.filter(p => p.ws !== ws);
    if (me && !ws.leftOnPurpose) room.away.set(me.token, { seat: me.seat, name: me.name, avatar: me.avatar, until: Date.now() + GUEST_GRACE_MS });
    if (room.talker === ws.seat) {
      room.talker = null;
      broadcast(room, { t: "talk", seat: ws.seat, on: false, talker: null });
    }
    if (room.host === ws) {
      // The game lives in the host's browser. Wait for the host to come back before closing the table.
      room.host = null;
      broadcast(room, { t: "hostAway" });
      clearTimeout(room.hostTimer);
      room.hostTimer = setTimeout(() => closeRoom(room, "Masayı açan geri dönmedi. Masa kapandı."), HOST_GRACE_MS);
      return;
    }
    if (!room.players.length && !room.host) return;   // host's timer will close it
    sendRoster(room);
  });
});

// Forget guests who did not come back in time.
setInterval(() => {
  const now = Date.now();
  rooms.forEach(room => room.away.forEach((v, k) => { if (v.until < now) room.away.delete(k); }));
}, 60000);
// Phones that lock or lose signal often don't close the connection properly.
// Ping every 15 s; a connection that doesn't answer is closed, so the host sees the player leave
// and a bot takes over their hand.
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.alive === false) return ws.terminate();
    ws.alive = false;
    try { ws.ping(); } catch {}
  });
}, 15000);

server.listen(port, () => console.log("Bizbize Okey " + port));
