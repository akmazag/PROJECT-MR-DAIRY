/**
 * =============================================================================
 *  STOCK OPNAME DATABASE — Web App Update Database Item Stock Opname
 *  File    : Code.gs (backend)
 *  Runtime : Google Apps Script V8
 * -----------------------------------------------------------------------------
 *  Alur utama:
 *    1. Browser membaca file .xlsx (SheetJS) → kolom A mulai baris 3.
 *    2. previewUpdate()          → normalisasi, deduplikasi, cocokkan ke RCV.
 *    3. executeDatabaseUpdate()  → validasi ulang, backup snapshot, tulis batch
 *                                  ke DB ITEM SO (kolom A & B), verifikasi,
 *                                  rollback otomatis bila gagal, catat LOG.
 *
 *  Tanpa upload Excel:
 *    - getDatabaseItems()                  → data DB ITEM SO untuk dashboard.
 *    - previewRcvSync() + executeRcvSync() → perbarui kolom B dari sheet RCV.
 *    - updateItemUom()                     → edit manual kolom B satu item.
 *
 *  Konvensi keamanan:
 *    - Fungsi yang namanya diakhiri "_" bersifat PRIVATE: tidak dapat
 *      dipanggil dari browser lewat google.script.run.
 *    - Setiap fungsi publik yang membaca/mengubah data memanggil
 *      requireSession_() terlebih dahulu.
 *    - Password disimpan sebagai hash PBKDF2-HMAC-SHA256 + salt di
 *      Script Properties (AUTH_USERS), tidak pernah di Index.html.
 * =============================================================================
 */

/* ============================================================================
 *  1. KONFIGURASI
 * ==========================================================================*/

const CONFIG = Object.freeze({
  APP_NAME: 'STOCK OPNAME DATABASE',
  APP_VERSION: '1.2.0',

  /** Opsional. Lebih aman diisi lewat Script Properties → SPREADSHEET_ID. */
  SPREADSHEET_ID: '',

  SHEETS: Object.freeze({
    DB: 'DB ITEM SO',
    RCV: 'RCV',
    LOG: 'LOG UPDATE',
    BACKUP: 'BACKUP DB ITEM SO',
    MANUAL: 'EDIT MANUAL UOM'
  }),

  /** Sheet DB ITEM SO: header baris 1, data mulai baris 3, kolom A & B. */
  DB: Object.freeze({
    HEADER_ROW: 1,
    START_ROW: 3,
    COL_NAME: 1,
    COL_UOM: 2,
    HEADERS: ['Nama Item', 'UOM > Alt UOM']
  }),

  /** Sheet RCV: header baris 1, data mulai baris 2 (A=Nama, C=CONVERT, D=Uom_convert). */
  RCV: Object.freeze({
    HEADER_ROW: 1,
    START_ROW: 2,
    HEADERS: ['Nama Item', 'UOM', 'CONVERT', 'Uom_convert']
  }),

  /** File Excel template: judul baris 1, header baris 2, data mulai baris 3. */
  EXCEL: Object.freeze({
    HEADER_ROW: 2,
    START_ROW: 3,
    HEADERS: ['Nama Item', 'Jumlah', 'UOM', 'Alt UOM'],
    MAX_FILE_BYTES: 15 * 1024 * 1024
  }),

  MANUAL_HEADERS: ['Nama Item', 'UOM > Alt UOM', 'User', 'Timestamp'],

  LOG_HEADERS: [
    'Timestamp', 'User', 'Nama File', 'Total Upload', 'Matched', 'Not Matched', 'Status',
    'Item Unik Ditulis', 'Duplikat', 'Baris Kosong', 'Durasi (detik)', 'Keterangan'
  ],

  STATUS: Object.freeze({
    SUCCESS: 'BERHASIL',
    FAILED: 'GAGAL',
    RESTORE: 'PEMULIHAN SNAPSHOT',
    SYNC: 'SINKRON RCV',
    EDIT: 'EDIT MANUAL'
  }),

  /** Pemisah antar pasangan "CONVERT Uom_convert". */
  PAIR_SEPARATOR: ' | ',

  /** Pencocokan RCV tidak peka huruf besar/kecil & spasi ganda (nilai yang ditulis tetap asli). */
  MATCH_CASE_INSENSITIVE: true,

  /** Tolak proses bila header sheet / file tidak sesuai template. */
  STRICT_HEADER_CHECK: true,

  /** Simpan snapshot kolom A:B sebelum update ke sheet tersembunyi untuk pemulihan manual. */
  ENABLE_PERSISTENT_BACKUP: true,

  MAX_UPLOAD_ROWS: 30000,
  MAX_NAME_LENGTH: 1000,
  MAX_UOM_LENGTH: 2000,

  /** Sesi login (detik). Batas CacheService = 21600 (6 jam). Sliding expiration. */
  SESSION_TTL_SEC: 4 * 60 * 60,
  LOGIN_MAX_ATTEMPTS: 5,
  LOGIN_LOCK_SEC: 15 * 60,
  PASSWORD_MIN_LENGTH: 8,
  HASH_ITERATIONS: 1000,

  LOCK_WAIT_MS: 30000,
  HISTORY_DEFAULT_LIMIT: 100,
  HISTORY_MAX_LIMIT: 500
});

const PROP = Object.freeze({
  SPREADSHEET_ID: 'SPREADSHEET_ID',
  USERS: 'AUTH_USERS',
  SESSION_EPOCH: 'SESSION_EPOCH',
  BACKUP_META: 'BACKUP_META',
  SETUP_USERNAME: 'SETUP_ADMIN_USERNAME',
  SETUP_PASSWORD: 'SETUP_ADMIN_PASSWORD',
  SETUP_NAME: 'SETUP_ADMIN_NAME',
  SETUP_ROLE: 'SETUP_ADMIN_ROLE',
  SETUP_DELETE: 'SETUP_DELETE_USERNAME',
  SETUP_CONFIRM: 'SETUP_CONFIRM'
});

const CACHE_PREFIX = Object.freeze({
  SESSION: 'SO_SESS_',
  LOGIN_FAIL: 'SO_FAIL_'
});

/* ============================================================================
 *  2. ENTRY POINT WEB APP
 * ==========================================================================*/

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle(CONFIG.APP_NAME)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

/* ============================================================================
 *  3. HELPER RESPON & ERROR
 * ==========================================================================*/

function appError_(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

function ok_(data) {
  return { ok: true, data: data === undefined ? null : data };
}

function fail_(err) {
  const known = !!(err && err.code);
  if (!known) console.error('[SERVER_ERROR]', err && err.stack ? err.stack : err);
  return {
    ok: false,
    code: known ? err.code : 'SERVER_ERROR',
    message: (err && err.message) ? err.message : String(err),
    details: (err && err.details !== undefined) ? err.details : null
  };
}

/** Bungkus fungsi publik: hasil selalu {ok, data} atau {ok:false, code, message}. */
function run_(fn) {
  try {
    return ok_(fn());
  } catch (err) {
    return fail_(err);
  }
}

function props_() {
  return PropertiesService.getScriptProperties();
}

function tz_() {
  return Session.getScriptTimeZone() || 'Asia/Jakarta';
}

function formatDate_(date, pattern) {
  if (!(date instanceof Date) || isNaN(date.getTime())) return date ? String(date) : '';
  return Utilities.formatDate(date, tz_(), pattern || 'dd/MM/yyyy HH:mm:ss');
}

function nowIso_() {
  return formatDate_(new Date(), "yyyy-MM-dd'T'HH:mm:ss");
}

/** 1995 → "1.995" */
function fmtNum_(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function isBlank_(v) {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
}

function toHex_(bytes) {
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function sha256Hex_(text) {
  return toHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8));
}

function headerKey_(v) {
  return String(v === null || v === undefined ? '' : v).replace(/\s+/g, '').toLowerCase();
}

/* ============================================================================
 *  4. AKSES SPREADSHEET & VALIDASI STRUKTUR
 * ==========================================================================*/

let SS_CACHE_ = null;

function extractSpreadsheetId_(value) {
  const s = String(value || '').trim();
  const m = s.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  return m ? m[1] : s;
}

function getSpreadsheet_() {
  if (SS_CACHE_) return SS_CACHE_;
  const id = extractSpreadsheetId_(props_().getProperty(PROP.SPREADSHEET_ID) || CONFIG.SPREADSHEET_ID);
  if (id) {
    try {
      SS_CACHE_ = SpreadsheetApp.openById(id);
      return SS_CACHE_;
    } catch (e) {
      throw appError_('NOT_CONFIGURED',
        'Spreadsheet database tidak dapat dibuka. Periksa SPREADSHEET_ID di Script Properties dan pastikan akun deployer memiliki akses edit. (' + e.message + ')');
    }
  }
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) {
    SS_CACHE_ = active;
    return SS_CACHE_;
  }
  throw appError_('NOT_CONFIGURED', 'SPREADSHEET_ID belum diatur. Isi Script Properties → SPREADSHEET_ID dengan ID Google Spreadsheet database.');
}

