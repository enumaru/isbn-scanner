/**
 * ISBN Book Scanner — Frontend Application (版元ドットコム起点 / Android PWA + GAS)
 */

const STORAGE_KEYS = {
  SETTINGS: 'isbn_scanner_settings_v1',
  HISTORY: 'isbn_scanner_history_v1',
  MODE: 'isbn_scanner_mode_v1',
  SOUND: 'isbn_scanner_sound_v1'
};

const ZOOM_PRESETS = [1.0, 1.5, 2.0];

const state = {
  mode: localStorage.getItem(STORAGE_KEYS.MODE) || 'confirm', // 'confirm' | 'continuous'
  soundEnabled: localStorage.getItem(STORAGE_KEYS.SOUND) !== 'false',
  settings: loadSettings(),
  history: loadHistory(),
  stream: null,
  videoTrack: null,
  detector: null,
  scanTimer: null,
  scanningPaused: false,
  torchOn: false,
  zoomIndex: 0,
  supportedZoom: null,
  candidateIsbn: '',
  candidateCount: 0,
  lastContinuousIsbn: '',
  lastContinuousAt: 0,
  currentBook: null,
  isSaving: false
};

/* ============================================================================
 * DOM References
 * ============================================================================ */
const el = {
  statusPill: document.getElementById('status-pill'),
  statusText: document.getElementById('status-text'),
  btnSound: document.getElementById('btn-sound'),
  btnSettings: document.getElementById('btn-settings'),
  modeConfirm: document.getElementById('mode-confirm'),
  modeContinuous: document.getElementById('mode-continuous'),
  video: document.getElementById('camera-video'),
  placeholder: document.getElementById('camera-placeholder'),
  btnStartCamera: document.getElementById('btn-start-camera'),
  scanOverlay: document.getElementById('scan-overlay'),
  scanHint: document.getElementById('scan-hint'),
  camControls: document.getElementById('camera-controls'),
  btnTorch: document.getElementById('btn-torch'),
  btnZoom: document.getElementById('btn-zoom'),
  btnStopCamera: document.getElementById('btn-stop-camera'),
  manualForm: document.getElementById('manual-form'),
  manualIsbn: document.getElementById('manual-isbn'),
  loadingCard: document.getElementById('lookup-loading'),
  loadingMessage: document.getElementById('loading-message'),
  bookCard: document.getElementById('book-card'),
  sourceBadge: document.getElementById('book-source-badge'),
  hanmotoLink: document.getElementById('book-hanmoto-link'),
  isbnDisplay: document.getElementById('book-isbn-display'),
  coverImg: document.getElementById('book-cover-img'),
  coverEmpty: document.getElementById('book-cover-empty'),
  fieldTitle: document.getElementById('field-title'),
  fieldAuthor: document.getElementById('field-author'),
  fieldPublisher: document.getElementById('field-publisher'),
  fieldPubdate: document.getElementById('field-pubdate'),
  fieldIsbn: document.getElementById('field-isbn'),
  duplicateAlert: document.getElementById('duplicate-alert'),
  duplicateMessage: document.getElementById('duplicate-message'),
  btnSaveMissing: document.getElementById('btn-save-missing'),
  btnForceSave: document.getElementById('btn-force-save'),
  btnCancelBook: document.getElementById('btn-cancel-book'),
  btnSaveBook: document.getElementById('btn-save-book'),
  historyList: document.getElementById('history-list'),
  historyEmpty: document.getElementById('history-empty'),
  btnClearHistory: document.getElementById('btn-clear-history'),
  settingsModal: document.getElementById('settings-modal'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  settingGasUrl: document.getElementById('setting-gas-url'),
  settingSecret: document.getElementById('setting-secret'),
  settingSaveSheet: document.getElementById('setting-save-sheet'),
  settingSaveNotion: document.getElementById('setting-save-notion'),
  settingIncludeCover: document.getElementById('setting-include-cover'),
  btnTestGas: document.getElementById('btn-test-gas'),
  testResult: document.getElementById('test-result'),
  btnGenerateQr: document.getElementById('btn-generate-qr'),
  qrContainer: document.getElementById('qr-container'),
  btnSaveSettings: document.getElementById('btn-save-settings'),
  toast: document.getElementById('toast')
};

/* ============================================================================
 * Initialization
 * ============================================================================ */
init();

function init() {
  importSetupFromUrlHash();
  registerServiceWorker();
  renderModeUI();
  renderSoundUI();
  renderHistory();
  updateStatusPill();
  bindEvents();

  const sharedIsbn = consumeIncomingShareParams();
  if (sharedIsbn) {
    onIsbnDetected(sharedIsbn, true);
  } else if (state.settings.gasUrl) {
    verifyGasConnectionSilent();
  }
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        gasUrl: (parsed.gasUrl || '').trim(),
        secret: (parsed.secret || '').trim(),
        saveToSheet: parsed.saveToSheet !== false,
        saveToNotion: parsed.saveToNotion !== false,
        includeCover: parsed.includeCover === true
      };
    }
  } catch (_) {}
  return {
    gasUrl: '',
    secret: '',
    saveToSheet: true,
    saveToNotion: true,
    includeCover: false
  };
}

