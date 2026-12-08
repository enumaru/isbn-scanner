/**
 * ISBN Book Scanner & Kindle-to-Notion Importer — Frontend Application
 */

const STORAGE_KEYS = {
  SETTINGS: 'isbn_scanner_settings_v1',
  HISTORY: 'isbn_scanner_history_v1',
  MODE: 'isbn_scanner_mode_v1',
  SOUND: 'isbn_scanner_sound_v1'
};

const ZOOM_PRESETS = [1.0, 1.5, 2.0];

const state = {
  mode: localStorage.getItem(STORAGE_KEYS.MODE) || 'confirm', // 'confirm' | 'continuous' | 'kindle'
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
  isSaving: false,
  kindleItems: [],
  isImportingKindle: false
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
  modeKindle: document.getElementById('mode-kindle'),
  scannerSection: document.getElementById('scanner-section'),
  kindleSection: document.getElementById('kindle-section'),
  bookmarkletLink: document.getElementById('bookmarklet-link'),
  btnCopyBookmarklet: document.getElementById('btn-copy-bookmarklet'),
  btnPasteKindle: document.getElementById('btn-paste-kindle'),
  btnSyncGmailNow: document.getElementById('btn-sync-gmail-now'),
  kindleListPanel: document.getElementById('kindle-list-panel'),
  kindleSelectedCount: document.getElementById('kindle-selected-count'),
  kindleExcludedCount: document.getElementById('kindle-excluded-count'),
  kindleShowExcluded: document.getElementById('kindle-show-excluded'),
  kindleProgressBox: document.getElementById('kindle-progress-box'),
  kindleProgressText: document.getElementById('kindle-progress-text'),
  kindleProgressStats: document.getElementById('kindle-progress-stats'),
  kindleProgressFill: document.getElementById('kindle-progress-fill'),
  kindleItemsList: document.getElementById('kindle-items-list'),
  btnClearKindle: document.getElementById('btn-clear-kindle'),
  btnImportKindle: document.getElementById('btn-import-kindle'),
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
  if (location.hash === '#kindle' || location.hash === '#kindle-import') {
    state.mode = 'kindle';
    history.replaceState(null, '', location.pathname + location.search);
  }
  registerServiceWorker();
  setupBookmarkletCode();
  setupKindlePostMessageReceiver();
  renderModeUI();
  renderSoundUI();
  renderHistory();
  updateStatusPill();
  bindEvents();

  const sharedIsbn = consumeIncomingShareParams();
  if (sharedIsbn) {
    if (state.mode === 'kindle') state.mode = 'confirm';
    renderModeUI();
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
  el.modeKindle.addEventListener('click', () => setMode('kindle'));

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

  // Kindle Importer Events
  el.bookmarkletLink.addEventListener('click', (e) => {
    e.preventDefault();
    showToast('💡 このボタンはPCのブックマークバーへドラッグして登録してください');
  });

  el.btnCopyBookmarklet.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(buildKindleBookmarklet());
      showToast('✅ ブックマークレットのコードをコピーしました！ブックマークのURL欄に貼り付けてください');
    } catch (_) {
      showToast('⚠️ コピーできませんでした');
    }
  });

  el.btnPasteKindle.addEventListener('click', handlePasteKindleClipboard);
  el.btnSyncGmailNow.addEventListener('click', handleSyncGmailNow);
  el.kindleShowExcluded.addEventListener('change', renderKindleList);
  el.btnClearKindle.addEventListener('click', () => {
    state.kindleItems = [];
    el.kindleListPanel.classList.add('hidden');
    el.kindleProgressBox.classList.add('hidden');
  });
  el.btnImportKindle.addEventListener('click', handleBatchImportKindleToNotion);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.stream) {
      stopCamera();
    }
  });
}

