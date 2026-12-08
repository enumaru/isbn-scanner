/**
 * ============================================================================
 * KindleSync.gs — Amazon Kindle購入履歴・注文メール ➔ Notion DB 自動連携モジュール
 * ============================================================================
 * ・保存先：Notion DB（DB_Reading list）のみ（スプレッドシートには追記しません）
 * ・「表紙」列へ版元ドットコムまたはAmazon高画質書影URLを自動セット
 * ・タイトル＋著者から紙版の13桁ISBN・出版社・発売日（版元ドットコム優先）を逆引き補完
 * ・漫画（コミック）および雑誌を3段階フィルタで自動除外
 */

var KINDLE_SYNC_CONFIG = {
  PROCESSED_IDS_KEY: 'KINDLE_PROCESSED_GMAIL_IDS_V1',
  MAX_STORED_IDS: 300,
  GMAIL_QUERY: 'from:(digital-no-reply@amazon.co.jp OR auto-confirm@amazon.co.jp OR order-update@amazon.co.jp) (Kindle OR デジタル OR コンテンツ)'
};

/**
 * 【調査用】Gmail内のAmazon Kindle関連メールの形式・書名記載有無を確認する関数
 * GASエディタ上部で `kindle_inspectGmailOrders` を選択して「実行」してください。
 */
function kindle_inspectGmailOrders() {
  var queries = [
    'from:digital-no-reply@amazon.co.jp',
    'from:auto-confirm@amazon.co.jp Kindle',
    'from:amazon.co.jp ("Kindle" OR "デジタル注文" OR "コンテンツと端末の管理")'
  ];

  for (var qIdx = 0; qIdx < queries.length; qIdx++) {
    var q = queries[qIdx];
    var threads = GmailApp.search(q, 0, 5);
    Logger.log('=== クエリ [' + q + '] ヒット件数: ' + threads.length + ' ===');

    for (var i = 0; i < threads.length; i++) {
      var msgs = threads[i].getMessages();
      var msg = msgs[0];
      var plain = msg.getPlainBody() || '';
      var html = msg.getBody() || '';
      var parsedItems = kindle_extractBooksFromEmail_(msg);

      // HTML内のdp/ASINやgp/product/ASINパターンを確認
      var asinLinks = [];
      var linkRe = /(?:dp|gp\/product|d)\/(B0[0-9A-Z]{8})/gi;
      var m;
      while ((m = linkRe.exec(html + '\n' + plain)) !== null) {
        if (asinLinks.indexOf(m[1].toUpperCase()) === -1) {
          asinLinks.push(m[1].toUpperCase());
        }
      }

      // 個人情報を除いた本文先頭・書籍周辺の抜粋
      var cleanedSnippet = plain
        .replace(/注文番号[^\r\n]*/g, '[注文番号省略]')
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
        .replace(/\s+/g, ' ')
        .slice(0, 450);

      Logger.log(JSON.stringify({
        date: Utilities.formatDate(msg.getDate(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
        from: msg.getFrom(),
        subject: msg.getSubject(),
        detectedAsins: asinLinks,
        extractedBooks: parsedItems,
        plainSnippet: cleanedSnippet
      }, null, 2));
    }
  }
}

/**
 * 【定期自動実行用】GmailのKindle注文メールから未処理の書籍を検出し、漫画・雑誌を除いてNotionへ追加
 */
function kindle_syncFromGmail(maxThreads) {
  var limit = maxThreads || 15;
  var props = PropertiesService.getScriptProperties();
  var processedRaw = props.getProperty(KINDLE_SYNC_CONFIG.PROCESSED_IDS_KEY) || '[]';
  var processedIds = [];
  try {
    processedIds = JSON.parse(processedRaw);
  } catch (e) {
    processedIds = [];
  }

  var threads = GmailApp.search(KINDLE_SYNC_CONFIG.GMAIL_QUERY, 0, limit);
  var summary = {
    checkedMessages: 0,
    saved: [],
    skippedDuplicate: [],
    excludedComicMagazine: [],
    noBookFoundInMail: 0
  };

  // 古い順から処理するため逆順ループ
  for (var i = threads.length - 1; i >= 0; i--) {
    var msgs = threads[i].getMessages();
    for (var j = 0; j < msgs.length; j++) {
      var msg = msgs[j];
      var msgId = msg.getId();
      if (processedIds.indexOf(msgId) !== -1) continue;

      summary.checkedMessages++;
      var extracted = kindle_extractBooksFromEmail_(msg);
      if (!extracted || extracted.length === 0) {
        summary.noBookFoundInMail++;
        processedIds.push(msgId);
        continue;
      }

      var batchRes = kindle_processAndSaveBooks_(extracted, { dryRun: false });
      summary.saved = summary.saved.concat(batchRes.saved);
      summary.skippedDuplicate = summary.skippedDuplicate.concat(batchRes.duplicates);
      summary.excludedComicMagazine = summary.excludedComicMagazine.concat(batchRes.excluded);

      processedIds.push(msgId);
    }
  }

  if (processedIds.length > KINDLE_SYNC_CONFIG.MAX_STORED_IDS) {
    processedIds = processedIds.slice(processedIds.length - KINDLE_SYNC_CONFIG.MAX_STORED_IDS);
  }
  props.setProperty(KINDLE_SYNC_CONFIG.PROCESSED_IDS_KEY, JSON.stringify(processedIds));

  Logger.log('=== Gmail Kindle同期結果 ===\n' + JSON.stringify(summary, null, 2));
  return summary;
}

/**
 * 【24時間おき（1日1回）の自動同期トリガーを設定】
 * 一度実行すると、以後24時間ごとに `kindle_syncFromGmail` がバックグラウンドで自動実行されます。
 */
function kindle_setupDailyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'kindle_syncFromGmail') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('kindle_syncFromGmail')
    .timeBased()
    .everyDays(1)
    .create();
  Logger.log('✅ 24時間おき（1日1回）の Gmail Kindle自動同期トリガーを設定しました。');
}