function saveSettingsToStorage() {
  localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(state.settings));
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.HISTORY);
    return raw ? JSON.parse(raw) : [];
  } catch (_) {
    return [];
  }
}

function saveHistoryToStorage() {
  localStorage.setItem(STORAGE_KEYS.HISTORY, JSON.stringify(state.history.slice(0, 30)));
}

/**
 * URLハッシュ `#setup=...` から設定をインポートし、即座にアドレスバーから消去する
 */
function importSetupFromUrlHash() {
  if (!location.hash || !location.hash.includes('setup=')) return;
  try {
    const params = new URLSearchParams(location.hash.slice(1));
    const encoded = params.get('setup');
    if (!encoded) return;
    const jsonStr = decodeURIComponent(escape(atob(encoded)));
    const imported = JSON.parse(jsonStr);
    if (imported && typeof imported.gasUrl === 'string') {
      state.settings = {
        gasUrl: imported.gasUrl.trim(),
        secret: (imported.secret || '').trim(),
        saveToSheet: imported.saveToSheet !== false,
        saveToNotion: imported.saveToNotion !== false,
        includeCover: imported.includeCover === true
      };
      saveSettingsToStorage();
      history.replaceState(null, '', location.pathname + location.search);
      setTimeout(() => showToast('✅ スマホ連携設定を取り込みました！'), 250);
    }
  } catch (_) {}
}

/**
 * Android Chromeの「共有（Share）」メニューから版元ドットコムページ等が渡された場合にISBNを抽出
 */
function consumeIncomingShareParams() {
  if (!location.search) return '';
  try {
    const params = new URLSearchParams(location.search);
    const combined = [
      params.get('isbn') || '',
      params.get('url') || '',
      params.get('text') || '',
      params.get('title') || ''
    ].join(' ');
    const isbn13 = extractOrNormalizeIsbn13(combined);
    if (isbn13 || params.has('url') || params.has('text') || params.has('isbn')) {
      history.replaceState(null, '', location.pathname + location.hash);
    }
    return isbn13;
  } catch (_) {
    return '';
  }
}

/* ============================================================================
 * Event Bindings
 * ============================================================================ */
function bindEvents() {
  el.modeConfirm.addEventListener('click', () => setMode('confirm'));
  el.modeContinuous.addEventListener('click', () => setMode('continuous'));

  el.btnSound.addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    localStorage.setItem(STORAGE_KEYS.SOUND, String(state.soundEnabled));
    renderSoundUI();
    showToast(state.soundEnabled ? '🔊 読み取り音をONにしました' : '🔇 読み取り音をOFFにしました');
  });

  el.btnSettings.addEventListener('click', openSettingsModal);
  el.statusPill.addEventListener('click', openSettingsModal);
  el.btnCloseSettings.addEventListener('click', closeSettingsModal);
  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) closeSettingsModal();
  });

  el.btnSaveSettings.addEventListener('click', handleSaveSettings);
  el.btnTestGas.addEventListener('click', handleTestGasConnection);
  el.btnGenerateQr.addEventListener('click', handleGenerateSetupQr);

  el.btnStartCamera.addEventListener('click', startCamera);
  el.btnStopCamera.addEventListener('click', stopCamera);
  el.btnTorch.addEventListener('click', toggleTorch);
  el.btnZoom.addEventListener('click', cycleZoom);

  el.manualForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = el.manualIsbn.value.trim();
    const isbn13 = extractOrNormalizeIsbn13(raw);
    if (!isbn13) {
      showToast('⚠️ 有効なISBN（10桁/13桁）または版元ドットコムの書籍URLを入力してください');
      return;
    }
    el.manualIsbn.value = '';
    el.manualIsbn.blur();
    await onIsbnDetected(isbn13, true);
  });

  el.coverImg.addEventListener('error', () => {
    el.coverImg.classList.add('hidden');
    el.coverEmpty.classList.remove('hidden');
  });

  el.btnCancelBook.addEventListener('click', () => {
    hideBookCard();
    resumeScanning();
  });

  el.btnSaveBook.addEventListener('click', () => submitCurrentBook({ force: false, forceBoth: false }));
  el.btnSaveMissing.addEventListener('click', () => submitCurrentBook({ force: true, forceBoth: false }));
  el.btnForceSave.addEventListener('click', () => submitCurrentBook({ force: true, forceBoth: true }));

  el.btnClearHistory.addEventListener('click', () => {
    state.history = [];
    saveHistoryToStorage();
    renderHistory();
    showToast('履歴をクリアしました');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.stream) {
      stopCamera();
    }
  });
}

