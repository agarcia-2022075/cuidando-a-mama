(() => {
  'use strict';

  // --- Estado Global de la Aplicación ---
  const state = {
    settings: {
      momName: 'Mamá',
      surgeryDate: todayStr(),
      doctorName: 'Cirujano / Clínica',
      doctorPhone: '',
      welcomeMessage: 'Cada día un poquito mejor, estamos contigo',
    },
    devices: [],
    medications: [],
    doseLogs: [],
    symptoms: [],
    alerts: [],
    vapidPublicKey: null,
    realtimeMode: 'ws',
    storageMode: 'file',
    lastVersion: 0,
    lastKnownAlertStatuses: {},

    currentDeviceId: localStorage.getItem('jardin_device_id') || 'dev-mama',
    selectedTargetId: 'ALL', // 'ALL' o un deviceId de cuidador
    selectedReason: 'Necesito ayuda por favor',
    selectedUrgency: 'normal',

    activeOutgoingAlertId: null,
    activeIncomingAlertId: null,
    guardMode: false,
    wsConnected: false,
    deferredInstallPrompt: null,
    swRegistration: null,
  };

  let ws = null;
  let wsReconnectDelay = 1200;
  let pollTimer = null;
  let outgoingTimerInterval = null;
  let incomingTimerInterval = null;

  // --- Helpers ---
  function todayStr() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate()
    ).padStart(2, '0')}`;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleTimeString('es-GT', { hour: '2-digit', minute: '2-digit' });
  }

  function formatShortDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleString('es-GT', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function formatElapsed(iso) {
    const secs = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function getCurrentDevice() {
    return (
      state.devices.find((d) => d.id === state.currentDeviceId) ||
      state.devices[0] || {
        id: 'dev-mama',
        name: 'Celular de Mamá',
        role: 'mama',
        avatar: '🌷',
        ringtone: 'classic',
      }
    );
  }

  function getCaregiverDevices() {
    return state.devices.filter((d) => d.role === 'caregiver');
  }

  function getMedIconEmoji(icon) {
    const map = { pill: '💊', capsule: '🧪', drops: '💧', sachet: '🫖' };
    return map[icon] || '💊';
  }

  function showToast(message, type = 'default', duration = 3800) {
    const stack = document.getElementById('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = `toast-item ${type}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, duration);
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Error ${res.status}`);
    }
    if (data && data.state) {
      applyServerState(data.state);
    }
    return data;
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  // --- Desbloqueo temprano de audio en Android ---
  document.addEventListener(
    'pointerdown',
    () => {
      if (window.CareAudio) window.CareAudio.unlock();
    },
    { once: true }
  );

  // --- Sincronización en Tiempo Real (WebSocket local o Polling Inteligente en Vercel) ---
  function startRealtimeSync() {
    if (state.realtimeMode === 'poll') {
      startPolling();
      return;
    }
    connectWebSocket();
  }

  function startPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    const tick = async () => {
      try {
        const fresh = await api(
          `/api/state?deviceId=${encodeURIComponent(state.currentDeviceId)}`
        );
        state.wsConnected = true;
        applyServerState(fresh);
      } catch (_) {
        state.wsConnected = false;
        renderHeader();
      } finally {
        const delay = document.hidden ? 8000 : 2000;
        pollTimer = setTimeout(tick, delay);
      }
    };
    pollTimer = setTimeout(tick, 2000);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.realtimeMode === 'poll') {
      api(`/api/state?deviceId=${encodeURIComponent(state.currentDeviceId)}`)
        .then((fresh) => {
          state.wsConnected = true;
          applyServerState(fresh);
        })
        .catch(() => {});
    }
  });

  function connectWebSocket() {
    if (state.realtimeMode === 'poll') return;
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${location.host}`;
    try {
      ws = new WebSocket(wsUrl);
    } catch (_) {
      state.realtimeMode = 'poll';
      startPolling();
      return;
    }

    let openedOnce = false;
    ws.addEventListener('open', () => {
      openedOnce = true;
      state.wsConnected = true;
      wsReconnectDelay = 1200;
      identifyWs();
      renderHeader();
    });

    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        handleWsMessage(msg);
      } catch (_) {}
    });

    ws.addEventListener('close', () => {
      state.wsConnected = false;
      renderHeader();
      if (!openedOnce) {
        // Si el hosting (ej. Vercel) no admite WebSockets, pasar a polling suave
        state.realtimeMode = 'poll';
        startPolling();
      } else {
        scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  function scheduleReconnect() {
    setTimeout(() => {
      wsReconnectDelay = Math.min(8000, wsReconnectDelay * 1.4);
      connectWebSocket();
    }, wsReconnectDelay);
  }

  function identifyWs() {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'IDENTIFY', deviceId: state.currentDeviceId }));
    }
  }

  setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'PING' }));
    }
  }, 25000);

  function handleWsMessage(msg) {
    if (msg.type === 'STATE_SYNC' && msg.state) {
      applyServerState(msg.state);
    } else if (msg.type === 'PRESENCE_UPDATE' && Array.isArray(msg.onlineDeviceIds)) {
      const onlineSet = new Set(msg.onlineDeviceIds);
      state.devices = state.devices.map((d) => ({ ...d, online: onlineSet.has(d.id) }));
      renderCaregiverPicker();
      renderDeviceList();
    } else if (msg.type === 'ALERT_INCOMING' && msg.alert) {
      handleIncomingAlertEvent(msg.alert);
    } else if (msg.type === 'ALERT_ACKNOWLEDGED' && msg.alert) {
      handleAlertAcknowledgedEvent(msg.alert);
    } else if (msg.type === 'ALERT_CANCELLED' && msg.alert) {
      handleAlertCancelledEvent(msg.alert);
    } else if (msg.type === 'MED_REMINDER' && msg.medication) {
      window.CareAudio?.playMedReminder();
      showToast(`💊 Recordatorio (${msg.scheduledTime}): ${msg.medication.name}`, 'default', 6000);
    } else if (msg.type === 'SYMPTOM_RED_FLAG' && msg.entry) {
      const me = getCurrentDevice();
      if (me.role === 'caregiver') {
        window.CareAudio?.playMedReminder();
        showToast(
          `⚠️ Alerta en síntomas de ${state.settings.momName}: ${msg.entry.redFlags?.[0] || 'Revisar'}`,
          'warning',
          7000
        );
      }
    }
  }

  function applyServerState(data) {
    const prevStatuses = { ...state.lastKnownAlertStatuses };

    state.settings = data.settings || state.settings;
    state.devices = data.devices || [];
    state.medications = data.medications || [];
    state.doseLogs = data.doseLogs || [];
    state.symptoms = data.symptoms || [];
    state.alerts = data.alerts || [];
    if (data.vapidPublicKey) state.vapidPublicKey = data.vapidPublicKey;
    if (data.realtimeMode) state.realtimeMode = data.realtimeMode;
    if (data.storageMode) state.storageMode = data.storageMode;
    if (data.version) state.lastVersion = data.version;

    // Mostrar aviso de persistencia solo si corre en la nube sin Volume ni Redis
    const hint = document.getElementById('vercelStorageHint');
    if (hint) {
      if (state.storageMode === 'ephemeral_railway') {
        hint.classList.remove('hidden');
        hint.querySelector('.utility-banner-text').innerHTML =
          '<span>🚂</span><span><strong>Modo temporal en Railway:</strong> agrega un <strong>Volume</strong> en Railway (montado en <code>/data</code>) para que medicinas, síntomas y notificaciones Push se guarden entre reinicios.</span>';
      } else if (state.storageMode === 'tmp') {
        hint.classList.remove('hidden');
      } else {
        hint.classList.add('hidden');
      }
    }

    // Asegurar que currentDeviceId exista
    if (state.devices.length && !state.devices.some((d) => d.id === state.currentDeviceId)) {
      state.currentDeviceId = state.devices[0].id;
      localStorage.setItem('jardin_device_id', state.currentDeviceId);
      identifyWs();
    }

    // Asegurar que selectedTargetId exista
    const caregivers = getCaregiverDevices();
    if (state.selectedTargetId !== 'ALL' && !caregivers.some((c) => c.id === state.selectedTargetId)) {
      state.selectedTargetId = 'ALL';
    }

    // Detectar cambios de estado de alertas (crítico en modo polling / Vercel)
    const nextStatuses = {};
    for (const a of state.alerts) {
      nextStatuses[a.id] = a.status;
      if (
        prevStatuses[a.id] === 'ringing' &&
        a.status === 'acknowledged' &&
        state.activeOutgoingAlertId === a.id
      ) {
        window.CareAudio?.playChimeSuccess();
      }
    }
    state.lastKnownAlertStatuses = nextStatuses;

    // Revisar si hay una alerta activa saliente o entrante
    const latestRinging = [...state.alerts].reverse().find((a) => a.status === 'ringing');
    if (latestRinging) {
      if (latestRinging.fromDeviceId === state.currentDeviceId && !latestRinging.isTest) {
        state.activeOutgoingAlertId = latestRinging.id;
      }
      if (
        latestRinging.targetDeviceIds.includes(state.currentDeviceId) &&
        (latestRinging.isTest || latestRinging.fromDeviceId !== state.currentDeviceId) &&
        state.activeIncomingAlertId !== latestRinging.id
      ) {
        openIncomingCallOverlay(latestRinging);
      }
    } else if (state.activeIncomingAlertId) {
      closeIncomingCallOverlay();
    }

    renderAll();
  }

  function handleIncomingAlertEvent(alert) {
    // Actualizar lista local rápido
    const idx = state.alerts.findIndex((a) => a.id === alert.id);
    if (idx === -1) state.alerts.push(alert);
    else state.alerts[idx] = alert;

    const isTarget = alert.targetDeviceIds.includes(state.currentDeviceId);
    const shouldRingHere = isTarget && (alert.isTest || alert.fromDeviceId !== state.currentDeviceId);

    if (shouldRingHere && alert.status === 'ringing') {
      openIncomingCallOverlay(alert);
    }

    if (alert.fromDeviceId === state.currentDeviceId && !alert.isTest) {
      state.activeOutgoingAlertId = alert.id;
      renderActiveCallPanel();
    }
    renderRecentAlerts();
  }

  function handleAlertAcknowledgedEvent(alert) {
    const idx = state.alerts.findIndex((a) => a.id === alert.id);
    if (idx !== -1) state.alerts[idx] = alert;

    if (state.activeIncomingAlertId === alert.id) {
      closeIncomingCallOverlay();
      showToast(`💚 Aviso atendido por ${alert.acknowledgedByName}`, 'success');
    }

    if (state.activeOutgoingAlertId === alert.id) {
      window.CareAudio?.playChimeSuccess();
      renderActiveCallPanel();
    }
    renderRecentAlerts();
  }

  function handleAlertCancelledEvent(alert) {
    const idx = state.alerts.findIndex((a) => a.id === alert.id);
    if (idx !== -1) state.alerts[idx] = alert;

    if (state.activeIncomingAlertId === alert.id) {
      closeIncomingCallOverlay();
      showToast('El aviso fue cancelado por Mamá.', 'default');
    }
    if (state.activeOutgoingAlertId === alert.id) {
      state.activeOutgoingAlertId = null;
      renderActiveCallPanel();
    }
    renderRecentAlerts();
  }

  // --- PWA & Notificaciones Push en Android ---
  async function initPwaAndPush() {
    if ('serviceWorker' in navigator) {
      try {
        state.swRegistration = await navigator.serviceWorker.register('/sw.js');
        navigator.serviceWorker.addEventListener('message', (event) => {
          if (event.data?.type === 'OPEN_ALERT' && event.data.alertId) {
            const found = state.alerts.find((a) => a.id === event.data.alertId && a.status === 'ringing');
            if (found) openIncomingCallOverlay(found);
          }
        });
      } catch (err) {
        console.warn('No se pudo registrar Service Worker:', err.message);
      }
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      document.getElementById('installBanner')?.classList.remove('hidden');
    });

    document.getElementById('btnInstallPwa')?.addEventListener('click', async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      document.getElementById('installBanner')?.classList.add('hidden');
    });

    updatePushStatusUI();
  }

  function updatePushStatusUI() {
    const statusEl = document.getElementById('pushStatusText');
    const btn = document.getElementById('btnEnablePush');
    if (!statusEl || !btn) return;

    const me = getCurrentDevice();
    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
      statusEl.textContent =
        'Este navegador no soporta Push en segundo plano, pero el timbre y vibración en vivo funcionan con la app abierta.';
      btn.disabled = true;
      return;
    }

    if (Notification.permission === 'granted' && me.hasPush) {
      statusEl.textContent = `✅ Notificaciones Push activas en "${me.name}". Sonará y vibrará incluso con la pantalla apagada.`;
      btn.textContent = '✅ Push activo (Re-vincular)';
    } else if (Notification.permission === 'denied') {
      statusEl.textContent =
        '⚠️ Las notificaciones están bloqueadas en Chrome. Actívalas en el candado de la barra de dirección.';
      btn.textContent = 'Permiso bloqueado';
    } else {
      statusEl.textContent = `Activa las notificaciones Push en "${me.name}" para recibir alertas con vibración aunque cierres el navegador.`;
      btn.textContent = '🔔 Activar notificaciones Push';
    }
  }

  async function enablePushForCurrentDevice() {
    window.CareAudio?.unlock();
    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
      showToast('Tu navegador no admite Web Push.', 'warning');
      return;
    }

    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        showToast('Necesitamos permiso de notificaciones para avisarte en segundo plano.', 'warning');
        updatePushStatusUI();
        return;
      }

      const reg = await navigator.serviceWorker.ready;
      const fresh = await api(`/api/state?deviceId=${encodeURIComponent(state.currentDeviceId)}`);
      if (fresh.vapidPublicKey) state.vapidPublicKey = fresh.vapidPublicKey;

      // Siempre renovamos la suscripción para evitar llaves VAPID desactualizadas tras reinicios
      const existingSub = await reg.pushManager.getSubscription();
      if (existingSub) {
        await existingSub.unsubscribe().catch(() => {});
      }

      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(state.vapidPublicKey),
      });

      await api(`/api/devices/${encodeURIComponent(state.currentDeviceId)}/push`, {
        method: 'POST',
        body: JSON.stringify({ subscription: sub.toJSON() }),
      });

      // Enviar una notificación Push real de verificación al sistema Android
      const testRes = await api(
        `/api/devices/${encodeURIComponent(state.currentDeviceId)}/push/test`,
        { method: 'POST' }
      );

      window.CareAudio?.playChimeSuccess();
      if (testRes.ok) {
        showToast(
          '🔔 ¡Push activado! Deberías ver una notificación de prueba arriba en tu celular.',
          'success',
          5500
        );
      } else {
        showToast(
          `⚠️ Push guardado pero falló la prueba: ${testRes.result?.reason || 'revisa permisos de Chrome'}`,
          'warning',
          6500
        );
      }
      updatePushStatusUI();
    } catch (err) {
      console.error(err);
      showToast(
        `No se pudo activar Push: ${err.message || 'abre la app en Chrome normal (HTTPS)'}`,
        'warning',
        6500
      );
    }
  }

  // --- Navegación de Pestañas ---
  function switchTab(tabName) {
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.view-section').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `view-${tabName}`);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // --- Renderizado General ---
  function renderAll() {
    renderHeader();
    renderCaregiverPicker();
    renderActiveCallPanel();
    renderHomeNextMed();
    renderRecentAlerts();
    renderMedicationsView();
    renderSymptomsHistory();
    renderDeviceList();
    renderSettingsForm();
    updatePushStatusUI();
  }

  function renderHeader() {
    const me = getCurrentDevice();
    const momName = state.settings.momName || 'Mamá';

    const dot = document.getElementById('wsStatusDot');
    if (dot) dot.classList.toggle('offline', !state.wsConnected);

    const devLbl = document.getElementById('currentDeviceLabel');
    if (devLbl) devLbl.textContent = `${me.avatar || '📱'} ${me.name}`;

    const hour = new Date().getHours();
    const saludo = hour < 12 ? '¡Buenos días' : hour < 19 ? '¡Buenas tardes' : '¡Buenas noches';
    const titleEl = document.getElementById('headerGreetingTitle');
    if (titleEl) {
      titleEl.textContent =
        me.role === 'mama' ? `${saludo}, ${momName}!` : `Cuidando a ${momName}`;
    }

    // Días de recuperación
    const dayBadge = document.getElementById('recoveryDayBadge');
    if (dayBadge && state.settings.surgeryDate) {
      const start = new Date(`${state.settings.surgeryDate}T00:00:00`);
      const now = new Date();
      const diffDays = Math.max(1, Math.floor((now - start) / 86400000) + 1);
      dayBadge.textContent = `🌷 Día ${diffDays} de recuperación`;
    }

    const sub = document.getElementById('welcomeSubtext');
    if (sub) sub.textContent = state.settings.welcomeMessage || 'Cada día un poquito mejor, estamos contigo';

    // Modo Guardia button
    const guardBtn = document.getElementById('btnGuardMode');
    const guardText = document.getElementById('guardText');
    if (guardBtn && guardText) {
      guardBtn.classList.toggle('active', state.guardMode);
      guardText.textContent = state.guardMode ? 'Guardia activa' : 'Modo Guardia';
    }
  }

  // --- Renderizado: Selector de Dispositivos Cuidadores ---
  function renderCaregiverPicker() {
    const grid = document.getElementById('caregiverPickerGrid');
    if (!grid) return;

    const caregivers = getCaregiverDevices();
    const cardsHtml = caregivers
      .map((cg) => {
        const selected = state.selectedTargetId === cg.id;
        return `
          <button type="button" class="caregiver-choice ${selected ? 'selected' : ''}" data-target-id="${escapeHtml(
          cg.id
        )}" role="radio" aria-checked="${selected}">
            <div class="choice-avatar">${escapeHtml(cg.avatar || '💛')}</div>
            <div class="choice-name">${escapeHtml(cg.name)}</div>
            <div class="choice-meta">
              ${
                cg.online
                  ? '<span class="mini-pill">● En línea</span>'
                  : '<span class="mini-pill muted">En espera</span>'
              }
              ${cg.hasPush ? '<span class="mini-pill push">🔔 Push</span>' : ''}
            </div>
          </button>
        `;
      })
      .join('');

    const allSelected = state.selectedTargetId === 'ALL';
    const allCardHtml = `
      <button type="button" class="caregiver-choice ${allSelected ? 'selected' : ''}" data-target-id="ALL" role="radio" aria-checked="${allSelected}">
        <div class="choice-avatar">💐</div>
        <div class="choice-name">¡A todos!</div>
        <div class="choice-meta">
          <span class="mini-pill push">${caregivers.length} cuidadores</span>
        </div>
      </button>
    `;

    grid.innerHTML = cardsHtml + allCardHtml;

    grid.querySelectorAll('.caregiver-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedTargetId = btn.dataset.targetId;
        renderCaregiverPicker();
      });
    });

    updateGiantCallLabel();
  }

  function updateGiantCallLabel() {
    const lbl = document.getElementById('giantCallLabel');
    const sub = document.getElementById('giantCallSub');
    if (!lbl || !sub) return;

    if (state.selectedTargetId === 'ALL') {
      lbl.textContent = '🔔 AVISAR A TODOS LOS CUIDADORES';
      sub.textContent = 'Sonará y vibrará en todos los celulares registrados';
    } else {
      const target = state.devices.find((d) => d.id === state.selectedTargetId);
      const name = target ? target.name : 'Cuidador';
      lbl.textContent = `🔔 AVISAR A ${name.toUpperCase()}`;
      sub.textContent = 'Toca aquí para que su celular suene como llamada y vibre';
    }
  }

  // --- Renderizado: Panel de Llamada Saliente Activa ---
  function renderActiveCallPanel() {
    const container = document.getElementById('activeCallContainer');
    const composer = document.getElementById('callComposer');
    if (!container || !composer) return;

    if (outgoingTimerInterval) {
      clearInterval(outgoingTimerInterval);
      outgoingTimerInterval = null;
    }

    const activeAlert = state.activeOutgoingAlertId
      ? state.alerts.find((a) => a.id === state.activeOutgoingAlertId)
      : null;

    if (!activeAlert || activeAlert.status === 'cancelled') {
      container.classList.add('hidden');
      composer.classList.remove('hidden');
      return;
    }

    container.classList.remove('hidden');
    composer.classList.add('hidden');

    const targetLabel =
      activeAlert.targetNames && activeAlert.targetNames.length > 1
        ? activeAlert.targetNames.join(' y ')
        : activeAlert.targetNames?.[0] || 'Cuidadores';

    // Buscar un teléfono de respaldo entre los destinatarios
    const firstPhoneDevice = state.devices.find(
      (d) => activeAlert.targetDeviceIds.includes(d.id) && d.phone
    );
    const telHtml = firstPhoneDevice
      ? `<a href="tel:${escapeHtml(firstPhoneDevice.phone)}" class="btn-relief btn-gold btn-sm">📞 Llamar normal (${escapeHtml(
          firstPhoneDevice.name
        )})</a>`
      : '';

    if (activeAlert.status === 'acknowledged') {
      container.innerHTML = `
        <div class="active-call-panel answered">
          <div class="calling-rings">
            <div class="calling-rings-core">💚</div>
          </div>
          <h3 class="call-status-title">¡${escapeHtml(activeAlert.acknowledgedByName)} ya escuchó tu aviso!</h3>
          <p class="call-status-detail">
            "${escapeHtml(activeAlert.replyMessage || '¡Ya voy en camino! 💚')}"
          </p>
          <div class="call-actions-row">
            <button type="button" class="btn-relief btn-sage" id="btnDismissAckCall">✨ Listo, gracias</button>
          </div>
        </div>
      `;
      document.getElementById('btnDismissAckCall')?.addEventListener('click', () => {
        state.activeOutgoingAlertId = null;
        renderActiveCallPanel();
      });
      return;
    }

    // Estado: Timbrando / Esperando respuesta
    container.innerHTML = `
      <div class="active-call-panel">
        <div class="calling-rings">
          <div class="calling-rings-core">🔔</div>
        </div>
        <h3 class="call-status-title">Timbrando a ${escapeHtml(targetLabel)}...</h3>
        <p class="call-status-detail">
          Motivo: <strong>${escapeHtml(activeAlert.reason)}</strong><br/>
          Esperando respuesta · <span id="outgoingElapsed">${formatElapsed(activeAlert.createdAt)}</span>
        </p>
        <div class="call-actions-row">
          ${telHtml}
          <button type="button" class="btn-relief btn-lavender btn-sm" id="btnPreviewThisAlert">👁️ Ver pantalla de timbre aquí</button>
          <button type="button" class="btn-relief btn-cream btn-sm" id="btnCancelActiveCall">✕ Cancelar aviso</button>
        </div>
      </div>
    `;

    outgoingTimerInterval = setInterval(() => {
      const el = document.getElementById('outgoingElapsed');
      if (el) el.textContent = formatElapsed(activeAlert.createdAt);
    }, 1000);

    document.getElementById('btnCancelActiveCall')?.addEventListener('click', async () => {
      try {
        await api(`/api/alerts/${encodeURIComponent(activeAlert.id)}/cancel`, { method: 'POST' });
        state.activeOutgoingAlertId = null;
        renderActiveCallPanel();
      } catch (err) {
        showToast(err.message, 'warning');
      }
    });

    document.getElementById('btnPreviewThisAlert')?.addEventListener('click', () => {
      openIncomingCallOverlay(activeAlert);
    });
  }

  // --- Overlay de Llamada Entrante (Cuidador) ---
  function openIncomingCallOverlay(alert) {
    state.activeIncomingAlertId = alert.id;
    const overlay = document.getElementById('incomingOverlay');
    if (!overlay) return;

    const me = getCurrentDevice();
    const isUrgent = alert.urgency === 'urgent';

    document.getElementById('incomingBadge').textContent = isUrgent
      ? '🚨 AVISO URGENTE DE MAMÁ'
      : '🔔 AVISO EN VIVO DE MAMÁ';
    document.getElementById('incomingTitle').textContent = `¡${alert.fromName || 'Mamá'} te necesita!`;
    document.getElementById('incomingReasonText').textContent = alert.reason;

    const updateMeta = () => {
      const metaEl = document.getElementById('incomingMeta');
      if (metaEl) {
        metaEl.textContent = `Enviado a las ${formatTime(alert.createdAt)} · Timbrando ${formatElapsed(
          alert.createdAt
        )}`;
      }
    };
    updateMeta();
    if (incomingTimerInterval) clearInterval(incomingTimerInterval);
    incomingTimerInterval = setInterval(updateMeta, 1000);

    // Respaldo llamada telefónica a Mamá
    const momDevice = state.devices.find((d) => d.role === 'mama' && d.phone);
    const telBtn = document.getElementById('btnIncomingTelFallback');
    if (telBtn) {
      if (momDevice?.phone) {
        telBtn.href = `tel:${momDevice.phone}`;
        telBtn.classList.remove('hidden');
      } else {
        telBtn.classList.add('hidden');
      }
    }

    overlay.classList.add('open');
    window.CareAudio?.startRinging(me.ringtone || 'classic', isUrgent);
  }

  function closeIncomingCallOverlay() {
    state.activeIncomingAlertId = null;
    if (incomingTimerInterval) {
      clearInterval(incomingTimerInterval);
      incomingTimerInterval = null;
    }
    window.CareAudio?.stopRinging();
    document.getElementById('incomingOverlay')?.classList.remove('open');
  }

  async function acknowledgeIncomingAlert(replyMessage = '¡Ya voy en camino! 💚') {
    const alertId = state.activeIncomingAlertId;
    if (!alertId) {
      closeIncomingCallOverlay();
      return;
    }
    const me = getCurrentDevice();
    closeIncomingCallOverlay();
    try {
      await api(`/api/alerts/${encodeURIComponent(alertId)}/ack`, {
        method: 'POST',
        body: JSON.stringify({
          deviceId: me.id,
          name: me.name,
          replyMessage,
        }),
      });
      window.CareAudio?.playChimeSuccess();
      showToast('💚 ¡Respuesta enviada a Mamá!', 'success');
    } catch (err) {
      showToast(err.message, 'warning');
    }
  }

  // --- Historial de Avisos Recientes ---
  function renderRecentAlerts() {
    const box = document.getElementById('recentAlertsList');
    if (!box) return;

    const recent = [...state.alerts].reverse().slice(0, 6);
    if (!recent.length) {
      box.innerHTML =
        '<div class="empty-state">🌷 Aún no hay avisos registrados hoy. Cuando Mamá presione el botón grande, aparecerá aquí con hora y quién acudió.</div>';
      return;
    }

    box.innerHTML = recent
      .map((a) => {
        const statusHtml =
          a.status === 'acknowledged'
            ? `<span class="mini-pill">💚 Atendió ${escapeHtml(a.acknowledgedByName)} (${formatTime(
                a.acknowledgedAt
              )})</span>`
            : a.status === 'ringing'
            ? `<span class="mini-pill" style="background:var(--coral-100);color:var(--coral-700);">🔔 Timbrando ahora</span>`
            : `<span class="mini-pill muted">Cancelado</span>`;

        return `
          <div class="alert-history-item">
            <div>
              <strong>${escapeHtml(a.reason)}</strong>
              <div style="font-size:0.84rem;color:var(--ink-secondary);">
                Para: ${escapeHtml((a.targetNames || []).join(', ') || 'Cuidadores')} · ${formatShortDateTime(
          a.createdAt
        )}
              </div>
              ${
                a.replyMessage
                  ? `<div style="font-size:0.84rem;color:var(--sage-700);font-weight:700;margin-top:2px;">Respuesta: "${escapeHtml(
                      a.replyMessage
                    )}"</div>`
                  : ''
              }
            </div>
            <div>${statusHtml}</div>
          </div>
        `;
      })
      .join('');
  }

  // --- Cálculo de Tomas del Día (Medicamentos) ---
  function buildTodayDoses() {
    const today = todayStr();
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();

    const items = [];
    for (const med of state.medications) {
      if (!med.active) continue;
      for (const time of med.times) {
        const [hh, mm] = time.split(':').map(Number);
        const mins = hh * 60 + mm;
        const log = state.doseLogs.find(
          (l) => l.medId === med.id && l.dateStr === today && l.scheduledTime === time
        );
        items.push({
          med,
          time,
          mins,
          dateStr: today,
          log: log || null,
          taken: Boolean(log),
          overdue: !log && mins < nowMins - 10,
        });
      }
    }
    items.sort((a, b) => a.mins - b.mins);
    return items;
  }

  function renderHomeNextMed() {
    const box = document.getElementById('homeNextMedBox');
    const sub = document.getElementById('homeMedProgressSub');
    const badge = document.getElementById('badgePendingMeds');
    if (!box) return;

    const doses = buildTodayDoses();
    const takenCount = doses.filter((d) => d.taken).length;
    const pending = doses.filter((d) => !d.taken);

    if (badge) {
      badge.textContent = String(pending.length);
      badge.classList.toggle('hidden', pending.length === 0);
    }

    if (sub) {
      sub.textContent = `${takenCount} de ${doses.length} tomas completadas hoy`;
    }

    if (!doses.length) {
      box.innerHTML =
        '<div class="empty-state">Aún no hay medicamentos configurados. Agrégalos en la pestaña Medicinas.</div>';
      return;
    }

    const next = pending[0];
    if (!next) {
      box.innerHTML = `
        <div class="next-med-pill-box" style="justify-content:center;text-align:center;flex-direction:column;">
          <div style="font-size:2.3rem;">🌸</div>
          <strong style="font-size:1.1rem;color:var(--sage-700);">¡Todas las medicinas de hoy están completas!</strong>
          <span style="font-size:0.9rem;color:var(--ink-secondary);">Excelente cuidado en equipo.</span>
        </div>
      `;
      return;
    }

    box.innerHTML = `
      <div class="next-med-pill-box">
        <div class="med-icon-badge med-color-${escapeHtml(next.med.color)}">${getMedIconEmoji(
      next.med.icon
    )}</div>
        <div style="flex:1;">
          <div style="font-size:0.82rem;font-weight:800;color:${
            next.overdue ? 'var(--coral-600)' : 'var(--sage-700)'
          };">
            ${next.overdue ? '⏰ PENDIENTE DESDE LAS ' + next.time : '🕒 PRÓXIMA TOMA · ' + next.time}
          </div>
          <div style="font-size:1.12rem;font-weight:800;">${escapeHtml(next.med.name)}</div>
          <div style="font-size:0.9rem;color:var(--ink-secondary);">${escapeHtml(next.med.dose)}</div>
          ${
            next.med.notes
              ? `<div style="font-size:0.83rem;color:var(--ink-muted);margin-top:3px;">${escapeHtml(
                  next.med.notes
                )}</div>`
              : ''
          }
        </div>
      </div>
      <button type="button" class="btn-relief btn-sage btn-block" id="btnHomeTakeNext">
        ✅ ¡Ya se tomó la de las ${next.time}!
      </button>
    `;

    document.getElementById('btnHomeTakeNext')?.addEventListener('click', () => {
      toggleDose(next.med.id, next.dateStr, next.time);
    });
  }

  function renderMedicationsView() {
    const timeline = document.getElementById('doseTimeline');
    const catalog = document.getElementById('medCatalogGrid');
    if (!timeline || !catalog) return;

    const doses = buildTodayDoses();
    const total = doses.length;
    const taken = doses.filter((d) => d.taken).length;
    const pct = total ? Math.round((taken / total) * 100) : 0;

    document.getElementById('medProgressLabel').textContent =
      pct === 100 && total > 0
        ? `🌸 ¡Todas completadas! (${taken} de ${total})`
        : `🌱 ${taken} de ${total} tomas completadas hoy`;
    document.getElementById('medProgressPct').textContent = `${pct}%`;
    document.getElementById('medProgressFill').style.width = `${pct}%`;

    if (!doses.length) {
      timeline.innerHTML =
        '<div class="empty-state">No hay tomas programadas todavía. Usa "＋ Agregar medicina" arriba.</div>';
    } else {
      timeline.innerHTML = doses
        .map((d) => {
          const cardClass = d.taken ? 'taken' : d.overdue ? 'overdue' : '';
          return `
            <div class="dose-card ${cardClass}">
              <div class="dose-left">
                <div class="dose-time-tag">${escapeHtml(d.time)}</div>
                <div class="med-icon-badge med-color-${escapeHtml(d.med.color)}">${getMedIconEmoji(
            d.med.icon
          )}</div>
                <div class="dose-info">
                  <h4>${escapeHtml(d.med.name)}</h4>
                  <p>${escapeHtml(d.med.dose)}${
            d.med.notes ? ' · ' + escapeHtml(d.med.notes) : ''
          }</p>
                  ${
                    d.taken
                      ? `<div class="dose-taken-stamp">✅ Tomada a las ${formatTime(
                          d.log.takenAt
                        )} · marcó ${escapeHtml(d.log.takenByName)}</div>`
                      : d.overdue
                      ? `<div class="dose-taken-stamp" style="background:var(--coral-100);color:var(--coral-700);">⏰ Pendiente de confirmar</div>`
                      : ''
                  }
                </div>
              </div>
              <button
                type="button"
                class="btn-relief ${d.taken ? 'btn-cream btn-sm' : 'btn-sage'}"
                data-toggle-dose="${escapeHtml(d.med.id)}|${escapeHtml(d.dateStr)}|${escapeHtml(d.time)}"
              >
                ${d.taken ? '↩️ Desmarcar' : '✅ Ya la tomé'}
              </button>
            </div>
          `;
        })
        .join('');

      timeline.querySelectorAll('[data-toggle-dose]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const [medId, dateStr, time] = btn.dataset.toggleDose.split('|');
          toggleDose(medId, dateStr, time);
        });
      });
    }

    // Catálogo editable de medicamentos
    if (!state.medications.length) {
      catalog.innerHTML = '<div class="empty-state">Aún no hay medicamentos en la receta.</div>';
    } else {
      catalog.innerHTML = state.medications
        .map(
          (m) => `
          <div class="med-catalog-item">
            <div style="display:flex;align-items:center;gap:12px;">
              <div class="med-icon-badge med-color-${escapeHtml(m.color)}">${getMedIconEmoji(m.icon)}</div>
              <div style="flex:1;">
                <div style="font-weight:800;font-size:1.03rem;">${escapeHtml(m.name)}</div>
                <div style="font-size:0.86rem;color:var(--ink-secondary);">${escapeHtml(m.dose)}</div>
                ${m.isExample ? '<span class="example-tag">Ejemplo · edita con receta</span>' : ''}
              </div>
            </div>
            <div style="font-size:0.86rem;font-weight:700;color:var(--ink-secondary);">
              🕒 Horarios: ${m.times.map((t) => `<span class="mini-pill" style="margin-right:4px;">${escapeHtml(t)}</span>`).join('')}
            </div>
            ${m.notes ? `<div style="font-size:0.85rem;color:var(--ink-muted);">${escapeHtml(m.notes)}</div>` : ''}
            <div style="display:flex;gap:8px;margin-top:auto;">
              <button type="button" class="btn-relief btn-cream btn-sm" data-edit-med="${escapeHtml(m.id)}">✏️ Editar</button>
              <button type="button" class="btn-relief btn-cream btn-sm" data-del-med="${escapeHtml(m.id)}">🗑️ Borrar</button>
            </div>
          </div>
        `
        )
        .join('');

      catalog.querySelectorAll('[data-edit-med]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const med = state.medications.find((m) => m.id === btn.dataset.editMed);
          if (med) openMedicationModal(med);
        });
      });

      catalog.querySelectorAll('[data-del-med]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const med = state.medications.find((m) => m.id === btn.dataset.delMed);
          if (!med || !confirm(`¿Quitar "${med.name}" de la lista?`)) return;
          try {
            await api(`/api/medications/${encodeURIComponent(med.id)}`, { method: 'DELETE' });
            showToast('Medicamento eliminado.', 'default');
          } catch (err) {
            showToast(err.message, 'warning');
          }
        });
      });
    }
  }

  async function toggleDose(medId, dateStr, scheduledTime) {
    const me = getCurrentDevice();
    try {
      const res = await api('/api/doses/toggle', {
        method: 'POST',
        body: JSON.stringify({
          medId,
          dateStr,
          scheduledTime,
          takenByDeviceId: me.id,
          takenByName: me.name,
        }),
      });
      if (res.taken) {
        window.CareAudio?.playChimeSuccess();
        showToast('✅ ¡Toma registrada y sincronizada con la familia!', 'success');
      } else {
        showToast('Se desmarcó la toma.', 'default');
      }
    } catch (err) {
      showToast(err.message, 'warning');
    }
  }

  // --- Registro de Síntomas ---
  const painDescriptors = [
    ['😊', 'Sin dolor'],
    ['🙂', 'Muy leve'],
    ['😌', 'Molestia leve'],
    ['😐', 'Molestia notable'],
    ['😕', 'Dolor suave-moderado'],
    ['😣', 'Dolor moderado'],
    ['😖', 'Dolor molesto'],
    ['😫', 'Dolor fuerte'],
    ['😰', 'Dolor muy fuerte (vigilar)'],
    ['😭', 'Dolor intenso (consultar médico)'],
    ['🚨', 'Dolor extremo (urgencias)'],
  ];

  function evaluateCurrentSymptomFormFlags() {
    const pain = Number(document.getElementById('inputPainLevel')?.value || 0);
    const tempVal = parseFloat(document.getElementById('inputTemperature')?.value || '36.6');
    const wound = document.getElementById('inputWoundStatus')?.value || 'limpia';
    const vomiting = document.getElementById('chipPersistentVomiting')?.classList.contains('active');
    const jaundice = document.getElementById('chipJaundice')?.classList.contains('active');

    const flags = [];
    if (!Number.isNaN(tempVal) && tempVal >= 38.0) {
      flags.push(`Fiebre de ${tempVal.toFixed(1)} °C — recomendable contactar al cirujano.`);
    }
    if (pain >= 8) {
      flags.push(`Dolor muy alto (${pain}/10) — revisar analgésicos y consultar al médico.`);
    }
    if (wound === 'secrecion') {
      flags.push('Secreción o sangrado en las heridas — valoración médica necesaria.');
    } else if (wound === 'roja') {
      flags.push('Enrojecimiento/calor en heridas — vigilar y avisar al cirujano.');
    }
    if (vomiting) {
      flags.push('Vómitos persistentes — riesgo de deshidratación, llamar al doctor.');
    }
    if (jaundice) {
      flags.push('Ojos o piel amarillentos (ictericia) — consultar de inmediato al cirujano.');
    }

    const box = document.getElementById('liveRedFlagBox');
    const list = document.getElementById('liveRedFlagList');
    const docBtn = document.getElementById('btnCallDoctorInline');

    if (flags.length) {
      list.innerHTML = flags.map((f) => `<li>${escapeHtml(f)}</li>`).join('');
      box.classList.remove('hidden');
      if (state.settings.doctorPhone) {
        docBtn.href = `tel:${state.settings.doctorPhone}`;
        docBtn.textContent = `📞 Llamar a ${state.settings.doctorName || 'Cirujano'}`;
        docBtn.classList.remove('hidden');
      } else {
        docBtn.classList.add('hidden');
      }
    } else {
      box.classList.add('hidden');
    }
  }

  function renderSymptomsHistory() {
    const chart = document.getElementById('painTrendChart');
    const list = document.getElementById('symptomHistoryList');
    if (!chart || !list) return;

    const entries = [...state.symptoms].reverse();
    if (!entries.length) {
      chart.classList.add('hidden');
      list.innerHTML =
        '<div class="empty-state">💜 Todavía no hay registros de síntomas. Al guardar el primero verás aquí la gráfica de evolución para el doctor.</div>';
      return;
    }

    // Gráfica de últimos 10 registros (orden cronológico)
    const chartEntries = state.symptoms.slice(-10);
    chart.classList.remove('hidden');
    chart.innerHTML = chartEntries
      .map((s) => {
        const pct = Math.max(10, Math.round((s.painLevel / 10) * 100));
        const color =
          s.painLevel <= 3
            ? 'var(--sage-400)'
            : s.painLevel <= 6
            ? 'var(--gold-400)'
            : 'var(--coral-500)';
        const lbl = formatTime(s.createdAt);
        return `
          <div class="pain-bar-col" title="Dolor ${s.painLevel}/10 · ${formatShortDateTime(s.createdAt)}">
            <span class="pain-bar-val">${s.painLevel}</span>
            <div class="pain-bar-rect" style="height:${pct}%;background:${color};"></div>
            <span class="pain-bar-lbl">${escapeHtml(lbl)}</span>
          </div>
        `;
      })
      .join('');

    const woundLabels = {
      limpia: '🩹 Heridas limpias',
      roja: '⚠️ Heridas enrojecidas',
      secrecion: '🚨 Heridas con secreción',
    };
    const foodLabels = {
      bien: '🥣 Comida cayó bien',
      regular: '🥣 Comida regular',
      mal: '🥣 Comida cayó mal',
    };

    list.innerHTML = entries
      .slice(0, 20)
      .map((s) => {
        const [emoji] = painDescriptors[s.painLevel] || ['😌'];
        return `
          <div class="symptom-log-card ${s.hasRedFlags ? 'has-flags' : ''}">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
              <div style="display:flex;align-items:center;gap:10px;">
                <span style="font-size:1.75rem;">${emoji}</span>
                <div>
                  <strong style="font-size:1.05rem;">Dolor ${s.painLevel}/10</strong>
                  ${
                    s.temperature !== null
                      ? `<span class="mini-pill" style="margin-left:6px;${
                          s.temperature >= 38 ? 'background:var(--danger-100);color:var(--danger-700);' : ''
                        }">🌡️ ${s.temperature.toFixed(1)} °C</span>`
                      : ''
                  }
                  <div style="font-size:0.82rem;color:var(--ink-muted);">
                    ${formatShortDateTime(s.createdAt)} · registró ${escapeHtml(s.loggedByName)}
                  </div>
                </div>
              </div>
              <button type="button" class="btn-relief btn-cream btn-sm" data-del-sym="${escapeHtml(s.id)}">🗑️</button>
            </div>

            <div class="chip-wrap" style="margin-bottom:8px;">
              <span class="mini-pill">${woundLabels[s.woundStatus] || '🩹 Revisadas'}</span>
              <span class="mini-pill push">${foodLabels[s.foodTolerance] || '🥣 Comida'}</span>
              ${s.walkedToday ? '<span class="mini-pill">🚶‍♀️ Caminó hoy</span>' : ''}
              ${(s.painLocations || []).map((l) => `<span class="mini-pill muted">📍 ${escapeHtml(l)}</span>`).join('')}
              ${(s.tags || []).map((t) => `<span class="mini-pill push">${escapeHtml(t)}</span>`).join('')}
            </div>

            ${
              s.hasRedFlags
                ? `<div style="padding:8px 12px;border-radius:12px;background:var(--danger-100);color:var(--danger-700);font-weight:800;font-size:0.86rem;margin-bottom:6px;">⚠️ Alerta: ${escapeHtml(
                    s.redFlags.join(' · ')
                  )}</div>`
                : ''
            }
            ${
              s.notes
                ? `<p style="margin:6px 0 0;font-size:0.92rem;color:var(--ink-secondary);">📝 ${escapeHtml(s.notes)}</p>`
                : ''
            }
          </div>
        `;
      })
      .join('');

    list.querySelectorAll('[data-del-sym]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('¿Eliminar este registro de síntomas?')) return;
        try {
          await api(`/api/symptoms/${encodeURIComponent(btn.dataset.delSym)}`, { method: 'DELETE' });
          showToast('Registro eliminado.', 'default');
        } catch (err) {
          showToast(err.message, 'warning');
        }
      });
    });
  }

  // --- Lista de Dispositivos Registrados (Familia) ---
  function renderDeviceList() {
    const grid = document.getElementById('deviceListGrid');
    const urlEl = document.getElementById('shareUrlCode');
    if (urlEl) urlEl.textContent = location.origin;
    if (!grid) return;

    const ringLabels = {
      classic: '📞 Timbre clásico',
      garden: '🔔 Campanillas cálidas',
      urgent: '🚨 Alerta clara',
    };

    grid.innerHTML = state.devices
      .map((d) => {
        const isCurrent = d.id === state.currentDeviceId;
        return `
          <div class="device-card ${isCurrent ? 'is-current' : ''}">
            <div class="device-card-head">
              <div class="choice-avatar">${escapeHtml(d.avatar || '📱')}</div>
              <div style="flex:1;">
                <div style="font-weight:800;font-size:1.05rem;">${escapeHtml(d.name)}</div>
                <div style="font-size:0.84rem;color:var(--ink-secondary);font-weight:600;">
                  ${d.role === 'mama' ? '🌷 Perfil de Mamá' : '💛 Cuidador · ' + escapeHtml(d.relation || 'Familia')}
                </div>
              </div>
            </div>

            <div class="chip-wrap">
              ${isCurrent ? '<span class="mini-pill">📱 Este celular</span>' : ''}
              ${
                d.online
                  ? '<span class="mini-pill">● En línea ahora</span>'
                  : '<span class="mini-pill muted">○ Desconectado</span>'
              }
              ${d.hasPush ? '<span class="mini-pill push">🔔 Push activo</span>' : ''}
              <span class="mini-pill muted">${ringLabels[d.ringtone] || '📞 Clásico'}</span>
              ${d.phone ? `<span class="mini-pill muted">☎️ ${escapeHtml(d.phone)}</span>` : ''}
            </div>

            <div class="device-card-actions">
              ${
                !isCurrent
                  ? `<button type="button" class="btn-relief btn-sage btn-sm" data-use-device="${escapeHtml(d.id)}">Usar en este cel</button>`
                  : ''
              }
              <button type="button" class="btn-relief btn-cream btn-sm" data-test-device="${escapeHtml(d.id)}">🔔 Timbrar</button>
              <button type="button" class="btn-relief btn-cream btn-sm" data-edit-device="${escapeHtml(d.id)}">✏️</button>
              ${
                state.devices.length > 2
                  ? `<button type="button" class="btn-relief btn-cream btn-sm" data-del-device="${escapeHtml(d.id)}">🗑️</button>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');

    grid.querySelectorAll('[data-use-device]').forEach((btn) => {
      btn.addEventListener('click', () => selectCurrentDevice(btn.dataset.useDevice));
    });

    grid.querySelectorAll('[data-test-device]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const targetId = btn.dataset.testDevice;
        const target = state.devices.find((d) => d.id === targetId);
        try {
          await api('/api/alerts', {
            method: 'POST',
            body: JSON.stringify({
              fromDeviceId: state.currentDeviceId,
              fromName: state.settings.momName || 'Mamá',
              targetDeviceIds: [targetId],
              reason: '🔔 Prueba de timbre y vibración',
              urgency: 'normal',
              isTest: true,
            }),
          });
          showToast(`🔔 Timbre de prueba enviado a ${target?.name || 'dispositivo'}`, 'success');
        } catch (err) {
          showToast(err.message, 'warning');
        }
      });
    });

    grid.querySelectorAll('[data-edit-device]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dev = state.devices.find((d) => d.id === btn.dataset.editDevice);
        if (dev) openDeviceModal(dev);
      });
    });

    grid.querySelectorAll('[data-del-device]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const dev = state.devices.find((d) => d.id === btn.dataset.delDevice);
        if (!dev || !confirm(`¿Quitar el dispositivo "${dev.name}"?`)) return;
        try {
          await api(`/api/devices/${encodeURIComponent(dev.id)}`, { method: 'DELETE' });
          showToast('Dispositivo eliminado.', 'default');
        } catch (err) {
          showToast(err.message, 'warning');
        }
      });
    });
  }

  function selectCurrentDevice(deviceId) {
    state.currentDeviceId = deviceId;
    localStorage.setItem('jardin_device_id', deviceId);
    identifyWs();
    renderAll();
    const dev = getCurrentDevice();
    showToast(`📱 Ahora este celular está usando el perfil "${dev.name}"`, 'success');
  }

  function renderSettingsForm() {
    const s = state.settings;
    const momEl = document.getElementById('setMomName');
    const dateEl = document.getElementById('setSurgeryDate');
    const docNameEl = document.getElementById('setDoctorName');
    const docPhoneEl = document.getElementById('setDoctorPhone');
    const msgEl = document.getElementById('setWelcomeMsg');

    if (momEl && document.activeElement !== momEl) momEl.value = s.momName || '';
    if (dateEl && document.activeElement !== dateEl) dateEl.value = s.surgeryDate || todayStr();
    if (docNameEl && document.activeElement !== docNameEl) docNameEl.value = s.doctorName || '';
    if (docPhoneEl && document.activeElement !== docPhoneEl) docPhoneEl.value = s.doctorPhone || '';
    if (msgEl && document.activeElement !== msgEl) msgEl.value = s.welcomeMessage || '';
  }

  // --- Modales ---
  function openModal(title, htmlContent) {
    document.getElementById('modalTitle').textContent = title;
    document.getElementById('modalBody').innerHTML = htmlContent;
    document.getElementById('modalBackdrop').classList.add('open');
  }

  function closeModal() {
    document.getElementById('modalBackdrop').classList.remove('open');
  }

  function openSwitchDeviceModal() {
    const html = `
      <p style="margin-top:0;color:var(--ink-secondary);font-weight:600;">
        ¿De quién es este celular? Elige el perfil correspondiente para que los avisos y timbres lleguen al teléfono correcto:
      </p>
      <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:16px;">
        ${state.devices
          .map((d) => {
            const active = d.id === state.currentDeviceId;
            return `
              <button type="button" class="btn-relief ${active ? 'btn-sage' : 'btn-cream'} btn-block" style="justify-content:flex-start;" data-pick-dev="${escapeHtml(
              d.id
            )}">
                <span style="font-size:1.4rem;">${escapeHtml(d.avatar)}</span>
                <span style="text-align:left;flex:1;">
                  <div>${escapeHtml(d.name)}</div>
                  <div style="font-size:0.8rem;opacity:0.85;">${
                    d.role === 'mama' ? 'Mamá (botón principal de ayuda)' : 'Cuidador (recibe alertas tipo llamada)'
                  }</div>
                </span>
                ${active ? '<span>✓ Actual</span>' : ''}
              </button>
            `;
          })
          .join('')}
      </div>
      <button type="button" class="btn-relief btn-gold btn-block" id="btnModalNewDevice">＋ Registrar otro celular</button>
    `;
    openModal('📱 ¿Quién usa este celular?', html);

    document.querySelectorAll('[data-pick-dev]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectCurrentDevice(btn.dataset.pickDev);
        closeModal();
      });
    });
    document.getElementById('btnModalNewDevice')?.addEventListener('click', () => {
      openDeviceModal(null);
    });
  }

  function openDeviceModal(existing) {
    const isEdit = Boolean(existing);
    const avatars = ['🌷', '🌻', '🌿', '💛', '🦋', '🌼', '💐', '🏡'];
    const currentAvatar = existing?.avatar || '🌻';

    openModal(
      isEdit ? '✏️ Editar celular registrado' : '📱 Registrar nuevo celular',
      `
        <form id="deviceModalForm">
          <div class="field-group">
            <label class="field-label" for="devName">Nombre del dispositivo / persona</label>
            <input type="text" id="devName" class="input-warm" required value="${escapeHtml(
              existing?.name || ''
            )}" placeholder="Ej: Celular de Juan (Esposo)" />
          </div>
          <div class="form-grid-2">
            <div class="field-group">
              <label class="field-label" for="devRole">Rol</label>
              <select id="devRole" class="select-warm">
                <option value="caregiver" ${existing?.role !== 'mama' ? 'selected' : ''}>💛 Cuidador (recibe alertas)</option>
                <option value="mama" ${existing?.role === 'mama' ? 'selected' : ''}>🌷 Mamá (pide ayuda)</option>
              </select>
            </div>
            <div class="field-group">
              <label class="field-label" for="devRelation">Parentesco</label>
              <input type="text" id="devRelation" class="input-warm" value="${escapeHtml(
                existing?.relation || ''
              )}" placeholder="Ej: Hija, Esposo..." />
            </div>
          </div>
          <div class="form-grid-2">
            <div class="field-group">
              <label class="field-label" for="devPhone">Teléfono (respaldo llamada normal)</label>
              <input type="tel" id="devPhone" class="input-warm" value="${escapeHtml(
                existing?.phone || ''
              )}" placeholder="Ej: 5555-1234" />
            </div>
            <div class="field-group">
              <label class="field-label" for="devRingtone">Tono de llamada</label>
              <select id="devRingtone" class="select-warm">
                <option value="classic" ${existing?.ringtone === 'classic' ? 'selected' : ''}>📞 Timbre telefónico clásico</option>
                <option value="garden" ${existing?.ringtone === 'garden' ? 'selected' : ''}>🔔 Campanillas de jardín</option>
                <option value="urgent" ${existing?.ringtone === 'urgent' ? 'selected' : ''}>🚨 Alerta clara y fuerte</option>
              </select>
            </div>
          </div>
          <div class="field-group">
            <span class="field-label">Ícono floral</span>
            <div class="chip-wrap" id="avatarPicker">
              ${avatars
                .map(
                  (av) =>
                    `<button type="button" class="toggle-chip ${av === currentAvatar ? 'active' : ''}" data-av="${av}" style="font-size:1.3rem;">${av}</button>`
                )
                .join('')}
            </div>
          </div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:8px;">
            <button type="button" class="btn-relief btn-cream btn-sm" id="btnPreviewRingModal">🎵 Escuchar tono</button>
            <button type="submit" class="btn-relief btn-sage" style="flex:1;">💚 ${
              isEdit ? 'Guardar cambios' : 'Registrar celular'
            }</button>
          </div>
        </form>
      `
    );

    let chosenAvatar = currentAvatar;
    document.querySelectorAll('#avatarPicker [data-av]').forEach((b) => {
      b.addEventListener('click', () => {
        chosenAvatar = b.dataset.av;
        document.querySelectorAll('#avatarPicker [data-av]').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
      });
    });

    document.getElementById('btnPreviewRingModal')?.addEventListener('click', () => {
      const style = document.getElementById('devRingtone').value;
      window.CareAudio?.previewRingtone(style);
    });

    document.getElementById('deviceModalForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        name: document.getElementById('devName').value.trim(),
        role: document.getElementById('devRole').value,
        relation: document.getElementById('devRelation').value.trim(),
        phone: document.getElementById('devPhone').value.trim(),
        ringtone: document.getElementById('devRingtone').value,
        avatar: chosenAvatar,
      };
      try {
        if (isEdit) {
          await api(`/api/devices/${encodeURIComponent(existing.id)}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
          showToast('Dispositivo actualizado 💚', 'success');
        } else {
          const res = await api('/api/devices', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          showToast(`📱 "${res.device.name}" registrado con éxito`, 'success');
        }
        closeModal();
      } catch (err) {
        showToast(err.message, 'warning');
      }
    });
  }

  function openMedicationModal(existing) {
    const isEdit = Boolean(existing);
    const timesStr = (existing?.times || ['08:00', '20:00']).join(', ');
    openModal(
      isEdit ? '✏️ Editar medicamento' : '💊 Agregar medicamento',
      `
        <form id="medModalForm">
          <div class="field-group">
            <label class="field-label" for="medName">Nombre del medicamento</label>
            <input type="text" id="medName" class="input-warm" required value="${escapeHtml(
              existing?.name || ''
            )}" placeholder="Ej: Acetaminofén / Omeprazol" />
          </div>
          <div class="field-group">
            <label class="field-label" for="medDose">Dosis</label>
            <input type="text" id="medDose" class="input-warm" required value="${escapeHtml(
              existing?.dose || ''
            )}" placeholder="Ej: 1 tableta (500 mg)" />
          </div>
          <div class="field-group">
            <label class="field-label" for="medTimes">Horarios diarios (formato 24h separados por coma)</label>
            <input type="text" id="medTimes" class="input-warm" required value="${escapeHtml(
              timesStr
            )}" placeholder="Ej: 08:00, 16:00, 23:00" />
            <div class="chip-wrap" style="margin-top:4px;">
              <button type="button" class="toggle-chip" data-preset="08:00">Cada 24h (08:00)</button>
              <button type="button" class="toggle-chip" data-preset="08:00, 20:00">Cada 12h</button>
              <button type="button" class="toggle-chip" data-preset="08:00, 16:00, 23:59">Cada 8h</button>
              <button type="button" class="toggle-chip" data-preset="07:00, 13:00, 19:00, 01:00">Cada 6h</button>
            </div>
          </div>
          <div class="form-grid-2">
            <div class="field-group">
              <label class="field-label" for="medColor">Color visual para Mamá</label>
              <select id="medColor" class="select-warm">
                <option value="coral" ${existing?.color === 'coral' ? 'selected' : ''}>🌺 Coral</option>
                <option value="sage" ${existing?.color === 'sage' ? 'selected' : ''}>🌿 Verde salvia</option>
                <option value="lavender" ${existing?.color === 'lavender' ? 'selected' : ''}>💜 Lavanda</option>
                <option value="marigold" ${existing?.color === 'marigold' ? 'selected' : ''}>🌻 Dorado</option>
                <option value="peach" ${existing?.color === 'peach' ? 'selected' : ''}>🍑 Durazno</option>
              </select>
            </div>
            <div class="field-group">
              <label class="field-label" for="medIcon">Presentación</label>
              <select id="medIcon" class="select-warm">
                <option value="pill" ${existing?.icon === 'pill' ? 'selected' : ''}>💊 Tableta</option>
                <option value="capsule" ${existing?.icon === 'capsule' ? 'selected' : ''}>🧪 Cápsula</option>
                <option value="drops" ${existing?.icon === 'drops' ? 'selected' : ''}>💧 Gotas / Jarabe</option>
                <option value="sachet" ${existing?.icon === 'sachet' ? 'selected' : ''}>🫖 Sobre / Polvo</option>
              </select>
            </div>
          </div>
          <div class="field-group">
            <label class="field-label" for="medNotes">Indicaciones especiales</label>
            <textarea id="medNotes" rows="2" class="textarea-warm" placeholder="Ej: Tomar después de comer algo suave">${escapeHtml(
              existing?.notes || ''
            )}</textarea>
          </div>
          <button type="submit" class="btn-relief btn-sage btn-block">💚 ${
            isEdit ? 'Guardar medicamento' : 'Agregar a la agenda'
          }</button>
        </form>
      `
    );

    document.querySelectorAll('#medModalForm [data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById('medTimes').value = btn.dataset.preset;
      });
    });

    document.getElementById('medModalForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const rawTimes = document
        .getElementById('medTimes')
        .value.split(',')
        .map((t) => t.trim())
        .filter((t) => /^\d{1,2}:\d{2}$/.test(t))
        .map((t) => {
          const [h, m] = t.split(':');
          return `${h.padStart(2, '0')}:${m}`;
        });

      if (!rawTimes.length) {
        showToast('Escribe al menos un horario válido, ej: 08:00, 16:00', 'warning');
        return;
      }

      const payload = {
        name: document.getElementById('medName').value.trim(),
        dose: document.getElementById('medDose').value.trim(),
        times: rawTimes,
        color: document.getElementById('medColor').value,
        icon: document.getElementById('medIcon').value,
        notes: document.getElementById('medNotes').value.trim(),
      };

      try {
        if (isEdit) {
          await api(`/api/medications/${encodeURIComponent(existing.id)}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
          showToast('💊 Medicamento actualizado', 'success');
        } else {
          await api('/api/medications', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          showToast('💊 Medicamento agregado a los 3 celulares', 'success');
        }
        closeModal();
      } catch (err) {
        showToast(err.message, 'warning');
      }
    });
  }

  // --- Eventos UI ---
  function bindEvents() {
    // Tabs
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.getElementById('btnGoMeds')?.addEventListener('click', () => switchTab('medicinas'));
    document.getElementById('btnSwitchDevice')?.addEventListener('click', openSwitchDeviceModal);
    document.getElementById('btnCloseModal')?.addEventListener('click', closeModal);
    document.getElementById('modalBackdrop')?.addEventListener('click', (e) => {
      if (e.target.id === 'modalBackdrop') closeModal();
    });

    // Modo Guardia (Wake Lock + Audio listo)
    document.getElementById('btnGuardMode')?.addEventListener('click', async () => {
      window.CareAudio?.unlock();
      state.guardMode = !state.guardMode;
      const res = await window.CareAudio?.toggleWakeLock(state.guardMode);
      renderHeader();
      if (state.guardMode) {
        window.CareAudio?.playChimeConfirm();
        showToast(
          res?.active
            ? '🔔 Modo Guardia activado: pantalla y timbre listos para avisos de Mamá.'
            : '🔔 Modo Guardia activado: sonido listo para sonar al instante.',
          'success'
        );
      } else {
        showToast('Modo Guardia desactivado.', 'default');
      }
    });

    // Motivos rápidos de llamada
    document.querySelectorAll('#reasonGrid .reason-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('#reasonGrid .reason-chip').forEach((c) => c.classList.remove('selected'));
        chip.classList.add('selected');
        state.selectedReason = chip.dataset.reason;
        state.selectedUrgency = chip.dataset.urgent === 'true' ? 'urgent' : 'normal';
      });
    });

    // Botón Gigante de Enviar Aviso
    document.getElementById('btnSendCareCall')?.addEventListener('click', async () => {
      window.CareAudio?.unlock();
      window.CareAudio?.playChimeConfirm();
      const me = getCurrentDevice();
      const targetIds = state.selectedTargetId === 'ALL' ? ['ALL'] : [state.selectedTargetId];

      try {
        const res = await api('/api/alerts', {
          method: 'POST',
          body: JSON.stringify({
            fromDeviceId: me.id,
            fromName: state.settings.momName || me.name,
            targetDeviceIds: targetIds,
            reason: state.selectedReason,
            urgency: state.selectedUrgency,
          }),
        });
        state.activeOutgoingAlertId = res.alert.id;
        renderActiveCallPanel();
        if (res.missingPushNames && res.missingPushNames.length && res.pushSentCount === 0) {
          showToast(
            `🔔 Aviso enviado en vivo. Ojo: ${res.missingPushNames.join(', ')} aún no ha activado Push en la pestaña Familia.`,
            'warning',
            6500
          );
        } else {
          showToast('🔔 ¡Aviso enviado! Timbrando y enviando notificación al celular elegido.', 'success');
        }
      } catch (err) {
        showToast(err.message, 'warning');
      }
    });

    // Botón de Probar timbre aquí (demostración inmediata de llamada entrante)
    const triggerSelfTest = async () => {
      window.CareAudio?.unlock();
      try {
        await api('/api/alerts', {
          method: 'POST',
          body: JSON.stringify({
            fromDeviceId: 'dev-mama',
            fromName: state.settings.momName || 'Mamá',
            targetDeviceIds: [state.currentDeviceId],
            reason: state.selectedReason || '💧 ¿Me traes un poquito de agua o té?',
            urgency: state.selectedUrgency || 'normal',
            isTest: true,
          }),
        });
      } catch (err) {
        showToast(err.message, 'warning');
      }
    };

    document.getElementById('btnSimulateIncoming')?.addEventListener('click', triggerSelfTest);
    document.getElementById('btnTestRingCurrent')?.addEventListener('click', triggerSelfTest);

    // Controles del Overlay de Llamada Entrante
    document.getElementById('btnAckIncoming')?.addEventListener('click', () => {
      acknowledgeIncomingAlert('¡Ya voy en camino! 💚');
    });

    document.querySelectorAll('.quick-reply-btn').forEach((btn) => {
      btn.addEventListener('click', () => acknowledgeIncomingAlert(btn.dataset.reply));
    });

    document.getElementById('btnSilenceIncoming')?.addEventListener('click', () => {
      window.CareAudio?.stopRinging();
      showToast('🔇 Sonido silenciado (el aviso sigue abierto hasta responder).', 'default');
    });

    // Medicamentos modal
    document.getElementById('btnOpenAddMed')?.addEventListener('click', () => openMedicationModal(null));

    // Formulario de Síntomas
    const painSlider = document.getElementById('inputPainLevel');
    painSlider?.addEventListener('input', () => {
      const val = Number(painSlider.value);
      const [emoji, desc] = painDescriptors[val] || ['😌', ''];
      document.getElementById('painEmoji').textContent = emoji;
      document.getElementById('painScoreText').textContent = `Dolor: ${val} / 10`;
      document.getElementById('painDescText').textContent = desc;
      evaluateCurrentSymptomFormFlags();
    });

    const tempInput = document.getElementById('inputTemperature');
    document.getElementById('btnTempMinus')?.addEventListener('click', () => {
      const cur = parseFloat(tempInput.value || '36.6');
      tempInput.value = Math.max(34.0, cur - 0.1).toFixed(1);
      evaluateCurrentSymptomFormFlags();
    });
    document.getElementById('btnTempPlus')?.addEventListener('click', () => {
      const cur = parseFloat(tempInput.value || '36.6');
      tempInput.value = Math.min(42.0, cur + 0.1).toFixed(1);
      evaluateCurrentSymptomFormFlags();
    });
    tempInput?.addEventListener('input', evaluateCurrentSymptomFormFlags);
    document.getElementById('inputWoundStatus')?.addEventListener('change', evaluateCurrentSymptomFormFlags);

    document
      .querySelectorAll('#painLocationChips .toggle-chip, #symptomTagChips .toggle-chip, #chipWalkedToday, #chipPersistentVomiting, #chipJaundice')
      .forEach((chip) => {
        chip.addEventListener('click', () => {
          chip.classList.toggle('active');
          evaluateCurrentSymptomFormFlags();
        });
      });

    document.getElementById('btnNotifyFamilyFromSymptom')?.addEventListener('click', async () => {
      const me = getCurrentDevice();
      try {
        await api('/api/alerts', {
          method: 'POST',
          body: JSON.stringify({
            fromDeviceId: me.id,
            fromName: state.settings.momName || 'Mamá',
            targetDeviceIds: ['ALL'],
            reason: '⚠️ Señal de alerta en síntomas — revisar por favor',
            urgency: 'urgent',
          }),
        });
        showToast('🚨 Alerta urgente enviada a los cuidadores', 'warning');
      } catch (err) {
        showToast(err.message, 'warning');
      }
    });

    document.getElementById('symptomForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const me = getCurrentDevice();
      const painLocations = Array.from(
        document.querySelectorAll('#painLocationChips .toggle-chip.active')
      ).map((b) => b.dataset.loc);
      const tags = Array.from(document.querySelectorAll('#symptomTagChips .toggle-chip.active')).map(
        (b) => b.dataset.tag
      );

      const payload = {
        loggedByDeviceId: me.id,
        loggedByName: me.name,
        painLevel: Number(document.getElementById('inputPainLevel').value),
        painLocations,
        tags,
        temperature: parseFloat(document.getElementById('inputTemperature').value),
        woundStatus: document.getElementById('inputWoundStatus').value,
        foodTolerance: document.getElementById('inputFoodTolerance').value,
        walkedToday: document.getElementById('chipWalkedToday').classList.contains('active'),
        persistentVomiting: document.getElementById('chipPersistentVomiting').classList.contains('active'),
        jaundice: document.getElementById('chipJaundice').classList.contains('active'),
        notes: document.getElementById('inputSymptomNotes').value.trim(),
      };

      try {
        const res = await api('/api/symptoms', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        window.CareAudio?.playChimeSuccess();
        document.getElementById('inputSymptomNotes').value = '';
        document
          .querySelectorAll('#painLocationChips .toggle-chip, #symptomTagChips .toggle-chip, #chipPersistentVomiting, #chipJaundice')
          .forEach((c) => c.classList.remove('active'));
        evaluateCurrentSymptomFormFlags();

        if (res.entry.hasRedFlags) {
          showToast('⚠️ Registro guardado con señal de alerta médica. Se avisó a cuidadores.', 'warning', 6000);
        } else {
          showToast('💜 ¡Síntomas registrados! Toda la familia ya puede verlos.', 'success');
        }
      } catch (err) {
        showToast(err.message, 'warning');
      }
    });

    // Copiar resumen clínico para el doctor
    document.getElementById('btnCopyDoctorSummary')?.addEventListener('click', async () => {
      const mom = state.settings.momName || 'Mamá';
      const lines = [
        `🌷 Resumen de recuperación post-vesícula — ${mom}`,
        `Fecha de cirugía: ${state.settings.surgeryDate}`,
        '',
        '🩺 Últimos registros de síntomas:',
      ];
      if (!state.symptoms.length) {
        lines.push('  (Sin registros todavía)');
      } else {
        state.symptoms.slice(-8).reverse().forEach((s) => {
          const tempTxt = s.temperature !== null ? ` | Temp: ${s.temperature.toFixed(1)}°C` : '';
          const tagsTxt = s.tags?.length ? ` | ${s.tags.join(', ')}` : '';
          const notesTxt = s.notes ? ` | Nota: ${s.notes}` : '';
          lines.push(
            `• ${formatShortDateTime(s.createdAt)}: Dolor ${s.painLevel}/10${tempTxt} | Heridas: ${
              s.woundStatus
            } | Comida: ${s.foodTolerance}${tagsTxt}${notesTxt}`
          );
        });
      }
      lines.push('', '💊 Medicamentos activos:');
      state.medications.forEach((m) => {
        lines.push(`• ${m.name} (${m.dose}) — Horarios: ${m.times.join(', ')}`);
      });

      const summary = lines.join('\n');
      try {
        await navigator.clipboard.writeText(summary);
        showToast('📋 Resumen copiado al portapapeles (listo para pegar en WhatsApp del doctor).', 'success');
      } catch (_) {
        openModal('📋 Resumen para el cirujano', `<textarea rows="12" class="textarea-warm" readonly>${escapeHtml(summary)}</textarea>`);
      }
    });

    // Familia / Dispositivos / Push / Configuración
    document.getElementById('btnOpenAddDevice')?.addEventListener('click', () => openDeviceModal(null));
    document.getElementById('btnEnablePush')?.addEventListener('click', enablePushForCurrentDevice);

    document.getElementById('btnCopyShareUrl')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(location.origin);
        showToast('🔗 Enlace copiado. Ábrelo en Chrome de los otros celulares Android.', 'success');
      } catch (_) {
        showToast(location.origin, 'default');
      }
    });

    document.getElementById('settingsForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({
            momName: document.getElementById('setMomName').value.trim() || 'Mamá',
            surgeryDate: document.getElementById('setSurgeryDate').value,
            doctorName: document.getElementById('setDoctorName').value.trim(),
            doctorPhone: document.getElementById('setDoctorPhone').value.trim(),
            welcomeMessage: document.getElementById('setWelcomeMsg').value.trim(),
          }),
        });
        showToast('🌷 Datos actualizados para toda la familia', 'success');
      } catch (err) {
        showToast(err.message, 'warning');
      }
    });
  }

  // --- Inicialización ---
  async function init() {
    bindEvents();
    await initPwaAndPush();
    try {
      const initial = await api(
        `/api/state?deviceId=${encodeURIComponent(state.currentDeviceId)}`
      );
      if (initial.realtimeMode === 'poll') {
        state.wsConnected = true;
      }
      applyServerState(initial);
    } catch (err) {
      showToast('Conectando con el servidor...', 'warning');
    }
    startRealtimeSync();

    // Si vino desde una notificación Push con ?alert=ID
    const params = new URLSearchParams(location.search);
    const alertId = params.get('alert');
    if (alertId) {
      const found = state.alerts.find((a) => a.id === alertId && a.status === 'ringing');
      if (found) openIncomingCallOverlay(found);
    }
  }

  init();
})();