function setMode(mode) {
  state.mode = mode;
  localStorage.setItem(STORAGE_KEYS.MODE, mode);
  if (mode === 'kindle' && state.stream) {
    stopCamera();
  }
  renderModeUI();
  if (mode === 'continuous') {
    hideBookCard();
    resumeScanning();
    showToast('⚡ 連続自動保存モード');
  } else if (mode === 'confirm') {
    showToast('📋 確認して保存モード');
  }
}

function renderModeUI() {
  el.modeConfirm.classList.toggle('active', state.mode === 'confirm');
  el.modeContinuous.classList.toggle('active', state.mode === 'continuous');
  el.modeKindle.classList.toggle('active', state.mode === 'kindle');

  const isKindle = state.mode === 'kindle';
  el.scannerSection.classList.toggle('hidden', isKindle);
  el.kindleSection.classList.toggle('hidden', !isKindle);
  if (isKindle) {
    hideBookCard();
  }
}

function renderSoundUI() {
  el.btnSound.textContent = state.soundEnabled ? '🔊' : '🔇';
}

/* ============================================================================
 * Kindle Bulk Importer (Bookmarklet + postMessage + Batch GAS Sync)
 * ============================================================================ */
function buildKindleBookmarklet() {
  const appUrl = `${location.origin}${location.pathname}#kindle`;
  const appOrigin = location.origin;

  // Runs inside read.amazon.co.jp (all pages via same-origin JSON API) OR amazon.co.jp/hz/mycd/...
  const code = `(function(){
    var APP_URL=${JSON.stringify(appUrl)};
    var APP_ORIGIN=${JSON.stringify(appOrigin)};
    var host=location.hostname;
    if(host.indexOf('amazon.co.jp')===-1){
      if(confirm('Kindle Cloud Reader (read.amazon.co.jp) を開きますか？\\n開いたあとでもう一度このブックマークを押してください。')){
        location.href='https://read.amazon.co.jp/';
      }
      return;
    }
    var win=window.open(APP_URL,'isbn_scanner_kindle');
    var badge=document.createElement('div');
    badge.style.cssText='position:fixed;top:16px;right:16px;z-index:999999;background:#0f172a;color:#fff;padding:12px 18px;border-radius:12px;font-size:14px;font-weight:bold;box-shadow:0 8px 24px rgba(0,0,0,.4);border:1px solid #38bdf8;';
    badge.textContent='📚 Kindle蔵書を読み取り中...';
    document.body.appendChild(badge);
    function sendToApp(items){
      if(!items||!items.length){
        badge.textContent='⚠️ 書籍が見つかりませんでした';
        setTimeout(function(){badge.remove();},3000);
        return;
      }
      var payload=JSON.stringify({type:'ISBN_SCANNER_KINDLE_DATA',items:items});
      try{navigator.clipboard.writeText(payload);}catch(e){}
      badge.textContent='✅ '+items.length+'冊を抽出しました！取込タブへ送信中...';
      var tries=0;
      var timer=setInterval(function(){
        tries++;
        if(win&&!win.closed){
          win.postMessage({type:'ISBN_SCANNER_KINDLE_DATA',items:items},APP_ORIGIN);
        }
        if(tries>=18){
          clearInterval(timer);
          setTimeout(function(){badge.remove();},2500);
        }
      },300);
    }
    if(host==='read.amazon.co.jp'){
      (async function(){
        var all=[],tok=null,guard=0;
        while(guard<40){
          guard++;
          var u='/kindle-library/search?query=&libraryType=BOOKS&sortType=recency&querySize=50'+(tok?'&paginationToken='+encodeURIComponent(tok):'');
          var r=await fetch(u,{credentials:'include'});
          if(!r.ok)break;
          var d=await r.json();
          var list=d.itemsList||[];
          for(var i=0;i<list.length;i++){
            var it=list[i];
            all.push({
              asin:it.asin||'',
              title:it.title||'',
              author:Array.isArray(it.authors)?it.authors.join(' '):(it.authors||''),
              cover:it.productUrl||'',
              isMangaFlag:!!(it.mangaOrComicAsin||/\\/manga/i.test(it.webReaderUrl||'')),
              resourceType:it.resourceType||''
            });
          }
          badge.textContent='📚 Kindle蔵書を取得中... '+all.length+'冊';
          if(!d.paginationToken)break;
          tok=d.paginationToken;
        }
        sendToApp(all);
      })();
    }else{
      var items=[];
      var nodes=document.querySelectorAll('[id^="content-title-"]');
      nodes.forEach(function(tEl){
        var asin=tEl.id.replace('content-title-','').trim();
        var aEl=document.getElementById('content-author-'+asin);
        var dEl=document.getElementById('content-date-'+asin);
        var row=tEl.closest('tr,div[class*="DigitalEntity"],div[class*="row"]')||tEl.parentElement;
        var img=row?row.querySelector('img[src*="media-amazon.com"]'):null;
        items.push({
          asin:asin,
          title:(tEl.innerText||tEl.textContent||'').trim(),
          author:aEl?(aEl.innerText||aEl.textContent||'').trim():'',
          cover:img?img.src:'',
          acquiredDate:dEl?(dEl.innerText||dEl.textContent||'').trim():''
        });
      });
      sendToApp(items);
    }
  })();`.replace(/\s+/g, ' ');

  return `javascript:${code}`;
}

