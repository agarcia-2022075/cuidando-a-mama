const express = require('express');
const crypto = require('crypto');
const webpush = require('web-push');
const storage = require('./storage');

const FAMILY_PIN = (process.env.FAMILY_PIN || '').trim();
const PIN_WINDOW_MS = 5 * 60 * 1000;
const PIN_MAX_ATTEMPTS = 10;

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function constantTimeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(sha256Buffer(a), sha256Buffer(b));
}

function isPinEnabled() {
  return FAMILY_PIN.length > 0;
}

function isValidPin(candidate) {
  if (!isPinEnabled()) return true;
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  return constantTimeStringEqual(trimmed, FAMILY_PIN);
}

function sanitizeAlert(alert) {
  if (!alert || typeof alert !== 'object') return alert;
  const { ackToken, ...safe } = alert;
  return safe;
}

function normalizeValidTimes(times) {
  if (!Array.isArray(times)) return [];
  const valid = times
    .map((t) => String(t).trim())
    .filter((t) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t))
    .map((t) => {
      const [h, m] = t.split(':');
      return `${h.padStart(2, '0')}:${m}`;
    });
  return Array.from(new Set(valid)).sort();
}

function evaluateRedFlags(entry) {
  const flags = [];
  if (typeof entry.temperature === 'number' && entry.temperature >= 38.0) {
    flags.push(`Fiebre detectada (${entry.temperature.toFixed(1)} °C)`);
  }
  if (typeof entry.painLevel === 'number' && entry.painLevel >= 8) {
    flags.push(`Dolor muy intenso (${entry.painLevel}/10)`);
  }
  if (entry.jaundice) {
    flags.push('Color amarillento en ojos o piel (ictericia)');
  }
  if (entry.persistentVomiting) {
    flags.push('Vómitos persistentes o incapacidad para retener líquidos');
  }
  if (entry.woundStatus === 'secrecion') {
    flags.push('Secreción, pus o sangrado en las heridas');
  } else if (entry.woundStatus === 'roja') {
    flags.push('Enrojecimiento o calor notable en las heridas');
  }
  return flags;
}

