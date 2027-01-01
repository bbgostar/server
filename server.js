import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT) || 10000;
const ROOM_SIZE = 30;
const MAX_PLAYERS = 30;
const DEV_HANDLES = new Set(['@superman100', 'superman100']);
const ALLOWED_EMOTES = new Set(['wave', 'heart']);
const ALLOWED_DANCES = new Set(['groove', 'shuffle', 'spin_wave']);
const ALLOWED_FACINGS = new Set(['NE', 'SE', 'SW', 'NW']);

const AFK_AFTER_MS = 10 * 60 * 1000;
const KICK_AFTER_MS = 20 * 60 * 1000;
const AFK_CHECK_INTERVAL_MS = 15 * 1000;
const ACTIVITY_BROADCAST_COOLDOWN_MS = 3 * 1000;
const EMOTE_COOLDOWN_MS = 250;

const EMPTY_EMOTE_STATE = Object.freeze({
  type: null,
  active: false,
  startedAt: 0,
});

const OUTFIT_STRING_KEYS = [
  'preset',
  'face',
  'hair',
  'hairStyle',
  'hairColor',
  'eyes',
  'skin',
  'top',
  'bottom',
  'shoes',
  'hat',
  'accessory',
  'glasses',
  'chain',
  'necklace',
  'earrings',
  'bracelet',
  'watch',
  'bag',
  'scarf',
  'gloves',
  'mask',
];

const OUTFIT_COLOR_KEYS = [
  'skin',
  'hair',
  'top',
  'bottom',
  'shoes',
  'hat',
  'accessory',
  'glasses',
  'chain',
  'necklace',
  'earrings',
  'bracelet',
  'watch',
  'bag',
  'scarf',
  'gloves',
  'mask',
];

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, roomSize: ROOM_SIZE, online: clients.size }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server });
const clients = new Map();
const mutedUntil = new Map();  // key: aippyId || handle -> timestamp
const bannedUntil = new Map(); // key: aippyId || handle -> timestamp

function playerKey(p) {
  return String(p.aippyId || p.handle || p.sid).toLowerCase();
}

function broadcast(payload, exceptSid = null) {
  const raw = JSON.stringify(payload);
  for (const [id, c] of clients.entries()) {
    if (id === exceptSid) continue;
    if (c.ws.readyState === 1) c.ws.send(raw);
  }
}

function clampCoord(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(ROOM_SIZE - 1, Math.floor(n)));
}

function normalizeHandle(raw, fallback) {
  const cleaned = String(raw || '').trim().replace(/\s+/g, '');
  if (!cleaned) return fallback;
  return (cleaned.startsWith('@') ? cleaned : `@${cleaned}`).slice(0, 24);
}

function sanitizeColor(val) {
  if (typeof val !== 'string') return undefined;
  const s = val.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  return undefined;
}

function sanitizeOutfit(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().slice(0, 32);
    return trimmed || 'default';
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const out = {};
  for (const key of OUTFIT_STRING_KEYS) {
    if (typeof raw[key] === 'string' && raw[key].trim()) {
      out[key] = raw[key].trim().slice(0, 32);
    }
  }

  if (Array.isArray(raw.accessories)) {
    const list = [];
    const seen = new Set();
    for (const item of raw.accessories) {
      if (typeof item !== 'string') continue;
      const cleaned = item.trim().slice(0, 32);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      list.push(cleaned);
      if (list.length >= 16) break;
    }
    if (list.length > 0) out.accessories = list;
  } else if (raw.accessories && typeof raw.accessories === 'object') {
    const map = {};
    let count = 0;
    for (const [slot, val] of Object.entries(raw.accessories)) {
      if (count >= 16) break;
      const cleanSlot = String(slot || '').trim().slice(0, 24);
      if (!cleanSlot) continue;
      if (typeof val === 'string' && val.trim()) {
        map[cleanSlot] = val.trim().slice(0, 32);
        count++;
      } else if (Array.isArray(val)) {
        const vals = val
          .filter((v) => typeof v === 'string' && v.trim())
          .map((v) => v.trim().slice(0, 32))
          .slice(0, 8);
        if (vals.length > 0) {
          map[cleanSlot] = vals;
          count++;
        }
      }
    }
    if (Object.keys(map).length > 0) out.accessories = map;
  }

  if (raw.colors && typeof raw.colors === 'object' && !Array.isArray(raw.colors)) {
    const colors = {};
    for (const key of OUTFIT_COLOR_KEYS) {
      const c = sanitizeColor(raw.colors[key]);
      if (c) colors[key] = c;
    }
    if (raw.colors.accessories && typeof raw.colors.accessories === 'object' && !Array.isArray(raw.colors.accessories)) {
      const accColors = {};
      for (const [k, v] of Object.entries(raw.colors.accessories)) {
        const cleanKey = String(k || '').trim().slice(0, 24);
        const c = sanitizeColor(v);
        if (cleanKey && c) accColors[cleanKey] = c;
      }
      if (Object.keys(accColors).length > 0) colors.accessories = accColors;
    }
    if (Object.keys(colors).length > 0) out.colors = colors;
  }

  return Object.keys(out).length > 0 ? out : null;
}