function setupBookmarkletCode() {
  if (el.bookmarkletLink) {
    el.bookmarkletLink.href = buildKindleBookmarklet();
  }
}

function setupKindlePostMessageReceiver() {
  let lastBatchSignature = '';
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'ISBN_SCANNER_KINDLE_DATA' || !Array.isArray(data.items)) {
      return;
    }
    const sig = `${data.items.length}:${data.items[0]?.asin || ''}:${data.items[data.items.length - 1]?.asin || ''}`;
    if (sig === lastBatchSignature) return;
    lastBatchSignature = sig;

    setMode('kindle');
    ingestKindleRawItems(data.items);
  });
}

async function handlePasteKindleClipboard() {
  try {
    const txt = await navigator.clipboard.readText();
    const parsed = JSON.parse(txt);
    const items = Array.isArray(parsed) ? parsed : parsed?.items;
    if (!Array.isArray(items) || items.length === 0) {
      showToast('⚠️ クリップボードにKindle抽出データが見つかりません');
      return;
    }
    ingestKindleRawItems(items);
  } catch (_) {
    showToast('⚠️ クリップボードの読み取りに失敗しました。先にAmazon画面でブックマークレットを実行してください');
  }
}

function ingestKindleRawItems(rawItems) {
  const existingMap = new Map(state.kindleItems.map((it) => [it.asin || it.title, it]));
  let addedCount = 0;

  for (const raw of rawItems) {
    const title = String(raw.title || '').trim();
    if (!title) continue;
    const asin = String(raw.asin || '').trim().toUpperCase();
    const key = asin || title;
    if (existingMap.has(key)) continue;

    const cleanAuthor = cleanKindleAuthorClient(raw.author || '');
    const check = classifyKindleExclusionClient(raw, title);
    const cover = upgradeAmazonCoverClient(raw.cover || '');

    existingMap.set(key, {
      key,
      asin,
      title,
      author: cleanAuthor,
      cover,
      isMangaFlag: raw.isMangaFlag === true,
      resourceType: raw.resourceType || '',
      excluded: check.excluded,
      excludeReason: check.reason,
      selected: !check.excluded,
      importStatus: '' // '' | 'saved' | 'dup' | 'excluded' | 'err'
    });
    addedCount++;
  }

  state.kindleItems = Array.from(existingMap.values());
  el.kindleListPanel.classList.remove('hidden');
  renderKindleList();
  showToast(`📚 ${addedCount}冊を読み込みました（漫画・雑誌は自動でチェック解除済み）`);
}

