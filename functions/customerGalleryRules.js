// Aturan web customer (Snapme_Desktop/docs/RENCANA_PESANAN_WEB.md §8): fungsi murni tanpa Firebase. Dipakai
// customerGallery.js. Bentuk susunan cetak sama dengan bookings.printData milik halaman Print di Desktop.
const crypto = require('crypto');

const WITA_MS = 8 * 3600 * 1000;
const MAX_SHEETS = 30;
const MAX_OPS = 60;
/** Sama dengan MAX_OPS di usePrintSessions.js: banyaknya penanda terakhir di bookings.printOps. */
const MAX_PRINT_OPS = 20;
const MAX_NOTE = 300;
/** Batas zoom sama dengan CropModal di Print (1–3). Toleransi untuk pembulatan hasil cubitan jari. */
const SCALE_MIN = 0.999;
const SCALE_MAX = 3.001;
/** Geser terjauh yang masuk akal dalam piksel tampilan Print; Print membatasinya lagi ke tepi foto. */
const MAX_SHIFT = 5000;
const MAX_PHOTO_PX = 50000;
/** Sama dengan CANVAS_W/H di printJob.js. */
const CANVAS_W = 1200;
const CANVAS_H = 1800;

/** Kesalahan yang jawabannya dikirim ke HP: code dibaca web, pesannya boleh ditampilkan apa adanya. */
class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalid = (message = 'Permintaan tidak valid') => new RequestError(400, 'invalid', message);
/** Satu jawaban untuk semua sebab (kode salah, dimatikan, kedaluwarsa), supaya kode tidak bisa ditebak-tebak. */
const closedGallery = () =>
  new RequestError(404, 'closed', 'Galeri ini tidak tersedia atau sudah ditutup. Hubungi studio untuk link terbaru.');

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isToken = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);
const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const isRequestId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(value);
const isDriveId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{10,}$/.test(value);

/** Timestamp Firestore, epoch ms, atau teks tanggal → epoch ms; NaN bila bukan waktu. */
function timeMs(value) {
  if (typeof value?.toMillis === 'function') return value.toMillis();
  return typeof value === 'number' ? value : Date.parse(value);
}

/** Tanpa masa berlaku yang jelas dianggap tertutup: link tidak boleh hidup selamanya karena data yang kurang. */
const isGalleryOpen = (gallery, now) => !!gallery && !gallery.disabled && timeMs(gallery.expiresAt) > now;

const witaDate = (ms) => new Date(ms + WITA_MS).toISOString().slice(0, 10);

/** 'studio' = pilihan langsung ke halaman Print; 'order' = pesanan tambahan; 'view' = belum datang. */
function modeOf(booking, now) {
  const today = witaDate(now);
  if (booking.paid === true || (booking.date && booking.date < today)) return 'order';
  return booking.arrivedAt && booking.date === today ? 'studio' : 'view';
}

function requireMode(booking, wanted, now) {
  const mode = modeOf(booking, now);
  if (mode === wanted) return;
  const messages = {
    studio: 'Kamu masih di sesi studio, pilihanmu langsung masuk ke halaman cetak.',
    order: 'Sesi studio sudah selesai. Pilihan baru masuk sebagai pesanan tambahan.',
    view: 'Pilihan foto dibuka setelah kamu datang ke studio.',
  };
  throw new RequestError(409, 'mode_changed', messages[mode]);
}

/** Sama dengan normalizePhoneNumber di Snapme_Desktop/src/utils/phone.js. */
function normalizePhone(phone) {
  const text = String(phone || '');
  if (text.includes('@')) return text;
  const digits = text.replace(/\D/g, '');
  if (digits.startsWith('62')) return `0${digits.slice(2)}`;
  if (digits && !digits.startsWith('0')) return `0${digits}`;
  return digits;
}
const phoneOf = (booking) => normalizePhone(booking.waNumber || booking.customerPhone);

/** Nomor yang diketik customer; '' = tidak diisi. */
function parsePhone(value) {
  if (value === undefined || value === null || value === '') return '';
  const phone = typeof value === 'string' && value.length <= 30 && !value.includes('@') ? normalizePhone(value) : '';
  if (!/^0\d{8,13}$/.test(phone)) throw new RequestError(400, 'phone_invalid', 'Nomor WhatsApp belum benar. Contoh: 081234567890');
  return phone;
}

function parseNote(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid('Catatan tidak valid');
  // Karakter kendali (selain baris baru) dibuang: catatan tampil di Desktop
  // eslint-disable-next-line no-control-regex
  const note = value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim();
  if (note.length > MAX_NOTE) throw invalid(`Catatan maksimal ${MAX_NOTE} huruf`);
  return note;
}

