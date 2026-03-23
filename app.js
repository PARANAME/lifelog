'use strict';

// ==================== ユーティリティ ====================

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Haversine距離計算（メートル）
function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ==================== DB モジュール ====================
const DB = (() => {
  const DB_NAME = 'lifelog';
  const DB_VERSION = 1;
  const STORE_NAME = 'stays';
  let db = null;

  function open() {
    return new Promise((resolve, reject) => {
      if (db) return resolve(db);
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = e => {
        const database = e.target.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          const store = database.createObjectStore(STORE_NAME, {
            keyPath: 'id',
            autoIncrement: true
          });
          store.createIndex('dateKey', 'dateKey', { unique: false });
        }
      };

      req.onsuccess = e => {
        db = e.target.result;
        resolve(db);
      };
      req.onerror = e => reject(e.target.error);
    });
  }

  async function saveStay(stay) {
    const database = await open();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(STORE_NAME, 'readwrite');
      const req = tx.objectStore(STORE_NAME).add(stay);
      req.onsuccess = e => resolve(e.target.result); // 生成されたid
      req.onerror = e => reject(e.target.error);
    });
  }

  async function updateStay(id, updates) {
    const database = await open();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(id);

      getReq.onsuccess = e => {
        const record = e.target.result;
        if (!record) return reject(new Error('Record not found: ' + id));
        Object.assign(record, updates);
        const putReq = store.put(record);
        putReq.onsuccess = () => resolve();
        putReq.onerror = e2 => reject(e2.target.error);
      };
      getReq.onerror = e => reject(e.target.error);
    });
  }

  async function getStaysByDate(dateKey) {
    const database = await open();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(STORE_NAME, 'readonly');
      const index = tx.objectStore(STORE_NAME).index('dateKey');
      const req = index.getAll(dateKey);
      req.onsuccess = e => resolve(e.target.result);
      req.onerror = e => reject(e.target.error);
    });
  }

  return { saveStay, updateStay, getStaysByDate };
})();

// ==================== Geocoder モジュール ====================
const Geocoder = (() => {
  async function fetchPlaceName(lat, lng) {
    try {
      const url =
        `https://nominatim.openstreetmap.org/reverse` +
        `?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`;

      const res = await fetch(url, {
        headers: {
          'Accept-Language': 'ja,en',
          'User-Agent': 'LifelogPWA/1.0'
        }
      });

      if (!res.ok) return '滞在地点';

      const data = await res.json();
      const addr = data.address || {};

      // 優先順位: name > building/amenity > road > suburb/city
      return (
        data.name ||
        addr.building || addr.amenity ||
        addr.road ||
        addr.suburb || addr.city ||
        '滞在地点'
      );
    } catch {
      return '滞在地点';
    }
  }

  return { fetchPlaceName };
})();

// ==================== StayDetector モジュール ====================
const StayDetector = (() => {
  // candidate: { lat, lng, startTime, lastTime, awayCount }
  let candidate = null;
  let active = false;

  async function finalizeStay(c) {
    const duration = c.lastTime - c.startTime;
    if (duration < 15 * 60 * 1000) return; // 15分未満は記録しない

    const stay = {
      stayStartTimestamp: c.startTime,
      stayEndTimestamp: c.lastTime,
      latitude: c.lat,
      longitude: c.lng,
      placeName: '取得中...',
      dateKey: (() => {
        const d = new Date(c.startTime);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      })()
    };

    const id = await DB.saveStay(stay);
    UI.refresh(); // 「取得中...」状態で即表示

    // 逆ジオコーディング（非同期）
    const name = await Geocoder.fetchPlaceName(c.lat, c.lng);
    await DB.updateStay(id, { placeName: name });
    UI.refresh(); // 場所名が確定したら再描画
  }

  async function update(lat, lng, ts) {
    if (!active) return;

    if (!candidate) {
      candidate = { lat, lng, startTime: ts, lastTime: ts, awayCount: 0 };
      return;
    }

    const dist = haversineDistance(candidate.lat, candidate.lng, lat, lng);

    if (dist < 100) {
      // 同一地点とみなす：滞在継続
      candidate.lastTime = ts;
      candidate.awayCount = 0;
    } else {
      candidate.awayCount++;
      if (candidate.awayCount >= 3) {
        // 3回連続で100m以上離れた → 滞在終了
        const prev = candidate;
        candidate = { lat, lng, startTime: ts, lastTime: ts, awayCount: 0 };
        await finalizeStay(prev);
      }
    }
  }

  function start() {
    active = true;
    candidate = null;
  }

  async function stop() {
    active = false;
    if (candidate) {
      const prev = candidate;
      candidate = null;
      await finalizeStay(prev);
    }
  }

  return { update, start, stop };
})();

