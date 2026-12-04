/**
 * 雙模式照片刮刮樂 - GAS 後端 (聖誕升級版・零推播額度＋單帳號資安防護)
 * 儲存媒介：Google Drive (圖片) + Google Sheets (卡片資料與刮開狀態)
 *
 * 【重要設定】
 * 1. 填入下方的 FOLDER_ID（專門存放刮刮樂照片的資料夾，資料夾本身維持不公開即可）
 * 2. 開啟永久刪除權限：在 Apps Script 左側「服務」點「+」→ 選擇「Drive API」→ 新增
 * 3. 在 Apps Script 左側「觸發條件」新增排程，執行函式選 `cleanupExpiredCards`，
 *    建議設為「每 6 小時」或「每日」執行一次，即可自動永久刪除滿 24 小時的照片，完全不佔垃圾桶空間。
 */

const FOLDER_ID = '請填入你的_GOOGLE_DRIVE_資料夾_ID';
const SHEET_NAME = 'Cards';
const STATS_SHEET_NAME = 'DailyStats';
const HEADERS = [
  'cardId', 'creatorId', 'creatorName', 'prizeTitle',
  'subMessage', 'coverTheme', 'imageUrl', 'fileId',
  'status', 'createdAt', 'scratchedAt'
];
const STATS_HEADERS = [
  '日期', '建立總張數', '不重複製作人數', '已刮開張數', '刮開率(%)', '最後更新時間'
];

// ===== 單帳號共用安全護欄設定 =====
const EXPIRE_HOURS = 24;                // 卡片與照片保存小時數（滿 24 小時自動永久刪除）
const MAX_IMAGE_BASE64_LENGTH = 480000; // 單張圖片 Base64 上限（約 350KB）
const DAILY_USER_LIMIT = 10;            // 單一使用者每日建立上限
const DAILY_GLOBAL_LIMIT = 500;         // 全站每日總建立上限（約 75MB/日，24 小時後即清空）

const ALLOWED_THEMES = ['xmas-red', 'xmas-night', 'xmas-pine', 'gold', 'pink', 'mint'];
const ALLOWED_PRESETS = ['preset:tree', 'preset:gift', 'preset:snow', 'preset:star'];

// 取得或自動初始化工作表
function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

// 統一 JSON 回應格式
function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// 處理 GET 請求：讀取單張卡片 (get) 或 查詢個人送出紀錄 (list)
function doGet(e) {
  try {
    const action = (e.parameter.action || '').trim();
    const sheet = getSheet_();
    const rows = sheet.getDataRange().getValues();

    if (action === 'get') {
      const targetId = (e.parameter.id || '').trim();
      if (!targetId) return jsonResponse_({ ok: false, error: '缺少卡片 ID' });

      for (let i = 1; i < rows.length; i++) {
        if (String(rows[i][0]) === targetId) {
          if (String(rows[i][8]) === 'expired') {
            return jsonResponse_({
              ok: false,
              error: `這張聖誕刮刮樂已超過 ${EXPIRE_HOURS} 小時保存期限並自動永久銷毀囉 🎄`
            });
          }
          // 接收者端最小化回傳：不回傳 creatorId（LINE userId）
          return jsonResponse_({
            ok: true,
            card: publicRowToObj_(rows[i])
          });
        }
      }
      return jsonResponse_({ ok: false, error: '找不到這張刮刮樂，可能已被刪除' });
    }

    if (action === 'list') {
      const creatorId = (e.parameter.creatorId || '').trim();
      if (!creatorId) return jsonResponse_({ ok: false, error: '缺少製作者 ID' });

      const list = [];
      for (let i = rows.length - 1; i >= 1; i--) {
        if (String(rows[i][1]) === creatorId) {
          list.push(historyRowToObj_(rows[i]));
          if (list.length >= 30) break; // 最多回傳最近 30 筆
        }
      }
      return jsonResponse_({ ok: true, list: list });
    }

    // 每日統計彙總 API（僅回傳去識別化數量，方便 LINE Bot 每日推播串接）
    // 選用參數：days=7（預設近 7 天）、sync=1（同步寫入 DailyStats 工作表）
    if (action === 'stats') {
      const days = Math.max(1, Math.min(90, parseInt(e.parameter.days || '7', 10) || 7));
      const summary = computeStatsFromRows_(rows, days);
      if (String(e.parameter.sync || '') === '1') {
        writeDailyStatsSheet_(summary.allDaily);
      }
      return jsonResponse_({
        ok: true,
        today: summary.today,
        yesterday: summary.yesterday,
        totalAllTime: summary.totalAllTime,
        recentDays: summary.recentDays
      });
    }

    return jsonResponse_({ ok: true, message: 'Scratch Card API is running.' });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message });
  }
}

