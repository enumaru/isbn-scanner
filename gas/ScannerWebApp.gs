/**
 * ============================================================================
 * ScannerWebApp.gs — スマホISBNバーコードスキャナー連携用バックエンド (GAS)
 * ============================================================================
 * 既存のスクリプトと関数名が衝突しないよう、内部関数はすべて `isbnScanner_` 接頭辞を付与しています。
 * 「ISBNから情報取得シート」のスクリプトエディタに新しいファイル（ScannerWebApp.gs）として追加してください。
 *
 * 【スクリプトプロパティ設定項目】（プロジェクトの設定 ＞ スクリプト プロパティ）
 *   - NOTION_TOKEN       : Notion インテグレーションシークレット（ntn_... または secret_...）
 *   - NOTION_DATABASE_ID : Notion データベースのURL または 32桁ID
 *   - APP_SECRET         : （任意）スマホアプリ側と共有する合言葉（設定すると第三者の誤送信を防止）
 *   - SPREADSHEET_ID     : （任意）シートに紐づくGASとして追加した場合は省略可
 *   - SHEET_NAME         : （任意）省略時は「シート1」
 */

var ISBN_SCANNER_CONFIG = {
  DEFAULT_SHEET_NAME: 'シート1',
  NOTION_API_VERSION: '2022-06-28',
  SCHEMA_CACHE_SECONDS: 600
};

/**
 * GETリクエスト処理（疎通確認・NDL書誌検索フォールバック用）
 */