function publicPlayer(p) {
  const muteExp = mutedUntil.get(playerKey(p)) || 0;
  return {
    sid: p.sid,
    aippyId: p.aippyId,
    handle: p.handle,
    isDev: p.isDev,
    x: p.x,
    y: p.y,
    seatId: p.seatId,
    facing: p.facing,
    outfit: p.outfit,
    emoteState: p.emoteState || EMPTY_EMOTE_STATE,
    isAfk: Boolean(p.isAfk),
    isTyping: Boolean(p.isTyping),
    isMuted: muteExp > Date.now() && !p.isDev,
  };
}

function clearDanceState(player, forceBroadcast = false) {
  const hadActive = Boolean(player.emoteState && player.emoteState.active);
  if (!hadActive && !forceBroadcast) return;
  player.emoteState = { ...EMPTY_EMOTE_STATE };
  broadcast({
    type: 'emote_state',
    sid: player.sid,
    handle: player.handle,
    emoteState: player.emoteState,
  });
}

function touchActivity(player, now = Date.now()) {
  player.lastActiveAt = now;
  if (player.isAfk) {
    player.isAfk = false;
    player.lastAfkBroadcastAt = now;
    broadcast({ type: 'player_afk', sid: player.sid, isAfk: false });
  }
}

function setTyping(player, nextTyping) {
  const val = Boolean(nextTyping);
  if (player.isTyping !== val) {
    player.isTyping = val;
    broadcast({ type: 'typing', sid: player.sid, isTyping: val }, player.sid);
  }
}

