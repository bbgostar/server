import http from 'http';
import crypto from 'crypto';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 10000);
const MAX_HUMANS = 30;
const MIN_HUMANS_TO_START = 5;
const BOT_COUNT = 10;
const PRE_MATCH_COUNTDOWN = 15;
const BUS_DURATION_SEC = 18;
const VICTORY_RESET_SECONDS = 5;
const DAY_CYCLE_SECONDS = 240;

const TIME_MODES = ['DAY', 'SUNSET', 'NIGHT'];

const WEAPON_DAMAGE = {
  AR: 24,
  SMG: 16,
  SHOTGUN: 55,
  SNIPER: 90,
};

const SHIELD_ITEMS = {
  MINI: { amount: 25, durationMs: 2000, cap: 50 },
  BIG: { amount: 50, durationMs: 4000, cap: 100 },
  MEDKIT: { healHp: 50, durationMs: 3500 },
};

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

function clampNum(v, min, max, fallback = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function createBusRoute(seed) {
  const angle = ((seed % 360) * Math.PI) / 180;
  const radius = 140;
  const start = {
    x: Number((-Math.cos(angle) * radius).toFixed(2)),
    y: 95,
    z: Number((-Math.sin(angle) * radius).toFixed(2)),
  };
  const end = {
    x: Number((Math.cos(angle) * radius).toFixed(2)),
    y: 95,
    z: Number((Math.sin(angle) * radius).toFixed(2)),
  };
  return { start, end, durationSec: BUS_DURATION_SEC };
}

const clients = new Map();

const bots = Array.from({ length: BOT_COUNT }, (_, i) => ({
  id: `bot_${i + 1}`,
  name: `Bot_${i + 1}`,
  isBot: true,
  alive: true,
  spectator: false,
  inBus: false,
  dropping: false,
  hp: 100,
  shield: 0,
  maxShield: 100,
  x: (i - BOT_COUNT / 2) * 3,
  y: 0,
  z: 0,
  yaw: 0,
  pitch: 0,
  speed: 0,
  grounded: true,
  crouching: false,
  aiming: false,
  firing: false,
  emote: null,
  action: null,
}));

let phase = 'PRE_MATCH'; // PRE_MATCH | COUNTDOWN | BUS | IN_MATCH | VICTORY_RESET
let countdown = PRE_MATCH_COUNTDOWN;
let matchSeed = Date.now();
let matchStartedAt = null;
let busRoute = createBusRoute(matchSeed);
let busStartTime = 0;
let busProgress = 0;
let victoryTimer = null;
let matchEnded = false;
let dayProgress = 0;
let timeIndex = 0;

function getBusPosition(progress) {
  const p = clampNum(progress, 0, 1, 0);
  return {
    x: busRoute.start.x + (busRoute.end.x - busRoute.start.x) * p,
    y: busRoute.start.y + (busRoute.end.y - busRoute.start.y) * p,
    z: busRoute.start.z + (busRoute.end.z - busRoute.start.z) * p,
  };
}

function updateServerTime(dtSeconds) {
  dayProgress = (dayProgress + dtSeconds / DAY_CYCLE_SECONDS) % 1;
  if (dayProgress < 0.55) timeIndex = 0;
  else if (dayProgress < 0.8) timeIndex = 1;
  else timeIndex = 2;
}

function resetEntitiesForMatch() {
  matchEnded = false;
  for (const b of bots) {
    b.alive = true;
    b.spectator = false;
    b.inBus = true;
    b.dropping = false;
    b.hp = 100;
    b.shield = 0;
    b.action = null;
    b.firing = false;
  }
  for (const p of clients.values()) {
    p.alive = true;
    p.spectator = false;
    p.inBus = true;
    p.dropping = false;
    p.hp = 100;
    p.shield = 0;
    p.action = null;
    p.firing = false;
    clearTimeout(p.healTimer);
    p.healTimer = null;
  }
}

function serializePlayers() {
  const busPos = getBusPosition(busProgress);
  const humans = Array.from(clients.values()).map((p) => {
    const pos = p.inBus ? busPos : { x: p.x, y: p.y, z: p.z };
    return {
      id: p.id,
      name: p.name,
      isBot: false,
      alive: p.alive,
      spectator: p.spectator,
      inBus: p.inBus,
      dropping: p.dropping,
      hp: p.hp,
      shield: p.shield,
      maxShield: p.maxShield,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      yaw: p.yaw,
      pitch: p.pitch,
      speed: p.speed,
      grounded: p.grounded,
      crouching: p.crouching,
      aiming: p.aiming,
      firing: p.firing,
      emote: p.emote,
      action: p.action,
    };
  });

  const botList = bots.map((b) => {
    const pos = b.inBus ? busPos : { x: b.x, y: b.y, z: b.z };
    return { ...b, x: pos.x, y: pos.y, z: pos.z };
  });

  return [...humans, ...botList];
}

function getRoomStatePayload() {
  const matchElapsedSec =
    (phase === 'BUS' || phase === 'IN_MATCH') && matchStartedAt
      ? Math.floor((Date.now() - matchStartedAt) / 1000)
      : 0;

  const aliveCount =
    Array.from(clients.values()).filter((p) => p.alive && !p.spectator).length +
    bots.filter((b) => b.alive && !b.spectator).length;

  return {
    type: 'ROOM_STATE',
    phase,
    countdown: phase === 'COUNTDOWN' ? countdown : null,
    timeOfDay: TIME_MODES[timeIndex],
    dayProgress: Number(dayProgress.toFixed(4)),
    matchElapsedSec,
    aliveCount,
    bus: {
      active: phase === 'BUS',
      progress: Number(busProgress.toFixed(4)),
      route: busRoute,
      position: getBusPosition(busProgress),
    },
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

function triggerVictory(winnerName, winnerId = null) {
  if (matchEnded || victoryTimer) return;
  matchEnded = true;
  phase = 'VICTORY_RESET';
  matchStartedAt = null;
  busProgress = 0;

  broadcast({
    type: 'MATCH_VICTORY',
    winnerId,
    winnerName,
    resetIn: VICTORY_RESET_SECONDS,
  });
  broadcastRoomState();

  victoryTimer = setTimeout(() => {
    victoryTimer = null;
    matchEnded = false;
    phase = 'PRE_MATCH';
    countdown = PRE_MATCH_COUNTDOWN;
    busProgress = 0;
    for (const b of bots) {
      b.alive = true;
      b.spectator = false;
      b.inBus = false;
      b.dropping = false;
      b.hp = 100;
      b.shield = 0;
      b.action = null;
    }
    for (const p of clients.values()) {
      p.alive = true;
      p.spectator = false;
      p.inBus = false;
      p.dropping = false;
      p.hp = 100;
      p.shield = 0;
      p.action = null;
    }
    broadcastRoomState();
  }, VICTORY_RESET_SECONDS * 1000);
}

function checkMatchWinner() {
  if (phase !== 'IN_MATCH' && phase !== 'BUS') return;
  const aliveHumans = Array.from(clients.values()).filter((p) => p.alive && !p.spectator);
  const aliveBots = bots.filter((b) => b.alive && !b.spectator);
  const totalAlive = aliveHumans.length + aliveBots.length;

  if (totalAlive === 1) {
    const winner = aliveHumans[0] || aliveBots[0];
    triggerVictory(winner.name, winner.id);
  } else if (totalAlive === 0 && clients.size > 0) {
    triggerVictory('No one', null);
  }
}

function applyDamageToTarget(attackerName, target, rawDamage, weapon) {
  if (!target || !target.alive || target.spectator) return;
  let dmg = Math.max(0, Number(rawDamage) || 0);

  if (target.shield > 0) {
    const absorbed = Math.min(target.shield, dmg);
    target.shield = Math.max(0, target.shield - absorbed);
    dmg -= absorbed;
  }
  if (dmg > 0) {
    target.hp = Math.max(0, target.hp - dmg);
  }

  if (target.hp <= 0) {
    target.alive = false;
    target.spectator = true;
    target.firing = false;
    target.action = null;

    broadcast({
      type: 'KILL_FEED',
      entry: {
        id: crypto.randomUUID().slice(0, 8),
        killerName: attackerName,
        victimName: target.name,
        weapon,
      },
    });
    checkMatchWinner();
  }
}

function removeClient(id, reason = 'CLOSE') {
  const leaving = clients.get(id);
  if (!leaving) return;
  clearTimeout(leaving.healTimer);
  clients.delete(id);
  broadcast({ type: 'PLAYER_LEFT', id, name: leaving.name });

  if (phase === 'COUNTDOWN' && clients.size < MIN_HUMANS_TO_START) {
    phase = 'PRE_MATCH';
    countdown = PRE_MATCH_COUNTDOWN;
  }
  checkMatchWinner();
  broadcastRoomState();
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(
    JSON.stringify({
      ok: true,
      phase,
      timeOfDay: TIME_MODES[timeIndex],
      busProgress,
      humans: clients.size,
      bots: bots.length,
    })
  );
});

const wss = new WebSocketServer({ server });

// Секундный тик фаз, отсчёта и автобуса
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
      busRoute = createBusRoute(matchSeed);
      busStartTime = Date.now();
      busProgress = 0;
      resetEntitiesForMatch();
      broadcast({ type: 'START_BUS', matchSeed, bus: busRoute });
      broadcastRoomState();
    } else {
      broadcastRoomState();
    }
    return;
  }

  if (phase === 'BUS') {
    const elapsed = (Date.now() - busStartTime) / 1000;
    busProgress = Math.min(1, elapsed / busRoute.durationSec);

    // Автовыброс тех, кто доехал до конца автобуса
    if (busProgress >= 1) {
      const endPos = getBusPosition(1);
      for (const p of clients.values()) {
        if (p.inBus && p.alive && !p.spectator) {
          p.inBus = false;
          p.dropping = true;
          p.x = endPos.x;
          p.y = endPos.y;
          p.z = endPos.z;
        }
      }
      for (const b of bots) {
        if (b.inBus && b.alive) {
          b.inBus = false;
          b.dropping = false;
          b.x = endPos.x;
          b.y = 0;
          b.z = endPos.z;
        }
      }
      phase = 'IN_MATCH';
      broadcast({ type: 'BUS_FINISHED' });
      broadcastRoomState();
    }
  }
}, 1000);