function cleanKindleAuthorClient(rawAuthor) {
  const s = Array.isArray(rawAuthor) ? rawAuthor.join(' ') : String(rawAuthor || '');
  return s
    .replace(/:\s*(?=,|$|\s)/g, ' ')
    .replace(/：/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function upgradeAmazonCoverClient(url) {
  if (!url) return '';
  return String(url).trim().replace(/\._[A-Z0-9,_]+_\.(jpg|jpeg|png|webp)/i, '.$1');
}

function classifyKindleExclusionClient(raw, title) {
  if (raw.isMangaFlag === true) {
    return { excluded: true, reason: 'コミック属性' };
  }
  const rt = String(raw.resourceType || '').toUpperCase();
  if (rt === 'MANGA' || rt === 'COMIC') return { excluded: true, reason: 'コミック' };
  if (rt === 'MAGAZINE' || rt === 'NEWSPAPER' || rt === 'PERIODICAL') return { excluded: true, reason: '雑誌' };

  const magRe = [
    /[\[【（(]\s*雑誌\s*[\]】）)]/i,
    /\d{4}年\s*\d{1,2}月号/,
    /\d{4}年\s*\d{1,2}月\s*\d{1,2}日号/,
    /\b20\d{2}\s*[\/.\-]\s*\d{1,2}月号/,
    /\d{1,2}\s*[\/／]\s*\d{1,2}\s*(?:・\s*\d{1,2}\s*[\/／]\s*\d{1,2}\s*)?合併号/,
    /\d{1,2}\s*[\/／]\s*\d{1,2}号/,
    /(?:^|[\s　【\[])(?:週刊|隔週刊|月刊|季刊|別冊|増刊)\s*[^\s　]+.*(?:号|Vol\.|20\d{2})/i,
    /[\[【（(][^\]】）)]*(?:ムック|MOOK)[^\]】）)]*[\]】）)]/i
  ];
  for (const re of magRe) {
    if (re.test(title)) return { excluded: true, reason: '雑誌' };
  }

  const comicRe = [
    /コミックス|コミック|COMICS|COMIX/i,
    /^(?:マンガ|まんが|漫画)(?:で|版|\s|　)/,
    /[\[【（(][^\]】）)]*(?:マンガ|まんが|漫画|劇画|タテヨミ|単話|分冊版|プチキス|マイクロ)[^\]】）)]*[\]】）)]/i,
    /【(?:単話|分冊版|描き下ろし|フルカラー|コミック版)】/,
    /[\[【（(][^\]】）)]*(?:ジャンプ|サンデー|マガジンKC|アフタヌーン|モーニング|イブニング|ヤングアニマル|花とゆめ|マーガレット|りぼん|ちゃお|ガンガン|ハルタ|HARTA|バンブー|MFC|ビーム|ガルド|ゼノン|チャンピオン|アクション|スピリッツ|スペリオール|ビッグコミック|ヤンマガ|ヤンジャン)[^\]】）)]*[\]】）)]/i
  ];
  for (const re of comicRe) {
    if (re.test(title)) return { excluded: true, reason: '漫画' };
  }

  return { excluded: false, reason: '' };
}

