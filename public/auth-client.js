import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut as fbSignOut,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore,
  doc,
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  getDocs,
  updateDoc,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// Redirect 127.0.0.1 to localhost so Google Sign-In authorized domain always matches
const standaloneUrl = new URL(window.location.href);
if (standaloneUrl.hostname === '127.0.0.1') {
  standaloneUrl.hostname = 'localhost';
  window.location.replace(standaloneUrl.toString());
}

const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
};

let auth = null;
let db = null;
let currentUser = null;
let currentProfile = null;
let currentIsAdmin = false;
let initDone = false;
let initFailed = false;
let unsubProfile = null;
let unsubLeaderboard = null;
let unsubMatches = null;
let lastAuthError = null;
let lastLeaderboard = [];
let lastMatches = [];

const stateListeners = new Set();
const leaderboardListeners = new Set();
const matchesListeners = new Set();

function handleFirestoreError(error, operationType, path) {
  const u = auth ? auth.currentUser : null;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u ? u.uid : null,
      email: u ? u.email : null,
      emailVerified: u ? u.emailVerified : null,
      isAnonymous: u ? u.isAnonymous : null,
      tenantId: u ? u.tenantId : null,
      providerInfo: (u && u.providerData ? u.providerData : []).map(p => ({
        providerId: p.providerId,
        email: p.email
      }))
    }
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  return errInfo;
}

function getStandaloneHref() {
  return standaloneUrl.toString();
}

function isEmbeddedFrame() {
  try {
    return window.self !== window.top;
  } catch (_) {
    return true;
  }
}

function emitState() {
  const payload = {
    ready: initDone,
    unavailable: initFailed,
    user: currentUser,
    profile: currentProfile,
    isAdmin: currentIsAdmin,
    authError: lastAuthError,
    embedded: isEmbeddedFrame(),
    standaloneHref: getStandaloneHref()
  };
  stateListeners.forEach(fn => {
    try { fn(payload); } catch (_) {}
  });
}

function cleanupSubscriptions() {
  if (unsubProfile) { unsubProfile(); unsubProfile = null; }
  if (unsubLeaderboard) { unsubLeaderboard(); unsubLeaderboard = null; }
  if (unsubMatches) { unsubMatches(); unsubMatches = null; }
  lastLeaderboard = [];
  lastMatches = [];
  currentIsAdmin = false;
}

async function getIdToken(forceRefresh = false) {
  if (!auth || !auth.currentUser) return '';
  try {
    return await auth.currentUser.getIdToken(forceRefresh);
  } catch (_) {
    return '';
  }
}

async function authedFetch(url, options = {}) {
  const token = await getIdToken(false);
  if (!token) return null;
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
    ...(options.headers || {})
  };
  return fetch(url, { ...options, headers });
}

async function syncProfileWithServer() {
  if (!currentUser) return null;
  try {
    const res = await authedFetch('/api/profile/sync', {
      method: 'POST',
      body: JSON.stringify({
        displayName: (currentUser.displayName || '').slice(0, 30)
      })
    });
    if (res && res.ok) {
      const data = await res.json();
      currentIsAdmin = Boolean(data && data.isAdmin);
      if (data && data.profile) {
        currentProfile = data.profile;
        emitState();
        return currentProfile;
      }
      emitState();
    }
  } catch (err) {
    console.warn('Profile sync failed:', err);
  }
  return null;
}

function startProfileSubscription(user) {
  if (!db || !user) return;
  if (unsubProfile) { unsubProfile(); unsubProfile = null; }
  const ref = doc(db, 'profiles', user.uid);
  unsubProfile = onSnapshot(
    ref,
    (snap) => {
      if (snap.exists()) {
        currentProfile = { uid: snap.id, ...snap.data() };
        emitState();
      }
    },
    (err) => {
      handleFirestoreError(err, OperationType.GET, `profiles/${user.uid}`);
    }
  );
}