function setMode(mode) {
  state.mode = mode;
  localStorage.setItem(STORAGE_KEYS.MODE, mode);
  renderModeUI();
  if (mode === 'continuous') {
    hideBookCard();
    resumeScanning();
    showToast('⚡ 連続自動保存モード（版元ドットコム自動取得）');
  } else {
    showToast('📋 確認して保存モードに切り替えました');
  }
}

function renderModeUI() {
  el.modeConfirm.classList.toggle('active', state.mode === 'confirm');
  el.modeContinuous.classList.toggle('active', state.mode === 'continuous');
}

function renderSoundUI() {
  el.btnSound.textContent = state.soundEnabled ? '🔊' : '🔇';
}

/* ============================================================================
 * Barcode Detector & Camera Control
 * ============================================================================ */
async function ensureBarcodeDetector() {
  if (state.detector) return state.detector;

  if ('BarcodeDetector' in window) {
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (formats.includes('ean_13')) {
        state.detector = new window.BarcodeDetector({ formats: ['ean_13'] });
        return state.detector;
      }
    } catch (_) {}
  }

  const mod = await import('https://fastly.jsdelivr.net/npm/barcode-detector@3/dist/es/ponyfill.min.js');
  state.detector = new mod.BarcodeDetector({ formats: ['ean_13'] });
  return state.detector;
}

async function startCamera() {
  try {
    el.btnStartCamera.disabled = true;
    el.btnStartCamera.textContent = 'カメラ準備中...';

    await ensureBarcodeDetector();

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      }
    });

    state.stream = stream;
    el.video.srcObject = stream;
    await el.video.play();

    const [track] = stream.getVideoTracks();
    state.videoTrack = track;
    setupTrackCapabilities(track);

    el.placeholder.classList.add('hidden');
    el.scanOverlay.classList.remove('hidden');
    el.camControls.classList.remove('hidden');

    state.scanningPaused = false;
    state.candidateIsbn = '';
    state.candidateCount = 0;
    startScanLoop();
  } catch (_) {
    showToast('⚠️ カメラを起動できませんでした。ブラウザのカメラ権限を確認してください。');
  } finally {
    el.btnStartCamera.disabled = false;
    el.btnStartCamera.textContent = 'カメラを起動する';
  }
}

function setupTrackCapabilities(track) {
  if (!track || typeof track.getCapabilities !== 'function') return;
  const caps = track.getCapabilities();

  if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
    track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  }

  if (caps.torch) {
    el.btnTorch.classList.remove('hidden');
    state.torchOn = false;
    el.btnTorch.classList.remove('active');
  } else {
    el.btnTorch.classList.add('hidden');
  }

  if (caps.zoom && caps.zoom.max > 1.2) {
    state.supportedZoom = { min: caps.zoom.min || 1, max: caps.zoom.max };
    state.zoomIndex = 0;
    el.btnZoom.textContent = '🔍 1.0x';
    el.btnZoom.classList.remove('hidden');
  } else {
    state.supportedZoom = null;
    el.btnZoom.classList.add('hidden');
  }
}