/**
 * Webアプリ（ブックマークレット / Kindle一括取込画面）からのPOSTアクションハンドラ
 */
function kindle_handleWebAction_(action, payload) {
  var items = Array.isArray(payload.items) ? payload.items : [];

  if (action === 'kindle_classify') {
    // Notion書き込み前の高速プレビュー分類（Amazon公式mangaフラグ＋タイトル・著者による漫画・雑誌自動仕分け）
    var classified = items.map(function(item) {
      var check = kindle_checkItemExclusion_(item);
      return {
        asin: String(item.asin || '').trim(),
        title: isbnScanner_cleanText_(item.title || ''),
        author: kindle_cleanKindleAuthor_(item.author || ''),
        cover: kindle_upgradeAmazonImageUrl_(item.cover || ''),
        acquiredDate: item.acquiredDate || '',
        isMangaFlag: item.isMangaFlag === true,
        resourceType: item.resourceType || '',
        excluded: check.excluded,
        excludeReason: check.reason || ''
      };
    });
    return { ok: true, items: classified };
  }

  if (action === 'kindle_import') {
    // 選択されたKindle本を書誌逆引き＋漫画/雑誌精密除外＋重複チェックのうえNotion DBのみへ保存
    var result = kindle_processAndSaveBooks_(items, {
      dryRun: payload.dryRun === true,
      skipFilter: payload.skipFilter === true
    });
    return {
      ok: true,
      saved: result.saved,
      duplicates: result.duplicates,
      excluded: result.excluded,
      errors: result.errors
    };
  }

  if (action === 'kindle_sync_gmail') {
    var syncRes = kindle_syncFromGmail(payload.maxThreads || 10);
    return { ok: true, summary: syncRes };
  }

  return { ok: false, error: '未対応のKindle actionです: ' + action };
}

/* ============================================================================
 * 1. Gmail 注文確認メールからの書籍情報（書名・著者・ASIN・表紙）抽出
 * ============================================================================ */

