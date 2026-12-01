/**
 * CareAudio — Sintetizador de timbres tipo llamada, campanillas suaves y vibración Android
 * No depende de archivos MP3 externos para funcionar al instante y offline.
 */
(function () {
  let ctx = null;
  let ringTimer = null;
  let isRinging = false;
  let activeNodes = [];
  let wakeLock = null;

  function ensureContext() {
    if (!ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        ctx = new AudioCtx();
      }
    }
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function unlock() {
    const c = ensureContext();
    if (!c) return false;
    try {
      const osc = c.createOscillator();
      const gain = c.createGain();
      gain.gain.value = 0.0001;
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start();
      osc.stop(c.currentTime + 0.02);
      return true;
    } catch (_) {
      return false;
    }
  }

  function playTone(freq, startOffset, duration, type = 'sine', volume = 0.28) {
    const c = ensureContext();
    if (!c) return;
    const now = c.currentTime + startOffset;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(volume, now + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + duration);

    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(now);
    osc.stop(now + duration + 0.03);
    activeNodes.push(osc);
    osc.onended = () => {
      activeNodes = activeNodes.filter((n) => n !== osc);
    };
  }

  function playRingBurst(style = 'classic', urgent = false) {
    const c = ensureContext();
    if (!c) return;

    const effectiveStyle = urgent ? 'urgent' : style;

    if (effectiveStyle === 'classic') {
      // Timbre telefónico clásico doble (ring-ring)
      const bursts = [0, 0.48];
      bursts.forEach((offset) => {
        const now = c.currentTime + offset;
        const osc1 = c.createOscillator();
        const osc2 = c.createOscillator();
        const lfo = c.createOscillator();
        const lfoGain = c.createGain();
        const master = c.createGain();

        osc1.type = 'sine';
        osc2.type = 'triangle';
        osc1.frequency.setValueAtTime(523.25, now); // C5
        osc2.frequency.setValueAtTime(659.25, now); // E5

        lfo.frequency.setValueAtTime(18, now);
        lfoGain.gain.setValueAtTime(0.14, now);
        lfo.connect(lfoGain);
        lfoGain.connect(master.gain);

        master.gain.setValueAtTime(0.28, now);
        master.gain.exponentialRampToValueAtTime(0.001, now + 0.38);

        osc1.connect(master);
        osc2.connect(master);
        master.connect(c.destination);

        osc1.start(now);
        osc2.start(now);
        lfo.start(now);
        osc1.stop(now + 0.4);
        osc2.stop(now + 0.4);
        lfo.stop(now + 0.4);
        [osc1, osc2, lfo].forEach((node) => {
          activeNodes.push(node);
          node.onended = () => {
            activeNodes = activeNodes.filter((n) => n !== node);
          };
        });
      });
    } else if (effectiveStyle === 'garden') {
      // Campanillas cálidas melódicas de jardín (C5 - E5 - G5 - C6 - G5)
      const notes = [
        [523.25, 0.0, 0.35],
        [659.25, 0.16, 0.35],
        [783.99, 0.32, 0.4],
        [1046.5, 0.5, 0.55],
        [783.99, 0.82, 0.45],
      ];
      notes.forEach(([f, off, dur]) => {
        playTone(f, off, dur, 'triangle', 0.28);
        playTone(f * 2, off, dur * 0.6, 'sine', 0.07);
      });
    } else {
      // Alerta urgente clara y penetrante
      const notes = [
        [783.99, 0.0, 0.22],
        [987.77, 0.18, 0.22],
        [1174.66, 0.36, 0.32],
        [783.99, 0.72, 0.22],
        [987.77, 0.9, 0.22],
        [1174.66, 1.08, 0.36],
      ];
      notes.forEach(([f, off, dur]) => {
        playTone(f, off, dur, 'triangle', 0.34);
        playTone(f * 1.5, off, dur * 0.7, 'sine', 0.11);
      });
    }
  }

  function vibratePattern(urgent = false) {
    if (!('vibrate' in navigator)) return;
    try {
      navigator.vibrate(
        urgent
          ? [650, 180, 650, 180, 800, 200]
          : [500, 220, 500, 220, 650]
      );
    } catch (_) {}
  }

  function startRinging(style = 'classic', urgent = false) {
    stopRinging();
    isRinging = true;
    playRingBurst(style, urgent);
    vibratePattern(urgent);

    const intervalMs = urgent ? 1900 : 2400;
    ringTimer = setInterval(() => {
      if (!isRinging) return;
      playRingBurst(style, urgent);
      vibratePattern(urgent);
    }, intervalMs);
  }

  function stopRinging() {
    isRinging = false;
    if (ringTimer) {
      clearInterval(ringTimer);
      ringTimer = null;
    }
    activeNodes.forEach((n) => {
      try { n.stop(); } catch (_) {}
    });
    activeNodes = [];
    if ('vibrate' in navigator) {
      try { navigator.vibrate(0); } catch (_) {}
    }
  }

  function playChimeConfirm() {
    playTone(587.33, 0, 0.22, 'triangle', 0.2);
    playTone(880.0, 0.12, 0.35, 'sine', 0.22);
    if ('vibrate' in navigator) {
      try { navigator.vibrate([80, 40, 80]); } catch (_) {}
    }
  }

  function playChimeSuccess() {
    const notes = [
      [523.25, 0.0, 0.25],
      [659.25, 0.12, 0.28],
      [783.99, 0.24, 0.35],
      [1046.5, 0.38, 0.5],
    ];
    notes.forEach(([f, off, dur]) => playTone(f, off, dur, 'triangle', 0.22));
    if ('vibrate' in navigator) {
      try { navigator.vibrate([120, 60, 180]); } catch (_) {}
    }
  }

  function playMedReminder() {
    const notes = [
      [659.25, 0.0, 0.3],
      [783.99, 0.2, 0.3],
      [659.25, 0.42, 0.4],
    ];
    notes.forEach(([f, off, dur]) => playTone(f, off, dur, 'sine', 0.24));
    if ('vibrate' in navigator) {
      try { navigator.vibrate([220, 120, 220]); } catch (_) {}
    }
  }

  function previewRingtone(style = 'classic') {
    unlock();
    playRingBurst(style, style === 'urgent');
    vibratePattern(style === 'urgent');
  }

  async function toggleWakeLock(enable) {
    if (!('wakeLock' in navigator)) return { supported: false, active: false };
    try {
      if (enable) {
        if (wakeLock && !wakeLock.released) {
          return { supported: true, active: true };
        }
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => {
          wakeLock = null;
          window.dispatchEvent(new CustomEvent('care-wakelock-released'));
        });
        return { supported: true, active: true };
      } else if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
      return { supported: true, active: false };
    } catch (_) {
      return { supported: true, active: false };
    }
  }

  window.CareAudio = {
    unlock,
    startRinging,
    stopRinging,
    playChimeConfirm,
    playChimeSuccess,
    playMedReminder,
    previewRingtone,
    toggleWakeLock,
    isRinging: () => isRinging,
  };
})();