function getRequiredSheet_(ss, name) {
  const sh = ss.getSheetByName(name);
  if (!sh) {
    throw appError_('SHEET_NOT_FOUND', 'Sheet "' + name + '" tidak ditemukan pada spreadsheet "' + ss.getName() + '". Proses dihentikan tanpa perubahan data.');
  }
  return sh;
}

function assertHeaders_(sheet, headerRow, expected, columns, label) {
  if (!CONFIG.STRICT_HEADER_CHECK) return;
  const lastCol = Math.max.apply(null, columns);
  if (sheet.getMaxColumns() < lastCol) {
    throw appError_('INVALID_STRUCTURE', 'Struktur sheet "' + label + '" tidak sesuai: jumlah kolom kurang dari ' + lastCol + '.');
  }
  const row = sheet.getRange(headerRow, 1, 1, lastCol).getDisplayValues()[0];
  const problems = [];
  columns.forEach(function (col) {
    const want = expected[col - 1];
    const got = row[col - 1];
    if (headerKey_(got) !== headerKey_(want)) {
      problems.push('Kolom ' + String.fromCharCode(64 + col) + headerRow + ' seharusnya "' + want + '", ditemukan "' + (got || '(kosong)') + '"');
    }
  });
  if (problems.length) {
    throw appError_('INVALID_STRUCTURE', 'Struktur header sheet "' + label + '" tidak sesuai. ' + problems.join('; ') + '.', { sheet: label, problems: problems });
  }
}

function getDbSheet_(ss) {
  const sh = getRequiredSheet_(ss, CONFIG.SHEETS.DB);
  assertHeaders_(sh, CONFIG.DB.HEADER_ROW, CONFIG.DB.HEADERS, [1, 2], CONFIG.SHEETS.DB);
  return sh;
}

function getRcvSheet_(ss) {
  const sh = getRequiredSheet_(ss, CONFIG.SHEETS.RCV);
  assertHeaders_(sh, CONFIG.RCV.HEADER_ROW, CONFIG.RCV.HEADERS, [1, 3, 4], CONFIG.SHEETS.RCV);
  return sh;
}

/** Baris terakhir yang berisi nilai/formula pada kolom A atau B (>= START_ROW-1). */
function findLastDataRowAB_(sheet) {
  const start = CONFIG.DB.START_ROW;
  const last = sheet.getLastRow();
  if (last < start) return start - 1;
  const range = sheet.getRange(start, 1, last - start + 1, 2);
  const values = range.getValues();
  const formulas = range.getFormulas();
  for (let i = values.length - 1; i >= 0; i--) {
    if (!isBlank_(values[i][0]) || !isBlank_(values[i][1]) || formulas[i][0] || formulas[i][1]) {
      return start + i;
    }
  }
  return start - 1;
}

/** Hitung isi DB ITEM SO saat ini. */
function readDbItems_(sheet) {
  const start = CONFIG.DB.START_ROW;
  const last = findLastDataRowAB_(sheet);
  if (last < start) return [];
  return sheet.getRange(start, 1, last - start + 1, 2).getValues()
    .filter(function (r) { return !isBlank_(r[0]); })
    .map(function (r) { return [String(r[0]), isBlank_(r[1]) ? '' : String(r[1])]; });
}

/* ============================================================================
 *  5. AUTENTIKASI & SESI
 * ==========================================================================*/

function getUsers_() {
  const raw = props_().getProperty(PROP.USERS);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    throw appError_('NOT_CONFIGURED', 'Data akun (AUTH_USERS) rusak. Jalankan ulang initializeAdminAccount().');
  }
}

function saveUsers_(users) {
  const json = JSON.stringify(users);
  if (json.length > 8500) throw new Error('Kapasitas penyimpanan akun penuh (maks ±25 akun).');
  props_().setProperty(PROP.USERS, json);
}

function randomSaltB64_() {
  const seed = Utilities.getUuid() + Utilities.getUuid() + Date.now() + Math.random();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed);
  return Utilities.base64Encode(digest.slice(0, 16));
}

/** PBKDF2-HMAC-SHA256 (1 blok, 32 byte) dengan Utilities bawaan Apps Script. */
function pbkdf2_(password, saltB64, iterations) {
  const pwd = Utilities.newBlob(String(password)).getBytes();
  const salt = Utilities.base64Decode(saltB64);
  let u = Utilities.computeHmacSha256Signature(salt.concat([0, 0, 0, 1]), pwd);
  const t = u.slice();
  for (let i = 1; i < iterations; i++) {
    u = Utilities.computeHmacSha256Signature(u, pwd);
    for (let j = 0; j < t.length; j++) t[j] ^= u[j];
  }
  return Utilities.base64Encode(t);
}

function safeEqual_(a, b) {
  a = String(a);
  b = String(b);
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function verifyPassword_(password, record) {
  const hash = pbkdf2_(password, record.salt, record.iter || CONFIG.HASH_ITERATIONS);
  return safeEqual_(hash, record.hash);
}

function getSessionEpoch_() {
  return props_().getProperty(PROP.SESSION_EPOCH) || '1';
}

function publicUser_(rec) {
  return { username: rec.username, name: rec.name || rec.username, role: rec.role || 'admin' };
}

function createSession_(rec) {
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').toLowerCase();
  const payload = {
    u: rec.username,
    n: rec.name || rec.username,
    r: rec.role || 'admin',
    e: getSessionEpoch_(),
    iat: Date.now()
  };
  CacheService.getScriptCache().put(CACHE_PREFIX.SESSION + token, JSON.stringify(payload), CONFIG.SESSION_TTL_SEC);
  return token;
}

/** Validasi token sesi. Melempar SESSION_EXPIRED bila tidak valid. Sliding expiration. */
function requireSession_(token) {
  const t = String(token || '');
  if (!/^[a-f0-9]{64}$/.test(t)) {
    throw appError_('SESSION_EXPIRED', 'Sesi tidak valid. Silakan login kembali.');
  }
  const cache = CacheService.getScriptCache();
  const key = CACHE_PREFIX.SESSION + t;
  const raw = cache.get(key);
  if (!raw) throw appError_('SESSION_EXPIRED', 'Sesi login telah berakhir. Silakan login kembali.');

  let s;
  try { s = JSON.parse(raw); } catch (e) { s = null; }
  if (!s || s.e !== getSessionEpoch_()) {
    cache.remove(key);
    throw appError_('SESSION_EXPIRED', 'Sesi login telah dicabut. Silakan login kembali.');
  }
  const rec = getUsers_()[String(s.u).toLowerCase()];
  if (!rec || rec.active === false) {
    cache.remove(key);
    throw appError_('SESSION_EXPIRED', 'Akun tidak lagi aktif. Hubungi administrator.');
  }
  cache.put(key, raw, CONFIG.SESSION_TTL_SEC);
  return { username: rec.username, name: rec.name || rec.username, role: rec.role || 'admin', token: t };
}

function sessionLabel_(session) {
  return session.name && session.name !== session.username ? session.name + ' (' + session.username + ')' : session.username;
}

/**
 * Login. Validasi sepenuhnya di server; percobaan gagal dibatasi per username.
 * @return {{ok:boolean, data?:{token:string,user:Object,expiresInSec:number}}}
 */
function loginUser(username, password) {
  return run_(function () {
    const u = String(username || '').trim();
    const p = String(password || '');
    if (!u || !p) throw appError_('AUTH_FAILED', 'Username dan password wajib diisi.');
    if (u.length > 64 || p.length > 256) throw appError_('AUTH_FAILED', 'Username atau password salah.');

    const users = getUsers_();
    if (!Object.keys(users).length) {
      throw appError_('NOT_CONFIGURED', 'Akun administrator belum dikonfigurasi. Administrator perlu menjalankan initializeAdminAccount() di editor Apps Script.');
    }

    const cache = CacheService.getScriptCache();
    const failKey = CACHE_PREFIX.LOGIN_FAIL + sha256Hex_(u.toLowerCase()).slice(0, 40);
    const fails = Number(cache.get(failKey) || 0);
    if (fails >= CONFIG.LOGIN_MAX_ATTEMPTS) {
      throw appError_('AUTH_LOCKED', 'Terlalu banyak percobaan login gagal. Akun dikunci sementara selama ' + Math.round(CONFIG.LOGIN_LOCK_SEC / 60) + ' menit.');
    }

    const rec = users[u.toLowerCase()];
    let valid = false;
    if (rec) {
      valid = verifyPassword_(p, rec) && rec.active !== false;
    } else {
      // Samakan waktu respons agar username tidak dapat ditebak dari durasi.
      pbkdf2_(p, 'AAAAAAAAAAAAAAAAAAAAAA==', CONFIG.HASH_ITERATIONS);
    }

    if (!valid) {
      cache.put(failKey, String(fails + 1), CONFIG.LOGIN_LOCK_SEC);
      const left = CONFIG.LOGIN_MAX_ATTEMPTS - fails - 1;
      throw appError_('AUTH_FAILED', 'Username atau password salah.' + (left > 0 && left <= 2 ? ' Sisa percobaan: ' + left + '.' : ''));
    }

    cache.remove(failKey);
    const token = createSession_(rec);
    console.log('[LOGIN] ' + rec.username);
    return { token: token, user: publicUser_(rec), expiresInSec: CONFIG.SESSION_TTL_SEC };
  });
}

function validateSession(token) {
  return run_(function () {
    const s = requireSession_(token);
    return { valid: true, user: { username: s.username, name: s.name, role: s.role }, expiresInSec: CONFIG.SESSION_TTL_SEC };
  });
}

function logoutUser(token) {
  return run_(function () {
    const t = String(token || '');
    if (/^[a-f0-9]{64}$/.test(t)) CacheService.getScriptCache().remove(CACHE_PREFIX.SESSION + t);
    return { loggedOut: true };
  });
}

/* ============================================================================
 *  6. NORMALISASI & DATA RCV
 * ==========================================================================*/

/**
 * Normalisasi Nama Item:
 *  - trim awal/akhir,
 *  - hapus seluruh spasi tepat setelah "]" penutup kode item di awal teks.
 *  "[IB10400030] Sugar Brown Sachet" → "[IB10400030]Sugar Brown Sachet"
 *  Spasi antar kata, huruf, dan kode item tidak diubah.
 */
function normalizeItemName(value) {
  if (value === null || value === undefined) return '';
  const s = String(value).trim();
  if (!s) return '';
  return s.replace(/^(\[[^\]\r\n]*\])\s+/, '$1');
}