function kindle_extractBooksFromEmail_(msg) {
  var subject = msg.getSubject() || '';
  var plain = msg.getPlainBody() || '';
  var html = msg.getBody() || '';
  var mailDate = Utilities.formatDate(msg.getDate(), 'Asia/Tokyo', 'yyyy/MM/dd');

  var books = [];
  var seenKeys = {};

  // パターンA: HTML内のAmazon商品リンク（ASIN B0... とアンカーテキスト書名）から抽出
  // Amazon注文メールでは同じASINに対して画像リンクとテキストリンクが並ぶため、テキストを持つリンクを優先抽出
  var anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var aMatch;
  while ((aMatch = anchorRe.exec(html)) !== null) {
    var href = isbnScanner_decodeEntities_(aMatch[1]);
    var decodedHref = href;
    try {
      // AmazonメールのトラッキングURL (gp/r.html?...U=https%3A%2F%2Fwww.amazon.co.jp%2Fdp%2FB0...) を展開
      var uParam = href.match(/[?&]U=([^&]+)/);
      if (uParam && uParam[1]) {
        decodedHref = decodeURIComponent(uParam[1]);
      }
    } catch (e) {}

    var asinMatch = decodedHref.match(/(?:\/dp\/|\/gp\/product\/|\/d\/)(B0[0-9A-Z]{8})\b/i);
    if (!asinMatch) continue;

    var asin = asinMatch[1].toUpperCase();
    var innerHtml = aMatch[2] || '';
    var textTitle = isbnScanner_stripTagsAndDecode_(innerHtml);

    // ボタン文言やURLそのものは除外
    if (!textTitle || textTitle.length < 2) continue;
    if (/^(注文の詳細|コンテンツと端末の管理|Kindle本を読む|レビューを書く|詳細を見る|こちら|Amazon\.co\.jp)/i.test(textTitle)) {
      continue;
    }
    if (/^https?:\/\//i.test(textTitle)) continue;

    if (!seenKeys[asin]) {
      seenKeys[asin] = true;
      books.push({
        asin: asin,
        title: textTitle,
        author: '',
        cover: kindle_findCoverNearAsinInHtml_(html, asin),
        acquiredDate: mailDate
      });
    }
  }

  // パターンB: 件名「Amazon.co.jpでのご注文「〇〇」」やプレーンテキストからのフォールバック抽出
  if (books.length === 0) {
    // プレーンテキストの「商品名 / 販売: ...」ブロック解析
    var lines = plain.split(/\r?\n/).map(function(l) { return l.trim(); });
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      // 例: [Kindle版] が付く行や、直後に「販売: Amazon Services International」がある行
      if (/\[Kindle版\]|Kindle版（電子書籍）/.test(line)) {
        var cleanT = line.replace(/\[Kindle版\]|Kindle版（電子書籍）/g, '').trim();
        if (cleanT && cleanT.length >= 2 && !seenKeys[cleanT]) {
          seenKeys[cleanT] = true;
          var nextAuthor = '';
          if (i + 1 < lines.length && lines[i + 1].length < 40 && !/^(販売|価格|￥|¥|数量|注文)/.test(lines[i + 1])) {
            nextAuthor = lines[i + 1];
          }
          books.push({
            asin: '',
            title: cleanT,
            author: nextAuthor,
            cover: '',
            acquiredDate: mailDate
          });
        }
      }
    }
  }

  // パターンC: 件名に書名が含まれる場合（例: Amazon.co.jp ご注文の確認 「...」）
  if (books.length === 0) {
    var subjBook = subject.match(/「([^」]{2,120})」/);
    if (subjBook && subjBook[1] && !/注文|配送|支払い/.test(subjBook[1])) {
      books.push({
        asin: '',
        title: subjBook[1].trim(),
        author: '',
        cover: '',
        acquiredDate: mailDate
      });
    }
  }

  return books;
}

