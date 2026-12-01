const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');

const IS_VERCEL = Boolean(process.env.VERCEL);
const IS_RAILWAY = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.RAILWAY_PROJECT_ID ||
  process.env.RAILWAY_SERVICE_ID
);
const RAILWAY_VOLUME = process.env.RAILWAY_VOLUME_MOUNT_PATH || '';
const REDIS_URL = (
  process.env.UPSTASH_REDIS_REST_URL ||
  process.env.KV_REST_API_URL ||
  ''
).replace(/\/+$/, '');
const REDIS_TOKEN =
  process.env.UPSTASH_REDIS_REST_TOKEN ||
  process.env.KV_REST_API_TOKEN ||
  '';
const HAS_REDIS = Boolean(REDIS_URL && REDIS_TOKEN);

const DATA_DIR =
  process.env.DATA_DIR ||
  RAILWAY_VOLUME ||
  (IS_VERCEL ? '/tmp/jardin-cuidado-data' : path.join(__dirname, '..', 'data'));
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const VAPID_PATH = path.join(DATA_DIR, 'vapid.json');
const PRESENCE_PATH = path.join(DATA_DIR, 'presence.json');

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function getStorageMode() {
  if (HAS_REDIS) return 'redis';
  if (RAILWAY_VOLUME || process.env.DATA_DIR) return 'volume';
  if (IS_RAILWAY) return 'ephemeral_railway';
  if (IS_VERCEL) return 'tmp';
  return 'file';
}

function todayStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function createInitialStore() {
  const nowIso = new Date().toISOString();
  return {
    version: 1,
    settings: {
      momName: 'Mamá',
      surgeryDate: todayStr(),
      doctorName: 'Cirujano / Clínica',
      doctorPhone: '',
      welcomeMessage: 'Cada día un poquito mejor, estamos contigo',
    },
    devices: [
      {
        id: 'dev-mama',
        name: 'Celular de Mamá',
        role: 'mama',
        relation: 'Mamá',
        avatar: '🌷',
        phone: '',
        ringtone: 'garden',
        pushSubscription: null,
        createdAt: nowIso,
      },
      {
        id: 'dev-hijo',
        name: 'Mi celular (Hijo/a)',
        role: 'caregiver',
        relation: 'Hijo / Hija',
        avatar: '🌻',
        phone: '',
        ringtone: 'classic',
        pushSubscription: null,
        createdAt: nowIso,
      },
      {
        id: 'dev-esposo',
        name: 'Celular de Esposo',
        role: 'caregiver',
        relation: 'Esposo',
        avatar: '🌿',
        phone: '',
        ringtone: 'urgent',
        pushSubscription: null,
        createdAt: nowIso,
      },
    ],
    medications: [
      {
        id: 'med-1',
        name: 'Analgésico (Ejemplo)',
        dose: '1 tableta · según receta',
        times: ['08:00', '16:00', '23:00'],
        notes: 'Tomar con un vaso de agua después de comida suave. Edita con la receta del cirujano.',
        color: 'coral',
        icon: 'pill',
        active: true,
        isExample: true,
      },
      {
        id: 'med-2',
        name: 'Protector gástrico (Ejemplo)',
        dose: '1 cápsula · 20 mg',
        times: ['07:30'],
        notes: 'En ayunas, 30 min antes del desayuno ligero.',
        color: 'sage',
        icon: 'capsule',
        active: true,
        isExample: true,
      },
      {
        id: 'med-3',
        name: 'Antiflatulento / Gases (Ejemplo)',
        dose: '1 tableta masticable',
        times: ['13:00', '20:00'],
        notes: 'Ayuda a aliviar molestias por gases tras laparoscopía.',
        color: 'lavender',
        icon: 'drops',
        active: true,
        isExample: true,
      },
    ],
    doseLogs: [],
    symptoms: [],
    alerts: [],
    hydrationLogs: {},
  };
}

function normalizeStore(parsed) {
  const base = createInitialStore();
  if (!parsed || typeof parsed !== 'object') return base;
  return {
    version: Number(parsed.version) || 1,
    settings: { ...base.settings, ...(parsed.settings || {}) },
    devices: Array.isArray(parsed.devices) ? parsed.devices : base.devices,
    medications: Array.isArray(parsed.medications) ? parsed.medications : base.medications,
    doseLogs: Array.isArray(parsed.doseLogs) ? parsed.doseLogs : [],
    symptoms: Array.isArray(parsed.symptoms) ? parsed.symptoms : [],
    alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
    hydrationLogs:
      parsed.hydrationLogs && typeof parsed.hydrationLogs === 'object' && !Array.isArray(parsed.hydrationLogs)
        ? parsed.hydrationLogs
        : {},
  };
}