async function toggleTorch() {
  if (!state.videoTrack) return;
  try {
    state.torchOn = !state.torchOn;
    await state.videoTrack.applyConstraints({ advanced: [{ torch: state.torchOn }] });
    el.btnTorch.classList.toggle('active', state.torchOn);
  } catch (_) {
    state.torchOn = false;
    showToast('この端末のカメラではライト制御がサポートされていません');
  }
}

async function cycleZoom() {
  if (!state.videoTrack || !state.supportedZoom) return;
  state.zoomIndex = (state.zoomIndex + 1) % ZOOM_PRESETS.length;
  const target = Math.min(
    Math.max(ZOOM_PRESETS[state.zoomIndex], state.supportedZoom.min),
    state.supportedZoom.max
  );
  try {
    await state.videoTrack.applyConstraints({ advanced: [{ zoom: target }] });
    el.btnZoom.textContent = `🔍 ${target.toFixed(1)}x`;
  } catch (_) {}
}

function stopCamera() {
  if (state.scanTimer) {
    clearInterval(state.scanTimer);
    state.scanTimer = null;
  }
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
    state.videoTrack = null;
  }
  el.video.srcObject = null;
  el.scanOverlay.classList.add('hidden');
  el.camControls.classList.add('hidden');
  el.placeholder.classList.remove('hidden');
}

function resumeScanning() {
  state.scanningPaused = false;
  state.candidateIsbn = '';
  state.candidateCount = 0;
  setScanHint('978から始まる上段バーコードを枠内に合わせてください', false);
}

function startScanLoop() {
  if (state.scanTimer) clearInterval(state.scanTimer);

  let busy = false;
  state.scanTimer = setInterval(async () => {
    if (busy || state.scanningPaused || !state.detector || el.video.readyState < 2) {
      return;
    }
    busy = true;
    try {
      const codes = await state.detector.detect(el.video);
      if (codes && codes.length > 0) {
        processDetectedBarcodes(codes);
      }
    } catch (_) {
    } finally {
      busy = false;
    }
  }, 85);
}

function processDetectedBarcodes(codes) {
  let matchedIsbn = '';
  let sawPriceBarcode = false;

  for (const item of codes) {
    const raw = String(item.rawValue || '').trim();
    if ((raw.startsWith('978') || raw.startsWith('979')) && isValidIsbn13(raw)) {
      matchedIsbn = raw;
      break;
    }
    if (raw.startsWith('192') || raw.startsWith('191')) {
      sawPriceBarcode = true;
    }
  }

  if (!matchedIsbn) {
    if (sawPriceBarcode) {
      setScanHint('💡 下段（192...）ではなく、すぐ上の「978...」バーコードを映してください', true);
    }
    return;
  }

  if (state.candidateIsbn === matchedIsbn) {
    state.candidateCount += 1;
  } else {
    state.candidateIsbn = matchedIsbn;
    state.candidateCount = 1;
    return;
  }

  if (state.candidateCount < 2) return;

  state.candidateIsbn = '';
  state.candidateCount = 0;

  if (state.mode === 'continuous') {
    const now = Date.now();
    if (matchedIsbn === state.lastContinuousIsbn && now - state.lastContinuousAt < 4500) {
      return;
    }
    state.lastContinuousIsbn = matchedIsbn;
    state.lastContinuousAt = now;
  }

  onIsbnDetected(matchedIsbn, false);
}

let hintResetTimer = null;
function setScanHint(message, warn) {
  el.scanHint.textContent = message;
  el.scanHint.classList.toggle('hint-warn', !!warn);
  if (warn) {
    clearTimeout(hintResetTimer);
    hintResetTimer = setTimeout(() => {
      el.scanHint.textContent = '978から始まる上段バーコードを枠内に合わせてください';
      el.scanHint.classList.remove('hint-warn');
    }, 1800);
  }
}

/* ============================================================================
 * 版元ドットコム起点：書誌取得・重複照会・保存フロー (GAS経由)
 * ============================================================================ */