// 處理 POST 請求：建立新刮刮樂 (create) 或 標記已刮開 (scratch)
function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    const payload = JSON.parse(e.postData.contents);
    const action = payload.action;
    const sheet = getSheet_();

    // 1. 建立新卡片並上傳照片至 Google Drive（或使用內建聖誕預設圖）
    if (action === 'create') {
      const creatorId = String(payload.creatorId || 'guest').trim().substring(0, 64);
      const creatorName = String(payload.creatorName || '神秘好友').trim().substring(0, 30);
      const prizeTitle = String(payload.prizeTitle || '聖誕專屬驚喜券').trim().substring(0, 40);
      const subMessage = String(payload.subMessage || '').trim().substring(0, 80);
      const rawTheme = String(payload.coverTheme || 'xmas-red').trim();
      const coverTheme = ALLOWED_THEMES.indexOf(rawTheme) !== -1 ? rawTheme : 'xmas-red';
      const imageBase64 = String(payload.imageBase64 || '');
      const presetImage = String(payload.presetImage || '').trim();

      // 防護 1：圖片大小上限檢查
      if (imageBase64 && imageBase64.length > MAX_IMAGE_BASE64_LENGTH) {
        return jsonResponse_({
          ok: false,
          error: '照片檔案稍大，請重新選擇或改用內建聖誕插圖喔！'
        });
      }

      // 防護 2：單人每日與全站每日容量安全閥
      const todayPrefix = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd');
      const rows = sheet.getDataRange().getValues();
      let globalTodayCount = 0;
      let userTodayCount = 0;

      for (let i = rows.length - 1; i >= 1; i--) {
        const createdStr = formatCellDate_(rows[i][9]);
        if (createdStr.indexOf(todayPrefix) === 0) {
          globalTodayCount++;
          if (String(rows[i][1]) === creatorId) {
            userTodayCount++;
          }
        } else if (createdStr && createdStr < todayPrefix) {
          // 試算表按時間附加，遇到早於今天的紀錄可提前結束掃描
          break;
        }
      }

      if (globalTodayCount >= DAILY_GLOBAL_LIMIT) {
        return jsonResponse_({
          ok: false,
          error: '今日聖誕魔法額度已全數發完，明天 00:00 再來玩喔 🎄'
        });
      }
      if (userTodayCount >= DAILY_USER_LIMIT) {
        return jsonResponse_({
          ok: false,
          error: `你今天已經製作 ${DAILY_USER_LIMIT} 張刮刮樂囉，明天再繼續施展魔法吧 ✨`
        });
      }

      const cardId = Utilities.getUuid().replace(/-/g, '').substring(0, 16);
      let imageUrl = '';
      let fileId = '';

      if (imageBase64) {
        const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, '');
        const blob = Utilities.newBlob(
          Utilities.base64Decode(base64Data),
          'image/jpeg',
          `scratch_${cardId}.jpg`
        );
        const folder = DriveApp.getFolderById(FOLDER_ID);
        const file = folder.createFile(blob);
        file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

        fileId = file.getId();
        imageUrl = `https://lh3.googleusercontent.com/d/${fileId}`;
      } else if (ALLOWED_PRESETS.indexOf(presetImage) !== -1) {
        // 使用內建聖誕插圖，完全不佔 Google Drive 空間
        imageUrl = presetImage;
      }

      const now = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm');
      sheet.appendRow([
        cardId, creatorId, creatorName, prizeTitle,
        subMessage, coverTheme, imageUrl, fileId,
        'unscratched', now, ''
      ]);

      return jsonResponse_({
        ok: true,
        cardId: cardId,
        imageUrl: imageUrl
      });
    }

    // 2. 接收者刮開後回報狀態（供製作者在看板查看，不消耗 Push 額度）
    if (action === 'scratch') {
      const targetId = String(payload.cardId || '').trim();
      if (!targetId) return jsonResponse_({ ok: false, error: '缺少 cardId' });

      const rows = sheet.getDataRange().getValues();
      for (let i = 1; i < rows.length; i++) {
        if (String(rows[i][0]) === targetId) {
          if (rows[i][8] === 'unscratched') {
            const now = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm');
            sheet.getRange(i + 1, 9).setValue('scratched');
            sheet.getRange(i + 1, 11).setValue(now);
          }
          return jsonResponse_({ ok: true });
        }
      }
      return jsonResponse_({ ok: false, error: '找不到卡片' });
    }

    return jsonResponse_({ ok: false, error: '未知的 action' });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 自動清理排程：永久刪除超過 EXPIRE_HOURS（24 小時）的暫存照片並標記為 expired
 * - 啟用 Apps Script 左側「服務 → Drive API」後會直接永久刪除（不進入垃圾桶、立即釋放空間）
 * - 若尚未啟用 Drive API，會自動退回移至垃圾桶，避免報錯中斷
 * - 建議在「觸發條件」設為每 6 小時（或每日）自動執行一次
 */