function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    var action = params.action || 'ping';

    if (!isbnScanner_verifySecret_(params.secret || '')) {
      return isbnScanner_jsonResponse_({ ok: false, error: '合言葉（パスコード）が一致しません。' });
    }

    if (action === 'ping') {
      var status = isbnScanner_getConfigStatus_();
      return isbnScanner_jsonResponse_({
        ok: true,
        message: 'ISBN Scanner GAS Backend is running.',
        status: status
      });
    }

    if (action === 'lookup') {
      var isbn = isbnScanner_normalizeToIsbn13_(params.isbn || '');
      if (!isbn) {
        return isbnScanner_jsonResponse_({ ok: false, error: '有効なISBNではありません。' });
      }
      var book = isbnScanner_lookupNdl_(isbn);
      return isbnScanner_jsonResponse_({ ok: true, found: !!book, book: book });
    }

    return isbnScanner_jsonResponse_({ ok: false, error: '未対応のactionです: ' + action });
  } catch (err) {
    return isbnScanner_jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/**
 * POSTリクエスト処理（書籍データの保存・重複チェック・疎通確認）
 */
function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    var rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(rawBody);
    var action = payload.action || 'save';

    if (!isbnScanner_verifySecret_(payload.secret || '')) {
      return isbnScanner_jsonResponse_({ ok: false, error: '合言葉（パスコード）が一致しません。' });
    }

    if (action === 'ping') {
      return isbnScanner_jsonResponse_({
        ok: true,
        status: isbnScanner_getConfigStatus_()
      });
    }

    if (action === 'lookup') {
      var lookupIsbn = isbnScanner_normalizeToIsbn13_(payload.isbn || '');
      if (!lookupIsbn) {
        return isbnScanner_jsonResponse_({ ok: false, error: '有効なISBNではありません。' });
      }
      var foundBook = isbnScanner_lookupNdl_(lookupIsbn);
      return isbnScanner_jsonResponse_({ ok: true, found: !!foundBook, book: foundBook });
    }

    if (action !== 'save') {
      return isbnScanner_jsonResponse_({ ok: false, error: '未対応のactionです: ' + action });
    }

    // 連続スキャン時の同時書き込み競合を防止
    locked = lock.tryLock(15000);
    if (!locked) {
      return isbnScanner_jsonResponse_({ ok: false, error: '他の保存処理が実行中です。数秒後に再試行してください。' });
    }

    var bookData = payload.book || {};
    var isbn13 = isbnScanner_normalizeToIsbn13_(bookData.isbn || '');
    if (!isbn13) {
      return isbnScanner_jsonResponse_({ ok: false, error: 'ISBNが不正です: ' + (bookData.isbn || '') });
    }

    // タイトル等が未取得の場合、GAS側でもNDL検索を試みる
    if (!bookData.title) {
      var fallback = isbnScanner_lookupNdl_(isbn13);
      if (fallback) {
        bookData.title = bookData.title || fallback.title;
        bookData.author = bookData.author || fallback.author;
        bookData.publisher = bookData.publisher || fallback.publisher;
        bookData.pubdate = bookData.pubdate || fallback.pubdate;
      }
    }

    var normalizedBook = {
      isbn: isbn13,
      title: isbnScanner_cleanText_(bookData.title || '（タイトル不明）'),
      author: isbnScanner_cleanText_(bookData.author || ''),
      publisher: isbnScanner_cleanText_(bookData.publisher || ''),
      pubdateRaw: isbnScanner_cleanText_(bookData.pubdate || ''),
      sheetDate: isbnScanner_formatDateForSheet_(bookData.pubdate || ''),
      isoDate: isbnScanner_formatDateForNotion_(bookData.pubdate || ''),
      coverUrl: isbnScanner_cleanText_(bookData.cover || '')
    };

    var saveToSheet = payload.saveToSheet !== false;
    var saveToNotion = payload.saveToNotion !== false;
    var forceSave = payload.force === true;
    var forceBoth = payload.forceBoth === true;
    var includeCover = payload.includeCover === true;

    var props = PropertiesService.getScriptProperties();
    var hasNotionConfig = !!(props.getProperty('NOTION_TOKEN') && props.getProperty('NOTION_DATABASE_ID'));

    // 1. 重複チェック
    var duplicates = [];
    var sheetDupRow = null;
    if (saveToSheet) {
      sheetDupRow = isbnScanner_findDuplicateInSheet_(isbn13);
      if (sheetDupRow) {
        duplicates.push('スプレッドシート（' + sheetDupRow + '行目）');
      }
    }

    var notionDupPageUrl = null;
    if (saveToNotion && hasNotionConfig) {
      notionDupPageUrl = isbnScanner_findDuplicateInNotion_(isbn13);
      if (notionDupPageUrl) {
        duplicates.push('Notion DB');
      }
    }

    if (!forceSave && duplicates.length > 0) {
      var missingTargets = [];
      if (saveToSheet && !sheetDupRow) missingTargets.push('sheet');
      if (saveToNotion && hasNotionConfig && !notionDupPageUrl) missingTargets.push('notion');

      return isbnScanner_jsonResponse_({
        ok: true,
        status: 'duplicate',
        duplicates: duplicates,
        missingTargets: missingTargets,
        sheetRow: sheetDupRow,
        notionUrl: notionDupPageUrl,
        book: normalizedBook,
        message: 'すでに登録済みです: ' + duplicates.join(' / ')
      });
    }

    // 2. スプレッドシートへの追記（片側のみ未登録の場合は未登録側のみ追記可能）
    var results = {
      sheet: { saved: false, skipped: false, alreadyExisted: !!sheetDupRow, row: sheetDupRow, error: null },
      notion: { saved: false, skipped: false, alreadyExisted: !!notionDupPageUrl, pageUrl: notionDupPageUrl, error: null }
    };

    var shouldWriteSheet = saveToSheet && (!sheetDupRow || forceBoth || (sheetDupRow && (!saveToNotion || !hasNotionConfig || notionDupPageUrl)));
    var shouldWriteNotion = saveToNotion && (!notionDupPageUrl || forceBoth || (notionDupPageUrl && (!saveToSheet || sheetDupRow)));

    if (shouldWriteSheet) {
      try {
        var addedRow = isbnScanner_appendToSheet_(normalizedBook);
        results.sheet.saved = true;
        results.sheet.row = addedRow;
      } catch (sheetErr) {
        results.sheet.error = String(sheetErr && sheetErr.message ? sheetErr.message : sheetErr);
      }
    } else {
      results.sheet.skipped = true;
    }

    // 3. Notion DBへの追記
    if (shouldWriteNotion) {
      if (!hasNotionConfig) {
        results.notion.skipped = true;
        results.notion.error = 'GASのスクリプトプロパティに NOTION_TOKEN / NOTION_DATABASE_ID が未設定です。';
      } else {
        try {
          var pageUrl = isbnScanner_appendToNotion_(normalizedBook, includeCover);
          results.notion.saved = true;
          results.notion.pageUrl = pageUrl;
        } catch (notionErr) {
          results.notion.error = String(notionErr && notionErr.message ? notionErr.message : notionErr);
        }
      }
    } else {
      results.notion.skipped = true;
    }

    var anySaved = results.sheet.saved || results.notion.saved;
    var hasError = !!(results.sheet.error || (saveToNotion && hasNotionConfig && results.notion.error));

    return isbnScanner_jsonResponse_({
      ok: anySaved && !hasError,
      partial: anySaved && hasError,
      status: anySaved ? 'saved' : 'error',
      book: normalizedBook,
      results: results,
      error: (!anySaved) ? (results.sheet.error || results.notion.error || '保存先が選択されていません。') : null
    });
  } catch (err) {
    return isbnScanner_jsonResponse_({
      ok: false,
      status: 'error',
      error: String(err && err.message ? err.message : err)
    });
  } finally {
    if (locked) {
      lock.releaseLock();
    }
  }
}