function renderKindleList() {
  const showExcluded = el.kindleShowExcluded.checked;
  const selectedCount = state.kindleItems.filter((i) => i.selected).length;
  const excludedCount = state.kindleItems.filter((i) => i.excluded).length;

  el.kindleSelectedCount.textContent = `取込対象: ${selectedCount}冊`;
  el.kindleExcludedCount.textContent = `漫画・雑誌除外: ${excludedCount}冊`;

  el.kindleItemsList.innerHTML = '';

  for (const item of state.kindleItems) {
    if (!showExcluded && item.excluded && !item.selected) continue;

    const li = document.createElement('li');
    li.className = `kindle-item${item.excluded && !item.selected ? ' is-excluded' : ''}`;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = item.selected;
    cb.disabled = state.isImportingKindle || item.importStatus === 'saved' || item.importStatus === 'dup';
    cb.addEventListener('change', () => {
      item.selected = cb.checked;
      renderKindleList();
    });

    const img = document.createElement('img');
    img.className = 'kindle-thumb';
    if (item.cover) {
      img.src = item.cover;
    }

    const body = document.createElement('div');
    body.className = 'kindle-item-body';

    const tDiv = document.createElement('div');
    tDiv.className = 'kindle-item-title';
    tDiv.textContent = item.title;

    const sDiv = document.createElement('div');
    sDiv.className = 'kindle-item-sub';
    const statusLabel =
      item.importStatus === 'saved'
        ? '✅ Notion登録完了'
        : item.importStatus === 'dup'
          ? '⚠️ Notion登録済み'
          : item.importStatus === 'excluded'
            ? '🚫 書誌判定で漫画/雑誌除外'
            : item.excludeReason
              ? `🚫 ${item.excludeReason}`
              : '';
    sDiv.textContent = [statusLabel, item.author, item.asin].filter(Boolean).join(' / ');

    body.appendChild(tDiv);
    body.appendChild(sDiv);

    li.appendChild(cb);
    li.appendChild(img);
    li.appendChild(body);
    el.kindleItemsList.appendChild(li);
  }
}

async function handleBatchImportKindleToNotion() {
  if (state.isImportingKindle) return;
  if (!state.settings.gasUrl) {
    openSettingsModal();
    showToast('⚠️ 先にGAS WebアプリURLを設定してください');
    return;
  }

  const targets = state.kindleItems.filter(
    (it) => it.selected && it.importStatus !== 'saved' && it.importStatus !== 'dup'
  );
  if (targets.length === 0) {
    showToast('ℹ️ 登録対象の本がありません');
    return;
  }

  state.isImportingKindle = true;
  el.btnImportKindle.disabled = true;
  el.kindleProgressBox.classList.remove('hidden');

  const BATCH_SIZE = 4;
  let processed = 0;
  let totalSaved = 0;
  let totalDup = 0;
  let totalExcluded = 0;

  const updateProgress = () => {
    const pct = Math.round((processed / targets.length) * 100);
    el.kindleProgressText.textContent = `Notionへ登録中... (${processed} / ${targets.length})`;
    el.kindleProgressStats.textContent = `新規: ${totalSaved} / 重複: ${totalDup} / 追加除外: ${totalExcluded}`;
    el.kindleProgressFill.style.width = `${pct}%`;
  };
  updateProgress();

  try {
    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
      const chunk = targets.slice(i, i + BATCH_SIZE);
      const res = await callGasPost({
        action: 'kindle_import',
        secret: state.settings.secret,
        // ユーザーが手動でチェックONにした項目はフィルタを強制通過させる（自動選択のままのものは精密書誌フィルタも適用）
        items: chunk.map((c) => ({
          asin: c.asin,
          title: c.title,
          author: c.author,
          cover: c.cover,
          isMangaFlag: c.excluded ? false : c.isMangaFlag,
          resourceType: c.excluded ? '' : c.resourceType
        }))
      });

      if (res && res.ok) {
        const savedSet = new Set((res.saved || []).map((x) => x.asin || x.title));
        const dupSet = new Set((res.duplicates || []).map((x) => x.asin || x.title));
        const excSet = new Set((res.excluded || []).map((x) => x.asin || x.title));

        for (const c of chunk) {
          if (savedSet.has(c.asin) || savedSet.has(c.title)) {
            c.importStatus = 'saved';
            c.selected = false;
          } else if (dupSet.has(c.asin) || dupSet.has(c.title)) {
            c.importStatus = 'dup';
            c.selected = false;
          } else if (excSet.has(c.asin) || excSet.has(c.title)) {
            c.importStatus = 'excluded';
            c.excluded = true;
            c.selected = false;
          }
        }

        for (const s of res.saved || []) {
          totalSaved++;
          addHistoryItem(s, 'ok', 'Kindle➔Notion', s.notionUrl);
        }
        totalDup += (res.duplicates || []).length;
        totalExcluded += (res.excluded || []).length;
      }

      processed += chunk.length;
      updateProgress();
      renderKindleList();
    }

    el.kindleProgressText.textContent = `✅ 完了 (${targets.length}冊処理)`;
    showToast(`✅ Kindle一括連携完了！ 新規登録: ${totalSaved}冊 / 重複スキップ: ${totalDup}冊`);
  } catch (_) {
    showToast('❌ 一括登録中にGAS通信エラーが発生しました（GASが最新バージョンでデプロイされているか確認してください）');
  } finally {
    state.isImportingKindle = false;
    el.btnImportKindle.disabled = false;
    renderKindleList();
  }
}