async function onIsbnDetected(isbn13, isManual) {
  if (!isManual) {
    notifyFeedback();
  }

  if (state.mode === 'confirm' || isManual) {
    state.scanningPaused = true;
  }

  // GAS未設定時は版元ドットコムへの直リンク付きカードを表示しつつ設定を案内
  if (!state.settings.gasUrl) {
    const bareBook = {
      isbn: isbn13,
      title: '',
      author: '',
      publisher: '',
      pubdate: '',
      cover: '',
      hanmotoUrl: `https://www.hanmoto.com/bd/isbn/${isbn13}`,
      source: 'GAS未設定'
    };
    state.currentBook = bareBook;
    populateBookCard(bareBook, null);
    openSettingsModal();
    showToast('⚠️ 版元ドットコムから自動取得するにはGAS URLを設定してください');
    return;
  }

  // 連続自動保存モード（GASへ1往復で「版元ドットコム取得 ➔ 重複判定 ➔ 両DB保存」まで完結）
  if (state.mode === 'continuous' && !isManual) {
    showLoading(`ISBN ${isbn13} を版元ドットコムから取得＆自動保存中...`);
    try {
      await saveBookToBackend({ isbn: isbn13 }, { force: false, forceBoth: false, fromContinuous: true });
    } finally {
      hideLoading();
    }
    return;
  }

  // 確認モード（GAS経由で版元ドットコムから情報取得 ＋ 同時に既存登録の重複照会も実行）
  showLoading(`版元ドットコムから ISBN ${isbn13} の情報を取得中...`);
  try {
    const res = await callGasPost({
      action: 'lookup',
      isbn: isbn13,
      saveToSheet: state.settings.saveToSheet,
      saveToNotion: state.settings.saveToNotion,
      secret: state.settings.secret
    });

    hideLoading();
    if (!res || !res.ok) {
      showToast(`❌ 取得エラー: ${res?.error || 'GAS応答エラー'}`);
      resumeScanning();
      return;
    }

    const book = res.book || {
      isbn: isbn13,
      title: '',
      author: '',
      publisher: '',
      pubdate: '',
      cover: '',
      hanmotoUrl: `https://www.hanmoto.com/bd/isbn/${isbn13}`,
      source: '版元ドットコム（未掲載）'
    };
    state.currentBook = book;
    populateBookCard(book, res.duplicateInfo || null);

    if (!res.found) {
      showToast('ℹ️ 版元ドットコムに該当ページが見つかりませんでした（手入力で保存可能です）');
    }
  } catch (_) {
    hideLoading();
    showToast('❌ GASへの通信に失敗しました。設定画面で接続テストを確認してください。');
    resumeScanning();
  }
}

