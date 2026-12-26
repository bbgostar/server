import http from 'http';
import crypto from 'crypto';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 10000);
const MAX_HUMANS = 30;
const MIN_HUMANS_TO_START = 5;
const BOT_COUNT = 10;
const PRE_MATCH_COUNTDOWN = 15;
const VICTORY_RESET_SECONDS = 5;
const DAY_CYCLE_SECONDS = 240; // полный цикл день -> закат -> ночь

const TIME_MODES = ['DAY', 'SUNSET', 'NIGHT'];

const LEET_MAP = {
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '@': 'a',
  '$': 's', '5': 's', '7': 't', '!': 'i', 'ё': 'е',
};

const BLOCKED_ROOTS = [
  'хуй', 'пизд', 'ебан', 'ебат', 'ебл', 'бляд', 'блят', 'мудак', 'мудил',
  'долбоеб', 'долбоёб', 'шлюх', 'гандон', 'сук', 'сучк', 'pidor', 'fuck',
  'shit', 'bitch', 'cunt', 'nigger', 'faggot', 'whore', 'slut', 'retard',
  'nazi', 'hitler', 'зек', 'ауе',
];

function sanitizeNick(raw, id) {
  const cleaned = String(raw || '')
    .replace(/[^\p{L}\p{N}_\- ]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);

  if (cleaned.length < 2) {
    return `Player_${String(id).slice(-4).toUpperCase()}`;
  }

  const normalized = cleaned
    .toLowerCase()
    .split('')
    .map((c) => LEET_MAP[c] ?? c)
    .join('')
    .replace(/[^a-zа-я0-9]/gi, '')
    .replace(/(.)\1+/g, '$1');

  if (BLOCKED_ROOTS.some((r) => normalized.includes(r))) {
    return `Player_${String(id).slice(-4).toUpperCase()}`;
  }
  return cleaned;
}

const clients = new Map();

const bots = Array.from({ length: BOT_COUNT }, (_, i) => ({
  id: `bot_${i + 1}`,
  name: `Bot_${i + 1}`,
  isBot: true,
  alive: true,
  spectator: false,
  x: (i - BOT_COUNT / 2) * 3,
  y: 0,
  z: 0,
  yaw: 0,
  emote: null,
}));

let phase = 'PRE_MATCH'; // PRE_MATCH | COUNTDOWN | BUS | IN_MATCH | VICTORY_RESET
let countdown = PRE_MATCH_COUNTDOWN;
let matchSeed = Date.now();
let matchStartedAt = null;
let victoryTimer = null;
let dayProgress = 0; // 0..1
let timeIndex = 0;

function updateServerTime(dtSeconds) {
  dayProgress = (dayProgress + dtSeconds / DAY_CYCLE_SECONDS) % 1;
  if (dayProgress < 0.55) timeIndex = 0;       // DAY
  else if (dayProgress < 0.8) timeIndex = 1;  // SUNSET
  else timeIndex = 2;                         // NIGHT
}

function serializePlayers() {
  const humans = Array.from(clients.values()).map((p) => ({
    id: p.id,
    name: p.name,
    isBot: false,
    alive: p.alive,
    spectator: p.spectator,
    x: p.x,
    y: p.y,
    z: p.z,
    yaw: p.yaw,
    emote: p.emote,
  }));
  return [...humans, ...bots];
}

function getRoomStatePayload() {
  const matchElapsedSec =
    (phase === 'BUS' || phase === 'IN_MATCH') && matchStartedAt
      ? Math.floor((Date.now() - matchStartedAt) / 1000)
      : 0;

  return {
    type: 'ROOM_STATE',
    phase,
    countdown: phase === 'COUNTDOWN' ? countdown : null,
    timeOfDay: TIME_MODES[timeIndex],
    dayProgress: Number(dayProgress.toFixed(4)),
    matchElapsedSec,
    humanCount: clients.size,
    botCount: bots.length,
    minHumans: MIN_HUMANS_TO_START,
    maxHumans: MAX_HUMANS,
    matchSeed,
    players: serializePlayers(),
  };
}

function broadcast(payload) {
  const raw = JSON.stringify(payload);
  for (const client of clients.values()) {
    if (client.ws && client.ws.readyState === 1) {
      try {
        client.ws.send(raw);
      } catch {}
    }
  }
}

function broadcastRoomState() {
  broadcast(getRoomStatePayload());
}

function resetBotsForMatch() {
  for (const b of bots) {
    b.alive = true;
    b.spectator = false;
  }
}

function removeClient(id, reason = 'CLOSE') {
  const leaving = clients.get(id);
  if (!leaving) return;
  clients.delete(id);
  console.log('[LEAVE]', id, leaving.name, reason, 'humans:', clients.size);
  broadcast({ type: 'PLAYER_LEFT', id, name: leaving.name });

  if (phase === 'COUNTDOWN' && clients.size < MIN_HUMANS_TO_START) {
    phase = 'PRE_MATCH';
    countdown = PRE_MATCH_COUNTDOWN;
  }
  broadcastRoomState();
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(
    JSON.stringify({
      ok: true,
      phase,
      timeOfDay: TIME_MODES[timeIndex],
      humans: clients.size,
      bots: bots.length,
    })
  );
});

const wss = new WebSocketServer({ server });

