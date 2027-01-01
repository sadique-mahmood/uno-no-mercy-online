'use strict';

const fs = require('fs');
const path = require('path');

let adminApp = null;
let adminAuth = null;
let adminDb = null;
let FieldValue = null;
let publicConfig = null;
let initialized = false;

const CONFIG_PATH = path.join(__dirname, 'firebase-applet-config.json');

function loadPublicConfig() {
  if (publicConfig) return publicConfig;
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    publicConfig = {
      apiKey: parsed.apiKey || '',
      appId: parsed.appId || '',
      authDomain: parsed.authDomain || '',
      projectId: parsed.projectId || '',
      messagingSenderId: parsed.messagingSenderId || '',
      storageBucket: parsed.storageBucket || '',
      firestoreDatabaseId: parsed.firestoreDatabaseId || ''
    };
  } catch (_) {
    publicConfig = null;
  }
  return publicConfig;
}

function initFirebaseAdmin() {
  if (initialized) return Boolean(adminDb && adminAuth);
  initialized = true;

  if (process.env.DISABLE_FIREBASE === '1') {
    return false;
  }

  const cfg = loadPublicConfig();
  if (!cfg || !cfg.projectId || !cfg.firestoreDatabaseId) {
    console.warn('[FIREBASE] firebase-applet-config.json missing or incomplete; auth/stats persistence disabled.');
    return false;
  }

  try {
    const { initializeApp, getApps, applicationDefault } = require('firebase-admin/app');
    const { getAuth } = require('firebase-admin/auth');
    const { getFirestore, FieldValue: FV } = require('firebase-admin/firestore');

    const appOpts = { projectId: cfg.projectId };
    // Use ADC automatically on Cloud Run; only pass credential explicitly if GOOGLE_APPLICATION_CREDENTIALS is set
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      appOpts.credential = applicationDefault();
    }
    adminApp = getApps().length ? getApps()[0] : initializeApp(appOpts);
    adminAuth = getAuth(adminApp);
    adminDb = getFirestore(adminApp, cfg.firestoreDatabaseId);
    FieldValue = FV;
    console.log(`[FIREBASE] Admin ready for project=${cfg.projectId} db=${cfg.firestoreDatabaseId}`);
    return true;
  } catch (err) {
    console.warn('[FIREBASE] Admin init failed:', err && err.message ? err.message : err);
    adminApp = null;
    adminAuth = null;
    adminDb = null;
    return false;
  }
}

function isEnabled() {
  return initFirebaseAdmin();
}

function computeLevel(xp) {
  const safeXp = Math.max(0, Number(xp) || 0);
  // Level 1: 0-99, Level 2: 100-249, etc. (grows smoothly)
  return Math.floor(Math.sqrt(safeXp / 50)) + 1;
}

function sanitizeDisplayName(raw, fallback = 'প্লেয়ার') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 14);
  return cleaned || fallback;
}

function sanitizePhotoURL(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, 500);
  return /^https:\/\//i.test(trimmed) ? trimmed : '';
}

async function verifyIdToken(token) {
  if (!token || typeof token !== 'string' || token.length < 20) return null;
  if (!initFirebaseAdmin()) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    if (!decoded || !decoded.uid) return null;
    return {
      uid: decoded.uid,
      name: sanitizeDisplayName(decoded.name || '', 'প্লেয়ার'),
      photoURL: sanitizePhotoURL(decoded.picture || ''),
      emailVerified: Boolean(decoded.email_verified)
    };
  } catch (_) {
    return null;
  }
}

async function syncLeaderboardFromProfile(uid, profile) {
  if (!adminDb || !uid || !profile) return;
  const lbRef = adminDb.collection('leaderboard').doc(uid);
  await lbRef.set({
    uid,
    displayName: sanitizeDisplayName(profile.displayName, 'প্লেয়ার'),
    photoURL: sanitizePhotoURL(profile.photoURL),
    wins: Math.max(0, Number(profile.wins) || 0),
    gamesPlayed: Math.max(0, Number(profile.gamesPlayed) || 0),
    winStreak: Math.max(0, Number(profile.winStreak) || 0),
    xp: Math.max(0, Number(profile.xp) || 0),
    level: Math.max(1, Number(profile.level) || 1),
    updatedAt: FieldValue.serverTimestamp()
  });
}

async function ensureProfile(userInfo, preferredName) {
  if (!initFirebaseAdmin() || !userInfo || !userInfo.uid) return null;
  const uid = userInfo.uid;
  const profileRef = adminDb.collection('profiles').doc(uid);
  const snap = await profileRef.get();
  if (snap.exists) {
    const data = snap.data();
    // Keep leaderboard synced if displayName was updated via fallback client write
    await syncLeaderboardFromProfile(uid, data);
    return { uid, ...data };
  }
  const initial = {
    ownerId: uid,
    displayName: sanitizeDisplayName(preferredName || userInfo.name, 'প্লেয়ার'),
    photoURL: sanitizePhotoURL(userInfo.photoURL),
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    eliminations: 0,
    winStreak: 0,
    bestStreak: 0,
    xp: 0,
    level: 1,
    updatedAt: FieldValue.serverTimestamp()
  };
  await profileRef.set(initial);
  await syncLeaderboardFromProfile(uid, initial);
  return { uid, ...initial, updatedAt: new Date().toISOString() };
}

