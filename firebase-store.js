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

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'sadikmahmudbadhan@gmail.com').trim().toLowerCase();

function sanitizePhotoURL(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, 500);
  if (!/^https:\/\//i.test(trimmed)) return '';
  return 'https://' + trimmed.slice(8);
}

function isAdminUser(userInfo) {
  return Boolean(
    userInfo
    && userInfo.emailVerified === true
    && typeof userInfo.email === 'string'
    && userInfo.email.toLowerCase() === ADMIN_EMAIL
  );
}

async function verifyIdToken(token) {
  if (!token || typeof token !== 'string' || token.length < 20) return null;
  if (!initFirebaseAdmin()) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    if (!decoded || !decoded.uid) return null;
    return {
      uid: decoded.uid,
      email: typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : '',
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

function timestampToIso(ts) {
  if (!ts) return '';
  if (typeof ts.toDate === 'function') return ts.toDate().toISOString();
  if (typeof ts === 'string') return ts;
  return '';
}

async function getAdminOverview() {
  if (!initFirebaseAdmin()) return null;

  const [profilesSnap, matchesSnap, authUsersResult] = await Promise.all([
    adminDb.collection('profiles').limit(150).get(),
    adminDb.collection('matches').limit(80).get(),
    adminAuth.listUsers(100).catch((err) => {
      console.warn('[ADMIN] listUsers failed:', err && err.message ? err.message : err);
      return { users: [] };
    })
  ]);

  const authByUid = new Map();
  for (const u of (authUsersResult.users || [])) {
    authByUid.set(u.uid, {
      uid: u.uid,
      email: u.email || '',
      displayName: sanitizeDisplayName(u.displayName || '', ''),
      photoURL: sanitizePhotoURL(u.photoURL || ''),
      creationTime: u.metadata && u.metadata.creationTime ? u.metadata.creationTime : '',
      lastSignInTime: u.metadata && u.metadata.lastSignInTime ? u.metadata.lastSignInTime : ''
    });
  }

  const profileByUid = new Map();
  for (const doc of profilesSnap.docs) {
    profileByUid.set(doc.id, { uid: doc.id, ...doc.data() });
  }

  const allUids = new Set([...authByUid.keys(), ...profileByUid.keys()]);
  const players = [];
  for (const uid of allUids) {
    const au = authByUid.get(uid) || {};
    const pr = profileByUid.get(uid) || {};
    players.push({
      uid,
      email: au.email || '',
      displayName: sanitizeDisplayName(pr.displayName || au.displayName || '', 'প্লেয়ার'),
      photoURL: sanitizePhotoURL(pr.photoURL || au.photoURL || ''),
      gamesPlayed: Math.max(0, Number(pr.gamesPlayed) || 0),
      wins: Math.max(0, Number(pr.wins) || 0),
      losses: Math.max(0, Number(pr.losses) || 0),
      eliminations: Math.max(0, Number(pr.eliminations) || 0),
      winStreak: Math.max(0, Number(pr.winStreak) || 0),
      bestStreak: Math.max(0, Number(pr.bestStreak) || 0),
      xp: Math.max(0, Number(pr.xp) || 0),
      level: Math.max(1, Number(pr.level) || 1),
      creationTime: au.creationTime || '',
      lastSignInTime: au.lastSignInTime || timestampToIso(pr.updatedAt)
    });
  }

  // Sort players by most recent sign-in first, then XP descending
  players.sort((a, b) => {
    const ta = a.lastSignInTime ? Date.parse(a.lastSignInTime) || 0 : 0;
    const tb = b.lastSignInTime ? Date.parse(b.lastSignInTime) || 0 : 0;
    if (tb !== ta) return tb - ta;
    return b.xp - a.xp;
  });

  const recentMatches = matchesSnap.docs.map((doc) => {
    const d = doc.data() || {};
    const ownerProfile = profileByUid.get(d.ownerId);
    const ownerAuth = authByUid.get(d.ownerId);
    return {
      id: doc.id,
      ownerId: d.ownerId || '',
      playerName: sanitizeDisplayName(
        (ownerProfile && ownerProfile.displayName) || (ownerAuth && ownerAuth.displayName) || '',
        'প্লেয়ার'
      ),
      mode: d.mode === 'online' ? 'online' : 'solo',
      roomCode: d.roomCode || '',
      won: Boolean(d.won),
      eliminated: Boolean(d.eliminated),
      playerCount: Number(d.playerCount) || 2,
      xpEarned: Number(d.xpEarned) || 0,
      winnerName: sanitizeDisplayName(d.winnerName || '', ''),
      createdAt: timestampToIso(d.createdAt)
    };
  });

  recentMatches.sort((a, b) => {
    const ta = a.createdAt ? Date.parse(a.createdAt) || 0 : 0;
    const tb = b.createdAt ? Date.parse(b.createdAt) || 0 : 0;
    return tb - ta;
  });

  return {
    totalRegisteredUsers: players.length,
    totalProfiles: profilesSnap.size,
    players,
    recentMatches: recentMatches.slice(0, 30)
  };
}

module.exports = {
  loadPublicConfig,
  initFirebaseAdmin,
  isEnabled,
  isAdminUser,
  verifyIdToken,
  ensureProfile,
  updateProfileName,
  recordMatchResult,
  getAdminOverview,
  computeLevel,
  sanitizeDisplayName
};
