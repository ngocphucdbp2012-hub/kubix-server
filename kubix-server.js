/**
 * KUBIX - WebSocket Server
 * 
 * Setup:
 *   npm install ws
 *   node kubix-server.js
 * 
 * Free deploy: https://railway.app or https://render.com
 */

const { WebSocketServer, WebSocket } = require('ws');
const http = require('http');

const PORT = process.env.PORT || 8080;

// ── State ──────────────────────────────────────────────────────────────────
const worlds  = new Map(); // id → world
const players = new Map(); // ws → player
const rooms   = new Map(); // worldId → Set<ws>

let worldCounter  = 1;
let playerCounter = 1;

function makeWorld(name, desc, ownerId, ownerName) {
  const id = 'w' + (worldCounter++);
  return {
    id, name, desc,
    ownerId, ownerName,
    admins: [ownerId],
    blocks: {},          // "x,y,z" → { color }
    spawn: { x:0, y:1, z:0 },
    goal: null,
    isPublic: false,
    friends: [],         // userIds allowed when private
    blocked: [],         // blocked userIds
    likes: [],
    favs: [],
    visits: 0,
    playSeconds: {},     // userId → seconds
    createdAt: Date.now(),
  };
}

// ── HTTP health check ──────────────────────────────────────────────────────
const server = http.createServer((_, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, worlds: worlds.size, players: players.size }));
});

// ── WebSocket ──────────────────────────────────────────────────────────────
const wss = new WebSocketServer({ server });

wss.on('connection', ws => {
  const p = {
    id: 'p' + (playerCounter++),
    username: null,
    worldId: null,
    pos: { x:0, y:1, z:0 },
    rot: 0,
    skin: { preset: 0, colors: {} },
    friends: [],
    sessionStart: null,
  };
  players.set(ws, p);
  send(ws, { t: 'welcome', id: p.id });

  ws.on('message', raw => {
    try { handle(ws, p, JSON.parse(raw)); }
    catch { send(ws, { t: 'err', msg: 'bad json' }); }
  });

  ws.on('close', () => {
    if (p.worldId) leaveRoom(ws, p);
    players.delete(ws);
  });
});