function populateBookCard(book, duplicateInfo) {
  el.sourceBadge.textContent = book.source || '版元ドットコム';
  el.hanmotoLink.href = book.hanmotoUrl || `https://www.hanmoto.com/bd/isbn/${book.isbn}`;
  el.isbnDisplay.textContent = book.isbn;
  el.fieldTitle.value = book.title || '';
  el.fieldAuthor.value = book.author || '';
  el.fieldPublisher.value = book.publisher || '';
  el.fieldPubdate.value = book.pubdate || '';
  el.fieldIsbn.value = book.isbn;

  if (book.cover) {
    el.coverImg.src = book.cover;
    el.coverImg.classList.remove('hidden');
    el.coverEmpty.classList.add('hidden');
  } else {
    el.coverImg.classList.add('hidden');
    el.coverEmpty.classList.remove('hidden');
  }

  renderDuplicateBanner(duplicateInfo);

  el.bookCard.classList.remove('hidden');
  el.bookCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderDuplicateBanner(dupInfo) {
  if (!dupInfo || !dupInfo.isDuplicate) {
    el.duplicateAlert.classList.add('hidden');
    el.btnSaveMissing.classList.add('hidden');
    el.btnSaveBook.classList.remove('hidden');
    return;
  }

  const where = Array.isArray(dupInfo.duplicates) ? dupInfo.duplicates.join(' / ') : '登録済み';
  el.duplicateMessage.textContent = `⚠️ すでに登録されています：${where}`;

  if (Array.isArray(dupInfo.missingTargets) && dupInfo.missingTargets.length > 0) {
    const label = dupInfo.missingTargets.includes('notion') ? 'Notion DBのみ追加する' : 'シートのみ追加する';
    el.btnSaveMissing.textContent = label;
    el.btnSaveMissing.classList.remove('hidden');
  } else {
    el.btnSaveMissing.classList.add('hidden');
  }

  el.duplicateAlert.classList.remove('hidden');
}

function hideBookCard() {
  el.bookCard.classList.add('hidden');
  el.duplicateAlert.classList.add('hidden');
}

async function submitCurrentBook({ force, forceBoth }) {
  if (state.isSaving) return;
  if (!state.settings.gasUrl) {
    openSettingsModal();
    showToast('⚠️ 保存するにはGAS WebアプリURLを設定してください');
    return;
  }

  const editedBook = {
    isbn: el.fieldIsbn.value.trim(),
    title: el.fieldTitle.value.trim() || '（タイトル不明）',
    author: el.fieldAuthor.value.trim(),
    publisher: el.fieldPublisher.value.trim(),
    pubdate: el.fieldPubdate.value.trim(),
    cover: state.currentBook?.cover || ''
  };

  state.isSaving = true;
  el.btnSaveBook.disabled = true;
  el.btnSaveBook.textContent = '保存中...';

  try {
    await saveBookToBackend(editedBook, { force, forceBoth, fromContinuous: false });
  } finally {
    state.isSaving = false;
    el.btnSaveBook.disabled = false;
    el.btnSaveBook.textContent = '💾 保存する';
  }
}

async function saveBookToBackend(book, { force, forceBoth, fromContinuous }) {
  try {
    const res = await callGasPost({
      action: 'save',
      secret: state.settings.secret,
      saveToSheet: state.settings.saveToSheet,
      saveToNotion: state.settings.saveToNotion,
      includeCover: state.settings.includeCover,
      force: !!force,
      forceBoth: !!forceBoth,
      book
    });

    const resolvedBook = res.book || book;

    if (res.status === 'duplicate') {
      addHistoryItem(resolvedBook, 'dup', res.message || '登録済み', res.notionUrl);
      if (fromContinuous) {
        showToast(`⚠️ 登録済みスキップ: ${resolvedBook.title || resolvedBook.isbn}`);
      } else {
        renderDuplicateBanner({
          isDuplicate: true,
          duplicates: res.duplicates || [],
          missingTargets: res.missingTargets || []
        });
      }
      return;
    }

    if (res.status === 'saved') {
      const savedParts = [];
      if (res.results?.sheet?.saved) savedParts.push(`シート(${res.results.sheet.row}行目)`);
      if (res.results?.notion?.saved) savedParts.push('Notion');

      const partialWarn = res.results?.notion?.error
        ? `（※Notion注意: ${res.results.notion.error}）`
        : res.results?.sheet?.error
          ? `（※シート注意: ${res.results.sheet.error}）`
          : '';

      addHistoryItem(
        resolvedBook,
        partialWarn ? 'dup' : 'ok',
        savedParts.join(' + ') || '保存完了',
        res.results?.notion?.pageUrl || null
      );

      showToast(`✅ 保存完了（${resolvedBook.title || resolvedBook.isbn}）${partialWarn}`);
      hideBookCard();
      resumeScanning();
      return;
    }

    addHistoryItem(resolvedBook, 'err', res.error || '保存エラー', null);
    showToast(`❌ エラー: ${res.error || '保存に失敗しました'}`);
  } catch (_) {
    addHistoryItem(book, 'err', '通信エラー', null);
    showToast('❌ GASへの通信に失敗しました。URLまたはデプロイ設定を確認してください。');
  }
}

async function callGasPost(payload) {
  const res = await fetch(state.settings.gasUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8'
    },
    body: JSON.stringify(payload),
    redirect: 'follow'
  });
  const text = await res.text();
  return JSON.parse(text);
}

/* ============================================================================
 * Settings & Connection Test & QR Generator
 * ============================================================================ */
function openSettingsModal() {
  el.settingGasUrl.value = state.settings.gasUrl;
  el.settingSecret.value = state.settings.secret;
  el.settingSaveSheet.checked = state.settings.saveToSheet;
  el.settingSaveNotion.checked = state.settings.saveToNotion;
  el.settingIncludeCover.checked = state.settings.includeCover;
  el.testResult.classList.add('hidden');
  el.qrContainer.classList.add('hidden');
  el.settingsModal.classList.remove('hidden');
}

function closeSettingsModal() {
  el.settingsModal.classList.add('hidden');
}

function readFormIntoSettings() {
  state.settings = {
    gasUrl: el.settingGasUrl.value.trim(),
    secret: el.settingSecret.value.trim(),
    saveToSheet: el.settingSaveSheet.checked,
    saveToNotion: el.settingSaveNotion.checked,
    includeCover: el.settingIncludeCover.checked
  };
  saveSettingsToStorage();
}