/** Kunci pencocokan (internal): spasi ganda diringkas, tanpa beda huruf besar/kecil. */
function matchKey_(normalizedName) {
  const k = String(normalizedName).replace(/\s+/g, ' ');
  return CONFIG.MATCH_CASE_INSENSITIVE ? k.toUpperCase() : k;
}

function buildPair_(convert, uom) {
  const c = String(convert === null || convert === undefined ? '' : convert).trim();
  const u = String(uom === null || uom === undefined ? '' : uom).trim();
  if (!c && !u) return '';
  if (!c) return u;
  if (!u) return c;
  return c + ' ' + u;
}

/**
 * Bangun peta RCV: matchKey → { name, pairs[], text, rows }.
 * CONVERT & Uom_convert dibaca sebagai teks tampilan (sesuai yang terlihat di sheet).
 */
function getRCVMapping_(ss) {
  const sh = getRcvSheet_(ss);
  const start = CONFIG.RCV.START_ROW;
  const last = sh.getLastRow();
  const map = Object.create(null);
  const result = { map: map, totalRows: 0, itemCount: 0, pairCount: 0, emptyConversion: 0 };
  if (last < start) return result;

  const n = last - start + 1;
  const names = sh.getRange(start, 1, n, 1).getValues();
  const conv = sh.getRange(start, 3, n, 2).getDisplayValues();

  for (let i = 0; i < n; i++) {
    const name = normalizeItemName(names[i][0]);
    if (!name) continue;
    result.totalRows++;
    const key = matchKey_(name);
    let entry = map[key];
    if (!entry) {
      entry = map[key] = { name: name, pairs: [], seen: Object.create(null), rows: 0 };
      result.itemCount++;
    }
    entry.rows++;
    const pair = buildPair_(conv[i][0], conv[i][1]);
    if (!pair || entry.seen[pair]) continue;
    entry.seen[pair] = true;
    entry.pairs.push(pair);
    result.pairCount++;
  }

  Object.keys(map).forEach(function (k) {
    const e = map[k];
    e.text = e.pairs.join(CONFIG.PAIR_SEPARATOR);
    delete e.seen;
    if (!e.text) result.emptyConversion++;
  });
  return result;
}

/** Ringkasan mapping RCV (publik, butuh sesi). */
function getRCVMapping(token) {
  return run_(function () {
    requireSession_(token);
    const rcv = getRCVMapping_(getSpreadsheet_());
    return {
      totalRows: rcv.totalRows,
      itemCount: rcv.itemCount,
      pairCount: rcv.pairCount,
      itemsWithoutConversion: rcv.emptyConversion
    };
  });
}

/* ============================================================================
 *  7. PEMROSESAN DATA EXCEL
 * ==========================================================================*/

function validateUploadPayload_(payload) {
  if (!payload || typeof payload !== 'object') throw appError_('INVALID_FILE', 'Data upload tidak valid.');
  const fileName = String(payload.fileName || '').trim();
  if (!fileName) throw appError_('INVALID_FILE', 'Nama file tidak ditemukan.');
  if (!/\.xlsx$/i.test(fileName)) throw appError_('INVALID_FILE', 'File "' + fileName + '" bukan file .xlsx. Hanya format .xlsx yang diterima.');
  const size = Number(payload.fileSize || 0);
  if (!(size > 0)) throw appError_('INVALID_FILE', 'File kosong (0 byte).');
  if (size > CONFIG.EXCEL.MAX_FILE_BYTES) throw appError_('INVALID_FILE', 'Ukuran file melebihi batas ' + Math.round(CONFIG.EXCEL.MAX_FILE_BYTES / 1048576) + ' MB.');

  const header = Array.isArray(payload.header) ? payload.header : [];
  if (CONFIG.STRICT_HEADER_CHECK && headerKey_(header[0]) !== headerKey_(CONFIG.EXCEL.HEADERS[0])) {
    throw appError_('INVALID_FILE', 'Header file tidak sesuai template: sel A' + CONFIG.EXCEL.HEADER_ROW + ' harus "' + CONFIG.EXCEL.HEADERS[0] + '", ditemukan "' + (header[0] || '(kosong)') + '".');
  }
  const rows = payload.rows;
  if (!Array.isArray(rows)) throw appError_('INVALID_FILE', 'Data Nama Item tidak ditemukan pada file.');
  if (rows.length > CONFIG.MAX_UPLOAD_ROWS) {
    throw appError_('TOO_MANY_ROWS', 'Jumlah baris (' + rows.length + ') melebihi batas maksimum ' + CONFIG.MAX_UPLOAD_ROWS + ' baris.');
  }

  const warnings = [];
  for (let c = 1; c < CONFIG.EXCEL.HEADERS.length; c++) {
    if (headerKey_(header[c]) !== headerKey_(CONFIG.EXCEL.HEADERS[c])) {
      warnings.push('Header kolom ' + String.fromCharCode(65 + c) + CONFIG.EXCEL.HEADER_ROW + ' tertulis "' + (header[c] || '(kosong)') + '" (template: "' + CONFIG.EXCEL.HEADERS[c] + '"). Kolom ini tidak digunakan.');
    }
  }
  return { fileName: fileName, fileSize: size, sheetName: String(payload.sheetName || ''), rows: rows, warnings: warnings };
}

/**
 * Normalisasi + deduplikasi Nama Item dari Excel.
 * Duplikat ditentukan dari kunci pencocokan; kemunculan pertama dipertahankan,
 * urutan mengikuti urutan baris pada file.
 */
function processExcelData_(payload) {
  const v = validateUploadPayload_(payload);
  const start = CONFIG.EXCEL.START_ROW;
  const entries = [];
  const uniques = [];
  const index = Object.create(null);
  let blankRows = 0;
  let duplicateRows = 0;

  for (let i = 0; i < v.rows.length; i++) {
    const raw = v.rows[i] === null || v.rows[i] === undefined ? '' : String(v.rows[i]);
    const name = normalizeItemName(raw);
    const excelRow = start + i;
    if (!name) { blankRows++; continue; }
    if (name.length > CONFIG.MAX_NAME_LENGTH) {
      throw appError_('INVALID_FILE', 'Nama Item pada baris ' + excelRow + ' terlalu panjang (' + name.length + ' karakter).');
    }
    const key = matchKey_(name);
    let u = index[key];
    if (u === undefined) {
      u = index[key] = uniques.length;
      uniques.push({ name: name, key: key, firstRow: excelRow, occurrences: 1 });
      entries.push({ row: excelRow, raw: raw, u: u, dup: false });
    } else {
      uniques[u].occurrences++;
      duplicateRows++;
      entries.push({ row: excelRow, raw: raw, u: u, dup: true });
    }
  }

  if (!uniques.length) {
    throw appError_('EMPTY_DATA', 'Tidak ada Nama Item yang terbaca di kolom A mulai baris ' + start + '. Periksa kembali file Stock Opname.');
  }

  const fingerprint = sha256Hex_(uniques.map(function (x) { return x.name; }).join('\u0001'));
  return {
    fileName: v.fileName,
    fileSize: v.fileSize,
    sheetName: v.sheetName,
    warnings: v.warnings,
    entries: entries,
    uniques: uniques,
    fingerprint: fingerprint,
    stats: {
      totalRows: v.rows.length,
      blankRows: blankRows,
      totalNames: entries.length,
      uniqueCount: uniques.length,
      duplicateRows: duplicateRows,
      duplicateItems: uniques.filter(function (x) { return x.occurrences > 1; }).length
    }
  };
}

/** Versi publik (butuh sesi): ringkasan hasil normalisasi tanpa menyentuh database. */
function processExcelData(token, payload) {
  return run_(function () {
    requireSession_(token);
    const p = processExcelData_(payload);
    return {
      stats: p.stats,
      warnings: p.warnings,
      fingerprint: p.fingerprint,
      uniqueNames: p.uniques.map(function (x) { return x.name; })
    };
  });
}

