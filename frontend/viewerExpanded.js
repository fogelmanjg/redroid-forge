// "expanded viewer" viewer -- milestones 3+4 of the web viewer (docs/ROADMAP.md, Phase 11),
// merged into one deliverable since input only makes sense once a
// live video session exists to point it at. Real scrcpy video (H.264, WebCodecs VideoDecoder) +
// audio (Opus, WebCodecs AudioDecoder) + pointer/keyboard input, full-screen -- the streaming-
// quality experience the live preview (viewer.js, screencap-based) explicitly does not try to be.
//
// Unlike Viewer (viewer.js), which tracks one session per instance (several live previews can be on
// at once), this is a single full-screen overlay -- opening a second instance's expanded viewer closes
// whichever one was already open, same as any other full-screen modal on this page. No
// localStorage persistence either: this is always an explicit, one-shot "open" action (the
// plan's own "acción explícita, independiente del toggle de la live preview"), never something that
// should come back on its own after a reload.
const ViewerExpanded = (() => {
  let state = null; // { instanceId, ws, overlay, canvas, ctx, videoDec, audioDecoder,
  // audioCtx, nextAudioStartTime, activePointerId, textInput }

  // Android keycodes (frameworks/base/core/java/android/view/KeyEvent.java) this bar needs --
  // not re-deriving them from anywhere else, they are fixed OS constants.
  const KEYCODE = { BACK: 4, HOME: 3, APP_SWITCH: 187, VOLUME_UP: 24, VOLUME_DOWN: 25 };

  const TAG_VIDEO = 0x01;
  const TAG_AUDIO = 0x02;

  function wsUrl(instanceId) {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}/api/instances/${encodeURIComponent(instanceId)}/viewer/full`;
  }

  // The H.264 decode state machine (configure, config-packet buffering, keyframe replay, and the
  // #82 hardware->software fallback) lives in videoDecoderManager.js, DOM-free and unit-tested. The
  // only DOM it needs is drawing a decoded frame to the canvas, handed in here as onFrame; the
  // manager closes the frame afterwards. Created lazily on the first video packet so it has the
  // session's canvas.
  function ensureVideoDecoder(st) {
    if (st.videoDec) return st.videoDec;
    st.videoDec = VideoDecoderManager.createVideoDecoderManager({
      onFrame: (frame) => {
        if (st.canvas.width !== frame.displayWidth || st.canvas.height !== frame.displayHeight) {
          st.canvas.width = frame.displayWidth;
          st.canvas.height = frame.displayHeight;
        }
        st.ctx.drawImage(frame, 0, 0);
      },
    });
    return st.videoDec;
  }

  function handleVideoPacket(st, flags, pts, payload) {
    const isKeyFrame = !!(flags & 0x01);
    const isConfig = !!(flags & 0x02);
    ensureVideoDecoder(st).handlePacket(isKeyFrame, isConfig, pts, payload);
  }

  function configureAudioDecoder(st) {
    st.audioDecoderConfiguring = true;
    const config = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };
    AudioDecoder.isConfigSupported(config).then((support) => {
      if (!support.supported) { console.warn('ViewerExpanded: Opus decode not supported by this browser, audio disabled.'); return; }
      st.audioDecoder = new AudioDecoder({
        output: (audioData) => playAudioData(st, audioData),
        error: (e) => console.error('ViewerExpanded audio decode error:', e),
      });
      st.audioDecoder.configure(config);
      st.audioDecoderReady = true;
      for (const pkt of st.pendingAudioPackets) decodeAudioChunk(st, pkt.pts, pkt.payload);
      st.pendingAudioPackets = [];
    }).catch((e) => console.warn('ViewerExpanded: AudioDecoder.isConfigSupported failed', e));
  }

  function decodeAudioChunk(st, pts, payload) {
    try {
      st.audioDecoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: pts, data: payload }));
    } catch (e) { console.error('ViewerExpanded: audio decode() threw', e); }
  }

  function handleAudioPacket(st, pts, payload) {
    // isConfigSupported() is async -- audioDecoderConfiguring (set synchronously, before any
    // other packet can be seen) is what stops the next packet (they arrive every ~20ms, faster
    // than that promise resolves) from kicking off a second, redundant configure in parallel.
    if (!st.audioDecoder && !st.audioDecoderConfiguring) configureAudioDecoder(st);
    if (st.audioDecoderReady) decodeAudioChunk(st, pts, payload);
    else st.pendingAudioPackets.push({ pts, payload });
  }

  // Sequential scheduling against the AudioContext's own clock -- no resampler, no shared clock
  // with the video PTS: the plan's own ~100ms sync tolerance explicitly allows this, the simplest
  // approach that does not glitch/overlap between consecutive Opus frames.
  function playAudioData(st, audioData) {
    try {
      const buffer = st.audioCtx.createBuffer(audioData.numberOfChannels, audioData.numberOfFrames, audioData.sampleRate);
      for (let ch = 0; ch < audioData.numberOfChannels; ch++) {
        const dest = buffer.getChannelData(ch);
        audioData.copyTo(dest, { planeIndex: ch, format: 'f32-planar' });
      }
      const source = st.audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(st.audioCtx.destination);
      const startAt = Math.max(st.nextAudioStartTime, st.audioCtx.currentTime);
      source.start(startAt);
      st.nextAudioStartTime = startAt + buffer.duration;
    } finally {
      audioData.close();
    }
  }

  function handleMessage(st, data) {
    const buf = new Uint8Array(data);
    if (buf.length < 10) return;
    const tag = buf[0];
    const flags = buf[1];
    const dv = new DataView(buf.buffer, buf.byteOffset + 2, 8);
    const pts = Number(dv.getBigUint64(0));
    const payload = buf.subarray(10);
    if (tag === TAG_VIDEO) handleVideoPacket(st, flags, pts, payload);
    else if (tag === TAG_AUDIO) handleAudioPacket(st, pts, payload);
  }

  function sendControl(st, msg) {
    if (st.ws.readyState !== WebSocket.OPEN) return;
    try { st.ws.send(JSON.stringify(msg)); } catch (e) { /* best effort, same as viewer.js's setSize */ }
  }

  function tapKey(st, keycode) {
    sendControl(st, { type: 'key', action: 'down', keycode });
    sendControl(st, { type: 'key', action: 'up', keycode });
  }

  function canvasPointToDevice(st, clientX, clientY) {
    const rect = st.canvas.getBoundingClientRect();
    const x = Math.round((clientX - rect.left) / rect.width * st.canvas.width);
    const y = Math.round((clientY - rect.top) / rect.height * st.canvas.height);
    return { x, y, screenWidth: st.canvas.width, screenHeight: st.canvas.height };
  }

  // --- #45: full keyboard and mouse control, and multi-touch ---

  // Android keycodes (KeyEvent.java) for the keys that have no text of their own, by
  // KeyboardEvent.code (the physical key).
  const KEY_BY_CODE = {
    Enter: 66, NumpadEnter: 160, Backspace: 67, Delete: 112, Tab: 61, Space: 62, Escape: 111,
    ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
    Home: 122, End: 123, PageUp: 92, PageDown: 93, Insert: 124,
    ShiftLeft: 59, ShiftRight: 60, ControlLeft: 113, ControlRight: 114, AltLeft: 57, AltRight: 58,
    MetaLeft: 117, MetaRight: 118, CapsLock: 115,
    F1: 131, F2: 132, F3: 133, F4: 134, F5: 135, F6: 136, F7: 137, F8: 138, F9: 139, F10: 140, F11: 141, F12: 142,
    Minus: 69, Equal: 70, BracketLeft: 71, BracketRight: 72, Backslash: 73, Semicolon: 74, Quote: 75,
    Slash: 76, Comma: 55, Period: 56, Backquote: 68,
  };
  // Letters and digits go as key events (games read keys, not text), from the key the layout
  // produced (e.key), so an AZERTY "a" is an "a".
  function keycodeForChar(ch) {
    const c = ch.toLowerCase();
    if (c >= 'a' && c <= 'z') return 29 + (c.charCodeAt(0) - 97);
    if (c >= '0' && c <= '9') return 7 + (c.charCodeAt(0) - 48);
    return null;
  }
  function metastate(e) {
    let m = 0;
    if (e.shiftKey) m |= 0x1 | 0x40;
    if (e.altKey) m |= 0x2 | 0x10;
    if (e.ctrlKey) m |= 0x1000 | 0x2000;
    if (e.metaKey) m |= 0x10000 | 0x20000;
    if (e.getModifierState && e.getModifierState('CapsLock')) m |= 0x100000;
    return m;
  }

  function attachInput(st) {
    st.canvas.style.touchAction = 'none'; // no browser-native scroll/zoom/pinch stealing the gesture
    st.fingers = new Map(); // touch pointerId -> finger index 0..9 (multi-touch)
    st.keysDown = new Map(); // KeyboardEvent.code -> Android keycode sent down (to send its up)

    const point = (e) => canvasPointToDevice(st, e.clientX, e.clientY);
    const freeFinger = () => { for (let i = 0; i < 10; i++) if (![...st.fingers.values()].includes(i)) return i; return null; };

    st.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    st.canvas.addEventListener('pointerdown', (e) => {
      if (document.activeElement !== st.textInput) st.overlay.focus({ preventScroll: true });
      if (e.pointerType === 'touch') {
        // Every finger is its own pointer: taps, swipes, pinch and rotate gestures.
        const finger = freeFinger();
        if (finger === null) return;
        st.fingers.set(e.pointerId, finger);
        st.canvas.setPointerCapture(e.pointerId);
        sendControl(st, { type: 'touch', action: 'down', pointerId: finger, ...point(e) });
        return;
      }
      // Mouse and pen: the left button is a finger (as in scrcpy); right = Back, middle = Home.
      if (e.button === 2) { e.preventDefault(); tapKey(st, KEYCODE.BACK); return; }
      if (e.button === 1) { e.preventDefault(); tapKey(st, KEYCODE.HOME); return; }
      if (e.button !== 0 || st.activePointerId !== null) return;
      st.activePointerId = e.pointerId;
      st.canvas.setPointerCapture(e.pointerId);
      sendControl(st, { type: 'touch', action: 'down', ...point(e) });
    });
    st.canvas.addEventListener('pointermove', (e) => {
      if (st.fingers.has(e.pointerId)) {
        sendControl(st, { type: 'touch', action: 'move', pointerId: st.fingers.get(e.pointerId), ...point(e) });
      } else if (e.pointerId === st.activePointerId) {
        sendControl(st, { type: 'touch', action: 'move', ...point(e) });
      }
    });
    const end = (e) => {
      if (st.fingers.has(e.pointerId)) {
        sendControl(st, { type: 'touch', action: 'up', pointerId: st.fingers.get(e.pointerId), ...point(e) });
        st.fingers.delete(e.pointerId);
      } else if (e.pointerId === st.activePointerId) {
        sendControl(st, { type: 'touch', action: 'up', ...point(e) });
        st.activePointerId = null;
      }
    };
    st.canvas.addEventListener('pointerup', end);
    st.canvas.addEventListener('pointercancel', end);

    // Mouse wheel / touchpad scroll. Browsers report pixels (about 100 per notch) or lines; Android
    // takes notches, with vscroll > 0 meaning up -- the opposite sign of the browser's deltaY.
    st.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 3 : (e.deltaMode === 2 ? 0.1 : 100);
      const clamp = (v) => Math.max(-16, Math.min(16, v));
      const vscroll = clamp(-e.deltaY / unit);
      const hscroll = clamp(e.deltaX / unit);
      if (vscroll || hscroll) sendControl(st, { type: 'scroll', ...point(e), vscroll, hscroll });
    }, { passive: false });

    // Physical keyboard, while the viewer has the focus. Keys without text (Enter, Backspace,
    // arrows, F-keys...), letters and digits, and anything with Ctrl/Alt/Meta go as key events
    // (with their modifiers); any other character (accents, symbols) as text. Escape closes the viewer.
    const onKeyDown = (e) => {
      if (e.key === 'Escape') { close(); return; }
      if (e.isComposing || e.keyCode === 229) return; // an IME / soft keyboard is composing
      const fromTextInput = e.target === st.textInput;
      const mod = e.ctrlKey || e.altKey || e.metaKey;
      // Ctrl+V / Cmd+V: let the browser fire 'paste' (below), which carries the clipboard text.
      if (mod && (e.key === 'v' || e.key === 'V')) return;
      let keycode = KEY_BY_CODE[e.code] ?? null;
      if (e.key.length === 1 && e.code !== 'Space') {
        const kc = keycodeForChar(e.key);
        if (kc !== null) keycode = kc;
        else if (!mod) {
          // A character with no key of its own here: text (the soft keyboard's input handler sends
          // its own text, so not from there).
          if (!fromTextInput) { e.preventDefault(); sendControl(st, { type: 'text', text: e.key }); }
          return;
        }
      }
      if (keycode === null) return;
      if (fromTextInput && !mod && e.key.length === 1) return; // typed in the text box: its 'input' sends it
      e.preventDefault();
      st.keysDown.set(e.code, keycode);
      sendControl(st, { type: 'key', action: 'down', keycode, metastate: metastate(e), repeat: e.repeat ? 1 : 0 });
    };
    const onKeyUp = (e) => {
      const keycode = st.keysDown.get(e.code);
      if (keycode === undefined) return;
      st.keysDown.delete(e.code);
      e.preventDefault();
      sendControl(st, { type: 'key', action: 'up', keycode, metastate: metastate(e) });
    };
    st.overlay.addEventListener('keydown', onKeyDown);
    st.overlay.addEventListener('keyup', onKeyUp);
    // Keys still held when the window loses focus: released, or Android would see them stuck.
    st.onBlur = () => {
      for (const keycode of st.keysDown.values()) sendControl(st, { type: 'key', action: 'up', keycode });
      st.keysDown.clear();
    };
    window.addEventListener('blur', st.onBlur);

    // Ctrl+V: the browser's clipboard, pasted on the device.
    st.overlay.addEventListener('paste', (e) => {
      const text = e.clipboardData && e.clipboardData.getData('text');
      if (text) { e.preventDefault(); sendControl(st, { type: 'paste', text }); }
    });

    // Soft keyboard (phones, tablets): committed text from the hidden input.
    st.textInput.addEventListener('input', () => {
      if (st.textInput.value) { sendControl(st, { type: 'text', text: st.textInput.value }); st.textInput.value = ''; }
    });
  }

  function setNavbarRight(overlay, btn, right) {
    overlay.classList.toggle('navbar-right', right);
    btn.textContent = right ? '⤓' : '⇥'; // the arrow points to where the bar would go next
  }

  function buildOverlay(instanceId) {
    const overlay = document.createElement('div');
    overlay.className = 'viewer-expanded-overlay';
    overlay.tabIndex = -1;

    const canvas = document.createElement('canvas');
    canvas.className = 'viewer-expanded-canvas';
    overlay.appendChild(canvas);

    const textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.className = 'viewer-expanded-text-input';
    textInput.setAttribute('autocomplete', 'off');
    textInput.setAttribute('autocapitalize', 'off');
    overlay.appendChild(textInput);

    const bar = document.createElement('div');
    bar.className = 'viewer-expanded-navbar';
    const addBtn = (label, title, onClick) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'viewer-expanded-navbtn';
      btn.textContent = label;
      btn.title = title;
      btn.addEventListener('click', onClick);
      bar.appendChild(btn);
      return btn;
    };
    const st = { instanceId, overlay, canvas, ctx: canvas.getContext('2d'), textInput };
    addBtn('◀', I18n.t('instances.viewer.expandedBack'), () => tapKey(st, KEYCODE.BACK));
    addBtn('○', I18n.t('instances.viewer.expandedHome'), () => tapKey(st, KEYCODE.HOME));
    addBtn('□', I18n.t('instances.viewer.expandedRecents'), () => tapKey(st, KEYCODE.APP_SWITCH));
    addBtn('−', I18n.t('instances.viewer.expandedVolumeDown'), () => tapKey(st, KEYCODE.VOLUME_DOWN));
    addBtn('+', I18n.t('instances.viewer.expandedVolumeUp'), () => tapKey(st, KEYCODE.VOLUME_UP));
    // 1.0.0-beta.2: rotate the device (portrait <-> landscape) -- scrcpy's own ROTATE_DEVICE
    // control message; the video restarts at the swapped size (see handleVideoPacket).
    addBtn('⟳', I18n.t('instances.viewer.expandedRotate'), () => sendControl(st, { type: 'rotate' }));
    const kbdBtn = addBtn('⌨', I18n.t('instances.viewer.expandedKeyboard'), () => st.textInput.focus());
    const kbdHint = document.createElement('div');
    kbdHint.className = 'viewer-expanded-kbd-hint';
    kbdHint.textContent = I18n.t('instances.viewer.expandedKeyboardHint');
    kbdBtn.appendChild(kbdHint);
    addBtn('⛶', I18n.t('instances.viewer.expandedFullscreen'), () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else overlay.requestFullscreen().catch(() => {});
    });
    // 1.0.0-beta.2: move this bar between the bottom (default) and the right edge -- in portrait
    // a bottom bar eats into the already-narrow picture. Remembered per browser (a per-viewer
    // convenience; private windows/blocked storage just fall back to the bottom).
    const sideBtn = addBtn('⇥', I18n.t('instances.viewer.expandedBarSide'), () => {
      const right = !overlay.classList.contains('navbar-right');
      setNavbarRight(overlay, sideBtn, right);
      try { localStorage.setItem('viewerExpandedNavbar', right ? 'right' : 'bottom'); } catch (e) { /* no storage */ }
    });
    let savedSide = null;
    try { savedSide = localStorage.getItem('viewerExpandedNavbar'); } catch (e) { /* no storage */ }
    setNavbarRight(overlay, sideBtn, savedSide === 'right');
    addBtn('✕', I18n.t('instances.viewer.expandedClose'), () => close());
    overlay.appendChild(bar);

    document.body.appendChild(overlay);
    return st;
  }

  // A browser without WebCodecs (Firefox for Android, as of 12/2026) cannot decode the video at all:
  // say so instead of a black screen, and do not start a scrcpy session for nothing. Not supported
  // on purpose -- scrcpy (📲) covers those devices.
  function openUnsupported(instanceId) {
    const overlay = document.createElement('div');
    overlay.className = 'viewer-expanded-overlay';
    overlay.tabIndex = -1;
    const msg = document.createElement('p');
    msg.className = 'viewer-expanded-unsupported';
    msg.textContent = I18n.t('instances.viewer.expandedUnsupported');
    overlay.appendChild(msg);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'viewer-expanded-navbtn';
    btn.textContent = '✕';
    btn.title = I18n.t('instances.viewer.expandedClose');
    btn.addEventListener('click', () => close());
    overlay.appendChild(btn);
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    document.body.appendChild(overlay);
    state = { instanceId, overlay };
    overlay.focus();
  }

  function open(instanceId) {
    if (state) close();
    if (typeof window.VideoDecoder !== 'function') { openUnsupported(instanceId); return; }

    const st = buildOverlay(instanceId);
    st.videoDec = null;
    st.audioDecoder = null;
    st.audioDecoderReady = false;
    st.audioDecoderConfiguring = false;
    st.pendingAudioPackets = [];
    st.activePointerId = null;
    // Created synchronously inside this click handler's call stack -- satisfies autoplay
    // policies (no separate user gesture needed to unlock it later). Found live (15/11/2026,
    // real test: video worked, audio was silent with no error): creating it inside the gesture
    // is not enough on its own -- some browsers still hand it back in 'suspended' state, and it
    // only starts producing sound after an explicit resume(). Call it unconditionally; resuming
    // an already-running context is a harmless no-op.
    st.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    st.audioCtx.resume().catch((e) => console.warn('ViewerExpanded: audioCtx.resume() failed', e));
    st.nextAudioStartTime = 0;

    const ws = new WebSocket(wsUrl(instanceId));
    ws.binaryType = 'arraybuffer';
    st.ws = ws;
    ws.addEventListener('message', (ev) => handleMessage(st, ev.data));
    ws.addEventListener('close', () => { if (state === st) close(); });
    ws.addEventListener('error', () => {}); // 'close' always follows, same as viewer.js

    attachInput(st);
    state = st;
    st.overlay.focus();
  }

  function close() {
    if (!state) return;
    const st = state;
    state = null;
    if (st.onBlur) { st.onBlur(); window.removeEventListener('blur', st.onBlur); } // no key left held down
    try { st.ws?.close(); } catch (e) { /* already closing/closed */ }
    try { st.videoDec?.close(); } catch (e) { /* already closed/errored */ }
    try { st.audioDecoder?.close(); } catch (e) { /* already closed/errored */ }
    try { st.audioCtx?.close(); } catch (e) { /* best effort */ }
    if (document.fullscreenElement === st.overlay) document.exitFullscreen().catch(() => {});
    st.overlay.remove();
  }

  function isOpen(instanceId) { return !!state && state.instanceId === instanceId; }

  return { open, close, isOpen };
})();