// ── Handler ────────────────────────────────────────────────────────────────
function handle(ws, p, m) {
  switch (m.t) {

  // Auth
  case 'auth':
    p.username = clean(m.name).slice(0, 20) || 'Player';
    if (m.skin) p.skin = m.skin;
    send(ws, { t: 'auth_ok', id: p.id, username: p.username });
    break;

  // Worlds list
  case 'worlds':
    send(ws, { t: 'worlds', list: publicWorlds() });
    break;

  // My worlds
  case 'my_worlds':
    send(ws, { t: 'my_worlds', list: [...worlds.values()].filter(w => w.ownerId === p.id).map(summary) });
    break;

  // Create world
  case 'create': {
    const w = makeWorld(clean(m.name) || 'My World', clean(m.desc) || '', p.id, p.username);
    worlds.set(w.id, w);
    send(ws, { t: 'created', world: w });
    break;
  }

  // Save world (owner/admin)
  case 'save': {
    const w = worlds.get(m.id);
    if (!w || !isAdmin(p, w)) return send(ws, { t: 'err', msg: 'no permission' });
    if (m.blocks !== undefined) w.blocks = m.blocks;
    if (m.spawn)  w.spawn = m.spawn;
    if (m.goal !== undefined) w.goal = m.goal;
    if (m.name)  w.name = clean(m.name);
    if (m.desc !== undefined) w.desc = clean(m.desc);
    broadcast(w.id, { t: 'world_updated', world: w });
    send(ws, { t: 'saved' });
    break;
  }

  // Publish / unpublish
  case 'publish': {
    const w = worlds.get(m.id);
    if (!w || w.ownerId !== p.id) return send(ws, { t: 'err', msg: 'no permission' });
    w.isPublic = !!m.pub;
    send(ws, { t: 'publish_ok', isPublic: w.isPublic });
    break;
  }

  // Add friend (by username)
  case 'add_friend': {
    const target = [...players.values()].find(x => x.username === m.name);
    if (!target) return send(ws, { t: 'err', msg: 'user not found' });
    if (!p.friends.includes(target.id)) p.friends.push(target.id);
    if (!target.friends.includes(p.id)) target.friends.push(p.id);
    send(ws, { t: 'friend_added', id: target.id, name: target.username });
    break;
  }

  // Like
  case 'like': {
    const w = worlds.get(m.id);
    if (!w) return;
    toggle(w.likes, p.id);
    send(ws, { t: 'liked', count: w.likes.length, active: w.likes.includes(p.id) });
    break;
  }

  // Favourite
  case 'fav': {
    const w = worlds.get(m.id);
    if (!w) return;
    toggle(w.favs, p.id);
    send(ws, { t: 'faved', count: w.favs.length, active: w.favs.includes(p.id) });
    break;
  }

  // Join world
  case 'join': {
    const w = worlds.get(m.id);
    if (!w) return send(ws, { t: 'err', msg: 'world not found' });
    if (w.blocked.includes(p.id)) return send(ws, { t: 'err', msg: 'you are blocked' });
    if (!w.isPublic && w.ownerId !== p.id && !w.friends.includes(p.id) && !p.friends.some(f => f === w.ownerId))
      return send(ws, { t: 'err', msg: 'private world' });

    if (p.worldId) leaveRoom(ws, p);
    p.worldId = w.id;
    p.pos = { ...w.spawn };
    p.sessionStart = Date.now();
    w.visits++;

    if (!rooms.has(w.id)) rooms.set(w.id, new Set());
    rooms.get(w.id).add(ws);

    send(ws, { t: 'joined', world: w, pos: p.pos });

    // send existing players
    const others = [...rooms.get(w.id)]
      .filter(c => c !== ws)
      .map(c => pInfo(players.get(c)));
    send(ws, { t: 'players', list: others });

    broadcast(w.id, { t: 'p_join', player: pInfo(p) }, ws);
    break;
  }

  // Leave
  case 'leave':
    if (p.worldId) leaveRoom(ws, p);
    break;

  // Move
  case 'move':
    p.pos = m.pos;
    p.rot = m.rot;
    broadcast(p.worldId, { t: 'p_move', id: p.id, pos: m.pos, rot: m.rot }, ws);
    break;

  // Place block
  case 'block_add': {
    const w = worlds.get(p.worldId);
    if (!w) return;
    const key = `${m.x},${m.y},${m.z}`;
    w.blocks[key] = { color: m.color };
    broadcast(p.worldId, { t: 'block_add', x: m.x, y: m.y, z: m.z, color: m.color });
    break;
  }

  // Remove block
  case 'block_del': {
    const w = worlds.get(p.worldId);
    if (!w) return;
    delete w.blocks[`${m.x},${m.y},${m.z}`];
    broadcast(p.worldId, { t: 'block_del', x: m.x, y: m.y, z: m.z });
    break;
  }

  // Chat
  case 'chat':
    broadcast(p.worldId, { t: 'chat', name: p.username, text: clean(m.text).slice(0, 150) });
    break;

  // Kick (owner/admin)
  case 'kick': {
    const w = worlds.get(p.worldId);
    if (!w || !isAdmin(p, w)) return;
    const target = [...players.entries()].find(([, x]) => x.id === m.id);
    if (target) {
      send(target[0], { t: 'kicked' });
      leaveRoom(target[0], target[1]);
    }
    break;
  }

  // Block player (owner/admin)
  case 'block_user': {
    const w = worlds.get(p.worldId);
    if (!w || !isAdmin(p, w)) return;
    if (!w.blocked.includes(m.id)) w.blocked.push(m.id);
    // also kick them
    const target = [...players.entries()].find(([, x]) => x.id === m.id);
    if (target) { send(target[0], { t: 'kicked', reason: 'blocked' }); leaveRoom(target[0], target[1]); }
    send(ws, { t: 'blocked_ok', userId: m.id });
    break;
  }

  // Unblock
  case 'unblock': {
    const w = worlds.get(m.worldId);
    if (!w || !isAdmin(p, w)) return;
    w.blocked = w.blocked.filter(id => id !== m.id);
    send(ws, { t: 'unblocked_ok', userId: m.id });
    break;
  }

  case 'ping':
    send(ws, { t: 'pong' });
    break;
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────
function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN)
    ws.send(JSON.stringify(data));
}

function broadcast(worldId, data, exclude) {
  const room = rooms.get(worldId);
  if (!room) return;
  const msg = JSON.stringify(data);
  for (const ws of room)
    if (ws !== exclude && ws.readyState === WebSocket.OPEN)
      ws.send(msg);
}

function leaveRoom(ws, p) {
  const w = worlds.get(p.worldId);
  if (w && p.sessionStart) {
    const s = Math.floor((Date.now() - p.sessionStart) / 1000);
    w.playSeconds[p.id] = (w.playSeconds[p.id] || 0) + s;
    p.sessionStart = null;
  }
  const room = rooms.get(p.worldId);
  if (room) { room.delete(ws); if (!room.size) rooms.delete(p.worldId); }
  broadcast(p.worldId, { t: 'p_leave', id: p.id });
  p.worldId = null;
}

function isAdmin(p, w) { return w.ownerId === p.id || w.admins.includes(p.id); }
function toggle(arr, id) { const i = arr.indexOf(id); i === -1 ? arr.push(id) : arr.splice(i, 1); }
function clean(s) { return typeof s === 'string' ? s.replace(/[<>]/g, '').trim() : ''; }
function pInfo(p) { return p ? { id: p.id, name: p.username, pos: p.pos, rot: p.rot, skin: p.skin } : null; }

function summary(w) {
  return {
    id: w.id, name: w.name, desc: w.desc,
    owner: w.ownerName, isPublic: w.isPublic,
    likes: w.likes.length, favs: w.favs.length,
    visits: w.visits,
    online: rooms.get(w.id)?.size || 0,
    playTime: Object.values(w.playSeconds).reduce((a,b) => a+b, 0),
  };
}

function publicWorlds() {
  return [...worlds.values()]
    .filter(w => w.isPublic)
    .map(summary)
    .sort((a, b) => (b.online*10 + b.likes*3 + b.favs*5 + b.playTime/60) - (a.online*10 + a.likes*3 + a.favs*5 + a.playTime/60));
}

server.listen(PORT, () => console.log(`Kubix server running on port ${PORT}`));