/**
 * エディタから手動実行して設定状態とNotion接続を確認するためのテスト関数
 * （GAS画面上部の関数選択で `isbnScanner_testConnection` を選んで「実行」を押してください）
 */
function isbnScanner_testConnection() {
  var status = isbnScanner_getConfigStatus_();
  Logger.log('=== 設定ステータス ===');
  Logger.log(JSON.stringify(status, null, 2));

  var sheet = isbnScanner_getTargetSheet_();
  Logger.log('スプレッドシート接続OK: シート名「' + sheet.getName() + '」 / 現在の行数: ' + sheet.getLastRow() + '行');

  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('NOTION_TOKEN');
  var rawDbId = props.getProperty('NOTION_DATABASE_ID');
  if (token && rawDbId) {
    var schema = isbnScanner_getNotionSchema_(true);
    Logger.log('Notion DB接続OK: データベースタイトル「' + schema.dbTitle + '」');
    Logger.log('自動認識された列マッピング: ' + JSON.stringify(schema.mapping, null, 2));
  } else {
    Logger.log('Notion未設定: NOTION_TOKEN と NOTION_DATABASE_ID をスクリプトプロパティに設定してください。');
  }
}

/* ============================================================================
 * 内部ヘルパー関数群（既存コード非干渉）
 * ============================================================================ */

function isbnScanner_verifySecret_(clientSecret) {
  var expected = PropertiesService.getScriptProperties().getProperty('APP_SECRET');
  if (!expected || String(expected).trim() === '') {
    return true;
  }
  return String(clientSecret || '').trim() === String(expected).trim();
}

function isbnScanner_getConfigStatus_() {
  var props = PropertiesService.getScriptProperties();
  var sheetOk = false;
  var sheetName = '';
  try {
    var sheet = isbnScanner_getTargetSheet_();
    sheetOk = !!sheet;
    sheetName = sheet ? sheet.getName() : '';
  } catch (e) {
    sheetOk = false;
  }

  var hasNotionToken = !!props.getProperty('NOTION_TOKEN');
  var rawDb = props.getProperty('NOTION_DATABASE_ID') || '';
  var parsedDbId = isbnScanner_extractNotionDatabaseId_(rawDb);

  return {
    sheetConnected: sheetOk,
    sheetName: sheetName,
    notionConfigured: hasNotionToken && !!parsedDbId,
    secretProtected: !!(props.getProperty('APP_SECRET') && props.getProperty('APP_SECRET').trim())
  };
}

function isbnScanner_getTargetSheet_() {
  var props = PropertiesService.getScriptProperties();
  var ssId = (props.getProperty('SPREADSHEET_ID') || '').trim();
  var sheetName = (props.getProperty('SHEET_NAME') || ISBN_SCANNER_CONFIG.DEFAULT_SHEET_NAME).trim();

  var ss = ssId ? SpreadsheetApp.openById(ssId) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('スプレッドシートが見つかりません。SPREADSHEET_ID をスクリプトプロパティに設定してください。');
  }
  var sheet = ss.getSheetByName(sheetName) || ss.getSheets()[0];
  if (!sheet) {
    throw new Error('対象シートが見つかりません: ' + sheetName);
  }
  return sheet;
}

