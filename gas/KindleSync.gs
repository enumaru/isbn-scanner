/**
 * ============================================================================
 * KindleSync.gs — Amazon Kindle購入履歴・注文メール ➔ Notion DB 自動連携モジュール
 * ============================================================================
 * ・保存先：Notion DB（DB_Reading list）のみ（スプレッドシートには追記しません）
 * ・「表紙」列へ版元ドットコムまたはAmazon高画質書影URLを自動セット
 * ・タイトル＋著者から紙版の13桁ISBN・出版社・発売日（版元ドットコム優先）を逆引き補完
 * ・漫画（コミック）および雑誌を3段階フィルタで自動除外
 * ・定期同期：GAS左メニュー「⏰ トリガー」から `kindle_syncFromGmail` を「日付ベースのタイマー（24時間おき）」に設定
 */

var KINDLE_SYNC_CONFIG = {
  PROCESSED_IDS_KEY: 'KINDLE_PROCESSED_GMAIL_IDS_V1',
  MAX_STORED_IDS: 400,
  // 物理商品(auto-confirm@amazon.co.jp)を除外し、Kindleデジタル注文専用アドレスのみを対象にする
  GMAIL_QUERY: 'from:digital-no-reply@amazon.co.jp'
};

/**
 * 【調査・抽出確認用】Gmail内のKindleデジタル注文メールから抽出される書籍と漫画除外判定をテスト表示（Notionへの書き込みなし）
 */
