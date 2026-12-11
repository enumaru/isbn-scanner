/**
 * ============================================================================
 * ScannerWebApp.gs — 版元ドットコム起点 ISBNスキャナー連携用バックエンド (GAS)
 * ============================================================================
 * 既存のスクリプトと関数名が衝突しないよう、内部関数はすべて `isbnScanner_` 接頭辞を付与しています。
 * 「ISBNから情報取得シート」のスクリプトエディタに新しいファイル（ScannerWebApp.gs）として追加してください。
 *
 * 【データ取得元】
 *   版元ドットコム（https://www.hanmoto.com/bd/isbn/{ISBN13}）
 *   ※ルビ（<rt>要素）を除去して純粋な書名・副題・著者・発行元・書店発売日・書影を取得します。
 *
 * 【スクリプトプロパティ設定項目】（プロジェクトの設定 ＞ スクリプト プロパティ）
 *   - NOTION_TOKEN       : Notion インテグレーションシークレット（ntn_... または secret_...）
 *   - NOTION_DATABASE_ID : Notion データベースのURL または 32桁ID
 *   - APP_SECRET         : （任意）スマホアプリ側と共有する合言葉
 *   - SPREADSHEET_ID     : （任意）シートに紐づくGASとして追加した場合は省略可
 *   - SHEET_NAME         : （任意）省略時は「シート1」
 */

var ISBN_SCANNER_CONFIG = {
  DEFAULT_SHEET_NAME: 'シート1',
  NOTION_API_VERSION: '2022-06-28',
  SCHEMA_CACHE_SECONDS: 600,
  BOOK_CACHE_SECONDS: 1800
};

/**
 * GETリクエスト処理（疎通確認・版元ドットコム書誌検索）
 */
