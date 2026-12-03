/**
 * 雙模式照片刮刮樂 - GAS 後端 (聖誕升級版・零推播額度＋單帳號資安防護)
 * 儲存媒介：Google Drive (圖片) + Google Sheets (卡片資料與刮開狀態)
 *
 * 【重要設定】
 * 1. 填入下方的 FOLDER_ID（專門存放刮刮樂照片的資料夾，資料夾本身維持不公開即可）
 * 2. 建議在 Apps Script 左側「觸發條件」新增每日排程，執行函式選 `cleanupExpiredCards`，
 *    即可每 7 天自動清理過期照片，保護空間與隱私。
 */

const FOLDER_ID = '請填入你的_GOOGLE_DRIVE_資料夾_ID';
const SHEET_NAME = 'Cards';
const HEADERS = [
  'cardId', 'creatorId', 'creatorName', 'prizeTitle',
  'subMessage', 'coverTheme', 'imageUrl', 'fileId',
  'status', 'createdAt', 'scratchedAt'
];

// ===== 單帳號共用安全護欄設定 =====
const EXPIRE_DAYS = 7;                  // 卡片與照片保存天數（超過由排程自動刪除）
const MAX_IMAGE_BASE64_LENGTH = 480000; // 單張圖片 Base64 上限（約 350KB）
const DAILY_USER_LIMIT = 10;            // 單一使用者每日建立上限
const DAILY_GLOBAL_LIMIT = 200;         // 全站每日總建立上限（防灌爆雲端空間）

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
              error: `這張聖誕刮刮樂已超過 ${EXPIRE_DAYS} 天保存期限並自動銷毀囉 🎄`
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
 * 每日自動清理排程：刪除超過 EXPIRE_DAYS 天的暫存照片並標記為 expired
 * 請於 Apps Script 左側「觸發條件」設定每日執行一次此函式。
 */
function cleanupExpiredCards() {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const sheet = getSheet_();
    const rows = sheet.getDataRange().getValues();
    const cutoffMs = Date.now() - EXPIRE_DAYS * 24 * 60 * 60 * 1000;
    let cleanedCount = 0;

    for (let i = 1; i < rows.length; i++) {
      const status = String(rows[i][8] || '');
      if (status === 'expired') continue;

      const createdDate = parseCellDate_(rows[i][9]);
      if (!createdDate || createdDate.getTime() > cutoffMs) continue;

      const fileId = String(rows[i][7] || '').trim();
      if (fileId) {
        try {
          const file = DriveApp.getFileById(fileId);
          // 雙重安全檢查：確認該檔案確實位於本專案專屬資料夾內才移至垃圾桶
          if (isFileInFolder_(file, FOLDER_ID)) {
            file.setTrashed(true);
          }
        } catch (fileErr) {
          Logger.log('略過無法刪除的檔案 ' + fileId + ': ' + fileErr.message);
        }
      }

      sheet.getRange(i + 1, 7).setValue('');        // 清空 imageUrl
      sheet.getRange(i + 1, 8).setValue('');        // 清空 fileId
      sheet.getRange(i + 1, 9).setValue('expired'); // 標記已過期
      cleanedCount++;
    }

    Logger.log('cleanupExpiredCards 完成，共清理 ' + cleanedCount + ' 筆過期卡片。');
  } finally {
    lock.releaseLock();
  }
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
  const parsed = new Date(String(val).replace(/\//g, '-'));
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