function kindle_inspectGmailOrders() {
  var threads = GmailApp.search(KINDLE_SYNC_CONFIG.GMAIL_QUERY, 0, 8);
  Logger.log('=== Kindle注文メール検出スレッド数: ' + threads.length + ' ===');

  for (var i = 0; i < threads.length; i++) {
    var msg = threads[i].getMessages()[0];
    var parsedItems = kindle_extractBooksFromEmail_(msg);
    var preview = parsedItems.map(function(it) {
      var check = kindle_checkItemExclusion_(it);
      return {
        asin: it.asin,
        title: it.title,
        hasCover: !!it.cover,
        excluded: check.excluded,
        excludeReason: check.reason || '✅ 取込対象（一般書籍）'
      };
    });

    Logger.log(JSON.stringify({
      date: Utilities.formatDate(msg.getDate(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
      subject: msg.getSubject(),
      extractedCount: preview.length,
      items: preview
    }, null, 2));
  }
}

/**
 * 【24時間おき定期実行用】GmailのKindle注文メールから未処理の書籍を検出し、漫画・雑誌を除いてNotionへ追加
 */
function kindle_syncFromGmail(maxThreads) {
  var limit = (typeof maxThreads === 'number' && maxThreads > 0) ? maxThreads : 20;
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
 * Webアプリ（ブックマークレット / Kindle一括取込画面）からのPOSTアクションハンドラ
 */
function kindle_handleWebAction_(action, payload) {
  var items = Array.isArray(payload.items) ? payload.items : [];

  if (action === 'kindle_classify') {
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
    var syncRes = kindle_syncFromGmail(payload.maxThreads || 20);
    return { ok: true, summary: syncRes };
  }

  return { ok: false, error: '未対応のKindle actionです: ' + action };
}

/* ============================================================================
 * 1. Gmail 注文確認メール（digital-no-reply@amazon.co.jp）からの書籍抽出
 * ============================================================================ */

function kindle_extractBooksFromEmail_(msg) {
  var fromAddr = String(msg.getFrom() || '');
  // 物理商品の注文メール（auto-confirm@amazon.co.jp等）は対象外
  if (fromAddr.toLowerCase().indexOf('digital-no-reply@amazon.co.jp') === -1) {
    return [];
  }

  var plain = msg.getPlainBody() || '';
  var html = msg.getBody() || '';
  var mailDate = Utilities.formatDate(msg.getDate(), 'Asia/Tokyo', 'yyyy/MM/dd');

  var books = [];
  var seenKeys = {};

  // パターン1（Amazon.co.jp現行デジタル注文メール標準形式・複数冊まとめ買い完全対応）:
  // "My alt (https://www.amazon.co.jp/dp/B0FCV997XS/ref=TE_DP) そして誰もゆとらなくなった (文春文庫) 販売者: 株式会社 文藝春秋"
  var dpBlockRe = /\(https?:\/\/www\.amazon\.co\.jp\/(?:dp|gp\/product|d)\/(B0[0-9A-Z]{8})[^\)]*\)\s*([\s\S]+?)\s*販売者:/gi;
  var pMatch;
  while ((pMatch = dpBlockRe.exec(plain)) !== null) {
    var asin1 = pMatch[1].toUpperCase();
    var title1 = isbnScanner_cleanText_(pMatch[2]);
    if (title1 && title1.length >= 2 && !seenKeys[asin1]) {
      seenKeys[asin1] = true;
      books.push({
        asin: asin1,
        title: title1,
        author: '',
        cover: kindle_findCoverNearAsinInHtml_(html, asin1),
        acquiredDate: mailDate
      });
    }
  }

  // パターン2（HTMLアンカーテキストに書名が入っている旧/別テンプレート用フォールバック）
  if (books.length === 0) {
    var anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    var aMatch;
    while ((aMatch = anchorRe.exec(html)) !== null) {
      var href = isbnScanner_decodeEntities_(aMatch[1]);
      var decodedHref = href;
      try {
        var uParam = href.match(/[?&]U=([^&]+)/);
        if (uParam && uParam[1]) {
          decodedHref = decodeURIComponent(uParam[1]);
        }
      } catch (e) {}

      var asinMatch = decodedHref.match(/(?:\/dp\/|\/gp\/product\/|\/d\/)(B0[0-9A-Z]{8})\b/i);
      if (!asinMatch) continue;

      var asin2 = asinMatch[1].toUpperCase();
      var textTitle = isbnScanner_stripTagsAndDecode_(aMatch[2] || '');
      if (!textTitle || textTitle.length < 2 || /^My alt$/i.test(textTitle)) continue;
      if (/^(注文の詳細|コンテンツと端末の管理|Kindle本を読む|レビューを書く|詳細を見る|こちら|Amazon\.co\.jp)/i.test(textTitle)) {
        continue;
      }
      if (/^https?:\/\//i.test(textTitle)) continue;

      if (!seenKeys[asin2]) {
        seenKeys[asin2] = true;
        books.push({
          asin: asin2,
          title: textTitle,
          author: '',
          cover: kindle_findCoverNearAsinInHtml_(html, asin2),
          acquiredDate: mailDate
        });
      }
    }
  }

  return books;
}

function kindle_findCoverNearAsinInHtml_(html, asin) {
  if (!html || !asin) return '';
  var idx = html.indexOf(asin);
  if (idx === -1) return '';
  var windowHtml = html.slice(Math.max(0, idx - 1500), Math.min(html.length, idx + 1500));
  var imgMatch = windowHtml.match(/https:\/\/m\.media-amazon\.com\/images\/I\/[^"'\s>]+/i);
  return imgMatch ? kindle_upgradeAmazonImageUrl_(imgMatch[0]) : '';
}

function kindle_upgradeAmazonImageUrl_(url) {
  if (!url) return '';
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

  // 2) 漫画・コミックレーベルおよび分冊/単話/マンガ入門書表記
  var comicPatterns = [
    /コミックス|コミック|COMICS|COMIX/i,
    /^(?:マンガ|まんが|漫画)(?:で|版|\s|　)/,
    /[\[【（(][^\]】）)]*(?:マンガ|まんが|漫画|劇画|タテヨミ|単話|分冊版|プチキス|マイクロ)[^\]】）)]*[\]】）)]/i,
    /【(?:単話|分冊版|描き下ろし|フルカラー|コミック版)】/,
    /[\[【（(][^\]】）)]*(?:ジャンプ|サンデー|マガジンKC|アフタヌーン|モーニング|イブニング|ヤングアニマル|花とゆめ|マーガレット|りぼん|ちゃお|ガンガン|ハルタ|HARTA|バンブー|MFC|ビーム|ガルド|ゼノン|チャンピオン|アクション|スピリッツ|スペリオール|ビッグコミック|ヤンマガ|ヤンジャン)[^\]】）)]*[\]】）)]/i
  ];
  for (var c = 0; c < comicPatterns.length; c++) {
    if (comicPatterns[c].test(title)) {
      return { excluded: true, reason: '漫画・コミック判定' };
    }
  }

  return { excluded: false, reason: '' };
}

