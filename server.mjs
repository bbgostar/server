import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 8080;
const BOT_COUNT = 10;
const MIN_HUMANS = 5;       // минимум живых игроков для отсчёта
const MAX_HUMANS = 30;       // лимит живых игроков в комнате
const COUNTDOWN_SEC = 15;

const wss = new WebSocketServer({ port: PORT });
const humans = new Map(); // id -> { ws, data }

// 10 ботов в пре-лобби (не занимают слоты живых игроков)
const bots = Array.from({ length: BOT_COUNT }, (_, i) => ({
  id: `bot_${i + 1}`,
  name: `Bot_${i + 1}`,
  isBot: true,
  x: (Math.random() - 0.5) * 30,
  y: 0,
  z: (Math.random() - 0.5) * 30,
  yaw: Math.random() * Math.PI * 2,
  emote: null,
}));

let phase = 'PRE_MATCH'; // 'PRE_MATCH' | 'COUNTDOWN' | 'BUS'
let countdown = COUNTDOWN_SEC;
let timer = null;

function broadcast(data) {
  const raw = JSON.stringify(data);
  for (const { ws } of humans.values()) {
    if (ws.readyState === 1) ws.send(raw);
  }
}

function getPlayersList() {
  const humanList = Array.from(humans.values()).map((p) => p.data);
  return [...humanList, ...bots];
}

function sendState() {
  const list = getPlayersList();
  const humanCount = humans.size;
  const botCount = bots.length;

  broadcast({
    type: 'ROOM_STATE',
    phase,
    countdown,
    onlineCount: list.length,       // всего в лобби (люди + боты)
    humanCount,                   // сколько живых игроков
    botCount,                     // сколько ботов (10)
    minHumans: MIN_HUMANS,        // сколько нужно живых игроков (5)
    maxHumans: MAX_HUMANS,        // лимит живых игроков (30)
    players: list,
  });
}

function stopTimer() {
  if (timer) clearInterval(timer);
  timer = null;
  countdown = COUNTDOWN_SEC;
  if (phase === 'COUNTDOWN') phase = 'PRE_MATCH';
}

function checkStart() {
  if (phase !== 'PRE_MATCH') return;
  if (humans.size < MIN_HUMANS) return;

  phase = 'COUNTDOWN';
  countdown = COUNTDOWN_SEC;
  sendState();

  timer = setInterval(() => {
    countdown -= 1;
    if (humans.size < MIN_HUMANS) {
      stopTimer();
      sendState();
      return;
    }
    if (countdown <= 0) {
      clearInterval(timer);
      timer = null;
      phase = 'BUS';
      broadcast({
        type: 'START_BUS',
        matchSeed: Math.floor(Math.random() * 1e6),
        botCount: bots.length,
        humanCount: humans.size,
      });
    }
    sendState();
  }, 1000);
}

// Лёгкое брожение ботов в пре-лобби, чтобы лобби не выглядело мёртвым
setInterval(() => {
  if (phase === 'BUS') return;
  for (const b of bots) {
    b.yaw += (Math.random() - 0.5) * 0.6;
    b.x = Math.max(-28, Math.min(28, b.x + Math.sin(b.yaw) * 0.45));
    b.z = Math.max(-28, Math.min(28, b.z + Math.cos(b.yaw) * 0.45));
  }
}, 250);

wss.on('connection', (ws) => {
  if (humans.size >= MAX_HUMANS) {
    ws.send(JSON.stringify({ type: 'ROOM_FULL', maxHumans: MAX_HUMANS }));
    ws.close(4000, 'Room full');
    return;
  }

  const id = 'p_' + Math.random().toString(36).slice(2, 8);
  humans.set(id, {
    ws,
    data: {
      id,
      name: 'Player',
      isBot: false,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      emote: null,
    },
  });

  ws.send(JSON.stringify({ type: 'WELCOME', id }));
  checkStart();
  sendState();

  ws.on('message', (buf) => {
    try {
      const msg = JSON.parse(buf.toString());
      const p = humans.get(id);
      if (!p) return;
      if (msg.type === 'JOIN') p.data.name = msg.name || p.data.name;
      if (msg.type === 'STATE') {
        p.data.x = msg.x;
        p.data.y = msg.y;
        p.data.z = msg.z;
        p.data.yaw = msg.yaw;
        p.data.emote = msg.emote ?? null;
      }
      if (msg.type === 'BUILD') {
        broadcast({ type: 'BUILD_SYNC', ownerId: id, ...msg.piece });
      }
    } catch {}
  });

  ws.on('close', () => {
    humans.delete(id);
    if (humans.size < MIN_HUMANS && phase === 'COUNTDOWN') {
      stopTimer();
    }
    if (humans.size === 0) {
      stopTimer();
      phase = 'PRE_MATCH';
    }
    sendState();
  });
});

setInterval(() => {
  if (humans.size > 0) sendState();
}, 100);

console.log(`Server started on ${PORT} | bots=${BOT_COUNT}, minHumans=${MIN_HUMANS}, maxHumans=${MAX_HUMANS}`);
// При JOIN:
const inProgress = phase === 'BUS' || phase === 'IN_MATCH';
const safeName = validateNick(msg.name) || `Player_${id.slice(-4)}`;
clients.set(id, { id, ws, name: safeName, alive: !inProgress, spectator: inProgress, x: 0, y: 0, z: 0, yaw: 0 });
ws.send(JSON.stringify({ type: 'WELCOME', id }));
ws.send(JSON.stringify({ type: 'NICKNAME_RESULT', ok: true, name: safeName }));
broadcast({ type: 'PLAYER_JOINED', id, name: safeName, spectator: inProgress });
broadcastRoomState();

// При LEAVE_ROOM / close (только этот игрок):
const leaving = clients.get(id);
clients.delete(id);
if (leaving) {
  broadcast({ type: 'PLAYER_LEFT', id, name: leaving.name });
  broadcastRoomState();
}

// При PLAYER_WON (победа одного игрока -> 5 сек отсчёт -> авто-возврат в PRE_MATCH):
if (!victoryTimer) {
  phase = 'VICTORY_RESET';
  broadcast({ type: 'MATCH_VICTORY', winnerName: winner.name, resetIn: 5 });
  victoryTimer = setTimeout(() => {
    victoryTimer = null;
    phase = 'PRE_MATCH';
    countdown = 15;
    for (const p of clients.values()) { p.alive = true; p.spectator = false; }
    broadcastRoomState();
  }, 5000);
}
wss.on('connection', (ws, req) => {
  const id = crypto.randomUUID().slice(0, 8);
  console.log('[WS OPEN]', id, req.headers['x-forwarded-for'] || '');

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }

    if (msg.type === 'JOIN') {
      const player = clients.get(id);
      console.log('[JOIN]', id, player?.name, 'humans:', clients.size);
    }
    if (msg.type === 'LEAVE_ROOM') {
      console.log('[LEAVE]', id, 'humans:', clients.size);
    }
  });

  ws.on('close', (code) => {
    console.log('[WS CLOSE]', id, 'code:', code, 'humans:', clients.size);
  });
});