// Тик лобби и старта матча
setInterval(() => {
  if (phase === 'PRE_MATCH') {
    if (clients.size >= MIN_HUMANS_TO_START) {
      phase = 'COUNTDOWN';
      countdown = PRE_MATCH_COUNTDOWN;
      broadcastRoomState();
    }
    return;
  }

  if (phase === 'COUNTDOWN') {
    if (clients.size < MIN_HUMANS_TO_START) {
      phase = 'PRE_MATCH';
      countdown = PRE_MATCH_COUNTDOWN;
      broadcastRoomState();
      return;
    }
    countdown -= 1;
    if (countdown <= 0) {
      phase = 'BUS';
      matchSeed = Date.now();
      matchStartedAt = Date.now();
      resetBotsForMatch();
      for (const p of clients.values()) {
        p.alive = true;
        p.spectator = false;
      }
      broadcast({ type: 'START_BUS', matchSeed });
      broadcastRoomState();
      setTimeout(() => {
        if (phase === 'BUS') {
          phase = 'IN_MATCH';
          broadcastRoomState();
        }
      }, 6000);
    } else {
      broadcastRoomState();
    }
  }
}, 1000);

// Единое время суток и рассылка мира в предматче и в бою
setInterval(() => {
  updateServerTime(0.1);
  if (clients.size === 0) return;
  broadcastRoomState();
}, 100);

wss.on('connection', (ws, req) => {
  const id = crypto.randomUUID().slice(0, 8);
  console.log('[WS OPEN]', id, req.headers['x-forwarded-for'] || '');

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }

    if (msg.type === 'JOIN') {
      if (clients.size >= MAX_HUMANS) {
        ws.send(JSON.stringify({ type: 'ROOM_FULL' }));
        return;
      }
      const inProgress = phase === 'BUS' || phase === 'IN_MATCH' || phase === 'VICTORY_RESET';
      const safeName = sanitizeNick(msg.name, id);
      const player = {
        id,
        ws,
        name: safeName,
        isBot: false,
        alive: !inProgress,
        spectator: inProgress,
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
        emote: null,
      };
      clients.set(id, player);
      console.log('[JOIN]', id, safeName, 'spectator:', inProgress, 'humans:', clients.size);

      ws.send(JSON.stringify({ type: 'WELCOME', id }));
      ws.send(JSON.stringify({ type: 'NICKNAME_RESULT', ok: true, name: safeName }));
      broadcast({ type: 'PLAYER_JOINED', id, name: safeName, spectator: inProgress });
      broadcastRoomState();
      return;
    }

    const player = clients.get(id);
    if (!player) return;

    if (msg.type === 'SET_NICKNAME') {
      player.name = sanitizeNick(msg.name, id);
      ws.send(JSON.stringify({ type: 'NICKNAME_RESULT', ok: true, name: player.name }));
      broadcastRoomState();
      return;
    }

    if (msg.type === 'STATE' && !player.spectator) {
      player.x = Number(msg.x) || 0;
      player.y = Number(msg.y) || 0;
      player.z = Number(msg.z) || 0;
      player.yaw = Number(msg.yaw) || 0;
      player.emote = msg.emote ?? null;
      return;
    }

    if (msg.type === 'REPORT_ELIMINATION') {
      const victimClient = clients.get(msg.victimId);
      const victimBot = bots.find((b) => b.id === msg.victimId);
      if (victimClient) victimClient.alive = false;
      if (victimBot) victimBot.alive = false;

      broadcast({
        type: 'KILL_FEED',
        entry: {
          id: crypto.randomUUID().slice(0, 8),
          killerName: player.name,
          victimName: victimClient?.name || victimBot?.name || 'Bot',
          weapon: String(msg.weapon || 'AR'),
        },
      });
      broadcastRoomState();
      return;
    }

    if (msg.type === 'PLAYER_WON' && !victoryTimer) {
      const winner = clients.get(msg.winnerId) || player;
      phase = 'VICTORY_RESET';
      matchStartedAt = null;
      console.log('[VICTORY]', winner.name, 'reset in', VICTORY_RESET_SECONDS, 's');
      broadcast({
        type: 'MATCH_VICTORY',
        winnerName: winner.name,
        resetIn: VICTORY_RESET_SECONDS,
      });
      broadcastRoomState();

      victoryTimer = setTimeout(() => {
        victoryTimer = null;
        phase = 'PRE_MATCH';
        countdown = PRE_MATCH_COUNTDOWN;
        resetBotsForMatch();
        for (const p of clients.values()) {
          p.alive = true;
          p.spectator = false;
        }
        console.log('[RESET] Back to PRE_MATCH');
        broadcastRoomState();
      }, VICTORY_RESET_SECONDS * 1000);
      return;
    }

    if (msg.type === 'LEAVE_ROOM') {
      removeClient(id, 'LEAVE_ROOM');
      try {
        ws.close(1000, 'PLAYER_EXIT');
      } catch {}
    }
  });

  ws.on('close', (code) => {
    console.log('[WS CLOSE]', id, 'code:', code);
    removeClient(id, 'CLOSE');
  });

  ws.on('error', (err) => {
    console.error('[WS ERROR]', id, err?.message || err);
  });
});

server.listen(PORT, () => {
  console.log(`Server started on ${PORT} | bots=${bots.length}, minHumans=${MIN_HUMANS_TO_START}, maxHumans=${MAX_HUMANS}`);
});
