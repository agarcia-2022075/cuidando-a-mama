const express = require('express');
const crypto = require('crypto');
const webpush = require('web-push');
const storage = require('./storage');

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
      alerts: store.alerts.slice(-60),
      vapidPublicKey: keys.publicKey,
      realtimeMode,
      storageMode: storage.getStorageMode(),
      serverTime: new Date().toISOString(),
    };
  }

  async function sendPushToDevice(store, device, payloadObj) {
    if (!device || !device.pushSubscription) {
      return { ok: false, deviceName: device?.name || '', reason: 'no_subscription' };
    }
    try {
      await ensureWebPushConfigured();
      await webpush.sendNotification(device.pushSubscription, JSON.stringify(payloadObj), {
        TTL: 120,
        urgency: 'high',
      });
      return { ok: true, deviceName: device.name };
    } catch (err) {
      const statusCode = err.statusCode || 0;
      console.warn(`Push falló para ${device.name}:`, statusCode || err.message);
      if (statusCode === 404 || statusCode === 410 || statusCode === 401 || statusCode === 403) {
        device.pushSubscription = null;
        await storage.saveStore(store);
      }
      return {
        ok: false,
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

  // --- REST API ---
  app.get('/api/health', (_req, res) => {
    const now = new Date();
    res.json({
      ok: true,
      realtimeMode,
      storageMode: storage.getStorageMode(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      localTime: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
      time: now.toISOString(),
    });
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
      const store = await storage.loadStore();
      const allowed = ['momName', 'surgeryDate', 'doctorName', 'doctorPhone', 'welcomeMessage'];
      for (const key of allowed) {
        if (typeof req.body?.[key] === 'string') {
          store.settings[key] = req.body[key].trim();
        }
      }
      await storage.saveStore(store);
      const state = await broadcastState(store);
      res.json({ ok: true, settings: store.settings, state });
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
      res.status(201).json({ ok: true, device: pubDevice, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/devices/:id', async (req, res) => {
    try {
      const store = await storage.loadStore();
      const device = store.devices.find((d) => d.id === req.params.id);
      if (!device) return res.status(404).json({ error: 'Dispositivo no encontrado' });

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
      res.json({ ok: true, device: pubDevice, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/devices/:id', async (req, res) => {
    try {
      const store = await storage.loadStore();
      const idx = store.devices.findIndex((d) => d.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'Dispositivo no encontrado' });
      store.devices.splice(idx, 1);
      await storage.saveStore(store);
      const state = await broadcastState(store);
      res.json({ ok: true, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/devices/:id/push', async (req, res) => {
    try {
      const store = await storage.loadStore();
      const device = store.devices.find((d) => d.id === req.params.id);
      if (!device) return res.status(404).json({ error: 'Dispositivo no encontrado' });
      device.pushSubscription = req.body?.subscription || null;
      await storage.saveStore(store);
      const state = await broadcastState(store);
      res.json({ ok: true, hasPush: Boolean(device.pushSubscription), state });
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
      const result = await sendPushToDevice(store, device, {
        kind: 'caregiver_call',
        alertId: 'test-push',
        title: `🔔 ¡Notificaciones listas en ${device.name}!`,
        body: 'Así sonará y vibrará tu celular aunque estés fuera del navegador.',
        urgency: 'urgent',
        url: '/',
      });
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
      const cleanTimes = Array.isArray(times)
        ? times.map((t) => String(t).trim()).filter((t) => /^\d{2}:\d{2}$/.test(t)).sort()
        : ['08:00'];

      const store = await storage.loadStore();
      const med = {
        id: 'med-' + crypto.randomBytes(4).toString('hex'),
        name: name.trim(),
        dose: (dose || '1 dosis').trim(),
        times: cleanTimes.length ? cleanTimes : ['08:00'],
        notes: (notes || '').trim(),
        color: ['coral', 'sage', 'lavender', 'marigold', 'peach'].includes(color) ? color : 'coral',
        icon: ['pill', 'capsule', 'drops', 'sachet'].includes(icon) ? icon : 'pill',
        active: true,
        isExample: false,
      };
      store.medications.push(med);
      await storage.saveStore(store);
      const state = await broadcastState(store);
      res.status(201).json({ ok: true, medication: med, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/medications/:id', async (req, res) => {
    try {
      const store = await storage.loadStore();
      const med = store.medications.find((m) => m.id === req.params.id);
      if (!med) return res.status(404).json({ error: 'Medicamento no encontrado' });

      const { name, dose, times, notes, color, icon, active } = req.body || {};
      if (typeof name === 'string' && name.trim()) med.name = name.trim();
      if (typeof dose === 'string') med.dose = dose.trim();
      if (Array.isArray(times)) {
        const clean = times.map((t) => String(t).trim()).filter((t) => /^\d{2}:\d{2}$/.test(t)).sort();
        if (clean.length) med.times = clean;
      }
      if (typeof notes === 'string') med.notes = notes.trim();
      if (['coral', 'sage', 'lavender', 'marigold', 'peach'].includes(color)) med.color = color;
      if (['pill', 'capsule', 'drops', 'sachet'].includes(icon)) med.icon = icon;
      if (typeof active === 'boolean') med.active = active;
      med.isExample = false;

      await storage.saveStore(store);
      const state = await broadcastState(store);
      res.json({ ok: true, medication: med, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/medications/:id', async (req, res) => {
    try {
      const store = await storage.loadStore();
      const idx = store.medications.findIndex((m) => m.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'Medicamento no encontrado' });
      store.medications.splice(idx, 1);
      await storage.saveStore(store);
      const state = await broadcastState(store);
      res.json({ ok: true, state });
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
      res.json({ ok: true, taken, log, state });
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

      const store = await storage.loadStore();
      const entry = {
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

      const redFlags = evaluateRedFlags(entry);
      entry.redFlags = redFlags;
      entry.hasRedFlags = redFlags.length > 0;

      store.symptoms.push(entry);
      await storage.saveStore(store);
      const state = await broadcastState(store);

      if (entry.hasRedFlags) {
        onBroadcast({ type: 'SYMPTOM_RED_FLAG', entry });
        const caregivers = store.devices.filter((d) => d.role === 'caregiver' && d.pushSubscription);
        await Promise.all(
          caregivers.map((cg) =>
            sendPushToDevice(store, cg, {
              kind: 'symptom_warning',
              title: `⚠️ Señal de alerta — ${store.settings.momName}`,
              body: `${redFlags[0]}. Revisa el registro de síntomas y considera llamar al cirujano.`,
              url: '/#sintomas',
            })
          )
        );
      }

      res.status(201).json({ ok: true, entry, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/symptoms/:id', async (req, res) => {
    try {
      const store = await storage.loadStore();
      const idx = store.symptoms.findIndex((s) => s.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'Registro no encontrado' });
      store.symptoms.splice(idx, 1);
      await storage.saveStore(store);
      const state = await broadcastState(store);
      res.json({ ok: true, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Caregiver Call / Alert System
  app.post('/api/alerts', async (req, res) => {
    try {
      const { fromDeviceId, fromName, targetDeviceIds, reason, urgency, isTest } = req.body || {};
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

      onBroadcast({ type: 'ALERT_INCOMING', alert });
      const state = await broadcastState(store);

      const allTargetedDevices = store.devices.filter((d) => resolvedTargets.includes(d.id));
      const targetDevices = allTargetedDevices.filter((d) => d.pushSubscription);
      const missingPushNames = allTargetedDevices
        .filter((d) => !d.pushSubscription)
        .map((d) => d.name);

      const pushResults = await Promise.all(
        targetDevices.map((dev) =>
          sendPushToDevice(store, dev, {
            kind: 'caregiver_call',
            alertId: alert.id,
            title:
              alert.urgency === 'urgent'
                ? `🚨 ¡URGENTE! ${alert.fromName} te llama`
                : `🌷 ${alert.fromName} te necesita`,
            body: `${alert.reason} — Toca para responder "¡Ya voy!"`,
            urgency: alert.urgency,
            reason: alert.reason,
            fromName: alert.fromName,
            url: `/?alert=${alert.id}`,
          })
        )
      );

      res.status(201).json({
        ok: true,
        alert,
        state,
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
      const store = await storage.loadStore();
      const alert = store.alerts.find((a) => a.id === req.params.id);
      if (!alert) return res.status(404).json({ error: 'Aviso no encontrado' });

      const { deviceId, name, replyMessage } = req.body || {};
      const responder = store.devices.find((d) => d.id === deviceId);

      alert.status = 'acknowledged';
      alert.acknowledgedAt = new Date().toISOString();
      alert.acknowledgedByDeviceId = deviceId || null;
      alert.acknowledgedByName = (name || responder?.name || 'Cuidador').trim();
      alert.replyMessage = (replyMessage || '¡Ya voy en camino! 💚').trim();

      await storage.saveStore(store);
      onBroadcast({ type: 'ALERT_ACKNOWLEDGED', alert });
      const state = await broadcastState(store);
      res.json({ ok: true, alert, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/alerts/:id/cancel', async (req, res) => {
    try {
      const store = await storage.loadStore();
      const alert = store.alerts.find((a) => a.id === req.params.id);
      if (!alert) return res.status(404).json({ error: 'Aviso no encontrado' });

      alert.status = 'cancelled';
      await storage.saveStore(store);
      onBroadcast({ type: 'ALERT_CANCELLED', alert });
      const state = await broadcastState(store);
      res.json({ ok: true, alert, state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.buildPublicState = buildPublicState;
  app.sendPushToDevice = sendPushToDevice;
  return app;
}

module.exports = { createCareApp };