function kindle_findCoverNearAsinInHtml_(html, asin) {
  if (!html || !asin) return '';
  var idx = html.indexOf(asin);
  if (idx === -1) return '';
  var windowHtml = html.slice(Math.max(0, idx - 1200), Math.min(html.length, idx + 1200));
  var imgMatch = windowHtml.match(/https:\/\/m\.media-amazon\.com\/images\/I\/[^"'\s>]+/i);
  return imgMatch ? kindle_upgradeAmazonImageUrl_(imgMatch[0]) : '';
}

function kindle_upgradeAmazonImageUrl_(url) {
  if (!url) return '';
  // サムネイル修飾子 (._SY160_. / ._SX300_QL70_. 等) を除去して高解像度書影にする
  return String(url)
    .trim()
    .replace(/\._[A-Z0-9,_]+_\.(jpg|jpeg|png|webp)/i, '.$1');
}

/* ============================================================================
 * 2. 漫画（コミック）・雑誌 3段階除外フィルタ
 * ============================================================================ */

function kindle_cleanKindleAuthor_(rawAuthor) {
  if (!rawAuthor) return '';
  var s = Array.isArray(rawAuthor) ? rawAuthor.join(' ') : String(rawAuthor);
  return isbnScanner_cleanText_(
    s.replace(/:\s*(?=,|$|\s)/g, ' ')
     .replace(/：/g, ' ')
     .replace(/ほか|他$/g, '')
     .replace(/\([^)]*(?:著|訳|編|監修)[^)]*\)/g, '')
     .replace(/（[^）]*(?:著|訳|編|監修)[^）]*）/g, '')
  );
}

function kindle_checkItemExclusion_(item) {
  if (!item) return { excluded: true, reason: 'データなし' };
  if (item.isMangaFlag === true) {
    return { excluded: true, reason: 'Kindleコミック属性(mangaOrComicAsin)' };
  }
  var rt = String(item.resourceType || '').toUpperCase();
  if (rt === 'MANGA' || rt === 'COMIC') {
    return { excluded: true, reason: 'Kindleコミック種別' };
  }
  if (rt === 'MAGAZINE' || rt === 'NEWSPAPER' || rt === 'PERIODICAL') {
    return { excluded: true, reason: 'Kindle雑誌・定期刊行物種別' };
  }
  return kindle_checkTitleExclusion_(item.title || '', item.author || '');
}

function kindle_checkTitleExclusion_(rawTitle, rawAuthor) {
  var title = String(rawTitle || '').trim();
  var author = String(rawAuthor || '').trim();
  if (!title) return { excluded: true, reason: 'タイトル空欄' };

  // 1) 雑誌の明確な特徴
  var magazinePatterns = [
    /[\[【（(]\s*雑誌\s*[\]】）)]/i,
    /\d{4}年\s*\d{1,2}月号/,
    /\d{4}年\s*\d{1,2}月\s*\d{1,2}日号/,
    /\b20\d{2}\s*[\/.\-]\s*\d{1,2}月号/,
    /\d{1,2}\s*[\/／]\s*\d{1,2}\s*(?:・\s*\d{1,2}\s*[\/／]\s*\d{1,2}\s*)?合併号/,
    /\d{1,2}\s*[\/／]\s*\d{1,2}号/,
    /(?:^|[\s　【\[])(?:週刊|隔週刊|月刊|季刊|別冊|増刊)\s*[^\s　]+.*(?:号|Vol\.|20\d{2})/i,
    /[\[【（(][^\]】）)]*(?:ムック|MOOK|マガジンハウスムック|日経BPムック|宝島社ブランドムック)[^\]】）)]*[\]】）)]/i
  ];
  for (var m = 0; m < magazinePatterns.length; m++) {
    if (magazinePatterns[m].test(title)) {
      return { excluded: true, reason: '雑誌判定' };
    }
  }

  // 2) 漫画・コミックレーベルおよび分冊/単話表記
  var comicPatterns = [
    /コミックス|コミック|COMICS|COMIX/i,
    /[\[【（(][^\]】）)]*(?:マンガ|まんが|漫画|劇画|タテヨミ|単話|分冊版|プチキス|マイクロ)[^\]】）)]*[\]】）)]/i,
    /【(?:単話|分冊版|描き下ろし|フルカラー|コミック版)】/,
    /[\[【（(][^\]】）)]*(?:ジャンプ|サンデー|マガジンKC|アフタヌーン|モーニング|イブニング|ヤングアニマル|花とゆめ|マーガレット|りぼん|ちゃお|ガンガン|ハルタ|HARTA|バンブー|MFC|ビーム|ガルド|ゼノン|チャンピオン|アクション|スピリッツ|スペリオール|ビッグコミック|ヤンマガ|ヤンジャン)[^\]】）)]*[\]】）)]/i
  ];
  for (var c = 0; c < comicPatterns.length; c++) {
    if (comicPatterns[c].test(title)) {
      return { excluded: true, reason: '漫画・コミックレーベル判定' };
    }
  }

  return { excluded: false, reason: '' };
}