function isbnScanner_findDuplicateInSheet_(isbn13) {
  var sheet = isbnScanner_getTargetSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    return null;
  }
  var values = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues();
  for (var i = 0; i < values.length; i++) {
    var raw = String(values[i][0] || '').trim();
    if (!raw) continue;
    var normalized = isbnScanner_normalizeToIsbn13_(raw);
    if (normalized && normalized === isbn13) {
      return i + 2; // 実際の行番号
    }
  }
  return null;
}

function isbnScanner_appendToSheet_(book) {
  var sheet = isbnScanner_getTargetSheet_();
  var nextRow = Math.max(sheet.getLastRow() + 1, 2);
  var isbnCell = sheet.getRange(nextRow, 1);
  isbnCell.setNumberFormat('@'); // 先頭落ちや指数表記を防ぐため文字列書式に設定

  var rowValues = [[
    book.isbn,
    book.title,
    book.author,
    book.publisher,
    book.sheetDate || '日付不明'
  ]];
  sheet.getRange(nextRow, 1, 1, 5).setValues(rowValues);
  return nextRow;
}

/**
 * Notion Database URL または ID から 32桁16進数の Database ID を安全に抽出
 * 例: https://www.notion.so/ws/1234567890abcdef1234567890abcdef?v=9999... -> 12345678-90ab-cdef-1234-567890abcdef
 */
function isbnScanner_extractNotionDatabaseId_(input) {
  if (!input) return '';
  var withoutQuery = String(input).trim().split('?')[0].split('#')[0];
  // パス末尾側からハイフン除去後に32桁hexとなる箇所を抽出
  var cleaned = withoutQuery.replace(/-/g, '');
  var match = cleaned.match(/([0-9a-fA-F]{32})$/);
  if (!match) {
    var anyMatch = cleaned.match(/([0-9a-fA-F]{32})/);
    if (!anyMatch) return '';
    match = anyMatch;
  }
  var hex = match[1].toLowerCase();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32)
  ].join('-');
}

function isbnScanner_notionRequest_(path, method, bodyObj) {
  var token = (PropertiesService.getScriptProperties().getProperty('NOTION_TOKEN') || '').trim();
  if (!token) {
    throw new Error('NOTION_TOKEN が未設定です。');
  }
  var options = {
    method: method || 'get',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Notion-Version': ISBN_SCANNER_CONFIG.NOTION_API_VERSION,
      'Content-Type': 'application/json'
    },
    muteHttpExceptions: true
  };
  if (bodyObj !== undefined && bodyObj !== null) {
    options.payload = JSON.stringify(bodyObj);
  }
  var res = UrlFetchApp.fetch('https://api.notion.com/v1' + path, options);
  var code = res.getResponseCode();
  var text = res.getContentText();
  var json = {};
  try {
    json = JSON.parse(text);
  } catch (e) {
    json = { message: text };
  }
  if (code < 200 || code >= 300) {
    throw new Error('Notion API エラー (' + code + '): ' + (json.message || text));
  }
  return json;
}

/**
 * Notion DBのプロパティ構造を動的に読み取り、列名ゆらぎを吸収してマッピングを作成
 */