wss.on('connection', (ws) => {
  if (clients.size >= MAX_PLAYERS) {
    ws.send(JSON.stringify({ type: 'error', code: 'room_full', text: 'Комната заполнена (30/30)' }));
    ws.close(4000, 'room_full');
    return;
  }

  const sid = crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  const player = {
    sid,
    aippyId: null,
    handle: `guest_${sid}`,
    isDev: false,
    x: 15,
    y: 15,
    seatId: null,
    facing: 'SE',
    outfit: 'default',
    emoteState: { ...EMPTY_EMOTE_STATE },
    lastEmoteAt: 0,
    isAfk: false,
    isTyping: false,
    lastActiveAt: now,
    lastAfkBroadcastAt: 0,
    ws,
    isAlive: true,
  };
  clients.set(sid, player);

  ws.send(
    JSON.stringify({
      type: 'joined',
      sid,
      roomSize: ROOM_SIZE,
      maxPlayers: MAX_PLAYERS,
      players: [...clients.values()].map(publicPlayer),
    })
  );
  broadcast({ type: 'player_joined', player: publicPlayer(player) }, sid);

  ws.on('pong', () => {
    player.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    const msgNow = Date.now();

    if (msg.type === 'activity') {
      if (player.isAfk && msgNow - player.lastAfkBroadcastAt < ACTIVITY_BROADCAST_COOLDOWN_MS) {
        player.lastActiveAt = msgNow;
        return;
      }
      touchActivity(player, msgNow);
      return;
    }

    if (msg.type === 'hello') {
      player.handle = normalizeHandle(msg.handle, `guest_${sid}`);
      const rawId = String(msg.aippyId || '').trim().slice(0, 64);
      player.aippyId = rawId || player.aippyId;

      const lowerHandle = player.handle.toLowerCase();
      const lowerId = (player.aippyId || '').toLowerCase();
      player.isDev = DEV_HANDLES.has(lowerHandle) || DEV_HANDLES.has(lowerId);

      // Проверка временного бана/кика
      const key = playerKey(player);
      const banExp = bannedUntil.get(key) || 0;
      if (banExp > msgNow && !player.isDev) {
        ws.send(
          JSON.stringify({
            type: 'kicked',
            until: banExp,
            reason: 'Вы временно заблокированы в комнате',
          })
        );
        ws.close(4003, 'temp_banned');
        clients.delete(sid);
        broadcast({ type: 'player_left', sid });
        return;
      }

      const outfit = sanitizeOutfit(msg.outfit);
      if (outfit !== null) {
        player.outfit = outfit;
      }
      touchActivity(player, msgNow);
      broadcast({ type: 'player_updated', player: publicPlayer(player) });
      return;
    }

    if (msg.type === 'outfit' || msg.type === 'update_outfit') {
      const outfit = sanitizeOutfit(msg.outfit);
      if (outfit !== null) {
        player.outfit = outfit;
        touchActivity(player, msgNow);
        broadcast({ type: 'player_updated', player: publicPlayer(player) });
      }
      return;
    }

    if (msg.type === 'typing') {
      const isTyping = Boolean(msg.isTyping);
      if (isTyping) touchActivity(player, msgNow);
      setTyping(player, isTyping);
      return;
    }

    if (msg.type === 'move') {
      player.x = clampCoord(msg.x);
      player.y = clampCoord(msg.y);
      player.seatId =
        typeof msg.seatId === 'string' && msg.seatId.trim()
          ? msg.seatId.trim().slice(0, 32)
          : null;
      if (typeof msg.facing === 'string' && ALLOWED_FACINGS.has(msg.facing)) {
        player.facing = msg.facing;
      }
      clearDanceState(player);
      touchActivity(player, msgNow);
      broadcast({
        type: 'moved',
        sid,
        x: player.x,
        y: player.y,
        seatId: player.seatId,
        facing: player.facing,
      });
      return;
    }

    if (msg.type === 'emote' || msg.type === 'emote_burst') {
      const name = String(msg.name || msg.emote || '');
      if (!ALLOWED_EMOTES.has(name)) return;
      if (msgNow - player.lastEmoteAt < EMOTE_COOLDOWN_MS) return;
      player.lastEmoteAt = msgNow;
      touchActivity(player, msgNow);
      broadcast({
        type: 'emote_burst',
        sid,
        handle: player.handle,
        emote: name,
        ts: msgNow,
      });
      return;
    }

    if (msg.type === 'emote_state') {
      if (msgNow - player.lastEmoteAt < EMOTE_COOLDOWN_MS) return;
      player.lastEmoteAt = msgNow;

      const rawState =
        msg.emoteState && typeof msg.emoteState === 'object' ? msg.emoteState : msg;
      const requestedType = typeof rawState.type === 'string' ? rawState.type : null;
      const wantsActive = Boolean(rawState.active) && requestedType !== null;

      if (!wantsActive || !ALLOWED_DANCES.has(requestedType)) {
        clearDanceState(player, true);
        return;
      }

      const prev = player.emoteState || EMPTY_EMOTE_STATE;
      const sameDance = prev.active && prev.type === requestedType;
      player.emoteState = {
        type: requestedType,
        active: true,
        startedAt: sameDance && prev.startedAt ? prev.startedAt : msgNow,
      };
      touchActivity(player, msgNow);
      broadcast({
        type: 'emote_state',
        sid,
        handle: player.handle,
        emoteState: player.emoteState,
      });
      return;
    }

    if (msg.type === 'chat') {
      const muteExp = mutedUntil.get(playerKey(player)) || 0;
      if (muteExp > msgNow && !player.isDev) {
        const minLeft = Math.ceil((muteExp - msgNow) / 60000);
        ws.send(
          JSON.stringify({
            type: 'muted',
            until: muteExp,
            text: `Вы в муте (осталось ${minLeft} мин)`,
          })
        );
        setTyping(player, false);
        return;
      }

      const text = String(msg.text || '').trim().slice(0, 200);
      if (text) {
        touchActivity(player, msgNow);
        setTyping(player, false);
        broadcast({
          type: 'chat',
          sid,
          handle: player.handle,
          isDev: player.isDev,
          text,
        });
      }
      return;
    }

    if (msg.type === 'dm') {
      const muteExp = mutedUntil.get(playerKey(player)) || 0;
      if (muteExp > msgNow && !player.isDev) {
        const minLeft = Math.ceil((muteExp - msgNow) / 60000);
        ws.send(
          JSON.stringify({
            type: 'muted',
            until: muteExp,
            text: `Вы в муте (осталось ${minLeft} мин)`,
          })
        );
        return;
      }

      const toSid = String(msg.toSid || '');
      const text = String(msg.text || '').trim().slice(0, 200);
      const target = clients.get(toSid);
      if (target && text && target.ws.readyState === 1) {
        touchActivity(player, msgNow);
        target.ws.send(
          JSON.stringify({
            type: 'dm',
            fromSid: sid,
            fromHandle: player.handle,
            isDev: player.isDev,
            text,
          })
        );
      }
      return;
    }

    if (msg.type === 'dev_action' && player.isDev) {
      touchActivity(player, msgNow);

      if (msg.action === 'announce') {
        const text = String(msg.text || '').trim().slice(0, 160);
        if (text) broadcast({ type: 'system', text: `[DEV] ${text}` });
      }

      if (msg.action === 'teleport_all') {
        const x = clampCoord(msg.x);
        const y = clampCoord(msg.y);
        for (const p of clients.values()) {
          p.x = x;
          p.y = y;
          p.seatId = null;
          p.emoteState = { ...EMPTY_EMOTE_STATE };
        }
        broadcast({ type: 'teleported_all', x, y });
      }

      if (msg.action === 'mute') {
        const target = clients.get(String(msg.targetSid || ''));
        if (!target || target.isDev) return;
        const mins = Math.max(0, Math.min(1440, Number(msg.durationMin) || 0));
        const key = playerKey(target);
        if (mins === 0) {
          mutedUntil.delete(key);
          target.ws.send(JSON.stringify({ type: 'system', text: 'Мут снят.' }));
          ws.send(JSON.stringify({ type: 'system', text: `Размучен ${target.handle}` }));
          broadcast({ type: 'player_updated', player: publicPlayer(target) });
        } else {
          const until = msgNow + mins * 60 * 1000;
          mutedUntil.set(key, until);
          setTyping(target, false);
          target.ws.send(
            JSON.stringify({ type: 'muted', until, text: `Вы получили мут на ${mins} мин.` })
          );
          ws.send(JSON.stringify({ type: 'system', text: `Замучен ${target.handle} на ${mins} мин` }));
          broadcast({ type: 'player_updated', player: publicPlayer(target) });
        }
      }

      if (msg.action === 'kick') {
        const target = clients.get(String(msg.targetSid || ''));
        if (!target || target.isDev) return;
        const mins = Math.max(0, Math.min(1440, Number(msg.durationMin) || 0));
        const until = mins > 0 ? msgNow + mins * 60 * 1000 : 0;
        if (until > 0) bannedUntil.set(playerKey(target), until);

        target.ws.send(
          JSON.stringify({
            type: 'kicked',
            until,
            reason: mins > 0 ? `Кик на ${mins} мин` : 'Кикнут модератором',
          })
        );
        target.ws.close(4002, 'kicked');
        clients.delete(target.sid);
        broadcast({ type: 'player_left', sid: target.sid });
        ws.send(
          JSON.stringify({
            type: 'system',
            text: `Кикнут ${target.handle}${mins ? ` (${mins} мин)` : ''}`,
          })
        );
      }
    }
  });

  ws.on('close', () => {
    clients.delete(sid);
    broadcast({ type: 'player_left', sid });
  });
});