/* ============================================================================
 * 3. 書誌情報の逆引き補完（NDL Search ➔ 版元ドットコム）＆精密分類
 * ============================================================================ */

function kindle_cleanTitleForLookup_(rawTitle) {
  return String(rawTitle || '')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:[^)]*(?:文庫|新書|ブックス|選書|叢書|ノベルス|ノベルズ|出版|書店|社|Kindle|電子書籍|版)[^)]*)\)/gi, ' ')
    .replace(/（(?:[^）]*(?:文庫|新書|ブックス|選書|叢書|ノベルス|ノベルズ|出版|書店|社|Kindle|電子書籍|版)[^）]*)）/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function kindle_cleanDisplayTitle_(rawTitle) {
  // Kindle特有の末尾レーベル括弧「(講談社文庫)」「【Kindle限定特典付】」等をスッキリ整形
  return String(rawTitle || '')
    .replace(/\[Kindle版\]/gi, '')
    .replace(/【[^】]*(?:特典|Kindle|電子書籍|キャンペーン|期間限定)[^】]*】/gi, '')
    .replace(/\s*\((?:[^)]*(?:文庫|新書|ブックス|選書|叢書|ノベルス|ノベルズ|単行本)[^)]*)\)\s*$/gi, '')
    .replace(/\s*（(?:[^）]*(?:文庫|新書|ブックス|選書|叢書|ノベルス|ノベルズ|単行本)[^）]*)）\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * タイトル＋著者から国会図書館サーチと版元ドットコムを照会し、
 * ①漫画・雑誌の精密除外判定 と ②紙版13桁ISBN・出版社・発売日・書影の補完 を行う
 */
function kindle_resolveAndEnrichBook_(rawItem, skipFilter) {
  var rawTitle = isbnScanner_cleanText_(rawItem.title || '');
  var rawAuthor = kindle_cleanKindleAuthor_(rawItem.author || '');
  var asin = String(rawItem.asin || '').trim().toUpperCase();
  var amazonCover = kindle_upgradeAmazonImageUrl_(rawItem.cover || '');

  if (!skipFilter) {
    var fastCheck = kindle_checkItemExclusion_(rawItem);
    if (fastCheck.excluded) {
      return { excluded: true, reason: fastCheck.reason, title: rawTitle, asin: asin };
    }
  }

  var searchTitle = kindle_cleanTitleForLookup_(rawTitle);
  var mainSegment = searchTitle.split(/[\s　:：―ー\-〜～]+/)[0] || searchTitle;
  var primaryAuthor = rawAuthor.split(/[,、\/／\s　]+/)[0] || '';

  var ndlMatch = kindle_searchNdlForBook_(searchTitle, mainSegment, primaryAuthor);

  // NDL上で該当タイトル＋著者のレコードが「雑誌」または「漫画(NDC 726.1)のみ」だった場合は除外
  if (!skipFilter && ndlMatch && ndlMatch.isComicOrMagazineOnly) {
    return {
      excluded: true,
      reason: ndlMatch.excludeReason || '書誌分類（漫画・雑誌）',
      title: rawTitle,
      asin: asin
    };
  }

  var paperIsbn13 = (ndlMatch && ndlMatch.isbn13) ? ndlMatch.isbn13 : '';
  var hanmotoBook = null;

  if (paperIsbn13) {
    // 版元ドットコムから詳細書誌（書店発売日・発行元・書影）＋Cコード/ジャンル確認
    var hmCheck = kindle_fetchHanmotoWithGenre_(paperIsbn13);
    if (!skipFilter && hmCheck && hmCheck.isComicOrMagazine) {
      return {
        excluded: true,
        reason: '版元ドットコム分類（' + hmCheck.genreReason + '）',
        title: rawTitle,
        asin: asin
      };
    }
    if (hmCheck && hmCheck.book) {
      hanmotoBook = hmCheck.book;
    }
  }

  var finalIsbnOrAsin = paperIsbn13 || asin;
  var finalTitle = (hanmotoBook && hanmotoBook.title)
    ? hanmotoBook.title
    : kindle_cleanDisplayTitle_(rawTitle);
  var finalAuthor = (hanmotoBook && hanmotoBook.author)
    ? hanmotoBook.author
    : (rawAuthor || (ndlMatch && ndlMatch.author) || '');
  var finalPublisher = (hanmotoBook && hanmotoBook.publisher)
    ? hanmotoBook.publisher
    : ((ndlMatch && ndlMatch.publisher) || '');
  var finalPubdate = (hanmotoBook && hanmotoBook.pubdate)
    ? hanmotoBook.pubdate
    : ((ndlMatch && ndlMatch.pubdate) || isbnScanner_formatDateForSheet_(rawItem.pubdate || ''));
  var finalCover = (hanmotoBook && hanmotoBook.cover)
    ? hanmotoBook.cover
    : (amazonCover || (paperIsbn13 ? ('https://ndlsearch.ndl.go.jp/thumbnail/' + paperIsbn13 + '.jpg') : ''));

  return {
    excluded: false,
    asin: asin,
    paperIsbn13: paperIsbn13,
    isbn: finalIsbnOrAsin,
    title: finalTitle,
    rawTitle: rawTitle,
    author: finalAuthor,
    publisher: finalPublisher,
    pubdate: finalPubdate,
    isoDate: isbnScanner_formatDateForNotion_(finalPubdate),
    sheetDate: isbnScanner_formatDateForSheet_(finalPubdate),
    coverUrl: finalCover
  };
}

function kindle_searchNdlForBook_(fullCleanTitle, mainTitle, primaryAuthor) {
  var candidateQueries = [];
  if (fullCleanTitle) {
    candidateQueries.push({ t: fullCleanTitle, a: primaryAuthor });
  }
  if (mainTitle && mainTitle !== fullCleanTitle && mainTitle.length >= 2) {
    candidateQueries.push({ t: mainTitle, a: primaryAuthor });
  }
  if (primaryAuthor && mainTitle && mainTitle.length >= 4) {
    // 外国人著者表記ゆれ（マシュー・サイド vs サイド, マシュー 等）対策として書名単独検索もフォールバック用意
    candidateQueries.push({ t: fullCleanTitle || mainTitle, a: '' });
  }

  var nsDc = XmlService.getNamespace('dc', 'http://purl.org/dc/elements/1.1/');
  var nsDcterms = XmlService.getNamespace('dcterms', 'http://purl.org/dc/terms/');
  var nsDcndl = XmlService.getNamespace('dcndl', 'http://ndl.go.jp/dcndl/terms/');
  var nsXsi = XmlService.getNamespace('xsi', 'http://www.w3.org/2001/XMLSchema-instance');

  for (var q = 0; q < candidateQueries.length; q++) {
    var queryObj = candidateQueries[q];
    var url = 'https://ndlsearch.ndl.go.jp/api/opensearch?cnt=15&title=' + encodeURIComponent(queryObj.t);
    if (queryObj.a) {
      url += '&creator=' + encodeURIComponent(queryObj.a);
    }

    var res;
    try {
      res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    } catch (e) {
      continue;
    }
    if (res.getResponseCode() !== 200) continue;

    var doc;
    try {
      doc = XmlService.parse(res.getContentText('UTF-8'));
    } catch (e) {
      continue;
    }

    var channel = doc.getRootElement().getChild('channel');
    if (!channel) continue;
    var items = channel.getChildren('item');
    if (!items || items.length === 0) continue;

    var normalBooks = [];
    var comicCount = 0;
    var magazineCount = 0;

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var cat = item.getChildText('category') || '';
      var series = item.getChildText('seriesTitle', nsDcndl) || '';
      var itemTitle = item.getChildText('title') || '';

      if (cat === '雑誌') {
        magazineCount++;
        continue;
      }
      if (cat !== '図書') continue;

      // NDC分類とシリーズ名で漫画判定（小説のコミカライズ版を誤選択しないため分離）
      var subjects = item.getChildren('subject', nsDc) || [];
      var isComicRecord = /コミックス|コミック|COMICS|COMIX|漫画|マンガ/i.test(series);
      for (var s = 0; s < subjects.length; s++) {
        var sVal = subjects[s].getText() || '';
        var sType = subjects[s].getAttribute('type', nsXsi);
        if (sType && /NDC/i.test(sType.getValue()) && /^726\.1/.test(sVal)) {
          isComicRecord = true;
        }
      }

      if (isComicRecord) {
        comicCount++;
        continue;
      }

      // ISBN抽出
      var ids = item.getChildren('identifier', nsDc) || [];
      var isbn13 = '';
      for (var k = 0; k < ids.length; k++) {
        var idType = ids[k].getAttribute('type', nsXsi);
        if (idType && /ISBN/i.test(idType.getValue())) {
          isbn13 = isbnScanner_normalizeToIsbn13_(ids[k].getText());
          if (isbn13) break;
        }
      }
      if (!isbn13) continue;

      var pubs = item.getChildren('publisher', nsDc);
      var pub = (pubs && pubs.length > 0) ? isbnScanner_cleanText_(pubs[0].getText()) : '';
      var creators = item.getChildren('creator', nsDc) || [];
      var authList = [];
      for (var cr = 0; cr < creators.length; cr++) {
        var cn = String(creators[cr].getText() || '').replace(/,\s*\d{4}-\d{0,4}/g, '').replace(/,\s*/g, ' ').trim();
        if (cn && authList.indexOf(cn) === -1) authList.push(cn);
      }
      var issued = item.getChildText('issued', nsDcterms) || item.getChildText('date', nsDc) || '';

      normalBooks.push({
        isbn13: isbn13,
        title: itemTitle,
        author: authList.join(' '),
        publisher: pub,
        pubdate: isbnScanner_formatDateForSheet_(issued)
      });
    }

    if (normalBooks.length > 0) {
      return normalBooks[0];
    }
    if (comicCount > 0 && normalBooks.length === 0) {
      return { isComicOrMagazineOnly: true, excludeReason: '国会図書館分類：漫画（NDC 726.1）' };
    }
    if (magazineCount > 0 && normalBooks.length === 0) {
      return { isComicOrMagazineOnly: true, excludeReason: '国会図書館分類：雑誌' };
    }
  }

  return null;
}