// ==================== GPS モジュール ====================
const GPS = (() => {
  let watchId = null;

  function start() {
    if (!navigator.geolocation) {
      alert('このブラウザは位置情報をサポートしていません。');
      return false;
    }

    StayDetector.start();

    watchId = navigator.geolocation.watchPosition(
      pos => {
        const { latitude, longitude } = pos.coords;
        const ts = pos.timestamp || Date.now();
        StayDetector.update(latitude, longitude, ts);
        UI.setStatus(
          `記録中 📍 ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`,
          true
        );
      },
      err => {
        console.error('GPS error:', err);
        let msg = 'GPS エラー';
        if (err.code === 1) msg = '位置情報の許可が必要です';
        else if (err.code === 2) msg = '位置情報を取得できませんでした';
        else if (err.code === 3) msg = 'GPS タイムアウト';
        UI.setStatus(msg, false);
      },
      {
        enableHighAccuracy: true,
        maximumAge: 30000,
        timeout: 60000
      }
    );

    return true;
  }

  async function stop() {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    await StayDetector.stop();
  }

  function isRunning() {
    return watchId !== null;
  }

  return { start, stop, isRunning };
})();

// ==================== UI モジュール ====================
const UI = (() => {
  function setStatus(msg, isRecording) {
    const el = document.getElementById('status');
    if (!el) return;
    el.textContent = msg;
    el.className = 'status' + (isRecording ? ' recording' : '');
  }

  async function refresh() {
    const dateKey = todayKey();

    // 今日の日付を日付ヘッダーに表示
    const dateEl = document.getElementById('stays-date');
    if (dateEl) dateEl.textContent = dateKey + ' の滞在記録';

    let stays = [];
    try {
      stays = await DB.getStaysByDate(dateKey);
    } catch (e) {
      console.error('DB read error:', e);
    }

    stays.sort((a, b) => a.stayStartTimestamp - b.stayStartTimestamp);

    // 滞在一覧タブ
    const list = document.getElementById('stay-list');
    if (list) {
      if (stays.length === 0) {
        list.innerHTML = '<li class="empty">まだ滞在記録がありません</li>';
      } else {
        list.innerHTML = stays.map(s =>
          `<li>
            <span class="time">${formatTime(s.stayStartTimestamp)}-${formatTime(s.stayEndTimestamp)}</span>
            <span class="place">${escapeHtml(s.placeName)}</span>
          </li>`
        ).join('');
      }
    }

    // エクスポートプレビュー
    const preview = document.getElementById('export-preview');
    if (preview) {
      if (stays.length === 0) {
        preview.textContent = '（記録なし）';
      } else {
        const lines = [`# ${dateKey} 行動ログ`];
        stays.forEach(s => {
          lines.push(`- ${formatTime(s.stayStartTimestamp)}-${formatTime(s.stayEndTimestamp)} ${s.placeName}`);
        });
        preview.textContent = lines.join('\n');
      }
    }
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.tab-btn').forEach(el => el.classList.remove('active'));

    const content = document.getElementById(`tab-${tabName}`);
    const btn = document.querySelector(`[data-tab="${tabName}"]`);
    if (content) content.classList.add('active');
    if (btn) btn.classList.add('active');

    if (tabName === 'stays' || tabName === 'export') {
      refresh();
    }
  }

  return { setStatus, refresh, switchTab };
})();

// ==================== Export モジュール ====================
const Export = (() => {
  async function downloadMarkdown() {
    const dateKey = todayKey();
    let stays = [];
    try {
      stays = await DB.getStaysByDate(dateKey);
    } catch (e) {
      alert('データの読み込みに失敗しました。');
      return;
    }

    stays.sort((a, b) => a.stayStartTimestamp - b.stayStartTimestamp);

    const lines = [`# ${dateKey} 行動ログ`];
    if (stays.length === 0) {
      lines.push('');
      lines.push('（記録なし）');
    } else {
      stays.forEach(s => {
        lines.push(`- ${formatTime(s.stayStartTimestamp)}-${formatTime(s.stayEndTimestamp)} ${s.placeName}`);
      });
    }
    lines.push('');

    const md = lines.join('\n');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = `lifelog-${dateKey}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  return { downloadMarkdown };
})();

// ==================== アプリ初期化 ====================
document.addEventListener('DOMContentLoaded', () => {
  // Service Worker 登録
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./service-worker.js')
      .then(reg => console.log('SW registered:', reg.scope))
      .catch(err => console.warn('SW registration failed:', err));
  }

  // タブ切替
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => UI.switchTab(btn.dataset.tab));
  });

  // ログ開始
  document.getElementById('btn-start').addEventListener('click', () => {
    if (GPS.isRunning()) return;
    const ok = GPS.start();
    if (ok) {
      document.getElementById('btn-start').disabled = true;
      document.getElementById('btn-stop').disabled = false;
    }
  });

  // ログ停止
  document.getElementById('btn-stop').addEventListener('click', async () => {
    document.getElementById('btn-stop').disabled = true;
    await GPS.stop();
    document.getElementById('btn-start').disabled = false;
    UI.setStatus('ログ停止', false);
  });

  // Markdownダウンロード
  document.getElementById('btn-export').addEventListener('click', () => {
    Export.downloadMarkdown();
  });

  // 初期状態
  document.getElementById('btn-stop').disabled = true;
  UI.setStatus('待機中 — 「ログ開始」を押してください', false);
  UI.refresh();
});
