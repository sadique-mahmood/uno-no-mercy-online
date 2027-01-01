'use strict';

const crypto = require('crypto');
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const engine = require('./public/game-engine');
const firebaseStore = require('./firebase-store');

const PORT = Number(process.env.PORT) || 8080;
const HOST = (process.env.K_SERVICE || process.env.RENDER) ? '0.0.0.0' : '127.0.0.1';
const MAX_ROOMS = 500;
const MAX_NAME_LEN = 30;
const LOBBY_DISCONNECT_GRACE_MS = 15000;
const TURN_BOT_GRACE_MS = 10000;
const EMPTY_ROOM_CLEANUP_MS = 60000;
const TURN_TIMEOUT_MS = 45000;
const SOLO_REPORT_COOLDOWN_MS = 15000;
const BOT_DELAY_NORMAL_MS = 1900;
const BOT_DELAY_FAST_MS = 1150;
const BOT_JITTER_NORMAL_MS = 450;
const BOT_JITTER_FAST_MS = 220;
const BOT_DRAMATIC_PAUSE_NORMAL_MS = 700;
const BOT_DRAMATIC_PAUSE_FAST_MS = 380;
const BOT_DRAW_TO_PLAY_NORMAL_MS = 950;
const BOT_DRAW_TO_PLAY_FAST_MS = 580;

const allowedOrigins = process.env.ALLOWED_ORIGIN
  ? process.env.ALLOWED_ORIGIN.split(',').map(s => s.trim()).filter(Boolean)
  : null;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));
const server = http.createServer(app);
const io = new Server(server, {
  ...(allowedOrigins ? { cors: { origin: allowedOrigins, methods: ['GET', 'POST'] } } : {}),
  pingTimeout: 25000,
  pingInterval: 10000
});

// Serve static frontend (index.html, game-engine.js, auth-client.js)
app.use(express.static(path.join(__dirname, 'public')));

// Track per-user solo match report cooldown to prevent spam
const lastSoloReportByUid = new Map();

function extractBearerToken(req) {
  const hdr = req.headers.authorization || '';
  if (!hdr.startsWith('Bearer ')) return '';
  return hdr.slice(7).trim();
}

async function requireAuth(req, res, next) {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const user = await firebaseStore.verifyIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Invalid or expired auth token' });
    return;
  }
  req.user = user;
  next();
}

