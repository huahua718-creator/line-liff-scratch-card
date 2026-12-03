/**
 * 雙模式照片刮刮樂 - GAS 後端 (零推播額度架構)
 * 儲存媒介：Google Drive (圖片) + Google Sheets (卡片資料與刮開狀態)
 */

const FOLDER_ID = '請填入你的_GOOGLE_DRIVE_資料夾_ID';
const SHEET_NAME = 'Cards';
const HEADERS = [
  'cardId', 'creatorId', 'creatorName', 'prizeTitle',
  'subMessage', 'coverTheme', 'imageUrl', 'fileId',
  'status', 'createdAt', 'scratchedAt'
];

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
          return jsonResponse_({
            ok: true,
            card: rowToObj_(rows[i])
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
          list.push(rowToObj_(rows[i]));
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

    // 1. 建立新卡片並上傳照片至 Google Drive
    if (action === 'create') {
      const cardId = Utilities.getUuid().replace(/-/g, '').substring(0, 16);
      const creatorId = String(payload.creatorId || 'guest');
      const creatorName = String(payload.creatorName || '神秘好友');
      const prizeTitle = String(payload.prizeTitle || '專屬驚喜券');
      const subMessage = String(payload.subMessage || '');
      const coverTheme = String(payload.coverTheme || 'gold');
      const imageBase64 = payload.imageBase64 || '';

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
          if (rows[i][8] !== 'scratched') {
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

function rowToObj_(row) {
  return {
    cardId: row[0],
    creatorId: row[1],
    creatorName: row[2],
    prizeTitle: row[3],
    subMessage: row[4],
    coverTheme: row[5],
    imageUrl: row[6],
    fileId: row[7],
    status: row[8],
    createdAt: row[9],
    scratchedAt: row[10]
  };
}