function handleSaveSettings() {
  readFormIntoSettings();
  closeSettingsModal();
  updateStatusPill();
  if (state.settings.gasUrl) {
    verifyGasConnectionSilent();
  }
  showToast('設定を保存しました');
}

async function handleTestGasConnection() {
  readFormIntoSettings();
  if (!state.settings.gasUrl) {
    showTestResult('⚠️ GAS WebアプリURLを入力してください。');
    return;
  }
  el.btnTestGas.disabled = true;
  el.btnTestGas.textContent = '確認中...';
  try {
    const res = await callGasPost({
      action: 'ping',
      secret: state.settings.secret
    });
    if (!res.ok) {
      showTestResult(`❌ エラー: ${res.error || '応答エラー'}`);
      updateStatusPill('error', '連携エラー');
      return;
    }
    const st = res.status || {};
    const lines = [
      `✅ GAS接続成功（取得元: 版元ドットコム）`,
      `・スプレッドシート: ${st.sheetConnected ? `OK（${st.sheetName}）` : '未検出'}`,
      `・Notion DB設定: ${st.notionConfigured ? 'OK（設定済み）' : '未設定（GASのスクリプトプロパティを確認）'}`
    ];
    showTestResult(lines.join('\n'));
    updateStatusPill('ok', st.notionConfigured ? '版元ドットコム ➔ Notion＋シート' : '版元ドットコム ➔ シート');
  } catch (_) {
    showTestResult('❌ 接続失敗：GASのデプロイ設定で「アクセスできるユーザー：全員」になっているか確認してください。');
    updateStatusPill('error', 'GAS接続失敗');
  } finally {
    el.btnTestGas.disabled = false;
    el.btnTestGas.textContent = '🔌 接続テストを実行';
  }
}

async function verifyGasConnectionSilent() {
  try {
    const res = await callGasPost({
      action: 'ping',
      secret: state.settings.secret
    });
    if (res && res.ok) {
      const st = res.status || {};
      updateStatusPill('ok', st.notionConfigured ? '版元ドットコム ➔ Notion＋シート' : '版元ドットコム ➔ シート');
    } else {
      updateStatusPill('error', '認証エラー');
    }
  } catch (_) {
    updateStatusPill('error', 'GAS未応答');
  }
}

function updateStatusPill(stateType, customText) {
  el.statusPill.classList.remove('status-ok', 'status-error', 'status-unconfigured');
  if (!state.settings.gasUrl) {
    el.statusPill.classList.add('status-unconfigured');
    el.statusText.textContent = 'GAS未設定（タップして設定）';
    return;
  }
  if (stateType === 'ok') {
    el.statusPill.classList.add('status-ok');
    el.statusText.textContent = customText || '連携OK';
  } else if (stateType === 'error') {
    el.statusPill.classList.add('status-error');
    el.statusText.textContent = customText || '接続エラー';
  } else {
    el.statusText.textContent = 'GAS接続確認中...';
  }
}

function showTestResult(msg) {
  el.testResult.textContent = msg;
  el.testResult.classList.remove('hidden');
}

function handleGenerateSetupQr() {
  readFormIntoSettings();
  if (!state.settings.gasUrl) {
    showToast('⚠️ 先にGAS WebアプリURLを入力してください');
    return;
  }
  if (typeof window.qrcode !== 'function') {
    showToast('QRライブラリを読み込み中です。もう一度お試しください');
    return;
  }
  const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(state.settings))));
  const baseUrl = location.origin + location.pathname;
  const setupUrl = `${baseUrl}#setup=${encoded}`;

  const qr = window.qrcode(0, 'M');
  qr.addData(setupUrl);
  qr.make();
  el.qrContainer.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2 });
  el.qrContainer.classList.remove('hidden');
}

/* ============================================================================
 * History & Feedback Utilities
 * ============================================================================ */
function addHistoryItem(book, statusType, badgeLabel, notionUrl) {
  state.history.unshift({
    isbn: book.isbn,
    title: book.title || book.isbn,
    author: book.author || '',
    publisher: book.publisher || '',
    statusType,
    badgeLabel,
    notionUrl: notionUrl || null,
    hanmotoUrl: `https://www.hanmoto.com/bd/isbn/${book.isbn}`,
    at: new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  });
  state.history = state.history.slice(0, 30);
  saveHistoryToStorage();
  renderHistory();
}