function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    var action = params.action || 'ping';

    if (!isbnScanner_verifySecret_(params.secret || '')) {
      return isbnScanner_jsonResponse_({ ok: false, error: '合言葉（パスコード）が一致しません。' });
    }

    if (action === 'ping') {
      return isbnScanner_jsonResponse_({
        ok: true,
        message: 'ISBN Scanner GAS Backend (hanmoto.com) is running.',
        status: isbnScanner_getConfigStatus_()
      });
    }

    if (action === 'lookup') {
      var isbn = isbnScanner_extractOrNormalizeIsbn13_(params.isbn || '');
      if (!isbn) {
        return isbnScanner_jsonResponse_({ ok: false, error: '有効なISBNではありません。' });
      }
      var book = isbnScanner_lookupHanmoto_(isbn);
      var dupInfo = isbnScanner_checkDuplicates_(isbn, true, true);
      return isbnScanner_jsonResponse_({
        ok: true,
        found: !!book,
        book: book || isbnScanner_emptyBook_(isbn),
        duplicateInfo: dupInfo
      });
    }

    return isbnScanner_jsonResponse_({ ok: false, error: '未対応のactionです: ' + action });
  } catch (err) {
    return isbnScanner_jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/**
 * POSTリクエスト処理（版元ドットコム検索＋重複照会・書籍保存・疎通確認）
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
      var lookupIsbn = isbnScanner_extractOrNormalizeIsbn13_(payload.isbn || '');
      if (!lookupIsbn) {
        return isbnScanner_jsonResponse_({ ok: false, error: '有効なISBNではありません。' });
      }
      var foundBook = isbnScanner_lookupHanmoto_(lookupIsbn);
      var dupCheck = isbnScanner_checkDuplicates_(
        lookupIsbn,
        payload.saveToSheet !== false,
        payload.saveToNotion !== false
      );
      return isbnScanner_jsonResponse_({
        ok: true,
        found: !!foundBook,
        book: foundBook || isbnScanner_emptyBook_(lookupIsbn),
        duplicateInfo: dupCheck
      });
    }

    if (action.indexOf('kindle_') === 0 && typeof kindle_handleWebAction_ === 'function') {
      return isbnScanner_jsonResponse_(kindle_handleWebAction_(action, payload));
    }

    if (action.indexOf('reading_') === 0 && typeof reading_handleWebAction_ === 'function') {
      return isbnScanner_jsonResponse_(reading_handleWebAction_(action, payload));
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
    var isbn13 = isbnScanner_extractOrNormalizeIsbn13_(bookData.isbn || payload.isbn || '');
    if (!isbn13) {
      return isbnScanner_jsonResponse_({ ok: false, error: 'ISBNが不正です: ' + (bookData.isbn || '') });
    }

    // タイトル等が未指定の場合（連続自動保存モード等）、版元ドットコムから直接取得
    if (!bookData.title) {
      var fetched = isbnScanner_lookupHanmoto_(isbn13);
      if (fetched) {
        bookData.title = bookData.title || fetched.title;
        bookData.author = bookData.author || fetched.author;
        bookData.publisher = bookData.publisher || fetched.publisher;
        bookData.pubdate = bookData.pubdate || fetched.pubdate;
        bookData.cover = bookData.cover || fetched.cover;
      }
    }

    var normalizedBook = {
      isbn: isbn13,
      title: isbnScanner_cleanText_(bookData.title || '（版元ドットコム未掲載・タイトル不明）'),
      author: isbnScanner_cleanText_(bookData.author || ''),
      publisher: isbnScanner_cleanText_(bookData.publisher || ''),
      pubdateRaw: isbnScanner_cleanText_(bookData.pubdate || ''),
      sheetDate: isbnScanner_formatDateForSheet_(bookData.pubdate || ''),
      isoDate: isbnScanner_formatDateForNotion_(bookData.pubdate || ''),
      coverUrl: isbnScanner_cleanText_(bookData.cover || ''),
      hanmotoUrl: 'https://www.hanmoto.com/bd/isbn/' + isbn13
    };

    var saveToSheet = payload.saveToSheet !== false;
    var saveToNotion = payload.saveToNotion !== false;
    var forceSave = payload.force === true;
    var forceBoth = payload.forceBoth === true;
    var includeCover = payload.includeCover === true;

    var props = PropertiesService.getScriptProperties();
    var hasNotionConfig = !!(props.getProperty('NOTION_TOKEN') && props.getProperty('NOTION_DATABASE_ID'));

    // 1. 重複チェック
    var dupStatus = isbnScanner_checkDuplicates_(isbn13, saveToSheet, saveToNotion);
    var sheetDupRow = dupStatus.sheetRow;
    var notionDupPageUrl = dupStatus.notionUrl;

    if (!forceSave && dupStatus.isDuplicate) {
      return isbnScanner_jsonResponse_({
        ok: true,
        status: 'duplicate',
        duplicates: dupStatus.duplicates,
        missingTargets: dupStatus.missingTargets,
        sheetRow: sheetDupRow,
        notionUrl: notionDupPageUrl,
        book: normalizedBook,
        message: 'すでに登録済みです: ' + dupStatus.duplicates.join(' / ')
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
 * エディタから手動実行して「版元ドットコム取得」「シート接続」「Notion接続」を一括確認するテスト関数
 */
function isbnScanner_testConnection() {
  var status = isbnScanner_getConfigStatus_();
  Logger.log('=== 1. 設定ステータス ===');
  Logger.log(JSON.stringify(status, null, 2));

  var sample = isbnScanner_lookupHanmoto_('9784121508805');
  Logger.log('=== 2. 版元ドットコム取得テスト (9784121508805) ===');
  Logger.log(JSON.stringify(sample, null, 2));

  var sheet = isbnScanner_getTargetSheet_();
  Logger.log('=== 3. スプレッドシート接続OK ===');
  Logger.log('シート名「' + sheet.getName() + '」 / 現在の行数: ' + sheet.getLastRow() + '行');

  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('NOTION_TOKEN') && props.getProperty('NOTION_DATABASE_ID')) {
    var schema = isbnScanner_getNotionSchema_(true);
    Logger.log('=== 4. Notion DB接続OK ===');
    Logger.log('DBタイトル: 「' + schema.dbTitle + '」');
    Logger.log('認識された列: ' + JSON.stringify(schema.mapping, null, 2));
  } else {
    Logger.log('=== 4. Notion未設定 ===');
    Logger.log('NOTION_TOKEN と NOTION_DATABASE_ID をスクリプトプロパティに設定してください。');
  }
}

/* ============================================================================
 * 版元ドットコム（https://www.hanmoto.com/bd/isbn/{ISBN13}）解析処理
 * ============================================================================ */

function isbnScanner_lookupHanmoto_(isbn13) {
  var cache = CacheService.getScriptCache();
  var cacheKey = 'hanmoto_book_v1_' + isbn13;
  var cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (e) {}
  }

  var hanmotoUrl = 'https://www.hanmoto.com/bd/isbn/' + encodeURIComponent(isbn13);
  var res = UrlFetchApp.fetch(hanmotoUrl, {
    muteHttpExceptions: true,
    followRedirects: true
  });

  var code = res.getResponseCode();
  if (code === 200) {
    var html = res.getContentText('UTF-8');
    var parsed = isbnScanner_parseHanmotoHtml_(html, isbn13, hanmotoUrl);
    if (parsed) {
      cache.put(cacheKey, JSON.stringify(parsed), ISBN_SCANNER_CONFIG.BOOK_CACHE_SECONDS);
    }
    return parsed;
  }

  // 版元ドットコムWebサイトが早朝メンテナンス等（503等）の場合のみ、版元ドットコム公式ミラーのopenBDで補完
  if (code >= 500) {
    return isbnScanner_lookupOpenBdFallback_(isbn13, hanmotoUrl);
  }

  return null;
}