/** Cocokkan item unik ke RCV. */
function analyzeAgainstRcv_(processed, rcv) {
  let matched = 0;
  let matchedNoConversion = 0;
  const uniques = processed.uniques.map(function (u) {
    const entry = rcv.map[u.key];
    if (entry) {
      matched++;
      if (!entry.text) matchedNoConversion++;
    }
    return { name: u.name, matched: !!entry, text: entry ? entry.text : '', firstRow: u.firstRow, occurrences: u.occurrences };
  });
  return {
    uniques: uniques,
    matched: matched,
    notMatched: uniques.length - matched,
    matchedNoConversion: matchedNoConversion
  };
}

/* ============================================================================
 *  7B. TANDA EDIT MANUAL
 *  Isi kolom B yang diedit lewat aplikasi dicatat di sheet tersembunyi. Tanda
 *  berlaku selama isi DB ITEM SO masih sama dengan catatan; bila isinya sudah
 *  diganti dengan sengaja (mis. sinkronisasi "timpa edit manual"), tanda gugur.
 * ==========================================================================*/

/** matchKey → { text, row }. */
function loadManualEdits_(ss) {
  const map = Object.create(null);
  const sh = ss.getSheetByName(CONFIG.SHEETS.MANUAL);
  if (!sh || sh.getLastRow() < 2) return map;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r, i) {
    const text = String(r[1]).trim();
    if (!isBlank_(r[0]) && text) map[matchKey_(normalizeItemName(r[0]))] = { text: text, row: i + 2 };
  });
  return map;
}

function saveManualEdit_(ss, name, text, user) {
  let sh = ss.getSheetByName(CONFIG.SHEETS.MANUAL);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.SHEETS.MANUAL, ss.getNumSheets());
    sh.getRange(1, 1, 1, CONFIG.MANUAL_HEADERS.length).setValues([CONFIG.MANUAL_HEADERS]).setFontWeight('bold');
    sh.hideSheet();
  }
  const found = loadManualEdits_(ss)[matchKey_(normalizeItemName(name))];
  const row = found ? found.row : Math.max(sh.getLastRow(), 1) + 1;
  ensureRows_(sh, row);
  sh.getRange(row, 1, 1, 4).setValues([[safeCell_(name), safeCell_(text), user, new Date()]]);
}

function removeManualEdit_(ss, name) {
  const found = loadManualEdits_(ss)[matchKey_(normalizeItemName(name))];
  if (found) ss.getSheetByName(CONFIG.SHEETS.MANUAL).getRange(found.row, 1, 1, 4).clearContent();
}

function isManual_(manual, name, uom) {
  const m = manual[matchKey_(normalizeItemName(name))];
  return !!m && m.text === String(uom).trim();
}

/**
 * Terapkan hasil edit manual ke hasil analisis upload Excel. Item yang sempat
 * hilang dari database lalu muncul lagi di file mendapat kembali hasil editnya.
 */
function applyManualEdits_(ss, processed, analysis, currentItems) {
  const manual = loadManualEdits_(ss);
  const inDb = Object.create(null);
  currentItems.forEach(function (r) {
    const key = matchKey_(normalizeItemName(r[0]));
    inDb[key] = inDb[key] || isManual_(manual, r[0], r[1]);
  });
  let kept = 0;
  analysis.uniques.forEach(function (u, i) {
    const key = processed.uniques[i].key;
    u.manual = !!manual[key] && inDb[key] !== false;
    if (u.manual) {
      u.text = manual[key].text;
      kept++;
    }
  });
  analysis.manualKept = kept;
  analysis.matchedNoConversion = analysis.uniques.filter(function (u) { return u.matched && !u.text; }).length;
}

/* ============================================================================
 *  8. PREVIEW
 * ==========================================================================*/

/**
 * Preview sebelum update — TIDAK mengubah data apa pun.
 * payload: { fileName, fileSize, sheetName, header:[A2..D2], rows:[kolom A mulai baris 3] }
 */
function previewUpdate(token, payload) {
  return run_(function () {
    requireSession_(token);
    const ss = getSpreadsheet_();
    const dbSheet = getDbSheet_(ss);
    const rcv = getRCVMapping_(ss);
    const processed = processExcelData_(payload);
    const analysis = analyzeAgainstRcv_(processed, rcv);
    const currentItems = readDbItems_(dbSheet);
    const currentDb = currentItems.length;
    applyManualEdits_(ss, processed, analysis, currentItems);
    const newUom = Object.create(null);
    processed.uniques.forEach(function (u, i) { newUom[u.key] = analysis.uniques[i].text; });
    let overwritten = 0;
    let cleared = 0;
    currentItems.forEach(function (r) {
      const next = newUom[matchKey_(normalizeItemName(r[0]))];
      if (next === undefined || !r[1].trim() || r[1].trim() === next) return;
      if (next) overwritten++; else cleared++;
    });

    const warnings = processed.warnings.slice();
    const row2 = CONFIG.DB.START_ROW - 1;
    const row2Name = dbSheet.getRange(row2, CONFIG.DB.COL_NAME).getDisplayValues()[0][0];
    if (row2 > CONFIG.DB.HEADER_ROW && !isBlank_(row2Name)) {
      warnings.push('Baris ' + row2 + ' sheet ' + CONFIG.SHEETS.DB + ' berisi "' + row2Name + '" dan tidak akan diubah, karena data dimulai dari baris ' + CONFIG.DB.START_ROW + '.');
    }
    if (!rcv.itemCount) warnings.push('Sheet RCV tidak berisi data. Seluruh item akan berstatus NOT MATCHED.');
    if (processed.stats.duplicateRows) {
      warnings.push(fmtNum_(processed.stats.duplicateRows) + ' baris duplikat terdeteksi (' + fmtNum_(processed.stats.duplicateItems) + ' item). Hanya kemunculan pertama yang ditulis ke database.');
    }
    if (overwritten || cleared) {
      warnings.push('Isi UOM > Alt UOM lama yang bukan hasil edit lewat aplikasi akan berubah: ' + fmtNum_(overwritten) + ' item diganti data RCV, ' + fmtNum_(cleared) + ' item dikosongkan karena tidak punya konversi di RCV.');
    }
    if (analysis.matchedNoConversion) {
      warnings.push(fmtNum_(analysis.matchedNoConversion) + ' item ditemukan di RCV tetapi CONVERT dan Uom_convert kosong; kolom B akan dikosongkan untuk item tersebut.');
    }

    return {
      fileName: processed.fileName,
      fingerprint: processed.fingerprint,
      warnings: warnings,
      stats: {
        totalRows: processed.stats.totalRows,
        blankRows: processed.stats.blankRows,
        totalNames: processed.stats.totalNames,
        uniqueCount: processed.stats.uniqueCount,
        duplicateRows: processed.stats.duplicateRows,
        duplicateItems: processed.stats.duplicateItems,
        matched: analysis.matched,
        notMatched: analysis.notMatched,
        matchedNoConversion: analysis.matchedNoConversion,
        currentDbCount: currentDb,
        manualKept: analysis.manualKept,
        rcvItemCount: rcv.itemCount,
        rcvRowCount: rcv.totalRows
      },
      // uniques: [nama normalisasi, matched(1/0), teks UOM > Alt UOM, baris pertama, jumlah kemunculan, edit manual(1/0)]
      uniques: analysis.uniques.map(function (u) { return [u.name, u.matched ? 1 : 0, u.text, u.firstRow, u.occurrences, u.manual ? 1 : 0]; }),
      // rows: [baris Excel, nama asli, index unik, duplikat(1/0)]
      rows: processed.entries.map(function (e) { return [e.row, e.raw, e.u, e.dup ? 1 : 0]; })
    };
  });
}

/* ============================================================================
 *  9. EKSEKUSI UPDATE DATABASE
 * ==========================================================================*/

/**
 * Teks siap tulis untuk setValues(). Teks yang akan ditafsirkan Sheets sebagai
 * formula, angka, atau tanggal ("=A1", "1/2", "5 mei") diberi awalan ' agar tetap teks.
 */
function safeCell_(v) {
  const s = String(v === null || v === undefined ? '' : v);
  const risky = /^[=+'@-]/.test(s) || /^[\d.,:\/\s%-]+$/.test(s) || /^(true|false|benar|salah)$/i.test(s) ||
    /^\d{1,4}[\s\/.-](jan|feb|mar|apr|mei|may|jun|jul|agu|ags|aug|sep|okt|oct|nov|des|dec)[a-z]*([\s\/.,-]+\d{1,4})?$/i.test(s) ||
    /^(jan|feb|mar|apr|mei|may|jun|jul|agu|ags|aug|sep|okt|oct|nov|des|dec)[a-z]*[\s\/.,-]+\d{1,4}/i.test(s);
  return s && risky ? "'" + s : s;
}

/** Nilai hasil getValues() yang akan ditulis kembali: angka & tanggal apa adanya, teks diamankan. */
function restoreCell_(v) {
  return typeof v === 'string' ? safeCell_(v) : v;
}

function ensureRows_(sheet, lastRowNeeded) {
  const max = sheet.getMaxRows();
  if (max < lastRowNeeded) sheet.insertRowsAfter(max, lastRowNeeded - max);
}

function saveBackup_(ss, snapshotValues, meta) {
  if (!CONFIG.ENABLE_PERSISTENT_BACKUP) return null;
  let sh = ss.getSheetByName(CONFIG.SHEETS.BACKUP);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.SHEETS.BACKUP, ss.getNumSheets());
    sh.hideSheet();
  }
  sh.clearContents();
  const rows = [CONFIG.DB.HEADERS.slice()].concat(snapshotValues.map(function (r) {
    return [restoreCell_(r[0]), restoreCell_(r[1])];
  }));
  ensureRows_(sh, rows.length);
  if (sh.getMaxColumns() < 2) sh.insertColumnsAfter(sh.getMaxColumns(), 2 - sh.getMaxColumns());
  sh.getRange(1, 1, rows.length, 2).setValues(rows);
  const info = {
    createdAt: nowIso_(),
    createdAtLabel: formatDate_(new Date()),
    user: meta.user,
    reason: meta.reason,
    fileName: meta.fileName || '',
    rows: snapshotValues.length
  };
  props_().setProperty(PROP.BACKUP_META, JSON.stringify(info));
  return info;
}