function kindle_fetchHanmotoWithGenre_(isbn13) {
  var hanmotoUrl = 'https://www.hanmoto.com/bd/isbn/' + encodeURIComponent(isbn13);
  try {
    var res = UrlFetchApp.fetch(hanmotoUrl, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() === 200) {
      var html = res.getContentText('UTF-8');
      var genre = isbnScanner_firstCapture_(html, /itemprop=["']genre["']\s+content=["']([^"']*)["']/i);
      var ccode = isbnScanner_firstCapture_(html, /data-book-ccode=["']([0-9]{4})["']/i);
      var magCode = isbnScanner_firstCapture_(html, /data-book-jpmagazine=["']([^"']+)["']/i);

      if (genre === 'コミック' || genre === '雑誌' || magCode) {
        return { isComicOrMagazine: true, genreReason: genre || '雑誌コード' };
      }
      if (ccode && (ccode.charAt(1) === '9' || ccode.slice(2, 4) === '79')) {
        return { isComicOrMagazine: true, genreReason: 'Cコード(' + ccode + ':コミック)' };
      }

      var parsed = isbnScanner_parseHanmotoHtml_(html, isbn13, hanmotoUrl);
      if (parsed) {
        return { isComicOrMagazine: false, book: parsed };
      }
    } else if (res.getResponseCode() >= 500) {
      var fb = isbnScanner_lookupOpenBdFallback_(isbn13, hanmotoUrl);
      if (fb) return { isComicOrMagazine: false, book: fb };
    }
  } catch (e) {}
  return null;
}

/* ============================================================================
 * 4. Notion DB 重複照会（ISBN13・ASIN・タイトル一致）＆ Notion専用保存
 * ============================================================================ */

function kindle_findDuplicateInNotion_(book) {
  // 1) 13桁紙版ISBNでの重複チェック
  if (book.paperIsbn13) {
    var byIsbn = isbnScanner_findDuplicateInNotion_(book.paperIsbn13);
    if (byIsbn) return byIsbn;
  }

  var schema = isbnScanner_getNotionSchema_(false);
  var m = schema.mapping;
  var orFilters = [];

  // 2) ASIN（B0...）での重複チェック（例：既に B0957B1LD5 で登録済みの場合）
  if (book.asin && m.isbn && m.isbn.type === 'rich_text') {
    orFilters.push({
      property: m.isbn.name,
      rich_text: { equals: book.asin }
    });
  }

  // 3) タイトル前方一致での重複チェック（既にASINで登録済みの本が紙版ISBNに解決された場合の二重登録を防止）
  var baseTitle = String(book.title || '').split(/\s*[:：]\s*/)[0].trim();
  if (baseTitle && baseTitle.length >= 2 && m.title) {
    orFilters.push({
      property: m.title.name,
      title: { contains: baseTitle }
    });
  }

  if (orFilters.length === 0) return null;

  var res = isbnScanner_notionRequest_('/databases/' + schema.dbId + '/query', 'post', {
    filter: orFilters.length === 1 ? orFilters[0] : { or: orFilters },
    page_size: 15
  });

  var normTarget = kindle_normalizeTitleForCompare_(baseTitle);
  var results = res.results || [];
  for (var i = 0; i < results.length; i++) {
    var page = results[i];

    // ASIN完全一致チェック
    if (book.asin && m.isbn && page.properties[m.isbn.name]) {
      var pIsbn = page.properties[m.isbn.name];
      if (pIsbn.type === 'rich_text') {
        var txt = (pIsbn.rich_text || []).map(function(r) { return r.plain_text || ''; }).join('').trim().toUpperCase();
        if (txt === book.asin) {
          return page.url || ('https://www.notion.so/' + String(page.id).replace(/-/g, ''));
        }
      }
    }

    // タイトル正規化一致チェック
    if (normTarget && m.title && page.properties[m.title.name]) {
      var pTitle = page.properties[m.title.name];
      var existingTitle = (pTitle.title || []).map(function(r) { return r.plain_text || ''; }).join('');
      var existingBase = existingTitle.split(/\s*[:：]\s*/)[0];
      if (kindle_normalizeTitleForCompare_(existingBase) === normTarget) {
        return page.url || ('https://www.notion.so/' + String(page.id).replace(/-/g, ''));
      }
    }
  }

  return null;
}

function kindle_normalizeTitleForCompare_(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/[\s　・:：―ー\-〜～！!？?「」『』（）()【】\[\]]+/g, '');
}

function kindle_processAndSaveBooks_(rawItems, opts) {
  var options = opts || {};
  var out = {
    saved: [],
    duplicates: [],
    excluded: [],
    errors: []
  };

  for (var i = 0; i < rawItems.length; i++) {
    var item = rawItems[i];
    try {
      var enriched = kindle_resolveAndEnrichBook_(item, options.skipFilter === true);
      if (enriched.excluded) {
        out.excluded.push({
          asin: enriched.asin,
          title: enriched.title,
          reason: enriched.reason
        });
        continue;
      }

      var dupUrl = kindle_findDuplicateInNotion_(enriched);
      if (dupUrl) {
        out.duplicates.push({
          isbn: enriched.isbn,
          asin: enriched.asin,
          title: enriched.title,
          notionUrl: dupUrl
        });
        continue;
      }

      if (!options.dryRun) {
        // Kindle連携では常に「表紙」列（includeCover = true）をONにしてNotion DBのみへ追記
        var createdUrl = isbnScanner_appendToNotion_(enriched, true);
        out.saved.push({
          isbn: enriched.isbn,
          asin: enriched.asin,
          title: enriched.title,
          author: enriched.author,
          publisher: enriched.publisher,
          pubdate: enriched.sheetDate,
          notionUrl: createdUrl
        });
      } else {
        out.saved.push(enriched);
      }
    } catch (err) {
      out.errors.push({
        title: item && item.title ? item.title : '',
        error: String(err && err.message ? err.message : err)
      });
    }
  }

  return out;
}