const afkWatcher = setInterval(() => {
  const now = Date.now();
  for (const [sid, p] of clients.entries()) {
    if (p.ws.readyState !== 1) continue;
    const idle = now - p.lastActiveAt;

    if (idle >= KICK_AFTER_MS) {
      try {
        p.ws.send(JSON.stringify({ type: 'afk_kick', reason: 'afk_timeout' }));
      } catch {
        // ignore send error on closing socket
      }
      p.ws.close(4001, 'afk_timeout');
      clients.delete(sid);
      broadcast({ type: 'player_left', sid });
      continue;
    }

    if (!p.isAfk && idle >= AFK_AFTER_MS) {
      p.isAfk = true;
      p.lastAfkBroadcastAt = now;
      clearDanceState(p);
      broadcast({ type: 'player_afk', sid, isAfk: true });
    }
  }
}, AFK_CHECK_INTERVAL_MS);

const heartbeat = setInterval(() => {
  for (const [sid, p] of clients.entries()) {
    if (!p.isAlive) {
      p.ws.terminate();
      clients.delete(sid);
      broadcast({ type: 'player_left', sid });
      continue;
    }
    p.isAlive = false;
    p.ws.ping();
  }
}, 30000);

server.on('close', () => {
  clearInterval(heartbeat);
  clearInterval(afkWatcher);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Room WS server listening on :${PORT}`);
});