function renderHistory() {
  el.historyList.innerHTML = '';
  if (state.history.length === 0) {
    el.historyEmpty.classList.remove('hidden');
    return;
  }
  el.historyEmpty.classList.add('hidden');

  for (const item of state.history) {
    const li = document.createElement('li');
    li.className = 'history-item';

    const infoDiv = document.createElement('div');
    infoDiv.className = 'history-info';

    const titleEl = document.createElement('a');
    titleEl.className = 'history-book-title';
    titleEl.href = item.hanmotoUrl || `https://www.hanmoto.com/bd/isbn/${item.isbn}`;
    titleEl.target = '_blank';
    titleEl.rel = 'noopener noreferrer';
    titleEl.style.color = 'inherit';
    titleEl.style.textDecoration = 'none';
    titleEl.textContent = item.title;

    const metaEl = document.createElement('div');
    metaEl.className = 'history-book-meta';
    metaEl.textContent = [item.author, item.publisher, item.isbn, item.at].filter(Boolean).join(' / ');

    infoDiv.appendChild(titleEl);
    infoDiv.appendChild(metaEl);

    const tagsDiv = document.createElement('div');
    tagsDiv.className = 'history-tags';

    const badgeClass = item.statusType === 'ok' ? 'tag-ok' : item.statusType === 'dup' ? 'tag-dup' : 'tag-err';
    if (item.notionUrl) {
      const link = document.createElement('a');
      link.className = `tag ${badgeClass}`;
      link.href = item.notionUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = `${item.badgeLabel} ↗`;
      tagsDiv.appendChild(link);
    } else {
      const span = document.createElement('span');
      span.className = `tag ${badgeClass}`;
      span.textContent = item.badgeLabel;
      tagsDiv.appendChild(span);
    }

    li.appendChild(infoDiv);
    li.appendChild(tagsDiv);
    el.historyList.appendChild(li);
  }
}

function notifyFeedback() {
  if (navigator.vibrate) {
    navigator.vibrate(70);
  }
  if (!state.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1046.5, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.11);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
    osc.onended = () => ctx.close().catch(() => {});
  } catch (_) {}
}

function showLoading(msg) {
  el.loadingMessage.textContent = msg;
  el.loadingCard.classList.remove('hidden');
}

function hideLoading() {
  el.loadingCard.classList.add('hidden');
}

let toastTimer = null;
function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.add('hidden');
  }, 3200);
}

/* ============================================================================
 * ISBN & Hanmoto URL Normalization Helpers
 * ============================================================================ */
export function extractOrNormalizeIsbn13(rawInput) {
  if (!rawInput) return '';
  const text = String(rawInput).trim();

  // 版元ドットコムURL (https://www.hanmoto.com/bd/isbn/978...) から抽出
  const urlMatch = text.match(/hanmoto\.com\/bd\/isbn\/([0-9Xx\-]+)/i);
  if (urlMatch && urlMatch[1]) {
    const fromUrl = normalizeToIsbn13(urlMatch[1]);
    if (fromUrl) return fromUrl;
  }

  // 共有テキスト内のISBN-13を抽出
  const m13 = text.match(/97[89][0-9\-]{10,14}/);
  if (m13) {
    const norm13 = normalizeToIsbn13(m13[0]);
    if (norm13) return norm13;
  }

  return normalizeToIsbn13(text);
}

export function normalizeToIsbn13(raw) {
  if (!raw) return '';
  const s = String(raw)
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[ｘＸ]/g, 'X')
    .replace(/[^0-9Xx]/g, '')
    .toUpperCase();

  if (s.length === 13 && (s.startsWith('978') || s.startsWith('979'))) {
    return isValidIsbn13(s) ? s : '';
  }
  if (s.length === 10 && isValidIsbn10(s)) {
    const body12 = '978' + s.slice(0, 9);
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      sum += Number(body12[i]) * (i % 2 === 0 ? 1 : 3);
    }
    const cd = (10 - (sum % 10)) % 10;
    return body12 + String(cd);
  }
  return '';
}

export function isValidIsbn13(s) {
  if (!/^\d{13}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(s[i]) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(s[12]);
}

export function isValidIsbn10(s) {
  if (!/^\d{9}[\dX]$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += Number(s[i]) * (10 - i);
  }
  sum += s[9] === 'X' ? 10 : Number(s[9]);
  return sum % 11 === 0;
}
