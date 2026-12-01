const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const storage = require('./lib/storage');
const { createCareApp } = require('./lib/app-core');

const PORT = process.env.PORT || 3456;

// Map<WebSocket, { deviceId: string | null }>
const clients = new Map();

function getWsOnlineDeviceIds() {
  const set = new Set();
  for (const meta of clients.values()) {
    if (meta.deviceId) set.add(meta.deviceId);
  }
  return Array.from(set);
}

function broadcast(payload, filterFn = null) {
  const str = JSON.stringify(payload);
  for (const [ws, meta] of clients.entries()) {
    if (ws.readyState === 1) {
      if (!filterFn || filterFn(meta)) {
        ws.send(str);
      }
    }
  }
}

const app = createCareApp({
  getWsOnlineDeviceIds,
  onBroadcast: broadcast,
  realtimeMode: 'ws',
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', async (ws, req) => {
  if (app.isPinEnabled()) {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pin = reqUrl.searchParams.get('pin') || '';
    if (!app.isValidPin(pin)) {
      ws.close(4001, 'PIN_REQUIRED');
      return;
    }
  }

  clients.set(ws, { deviceId: null });

  try {
    const store = await storage.loadStore();
    const state = await app.buildPublicState(store);
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'STATE_SYNC', state }));
    }
  } catch (_) {}

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'IDENTIFY' && typeof msg.deviceId === 'string') {
        clients.set(ws, { deviceId: msg.deviceId });
        broadcast({ type: 'PRESENCE_UPDATE', onlineDeviceIds: getWsOnlineDeviceIds() });
      } else if (msg.type === 'PING') {
        ws.send(JSON.stringify({ type: 'PONG', ts: Date.now() }));
      }
    } catch (_) {}
  });

  ws.on('close', () => {
    clients.delete(ws);
    broadcast({ type: 'PRESENCE_UPDATE', onlineDeviceIds: getWsOnlineDeviceIds() });
  });
});

// Gentle local medication schedule reminder watcher
const sentReminders = new Set();
setInterval(async () => {
  try {
    const store = await storage.loadStore();
    const now = new Date();
    const dateKey = storage.todayStr();
    for (const key of sentReminders) {
      if (!key.startsWith(`${dateKey}|`)) {
        sentReminders.delete(key);
      }
    }

    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const currentHHMM = `${hh}:${mm}`;

    for (const med of store.medications) {
      if (!med.active || med.isExample) continue;
      for (const scheduledTime of med.times) {
        if (scheduledTime !== currentHHMM) continue;
        const reminderKey = `${dateKey}|${med.id}|${scheduledTime}`;
        if (sentReminders.has(reminderKey)) continue;

        const alreadyTaken = store.doseLogs.some(
          (l) => l.medId === med.id && l.dateStr === dateKey && l.scheduledTime === scheduledTime
        );
        if (alreadyTaken) continue;

        sentReminders.add(reminderKey);
        broadcast({ type: 'MED_REMINDER', medication: med, scheduledTime });

        const subscribed = store.devices.filter((d) => d.pushSubscription);
        const pushResults = await Promise.all(
          subscribed.map((dev) =>
            app.sendPushToDevice(dev, {
              kind: 'med_reminder',
              title: `💊 Hora de medicina (${scheduledTime})`,
              body: `${med.name} — ${med.dose}`,
              url: '/#medicinas',
            })
          )
        );
        await app.cleanupExpiredPushDevices(pushResults);
      }
    }
  } catch (_) {}
}, 30000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🌸 Jardín de Cuidado activo en http://localhost:${PORT}`);
});
