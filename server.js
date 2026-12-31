'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingTimeout: 25000,
  pingInterval: 10000
});

const PORT = process.env.PORT || 3000;
const COLORS = ['red', 'blue', 'green', 'yellow'];
const COLOR_BN = { red: 'লাল', blue: 'নীল', green: 'সবুজ', yellow: 'হলুদ', wild: 'ওয়াইল্ড' };
const AVATARS = ['😎', '🦊', '🐯', '🐼'];
const BOT_NAMES = ['রাফি (বট)', 'তানহা (বট)', 'সাকিব (বট)', 'নিহা (বট)'];
const MERCY_LIMIT = 25;

// Serve static frontend
app.use(express.static(path.join(__dirname, 'public')));

function logEvent(tag, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${tag}] ${msg}`);
}

app.get('/health', (_req, res) => {
  const roomList = Array.from(rooms.values()).map(r => ({
    code: r.code,
    started: r.started,
    humans: r.started
      ? r.players.filter(p => p.isHuman && !p.disconnected).length
      : r.members.filter(m => !m.isBot).length,
    totalSeats: r.started ? r.players.length : r.members.length
  }));
  res.json({
    ok: true,
    onlinePlayers: io.engine.clientsCount,
    activeRooms: rooms.size,
    rooms: roomList,
    uptimeSec: Math.round(process.uptime())
  });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// In-memory rooms store
const rooms = new Map();

function generateRoomCode() {
  for (let i = 0; i < 50; i++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  return String(Date.now()).slice(-4);
}

function makeCard(room, color, value) {
  return {
    id: room.cardUid++,
    color,
    value,
    rot: Math.floor(Math.random() * 34) - 17,
    ox: Math.floor(Math.random() * 14) - 7,
    oy: Math.floor(Math.random() * 14) - 7
  };
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function buildDeck(room) {
  const d = [];
  for (const c of COLORS) {
    d.push(makeCard(room, c, '0'));
    for (let n = 1; n <= 9; n++) {
      d.push(makeCard(room, c, String(n)));
      d.push(makeCard(room, c, String(n)));
    }
    for (const act of ['skip', 'reverse', 'skip_all', 'discard_all', '+2', '+4']) {
      d.push(makeCard(room, c, act));
      d.push(makeCard(room, c, act));
    }
  }
  for (let i = 0; i < 4; i++) {
    d.push(makeCard(room, 'wild', 'rev+4'));
    d.push(makeCard(room, 'wild', '+6'));
    d.push(makeCard(room, 'wild', '+10'));
    d.push(makeCard(room, 'wild', 'roulette'));
  }
  return shuffle(d);
}

function drawOne(room) {
  if (room.deck.length === 0) {
    if (room.discard.length <= 1) {
      room.deck = shuffle(buildDeck(room).slice(0, 60));
    } else {
      const top = room.discard.pop();
      room.deck = shuffle(room.discard);
      room.discard = [top];
    }
  }
  return room.deck.pop();
}

function drawValue(card) {
  if (!card) return 0;
  if (card.value === '+2') return 2;
  if (card.value === '+4' || card.value === 'rev+4') return 4;
  if (card.value === '+6') return 6;
  if (card.value === '+10') return 10;
  return 0;
}

function isPlayable(room, card, top) {
  if (room.pendingDraw > 0) return drawValue(card) >= room.minStackVal;
  if (card.color === 'wild') return true;
  if (card.color === room.currentColor) return true;
  if (top && card.value === top.value) return true;
  return false;
}

function activePlayers(room) {
  return room.players.filter(p => !p.eliminated);
}

function nextActiveIndex(room, fromIdx, steps = 1) {
  let idx = fromIdx;
  let moved = 0;
  let guard = 0;
  const len = room.players.length;
  while (moved < steps && guard < 20) {
    idx = (idx + room.direction + len) % len;
    if (!room.players[idx].eliminated) moved++;
    guard++;
  }
  return idx;
}

function emitLobby(room) {
  io.to(room.code).emit('lobby_update', {
    roomCode: room.code,
    hostSocketId: room.hostSocketId,
    members: room.members.map((m, idx) => ({
      socketId: m.socketId,
      name: m.name,
      isBot: m.isBot,
      seatIdx: idx,
      avatar: m.isBot ? '🤖' : AVATARS[idx % AVATARS.length]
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
      : new Array(p.hand.length).fill({ id: -1, color: 'wild', value: '?' })
  }));
}

function emitGameState(room, toastMsg = null, isDanger = false, sfx = null) {
  room.players.forEach((p, seatIdx) => {
    if (!p.isHuman || !p.socketId) return;
    io.to(p.socketId).emit('game_state', {
      seatIdx,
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
      toast: toastMsg ? { text: toastMsg, isDanger } : null,
      sfx
    });
  });
}

function pickBestColor(player) {
  const counts = { red: 0, blue: 0, green: 0, yellow: 0 };
  for (const c of player.hand) {
    if (counts[c.color] !== undefined) counts[c.color]++;
  }
  return COLORS.reduce((best, col) => (counts[col] > counts[best] ? col : best), 'red');
}

function pickSwapTarget(room, player) {
  const others = activePlayers(room).filter(p => p.id !== player.id);
  if (!others.length) return null;
  others.sort((a, b) => a.hand.length - b.hand.length);
  return others[0];
}

function scoreBotCard(card, bot) {
  if (card.value === '+10') return 95;
  if (card.value === '+6') return 85;
  if (card.value === 'discard_all') return 80;
  if (card.value === 'skip_all') return 75;
  if (card.value === 'rev+4') return 72;
  if (card.value === '+4') return 68;
  if (card.value === 'roulette') return 66;
  if (card.value === '+2') return 60;
  if (card.value === '7' && bot.hand.length >= 6) return 65;
  if (card.value === 'skip' || card.value === 'reverse') return 50;
  return 10 + (Number(card.value) || 0);
}

function checkMercy(room, player) {
  if (!player.eliminated && player.hand.length >= MERCY_LIMIT) {
    player.eliminated = true;
    room.deck.push(...player.hand);
    player.hand = [];
    shuffle(room.deck);
    const msg = `💀 ${player.name} ২৫+ কার্ডে নো মার্সি আউট!`;
    room.ticker = msg;
    emitGameState(room, msg, true, 'ko');
    return true;
  }
  return false;
}

function checkWinner(room) {
  const alive = activePlayers(room);
  const emptyWinner = alive.find(p => p.hand.length === 0);
  if (emptyWinner) {
    finishGame(room, emptyWinner, `${emptyWinner.name} সব কার্ড শেষ করে চ্যাম্পিয়ন হয়েছেন!`);
    return true;
  }
  if (alive.length === 1) {
    finishGame(room, alive[0], `বাকি সবাই ২৫ কার্ডে আউট! ${alive[0].name} শেষ টিকে থাকা বিজয়ী!`);
    return true;
  }
  return false;
}

function finishGame(room, winner, desc) {
  room.gameOver = true;
  room.started = false;
  clearTimeout(room.botTimer);
  room.winnerTitle = `🏆 ${winner.name} জিতেছেন!`;
  room.winnerDesc = desc;
  room.ticker = desc;
  logEvent('WIN', `room=${room.code} winner="${winner.name}"`);
  emitGameState(room, `🏆 ${winner.name} চ্যাম্পিয়ন!`, false, 'win');
}

function startTurn(room) {
  if (room.gameOver || checkWinner(room)) return;
  clearTimeout(room.botTimer);
  if (room.players[room.currentIdx].eliminated) {
    room.currentIdx = nextActiveIndex(room, room.currentIdx, 1);
  }
  const p = room.players[room.currentIdx];
  const top = room.discard[room.discard.length - 1];

  if (p.isHuman && !p.disconnected) {
    const canPlay = p.hand.some(c => isPlayable(room, c, top));
    if (room.pendingDraw > 0) {
      room.ticker = canPlay
        ? `🔥 +${room.pendingDraw} স্ট্যাক! ${p.name}, সমান/বড় ড্র কার্ড দিন বা +${room.pendingDraw} নিন।`
        : `💥 ${p.name}-এর স্ট্যাক করার কার্ড নেই! +${room.pendingDraw} নিতে হবে।`;
    } else if (!canPlay) {
      room.ticker = `${p.name}, খেলার মতো কার্ড নেই — ডেক থেকে টানুন!`;
    } else {
      room.ticker = `${p.name}-এর পালা!`;
    }
    emitGameState(room);
  } else {
    room.ticker = `${p.name} ভাবছে…`;
    emitGameState(room);
    room.botTimer = setTimeout(() => runBotTurn(room, p), 850);
  }
}

function takeStackedPenalty(room, player) {
  const amt = room.pendingDraw;
  room.pendingDraw = 0;
  room.minStackVal = 0;
  for (let i = 0; i < amt; i++) player.hand.push(drawOne(room));
  const msg = `💥 ${player.name} +${amt} কার্ড খেয়েছে!`;
  room.ticker = msg;
  emitGameState(room, msg, true, 'boom');
  checkMercy(room, player);
  if (checkWinner(room)) return;
  room.currentIdx = nextActiveIndex(room, room.currentIdx, 1);
  startTurn(room);
}

function drawUntilPlayable(room, player, autoPlayIfBot = true) {
  const top = room.discard[room.discard.length - 1];
  let drawn = 0;
  let found = null;
  while (!found && drawn < 14 && !player.eliminated) {
    const c = drawOne(room);
    player.hand.push(c);
    drawn++;
    if (checkMercy(room, player)) {
      if (!checkWinner(room)) {
        room.currentIdx = nextActiveIndex(room, room.currentIdx, 1);
        startTurn(room);
      }
      return;
    }
    if (isPlayable(room, c, top)) found = c;
  }
  const msg = `${player.name} ${drawn}টি কার্ড টেনেছে`;
  room.ticker = msg;
  emitGameState(room, msg, false, 'draw');

  if (found && (!player.isHuman || player.disconnected) && autoPlayIfBot) {
    executePlay(room, player, found, pickBestColor(player), pickSwapTarget(room, player));
  } else if (found && player.isHuman && !player.disconnected) {
    room.ticker = `${player.name} ম্যাচিং কার্ড পেয়েছেন — এখন খেলুন!`;
    emitGameState(room);
  } else {
    room.currentIdx = nextActiveIndex(room, room.currentIdx, 1);
    startTurn(room);
  }
}

function runBotTurn(room, bot) {
  if (room.gameOver || bot.eliminated) return;
  const top = room.discard[room.discard.length - 1];
  const playable = bot.hand.filter(c => isPlayable(room, c, top));
  if (room.pendingDraw > 0) {
    if (playable.length > 0) {
      playable.sort((a, b) => drawValue(b) - drawValue(a));
      executePlay(room, bot, playable[0], pickBestColor(bot), pickSwapTarget(room, bot));
    } else {
      takeStackedPenalty(room, bot);
    }
    return;
  }
  if (playable.length === 0) {
    drawUntilPlayable(room, bot, true);
    return;
  }
  playable.sort((a, b) => scoreBotCard(b, bot) - scoreBotCard(a, bot));
  if (bot.hand.length === 2) {
    bot.unoSaid = true;
    emitGameState(room, `⚡ ${bot.name}: UNO!`, false, 'uno');
  }
  executePlay(room, bot, playable[0], pickBestColor(bot), pickSwapTarget(room, bot));
}

function executePlay(room, player, card, chosenColor = null, swapTarget = null) {
  if (room.gameOver) return;
  const idx = player.hand.findIndex(c => c.id === card.id);
  if (idx === -1) return;
  player.hand.splice(idx, 1);
  card.rot = Math.floor(Math.random() * 34) - 17;
  card.ox = Math.floor(Math.random() * 14) - 7;
  card.oy = Math.floor(Math.random() * 14) - 7;
  room.discard.push(card);

  let toastMsg = '';
  let isDanger = false;
  let sfx = 'play';

  // UNO check
  if (player.isHuman && player.hand.length === 1) {
    if (!player.unoSaid) {
      toastMsg = `⚠️ ${player.name} UNO চাপেননি! +2 পেনাল্টি!`;
      isDanger = true;
      sfx = 'boom';
      player.hand.push(drawOne(room), drawOne(room));
    } else {
      toastMsg = `🔥 ${player.name}: UNO!`;
      sfx = 'uno';
    }
    player.unoSaid = false;
  } else if (player.hand.length > 1) {
    player.unoSaid = false;
  }

  room.currentColor = card.color === 'wild'
    ? (COLORS.includes(chosenColor) ? chosenColor : pickBestColor(player))
    : card.color;

  let stepAdvance = 1;
  let skipTurnForRoulette = false;
  const dv = drawValue(card);

  if (dv > 0) {
    room.pendingDraw += dv;
    room.minStackVal = Math.max(room.minStackVal, dv);
    if (card.value === 'rev+4') room.direction *= -1;
    sfx = 'stack';
    isDanger = dv >= 6;
    toastMsg = `🔥 ${player.name}: ${card.value.toUpperCase()}! স্ট্যাক এখন +${room.pendingDraw}`;
    room.ticker = toastMsg;
  } else if (card.value === 'skip') {
    sfx = 'skip';
    stepAdvance = 2;
    toastMsg = `🚫 ${player.name} পরের জনকে স্কিপ করেছে!`;
    room.ticker = toastMsg;
  } else if (card.value === 'reverse') {
    sfx = 'reverse';
    room.direction *= -1;
    if (activePlayers(room).length === 2) stepAdvance = 2;
    toastMsg = `⇄ ${player.name} খেলার দিক উল্টে দিয়েছে!`;
    room.ticker = toastMsg;
  } else if (card.value === 'skip_all') {
    sfx = 'skip';
    stepAdvance = 0;
    toastMsg = `⏭️ ${player.name}: Skip Everyone! আবার ওর পালা!`;
    room.ticker = toastMsg;
  } else if (card.value === 'discard_all') {
    const sameColor = player.hand.filter(c => c.color === card.color);
    if (sameColor.length > 0) {
      player.hand = player.hand.filter(c => c.color !== card.color);
      sameColor.forEach(sc => {
        sc.rot = Math.floor(Math.random() * 34) - 17;
        room.discard.push(sc);
      });
    }
    toastMsg = `🗑️ ${player.name} সব ${COLOR_BN[card.color]} কার্ড ফেলেছে! (${sameColor.length + 1}টি)`;
    room.ticker = toastMsg;
  } else if (card.value === '7') {
    const target = (swapTarget && !swapTarget.eliminated && swapTarget.id !== player.id)
      ? swapTarget
      : pickSwapTarget(room, player);
    if (target) {
      const tmp = player.hand;
      player.hand = target.hand;
      target.hand = tmp;
      sfx = 'swap';
      toastMsg = `🔄 ${player.name} আর ${target.name} হাত বদল করেছে!`;
      room.ticker = toastMsg;
    }
  } else if (card.value === '0') {
    const alive = activePlayers(room);
    if (alive.length > 1) {
      const saved = alive.map(p => p.hand);
      if (room.direction === 1) {
        for (let i = 0; i < alive.length; i++) alive[(i + 1) % alive.length].hand = saved[i];
      } else {
        for (let i = 0; i < alive.length; i++) alive[(i - 1 + alive.length) % alive.length].hand = saved[i];
      }
      sfx = 'swap';
      toastMsg = '🔁 ০ কার্ড! সবার হাত পরের জনের কাছে চলে গেছে!';
      room.ticker = toastMsg;
    }
  } else if (card.value === 'roulette') {
    const victim = room.players[nextActiveIndex(room, room.currentIdx, 1)];
    let drawnCount = 0;
    let hit = false;
    while (!hit && drawnCount < 25 && !victim.eliminated) {
      const c = drawOne(room);
      victim.hand.push(c);
      drawnCount++;
      if (c.color === room.currentColor) hit = true;
      if (checkMercy(room, victim)) break;
    }
    sfx = 'boom';
    isDanger = true;
    toastMsg = `🎡 কালার রুলেট (${COLOR_BN[room.currentColor]})! ${victim.name} ${drawnCount}টি কার্ড টেনেছে!`;
    room.ticker = toastMsg;
    skipTurnForRoulette = true;
  } else {
    room.ticker = `${player.name} ${COLOR_BN[card.color]} ${card.value} খেলেছে।`;
  }

  emitGameState(room, toastMsg || null, isDanger, sfx);

  if (player.hand.length === 0 && !player.eliminated) {
    checkWinner(room);
    return;
  }
  if (checkWinner(room)) return;

  room.currentIdx = nextActiveIndex(room, room.currentIdx, skipTurnForRoulette ? 2 : stepAdvance);
  startTurn(room);
}

function startRoomMatch(room) {
  clearTimeout(room.botTimer);
  room.cardUid = 1;
  room.deck = buildDeck(room);
  room.discard = [];
  room.currentIdx = 0;
  room.direction = 1;
  room.pendingDraw = 0;
  room.minStackVal = 0;
  room.gameOver = false;
  room.started = true;
  room.winnerTitle = '';
  room.winnerDesc = '';

  room.players = room.members.map((m, idx) => ({
    id: idx,
    socketId: m.isBot ? null : m.socketId,
    name: m.name,
    avatar: m.isBot ? '🤖' : AVATARS[idx % AVATARS.length],
    isHuman: !m.isBot,
    eliminated: false,
    unoSaid: false,
    disconnected: false,
    hand: []
  }));

  if (room.players.length === 1) {
    room.players.push({
      id: 1,
      socketId: null,
      name: BOT_NAMES[0],
      avatar: '🤖',
      isHuman: false,
      eliminated: false,
      unoSaid: false,
      disconnected: false,
      hand: []
    });
  }

  for (let r = 0; r < 7; r++) {
    for (const p of room.players) p.hand.push(drawOne(room));
  }

  let first = drawOne(room);
  let tries = 0;
  while (first.color === 'wild' && tries < 30) {
    room.deck.unshift(first);
    first = drawOne(room);
    tries++;
  }
  if (first.color === 'wild') first = makeCard(room, 'red', '5');
  first.rot = -6;
  first.ox = 0;
  first.oy = 0;
  room.discard.push(first);
  room.currentColor = first.color;
  room.ticker = 'খেলা শুরু! কার্ড খেলুন বা ডেক থেকে টানুন।';

  logEvent('START', `room=${room.code} players=[${room.players.map(p => p.name).join(', ')}]`);
  io.to(room.code).emit('game_started', { roomCode: room.code });
  startTurn(room);
}

io.on('connection', (socket) => {
  let joinedRoomCode = null;
  logEvent('CONNECT', `socket=${socket.id} online=${io.engine.clientsCount}`);

  socket.on('host_room', ({ name } = {}) => {
    if (joinedRoomCode) leaveCurrentRoom();
    const code = generateRoomCode();
    const cleanName = String(name || 'হোস্ট').trim().slice(0, 14) || 'হোস্ট';
    const room = {
      code,
      hostSocketId: socket.id,
      members: [{ socketId: socket.id, name: cleanName, isBot: false }],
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
      ticker: '',
      winnerTitle: '',
      winnerDesc: '',
      cardUid: 1,
      botTimer: null
    };
    rooms.set(code, room);
    joinedRoomCode = code;
    socket.join(code);
    logEvent('HOST', `room=${code} host="${cleanName}"`);
    emitLobby(room);
  });

  socket.on('join_room', ({ code, name } = {}) => {
    const cleanCode = String(code || '').trim();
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
    if (joinedRoomCode) leaveCurrentRoom();
    const cleanName = String(name || 'বন্ধু').trim().slice(0, 14) || 'বন্ধু';
    room.members.push({ socketId: socket.id, name: cleanName, isBot: false });
    joinedRoomCode = cleanCode;
    socket.join(cleanCode);
    logEvent('JOIN', `room=${cleanCode} player="${cleanName}" members=${room.members.length}`);
    emitLobby(room);
  });

  socket.on('add_bot', () => {
    const room = rooms.get(joinedRoomCode);
    if (!room || room.hostSocketId !== socket.id || room.started || room.members.length >= 4) return;
    const botName = BOT_NAMES[room.members.length % BOT_NAMES.length];
    room.members.push({
      socketId: null,
      name: botName,
      isBot: true
    });
    logEvent('BOT_ADD', `room=${room.code} bot="${botName}" members=${room.members.length}`);
    emitLobby(room);
  });

  socket.on('start_game', () => {
    const room = rooms.get(joinedRoomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    startRoomMatch(room);
  });

  socket.on('player_action', (action = {}) => {
    const room = rooms.get(joinedRoomCode);
    if (!room || !room.started || room.gameOver) return;
    const seatIdx = room.players.findIndex(p => p.socketId === socket.id);
    if (seatIdx === -1) return;
    const player = room.players[seatIdx];
    if (player.eliminated) return;

    if (action.kind === 'uno') {
      if (player.hand.length <= 2) {
        player.unoSaid = true;
        emitGameState(room, `🔥 ${player.name}: UNO!`, false, 'uno');
      }
      return;
    }

    if (seatIdx !== room.currentIdx) return;

    if (action.kind === 'draw') {
      if (room.pendingDraw > 0) takeStackedPenalty(room, player);
      else drawUntilPlayable(room, player, false);
      return;
    }

    if (action.kind === 'play') {
      const card = player.hand.find(c => c.id === action.cardId);
      const top = room.discard[room.discard.length - 1];
      if (!card || !isPlayable(room, card, top)) return;
      const target = action.swapTargetId !== undefined ? room.players[action.swapTargetId] : null;
      executePlay(room, player, card, action.color || null, target);
    }
  });

  function leaveCurrentRoom() {
    if (!joinedRoomCode) return;
    const room = rooms.get(joinedRoomCode);
    socket.leave(joinedRoomCode);
    joinedRoomCode = null;
    if (!room) return;

    if (!room.started) {
      room.members = room.members.filter(m => m.socketId !== socket.id);
      const anyHuman = room.members.some(m => !m.isBot);
      if (!anyHuman) {
        clearTimeout(room.botTimer);
        rooms.delete(room.code);
        return;
      }
      if (room.hostSocketId === socket.id) {
        const nextHuman = room.members.find(m => !m.isBot);
        room.hostSocketId = nextHuman.socketId;
      }
      emitLobby(room);
    } else {
      const p = room.players.find(pl => pl.socketId === socket.id);
      if (p) {
        p.disconnected = true;
        p.isHuman = false;
        const msg = `⚠️ ${p.name} ডিসকানেক্ট হয়েছেন — বট তার জায়গায় খেলবে`;
        emitGameState(room, msg, true);
        if (room.currentIdx === p.id && !room.gameOver) {
          clearTimeout(room.botTimer);
          room.botTimer = setTimeout(() => runBotTurn(room, p), 900);
        }
      }
      const remainingHumans = room.players.some(pl => pl.isHuman && !pl.disconnected);
      if (!remainingHumans) {
        clearTimeout(room.botTimer);
        rooms.delete(room.code);
      }
    }
  }

  socket.on('leave_room', () => {
    logEvent('LEAVE', `socket=${socket.id} room=${joinedRoomCode || '-'}`);
    leaveCurrentRoom();
  });
  socket.on('disconnect', (reason) => {
    logEvent('DISCONNECT', `socket=${socket.id} room=${joinedRoomCode || '-'} reason=${reason} online=${io.engine.clientsCount}`);
    leaveCurrentRoom();
  });
});

server.listen(PORT, () => {
  console.log(`UNO No Mercy server running on http://localhost:${PORT}`);
});
