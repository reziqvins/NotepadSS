/**
 * Batch Screenshot per KODE REPORT -> ZIP
 *
 * Mendeteksi setiap "KODE REPORT : xx" di file yang sedang dibuka, membuat screenshot
 * HD (gaya Notepad++) untuk masing-masing report, memberi nama file sesuai kode report,
 * lalu menggabungkan semuanya menjadi satu file .zip yang langsung diunduh.
 */

import { state } from './state.js';
import { elements, showToast, showProgress, hideProgress, closeAllMenus } from './ui.js';
import { buildLinesToRender, renderLinesToCanvas } from './capture.js';

const REPORT_RE = /KODE\s+REPORT\s*:\s*([A-Za-z0-9][A-Za-z0-9._\-]*)/i;
const BANK_RE = /KODE\s+BANK\s*:/i;

// Kode report yang TIDAK ikut di-screenshot
export const EXCLUDED_REPORT_CODES = new Set(['03', '03B', '03C', '06', '06B', '06C']);

// Kode report yang baris datanya di-highlight biru bila ada nilai selain 0
export const HIGHLIGHT_NONZERO_REPORT_CODES = new Set(['03A', '06A']);

// Kolom nilai di report rekap dimulai setelah kode & nama bank (sekitar kolom 46)
const VALUE_AREA_START_COL = 40;
const NUMERIC_TOKEN_RE = /^-?[\d.,]+$/;

/**
 * True jika baris adalah baris data (deretan angka di akhir baris, minimal 3 kolom
 * di area nilai) dan ada minimal satu nilai yang bukan 0.
 * Header seperti "HAL : 1" atau "TANGGAL : 17/07/2026" tidak ikut terhitung.
 */
export function lineHasNonZeroValue(text) {
  if (!text) return false;
  const tokens = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(text)) !== null) tokens.push({ t: m[0], i: m.index });

  const values = [];
  for (let k = tokens.length - 1; k >= 0; k--) {
    const tok = tokens[k];
    if (tok.i < VALUE_AREA_START_COL || !NUMERIC_TOKEN_RE.test(tok.t)) break;
    values.push(tok.t);
  }
  if (values.length < 3) return false;
  return values.some(v => /[1-9]/.test(v));
}

// Batas aman ukuran canvas browser (Chrome/Edge/Electron: maks ~32767px per sisi, ~268 juta piksel)
const MAX_DIM = 32000;
const MAX_AREA = 200_000_000;
const SCALE_CANDIDATES = [2, 1.5, 1.25, 1];

let _busy = false;

function isBlank(line) {
  return !line || line.replace(/[\s\f]/g, '') === '';
}

function safeFileName(name) {
  return String(name).replace(/[\\/:*?"<>|\s]+/g, '_');
}

/**
 * Deteksi blok report dalam array baris.
 * Mengembalikan [{ code, start, end }] (index baris berbasis 0, inklusif).
 */
export function detectReports(lines) {
  const n = lines.length;
  const hasFormFeed = lines.some(l => l && l.indexOf('\f') !== -1);
  const raw = [];

  if (hasFormFeed) {
    // 1. Pecah per halaman berdasarkan karakter form-feed (\f)
    const pages = [];
    let start = 0;
    for (let i = 0; i < n; i++) {
      if (i > start && lines[i] && lines[i].indexOf('\f') !== -1) {
        pages.push([start, i - 1]);
        start = i;
      }
    }
    pages.push([start, n - 1]);

    // 2. Ambil KODE REPORT tiap halaman; halaman lanjutan dengan kode sama digabung
    for (const [ps, pe] of pages) {
      let code = null;
      for (let i = ps; i <= pe; i++) {
        const m = REPORT_RE.exec(lines[i] || '');
        if (m) { code = m[1].toUpperCase(); break; }
      }
      const last = raw[raw.length - 1];
      if (!code) {
        // Halaman tanpa header kode report = lanjutan report sebelumnya
        if (last) last.end = pe;
        continue;
      }
      if (last && last.code === code && last.end === ps - 1) {
        last.end = pe;
      } else {
        raw.push({ code, start: ps, end: pe });
      }
    }
  } else {
    // Fallback tanpa form-feed: potong di setiap baris "KODE REPORT"
    const heads = [];
    for (let i = 0; i < n; i++) {
      const m = REPORT_RE.exec(lines[i] || '');
      if (!m) continue;
      let s = i;
      for (let k = i - 1; k >= Math.max(0, i - 3); k--) {
        if (BANK_RE.test(lines[k] || '')) { s = k; break; }
      }
      heads.push({ code: m[1].toUpperCase(), start: s });
    }
    heads.forEach((h, idx) => {
      const end = idx + 1 < heads.length ? heads[idx + 1].start - 1 : n - 1;
      const last = raw[raw.length - 1];
      if (last && last.code === h.code) last.end = end;
      else raw.push({ code: h.code, start: h.start, end });
    });
  }

  // 3. Rapikan baris kosong di awal/akhir blok
  return raw
    .map(r => {
      let { start, end } = r;
      while (start < end && isBlank(lines[start])) start++;
      while (end > start && isBlank(lines[end])) end--;
      return { code: r.code, start, end };
    })
    .filter(r => r.end >= r.start);
}

/** Pilih skala terbesar yang masih muat di canvas; null bila skala 1 pun tidak muat. */
function estimateSize(entries, maxTextW1, scale) {
  const fontSize = state.fontSize * scale;
  const lineHeight = Math.round(fontSize * 1.6);
  const h = entries.length * lineHeight + Math.round((28 + 34 + 48 + 30) * scale) + 8;
  const w = Math.max(maxTextW1 * scale + Math.round(260 * scale), Math.round(1250 * scale));
  return { w, h, lineHeight };
}

function fits(size) {
  return size.w <= MAX_DIM && size.h <= MAX_DIM && size.w * size.h <= MAX_AREA;
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Gagal mengonversi canvas ke PNG'))), 'image/png');
  });
}