/* ============================================================================
 * 3. 書誌情報の逆引き補完（NDL Search ➔ 版元ドットコム）＆精密分類
 * ============================================================================ */

function kindle_extractLabelHint_(rawTitle) {
  var m = String(rawTitle || '').match(/[\(（]([^\)）]*(?:文庫|新書|選書|ブックス|ノベルス|ノベルズ))[\)）]\s*$/);
  return (m && m[1]) ? m[1].trim() : '';
}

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
  return String(rawTitle || '')
    .replace(/\[Kindle版\]/gi, '')
    .replace(/【[^】]*(?:特典|Kindle|電子書籍|キャンペーン|期間限定)[^】]*】/gi, '')
    .replace(/\s*\((?:[^)]*(?:文庫|新書|ブックス|選書|叢書|ノベルス|ノベルズ|単行本)[^)]*)\)\s*$/gi, '')
    .replace(/\s*（(?:[^）]*(?:文庫|新書|ブックス|選書|叢書|ノベルス|ノベルズ|単行本)[^）]*)）\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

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

  var labelHint = kindle_extractLabelHint_(rawTitle);
  var searchTitle = kindle_cleanTitleForLookup_(rawTitle);
  var mainSegment = searchTitle.split(/[\s　:：―ー\-〜～]+/)[0] || searchTitle;
  var primaryAuthor = rawAuthor.split(/[,、\/／\s　]+/)[0] || '';

  var ndlMatch = kindle_searchNdlForBook_(searchTitle, mainSegment, primaryAuthor, labelHint);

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

function kindle_searchNdlForBook_(fullCleanTitle, mainTitle, primaryAuthor, labelHint) {
  var candidateQueries = [];
  if (fullCleanTitle) {
    candidateQueries.push({ t: fullCleanTitle, a: primaryAuthor });
  }
  if (mainTitle && mainTitle !== fullCleanTitle && mainTitle.length >= 2) {
    candidateQueries.push({ t: mainTitle, a: primaryAuthor });
  }
  if (primaryAuthor && mainTitle && mainTitle.length >= 4) {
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
        series: series,
        author: authList.join(' '),
        publisher: pub,
        pubdate: isbnScanner_formatDateForSheet_(issued)
      });
    }

    if (normalBooks.length > 0) {
      // Kindle書名に「(文春文庫)」等のレーベル指定がある場合、同じレーベルのISBNを最優先で選択
      if (labelHint) {
        for (var b = 0; b < normalBooks.length; b++) {
          if (normalBooks[b].series && normalBooks[b].series.indexOf(labelHint) !== -1) {
            return normalBooks[b];
          }
        }
      }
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
  if (book.paperIsbn13) {
    var byIsbn = isbnScanner_findDuplicateInNotion_(book.paperIsbn13);
    if (byIsbn) return byIsbn;
  }

  var schema = isbnScanner_getNotionSchema_(false);
  var m = schema.mapping;
  var orFilters = [];

  if (book.asin && m.isbn && m.isbn.type === 'rich_text') {
    orFilters.push({
      property: m.isbn.name,
      rich_text: { equals: book.asin }
    });
  }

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

    if (book.asin && m.isbn && page.properties[m.isbn.name]) {
      var pIsbn = page.properties[m.isbn.name];
      if (pIsbn.type === 'rich_text') {
        var txt = (pIsbn.rich_text || []).map(function(r) { return r.plain_text || ''; }).join('').trim().toUpperCase();
        if (txt === book.asin) {
          return page.url || ('https://www.notion.so/' + String(page.id).replace(/-/g, ''));
        }
      }
    }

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