function startLeaderboardSubscription() {
  if (!db || !currentUser || unsubLeaderboard) return;
  const q = query(collection(db, 'leaderboard'), orderBy('xp', 'desc'), limit(20));
  unsubLeaderboard = onSnapshot(
    q,
    (snap) => {
      lastLeaderboard = snap.docs.map((d, idx) => ({ rank: idx + 1, ...d.data() }));
      leaderboardListeners.forEach(fn => {
        try { fn(lastLeaderboard, null); } catch (_) {}
      });
    },
    (err) => {
      const info = handleFirestoreError(err, OperationType.LIST, 'leaderboard');
      leaderboardListeners.forEach(fn => {
        try { fn([], info); } catch (_) {}
      });
    }
  );
}

function startMatchesSubscription() {
  if (!db || !currentUser || unsubMatches) return;
  const q = query(
    collection(db, 'matches'),
    where('ownerId', '==', currentUser.uid),
    limit(25)
  );
  unsubMatches = onSnapshot(
    q,
    (snap) => {
      const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      rows.sort((a, b) => {
        const ta = a.createdAt && typeof a.createdAt.toMillis === 'function' ? a.createdAt.toMillis() : 0;
        const tb = b.createdAt && typeof b.createdAt.toMillis === 'function' ? b.createdAt.toMillis() : 0;
        return tb - ta;
      });
      lastMatches = rows.slice(0, 12);
      matchesListeners.forEach(fn => {
        try { fn(lastMatches, null); } catch (_) {}
      });
    },
    (err) => {
      const info = handleFirestoreError(err, OperationType.LIST, 'matches');
      matchesListeners.forEach(fn => {
        try { fn([], info); } catch (_) {}
      });
    }
  );
}

async function init() {
  try {
    const res = await fetch('/firebase-config.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('Auth config unavailable');
    const cfg = await res.json();
    if (!cfg || !cfg.apiKey || !cfg.projectId || !cfg.firestoreDatabaseId) {
      throw new Error('Incomplete Firebase config');
    }
    const app = initializeApp(cfg);
    auth = getAuth(app);
    db = getFirestore(app, cfg.firestoreDatabaseId);

    onAuthStateChanged(auth, async (user) => {
      cleanupSubscriptions();
      currentUser = user || null;
      lastAuthError = null;
      if (!user) {
        currentProfile = null;
        initDone = true;
        emitState();
        return;
      }
      initDone = true;
      emitState();
      await syncProfileWithServer();
      startProfileSubscription(user);
      if (leaderboardListeners.size > 0) startLeaderboardSubscription();
      if (matchesListeners.size > 0) startMatchesSubscription();
    });
  } catch (err) {
    console.warn('Auth unavailable:', err && err.message ? err.message : err);
    initDone = true;
    initFailed = true;
    emitState();
  }
}

async function signIn() {
  lastAuthError = null;
  if (!auth) {
    lastAuthError = { code: 'unavailable', message: 'সাইন-ইন সেবা এখন চালু নেই।' };
    emitState();
    return null;
  }
  try {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const cred = await signInWithPopup(auth, provider);
    lastAuthError = null;
    emitState();
    return cred.user;
  } catch (err) {
    const code = (err && err.code) || 'unknown';
    const needsExternal = [
      'auth/popup-blocked',
      'auth/popup-closed-by-user',
      'auth/cancelled-popup-request',
      'auth/unauthorized-domain'
    ].includes(code) || isEmbeddedFrame();
    let msg = 'সাইন-ইন সম্পন্ন হয়নি। আবার চেষ্টা করুন।';
    if (code === 'auth/unauthorized-domain') {
      msg = 'এই ডোমেইন থেকে পপ-আপ সাইন-ইন অনুমোদিত নয়। নিচের লিংকে ক্লিক করে ব্রাউজারে খুলুন।';
    } else if (code === 'auth/popup-blocked') {
      msg = 'ব্রাউজার পপ-আপ ব্লক করেছে। পপ-আপ অনুমতি দিন অথবা নতুন ট্যাবে খুলুন।';
    } else if (code === 'auth/popup-closed-by-user') {
      msg = 'সাইন-ইন উইন্ডো বন্ধ করা হয়েছে।';
    }
    lastAuthError = { code, message: msg, needsExternal };
    emitState();
    return null;
  }
}

async function signOut() {
  if (!auth) return;
  try {
    cleanupSubscriptions();
    await fbSignOut(auth);
  } catch (err) {
    console.warn('Sign-out error:', err);
  }
}

async function updateName(rawName) {
  const cleaned = String(rawName || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 30);
  if (!cleaned || !currentUser) return { ok: false, error: 'সঠিক নাম লিখুন (সর্বোচ্চ ৩০ অক্ষর)।' };
  try {
    // Server endpoint updates both /profiles and /leaderboard atomically
    const res = await authedFetch('/api/profile/name', {
      method: 'POST',
      body: JSON.stringify({ displayName: cleaned })
    });
    if (res && res.ok) {
      const data = await res.json();
      if (data && data.profile) {
        currentProfile = data.profile;
        emitState();
        return { ok: true, profile: data.profile };
      }
    }
    // Fallback direct profile update under Firestore rules
    if (db) {
      await updateDoc(doc(db, 'profiles', currentUser.uid), {
        displayName: cleaned,
        updatedAt: serverTimestamp()
      });
      return { ok: true };
    }
    return { ok: false, error: 'নাম আপডেট করা যায়নি।' };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `profiles/${currentUser.uid}`);
    return { ok: false, error: 'নাম আপডেট করতে সমস্যা হয়েছে।' };
  }
}