const nextFrame = () => new Promise(r => setTimeout(r, 0));

// ─── ZIP writer (metode STORE, tanpa dependensi; PNG sudah terkompresi) ─────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export function buildZip(files) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

  const parts = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const data = f.data;
    const crc = crc32(data);

    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // UTF-8 filename
    lh.setUint16(8, 0, true);      // STORE
    lh.setUint16(10, dosTime, true);
    lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, data.length, true);
    lh.setUint32(22, data.length, true);
    lh.setUint16(26, nameBytes.length, true);
    lh.setUint16(28, 0, true);
    parts.push(lh.buffer, nameBytes, data);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true);
    ch.setUint16(14, dosDate, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, data.length, true);
    ch.setUint32(24, data.length, true);
    ch.setUint16(28, nameBytes.length, true);
    ch.setUint16(30, 0, true);
    ch.setUint16(32, 0, true);
    ch.setUint16(34, 0, true);
    ch.setUint16(36, 0, true);
    ch.setUint32(38, 0, true);
    ch.setUint32(42, offset, true);
    central.push(ch.buffer, nameBytes);

    offset += 30 + nameBytes.length + data.length;
  }

  const cdSize = central.reduce((s, p) => s + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);

  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function updateBatchHighlightButtonUI() {
  const on = Boolean(state.batchHighlightNonZero);
  const btn = document.getElementById('batchHighlightToggleBtn');
  const icon = document.getElementById('batchHighlightIcon');
  const desc = document.getElementById('batchHighlightDesc');
  const badge = document.getElementById('batchHighlightBadge');

  if (btn) {
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  }
  if (icon) icon.textContent = on ? '🔵' : '⚪';
  if (desc) {
    desc.textContent = on
      ? 'Aktif — klik tombol ini untuk menonaktifkan highlight biru'
      : 'Nonaktif — klik tombol ini untuk mengaktifkan kembali highlight biru';
  }
  if (badge) badge.textContent = on ? 'AKTIF' : 'NONAKTIF';
}

export function showBatchReportModal() {
  closeAllMenus();
  if (_busy) return;

  const tab = state.tabs[state.activeTab];
  if (!tab) {
    showToast('Buka file report terlebih dahulu');
    return;
  }

  const allReports = detectReports(tab.lines);
  if (allReports.length === 0) {
    showToast('⚠️ Tidak ditemukan "KODE REPORT" di file ini');
    return;
  }
  const reports = allReports.filter(r => !EXCLUDED_REPORT_CODES.has(r.code));
  if (reports.length === 0) {
    showToast('⚠️ Semua kode report di file ini termasuk daftar yang dikecualikan');
    return;
  }

  const summaryEl = document.getElementById('batchReportSummary');
  if (summaryEl) {
    const excludedCount = allReports.length - reports.length;
    const exclNote = excludedCount > 0 ? ` (${excludedCount} dikecualikan)` : '';
    summaryEl.textContent = `${tab.name} — ${reports.length} kode report siap di-screenshot${exclNote}`;
  }

  updateBatchHighlightButtonUI();
  const modal = elements.batchReportModal;
  if (modal) modal.classList.add('visible');
}

export function closeBatchReportModal() {
  const modal = elements.batchReportModal;
  if (modal) modal.classList.remove('visible');
}

export function toggleBatchHighlight() {
  state.batchHighlightNonZero = !state.batchHighlightNonZero;
  updateBatchHighlightButtonUI();
}