function isbnScanner_getNotionSchema_(bypassCache) {
  var rawDb = PropertiesService.getScriptProperties().getProperty('NOTION_DATABASE_ID') || '';
  var dbId = isbnScanner_extractNotionDatabaseId_(rawDb);
  if (!dbId) {
    throw new Error('NOTION_DATABASE_ID の形式が正しくありません。Notion DBのURLまたは32桁IDを設定してください。');
  }

  var cache = CacheService.getScriptCache();
  var cacheKey = 'isbn_scanner_notion_schema_' + dbId;
  if (!bypassCache) {
    var cached = cache.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch (e) {}
    }
  }

  var db = isbnScanner_notionRequest_('/databases/' + dbId, 'get', null);
  var props = db.properties || {};
  var propNames = Object.keys(props);

  var mapping = {
    title: null,
    isbn: null,
    author: null,
    publisher: null,
    pubdate: null,
    cover: null
  };

  for (var i = 0; i < propNames.length; i++) {
    var name = propNames[i];
    var p = props[name];
    var trimmed = name.trim();

    if (p.type === 'title') {
      mapping.title = { name: name, type: p.type };
    }
    if (/^isbn/i.test(trimmed)) {
      mapping.isbn = { name: name, type: p.type };
    } else if (trimmed === '著者' || /^author$/i.test(trimmed)) {
      mapping.author = { name: name, type: p.type };
    } else if (trimmed === '出版社' || /^publisher$/i.test(trimmed)) {
      mapping.publisher = { name: name, type: p.type };
    } else if (trimmed === '発売日' || trimmed === '出版日' || trimmed === '発行日') {
      mapping.pubdate = { name: name, type: p.type };
    } else if (trimmed === '表紙' || trimmed === '書影') {
      mapping.cover = { name: name, type: p.type };
    }
  }

  var titlePlain = '';
  if (Array.isArray(db.title)) {
    titlePlain = db.title.map(function(t) { return t.plain_text || ''; }).join('');
  }

  var schemaInfo = {
    dbId: dbId,
    dbTitle: titlePlain,
    mapping: mapping
  };

  cache.put(cacheKey, JSON.stringify(schemaInfo), ISBN_SCANNER_CONFIG.SCHEMA_CACHE_SECONDS);
  return schemaInfo;
}

function isbnScanner_findDuplicateInNotion_(isbn13) {
  var schema = isbnScanner_getNotionSchema_(false);
  var isbnProp = schema.mapping.isbn;
  if (!isbnProp) {
    return null;
  }

  var filter = null;
  if (isbnProp.type === 'rich_text') {
    // 既存のハイフン付きISBN（例: 978-4-06-293657-6）とハイフンなし13桁の両方を検出可能にするため、
    // まずは13桁完全一致と末尾4桁検索で候補を取得して正規化比較する
    var last4 = isbn13.slice(-4);
    filter = {
      or: [
        { property: isbnProp.name, rich_text: { equals: isbn13 } },
        { property: isbnProp.name, rich_text: { ends_with: last4 } },
        { property: isbnProp.name, rich_text: { ends_with: '-' + last4.slice(-1) } }
      ]
    };
  } else if (isbnProp.type === 'number') {
    filter = {
      property: isbnProp.name,
      number: { equals: Number(isbn13) }
    };
  } else {
    return null;
  }

  var res = isbnScanner_notionRequest_('/databases/' + schema.dbId + '/query', 'post', {
    filter: filter,
    page_size: 20
  });

  var results = res.results || [];
  for (var i = 0; i < results.length; i++) {
    var page = results[i];
    var pVal = page.properties && page.properties[isbnProp.name];
    if (!pVal) continue;
    var rawText = '';
    if (pVal.type === 'rich_text' && Array.isArray(pVal.rich_text)) {
      rawText = pVal.rich_text.map(function(r) { return r.plain_text || ''; }).join('');
    } else if (pVal.type === 'number' && pVal.number !== null) {
      rawText = String(pVal.number);
    }
    var norm = isbnScanner_normalizeToIsbn13_(rawText);
    if (norm && norm === isbn13) {
      return page.url || 'https://www.notion.so/' + String(page.id).replace(/-/g, '');
    }
  }
  return null;
}

function isbnScanner_appendToNotion_(book, includeCover) {
  var schema = isbnScanner_getNotionSchema_(false);
  var m = schema.mapping;
  var propsPayload = {};

  if (m.title) {
    propsPayload[m.title.name] = {
      title: [{ text: { content: book.title || book.isbn } }]
    };
  }

  if (m.isbn) {
    isbnScanner_assignNotionProperty_(propsPayload, m.isbn, book.isbn, null);
  }
  if (m.author && book.author) {
    isbnScanner_assignNotionProperty_(propsPayload, m.author, book.author, null);
  }
  if (m.publisher && book.publisher) {
    isbnScanner_assignNotionProperty_(propsPayload, m.publisher, book.publisher, null);
  }
  if (m.pubdate) {
    if (m.pubdate.type === 'date') {
      if (book.isoDate) {
        propsPayload[m.pubdate.name] = { date: { start: book.isoDate } };
      }
    } else if (book.sheetDate) {
      isbnScanner_assignNotionProperty_(propsPayload, m.pubdate, book.sheetDate, null);
    }
  }
  if (includeCover && m.cover && m.cover.type === 'files' && book.coverUrl) {
    propsPayload[m.cover.name] = {
      files: [{
        name: book.isbn + '.jpg',
        type: 'external',
        external: { url: book.coverUrl }
      }]
    };
  }

  var created = isbnScanner_notionRequest_('/pages', 'post', {
    parent: { database_id: schema.dbId },
    properties: propsPayload
  });

  return created.url || '';
}