async function handleSyncGmailNow() {
  if (!state.settings.gasUrl) {
    openSettingsModal();
    showToast('⚠️ 先にGAS WebアプリURLを設定してください');
    return;
  }
  el.btnSyncGmailNow.disabled = true;
  el.btnSyncGmailNow.textContent = '✉️ Gmail確認中...';
  try {
    const res = await callGasPost({
      action: 'kindle_sync_gmail',
      secret: state.settings.secret,
      maxThreads: 15
    });
    if (res && res.ok && res.summary) {
      const s = res.summary;
      for (const b of s.saved || []) {
        addHistoryItem(b, 'ok', 'Gmail➔Notion', b.notionUrl);
      }
      showToast(
        `✅ Gmail同期完了：新規 ${(s.saved || []).length}冊 / 重複 ${(s.skippedDuplicate || []).length}冊 / 漫画雑誌除外 ${(s.excludedComicMagazine || []).length}冊`
      );
    } else {
      showToast(`⚠️ Gmail同期エラー: ${res?.error || 'GASのGmail権限承認・デプロイ更新を確認してください'}`);
    }
  } catch (_) {
    showToast('❌ GAS通信エラー：GASでGmail権限の承認とデプロイ更新が完了しているか確認してください');
  } finally {
    el.btnSyncGmailNow.disabled = false;
    el.btnSyncGmailNow.textContent = '✉️ Gmail注文メールを今すぐ同期';
  }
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

  if (state.mode === 'continuous' && !isManual) {
    showLoading(`ISBN ${isbn13} を版元ドットコムから取得＆自動保存中...`);
    try {
      await saveBookToBackend({ isbn: isbn13 }, { force: false, forceBoth: false, fromContinuous: true });
    } finally {
      hideLoading();
    }
    return;
  }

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
  const code = book.isbn || book.asin || '';
  const extUrl = /^97[89]\d{10}$/.test(code)
    ? `https://www.hanmoto.com/bd/isbn/${code}`
    : code
      ? `https://www.amazon.co.jp/dp/${code}`
      : 'https://www.hanmoto.com/';

  state.history.unshift({
    isbn: code,
    title: book.title || code,
    author: book.author || '',
    publisher: book.publisher || '',
    statusType,
    badgeLabel,
    notionUrl: notionUrl || null,
    hanmotoUrl: extUrl,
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
  }, 3400);
}

/* ============================================================================
 * ISBN & Hanmoto URL Normalization Helpers
 * ============================================================================ */
export function extractOrNormalizeIsbn13(rawInput) {
  if (!rawInput) return '';
  const text = String(rawInput).trim();

  const urlMatch = text.match(/hanmoto\.com\/bd\/isbn\/([0-9Xx\-]+)/i);
  if (urlMatch && urlMatch[1]) {
    const fromUrl = normalizeToIsbn13(urlMatch[1]);
    if (fromUrl) return fromUrl;
  }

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