function createCareApp(options = {}) {
  const getWsOnlineDeviceIds = options.getWsOnlineDeviceIds || (() => []);
  const onBroadcast = options.onBroadcast || (() => {});
  const realtimeMode = options.realtimeMode || (storage.IS_VERCEL ? 'poll' : 'ws');

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  let vapidConfigured = false;
  async function ensureWebPushConfigured() {
    const keys = await storage.getVapidKeys();
    if (!vapidConfigured) {
      webpush.setVapidDetails(
        process.env.VAPID_SUBJECT || 'mailto:familia@cuidando-a-mama.app',
        keys.publicKey,
        keys.privateKey
      );
      vapidConfigured = true;
    }
    return keys;
  }

  async function getCombinedOnlineIds() {
    const set = new Set(getWsOnlineDeviceIds());
    const polled = await storage.getPollingOnlineDeviceIds();
    polled.forEach((id) => set.add(id));
    return Array.from(set);
  }

  function sanitizeDevices(devices, onlineSet) {
    return devices.map((d) => ({
      id: d.id,
      name: d.name,
      role: d.role,
      relation: d.relation || '',
      avatar: d.avatar || '🌸',
      phone: d.phone || '',
      ringtone: d.ringtone || 'classic',
      hasPush: Boolean(d.pushSubscription),
      online: onlineSet.has(d.id),
      createdAt: d.createdAt,
    }));
  }

  async function buildPublicState(store) {
    const keys = await ensureWebPushConfigured();
    const onlineSet = new Set(await getCombinedOnlineIds());
    return {
      version: store.version || 1,
      settings: store.settings,
      devices: sanitizeDevices(store.devices, onlineSet),
      medications: store.medications,
      doseLogs: store.doseLogs.slice(-300),
      symptoms: store.symptoms.slice(-150),
      alerts: store.alerts.slice(-60).map(sanitizeAlert),
      hydrationLogs: store.hydrationLogs || {},
      vapidPublicKey: keys.publicKey,
      realtimeMode,
      storageMode: storage.getStorageMode(),
      pinProtected: isPinEnabled(),
      serverTime: new Date().toISOString(),
    };
  }

  async function sendPushToDevice(device, payloadObj) {
    if (!device || !device.pushSubscription) {
      return {
        ok: false,
        expired: false,
        deviceId: device?.id || null,
        deviceName: device?.name || '',
        reason: 'no_subscription',
      };
    }
    try {
      await ensureWebPushConfigured();
      await webpush.sendNotification(device.pushSubscription, JSON.stringify(payloadObj), {
        TTL: 120,
        urgency: 'high',
      });
      return {
        ok: true,
        expired: false,
        deviceId: device.id,
        deviceName: device.name,
      };
    } catch (err) {
      const statusCode = err.statusCode || 0;
      const expired = statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 410;
      console.warn(`Push falló para ${device.name}:`, statusCode || err.message);
      return {
        ok: false,
        expired,
        deviceId: device.id,
        deviceName: device.name,
        statusCode,
        reason: err.body || err.message || 'push_failed',
      };
    }
  }

  async function broadcastState(store) {
    const pub = await buildPublicState(store);
    onBroadcast({ type: 'STATE_SYNC', state: pub });
    return pub;
  }

  async function cleanupExpiredPushDevices(results) {
    const expiredIds = Array.from(
      new Set((results || []).filter((r) => r && r.expired && r.deviceId).map((r) => r.deviceId))
    );
    if (!expiredIds.length) return null;

    return storage.withStoreLock(async () => {
      const store = await storage.loadStore();
      let changed = false;
      for (const dev of store.devices) {
        if (expiredIds.includes(dev.id) && dev.pushSubscription) {
          dev.pushSubscription = null;
          changed = true;
        }
      }
      if (!changed) return null;
      await storage.saveStore(store);
      return broadcastState(store);
    });
  }

  // --- Rate limiting for PIN verification ---
  const pinFailedAttempts = new Map();

  function getClientIp(req) {
    return req.ip || req.socket?.remoteAddress || 'unknown';
  }

  function prunePinAttempts(ip, now = Date.now()) {
    const recent = (pinFailedAttempts.get(ip) || []).filter((ts) => now - ts < PIN_WINDOW_MS);
    if (recent.length) {
      pinFailedAttempts.set(ip, recent);
    } else {
      pinFailedAttempts.delete(ip);
    }
    return recent;
  }

  function isPinRateLimited(ip) {
    return prunePinAttempts(ip).length >= PIN_MAX_ATTEMPTS;
  }

  function recordPinFailure(ip) {
    const now = Date.now();
    const recent = prunePinAttempts(ip, now);
    recent.push(now);
    pinFailedAttempts.set(ip, recent);
    if (pinFailedAttempts.size > 500) {
      for (const key of pinFailedAttempts.keys()) {
        prunePinAttempts(key, now);
      }
    }
  }

  function clearPinFailures(ip) {
    pinFailedAttempts.delete(ip);
  }

  // --- REST API ---
  app.get('/api/health', (_req, res) => {
    const now = new Date();
    res.json({
      ok: true,
      realtimeMode,
      storageMode: storage.getStorageMode(),
      pinProtected: isPinEnabled(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      localTime: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
      time: now.toISOString(),
    });
  });

  app.post('/api/auth/verify', (req, res) => {
    if (!isPinEnabled()) {
      return res.json({ ok: true, pinProtected: false });
    }
    const ip = getClientIp(req);
    if (isPinRateLimited(ip)) {
      return res.status(429).json({
        ok: false,
        error: 'Demasiados intentos. Espera unos minutos.',
      });
    }
    const pin = typeof req.body?.pin === 'string' ? req.body.pin : String(req.body?.pin ?? '');
    if (isValidPin(pin)) {
      clearPinFailures(ip);
      return res.json({ ok: true, pinProtected: true });
    }
    recordPinFailure(ip);
    return res.status(401).json({
      ok: false,
      error: 'Código familiar incorrecto.',
    });
  });

  app.use('/api', (req, res, next) => {
    if (!isPinEnabled()) return next();
    if (req.method === 'POST' && /^\/alerts\/[^/]+\/ack$/.test(req.path)) {
      return next();
    }
    if (!isValidPin(req.get('x-family-pin'))) {
      return res.status(401).json({
        error: 'Se requiere el código familiar.',
        pinRequired: true,
      });
    }
    return next();
  });

  app.get('/api/state', async (req, res) => {
    try {
      const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : '';
      if (deviceId) {
        await storage.touchPresence(deviceId);
      }
      const store = await storage.loadStore();
      res.set('Cache-Control', 'no-store');
      res.json(await buildPublicState(store));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/settings', async (req, res) => {
    try {
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const allowed = ['momName', 'surgeryDate', 'doctorName', 'doctorPhone', 'welcomeMessage'];
        for (const key of allowed) {
          if (typeof req.body?.[key] === 'string') {
            store.settings[key] = req.body[key].trim();
          }
        }
        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { settings: store.settings, state };
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Devices CRUD
  app.post('/api/devices', async (req, res) => {
    try {
      const { name, role, relation, avatar, phone, ringtone } = req.body || {};
      if (!name || !name.trim()) {
        return res.status(400).json({ error: 'El nombre del dispositivo es obligatorio.' });
      }
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const device = {
          id: 'dev-' + crypto.randomBytes(4).toString('hex'),
          name: name.trim(),
          role: role === 'mama' ? 'mama' : 'caregiver',
          relation: (relation || (role === 'mama' ? 'Mamá' : 'Cuidador')).trim(),
          avatar: avatar || (role === 'mama' ? '🌷' : '🌼'),
          phone: (phone || '').trim(),
          ringtone: ['garden', 'classic', 'urgent'].includes(ringtone) ? ringtone : 'classic',
          pushSubscription: null,
          createdAt: new Date().toISOString(),
        };
        store.devices.push(device);
        await storage.saveStore(store);
        const state = await broadcastState(store);
        const pubDevice = state.devices.find((d) => d.id === device.id);
        return { device: pubDevice, state };
      });
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/devices/:id', async (req, res) => {
    try {
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const device = store.devices.find((d) => d.id === req.params.id);
        if (!device) return { notFound: true };

        const { name, role, relation, avatar, phone, ringtone } = req.body || {};
        if (typeof name === 'string' && name.trim()) device.name = name.trim();
        if (role === 'mama' || role === 'caregiver') device.role = role;
        if (typeof relation === 'string') device.relation = relation.trim();
        if (typeof avatar === 'string' && avatar.trim()) device.avatar = avatar.trim();
        if (typeof phone === 'string') device.phone = phone.trim();
        if (['garden', 'classic', 'urgent'].includes(ringtone)) device.ringtone = ringtone;

        await storage.saveStore(store);
        const state = await broadcastState(store);
        const pubDevice = state.devices.find((d) => d.id === device.id);
        return { device: pubDevice, state };
      });
      if (result.notFound) return res.status(404).json({ error: 'Dispositivo no encontrado' });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/devices/:id', async (req, res) => {
    try {
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const idx = store.devices.findIndex((d) => d.id === req.params.id);
        if (idx === -1) return { notFound: true };
        store.devices.splice(idx, 1);
        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { state };
      });
      if (result.notFound) return res.status(404).json({ error: 'Dispositivo no encontrado' });
      res.json({ ok: true, state: result.state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/devices/:id/push', async (req, res) => {
    try {
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const device = store.devices.find((d) => d.id === req.params.id);
        if (!device) return { notFound: true };
        device.pushSubscription = req.body?.subscription || null;
        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { hasPush: Boolean(device.pushSubscription), state };
      });
      if (result.notFound) return res.status(404).json({ error: 'Dispositivo no encontrado' });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/devices/:id/push/test', async (req, res) => {
    try {
      const store = await storage.loadStore();
      const device = store.devices.find((d) => d.id === req.params.id);
      if (!device) return res.status(404).json({ error: 'Dispositivo no encontrado' });
      if (!device.pushSubscription) {
        return res.status(400).json({
          ok: false,
          error: 'Este celular todavía no tiene activadas las notificaciones Push.',
        });
      }
      const result = await sendPushToDevice(device, {
        kind: 'test_push',
        alertId: null,
        title: `🔔 ¡Notificaciones listas en ${device.name}!`,
        body: 'Así sonará y vibrará tu celular aunque estés fuera del navegador.',
        urgency: 'urgent',
        url: '/',
      });
      await cleanupExpiredPushDevices([result]);
      res.json({ ok: result.ok, result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Medications CRUD
  app.post('/api/medications', async (req, res) => {
    try {
      const { name, dose, times, notes, color, icon } = req.body || {};
      if (!name || !name.trim()) {
        return res.status(400).json({ error: 'El nombre del medicamento es obligatorio.' });
      }
      const cleanTimes = normalizeValidTimes(times);
      if (!cleanTimes.length) {
        return res.status(400).json({
          error: 'Ingresa al menos un horario válido en formato 24h (00:00 a 23:59).',
        });
      }

      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const med = {
          id: 'med-' + crypto.randomBytes(4).toString('hex'),
          name: name.trim(),
          dose: (dose || '1 dosis').trim(),
          times: cleanTimes,
          notes: (notes || '').trim(),
          color: ['coral', 'sage', 'lavender', 'marigold', 'peach'].includes(color) ? color : 'coral',
          icon: ['pill', 'capsule', 'drops', 'sachet'].includes(icon) ? icon : 'pill',
          active: true,
          isExample: false,
        };
        store.medications.push(med);
        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { medication: med, state };
      });
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/medications/:id', async (req, res) => {
    try {
      const { name, dose, times, notes, color, icon, active } = req.body || {};
      let cleanTimes = null;
      if (times !== undefined) {
        cleanTimes = normalizeValidTimes(times);
        if (!cleanTimes.length) {
          return res.status(400).json({
            error: 'Ingresa al menos un horario válido en formato 24h (00:00 a 23:59).',
          });
        }
      }

      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const med = store.medications.find((m) => m.id === req.params.id);
        if (!med) return { notFound: true };

        if (typeof name === 'string' && name.trim()) med.name = name.trim();
        if (typeof dose === 'string') med.dose = dose.trim();
        if (cleanTimes) med.times = cleanTimes;
        if (typeof notes === 'string') med.notes = notes.trim();
        if (['coral', 'sage', 'lavender', 'marigold', 'peach'].includes(color)) med.color = color;
        if (['pill', 'capsule', 'drops', 'sachet'].includes(icon)) med.icon = icon;
        if (typeof active === 'boolean') med.active = active;
        med.isExample = false;

        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { medication: med, state };
      });
      if (result.notFound) return res.status(404).json({ error: 'Medicamento no encontrado' });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/medications/:id', async (req, res) => {
    try {
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const idx = store.medications.findIndex((m) => m.id === req.params.id);
        if (idx === -1) return { notFound: true };
        store.medications.splice(idx, 1);
        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { state };
      });
      if (result.notFound) return res.status(404).json({ error: 'Medicamento no encontrado' });
      res.json({ ok: true, state: result.state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Toggle Medication Dose Taken
  app.post('/api/doses/toggle', async (req, res) => {
    try {
      const { medId, dateStr, scheduledTime, takenByDeviceId, takenByName, note } = req.body || {};
      if (!medId || !dateStr || !scheduledTime) {
        return res.status(400).json({ error: 'Faltan datos de la toma.' });
      }
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const existingIdx = store.doseLogs.findIndex(
          (l) => l.medId === medId && l.dateStr === dateStr && l.scheduledTime === scheduledTime
        );
        let taken = false;
        let log = null;
        if (existingIdx !== -1) {
          store.doseLogs.splice(existingIdx, 1);
          taken = false;
        } else {
          log = {
            id: 'dose-' + crypto.randomBytes(4).toString('hex'),
            medId,
            dateStr,
            scheduledTime,
            takenAt: new Date().toISOString(),
            takenByDeviceId: takenByDeviceId || null,
            takenByName: takenByName || 'Familia',
            note: (note || '').trim(),
          };
          store.doseLogs.push(log);
          taken = true;
        }
        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { taken, log, state };
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Symptoms Log
  app.post('/api/symptoms', async (req, res) => {
    try {
      const body = req.body || {};
      const painLevel = Math.max(0, Math.min(10, Number(body.painLevel ?? 0)));
      const tempNum =
        body.temperature !== null && body.temperature !== '' && body.temperature !== undefined
          ? Number(body.temperature)
          : null;
      const temperature = Number.isFinite(tempNum) ? tempNum : null;

      const { entry, state, caregivers, momName } = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const newEntry = {
          id: 'sym-' + crypto.randomBytes(4).toString('hex'),
          createdAt: new Date().toISOString(),
          loggedByDeviceId: body.loggedByDeviceId || null,
          loggedByName: (body.loggedByName || store.settings.momName || 'Mamá').trim(),
          painLevel,
          painLocations: Array.isArray(body.painLocations) ? body.painLocations.slice(0, 8) : [],
          tags: Array.isArray(body.tags) ? body.tags.slice(0, 12) : [],
          temperature,
          woundStatus: ['limpia', 'roja', 'secrecion'].includes(body.woundStatus)
            ? body.woundStatus
            : 'limpia',
          foodTolerance: ['bien', 'regular', 'mal'].includes(body.foodTolerance)
            ? body.foodTolerance
            : 'bien',
          walkedToday: Boolean(body.walkedToday),
          jaundice: Boolean(body.jaundice),
          persistentVomiting: Boolean(body.persistentVomiting),
          notes: (body.notes || '').trim(),
        };

        const redFlags = evaluateRedFlags(newEntry);
        newEntry.redFlags = redFlags;
        newEntry.hasRedFlags = redFlags.length > 0;

        store.symptoms.push(newEntry);
        await storage.saveStore(store);
        const nextState = await broadcastState(store);
        const cgList = newEntry.hasRedFlags
          ? store.devices
              .filter((d) => d.role === 'caregiver' && d.pushSubscription)
              .map((d) => ({ ...d }))
          : [];
        return {
          entry: newEntry,
          state: nextState,
          caregivers: cgList,
          momName: store.settings.momName,
        };
      });

      let updatedState = null;
      if (entry.hasRedFlags) {
        onBroadcast({ type: 'SYMPTOM_RED_FLAG', entry });
        const pushResults = await Promise.all(
          caregivers.map((cg) =>
            sendPushToDevice(cg, {
              kind: 'symptom_warning',
              title: `⚠️ Señal de alerta — ${momName}`,
              body: `${entry.redFlags[0]}. Revisa el registro de síntomas y considera llamar al cirujano.`,
              url: '/#sintomas',
            })
          )
        );
        updatedState = await cleanupExpiredPushDevices(pushResults);
      }

      res.status(201).json({ ok: true, entry, state: updatedState || state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/symptoms/:id', async (req, res) => {
    try {
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const idx = store.symptoms.findIndex((s) => s.id === req.params.id);
        if (idx === -1) return { notFound: true };
        store.symptoms.splice(idx, 1);
        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { state };
      });
      if (result.notFound) return res.status(404).json({ error: 'Registro no encontrado' });
      res.json({ ok: true, state: result.state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Caregiver Call / Alert System
  app.post('/api/alerts', async (req, res) => {
    try {
      const { fromDeviceId, fromName, targetDeviceIds, reason, urgency, isTest } = req.body || {};

      const {
        safeAlert,
        state,
        targetDevices,
        missingPushNames,
        alertMeta,
      } = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const caregivers = store.devices.filter((d) => d.role === 'caregiver');
        let resolvedTargets = [];
        if (
          !Array.isArray(targetDeviceIds) ||
          targetDeviceIds.length === 0 ||
          targetDeviceIds.includes('ALL')
        ) {
          resolvedTargets = caregivers.map((d) => d.id);
        } else {
          resolvedTargets = targetDeviceIds.filter((id) => store.devices.some((d) => d.id === id));
        }

        const targetNames = resolvedTargets
          .map((id) => store.devices.find((d) => d.id === id)?.name)
          .filter(Boolean);

        const alert = {
          id: 'alert-' + crypto.randomBytes(4).toString('hex'),
          ackToken: crypto.randomBytes(16).toString('hex'),
          createdAt: new Date().toISOString(),
          fromDeviceId: fromDeviceId || 'dev-mama',
          fromName: (fromName || store.settings.momName || 'Mamá').trim(),
          targetDeviceIds: resolvedTargets,
          targetNames,
          reason: (reason || 'Necesito ayuda por favor').trim(),
          urgency: urgency === 'urgent' ? 'urgent' : 'normal',
          isTest: Boolean(isTest),
          status: 'ringing',
          acknowledgedAt: null,
          acknowledgedByDeviceId: null,
          acknowledgedByName: null,
          replyMessage: null,
        };

        store.alerts.push(alert);
        if (store.alerts.length > 100) {
          store.alerts = store.alerts.slice(-100);
        }
        await storage.saveStore(store);

        const sanitized = sanitizeAlert(alert);
        onBroadcast({ type: 'ALERT_INCOMING', alert: sanitized });
        const nextState = await broadcastState(store);

        const allTargetedDevices = store.devices.filter((d) => resolvedTargets.includes(d.id));
        const targetsWithPush = allTargetedDevices
          .filter((d) => d.pushSubscription)
          .map((d) => ({ ...d }));
        const missing = allTargetedDevices
          .filter((d) => !d.pushSubscription)
          .map((d) => d.name);

        return {
          safeAlert: sanitized,
          state: nextState,
          targetDevices: targetsWithPush,
          missingPushNames: missing,
          alertMeta: {
            id: alert.id,
            urgency: alert.urgency,
            reason: alert.reason,
            fromName: alert.fromName,
            ackToken: alert.ackToken,
          },
        };
      });

      const pushResults = await Promise.all(
        targetDevices.map((dev) =>
          sendPushToDevice(dev, {
            kind: 'caregiver_call',
            alertId: alertMeta.id,
            title:
              alertMeta.urgency === 'urgent'
                ? `🚨 ¡URGENTE! ${alertMeta.fromName} te llama`
                : `🌷 ${alertMeta.fromName} te necesita`,
            body: `${alertMeta.reason} — Toca para responder "¡Ya voy!"`,
            urgency: alertMeta.urgency,
            reason: alertMeta.reason,
            fromName: alertMeta.fromName,
            targetDeviceId: dev.id,
            targetDeviceName: dev.name,
            ackToken: alertMeta.ackToken,
            url: `/?alert=${alertMeta.id}`,
          })
        )
      );
      const updatedState = await cleanupExpiredPushDevices(pushResults);

      res.status(201).json({
        ok: true,
        alert: safeAlert,
        state: updatedState || state,
        pushSentCount: pushResults.filter((r) => r.ok).length,
        missingPushNames,
        pushErrors: pushResults.filter((r) => !r.ok),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/alerts/:id/ack', async (req, res) => {
    try {
      const hasValidPin = !isPinEnabled() || isValidPin(req.get('x-family-pin'));
      const candidateToken =
        typeof req.body?.ackToken === 'string' ? req.body.ackToken.trim() : '';

      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const alert = store.alerts.find((a) => a.id === req.params.id);

        if (!hasValidPin) {
          const hasValidAckToken = Boolean(
            alert &&
              typeof alert.ackToken === 'string' &&
              alert.ackToken.length > 0 &&
              candidateToken.length > 0 &&
              constantTimeStringEqual(candidateToken, alert.ackToken)
          );
          if (!hasValidAckToken) {
            return {
              status: 401,
              body: { error: 'Se requiere el código familiar.', pinRequired: true },
            };
          }
        }

        if (!alert) {
          return { status: 404, body: { error: 'Aviso no encontrado' } };
        }

        const { deviceId, name, replyMessage } = req.body || {};
        const responder = store.devices.find((d) => d.id === deviceId);

        alert.status = 'acknowledged';
        alert.acknowledgedAt = new Date().toISOString();
        alert.acknowledgedByDeviceId = deviceId || null;
        alert.acknowledgedByName = (name || responder?.name || 'Cuidador').trim();
        alert.replyMessage = (replyMessage || '¡Ya voy en camino! 💚').trim();

        await storage.saveStore(store);
        const safeAlert = sanitizeAlert(alert);
        onBroadcast({ type: 'ALERT_ACKNOWLEDGED', alert: safeAlert });
        const state = await broadcastState(store);

        return {
          status: 200,
          body: hasValidPin
            ? { ok: true, alert: safeAlert, state }
            : { ok: true, alert: safeAlert },
        };
      });

      res.status(result.status).json(result.body);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/alerts/:id/cancel', async (req, res) => {
    try {
      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        const alert = store.alerts.find((a) => a.id === req.params.id);
        if (!alert) return { notFound: true };

        alert.status = 'cancelled';
        await storage.saveStore(store);
        const safeAlert = sanitizeAlert(alert);
        onBroadcast({ type: 'ALERT_CANCELLED', alert: safeAlert });
        const state = await broadcastState(store);
        return { alert: safeAlert, state };
      });
      if (result.notFound) return res.status(404).json({ error: 'Aviso no encontrado' });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Daily Hydration Counter
  app.post('/api/hydration', async (req, res) => {
    try {
      const rawDate = typeof req.body?.dateStr === 'string' ? req.body.dateStr.trim() : '';
      const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : storage.todayStr();
      const rawDelta = req.body?.delta === undefined ? 1 : Number(req.body.delta);
      if (!Number.isFinite(rawDelta)) {
        return res.status(400).json({ error: 'Valor delta inválido.' });
      }
      const delta = Math.max(-5, Math.min(5, Math.trunc(rawDelta)));

      const result = await storage.withStoreLock(async () => {
        const store = await storage.loadStore();
        if (!store.hydrationLogs || typeof store.hydrationLogs !== 'object' || Array.isArray(store.hydrationLogs)) {
          store.hydrationLogs = {};
        }
        const current = Number(store.hydrationLogs[dateKey]) || 0;
        const nextCount = Math.max(0, Math.min(20, current + delta));
        store.hydrationLogs[dateKey] = nextCount;

        const keptKeys = Object.keys(store.hydrationLogs).sort().slice(-14);
        const pruned = {};
        for (const k of keptKeys) {
          pruned[k] = store.hydrationLogs[k];
        }
        store.hydrationLogs = pruned;

        await storage.saveStore(store);
        const state = await broadcastState(store);
        return { dateStr: dateKey, count: nextCount, state };
      });

      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint API no encontrado' });
  });

  app.buildPublicState = buildPublicState;
  app.sendPushToDevice = sendPushToDevice;
  app.cleanupExpiredPushDevices = cleanupExpiredPushDevices;
  app.isPinEnabled = isPinEnabled;
  app.isValidPin = isValidPin;
  return app;
}

module.exports = { createCareApp, isPinEnabled, isValidPin };