async function updateProfileName(userInfo, newName) {
  if (!initFirebaseAdmin() || !userInfo || !userInfo.uid) return null;
  const cleanName = sanitizeDisplayName(newName, userInfo.name || 'প্লেয়ার');
  const uid = userInfo.uid;
  const profileRef = adminDb.collection('profiles').doc(uid);

  const updated = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(profileRef);
    const base = snap.exists ? snap.data() : {
      ownerId: uid,
      photoURL: sanitizePhotoURL(userInfo.photoURL),
      gamesPlayed: 0,
      wins: 0,
      losses: 0,
      eliminations: 0,
      winStreak: 0,
      bestStreak: 0,
      xp: 0,
      level: 1
    };
    const next = {
      ...base,
      ownerId: uid,
      displayName: cleanName,
      photoURL: sanitizePhotoURL(base.photoURL || userInfo.photoURL),
      updatedAt: FieldValue.serverTimestamp()
    };
    tx.set(profileRef, next);
    return next;
  });

  await syncLeaderboardFromProfile(uid, updated);
  return { uid, ...updated, updatedAt: new Date().toISOString() };
}

async function recordMatchResult({
  userInfo,
  mode,
  roomCode = '',
  won,
  eliminated = false,
  playerCount = 2,
  winnerName = ''
}) {
  if (!initFirebaseAdmin() || !userInfo || !userInfo.uid) return null;
  const uid = userInfo.uid;
  const safeMode = mode === 'online' ? 'online' : 'solo';
  const safePlayers = Math.min(4, Math.max(2, Number(playerCount) || 2));
  const safeRoom = safeMode === 'online' ? String(roomCode || '').slice(0, 8) : '';
  const safeWinnerName = sanitizeDisplayName(winnerName, won ? userInfo.name : 'প্লেয়ার');

  // Authoritative XP calculation on server
  let xpEarned;
  if (safeMode === 'online') {
    xpEarned = won ? (50 + (safePlayers - 2) * 15) : (eliminated ? 12 : 18);
  } else {
    xpEarned = won ? 30 : (eliminated ? 6 : 10);
  }

  const profileRef = adminDb.collection('profiles').doc(uid);
  const lbRef = adminDb.collection('leaderboard').doc(uid);
  const matchRef = adminDb.collection('matches').doc();

  const result = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(profileRef);
    const prev = snap.exists ? snap.data() : {
      ownerId: uid,
      displayName: sanitizeDisplayName(userInfo.name, 'প্লেয়ার'),
      photoURL: sanitizePhotoURL(userInfo.photoURL),
      gamesPlayed: 0,
      wins: 0,
      losses: 0,
      eliminations: 0,
      winStreak: 0,
      bestStreak: 0,
      xp: 0,
      level: 1
    };

    const gamesPlayed = (Number(prev.gamesPlayed) || 0) + 1;
    const wins = (Number(prev.wins) || 0) + (won ? 1 : 0);
    const losses = (Number(prev.losses) || 0) + (won ? 0 : 1);
    const eliminations = (Number(prev.eliminations) || 0) + (eliminated ? 1 : 0);
    const winStreak = won ? (Number(prev.winStreak) || 0) + 1 : 0;
    const bestStreak = Math.max(Number(prev.bestStreak) || 0, winStreak);
    const xp = (Number(prev.xp) || 0) + xpEarned;
    const level = computeLevel(xp);
    const displayName = sanitizeDisplayName(prev.displayName || userInfo.name, 'প্লেয়ার');
    const photoURL = sanitizePhotoURL(prev.photoURL || userInfo.photoURL);

    const nextProfile = {
      ownerId: uid,
      displayName,
      photoURL,
      gamesPlayed,
      wins,
      losses,
      eliminations,
      winStreak,
      bestStreak,
      xp,
      level,
      updatedAt: FieldValue.serverTimestamp()
    };

    tx.set(profileRef, nextProfile);
    tx.set(lbRef, {
      uid,
      displayName,
      photoURL,
      wins,
      gamesPlayed,
      winStreak,
      xp,
      level,
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.set(matchRef, {
      ownerId: uid,
      mode: safeMode,
      roomCode: safeRoom,
      won: Boolean(won),
      eliminated: Boolean(eliminated),
      playerCount: safePlayers,
      xpEarned,
      winnerName: safeWinnerName,
      createdAt: FieldValue.serverTimestamp()
    });

    return {
      profile: { ...nextProfile, updatedAt: new Date().toISOString() },
      xpEarned,
      leveledUp: level > (Number(prev.level) || 1)
    };
  });

  return result;
}

module.exports = {
  loadPublicConfig,
  initFirebaseAdmin,
  isEnabled,
  verifyIdToken,
  ensureProfile,
  updateProfileName,
  recordMatchResult,
  computeLevel,
  sanitizeDisplayName
};