async function reportSoloMatch({ won, eliminated, playerCount, winnerName }) {
  if (!currentUser) return null;
  try {
    const res = await authedFetch('/api/match/solo', {
      method: 'POST',
      body: JSON.stringify({ won, eliminated, playerCount, winnerName })
    });
    if (res && res.ok) {
      const data = await res.json();
      if (data && data.profile) {
        currentProfile = data.profile;
        emitState();
      }
      return data;
    }
  } catch (_) {}
  return null;
}

async function refreshLeaderboardOnce() {
  if (!db || !currentUser) return [];
  try {
    const q = query(collection(db, 'leaderboard'), orderBy('xp', 'desc'), limit(20));
    const snap = await getDocs(q);
    return snap.docs.map((d, idx) => ({ rank: idx + 1, ...d.data() }));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'leaderboard');
    return [];
  }
}

async function fetchAdminOverview() {
  if (!currentUser) return { ok: false, error: 'Sign in required' };
  try {
    const res = await authedFetch('/api/admin/overview', { method: 'GET' });
    if (!res) return { ok: false, error: 'টোকেন পাওয়া যায়নি।' };
    if (res.status === 403) return { ok: false, error: 'শুধু অ্যাডমিন অ্যাকাউন্ট থেকে দেখা যাবে।' };
    if (!res.ok) return { ok: false, error: 'ডাটা লোড করা যায়নি।' };
    const data = await res.json();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'সার্ভার ত্রুটি।' };
  }
}

window.UnoAuth = {
  signIn,
  signOut,
  getIdToken,
  getUser: () => currentUser,
  getProfile: () => currentProfile,
  isAdmin: () => currentIsAdmin,
  isSignedIn: () => Boolean(currentUser),
  updateName,
  reportSoloMatch,
  refreshLeaderboardOnce,
  fetchAdminOverview,
  onStateChange(fn) {
    stateListeners.add(fn);
    if (initDone) {
      fn({
        ready: initDone,
        unavailable: initFailed,
        user: currentUser,
        profile: currentProfile,
        isAdmin: currentIsAdmin,
        authError: lastAuthError,
        embedded: isEmbeddedFrame(),
        standaloneHref: getStandaloneHref()
      });
    }
    return () => stateListeners.delete(fn);
  },
  subscribeLeaderboard(fn) {
    leaderboardListeners.add(fn);
    if (currentUser) {
      if (lastLeaderboard.length) fn(lastLeaderboard, null);
      startLeaderboardSubscription();
    }
    return () => {
      leaderboardListeners.delete(fn);
      if (leaderboardListeners.size === 0 && unsubLeaderboard) {
        unsubLeaderboard();
        unsubLeaderboard = null;
      }
    };
  },
  subscribeMatches(fn) {
    matchesListeners.add(fn);
    if (currentUser) {
      if (lastMatches.length) fn(lastMatches, null);
      startMatchesSubscription();
    }
    return () => {
      matchesListeners.delete(fn);
      if (matchesListeners.size === 0 && unsubMatches) {
        unsubMatches();
        unsubMatches = null;
      }
    };
  }
};

init();