export function startBatchReportFromModal() {
  closeBatchReportModal();
  batchReportScreenshotZip({ highlightNonZero: state.batchHighlightNonZero });
}

/**
 * Aksi proses: screenshot setiap KODE REPORT lalu unduh sebagai ZIP.
 */
export async function batchReportScreenshotZip(options = {}) {
  closeAllMenus();
  if (_busy) return;
  const tab = state.tabs[state.activeTab];
  if (!tab) {
    showToast('Buka file report terlebih dahulu');
    return;
  }

  const allReports = detectReports(tab.lines);
  if (allReports.length === 0) {
    showToast('⚠️ Tidak ditemukan "KODE REPORT" di file ini');
    return;
  }
  const reports = allReports.filter(r => !EXCLUDED_REPORT_CODES.has(r.code));
  if (reports.length === 0) {
    showToast('⚠️ Semua kode report di file ini termasuk daftar yang dikecualikan');
    return;
  }

  const useHighlight = options.highlightNonZero !== undefined
    ? Boolean(options.highlightNonZero)
    : Boolean(state.batchHighlightNonZero);

  _busy = true;
  const files = [];
  const usedNames = new Map();
  const failed = [];

  try {
    const measure = document.createElement('canvas').getContext('2d');
    measure.font = `${state.fontSize}px ${state.fontFamily}`;

    for (let r = 0; r < reports.length; r++) {
      const rep = reports[r];
      showProgress(`Screenshot report ${rep.code} (${r + 1}/${reports.length})...`);
      await nextFrame();

      try {
        const entries = buildLinesToRender(tab, { scope: 'range', rangeFrom: rep.start + 1, rangeTo: rep.end + 1 });
        if (entries.length === 0) continue;
        if (useHighlight && HIGHLIGHT_NONZERO_REPORT_CODES.has(rep.code)) {
          for (const e of entries) {
            if (!e.isHidden && lineHasNonZeroValue(e.text)) e.highlight = true;
          }
        }

        let maxTextW1 = 0;
        for (const e of entries) {
          if (!e.isHidden) {
            const w = measure.measureText(e.text || '').width;
            if (w > maxTextW1) maxTextW1 = w;
          }
        }

        // Pilih skala terbaik; jika report sangat panjang, pecah menjadi beberapa bagian
        let scale = SCALE_CANDIDATES.find(s => fits(estimateSize(entries, maxTextW1, s)));
        let chunks = [entries];
        if (!scale) {
          scale = 1;
          const { lineHeight } = estimateSize(entries, maxTextW1, 1);
          const w = estimateSize(entries, maxTextW1, 1).w;
          const maxH = Math.min(MAX_DIM, Math.floor(MAX_AREA / Math.max(w, 1)));
          const perChunk = Math.max(50, Math.floor((maxH - 200) / lineHeight));
          chunks = [];
          for (let i = 0; i < entries.length; i += perChunk) chunks.push(entries.slice(i, i + perChunk));
        }

        // Nama file unik berdasarkan kode report
        const base = safeFileName(rep.code);
        const count = (usedNames.get(base) || 0) + 1;
        usedNames.set(base, count);
        const baseName = count > 1 ? `${base}_${count}` : base;

        for (let c = 0; c < chunks.length; c++) {
          const canvas = renderLinesToCanvas(tab, chunks[c], {
            scale,
            padding: 24,
            lineNumbers: true,
            widthMode: 'full',
            includeHeader: true,
            tabTitle: tab.fullPath || tab.name
          });
          const blob = await canvasToBlob(canvas);
          const data = new Uint8Array(await blob.arrayBuffer());
          const name = chunks.length > 1 ? `${baseName}_part${c + 1}.png` : `${baseName}.png`;
          files.push({ name, data });
          // Bebaskan memori canvas
          canvas.width = 0;
          canvas.height = 0;
        }
      } catch (err) {
        console.error(`Gagal screenshot report ${rep.code}:`, err);
        failed.push(rep.code);
      }
    }

    if (files.length === 0) {
      hideProgress();
      showToast('❌ Tidak ada screenshot yang berhasil dibuat');
      return;
    }

    showProgress(`Membuat file ZIP (${files.length} gambar)...`);
    await nextFrame();
    const zip = buildZip(files);
    const zipName = `${(tab.name || 'report').replace(/\.[^.]+$/, '')}_screenshots.zip`;
    downloadBlob(zip, zipName);

    hideProgress();
    const failMsg = failed.length ? ` | Gagal: ${failed.join(', ')}` : '';
    showToast(`✅ ${files.length} screenshot dari ${reports.length} kode report disimpan ke ${zipName}${failMsg}`);
  } catch (err) {
    console.error(err);
    hideProgress();
    showToast('❌ Error batch screenshot: ' + err.message);
  } finally {
    _busy = false;
  }
}