// Единое время суток и рассылка состояния мира (10 Гц)
setInterval(() => {
  updateServerTime(0.1);
  if (phase === 'BUS') {
    busProgress = Math.min(1, (Date.now() - busStartTime) / 1000 / busRoute.durationSec);
  }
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
      const busPos = getBusPosition(busProgress);
      const player = {
        id,
        ws,
        name: safeName,
        isBot: false,
        alive: !inProgress,
        spectator: inProgress,
        inBus: phase === 'BUS',
        dropping: false,
        hp: 100,
        shield: 0,
        maxShield: 100,
        x: phase === 'BUS' ? busPos.x : 0,
        y: phase === 'BUS' ? busPos.y : 0,
        z: phase === 'BUS' ? busPos.z : 0,
        yaw: 0,
        pitch: 0,
        speed: 0,
        grounded: true,
        crouching: false,
        aiming: false,
        firing: false,
        emote: null,
        action: null,
        healTimer: null,
      };
      clients.set(id, player);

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

    if (msg.type === 'DROP_FROM_BUS') {
      if (phase !== 'BUS' || !player.inBus || !player.alive || player.spectator) return;
      const pos = getBusPosition(busProgress);
      player.inBus = false;
      player.dropping = true;
      player.x = pos.x;
      player.y = pos.y;
      player.z = pos.z;
      broadcast({ type: 'PLAYER_DROPPED', id: player.id, position: pos });
      broadcastRoomState();
      return;
    }

    if (msg.type === 'STATE' && !player.spectator && player.alive) {
      if (!player.inBus) {
        player.x = clampNum(msg.x, -500, 500, player.x);
        player.y = clampNum(msg.y, -50, 300, player.y);
        player.z = clampNum(msg.z, -500, 500, player.z);
        player.grounded = Boolean(msg.grounded);
        if (player.grounded) player.dropping = false;
      }
      player.yaw = clampNum(msg.yaw, -Math.PI * 2, Math.PI * 2, 0);
      player.pitch = clampNum(msg.pitch, -Math.PI, Math.PI, 0);
      player.speed = clampNum(msg.speed, 0, 50, 0);
      player.crouching = Boolean(msg.crouching);
      player.aiming = Boolean(msg.aiming);
      player.firing = Boolean(msg.firing);
      player.emote = msg.emote ? String(msg.emote).slice(0, 24) : null;
      return;
    }

    if (msg.type === 'USE_ITEM') {
      if (!player.alive || player.spectator || player.inBus || player.healTimer) return;
      const itemKey = String(msg.item || '').toUpperCase();
      const spec = SHIELD_ITEMS[itemKey];
      if (!spec) return;

      if (spec.amount && player.shield >= spec.cap) return;
      if (spec.healHp && player.hp >= 100) return;

      player.action = `USING_${itemKey}`;
      broadcastRoomState();

      player.healTimer = setTimeout(() => {
        player.healTimer = null;
        player.action = null;
        if (!player.alive || player.spectator) return;

        if (spec.amount) {
          player.shield = Math.min(spec.cap, Math.max(player.shield, spec.shield + spec.amount));
        }
        if (spec.healHp) {
          player.hp = Math.min(100, player.hp + spec.healHp);
        }
        broadcastRoomState();
      }, spec.durationMs);
      return;
    }

    if (msg.type === 'FIRE') {
      if (!player.alive || player.spectator || player.inBus) return;
      const weapon = String(msg.weapon || 'AR').toUpperCase();
      const shotPayload = {
        type: 'SHOT',
        shooterId: player.id,
        weapon,
        origin: msg.origin || { x: player.x, y: player.y + 1.5, z: player.z },
        dir: msg.dir || { x: 0, y: 0, z: -1 },
      };
      broadcast(shotPayload);

      if (msg.hitTargetId) {
        const targetClient = clients.get(msg.hitTargetId);
        const targetBot = bots.find((b) => b.id === msg.hitTargetId);
        const target = targetClient || targetBot;
        if (target && target.id !== player.id) {
          const baseDmg = WEAPON_DAMAGE[weapon] ?? 20;
          const mult = msg.headshot ? 1.5 : 1;
          applyDamageToTarget(player.name, target, Math.round(baseDmg * mult), weapon);
          broadcastRoomState();
        }
      }
      return;
    }

    if (msg.type === 'REPORT_ELIMINATION') {
      const victimClient = clients.get(msg.victimId);
      const victimBot = bots.find((b) => b.id === msg.victimId);
      const victim = victimClient || victimBot;
      if (victim) {
        applyDamageToTarget(player.name, victim, 999, String(msg.weapon || 'AR'));
        broadcastRoomState();
      }
      return;
    }

    if (msg.type === 'PLAYER_WON' && !victoryTimer) {
      const winner = clients.get(msg.winnerId) || player;
      triggerVictory(winner.name, winner.id);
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