function logEvent(tag, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${tag}] ${msg}`);
}

// Public Firebase Web SDK configuration (non-secret client config)
app.get('/firebase-config.json', (_req, res) => {
  const cfg = firebaseStore.loadPublicConfig();
  if (!cfg || !cfg.projectId) {
    res.status(404).json({ error: 'Auth configuration unavailable' });
    return;
  }
  res.json(cfg);
});

// Ensure authenticated player profile exists in Firestore and return it
app.post('/api/profile/sync', requireAuth, async (req, res) => {
  try {
    const profile = await firebaseStore.ensureProfile(req.user, req.body && req.body.displayName);
    if (!profile) {
      res.status(503).json({ error: 'Database unavailable' });
      return;
    }
    res.json({ profile, isAdmin: firebaseStore.isAdminUser(req.user) });
  } catch (err) {
    logEvent('PROFILE_ERR', err && err.message ? err.message : String(err));
    res.status(500).json({ error: 'Failed to sync profile' });
  }
});

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!firebaseStore.isAdminUser(req.user)) {
      res.status(403).json({ error: 'Admin access denied' });
      return;
    }
    next();
  });
}

// Admin dashboard overview (strictly verified admin email only)
app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    const data = await firebaseStore.getAdminOverview();
    if (!data) {
      res.status(503).json({ error: 'Database unavailable' });
      return;
    }
    const liveRooms = Array.from(rooms.values()).map((r) => ({
      code: r.code,
      started: Boolean(r.started),
      gameOver: Boolean(r.gameOver),
      memberCount: r.members.length,
      botCount: r.members.filter(m => m.isBot).length,
      members: r.members.map(m => ({
        name: m.name,
        isBot: Boolean(m.isBot),
        disconnected: Boolean(m.disconnected),
        isSignedIn: Boolean(m.userInfo && m.userInfo.uid)
      }))
    }));

    res.json({
      adminEmail: req.user.email,
      summary: {
        onlineConnections: io.engine.clientsCount,
        activeRooms: rooms.size,
        totalRegisteredUsers: data.totalRegisteredUsers,
        totalMatchesLoaded: data.recentMatches.length
      },
      liveRooms,
      players: data.players,
      recentMatches: data.recentMatches
    });
  } catch (err) {
    logEvent('ADMIN_ERR', err && err.message ? err.message : String(err));
    res.status(500).json({ error: 'Failed to load admin overview' });
  }
});

// Update authenticated player display name and keep leaderboard synced
app.post('/api/profile/name', requireAuth, async (req, res) => {
  try {
    const rawName = req.body && req.body.displayName;
    if (typeof rawName !== 'string' || !rawName.trim()) {
      res.status(400).json({ error: 'Display name required' });
      return;
    }
    const profile = await firebaseStore.updateProfileName(req.user, rawName);
    if (!profile) {
      res.status(503).json({ error: 'Database unavailable' });
      return;
    }
    res.json({ profile });
  } catch (err) {
    logEvent('PROFILE_ERR', err && err.message ? err.message : String(err));
    res.status(500).json({ error: 'Failed to update display name' });
  }
});

// Record a completed solo match (authenticated, rate-limited, server-calculated XP)
app.post('/api/match/solo', requireAuth, async (req, res) => {
  const uid = req.user.uid;
  const now = Date.now();
  // Prune stale cooldown entries to keep map bounded
  if (lastSoloReportByUid.size > 500) {
    for (const [k, ts] of lastSoloReportByUid.entries()) {
      if (now - ts >= SOLO_REPORT_COOLDOWN_MS) lastSoloReportByUid.delete(k);
    }
  }
  const prev = lastSoloReportByUid.get(uid) || 0;
  if (now - prev < SOLO_REPORT_COOLDOWN_MS) {
    res.status(429).json({ error: 'Please wait before recording another solo match' });
    return;
  }
  lastSoloReportByUid.set(uid, now);
  try {
    const body = req.body || {};
    const saved = await firebaseStore.recordMatchResult({
      userInfo: req.user,
      mode: 'solo',
      roomCode: '',
      won: Boolean(body.won),
      eliminated: Boolean(body.eliminated),
      playerCount: Math.min(4, Math.max(2, Number(body.playerCount) || 4)),
      winnerName: typeof body.winnerName === 'string' ? body.winnerName : ''
    });
    if (!saved) {
      res.status(503).json({ error: 'Database unavailable' });
      return;
    }
    res.json(saved);
  } catch (err) {
    logEvent('SOLO_SAVE_ERR', err && err.message ? err.message : String(err));
    res.status(500).json({ error: 'Failed to record solo match' });
  }
});

// Health check: aggregate metrics only — never leak active room codes!
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    onlinePlayers: io.engine.clientsCount,
    activeRooms: rooms.size,
    uptimeSec: Math.round(process.uptime())
  });
});

// In-memory rooms store
const rooms = new Map();

function sanitizeName(raw, fallback) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return fallback;
  const cleaned = String(raw)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, MAX_NAME_LEN);
  return cleaned || fallback;
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

function generateRoomCode() {
  for (let i = 0; i < 200; i++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  const start = Math.floor(Math.random() * 9000);
  for (let offset = 0; offset < 9000; offset++) {
    const code = String(1000 + ((start + offset) % 9000));
    if (!rooms.has(code)) return code;
  }
  return null;
}

function clearRoomTimers(room) {
  clearTimeout(room.botTimer);
  clearTimeout(room.turnTimer);
  clearTimeout(room.cleanupTimer);
  room.botTimer = null;
  room.turnTimer = null;
  room.cleanupTimer = null;
  for (const m of room.members) {
    if (m.disconnectTimer) {
      clearTimeout(m.disconnectTimer);
      m.disconnectTimer = null;
    }
  }
}

function deleteRoom(room) {
  if (!room) return;
  clearRoomTimers(room);
  rooms.delete(room.code);
  logEvent('ROOM_DEL', `room=${room.code}`);
}

function ensureRoomHost(room) {
  if (!room.members.length) {
    room.hostSocketId = null;
    return;
  }
  const currentHostValid = room.members.some(
    m => !m.isBot && !m.disconnected && m.socketId === room.hostSocketId
  );
  if (!currentHostValid) {
    const nextHuman = room.members.find(m => !m.isBot && !m.disconnected);
    room.hostSocketId = nextHuman ? nextHuman.socketId : null;
  }
}

function emitLobby(room) {
  io.to(room.code).emit('lobby_update', {
    roomCode: room.code,
    hostSocketId: room.hostSocketId,
    botSpeedFast: Boolean(room.botSpeedFast),
    started: room.started,
    members: room.members.map((m, idx) => ({
      socketId: m.isBot ? null : m.socketId,
      name: m.name,
      isBot: m.isBot,
      disconnected: Boolean(m.disconnected),
      seatIdx: idx,
      avatar: m.isBot ? '🤖' : engine.AVATARS[idx % engine.AVATARS.length]
    }))
  });
}

function sanitizePlayersForSeat(room, targetSeatIdx) {
  return room.players.map((p, idx) => ({
    id: p.id,
    name: p.name,
    avatar: p.avatar,
    isHuman: p.isHuman,
    eliminated: p.eliminated,
    unoSaid: p.unoSaid,
    disconnected: Boolean(p.disconnected),
    // Anti-cheat: only reveal real cards to the owning player
    hand: idx === targetSeatIdx
      ? p.hand
      : Array.from({ length: p.hand.length }, () => ({ id: -1, color: 'wild', value: '?' }))
  }));
}

function emitGameState(room, opts = {}) {
  const {
    toasts = [],
    sfx = null,
    burstColors = null,
    lastDrawnId = null,
    lastPlay = null,
    lastDraw = null,
    targetSeatIdx = null
  } = opts;
  const primaryToast = toasts.length ? toasts[toasts.length - 1] : null;

  room.players.forEach((p, seatIdx) => {
    if (!p.isHuman || p.disconnected || !p.socketId) return;
    if (targetSeatIdx !== null && seatIdx !== targetSeatIdx) return;
    io.to(p.socketId).emit('game_state', {
      seatIdx,
      hostSocketId: room.hostSocketId,
      players: sanitizePlayersForSeat(room, seatIdx),
      deckCount: room.deck.length,
      recentDiscard: room.discard.slice(-5),
      currentColor: room.currentColor,
      currentIdx: room.currentIdx,
      direction: room.direction,
      pendingDraw: room.pendingDraw,
      minStackVal: room.minStackVal,
      gameOver: room.gameOver,
      ticker: room.ticker,
      winnerTitle: room.winnerTitle,
      winnerDesc: room.winnerDesc,
      botSpeedFast: Boolean(room.botSpeedFast),
      turnDeadline: room.turnDeadline || null,
      lastDrawnId: seatIdx === room.currentIdx ? lastDrawnId : null,
      lastPlay,
      lastDraw,
      burstColors,
      toasts,
      toast: primaryToast,
      sfx
    });
  });
}

function setHumanTurnTicker(room, player) {
  const top = room.discard[room.discard.length - 1];
  const canPlay = player.hand.some(c => engine.isPlayable(room, c, top));
  if (room.pendingDraw > 0) {
    room.ticker = canPlay
      ? `🔥 +${room.pendingDraw} স্ট্যাক! ${player.name}, সমান/বড় ড্র কার্ড দিন বা +${room.pendingDraw} নিন।`
      : `💥 ${player.name}-এর স্ট্যাক করার কার্ড নেই! +${room.pendingDraw} নিতে হবে।`;
  } else if (!canPlay) {
    room.ticker = `${player.name}, খেলার মতো কার্ড নেই — ডেক থেকে টানুন!`;
  } else {
    room.ticker = `${player.name}-এর পালা!`;
  }
}

function finishGame(room, winnerInfo) {
  room.gameOver = true;
  room.started = false;
  room.turnDeadline = null;
  clearTimeout(room.botTimer);
  clearTimeout(room.turnTimer);
  room.botTimer = null;
  room.turnTimer = null;
  room.winnerTitle = winnerInfo.title;
  room.winnerDesc = winnerInfo.desc;
  room.ticker = winnerInfo.desc;
  logEvent('WIN', `room=${room.code} winner="${winnerInfo.winner.name}"`);

  // Persist authoritative stats for signed-in human players (once per match)
  if (!room.statsRecorded && firebaseStore.isEnabled()) {
    room.statsRecorded = true;
    const winnerId = winnerInfo.winner.id;
    const winnerName = winnerInfo.winner.name;
    const playerCount = room.players.length;
    for (const p of room.players) {
      if (!p.isHuman || !p.userInfo || !p.userInfo.uid) continue;
      const targetSocketId = p.socketId;
      const won = p.id === winnerId;
      const eliminated = Boolean(p.eliminated);
      firebaseStore.recordMatchResult({
        userInfo: p.userInfo,
        mode: 'online',
        roomCode: room.code,
        won,
        eliminated,
        playerCount,
        winnerName
      }).then((saved) => {
        if (saved && targetSocketId) {
          io.to(targetSocketId).emit('progress_saved', {
            ...saved,
            won
          });
        }
      }).catch((err) => {
        logEvent('STATS_ERR', `room=${room.code} uid=${p.userInfo.uid} err=${err && err.message ? err.message : err}`);
      });
    }
  }

  return {
    title: winnerInfo.title,
    desc: winnerInfo.desc
  };
}

function scheduleBotMove(room, player, delayMs) {
  clearTimeout(room.botTimer);
  room.turnDeadline = null;
  room.botTimer = setTimeout(() => runBotTurn(room, player), delayMs);
}

function scheduleTurnTimeout(room, player) {
  clearTimeout(room.turnTimer);
  room.turnDeadline = Date.now() + TURN_TIMEOUT_MS;
  room.turnTimer = setTimeout(() => {
    if (room.gameOver || !room.started) return;
    if (room.players[room.currentIdx]?.id !== player.id) return;
    if (player.eliminated) return;
    logEvent('TIMEOUT', `room=${room.code} player="${player.name}"`);
    runBotTurn(room, player, true);
  }, TURN_TIMEOUT_MS);
}

function isDramaticPlay(card, res) {
  if (!card) return false;
  if (['+4', 'rev+4', '+6', '+10', 'roulette', 'discard_all', '7', '0', 'skip_all'].includes(card.value)) {
    return true;
  }
  return Boolean(res && res.sfx === 'ko');
}

function getBotDelay(room, dramatic = false) {
  const fast = Boolean(room.botSpeedFast);
  const base = fast ? BOT_DELAY_FAST_MS : BOT_DELAY_NORMAL_MS;
  const jitter = Math.floor(Math.random() * (fast ? BOT_JITTER_FAST_MS : BOT_JITTER_NORMAL_MS));
  const extra = dramatic ? (fast ? BOT_DRAMATIC_PAUSE_FAST_MS : BOT_DRAMATIC_PAUSE_NORMAL_MS) : 0;
  return base + jitter + extra;
}

function advanceAndEmitTurn(room, eventOpts = {}) {
  const { dramatic = false, ...emitOpts } = eventOpts;
  if (room.gameOver) {
    emitGameState(room, emitOpts);
    return;
  }
  const winnerInfo = engine.checkWinner(room);
  if (winnerInfo) {
    finishGame(room, winnerInfo);
    const toasts = [...(emitOpts.toasts || []), { text: `🏆 ${winnerInfo.winner.name} চ্যাম্পিয়ন!`, isDanger: false }];
    emitGameState(room, { ...emitOpts, toasts, sfx: 'win' });
    return;
  }

  clearTimeout(room.botTimer);
  clearTimeout(room.turnTimer);

  if (room.players[room.currentIdx].eliminated) {
    room.currentIdx = engine.nextActiveIndex(room, room.currentIdx, 1);
  }
  const nextPlayer = room.players[room.currentIdx];

  if (nextPlayer.isHuman && !nextPlayer.disconnected) {
    if (!emitOpts.keepTicker) setHumanTurnTicker(room, nextPlayer);
    scheduleTurnTimeout(room, nextPlayer);
    emitGameState(room, emitOpts);
  } else {
    room.turnDeadline = null;
    if (!emitOpts.toasts || !emitOpts.toasts.length) {
      room.ticker = `${nextPlayer.name} ভাবছে…`;
    }
    const delay = nextPlayer.disconnected
      ? TURN_BOT_GRACE_MS
      : getBotDelay(room, dramatic);
    emitGameState(room, emitOpts);
    scheduleBotMove(room, nextPlayer, delay);
  }
}

function handleTakePenalty(room, player) {
  const res = engine.takeStackedPenalty(room, player);
  const lastDraw = { actorId: player.id, count: Math.min(res.amt || 0, 4) };
  if (res.winner) {
    finishGame(room, res.winner);
    const toasts = [...res.toasts, { text: `🏆 ${res.winner.winner.name} চ্যাম্পিয়ন!`, isDanger: false }];
    emitGameState(room, { toasts, sfx: 'win', lastDraw });
    return;
  }
  advanceAndEmitTurn(room, { toasts: res.toasts, sfx: res.sfx, lastDraw, dramatic: res.amt >= 4 || res.eliminated });
}

function handleDrawUntilPlayable(room, player, autoPlayIfBot = true) {
  const prevIds = new Set(player.hand.map(c => c.id));
  const res = engine.drawUntilPlayable(room, player);
  const lastDraw = res.drawn > 0 ? { actorId: player.id, count: Math.min(res.drawn, 4) } : null;

  if (res.winner) {
    finishGame(room, res.winner);
    const toasts = [...res.toasts, { text: `🏆 ${res.winner.winner.name} চ্যাম্পিয়ন!`, isDanger: false }];
    emitGameState(room, { toasts, sfx: 'win', lastDraw });
    return;
  }

  if (res.eliminated) {
    room.currentIdx = engine.nextActiveIndex(room, room.currentIdx, 1);
    advanceAndEmitTurn(room, { toasts: res.toasts, sfx: res.sfx, lastDraw, dramatic: true });
    return;
  }

  const lastDrawn = player.hand.find(c => !prevIds.has(c.id))
    ? player.hand[player.hand.length - 1].id
    : null;

  if (res.found && (!player.isHuman || player.disconnected) && autoPlayIfBot) {
    // Stage draw animation first so players actually see the bot draw before throwing!
    const foundCard = res.found;
    room.ticker = `${player.name} কার্ড টেনেছে…`;
    emitGameState(room, { toasts: res.toasts, sfx: res.sfx, lastDraw });
    clearTimeout(room.botTimer);
    const drawToPlayDelay = room.botSpeedFast ? BOT_DRAW_TO_PLAY_FAST_MS : BOT_DRAW_TO_PLAY_NORMAL_MS;
    room.botTimer = setTimeout(() => {
      if (room.gameOver || !room.started || player.eliminated) return;
      if (room.players[room.currentIdx]?.id !== player.id) return;
      handlePlayCard(
        room,
        player,
        foundCard,
        engine.pickBestColor(player),
        engine.pickSwapTarget(room, player),
        []
      );
    }, drawToPlayDelay);
  } else if (res.found && player.isHuman && !player.disconnected) {
    room.ticker = `${player.name} ম্যাচিং কার্ড পেয়েছেন — এখন খেলুন!`;
    scheduleTurnTimeout(room, player);
    emitGameState(room, { toasts: res.toasts, sfx: res.sfx, lastDrawnId: lastDrawn, lastDraw });
  } else {
    room.currentIdx = engine.nextActiveIndex(room, room.currentIdx, 1);
    advanceAndEmitTurn(room, { toasts: res.toasts, sfx: res.sfx, lastDraw });
  }
}

function handlePlayCard(room, player, card, chosenColor = null, swapTarget = null, prefixToasts = []) {
  const res = engine.applyPlayCard(room, player, card, chosenColor, swapTarget);
  if (!res) return;
  const toasts = [...prefixToasts, ...res.toasts];
  const lastPlay = {
    actorId: res.actorId,
    cards: (res.playedCards || [card]).slice(-5)
  };
  if (res.winner) {
    finishGame(room, res.winner);
    toasts.push({ text: `🏆 ${res.winner.winner.name} চ্যাম্পিয়ন!`, isDanger: false });
    emitGameState(room, { toasts, sfx: 'win', burstColors: res.burstColors, lastPlay });
    return;
  }
  advanceAndEmitTurn(room, {
    toasts,
    sfx: res.sfx,
    burstColors: res.burstColors,
    lastPlay,
    dramatic: isDramaticPlay(card, res),
    keepTicker: Boolean(res.toasts.length)
  });
}

function runBotTurn(room, bot, isTimeoutAuto = false) {
  if (room.gameOver || !room.started || bot.eliminated) return;
  if (room.players[room.currentIdx]?.id !== bot.id) return;

  const top = room.discard[room.discard.length - 1];
  const playable = bot.hand.filter(c => engine.isPlayable(room, c, top));
  const prefix = isTimeoutAuto
    ? [{ text: `⏰ ${bot.name}-এর সময় শেষ — অটো চাল!`, isDanger: false }]
    : [];

  if (room.pendingDraw > 0) {
    if (playable.length > 0) {
      playable.sort((a, b) => engine.drawValue(b) - engine.drawValue(a));
      handlePlayCard(room, bot, playable[0], engine.pickBestColor(bot), engine.pickSwapTarget(room, bot), prefix);
    } else {
      handleTakePenalty(room, bot);
    }
    return;
  }
  if (playable.length === 0) {
    handleDrawUntilPlayable(room, bot, true);
    return;
  }
  playable.sort((a, b) => engine.scoreBotCard(b, bot) - engine.scoreBotCard(a, bot));
  if (bot.hand.length === 2) {
    bot.unoSaid = true;
    prefix.push({ text: `⚡ ${bot.name}: UNO!`, isDanger: false });
  }
  handlePlayCard(room, bot, playable[0], engine.pickBestColor(bot), engine.pickSwapTarget(room, bot), prefix);
}

function startRoomMatch(room) {
  clearRoomTimers(room);

  // Drop any humans who disconnected and haven't reconnected before rematch
  room.members = room.members.filter(m => m.isBot || !m.disconnected);
  ensureRoomHost(room);
  if (!room.members.some(m => !m.isBot)) {
    deleteRoom(room);
    return;
  }

  // Keep host sync accurate in client lobby
  emitLobby(room);

  const players = room.members.map((m, idx) => ({
    id: idx,
    socketId: m.isBot ? null : m.socketId,
    token: m.isBot ? null : m.token,
    userInfo: m.isBot ? null : (m.userInfo || null),
    name: m.name,
    avatar: m.isBot ? '🤖' : engine.AVATARS[idx % engine.AVATARS.length],
    isHuman: !m.isBot,
    eliminated: false,
    unoSaid: false,
    disconnected: false,
    hand: []
  }));

  if (players.length === 1) {
    players.push({
      id: 1,
      socketId: null,
      token: null,
      userInfo: null,
      name: engine.pickUniqueBotName(players.map(p => p.name)),
      avatar: '🤖',
      isHuman: false,
      eliminated: false,
      unoSaid: false,
      disconnected: false,
      hand: []
    });
  }

  room.started = true;
  room.statsRecorded = false;
  engine.initMatch(room, players);

  logEvent('START', `room=${room.code} players=[${room.players.map(p => p.name).join(', ')}]`);
  io.to(room.code).emit('game_started', { roomCode: room.code });
  advanceAndEmitTurn(room, { keepTicker: true });
}

io.on('connection', (socket) => {
  let joinedRoomCode = null;
  const lastEventAt = new Map();

  function allowEvent(name, minGapMs = 120) {
    const now = Date.now();
    const prev = lastEventAt.get(name) || 0;
    if (now - prev < minGapMs) return false;
    lastEventAt.set(name, now);
    return true;
  }

  logEvent('CONNECT', `socket=${socket.id} online=${io.engine.clientsCount}`);
  socket.data.authUser = null;

  function applyAuthUserToCurrentRoom(userInfo) {
    if (!joinedRoomCode) return;
    const room = rooms.get(joinedRoomCode);
    if (!room) return;
    const member = room.members.find(m => !m.isBot && m.socketId === socket.id);
    if (member) member.userInfo = userInfo || null;
    const player = room.players.find(p => p.isHuman && p.socketId === socket.id);
    if (player) player.userInfo = userInfo || null;
  }

  async function resolveAuthToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return socket.data.authUser || null;
    const verified = await firebaseStore.verifyIdToken(rawToken);
    if (verified) {
      socket.data.authUser = verified;
      return verified;
    }
    return socket.data.authUser || null;
  }

  socket.on('auth_sync', async (payload = {}) => {
    if (!allowEvent('auth_sync', 300)) return;
    const rawToken = payload && typeof payload.idToken === 'string' ? payload.idToken : '';
    if (!rawToken) {
      socket.data.authUser = null;
      applyAuthUserToCurrentRoom(null);
      return;
    }
    const verified = await firebaseStore.verifyIdToken(rawToken);
    socket.data.authUser = verified || null;
    applyAuthUserToCurrentRoom(socket.data.authUser);
  });

  socket.on('host_room', async (payload = {}) => {
    if (!allowEvent('host_room', 500)) return;
    if (rooms.size >= MAX_ROOMS) {
      socket.emit('room_error', 'সার্ভার এখন পূর্ণ — একটু পর আবার চেষ্টা করুন।');
      return;
    }
    const userInfo = payload && payload.idToken
      ? await resolveAuthToken(payload.idToken)
      : (socket.data.authUser || null);
    if (joinedRoomCode) leaveCurrentRoom(true);
    const code = generateRoomCode();
    if (!code) {
      socket.emit('room_error', 'নতুন রুম তৈরি করা যাচ্ছে না — একটু পর চেষ্টা করুন।');
      return;
    }
    const cleanName = sanitizeName(payload && payload.name, 'হোস্ট');
    const token = generateToken();
    const room = {
      code,
      hostSocketId: socket.id,
      botSpeedFast: false,
      members: [{ socketId: socket.id, token, userInfo, name: cleanName, isBot: false, disconnected: false, disconnectTimer: null }],
      players: [],
      deck: [],
      discard: [],
      currentColor: 'red',
      currentIdx: 0,
      direction: 1,
      pendingDraw: 0,
      minStackVal: 0,
      started: false,
      gameOver: false,
      statsRecorded: false,
      ticker: '',
      winnerTitle: '',
      winnerDesc: '',
      cardUid: 1,
      turnDeadline: null,
      botTimer: null,
      turnTimer: null,
      cleanupTimer: null
    };
    rooms.set(code, room);
    joinedRoomCode = code;
    socket.join(code);
    logEvent('HOST', `room=${code} host="${cleanName}" auth=${userInfo ? 'yes' : 'guest'}`);
    socket.emit('session_token', { roomCode: code, token, name: cleanName });
    emitLobby(room);
  });

  socket.on('join_room', async (payload = {}) => {
    if (!allowEvent('join_room', 300)) return;
    const cleanCode = String((payload && payload.code) || '').trim();
    if (!/^\d{4}$/.test(cleanCode)) {
      socket.emit('room_error', 'সঠিক ৪ ডিজিট সংখ্যা কোড লিখুন।');
      return;
    }
    const room = rooms.get(cleanCode);
    if (!room) {
      socket.emit('room_error', 'এই রুম কোডটি পাওয়া যায়নি!');
      return;
    }
    if (room.started) {
      socket.emit('room_error', 'এই রুমে খেলা ইতোমধ্যে শুরু হয়ে গেছে!');
      return;
    }
    if (room.members.length >= 4) {
      socket.emit('room_error', 'রুমটি পূর্ণ (সর্বোচ্চ ৪ জন)।');
      return;
    }
    const userInfo = payload && payload.idToken
      ? await resolveAuthToken(payload.idToken)
      : (socket.data.authUser || null);
    if (joinedRoomCode) leaveCurrentRoom(true);
    const cleanName = sanitizeName(payload && payload.name, 'বন্ধু');
    const token = generateToken();
    room.members.push({ socketId: socket.id, token, userInfo, name: cleanName, isBot: false, disconnected: false, disconnectTimer: null });
    joinedRoomCode = cleanCode;
    socket.join(cleanCode);
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
    ensureRoomHost(room);
    logEvent('JOIN', `room=${cleanCode} player="${cleanName}" auth=${userInfo ? 'yes' : 'guest'} members=${room.members.length}`);
    socket.emit('session_token', { roomCode: cleanCode, token, name: cleanName });
    emitLobby(room);
  });

  socket.on('rejoin_room', async (payload = {}) => {
    if (!allowEvent('rejoin_room', 300)) return;
    const cleanCode = String((payload && payload.code) || '').trim();
    const token = typeof payload?.token === 'string' ? payload.token : '';
    if (!/^\d{4}$/.test(cleanCode) || !token) {
      socket.emit('rejoin_failed');
      return;
    }
    const room = rooms.get(cleanCode);
    if (!room) {
      socket.emit('rejoin_failed');
      return;
    }
    const member = room.members.find(m => !m.isBot && m.token === token);
    if (!member) {
      socket.emit('rejoin_failed');
      return;
    }

    const userInfo = payload && payload.idToken
      ? await resolveAuthToken(payload.idToken)
      : (socket.data.authUser || member.userInfo || null);

    if (joinedRoomCode && joinedRoomCode !== cleanCode) leaveCurrentRoom(true);

    // Transfer host ownership if this rejoining member was the previous host
    const wasHost = room.hostSocketId === member.socketId || !room.hostSocketId;
    if (member.disconnectTimer) {
      clearTimeout(member.disconnectTimer);
      member.disconnectTimer = null;
    }
    member.socketId = socket.id;
    member.disconnected = false;
    if (userInfo) member.userInfo = userInfo;
    if (wasHost) room.hostSocketId = socket.id;
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;

    joinedRoomCode = cleanCode;
    socket.join(cleanCode);
    ensureRoomHost(room);

    const player = room.players.find(p => p.token === token);
    if (player) {
      player.socketId = socket.id;
      player.disconnected = false;
      if (userInfo) player.userInfo = userInfo;
    }

    logEvent('REJOIN', `room=${cleanCode} player="${member.name}" started=${room.started}`);
    socket.emit('session_token', { roomCode: cleanCode, token, name: member.name });
    emitLobby(room);

    if (room.started || room.gameOver) {
      socket.emit('game_started', { roomCode: cleanCode });
      // If it's currently this player's turn and the game is active, replace grace bot timer with human turn timer
      if (room.started && !room.gameOver && player && room.players[room.currentIdx]?.id === player.id) {
        clearTimeout(room.botTimer);
        room.botTimer = null;
        setHumanTurnTicker(room, player);
        scheduleTurnTimeout(room, player);
      }
      emitGameState(room, {
        toasts: [{ text: `✅ ${member.name} আবার কানেক্ট হয়েছেন!`, isDanger: false }]
      });
    }
  });

  socket.on('add_bot', () => {
    if (!allowEvent('add_bot', 200)) return;
    const room = rooms.get(joinedRoomCode);
    if (!room || room.hostSocketId !== socket.id || room.started || room.members.length >= 4) return;
    const botName = engine.pickUniqueBotName(room.members.map(m => m.name));
    room.members.push({
      socketId: null,
      token: null,
      name: botName,
      isBot: true,
      disconnected: false,
      disconnectTimer: null
    });
    logEvent('BOT_ADD', `room=${room.code} bot="${botName}" members=${room.members.length}`);
    emitLobby(room);
  });

  socket.on('set_bot_speed', (payload = {}) => {
    if (!allowEvent('set_bot_speed', 200)) return;
    const room = rooms.get(joinedRoomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    room.botSpeedFast = Boolean(payload && payload.fast);
    emitLobby(room);
    if (room.started) {
      emitGameState(room, {
        toasts: [{
          text: room.botSpeedFast ? '🚀 হোস্ট বট স্পিড: ফাস্ট করেছেন' : '⚡ হোস্ট বট স্পিড: নরমাল করেছেন',
          isDanger: false
        }]
      });
    }
  });

  socket.on('start_game', () => {
    if (!allowEvent('start_game', 500)) return;
    const room = rooms.get(joinedRoomCode);
    if (!room || room.hostSocketId !== socket.id || room.started) return;
    startRoomMatch(room);
  });

  socket.on('player_action', (action = {}) => {
    if (!allowEvent('player_action', 100)) return;
    if (!action || typeof action !== 'object') return;
    const room = rooms.get(joinedRoomCode);
    if (!room || !room.started || room.gameOver) return;
    const seatIdx = room.players.findIndex(p => p.socketId === socket.id);
    if (seatIdx === -1) return;
    const player = room.players[seatIdx];
    if (player.eliminated || player.disconnected) return;

    if (action.kind === 'uno') {
      if (player.hand.length <= 2 && !player.unoSaid) {
        player.unoSaid = true;
        emitGameState(room, {
          toasts: [{ text: `🔥 ${player.name}: UNO!`, isDanger: false }],
          sfx: 'uno'
        });
      }
      return;
    }

    if (seatIdx !== room.currentIdx) return;

    if (action.kind === 'draw') {
      clearTimeout(room.turnTimer);
      room.turnTimer = null;
      if (room.pendingDraw > 0) handleTakePenalty(room, player);
      else handleDrawUntilPlayable(room, player, false);
      return;
    }

    if (action.kind === 'play') {
      const cardId = Number(action.cardId);
      if (!Number.isInteger(cardId)) return;
      const card = player.hand.find(c => c.id === cardId);
      const top = room.discard[room.discard.length - 1];
      if (!card || !engine.isPlayable(room, card, top)) return;
      clearTimeout(room.turnTimer);
      room.turnTimer = null;
      const chosenColor = engine.COLORS.includes(action.color) ? action.color : null;
      const swapId = Number(action.swapTargetId);
      const target = Number.isInteger(swapId) && swapId >= 0 && swapId < room.players.length
        ? room.players[swapId]
        : null;
      handlePlayCard(room, player, card, chosenColor, target);
    }
  });

  function leaveCurrentRoom(isVoluntary = false) {
    if (!joinedRoomCode) return;
    const code = joinedRoomCode;
    const room = rooms.get(code);
    socket.leave(code);
    joinedRoomCode = null;
    if (!room) return;

    const member = room.members.find(m => !m.isBot && m.socketId === socket.id);

    if (!room.started) {
      if (isVoluntary || room.gameOver) {
        if (member && member.disconnectTimer) clearTimeout(member.disconnectTimer);
        room.members = room.members.filter(m => m.socketId !== socket.id);
        const anyConnectedHuman = room.members.some(m => !m.isBot && !m.disconnected);
        if (!anyConnectedHuman) {
          deleteRoom(room);
          return;
        }
        ensureRoomHost(room);
        emitLobby(room);
        if (room.gameOver) emitGameState(room);
      } else if (member) {
        // Unexpected disconnect in lobby: keep seat briefly for refresh/reconnect
        member.disconnected = true;
        ensureRoomHost(room);
        emitLobby(room);
        member.disconnectTimer = setTimeout(() => {
          if (!rooms.has(code) || !member.disconnected) return;
          if (!room.started) {
            room.members = room.members.filter(m => m !== member);
            if (!room.members.some(m => !m.isBot)) {
              deleteRoom(room);
              return;
            }
            ensureRoomHost(room);
            emitLobby(room);
          }
        }, LOBBY_DISCONNECT_GRACE_MS);
      }
      return;
    }

    // Active game in progress
    const p = room.players.find(pl => pl.socketId === socket.id);
    if (isVoluntary) {
      // Remove from members so they don't appear as a ghost on rematch
      room.members = room.members.filter(m => m.socketId !== socket.id);
      if (p) {
        p.disconnected = true;
        p.socketId = null;
        p.token = null;
      }
      ensureRoomHost(room);
      emitLobby(room);
      const anyRemaining = room.players.some(pl => pl.isHuman && !pl.disconnected);
      if (!anyRemaining) {
        deleteRoom(room);
        return;
      }
      if (p) {
        const msg = `👋 ${p.name} রুম ছেড়ে চলে গেছেন — বট তার জায়গায় খেলবে`;
        emitGameState(room, { toasts: [{ text: msg, isDanger: true }] });
        if (room.currentIdx === p.id && !room.gameOver) {
          clearTimeout(room.turnTimer);
          scheduleBotMove(room, p, getBotDelay(room, false));
        }
      }
    } else {
      // Unexpected disconnect: keep token intact for seamless rejoin!
      if (member) member.disconnected = true;
      if (p) {
        p.disconnected = true;
        const msg = `⚠️ ${p.name} ডিসকানেক্ট হয়েছেন — রিকানেক্টের অপেক্ষায়`;
        emitGameState(room, { toasts: [{ text: msg, isDanger: true }] });
        if (room.currentIdx === p.id && !room.gameOver) {
          clearTimeout(room.turnTimer);
          scheduleBotMove(room, p, TURN_BOT_GRACE_MS);
        }
      }
      ensureRoomHost(room);
      emitLobby(room);

      const remainingHumans = room.players.some(pl => pl.isHuman && !pl.disconnected);
      if (!remainingHumans) {
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = setTimeout(() => {
          if (!rooms.has(code)) return;
          const stillEmpty = !room.players.some(pl => pl.isHuman && !pl.disconnected);
          if (stillEmpty) deleteRoom(room);
        }, EMPTY_ROOM_CLEANUP_MS);
      }
    }
  }

  socket.on('leave_room', () => {
    logEvent('LEAVE', `socket=${socket.id} room=${joinedRoomCode || '-'}`);
    leaveCurrentRoom(true);
  });

  socket.on('disconnect', (reason) => {
    logEvent('DISCONNECT', `socket=${socket.id} room=${joinedRoomCode || '-'} reason=${reason} online=${io.engine.clientsCount}`);
    leaveCurrentRoom(false);
  });
});

function gracefulShutdown(signal) {
  logEvent('SHUTDOWN', `signal=${signal}`);
  for (const room of rooms.values()) clearRoomTimers(room);
  rooms.clear();
  io.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

if (require.main === module) {
  firebaseStore.initFirebaseAdmin();
  server.listen(PORT, HOST, () => {
    console.log(`UNO No Mercy server running on http://localhost:${PORT}`);
  });
}

module.exports = { app, server, io, rooms };