function getBackupMeta_() {
  const raw = props_().getProperty(PROP.BACKUP_META);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

/** Kembalikan snapshot (nilai/formula) ke kolom A:B mulai START_ROW. */
function restoreSnapshot_(sheet, snapshot, coverLastRow) {
  const start = CONFIG.DB.START_ROW;
  const total = coverLastRow - start + 1;
  if (total <= 0) return;
  const data = [];
  for (let i = 0; i < total; i++) data.push(snapshot[i] ? [snapshot[i][0], snapshot[i][1]] : ['', '']);
  sheet.getRange(start, 1, total, 2).setValues(data);
}

/** Baca ulang kolom A setelah penulisan dan pastikan identik. */
function verifyWrite_(sheet, values) {
  const start = CONFIG.DB.START_ROW;
  const actual = sheet.getRange(start, 1, values.length, 1).getValues();
  let mismatch = 0;
  let firstBad = -1;
  for (let i = 0; i < values.length; i++) {
    const expected = String(values[i][0]).replace(/^'/, '');
    if (String(actual[i][0]) !== expected) {
      mismatch++;
      if (firstBad < 0) firstBad = start + i;
    }
  }
  if (mismatch) throw new Error('Verifikasi gagal: ' + mismatch + ' baris kolom A tidak sesuai (pertama di baris ' + firstBad + ').');
}

/**
 * Tulis kolom A:B DB ITEM SO secara batch dengan backup + verifikasi + rollback otomatis.
 * values: [[nama, uomText], ...]
 */
function writeDbAtomic_(ss, sheet, values, meta, steps) {
  const start = CONFIG.DB.START_ROW;
  let t = Date.now();

  // 1) Snapshot kolom A:B lama (nilai + formula) untuk rollback.
  const oldLast = findLastDataRowAB_(sheet);
  const oldCount = Math.max(0, oldLast - start + 1);
  let snapValues = [];
  let snapshot = [];
  if (oldCount) {
    const r = sheet.getRange(start, 1, oldCount, 2);
    snapValues = r.getValues();
    const f = r.getFormulas();
    snapshot = snapValues.map(function (row, i) {
      return [f[i][0] || restoreCell_(row[0]), f[i][1] || restoreCell_(row[1])];
    });
  }
  const backup = meta.skipBackup ? getBackupMeta_() : saveBackup_(ss, snapValues, meta);
  steps.push({ name: meta.skipBackup ? 'Snapshot data lama (memori)' : 'Backup snapshot kolom A:B', ms: Date.now() - t });

  // 2) Tulis batch.
  t = Date.now();
  const newLast = start + values.length - 1;
  try {
    if (values.length) {
      ensureRows_(sheet, newLast);
      sheet.getRange(start, 1, values.length, 2).setValues(values);
    }
    if (oldLast > newLast) {
      sheet.getRange(Math.max(newLast + 1, start), 1, oldLast - Math.max(newLast + 1, start) + 1, 2).clearContent();
    }
    SpreadsheetApp.flush();
    steps.push({ name: 'Menulis kolom A & B (batch)', ms: Date.now() - t });

    t = Date.now();
    if (values.length) verifyWrite_(sheet, values);
    steps.push({ name: 'Verifikasi hasil penulisan', ms: Date.now() - t });
  } catch (err) {
    console.error('[WRITE_FAILED] ' + (err && err.stack ? err.stack : err));
    let rolledBack = false;
    try {
      restoreSnapshot_(sheet, snapshot, Math.max(oldLast, newLast));
      SpreadsheetApp.flush();
      rolledBack = true;
    } catch (rbErr) {
      console.error('[ROLLBACK_FAILED] ' + (rbErr && rbErr.stack ? rbErr.stack : rbErr));
    }
    throw appError_('UPDATE_FAILED',
      'Penulisan database gagal: ' + (err && err.message ? err.message : err) + '. ' +
      (rolledBack
        ? 'Database telah dikembalikan otomatis ke kondisi sebelum update.'
        : 'Rollback otomatis gagal — gunakan menu Riwayat Update → Pulihkan Snapshot.'),
      { rolledBack: rolledBack });
  }
  return { previousCount: oldCount, backup: backup };
}

/**
 * Proses update database.
 * payload: sama dengan previewUpdate + { fingerprint } dari hasil preview.
 */
function executeDatabaseUpdate(token, payload) {
  const t0 = Date.now();
  const steps = [];
  let session;
  try {
    session = requireSession_(token);
  } catch (err) {
    return fail_(err);
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_WAIT_MS)) {
    return fail_(appError_('BUSY', 'Proses update lain sedang berjalan. Tunggu beberapa saat lalu coba lagi.'));
  }

  const fileName = payload && payload.fileName ? String(payload.fileName) : '-';
  let ss = null;
  let processed = null;
  let analysis = null;
  try {
    let t = Date.now();
    ss = getSpreadsheet_();
    const dbSheet = getDbSheet_(ss);
    const rcv = getRCVMapping_(ss);
    steps.push({ name: 'Validasi sheet & memuat data RCV', ms: Date.now() - t });

    t = Date.now();
    processed = processExcelData_(payload);
    if (payload.fingerprint && payload.fingerprint !== processed.fingerprint) {
      throw appError_('PREVIEW_MISMATCH', 'Data yang dikirim berbeda dengan hasil preview. Silakan lakukan Preview Data ulang.');
    }
    analysis = analyzeAgainstRcv_(processed, rcv);
    applyManualEdits_(ss, processed, analysis, readDbItems_(dbSheet));
    const values = analysis.uniques.map(function (u) { return [safeCell_(u.name), safeCell_(u.text)]; });
    steps.push({ name: 'Normalisasi, deduplikasi & pencocokan RCV', ms: Date.now() - t });

    const write = writeDbAtomic_(ss, dbSheet, values, {
      user: sessionLabel_(session), reason: 'Sebelum update', fileName: fileName
    }, steps);

    const durationMs = Date.now() - t0;
    const finishedAt = new Date();
    t = Date.now();
    appendLog_(ss, {
      timestamp: finishedAt,
      user: sessionLabel_(session),
      fileName: fileName,
      totalUpload: processed.stats.totalNames,
      matched: analysis.matched,
      notMatched: analysis.notMatched,
      status: CONFIG.STATUS.SUCCESS,
      unique: processed.stats.uniqueCount,
      duplicates: processed.stats.duplicateRows,
      blanks: processed.stats.blankRows,
      durationSec: durationMs / 1000,
      note: 'Item lama: ' + write.previousCount + ' → item baru: ' + values.length + '. Edit manual dipertahankan: ' + analysis.manualKept
    });
    steps.push({ name: 'Mencatat LOG UPDATE', ms: Date.now() - t });

    return ok_({
      fileName: fileName,
      user: sessionLabel_(session),
      updatedAt: formatDate_(finishedAt),
      durationMs: Date.now() - t0,
      steps: steps,
      stats: {
        totalRows: processed.stats.totalRows,
        totalProcessed: processed.stats.totalNames,
        uniqueCount: processed.stats.uniqueCount,
        updated: values.length,
        matched: analysis.matched,
        notMatched: analysis.notMatched,
        matchedNoConversion: analysis.matchedNoConversion,
        manualKept: analysis.manualKept,
        duplicateRows: processed.stats.duplicateRows,
        blankRows: processed.stats.blankRows,
        previousCount: write.previousCount
      },
      notMatched: analysis.uniques
        .filter(function (u) { return !u.matched; })
        .map(function (u) { return [u.firstRow, u.name]; }),
      backup: write.backup
    });
  } catch (err) {
    if (ss && err && err.code !== 'SESSION_EXPIRED') {
      try {
        appendLog_(ss, {
          timestamp: new Date(),
          user: sessionLabel_(session),
          fileName: fileName,
          totalUpload: processed ? processed.stats.totalNames : '',
          matched: analysis ? analysis.matched : '',
          notMatched: analysis ? analysis.notMatched : '',
          status: CONFIG.STATUS.FAILED,
          unique: processed ? processed.stats.uniqueCount : '',
          duplicates: processed ? processed.stats.duplicateRows : '',
          blanks: processed ? processed.stats.blankRows : '',
          durationSec: (Date.now() - t0) / 1000,
          note: '[' + (err.code || 'SERVER_ERROR') + '] ' + (err.message || err)
        });
      } catch (logErr) {
        console.error('[LOG_FAILED] ' + logErr);
      }
    }
    return fail_(err);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Pulihkan kolom A:B DB ITEM SO dari snapshot terakhir (sheet BACKUP DB ITEM SO).
 */
function rollbackLastUpdate(token) {
  const t0 = Date.now();
  let session;
  try {
    session = requireSession_(token);
  } catch (err) {
    return fail_(err);
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_WAIT_MS)) {
    return fail_(appError_('BUSY', 'Proses lain sedang berjalan. Coba lagi beberapa saat lagi.'));
  }
  try {
    const ss = getSpreadsheet_();
    const meta = getBackupMeta_();
    const bk = ss.getSheetByName(CONFIG.SHEETS.BACKUP);
    if (!meta || !bk) throw appError_('NO_BACKUP', 'Snapshot backup belum tersedia.');
    const dbSheet = getDbSheet_(ss);

    const last = bk.getLastRow();
    const values = last >= 2
      ? bk.getRange(2, 1, last - 1, 2).getValues().map(function (r) {
        return [restoreCell_(r[0]), restoreCell_(r[1])];
      })
      : [];
    while (values.length && isBlank_(values[values.length - 1][0]) && isBlank_(values[values.length - 1][1])) values.pop();

    const steps = [];
    const write = writeDbAtomic_(ss, dbSheet, values, { skipBackup: true }, steps);
    appendLog_(ss, {
      timestamp: new Date(),
      user: sessionLabel_(session),
      fileName: 'Snapshot ' + (meta.createdAtLabel || meta.createdAt),
      totalUpload: values.length,
      matched: '',
      notMatched: '',
      status: CONFIG.STATUS.RESTORE,
      unique: values.length,
      duplicates: '',
      blanks: '',
      durationSec: (Date.now() - t0) / 1000,
      note: 'Pemulihan dari snapshot (' + (meta.fileName || '-') + '). Item sebelum pemulihan: ' + write.previousCount
    });
    return ok_({ restoredRows: values.length, previousCount: write.previousCount, snapshot: meta, durationMs: Date.now() - t0 });
  } catch (err) {
    return fail_(err);
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 *  9B. DATA DB ITEM SO: DAFTAR, SINKRONISASI RCV, EDIT MANUAL
 * ==========================================================================*/

/** Baca DB ITEM SO beserta nomor baris: [{row, name, uom}]. */
function readDbRows_(sheet) {
  const start = CONFIG.DB.START_ROW;
  const last = findLastDataRowAB_(sheet);
  if (last < start) return [];
  return sheet.getRange(start, 1, last - start + 1, 2).getValues()
    .map(function (r, i) { return { row: start + i, name: String(r[0]), uom: isBlank_(r[1]) ? '' : String(r[1]) }; })
    .filter(function (r) { return !isBlank_(r.name); });
}

/** Daftar item untuk tabel dashboard. items: [baris, nama, UOM > Alt UOM, matched(1/0), teks RCV, edit manual(1/0)]. */
function getDatabaseItems(token) {
  return run_(function () {
    requireSession_(token);
    const ss = getSpreadsheet_();
    const rows = readDbRows_(getDbSheet_(ss));
    const rcv = getRCVMapping_(ss);
    const manual = loadManualEdits_(ss);
    return {
      items: rows.map(function (r) {
        const e = rcv.map[matchKey_(normalizeItemName(r.name))];
        return [r.row, r.name, r.uom, e ? 1 : 0, e ? e.text : '', isManual_(manual, r.name, r.uom) ? 1 : 0];
      }),
      loadedAt: formatDate_(new Date())
    };
  });
}

/**
 * Hitung perubahan kolom B terhadap RCV.
 * Item yang tidak ada di RCV, atau ada tanpa konversi, tidak pernah diubah.
 */
function computeRcvSync_(ss, dbSheet) {
  const rows = readDbRows_(dbSheet);
  const rcv = getRCVMapping_(ss);
  const manual = loadManualEdits_(ss);
  const changes = [];
  let matched = 0;
  let kept = 0;
  rows.forEach(function (r) {
    const e = rcv.map[matchKey_(normalizeItemName(r.name))];
    if (e) matched++;
    if (!e || !e.text) {
      if (r.uom.trim()) kept++;
      return;
    }
    if (r.uom.trim() !== e.text) changes.push({ row: r.row, name: r.name, old: r.uom, text: e.text, manual: isManual_(manual, r.name, r.uom) });
  });
  return {
    changes: changes,
    total: rows.length,
    matched: matched,
    notMatched: rows.length - matched,
    kept: kept,
    fingerprint: sha256Hex_(JSON.stringify(changes))
  };
}

/** Preview sinkronisasi — TIDAK mengubah data. */
function previewRcvSync(token) {
  return run_(function () {
    requireSession_(token);
    const ss = getSpreadsheet_();
    const c = computeRcvSync_(ss, getDbSheet_(ss));
    return {
      total: c.total,
      matched: c.matched,
      notMatched: c.notMatched,
      kept: c.kept,
      fingerprint: c.fingerprint,
      changes: c.changes.map(function (x) { return [x.row, x.name, x.old, x.text, x.manual ? 1 : 0]; })
    };
  });
}

/** Tulis perubahan kolom B dalam satu batch, verifikasi, dan kembalikan bila gagal. */
function writeUomChanges_(sheet, changes) {
  const start = CONFIG.DB.START_ROW;
  const last = findLastDataRowAB_(sheet);
  const range = sheet.getRange(start, CONFIG.DB.COL_UOM, last - start + 1, 1);
  const formulas = range.getFormulas();
  const original = range.getValues().map(function (r, i) { return [formulas[i][0] || restoreCell_(r[0])]; });
  const next = original.map(function (r) { return [r[0]]; });
  changes.forEach(function (c) { next[c.row - start][0] = safeCell_(c.text); });
  try {
    range.setValues(next);
    SpreadsheetApp.flush();
    const actual = range.getValues();
    const bad = changes.filter(function (c) { return String(actual[c.row - start][0]) !== c.text; });
    if (bad.length) throw new Error('Verifikasi gagal pada ' + bad.length + ' baris (pertama di baris ' + bad[0].row + ')');
  } catch (err) {
    console.error('[SYNC_WRITE_FAILED] ' + (err && err.stack ? err.stack : err));
    let rolledBack = false;
    try {
      range.setValues(original);
      SpreadsheetApp.flush();
      rolledBack = true;
    } catch (rbErr) {
      console.error('[ROLLBACK_FAILED] ' + rbErr);
    }
    throw appError_('UPDATE_FAILED', 'Penulisan kolom UOM > Alt UOM gagal: ' + (err && err.message ? err.message : err) + '. ' +
      (rolledBack ? 'Data telah dikembalikan ke kondisi semula.' : 'Rollback otomatis gagal — gunakan menu Riwayat Update → Pulihkan Snapshot.'),
      { rolledBack: rolledBack });
  }
}

/** Jalankan fn(session, ss) dengan sesi valid dan lock skrip. */
function runLocked_(token, fn) {
  return run_(function () {
    const session = requireSession_(token);
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(CONFIG.LOCK_WAIT_MS)) {
      throw appError_('BUSY', 'Proses lain sedang mengubah database. Tunggu beberapa saat lalu coba lagi.');
    }
    try {
      return fn(session, getSpreadsheet_());
    } finally {
      lock.releaseLock();
    }
  });
}

/** Catat log tanpa menggagalkan proses yang datanya sudah tersimpan. */
function tryLog_(ss, record) {
  try {
    appendLog_(ss, record);
    return true;
  } catch (e) {
    console.error('[LOG_FAILED] ' + e);
    return false;
  }
}

/**
 * Perbarui kolom B DB ITEM SO dari RCV tanpa upload Excel.
 * options: { mode: 'keep' | 'all' | 'empty', fingerprint }
 *   keep  → semua item disamakan dengan RCV, kecuali hasil edit manual
 *   all   → semua item disamakan dengan RCV, hasil edit manual ikut ditimpa
 *   empty → hanya mengisi item yang kolom B-nya masih kosong
 */
function executeRcvSync(token, options) {
  return runLocked_(token, function (session, ss) {
    const t0 = Date.now();
    const mode = options && options.mode;
    if (['keep', 'all', 'empty'].indexOf(mode) < 0) throw appError_('INVALID_INPUT', 'Mode sinkronisasi tidak dikenal.');
    const sheet = getDbSheet_(ss);
    const c = computeRcvSync_(ss, sheet);
    if (options.fingerprint !== c.fingerprint) {
      throw appError_('DATA_CHANGED', 'Data DB ITEM SO atau RCV berubah sejak pratinjau dibuat. Buka kembali Sinkronkan dengan RCV untuk melihat perubahan terbaru.');
    }
    const changes = c.changes.filter(function (x) {
      return mode === 'all' || (mode === 'keep' ? !x.manual : !x.old.trim());
    });
    const base = { timestamp: new Date(), user: sessionLabel_(session), fileName: 'Sinkronisasi RCV', totalUpload: '', matched: c.matched, notMatched: c.notMatched, unique: changes.length, duplicates: '', blanks: '' };
    if (changes.length) {
      try {
        const start = CONFIG.DB.START_ROW;
        const last = findLastDataRowAB_(sheet);
        saveBackup_(ss, sheet.getRange(start, 1, last - start + 1, 2).getValues(), { user: sessionLabel_(session), reason: 'Sebelum sinkronisasi RCV', fileName: 'Sinkronisasi RCV' });
        writeUomChanges_(sheet, changes);
      } catch (err) {
        tryLog_(ss, Object.assign({}, base, { status: CONFIG.STATUS.FAILED, unique: 0, durationSec: (Date.now() - t0) / 1000, note: 'Sinkronisasi RCV: ' + err.message }));
        throw err;
      }
      tryLog_(ss, Object.assign({}, base, {
        status: CONFIG.STATUS.SYNC,
        durationSec: (Date.now() - t0) / 1000,
        note: ({ keep: 'Disamakan dengan RCV, edit manual dipertahankan', all: 'Semua item disamakan dengan RCV, termasuk edit manual', empty: 'Hanya mengisi UOM yang kosong' })[mode] + '. Kolom B berubah: ' + changes.length + ' item'
      }));
    }
    return { updated: changes.length, matched: c.matched, notMatched: c.notMatched, durationMs: Date.now() - t0 };
  });
}

/**
 * Edit manual kolom UOM > Alt UOM satu item.
 * Isi yang berbeda dari RCV ditandai sebagai edit manual (juga bila disimpan tanpa
 * perubahan); isi kosong atau sama dengan RCV kembali mengikuti RCV.
 * input: { row, name, oldValue, newValue } — name & oldValue memastikan baris belum diubah pihak lain.
 */
function updateItemUom(token, input) {
  return runLocked_(token, function (session, ss) {
    const t0 = Date.now();
    const row = Number(input && input.row);
    const text = String(input && input.newValue !== undefined && input.newValue !== null ? input.newValue : '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
    if (text.length > CONFIG.MAX_UOM_LENGTH) throw appError_('INVALID_INPUT', 'Isi UOM > Alt UOM maksimal ' + fmtNum_(CONFIG.MAX_UOM_LENGTH) + ' karakter.');
    const sheet = getDbSheet_(ss);
    if (!(row >= CONFIG.DB.START_ROW) || row % 1 !== 0 || row > findLastDataRowAB_(sheet)) {
      throw appError_('DATA_CHANGED', 'Baris item tidak ditemukan. Muat ulang data lalu coba lagi.');
    }
    const current = sheet.getRange(row, 1, 1, 2).getValues()[0];
    const old = isBlank_(current[1]) ? '' : String(current[1]);
    if (String(current[0]) !== String(input.name) || old !== String(input.oldValue || '')) {
      throw appError_('DATA_CHANGED', 'Item ini sudah berubah di database sejak halaman dimuat. Muat ulang data lalu coba lagi.');
    }
    let rcvText = '';
    try {
      const e = getRCVMapping_(ss).map[matchKey_(normalizeItemName(current[0]))];
      rcvText = e ? e.text : '';
    } catch (e) {
      console.warn('[EDIT] RCV tidak dapat dibaca: ' + e.message);
    }
    const isManual = !!text && text !== rcvText;
    // Tanda ditulis lebih dulu: bila penulisan sel gagal, tanda tidak berlaku karena isinya berbeda.
    if (isManual) saveManualEdit_(ss, String(current[0]), text, sessionLabel_(session));
    if (text !== old) {
      const cell = sheet.getRange(row, CONFIG.DB.COL_UOM, 1, 1);
      const original = cell.getFormulas()[0][0] || restoreCell_(current[1]);
      cell.setValues([[safeCell_(text)]]);
      SpreadsheetApp.flush();
      const saved = cell.getValues()[0][0];
      if ((isBlank_(saved) ? '' : String(saved)) !== text) {
        cell.setValues([[original]]);
        throw appError_('UPDATE_FAILED', 'Nilai tidak dapat disimpan persis seperti yang diketik. Isi sebelumnya dikembalikan.');
      }
      tryLog_(ss, {
        timestamp: new Date(), user: sessionLabel_(session), fileName: 'Edit manual', totalUpload: '', matched: '', notMatched: '',
        status: CONFIG.STATUS.EDIT, unique: 1, duplicates: '', blanks: '', durationSec: (Date.now() - t0) / 1000,
        note: 'Baris ' + row + ' ' + input.name + ': "' + old + '" → "' + text + '"'
      });
    }
    if (!isManual) removeManualEdit_(ss, String(current[0]));
    return { row: row, name: String(current[0]), uom: text, changed: text !== old, manual: isManual };
  });
}

/* ============================================================================
 *  10. LOG UPDATE & RIWAYAT
 * ==========================================================================*/

function getLogSheet_(ss, createIfMissing) {
  let sh = ss.getSheetByName(CONFIG.SHEETS.LOG);
  const headers = CONFIG.LOG_HEADERS;
  if (!sh) {
    if (!createIfMissing) return null;
    sh = ss.insertSheet(CONFIG.SHEETS.LOG, ss.getNumSheets());
    sh.getRange(1, 1, 1, headers.length).setValues([headers])
      .setFontWeight('bold').setBackground('#172554').setFontColor('#FFFFFF');
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('dd/MM/yyyy HH:mm:ss');
    return sh;
  }
  if (createIfMissing) {
    if (sh.getMaxColumns() < headers.length) sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
    const current = sh.getRange(1, 1, 1, headers.length).getValues()[0];
    let changed = false;
    for (let i = 0; i < headers.length; i++) {
      if (isBlank_(current[i])) { current[i] = headers[i]; changed = true; }
    }
    if (changed) sh.getRange(1, 1, 1, headers.length).setValues([current]);
  }
  return sh;
}

function appendLog_(ss, r) {
  const sh = getLogSheet_(ss, true);
  sh.appendRow([
    r.timestamp, r.user, r.fileName, r.totalUpload, r.matched, r.notMatched, r.status,
    r.unique, r.duplicates, r.blanks,
    typeof r.durationSec === 'number' ? Math.round(r.durationSec * 100) / 100 : r.durationSec,
    String(r.note || '').slice(0, 1000)
  ]);
}

function readLogs_(ss) {
  const sh = getLogSheet_(ss, false);
  if (!sh || sh.getLastRow() < 2) return [];
  const n = sh.getLastRow() - 1;
  const values = sh.getRange(2, 1, n, CONFIG.LOG_HEADERS.length).getValues();
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    if (isBlank_(r[0]) && isBlank_(r[1]) && isBlank_(r[6])) continue;
    out.push({
      timestamp: r[0] instanceof Date ? formatDate_(r[0]) : String(r[0]),
      user: String(r[1] || ''),
      fileName: String(r[2] || ''),
      totalUpload: r[3] === '' ? null : Number(r[3]),
      matched: r[4] === '' ? null : Number(r[4]),
      notMatched: r[5] === '' ? null : Number(r[5]),
      status: String(r[6] || ''),
      unique: r[7] === '' ? null : Number(r[7]),
      duplicates: r[8] === '' ? null : Number(r[8]),
      blanks: r[9] === '' ? null : Number(r[9]),
      durationSec: r[10] === '' ? null : Number(r[10]),
      note: String(r[11] || '')
    });
  }
  return out.reverse(); // terbaru di atas
}

function getUpdateHistory(token, limit) {
  return run_(function () {
    requireSession_(token);
    const ss = getSpreadsheet_();
    const max = Math.min(Math.max(Number(limit) || CONFIG.HISTORY_DEFAULT_LIMIT, 1), CONFIG.HISTORY_MAX_LIMIT);
    const logs = readLogs_(ss);
    return { total: logs.length, items: logs.slice(0, max), backup: getBackupMeta_() };
  });
}

/* ============================================================================
 *  11. DASHBOARD & DATA AWAL
 * ==========================================================================*/

function buildDashboardStats_() {
  const ss = getSpreadsheet_();
  const db = getRequiredSheet_(ss, CONFIG.SHEETS.DB);
  const items = readDbItems_(db);
  const logs = readLogs_(ss);
  const lastSuccess = logs.filter(function (l) { return l.status === CONFIG.STATUS.SUCCESS; })[0] || null;
  let live = null;
  try {
    const rcv = getRCVMapping_(ss);
    const matched = items.filter(function (r) { return !!rcv.map[matchKey_(normalizeItemName(r[0]))]; }).length;
    live = { matched: matched, notMatched: items.length - matched };
  } catch (e) {
    console.warn('[DASHBOARD] RCV tidak dapat dibaca: ' + e.message);
  }
  return {
    live: live,
    spreadsheetName: ss.getName(),
    totalDb: items.length,
    dbWithConversion: items.filter(function (r) { return r[1] !== ''; }).length,
    lastUpdate: lastSuccess,
    lastActivity: logs[0] || null,
    recent: logs.slice(0, 5),
    totalUpdates: logs.filter(function (l) { return l.status === CONFIG.STATUS.SUCCESS; }).length,
    sheets: {
      db: true,
      rcv: !!ss.getSheetByName(CONFIG.SHEETS.RCV),
      log: !!ss.getSheetByName(CONFIG.SHEETS.LOG)
    },
    backup: getBackupMeta_(),
    checkedAt: formatDate_(new Date())
  };
}

function getDashboardStats(token) {
  return run_(function () {
    requireSession_(token);
    return buildDashboardStats_();
  });
}

/** Data awal halaman: info aplikasi, status sesi, dan statistik bila sesi valid. */
function getInitialData(token) {
  return run_(function () {
    const data = {
      app: { name: CONFIG.APP_NAME, version: CONFIG.APP_VERSION },
      limits: {
        maxRows: CONFIG.MAX_UPLOAD_ROWS,
        maxFileBytes: CONFIG.EXCEL.MAX_FILE_BYTES,
        excelHeaderRow: CONFIG.EXCEL.HEADER_ROW,
        excelStartRow: CONFIG.EXCEL.START_ROW,
        excelHeaders: CONFIG.EXCEL.HEADERS,
        separator: CONFIG.PAIR_SEPARATOR,
        sessionTtlSec: CONFIG.SESSION_TTL_SEC
      },
      sheets: CONFIG.SHEETS,
      configured: Object.keys(getUsers_()).length > 0,
      session: null,
      stats: null,
      statsError: null,
      serverTime: formatDate_(new Date())
    };
    if (token) {
      try {
        const s = requireSession_(token);
        data.session = { username: s.username, name: s.name, role: s.role };
      } catch (e) {
        data.session = null;
      }
    }
    if (data.session) {
      try {
        data.stats = buildDashboardStats_();
      } catch (e) {
        data.statsError = { code: e.code || 'SERVER_ERROR', message: e.message };
      }
    }
    return data;
  });
}

/** Cek koneksi server & database (tanpa data sensitif). */
function pingServer() {
  return run_(function () {
    let db = false;
    try { getSpreadsheet_(); db = true; } catch (e) { db = false; }
    return { server: true, database: db, serverTime: formatDate_(new Date()) };
  });
}

/* ============================================================================
 *  12. LAPORAN
 * ==========================================================================*/

/**
 * Data laporan kondisi DB ITEM SO saat ini (diolah menjadi .xlsx di browser).
 * Status dihitung ulang terhadap RCV saat ini.
 */
function exportUpdateReport(token) {
  return run_(function () {
    const s = requireSession_(token);
    const ss = getSpreadsheet_();
    const db = getDbSheet_(ss);
    const rcv = getRCVMapping_(ss);
    const items = readDbItems_(db);
    const rows = items.map(function (r) {
      const found = !!rcv.map[matchKey_(normalizeItemName(r[0]))];
      return [r[0], r[1], found ? 'MATCHED' : 'NOT MATCHED'];
    });
    const logs = readLogs_(ss);
    return {
      generatedAt: formatDate_(new Date()),
      generatedBy: sessionLabel_(s),
      spreadsheetName: ss.getName(),
      lastUpdate: logs.filter(function (l) { return l.status === CONFIG.STATUS.SUCCESS; })[0] || null,
      totals: {
        items: rows.length,
        matched: rows.filter(function (r) { return r[2] === 'MATCHED'; }).length,
        notMatched: rows.filter(function (r) { return r[2] !== 'MATCHED'; }).length
      },
      rows: rows
    };
  });
}

/* ============================================================================
 *  13. UTILITAS ADMINISTRATOR (dijalankan dari editor Apps Script)
 *  Fungsi ini membaca parameter dari Script Properties sehingga tidak dapat
 *  disalahgunakan dari browser.
 * ==========================================================================*/

/**
 * Membuat / memperbarui akun login.
 * 1) Isi Script Properties: SETUP_ADMIN_USERNAME, SETUP_ADMIN_PASSWORD,
 *    (opsional) SETUP_ADMIN_NAME, SETUP_ADMIN_ROLE.
 * 2) Jalankan fungsi ini dari editor.
 * 3) Properti SETUP_* (termasuk password teks asli) otomatis dihapus.
 */
function initializeAdminAccount() {
  const p = props_();
  const username = String(p.getProperty(PROP.SETUP_USERNAME) || '').trim();
  const password = String(p.getProperty(PROP.SETUP_PASSWORD) || '');
  const name = String(p.getProperty(PROP.SETUP_NAME) || username).trim();
  const role = String(p.getProperty(PROP.SETUP_ROLE) || 'admin').trim();

  if (!username || !password) {
    throw new Error('Isi Script Properties ' + PROP.SETUP_USERNAME + ' dan ' + PROP.SETUP_PASSWORD + ' terlebih dahulu, lalu jalankan ulang.');
  }
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
    throw new Error('Username hanya boleh huruf, angka, titik, minus, underscore (3–32 karakter).');
  }
  if (password.length < CONFIG.PASSWORD_MIN_LENGTH || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    throw new Error('Password minimal ' + CONFIG.PASSWORD_MIN_LENGTH + ' karakter dan wajib mengandung huruf serta angka.');
  }

  const users = getUsers_();
  const key = username.toLowerCase();
  const salt = randomSaltB64_();
  const existed = !!users[key];
  users[key] = {
    username: username,
    name: name.slice(0, 60),
    role: role.slice(0, 30),
    salt: salt,
    hash: pbkdf2_(password, salt, CONFIG.HASH_ITERATIONS),
    iter: CONFIG.HASH_ITERATIONS,
    active: true,
    createdAt: existed ? users[key].createdAt : nowIso_(),
    updatedAt: nowIso_()
  };
  saveUsers_(users);
  [PROP.SETUP_USERNAME, PROP.SETUP_PASSWORD, PROP.SETUP_NAME, PROP.SETUP_ROLE].forEach(function (k) { p.deleteProperty(k); });
  console.log('Akun "' + username + '" berhasil ' + (existed ? 'diperbarui' : 'dibuat') + '. Properti SETUP_* telah dihapus.');
}

/** Hapus akun. Isi SETUP_DELETE_USERNAME dan SETUP_CONFIRM=YES, lalu jalankan. */
function deleteUserAccount() {
  const p = props_();
  if (p.getProperty(PROP.SETUP_CONFIRM) !== 'YES') throw new Error('Isi Script Property SETUP_CONFIRM = YES untuk konfirmasi.');
  const username = String(p.getProperty(PROP.SETUP_DELETE) || '').trim().toLowerCase();
  const users = getUsers_();
  if (!username || !users[username]) throw new Error('Username pada SETUP_DELETE_USERNAME tidak ditemukan.');
  delete users[username];
  saveUsers_(users);
  p.deleteProperty(PROP.SETUP_DELETE);
  p.deleteProperty(PROP.SETUP_CONFIRM);
  console.log('Akun "' + username + '" dihapus.');
}

/** Paksa logout semua sesi. Isi SETUP_CONFIRM=YES, lalu jalankan. */
function revokeAllSessions() {
  const p = props_();
  if (p.getProperty(PROP.SETUP_CONFIRM) !== 'YES') throw new Error('Isi Script Property SETUP_CONFIRM = YES untuk konfirmasi.');
  p.setProperty(PROP.SESSION_EPOCH, String(Number(getSessionEpoch_()) + 1));
  p.deleteProperty(PROP.SETUP_CONFIRM);
  console.log('Seluruh sesi login telah dicabut.');
}

/** Pemeriksaan konfigurasi (hasil hanya di log eksekusi editor). */
function checkSetup() {
  const lines = [];
  const push = function (ok, msg) { lines.push((ok ? '✅ ' : '❌ ') + msg); };
  const users = getUsers_();
  push(Object.keys(users).length > 0, 'Akun login: ' + (Object.keys(users).join(', ') || '(belum ada)'));
  try {
    const ss = getSpreadsheet_();
    push(true, 'Spreadsheet: ' + ss.getName());
    [CONFIG.SHEETS.DB, CONFIG.SHEETS.RCV].forEach(function (name) {
      try {
        if (name === CONFIG.SHEETS.DB) getDbSheet_(ss); else getRcvSheet_(ss);
        push(true, 'Sheet "' + name + '" ditemukan & header sesuai');
      } catch (e) {
        push(false, e.message);
      }
    });
    try {
      const rcv = getRCVMapping_(ss);
      push(rcv.itemCount > 0, 'RCV: ' + rcv.itemCount + ' item unik dari ' + rcv.totalRows + ' baris');
    } catch (e) { /* sudah dilaporkan */ }
    try {
      push(true, 'DB ITEM SO: ' + readDbItems_(ss.getSheetByName(CONFIG.SHEETS.DB)).length + ' item');
    } catch (e) { /* sudah dilaporkan */ }
    push(true, 'Sheet LOG UPDATE: ' + (ss.getSheetByName(CONFIG.SHEETS.LOG) ? 'tersedia' : 'akan dibuat otomatis saat update pertama'));
  } catch (e) {
    push(false, e.message);
  }
  const bk = getBackupMeta_();
  lines.push('ℹ️ Snapshot backup: ' + (bk ? bk.createdAtLabel + ' (' + bk.rows + ' baris)' : 'belum ada'));
  console.log('\n' + lines.join('\n'));
}