function cleanupExpiredCards() {
  const lock = LockService.getScriptLock();
  const startMs = Date.now();
  const MAX_RUN_MS = 270000; // 4.5 分鐘安全停損，防止大量清理觸發 GAS 6 分鐘超時

  try {
    lock.waitLock(15000);
    const sheet = getSheet_();
    const rows = sheet.getDataRange().getValues();
    const cutoffMs = Date.now() - EXPIRE_HOURS * 60 * 60 * 1000;
    const hasDriveAdvanced = (typeof Drive !== 'undefined' && Drive.Files && typeof Drive.Files.remove === 'function');
    let cleanedCount = 0;
    let permanentlyDeleted = 0;

    for (let i = 1; i < rows.length; i++) {
      if (Date.now() - startMs > MAX_RUN_MS) {
        Logger.log('達到單次安全執行時間上限，剩餘項目將於下次排程接續清理。');
        break;
      }

      const status = String(rows[i][8] || '');
      if (status === 'expired') continue;

      const createdDate = parseCellDate_(rows[i][9]);
      if (!createdDate || createdDate.getTime() > cutoffMs) continue;

      const fileId = String(rows[i][7] || '').trim();
      if (fileId) {
        try {
          const file = DriveApp.getFileById(fileId);
          // 雙重安全檢查：確認該檔案確實位於本專案專屬資料夾內才執行刪除
          if (isFileInFolder_(file, FOLDER_ID)) {
            if (hasDriveAdvanced) {
              Drive.Files.remove(fileId);
              permanentlyDeleted++;
            } else {
              file.setTrashed(true);
            }
          }
        } catch (fileErr) {
          Logger.log('略過無法刪除的檔案 ' + fileId + ': ' + fileErr.message);
        }
      }

      // 一次寫入 imageUrl、fileId、status 三欄，速度提升 3 倍
      sheet.getRange(i + 1, 7, 1, 3).setValues([['', '', 'expired']]);
      cleanedCount++;
    }

    Logger.log(
      'cleanupExpiredCards 完成：共清理 ' + cleanedCount + ' 筆過期卡片（永久刪除照片：' +
      permanentlyDeleted + ' 張；Drive API 狀態：' + (hasDriveAdvanced ? '已啟用' : '未啟用，暫改丟垃圾桶') + '）。'
    );

    // 每次清理完畢順便自動更新 DailyStats 每日統計工作表
    const updatedRows = sheet.getDataRange().getValues();
    const summary = computeStatsFromRows_(updatedRows, 30);
    writeDailyStatsSheet_(summary.allDaily);
  } finally {
    lock.releaseLock();
  }
}

/**
 * 手動或排程更新 DailyStats 每日統計工作表
 */
function updateDailyStats() {
  const sheet = getSheet_();
  const rows = sheet.getDataRange().getValues();
  const summary = computeStatsFromRows_(rows, 30);
  writeDailyStatsSheet_(summary.allDaily);
  Logger.log('DailyStats 已更新，共彙整 ' + summary.allDaily.length + ' 天紀錄。');
  return summary;
}

function getStatsSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(STATS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(STATS_SHEET_NAME);
    sheet.appendRow(STATS_HEADERS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function computeStatsFromRows_(rows, recentLimit) {
  const byDate = {};
  const allCreators = {};
  let allTotal = 0;
  let allScratched = 0;

  for (let i = 1; i < rows.length; i++) {
    const createdStr = formatCellDate_(rows[i][9]);
    if (!createdStr) continue;
    const dateKey = createdStr.substring(0, 10); // yyyy/MM/dd
    const creatorId = String(rows[i][1] || 'guest');
    const isScratched = (String(rows[i][8]) === 'scratched' || Boolean(formatCellDate_(rows[i][10])));

    if (!byDate[dateKey]) {
      byDate[dateKey] = {
        date: dateKey,
        totalCreated: 0,
        creators: {},
        scratchedCount: 0
      };
    }

    byDate[dateKey].totalCreated++;
    byDate[dateKey].creators[creatorId] = true;
    if (isScratched) byDate[dateKey].scratchedCount++;

    allTotal++;
    allCreators[creatorId] = true;
    if (isScratched) allScratched++;
  }

  const formatRate = (done, total) => (total > 0 ? ((done / total) * 100).toFixed(1) + '%' : '0.0%');

  const sortedDates = Object.keys(byDate).sort().reverse();
  const allDaily = sortedDates.map(d => {
    const item = byDate[d];
    const uniqueCreators = Object.keys(item.creators).length;
    return {
      date: item.date,
      totalCreated: item.totalCreated,
      uniqueCreators: uniqueCreators,
      scratchedCount: item.scratchedCount,
      scratchRate: formatRate(item.scratchedCount, item.totalCreated)
    };
  });

  const now = new Date();
  const todayKey = Utilities.formatDate(now, 'Asia/Taipei', 'yyyy/MM/dd');
  const yesterdayKey = Utilities.formatDate(new Date(now.getTime() - 24 * 60 * 60 * 1000), 'Asia/Taipei', 'yyyy/MM/dd');

  const emptyDay = dateKey => ({
    date: dateKey,
    totalCreated: 0,
    uniqueCreators: 0,
    scratchedCount: 0,
    scratchRate: '0.0%'
  });

  const findDay = dateKey => {
    for (let i = 0; i < allDaily.length; i++) {
      if (allDaily[i].date === dateKey) return allDaily[i];
    }
    return emptyDay(dateKey);
  };

  return {
    today: findDay(todayKey),
    yesterday: findDay(yesterdayKey),
    totalAllTime: {
      totalCreated: allTotal,
      uniqueCreators: Object.keys(allCreators).length,
      scratchedCount: allScratched,
      scratchRate: formatRate(allScratched, allTotal)
    },
    recentDays: allDaily.slice(0, recentLimit),
    allDaily: allDaily
  };
}

function writeDailyStatsSheet_(allDaily) {
  const statsSheet = getStatsSheet_();
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm');
  const values = [STATS_HEADERS];

  allDaily.forEach(item => {
    values.push([
      item.date,
      item.totalCreated,
      item.uniqueCreators,
      item.scratchedCount,
      item.scratchRate,
      nowStr
    ]);
  });

  statsSheet.clearContents();
  statsSheet.getRange(1, 1, values.length, STATS_HEADERS.length).setValues(values);
  statsSheet.setFrozenRows(1);
}

// 確認檔案是否屬於指定資料夾（防止誤刪帳號內其他檔案）
function isFileInFolder_(file, targetFolderId) {
  const parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === targetFolderId) {
      return true;
    }
  }
  return false;
}

function formatCellDate_(val) {
  if (!val) return '';
  if (val instanceof Date) {
    return Utilities.formatDate(val, 'Asia/Taipei', 'yyyy/MM/dd HH:mm');
  }
  return String(val).trim();
}

function parseCellDate_(val) {
  if (!val) return null;
  if (val instanceof Date) return val;
  const s = String(val).trim();
  // 明確以台北時區 (+08:00) 解析 yyyy/MM/dd HH:mm，避免跨時區誤差
  const m = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const pad = n => String(n).padStart(2, '0');
    const iso = `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4] || 0)}:${pad(m[5] || 0)}:${pad(m[6] || 0)}+08:00`;
    const d = new Date(iso);
    if (!isNaN(d.getTime())) return d;
  }
  const parsed = new Date(s.replace(/\//g, '-'));
  return isNaN(parsed.getTime()) ? null : parsed;
}

// 接收者端公開欄位（不含 creatorId）
function publicRowToObj_(row) {
  return {
    cardId: row[0],
    creatorName: row[2],
    prizeTitle: row[3],
    subMessage: row[4],
    coverTheme: row[5],
    imageUrl: row[6],
    fileId: row[7],
    status: row[8],
    createdAt: formatCellDate_(row[9]),
    scratchedAt: formatCellDate_(row[10])
  };
}

// 製作者看板欄位
function historyRowToObj_(row) {
  return {
    cardId: row[0],
    prizeTitle: row[3],
    status: row[8],
    createdAt: formatCellDate_(row[9]),
    scratchedAt: formatCellDate_(row[10])
  };
}