function isbnScanner_lookupOpenBdFallback_(isbn13, hanmotoUrl) {
  try {
    var res = UrlFetchApp.fetch('https://api.openbd.jp/v1/get?isbn=' + encodeURIComponent(isbn13), {
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return null;
    var arr = JSON.parse(res.getContentText('UTF-8'));
    var data = arr && arr[0];
    if (!data) return null;

    var summary = data.summary || {};
    var onix = data.onix || {};
    var hanmoto = data.hanmoto || {};

    var title = '';
    var td = onix.DescriptiveDetail && onix.DescriptiveDetail.TitleDetail;
    if (td && td.TitleElement) {
      var els = Array.isArray(td.TitleElement) ? td.TitleElement : [td.TitleElement];
      var mainEl = els[0];
      for (var i = 0; i < els.length; i++) {
        if (els[i].TitleElementLevel === '01') {
          mainEl = els[i];
          break;
        }
      }
      if (mainEl && mainEl.TitleText && mainEl.TitleText.content) {
        title = isbnScanner_cleanText_(mainEl.TitleText.content);
        var sub = (mainEl.Subtitle && mainEl.Subtitle.content) ? isbnScanner_cleanText_(mainEl.Subtitle.content) : '';
        if (sub && title.indexOf(sub) === -1) {
          title = title + ' : ' + sub;
        }
      }
    }
    if (!title) title = isbnScanner_cleanText_(summary.title || '');
    if (!title) return null;

    var author = isbnScanner_cleanText_(
      String(summary.author || '')
        .replace(/,\s*\d{4}-\d{0,4}/g, '')
        .replace(/[／\/]\s*(著|編|訳|監修|原作|作|絵|他|ほか)/g, ' ')
        .replace(/,\s*/g, ' ')
    );
    var rawDate = summary.pubdate || hanmoto.dateshuppan || '';

    return {
      isbn: isbn13,
      title: title,
      author: author,
      publisher: isbnScanner_cleanText_(summary.publisher || ''),
      pubdate: isbnScanner_formatDateForSheet_(rawDate),
      cover: isbnScanner_cleanText_(summary.cover || ''),
      hanmotoUrl: hanmotoUrl,
      source: '版元ドットコム (openBDミラー)'
    };
  } catch (e) {
    return null;
  }
}

function isbnScanner_parseHanmotoHtml_(html, isbn13, hanmotoUrl) {
  if (!html) return null;

  var h1Match = html.match(/<h1[^>]*class=["'](?:[^"']*\s)?book-title-block(?:\s[^"']*)?["'][^>]*>([\s\S]*?)<\/h1>/i);
  if (!h1Match || !/class=["'](?:[^"']*\s)?book-title(?:\s[^"']*)?["']/i.test(h1Match[1])) {
    return null;
  }

  // <rt>内にネストされた<span>による閉じタグ誤判定とヨミガナ混入を防ぐため、先に<rt>と<rp>を完全除去する
  var h1NoRuby = h1Match[1]
    .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
    .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '');

  var mainTitle = isbnScanner_stripTagsAndDecode_(
    isbnScanner_firstCapture_(h1NoRuby, /<span[^>]*class=["'](?:[^"']*\s)?book-title(?:\s[^"']*)?["'][^>]*>([\s\S]*?)<\/span>/i)
  );
  var titleSuffix = isbnScanner_stripTagsAndDecode_(
    isbnScanner_firstCapture_(h1NoRuby, /<span[^>]*class=["'](?:[^"']*\s)?book-title-suffix(?:\s[^"']*)?["'][^>]*>([\s\S]*?)<\/span>/i)
  );
  var subTitle = isbnScanner_stripTagsAndDecode_(
    isbnScanner_firstCapture_(h1NoRuby, /<span[^>]*class=["'](?:[^"']*\s)?book-subtitle-text(?:\s[^"']*)?["'][^>]*>([\s\S]*?)<\/span>/i)
  );
  var eachTitle = isbnScanner_stripTagsAndDecode_(
    isbnScanner_firstCapture_(h1NoRuby, /<span[^>]*class=["'](?:[^"']*\s)?book-eachtitle(?:\s[^"']*)?["'][^>]*>([\s\S]*?)<\/span>/i)
  );

  var titleParts = [];
  if (mainTitle) titleParts.push(mainTitle);
  if (titleSuffix) titleParts.push(titleSuffix);
  var title = titleParts.join(' ');

  var subParts = [];
  if (subTitle) subParts.push(subTitle);
  if (eachTitle) subParts.push(eachTitle);
  var subCombined = subParts.join(' ');

  if (subCombined && title.indexOf(subCombined) === -1) {
    title = title ? (title + ' : ' + subCombined) : subCombined;
  }

  if (!title) return null;

  // 著者抽出（book-authors-section 内の data-book-author-name を順序維持で重複除去）
  var authorSection = isbnScanner_firstCapture_(
    html,
    /(<section[^>]*class=["'][^"']*\bbook-authors-section\b[\s\S]*?<\/section>)/i
  ) || html;

  var authorList = [];
  var authorRegex = /data-book-author-name=["']([^"']+)["']/gi;
  var aMatch;
  while ((aMatch = authorRegex.exec(authorSection)) !== null) {
    var name = isbnScanner_cleanText_(isbnScanner_decodeEntities_(aMatch[1]));
    if (name && authorList.indexOf(name) === -1) {
      authorList.push(name);
    }
  }

  // 出版社抽出（発売元ではなく発行元 imprint / hanmoto を優先）
  var pubTag = isbnScanner_firstCapture_(html, /(<div[^>]*class=["'][^"']*\bbook-publishers\b[^>]*>)/i) || '';
  var imprint = isbnScanner_decodeEntities_(isbnScanner_firstCapture_(pubTag, /data-book-imprint=["']([^"']*)["']/i));
  var hanmoto = isbnScanner_decodeEntities_(isbnScanner_firstCapture_(pubTag, /data-book-hanmoto=["']([^"']*)["']/i));
  var publisherAttr = isbnScanner_decodeEntities_(isbnScanner_firstCapture_(pubTag, /data-book-publisher=["']([^"']*)["']/i));
  var publisher = isbnScanner_cleanText_(imprint || hanmoto || publisherAttr);

  // 発売日抽出（書店発売日 date-book-sales ➔ OGP books:release_date ➔ 初版年月日 date-book-publish）
  var salesDate = isbnScanner_firstCapture_(html, /date-book-sales=["']([^"']*)["']/i);
  var metaRelDate = isbnScanner_firstCapture_(html, /<meta\s+property=["']books:release_date["']\s+content=["']([^"']*)["']/i);
  var publishDate = isbnScanner_firstCapture_(html, /date-book-publish=["']([^"']*)["']/i);
  var rawDate = salesDate || metaRelDate || publishDate || '';

  // 書影URL抽出（ロゴ画像を除外）
  var ogImg = isbnScanner_decodeEntities_(
    isbnScanner_firstCapture_(html, /<meta\s+property=["']og:image["']\s+content=["']([^"']*)["']/i)
  );
  var cover = (ogImg && !/logo|noimage/i.test(ogImg)) ? ogImg : '';

  return {
    isbn: isbn13,
    title: title,
    author: authorList.join(' '),
    publisher: publisher,
    pubdate: isbnScanner_formatDateForSheet_(rawDate),
    cover: cover,
    hanmotoUrl: hanmotoUrl || ('https://www.hanmoto.com/bd/isbn/' + isbn13),
    source: '版元ドットコム'
  };
}

function isbnScanner_emptyBook_(isbn13) {
  return {
    isbn: isbn13,
    title: '',
    author: '',
    publisher: '',
    pubdate: '',
    cover: '',
    hanmotoUrl: 'https://www.hanmoto.com/bd/isbn/' + isbn13,
    source: '版元ドットコム（未掲載）'
  };
}

function isbnScanner_firstCapture_(text, regex) {
  if (!text) return '';
  var m = String(text).match(regex);
  return (m && m[1]) ? m[1] : '';
}

function isbnScanner_stripTagsAndDecode_(html) {
  if (!html) return '';
  var noTags = String(html)
    .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
    .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '')
    .replace(/<[^>]+>/g, '');
  return isbnScanner_cleanText_(isbnScanner_decodeEntities_(noTags));
}

function isbnScanner_decodeEntities_(str) {
  if (!str) return '';
  return String(str)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, function(_, dec) { return String.fromCharCode(parseInt(dec, 10)); })
    .replace(/&#x([0-9a-fA-F]+);/g, function(_, hex) { return String.fromCharCode(parseInt(hex, 16)); });
}

/* ============================================================================
 * 重複チェック・スプレッドシート・Notion API連携ヘルパー
 * ============================================================================ */

function isbnScanner_checkDuplicates_(isbn13, checkSheet, checkNotion) {
  var props = PropertiesService.getScriptProperties();
  var hasNotionConfig = !!(props.getProperty('NOTION_TOKEN') && props.getProperty('NOTION_DATABASE_ID'));

  var duplicates = [];
  var sheetDupRow = null;
  if (checkSheet) {
    try {
      sheetDupRow = isbnScanner_findDuplicateInSheet_(isbn13);
      if (sheetDupRow) {
        duplicates.push('スプレッドシート（' + sheetDupRow + '行目）');
      }
    } catch (e) {}
  }

  var notionDupPageUrl = null;
  if (checkNotion && hasNotionConfig) {
    try {
      notionDupPageUrl = isbnScanner_findDuplicateInNotion_(isbn13);
      if (notionDupPageUrl) {
        duplicates.push('Notion DB');
      }
    } catch (e) {}
  }

  var missingTargets = [];
  if (checkSheet && !sheetDupRow) missingTargets.push('sheet');
  if (checkNotion && hasNotionConfig && !notionDupPageUrl) missingTargets.push('notion');

  return {
    isDuplicate: duplicates.length > 0,
    duplicates: duplicates,
    missingTargets: missingTargets,
    sheetRow: sheetDupRow,
    notionUrl: notionDupPageUrl
  };
}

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
    dataSource: 'https://www.hanmoto.com/',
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
      return i + 2;
    }
  }
  return null;
}

function isbnScanner_appendToSheet_(book) {
  var sheet = isbnScanner_getTargetSheet_();
  var nextRow = Math.max(sheet.getLastRow() + 1, 2);
  var isbnCell = sheet.getRange(nextRow, 1);
  isbnCell.setNumberFormat('@');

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

function isbnScanner_extractNotionDatabaseId_(input) {
  if (!input) return '';
  var withoutQuery = String(input).trim().split('?')[0].split('#')[0];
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
        name: (book.isbn || 'cover') + '.jpg',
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

/* ============================================================================
 * ISBN・URL抽出および日付整形ヘルパー
 * ============================================================================ */

/**
 * 版元ドットコムのURLや共有テキストが渡された場合もISBNを抽出して13桁へ正規化
 */
function isbnScanner_extractOrNormalizeIsbn13_(rawInput) {
  if (!rawInput) return '';
  var text = String(rawInput).trim();

  // hanmoto.com/bd/isbn/978... 等からの抽出
  var urlMatch = text.match(/hanmoto\.com\/bd\/isbn\/([0-9Xx\-]+)/i);
  if (urlMatch && urlMatch[1]) {
    var fromUrl = isbnScanner_normalizeToIsbn13_(urlMatch[1]);
    if (fromUrl) return fromUrl;
  }

  // 文中のISBN-13（ハイフン有無）抽出
  var m13 = text.match(/97[89][0-9\-]{10,14}/);
  if (m13) {
    var norm13 = isbnScanner_normalizeToIsbn13_(m13[0]);
    if (norm13) return norm13;
  }

  return isbnScanner_normalizeToIsbn13_(text);
}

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

function isbnScanner_cleanText_(str) {
  if (!str) return '';
  return String(str).replace(/\s+/g, ' ').trim();
}

function isbnScanner_parseDateParts_(raw) {
  if (!raw) return null;
  var s = String(raw).trim();
  if (!s || s === '日付不明') return null;

  var m8 = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m8) return { y: m8[1], m: m8[2], d: m8[3] };

  var m6 = s.match(/^(\d{4})(\d{2})$/);
  if (m6) return { y: m6[1], m: m6[2], d: '01' };

  var mFull = s.match(/(\d{4})\s*[\/\-.\年]\s*(\d{1,2})\s*[\/\-.\月]\s*(\d{1,2})/);
  if (mFull) {
    return {
      y: mFull[1],
      m: ('0' + mFull[2]).slice(-2),
      d: ('0' + mFull[3]).slice(-2)
    };
  }

  var mYm = s.match(/(\d{4})\s*[\/\-.\年]\s*(\d{1,2})/);
  if (mYm) {
    return {
      y: mYm[1],
      m: ('0' + mYm[2]).slice(-2),
      d: '01'
    };
  }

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

/**
 * 初期選択関数 `myFunction` のまま実行ボタンを押した場合でもエラーにならないためのラッパー
 */
function myFunction() {
  return isbnScanner_testConnection();
}