function isbnScanner_assignNotionProperty_(targetObj, propMeta, textValue, isoDate) {
  if (!propMeta || !textValue) return;
  var t = propMeta.type;
  var clean = String(textValue).trim();
  if (!clean) return;

  if (t === 'rich_text') {
    targetObj[propMeta.name] = {
      rich_text: [{ text: { content: clean } }]
    };
  } else if (t === 'number') {
    var num = Number(clean.replace(/[^0-9.-]/g, ''));
    if (!isNaN(num)) {
      targetObj[propMeta.name] = { number: num };
    }
  } else if (t === 'select') {
    targetObj[propMeta.name] = {
      select: { name: clean.replace(/,/g, ' ').slice(0, 100) }
    };
  } else if (t === 'multi_select') {
    var parts = clean.split(/[、,\/／]+/).map(function(s) { return s.trim(); }).filter(Boolean);
    targetObj[propMeta.name] = {
      multi_select: parts.map(function(p) { return { name: p.slice(0, 100) }; })
    };
  } else if (t === 'date' && isoDate) {
    targetObj[propMeta.name] = { date: { start: isoDate } };
  }
}

/**
 * 国立国会図書館サーチ (NDL OpenSearch RSS) による書誌情報補完
 * `<dc:title>` ではなく `<item><title>` を優先取得することでヨミガナ混入を防止する
 */
function isbnScanner_lookupNdl_(isbn13) {
  var url = 'https://ndlsearch.ndl.go.jp/api/opensearch?isbn=' + encodeURIComponent(isbn13);
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    return null;
  }

  var doc = XmlService.parse(res.getContentText());
  var root = doc.getRootElement();
  var channel = root.getChild('channel');
  if (!channel) return null;

  var items = channel.getChildren('item');
  if (!items || items.length === 0) return null;

  var item = items[0];
  var nsDc = XmlService.getNamespace('dc', 'http://purl.org/dc/elements/1.1/');
  var nsDcterms = XmlService.getNamespace('dcterms', 'http://purl.org/dc/terms/');
  var nsDcndl = XmlService.getNamespace('dcndl', 'http://ndl.go.jp/dcndl/terms/');

  var title = item.getChildText('title') || '';
  var volume = item.getChildText('volume', nsDcndl) || '';
  if (volume && title.indexOf(volume) === -1) {
    title = title + ' ' + volume;
  }

  var creators = item.getChildren('creator', nsDc) || [];
  var authorList = [];
  for (var i = 0; i < creators.length; i++) {
    var c = isbnScanner_cleanAuthorName_(creators[i].getText());
    if (c && authorList.indexOf(c) === -1) {
      authorList.push(c);
    }
  }

  var publisher = '';
  var pubs = item.getChildren('publisher', nsDc);
  if (pubs && pubs.length > 0) {
    publisher = pubs[0].getText() || '';
  }

  var issued = item.getChildText('issued', nsDcterms) || item.getChildText('date', nsDc) || '';

  return {
    isbn: isbn13,
    title: isbnScanner_cleanText_(title),
    author: authorList.join(' '),
    publisher: isbnScanner_cleanText_(publisher),
    pubdate: isbnScanner_formatDateForSheet_(issued),
    cover: 'https://ndlsearch.ndl.go.jp/thumbnail/' + isbn13 + '.jpg',
    source: 'NDL'
  };
}

/**
 * ISBN-10 / ハイフン付きISBN-13 をすべてハイフンなし13桁ISBNへ正規化
 */