// ----- Foto -----

/** Data foto galeri berdasarkan nama file, tanpa membedakan huruf besar/kecil. */
function photoOf(photos, name) {
  const key = String(name).toLowerCase();
  return photos && Object.hasOwn(photos, key) ? photos[key] : null;
}

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** "media://local?path=…", alamat http, path Windows, atau nama file → nama file saja. */
function fileNameOf(source) {
  let raw = source;
  if (raw.startsWith('media://')) {
    const at = raw.indexOf('?path=');
    if (at !== -1) raw = decode(raw.slice(at + 6).replace(/&retry=\d+$/, ''));
  } else if (/^https?:\/\//.test(raw)) {
    raw = decode(raw.split(/[?#]/)[0]);
  }
  return raw.split(/[\\/]/).pop();
}

/**
 * Nama foto slot untuk HP; path folder PC tidak pernah dikirim. Foto cloud data lama yang tidak dikenali tetap diberi
 * nama tetap: HP mengirimkannya balik tanpa diubah, dan server tahu foto aslinya harus dipertahankan.
 */
function photoNameOf(source, photos) {
  if (typeof source === 'string') {
    const name = fileNameOf(source);
    return photoOf(photos, name)?.n || name;
  }
  const driveId = source?.driveId;
  const known = driveId && Object.values(photos || {}).find((p) => p.d === driveId);
  return known ? known.n : `drive-${driveId || 'lama'}`;
}

/** Foto baru boleh diunduh setelah booking lunas. */
const canDownload = (booking) => booking.paid === true;

/**
 * Foto galeri untuk HP, terurut nama. Foto kecilnya di Google Drive (f = ID file), sesuai kontrak §8. Alamat foto asli
 * hanya dikirim bila booking sudah lunas dan fotonya sudah selesai diedit.
 */
function photosForPhone(gallery, booking) {
  const isOpen = canDownload(booking);
  return Object.entries(gallery.photos || {})
    .filter(([, p]) => isDriveId(p.f))
    .map(([key, p]) => ({
      name: p.n || key,
      url: `https://lh3.googleusercontent.com/d/${p.f}=h1080`,
      thumbUrl: `https://lh3.googleusercontent.com/d/${p.f}=h200`,
      w: p.w || null,
      h: p.h || null,
      ...(p.t && { mini: p.t }), // WebP mini (base64) yang tampil selagi foto dari Drive ditunggu
      edited: p.e === true,
      // File asli apa adanya. Alamat unduhan Drive yang biasa menolak diambil dari halaman web (unduh banyak)
      downloadUrl: isOpen && p.e === true && isDriveId(p.d) ? `https://lh3.googleusercontent.com/d/${p.d}=d` : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'id', { numeric: true }));
}

function driveLinkOf(gallery, booking) {
  const id = gallery.driveFolderId || booking.driveFolderId || folderIdOf(booking.driveLink);
  return isDriveId(id) ? `https://drive.google.com/drive/folders/${id}` : null;
}
const folderIdOf = (link) => String(link || '').match(/\/folders\/([\w-]+)/)?.[1] || null;

// ----- Template -----

/**
 * Template format lama (`blocks` tanpa `layers`) tidak ditawarkan di HP: hitungan posisi HP hanya diuji dengan `layers`.
 * Menyimpannya sekali lagi di halaman Template mengubahnya ke format baru.
 */
const isPrintable = (data) => Array.isArray(data.layers);

/**
 * Template untuk digambar HP. backgroundUrl hanya dipakai bila tidak ada layer gambar, sama dengan
 * electron/printRender.js. `rotation` sengaja tidak dikirim: Print dan render cetak mengabaikannya, jadi HP yang
 * memutarnya akan tampil beda dari hasil cetak.
 */
function templateForPhone(id, data) {
  const layers = [...data.layers];
  if (data.backgroundUrl && !layers.some((l) => l.type === 'image')) {
    layers.unshift({ id: 'bg', type: 'image', src: data.backgroundUrl, x: 0, y: 0, width: CANVAS_W, height: CANVAS_H });
  }
  return {
    id,
    name: data.name || '',
    price: Number(data.price) || 0,
    width: CANVAS_W,
    height: CANVAS_H,
    thumbnailUrl: data.thumbnailUrl || null,
    layers: layers.map((l) => ({
      id: l.id,
      type: l.type,
      x: l.x,
      y: l.y,
      width: l.width,
      height: l.height,
      ...(l.type === 'image' && { src: l.src }),
      ...(l.followSlot && { followSlot: l.followSlot }),
    })),
  };
}

/** Urutan sama dengan sortTemplates di Desktop. */
function sortTemplates(list) {
  const orderOf = (t) => (typeof t.order === 'number' ? t.order : 9999);
  const createdOf = (t) => (typeof t.createdAt === 'string' ? t.createdAt : '');
  return [...list].sort((a, b) => orderOf(a) - orderOf(b) || createdOf(a).localeCompare(createdOf(b)));
}

const slotsOf = (template) => new Map(template.layers.filter((l) => l.type === 'slot' && l.id).map((l) => [l.id, l]));

// ----- Susunan cetak -----

/** Susunan tersimpan sebagai daftar. Format lama (satu objek) → satu lembar dengan id tetap, sama dengan Print. */
function sheetsOf(printData) {
  if (Array.isArray(printData)) return printData.filter(isPlainObject);
  if (!isPlainObject(printData)) return [];
  const { templateId = '', blockImages = {}, imgDimsMap = {}, blockTransforms = {} } = printData;
  return [{ id: 'sess-legacy', templateId, blockImages, imgDimsMap, blockTransforms }];
}

function sheetForPhone(sheet, photos) {
  const filled = Object.entries(sheet.blockImages || {}).filter(([, source]) => source);
  return {
    id: sheet.id,
    templateId: sheet.templateId || '',
    blockImages: Object.fromEntries(filled.map(([slotId, source]) => [slotId, photoNameOf(source, photos)])),
    imgDimsMap: sheet.imgDimsMap || {},
    blockTransforms: sheet.blockTransforms || {},
    ...(sheet.mirror !== undefined && { mirror: !!sheet.mirror }),
  };
}

const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;

/** Periksa bentuk lembar dari HP sebelum data apa pun dibaca. Field yang tidak dikenal diabaikan. */
function parseSheet(raw) {
  if (!isPlainObject(raw) || !isId(raw.id) || typeof raw.templateId !== 'string' || !raw.templateId) {
    throw invalid('Susunan cetak tidak valid');
  }
  const mapOf = (value) => {
    if (value === undefined || value === null) return [];
    if (!isPlainObject(value)) throw invalid('Susunan cetak tidak valid');
    return Object.entries(value).filter(([, v]) => v !== null && v !== '');
  };
  const images = mapOf(raw.blockImages);
  if (images.some(([, name]) => typeof name !== 'string' || name.length > 255)) throw invalid('Nama foto tidak valid');
  const dims = mapOf(raw.imgDimsMap).map(([slotId, d]) => {
    if (!inRange(d?.w, 1, MAX_PHOTO_PX) || !inRange(d?.h, 1, MAX_PHOTO_PX)) throw invalid('Ukuran foto tidak valid');
    return [slotId, { w: d.w, h: d.h }];
  });
  const transforms = mapOf(raw.blockTransforms).map(([slotId, t]) => {
    const ok = inRange(t?.scale, SCALE_MIN, SCALE_MAX) && inRange(t.x, -MAX_SHIFT, MAX_SHIFT) && inRange(t.y, -MAX_SHIFT, MAX_SHIFT);
    if (!ok) throw invalid('Posisi foto tidak valid');
    return [slotId, { scale: t.scale, x: t.x, y: t.y }];
  });
  if (raw.mirror !== undefined && typeof raw.mirror !== 'boolean') throw invalid('Susunan cetak tidak valid');
  return {
    id: raw.id,
    templateId: raw.templateId,
    images: new Map(images),
    dims: new Map(dims),
    transforms: new Map(transforms),
    mirror: raw.mirror,
  };
}

/** Daftar lembar pesanan baru: 1–30 lembar, id berbeda, setiap lembar berisi foto. */
function parseOrderSheets(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('Pilih minimal satu lembar cetak');
  if (raw.length > MAX_SHEETS) throw tooManySheets();
  const drafts = raw.map(parseSheet);
  if (new Set(drafts.map((d) => d.id)).size !== drafts.length) throw invalid('Susunan cetak tidak valid');
  if (drafts.some((d) => d.images.size === 0)) throw invalid('Masih ada lembar yang belum diisi foto');
  return drafts;
}
const tooManySheets = () => new RequestError(400, 'too_many', `Maksimal ${MAX_SHEETS} lembar cetak`);

function parseOps(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OPS) throw invalid();
  return raw.map((op) => {
    if (!isPlainObject(op) || !['add', 'update', 'remove'].includes(op.type)) throw invalid();
    // op.id = id lembar. Lembar buatan staff / format lama juga boleh dihapus, jadi cukup id-nya
    if (op.type === 'remove') {
      const id = op.sheet?.id ?? op.id;
      if (!isId(id)) throw invalid();
      return { type: 'remove', id };
    }
    const draft = parseSheet({ ...op.sheet, id: op.sheet?.id ?? op.id });
    // base (hanya 'update') = lembar yang dilihat customer sebelum diubah, untuk mengenali slot mana yang ia ubah
    const hasBase = op.type === 'update' && op.base !== undefined;
    return {
      type: op.type,
      id: draft.id,
      draft,
      base: hasBase ? parseSheet({ ...op.base, id: draft.id }) : null,
      after: typeof op.after === 'string' ? op.after : null,
    };
  });
}

/**
 * Gabungkan perubahan customer (base → draft) ke lembar tersimpan: hanya slot yang ia ubah yang ditulis. HP baru tahu
 * perubahan staff / HP lain sampai 20 detik kemudian, jadi tanpa ini slot lain mundur ke isi lama. null = template
 * lembarnya sudah diganti staff, perubahan customer tidak berlaku lagi.
 */
function mergeDraft(draft, base, stored, photos) {
  if (draft.templateId === base.templateId && draft.templateId !== stored.templateId) return null;
  const now = sheetForPhone(stored, photos);
  const latest = {
    images: new Map(Object.entries(now.blockImages)),
    dims: new Map(Object.entries(now.imgDimsMap)),
    transforms: new Map(Object.entries(now.blockTransforms)),
  };
  const parts = Object.keys(latest);
  const contentOf = (sheet, slotId) => JSON.stringify(parts.map((part) => sheet[part].get(slotId) ?? null));
  for (const slotId of new Set([...draft.images.keys(), ...base.images.keys()])) {
    if (contentOf(draft, slotId) === contentOf(base, slotId)) continue;
    for (const part of parts) {
      if (draft[part].has(slotId)) latest[part].set(slotId, draft[part].get(slotId));
      else latest[part].delete(slotId);
    }
  }
  return { ...draft, ...latest, mirror: draft.mirror === base.mirror ? now.mirror : draft.mirror };
}

/**
 * Lembar dari HP → bentuk printData. stored = lembar yang diganti (null = baru), others = semua lembar yang ada.
 * - Slot yang fotonya tidak berubah tetap memakai alamat tersimpan (path di PC), bukan nama file.
 * - Foto yang belum ada di galeri hanya boleh bila memang sudah dipakai di susunan booking ini (mis. dipindah slot).
 */
function buildSheet(draft, { stored = null, others = [], templates, photos }) {
  const template = templates.get(draft.templateId);
  if (!template) throw new RequestError(400, 'template_missing', 'Template ini sudah tidak tersedia. Pilih template lain.');
  const slots = slotsOf(template);
  const sameName = (source, name) => photoNameOf(source, photos).toLowerCase() === name.toLowerCase();
  const sourceFor = (slotId, name) => {
    const current = stored?.blockImages?.[slotId];
    if (current && sameName(current, name)) return current;
    const photo = photoOf(photos, name);
    if (photo) return photo.n || name.toLowerCase();
    const used = others.flatMap((s) => Object.values(s.blockImages || {})).find((s) => s && sameName(s, name));
    if (used) return used;
    throw new RequestError(400, 'photo_missing', 'Ada foto yang sudah tidak tersedia. Muat ulang halaman ini.');
  };

  const images = {};
  for (const [slotId, name] of draft.images) {
    if (slots.has(slotId)) images[slotId] = sourceFor(slotId, name);
    // Slot yang sudah dihapus dari template tetapi masih tersimpan: dibuang diam-diam, tidak pernah tercetak
    else if (!stored?.blockImages?.[slotId]) throw invalid('Susunan cetak tidak cocok dengan template');
  }
  const onlyFilled = (map) => Object.fromEntries([...map].filter(([slotId]) => Object.hasOwn(images, slotId)));
  const sheet = {
    ...stored, // field lain milik Print dipertahankan
    id: draft.id,
    templateId: draft.templateId,
    blockImages: images,
    imgDimsMap: onlyFilled(draft.dims),
    blockTransforms: onlyFilled(draft.transforms),
    ...(draft.mirror !== undefined && { mirror: draft.mirror }),
  };
  return mirrorSheet(sheet, slots);
}

/**
 * "Samakan kiri-kanan": slot pengikut disamakan dengan sumbernya, sama dengan mirrorSession di
 * Snapme_Desktop/src/utils/slotMirror.js (Print melakukannya di setiap simpan). Pasangan berantai diabaikan.
 */
function mirrorSheet(sheet, slots) {
  if (!sheet.mirror) return sheet;
  const isFollower = (l) => !!l.followSlot && l.followSlot !== l.id && slots.has(l.followSlot);
  const result = {
    ...sheet,
    blockImages: { ...sheet.blockImages },
    imgDimsMap: { ...sheet.imgDimsMap },
    blockTransforms: { ...sheet.blockTransforms },
  };
  for (const follower of slots.values()) {
    const source = isFollower(follower) ? slots.get(follower.followSlot) : null;
    if (!source || isFollower(source) || !sheet.blockImages[source.id]) continue;
    result.blockImages[follower.id] = sheet.blockImages[source.id];
    const dims = sheet.imgDimsMap[source.id];
    if (dims) result.imgDimsMap[follower.id] = dims;
    else delete result.imgDimsMap[follower.id];
    const t = sheet.blockTransforms[source.id];
    if (t) {
      result.blockTransforms[follower.id] = {
        ...t,
        x: t.x * (source.width ? follower.width / source.width : 1),
        y: t.y * (source.height ? follower.height / source.height : 1),
      };
    } else delete result.blockTransforms[follower.id];
  }
  return result;
}

/**
 * Terapkan perubahan berurutan. Hasilnya array yang sama bila tidak ada yang berubah. Lembar yang tidak disebut tetap
 * apa adanya. Mengubah lembar yang sudah dihapus staff tidak menghidupkannya lagi (sama dengan Print); 'add' dengan id
 * yang sudah ada dianggap 'update' supaya kiriman ulang tidak membuat lembar dobel.
 */
function applyOps(current, ops, { printedSheets = [], templates, photos }) {
  let sheets = current;
  for (const op of ops) {
    if (printedSheets.includes(op.id)) {
      throw new RequestError(409, 'sheet_printed', 'Lembar ini sudah dicetak, jadi tidak bisa diubah lagi.');
    }
    const stored = sheets.find((s) => s.id === op.id) || null;
    if (op.type === 'remove') {
      if (stored) sheets = sheets.filter((s) => s !== stored);
      continue;
    }
    if (!stored && op.type === 'update') continue;
    const draft = stored && op.base ? mergeDraft(op.draft, op.base, stored, photos) : op.draft;
    if (!draft) continue;
    // others memakai susunan awal: foto lembar yang dihapus di kiriman yang sama masih boleh dipindah
    const next = buildSheet(draft, { stored, others: current, templates, photos });
    // after = lembar asal duplikat: salinannya tepat di sebelahnya, sama dengan Print. Asalnya sudah tidak ada = paling akhir
    const at = sheets.findIndex((s) => s.id === op.after) + 1 || sheets.length;
    sheets = stored ? sheets.map((s) => (s === stored ? next : s)) : [...sheets.slice(0, at), next, ...sheets.slice(at)];
  }
  if (sheets.length > MAX_SHEETS && sheets.length > current.length) throw tooManySheets();
  return sheets;
}

/** Salinan template di dalam lembar (data lama) tidak ikut disimpan, sama dengan sanitizeSessions di Print. */
const withoutTemplateData = (sheets) =>
  sheets.map((sheet) => {
    const copy = { ...sheet };
    delete copy.templateData;
    return copy;
  });

// ----- Sidik jawaban -----

const sortKeys = (key, value) => {
  // createdAt pesanan yang kosong diisi jam sekarang, jadi tidak boleh ikut menentukan
  if (key === 'createdAt') return undefined;
  return isPlainObject(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;
};

/** Sidik isi jawaban, tidak bergantung pada urutan kunci: urutan map dari Firestore tidak dijamin sama. */
const fingerprint = (reply) =>
  crypto.createHash('sha256').update(JSON.stringify(reply, sortKeys)).digest('hex').slice(0, 16);

module.exports = {
  MAX_PRINT_OPS,
  RequestError,
  applyOps,
  buildSheet,
  canDownload,
  closedGallery,
  driveLinkOf,
  fingerprint,
  folderIdOf,
  invalid,
  isGalleryOpen,
  isId,
  isPlainObject,
  isPrintable,
  isRequestId,
  isToken,
  modeOf,
  normalizePhone,
  parseNote,
  parseOps,
  parseOrderSheets,
  parsePhone,
  phoneOf,
  photosForPhone,
  requireMode,
  sheetForPhone,
  sheetsOf,
  sortTemplates,
  templateForPhone,
  timeMs,
  withoutTemplateData,
  witaDate,
};