// --- Upstash / Vercel KV REST helpers (zero external deps) ---
async function redisCommand(commandArgs) {
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commandArgs),
  });
  if (!res.ok) {
    throw new Error(`Redis REST error ${res.status}`);
  }
  const data = await res.json();
  return data.result;
}

async function redisGetJson(key) {
  const raw = await redisCommand(['GET', key]);
  if (!raw) return null;
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (_) {
    return null;
  }
}

async function redisSetJson(key, value) {
  await redisCommand(['SET', key, JSON.stringify(value)]);
}

// --- File helpers ---
function readFileJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeFileJson(filePath, value) {
  ensureDir();
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2));
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw err;
  }
}

let storeQueue = Promise.resolve();
function withStoreLock(taskFn) {
  const run = storeQueue.then(taskFn, taskFn);
  storeQueue = run.catch(() => {});
  return run;
}

// --- Public Storage API ---
let cachedVapid = null;

async function getVapidKeys() {
  if (cachedVapid) return cachedVapid;

  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    cachedVapid = {
      publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
      privateKey: process.env.VAPID_PRIVATE_KEY.trim(),
    };
    return cachedVapid;
  }

  if (HAS_REDIS) {
    try {
      const saved = await redisGetJson('jardin:vapid');
      if (saved?.publicKey && saved?.privateKey) {
        cachedVapid = saved;
        return cachedVapid;
      }
      const fresh = webpush.generateVAPIDKeys();
      await redisSetJson('jardin:vapid', fresh);
      cachedVapid = fresh;
      return cachedVapid;
    } catch (err) {
      console.warn('Error VAPID en Redis, usando temporal:', err.message);
    }
  }

  const fromDisk = readFileJson(VAPID_PATH);
  if (fromDisk?.publicKey && fromDisk?.privateKey) {
    cachedVapid = fromDisk;
    return cachedVapid;
  }

  const fresh = webpush.generateVAPIDKeys();
  writeFileJson(VAPID_PATH, fresh);
  cachedVapid = fresh;
  return cachedVapid;
}

async function loadStore() {
  if (HAS_REDIS) {
    try {
      const saved = await redisGetJson('jardin:store');
      if (saved) return normalizeStore(saved);
      const initial = createInitialStore();
      await redisSetJson('jardin:store', initial);
      return initial;
    } catch (err) {
      console.error('Error leyendo Redis, fallback local:', err.message);
    }
  }

  const saved = readFileJson(STORE_PATH);
  if (saved) return normalizeStore(saved);
  const initial = createInitialStore();
  writeFileJson(STORE_PATH, initial);
  return initial;
}

async function saveStore(store) {
  store.version = (Number(store.version) || 1) + 1;
  if (HAS_REDIS) {
    await redisSetJson('jardin:store', store);
    return store;
  }
  writeFileJson(STORE_PATH, store);
  return store;
}

// --- Presence heartbeats (for serverless polling mode) ---
const memPresence = new Map();
const PRESENCE_TTL_MS = 18000;

async function touchPresence(deviceId) {
  if (!deviceId) return;
  const now = Date.now();
  memPresence.set(deviceId, now);

  if (HAS_REDIS) {
    try {
      await redisCommand(['HSET', 'jardin:presence', deviceId, String(now)]);
    } catch (_) {}
    return;
  }

  if (IS_VERCEL) {
    const map = readFileJson(PRESENCE_PATH) || {};
    map[deviceId] = now;
    try {
      writeFileJson(PRESENCE_PATH, map);
    } catch (_) {}
  }
}

async function getPollingOnlineDeviceIds() {
  const now = Date.now();
  const online = new Set();

  for (const [id, ts] of memPresence.entries()) {
    if (now - ts <= PRESENCE_TTL_MS) online.add(id);
  }

  if (HAS_REDIS) {
    try {
      const arr = await redisCommand(['HGETALL', 'jardin:presence']);
      if (Array.isArray(arr)) {
        for (let i = 0; i < arr.length; i += 2) {
          const id = arr[i];
          const ts = Number(arr[i + 1]);
          if (id && now - ts <= PRESENCE_TTL_MS) online.add(id);
        }
      }
    } catch (_) {}
  } else if (IS_VERCEL) {
    const map = readFileJson(PRESENCE_PATH) || {};
    for (const [id, ts] of Object.entries(map)) {
      if (now - Number(ts) <= PRESENCE_TTL_MS) online.add(id);
    }
  }

  return Array.from(online);
}

module.exports = {
  IS_VERCEL,
  getStorageMode,
  todayStr,
  getVapidKeys,
  loadStore,
  saveStore,
  withStoreLock,
  touchPresence,
  getPollingOnlineDeviceIds,
};