function isbnScanner_normalizeToIsbn13_(raw) {
  if (!raw) return '';
  var s = String(raw)
    .replace(/[０-９]/g, function(ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0); })
    .replace(/[ｘＸ]/g, 'X')
    .replace(/[^0-9Xx]/g, '')
    .toUpperCase();

  if (s.length === 13 && (s.indexOf('978') === 0 || s.indexOf('979') === 0)) {
    return isbnScanner_isValidIsbn13_(s) ? s : '';
  }
  if (s.length === 10) {
    if (!isbnScanner_isValidIsbn10_(s)) return '';
    var body12 = '978' + s.slice(0, 9);
    var sum = 0;
    for (var i = 0; i < 12; i++) {
      sum += parseInt(body12.charAt(i), 10) * (i % 2 === 0 ? 1 : 3);
    }
    var cd = (10 - (sum % 10)) % 10;
    return body12 + String(cd);
  }
  return '';
}

function isbnScanner_isValidIsbn13_(s) {
  if (!/^\d{13}$/.test(s)) return false;
  var sum = 0;
  for (var i = 0; i < 12; i++) {
    sum += parseInt(s.charAt(i), 10) * (i % 2 === 0 ? 1 : 3);
  }
  var check = (10 - (sum % 10)) % 10;
  return check === parseInt(s.charAt(12), 10);
}

function isbnScanner_isValidIsbn10_(s) {
  if (!/^\d{9}[\dX]$/.test(s)) return false;
  var sum = 0;
  for (var i = 0; i < 9; i++) {
    sum += parseInt(s.charAt(i), 10) * (10 - i);
  }
  sum += (s.charAt(9) === 'X') ? 10 : parseInt(s.charAt(9), 10);
  return sum % 11 === 0;
}

function isbnScanner_cleanAuthorName_(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/,\s*\d{4}-\d{0,4}/g, '') // 生没年 ", 1957-" 等を除去
    .replace(/[／\/]\s*(著|編|訳|監修|原作|作|絵|他|ほか)/g, ' ')
    .replace(/,\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isbnScanner_cleanText_(str) {
  if (!str) return '';
  return String(str).replace(/\s+/g, ' ').trim();
}

function isbnScanner_parseDateParts_(raw) {
  if (!raw) return null;
  var s = String(raw).trim();
  if (!s || s === '日付不明') return null;

  // YYYYMMDD (8桁)
  var m8 = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m8) return { y: m8[1], m: m8[2], d: m8[3] };

  // YYYYMM (6桁)
  var m6 = s.match(/^(\d{4})(\d{2})$/);
  if (m6) return { y: m6[1], m: m6[2], d: '01' };

  // YYYY/MM/DD, YYYY-MM-DD, YYYY.MM.DD, YYYY年M月D日
  var mFull = s.match(/(\d{4})\s*[\/\-.\年]\s*(\d{1,2})\s*[\/\-.\月]\s*(\d{1,2})/);
  if (mFull) {
    return {
      y: mFull[1],
      m: ('0' + mFull[2]).slice(-2),
      d: ('0' + mFull[3]).slice(-2)
    };
  }

  // YYYY/MM, YYYY-MM, YYYY.MM, YYYY年M月
  var mYm = s.match(/(\d{4})\s*[\/\-.\年]\s*(\d{1,2})/);
  if (mYm) {
    return {
      y: mYm[1],
      m: ('0' + mYm[2]).slice(-2),
      d: '01'
    };
  }

  // YYYYのみ
  var mY = s.match(/^(\d{4})/);
  if (mY) {
    return { y: mY[1], m: '01', d: '01' };
  }

  return null;
}

function isbnScanner_formatDateForSheet_(raw) {
  var p = isbnScanner_parseDateParts_(raw);
  if (!p) return '';
  return p.y + '/' + p.m + '/' + p.d;
}

function isbnScanner_formatDateForNotion_(raw) {
  var p = isbnScanner_parseDateParts_(raw);
  if (!p) return '';
  var month = parseInt(p.m, 10);
  var day = parseInt(p.d, 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  return p.y + '-' + p.m + '-' + p.d;
}

function isbnScanner_jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
