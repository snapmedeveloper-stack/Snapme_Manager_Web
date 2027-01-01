// Aturan booking lewat web (Desktop_Snapme_Operator/docs/RENCANA_BOOKING_WEB.md §4): fungsi murni tanpa Firebase. Dipakai
// customerBooking.js. Waktu dihitung dalam menit sejak 00:00 WITA di tanggal booking.
const crypto = require('crypto');
const { RequestError, invalid, isId, isPlainObject, normalizePhone, witaDate } = require('./customerGalleryRules');

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WITA_MS = 8 * 60 * MINUTE_MS;
const DAY_MINUTES = 24 * 60;

/** Batas yang juga dikirim ke web (catalog.rules). */
const LIMITS = { minLeadMinutes: 60, maxDays: 60, holdMinutes: 15, maxSlots: 6 };
const MAX_EXTRAS = 20;
const MAX_QTY = 20;
/**
 * Batas penahanan aktif, diperiksa di dalam transaksi. `client` bergantung pada alamat yang bisa dipalsukan (clientKey);
 * `anonymous` tidak: penahanan yang nomor WA-nya belum tercatat, dari siapa pun. `anonymousShare` = bagian jam buka
 * satu hari yang boleh ditahan bersama-sama, supaya kiriman iseng tidak bisa memenuhi satu hari.
 */
const HOLD_LIMITS = { clientHolds: 6, clientSlots: 12, anonymousPerDate: 8, anonymousTotal: 20, anonymousShare: 0.5 };
/** Permintaan dibuang TTL Firestore 30 hari setelah tanggal bookingnya. */
const KEEP_DAYS = 30;
/** Lama booking lama yang belum punya field duration, sama dengan Timeline dan bot. */
const DEFAULT_DURATION = 60;
const NAME_MIN = 2;
const NAME_MAX = 40;
/** Penjaga isian ngawur; batas sebenarnya dari paket dan studio. */
const PEOPLE_CAP = 999;

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** Koleksi sumber tambahan → kategorinya di booking.addOns. */
const EXTRA_SOURCES = { add_ons: 'addon', makanan: 'makanan', minuman: 'minuman' };

/** extra = keterangan di samping `error` di jawaban, mis. { taken, slots }. */
const fail = (status, code, message, extra = {}) => Object.assign(new RequestError(status, code, message), { extra });
const closedBooking = () =>
  fail(403, 'closed', 'Booking lewat web sedang ditutup. Silakan chat admin di WhatsApp, ya.');

// ----- Waktu -----

const pad = (n) => String(n).padStart(2, '0');
/** 615 → '10:15'. Tengah malam di ujung hari tetap '24:00'. */
const clock = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

/** '10:15' → 615; null bila bukan jam. */
function minutesOf(text) {
  const match = typeof text === 'string' ? text.match(/^([01]\d|2[0-3]):([0-5]\d)$/) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

const utcMidnight = (date) => Date.parse(`${date}T00:00:00Z`);
const addDays = (date, days) => new Date(utcMidnight(date) + days * DAY_MS).toISOString().slice(0, 10);
const weekday = (date) => new Date(utcMidnight(date)).getUTCDay();
/** Menit ke-`min` (WITA) di tanggal itu → epoch ms. */
const momentOf = (date, min) => utcMidnight(date) - WITA_MS + min * MINUTE_MS;

function isDate(value) {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = utcMidnight(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value; // 2027-02-30 ditolak
}

/** Tanggal yang dilayani web: hari ini sampai maxDays ke depan, di luar tanggal libur. */
function isOpenDate(date, closedDates, now) {
  const today = witaDate(now);
  return date >= today && date <= addDays(today, LIMITS.maxDays) && !closedDates.includes(date);
}

const isTooSoon = (date, start, now) => momentOf(date, start) < now + LIMITS.minLeadMinutes * MINUTE_MS;

// ----- Alamat customer -----

/** IPv6 dipotong ke /64: satu pelanggan internet memegang seluruh blok itu. Isian ngawur tidak masalah, hanya jadi kunci. */
function networkOf(ip) {
  if (!ip.includes(':')) return ip;
  if (ip.includes('.')) return ip.slice(ip.lastIndexOf(':') + 1); // ::ffff:1.2.3.4
  const [head, tail] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const gap = tail ? Math.max(0, 8 - head.length - tail.length) : 0;
  const groups = [...head, ...Array(gap).fill('0'), ...(tail || [])];
  return groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, '')).join(':');
}

/**
 * Kunci pembatas per customer; '' bila alamatnya tidak terbaca. header = (nama) => isi header.
 * - Langsung ke cloudfunctions.net: alamat terakhir x-forwarded-for, satu-satunya yang ditulis Google sendiri.
 * - Lewat Hosting (ada x-forwarded-host): alamat terakhir milik CDN dan sama untuk semua orang, jadi dipakai alamat
 *   customer yang dititipkan CDN.
 * Pemanggil langsung bisa memalsukan kedua header Hosting itu, dan function tidak punya cara membuktikannya. Karena itu
 * ada HOLD_LIMITS.anonymous… dan jatah baca harian yang tidak bergantung alamat.
 */
function clientKey(header) {
  const forwarded = String(header('x-forwarded-for') || '').split(',').map((ip) => ip.trim()).filter(Boolean);
  const ip = header('x-forwarded-host') ? header('fastly-client-ip') || forwarded[0] : forwarded.at(-1);
  return networkOf(String(ip || '').trim().slice(0, 64));
}

// ----- Isian customer -----

const isRequestId = (value) => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const isCode = (value) => typeof value === 'string' && /^BK-[A-HJKMNP-Z2-9]{6}$/.test(value);

/** Spasi dirapikan; karakter kendali dan tanda format WhatsApp dibuang karena merusak pesan dan tiket. */
function parseName(value) {
  if (typeof value !== 'string' || value.length > 200) throw invalid('Nama belum benar.');
  const name = value
    .replace(/\s+/g, ' ')
    .replace(/[\p{C}*_~`]/gu, '')
    .replace(/ +/g, ' ')
    .trim();
  const { length } = [...name];
  if (length < NAME_MIN || length > NAME_MAX || !/\p{L}/u.test(name)) {
    throw invalid(`Nama diisi ${NAME_MIN}–${NAME_MAX} huruf, ya.`);
  }
  return name;
}

function parseExtras(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_EXTRAS) throw invalid(`Tambahan paling banyak ${MAX_EXTRAS} jenis.`);
  const extras = raw.map((entry) => {
    if (!isPlainObject(entry) || !isId(entry.id)) throw invalid();
    if (!Number.isInteger(entry.qty) || entry.qty < 1 || entry.qty > MAX_QTY) {
      throw invalid(`Jumlah tambahan 1–${MAX_QTY} per jenis.`);
    }
    return { id: entry.id, qty: entry.qty };
  });
  if (new Set(extras.map((e) => e.id)).size !== extras.length) throw invalid();
  return extras;
}

/** Jam mulai → menit, urut. Apakah jamnya ada di jadwal diperiksa terpisah. */
function parseStarts(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('Pilih jamnya dulu, ya.');
  if (raw.length > LIMITS.maxSlots) throw invalid(`Paling banyak ${LIMITS.maxSlots} jam dalam satu booking.`);
  const starts = raw.map(minutesOf);
  if (starts.includes(null) || new Set(starts).size !== starts.length) throw invalid();
  return starts.sort((a, b) => a - b);
}

/** Isian bersama `slots` dan `reserve`. */
function parseSlots(body) {
  const { packageId, people, date } = body;
  if (!isId(packageId) || !isDate(date)) throw invalid();
  if (!Number.isInteger(people) || people < 1 || people > PEOPLE_CAP) throw invalid('Jumlah orang belum benar.');
  return { packageId, people, date };
}

function parseReserve(body) {
  const { requestId, previous } = body;
  if (!isRequestId(requestId)) throw invalid();
  const hasPrevious = previous !== undefined && previous !== null;
  if (hasPrevious && !(isPlainObject(previous) && isCode(previous.code) && isRequestId(previous.requestId))) {
    throw invalid();
  }
  return {
    ...parseSlots(body),
    requestId,
    starts: parseStarts(body.starts),
    name: parseName(body.name),
    extras: parseExtras(body.extras),
    previous: hasPrevious ? { code: previous.code, requestId: previous.requestId } : null,
  };
}

// ----- Katalog -----

const textOf = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const priceOf = (item) => Math.max(0, Number(item.price) || 0);
/** Durasi paket dalam menit bulat; 0 = tidak bisa dibooking. */
const durationOf = (pkg) => Math.max(0, Math.floor(Number(pkg.duration) || 0));
/** Batas orang paket ini di ruangan itu; kosong atau bukan angka ≥ 1 = tanpa batas. Sama dengan roomPicker.js di Desktop. */
function limitOf(pkg, studio) {
  const limit = pkg.maxPeopleByStudio?.[studio.id];
  return Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : Infinity;
}
const byOrder = (a, b) =>
  (Number(a.order) || 0) - (Number(b.order) || 0) || textOf(a.name).localeCompare(textOf(b.name), 'id');
const limitsPlace = (list) => Array.isArray(list) && list.length > 0;

/**
 * Ruangan studio untuk paket ini, yang batas orangnya paling kecil dulu supaya ruangan besar tetap kosong untuk rombongan.
 * Paket yang hanya dibatasi ke photobooth tidak punya ruangan studio (sama dengan isOfferedAt di Timeline).
 */
function roomsOf(pkg, studios, people = 1) {
  const isLimited = limitsPlace(pkg.studios);
  if (!isLimited && limitsPlace(pkg.photobooths)) return [];
  const limit = (studio) => limitOf(pkg, studio);
  return studios
    .filter((s) => !s.archived && (!isLimited || pkg.studios.includes(s.id)) && people <= limit(s))
    .sort((a, b) => (limit(a) === limit(b) ? byOrder(a, b) : limit(a) - limit(b)));
}

const isPackageShown = (pkg, studios) =>
  !pkg.archived &&
  pkg.webVisible !== false &&
  textOf(pkg.name) !== '' &&
  priceOf(pkg) > 0 &&
  durationOf(pkg) > 0 &&
  roomsOf(pkg, studios).length > 0;

/** Rombongan terbesar yang bisa ditampung paket ini di ruangan mana pun; Infinity = tanpa batas. */
const maxPeopleOf = (pkg, studios) => Math.max(...roomsOf(pkg, studios).map((studio) => limitOf(pkg, studio)));

/** Item tambahan tampil hanya bila dicentang owner; makanan dan minuman selama stoknya ada. */
function isExtraShown(category, item) {
  if (!item || item.archived || textOf(item.name) === '') return false;
  if (category !== 'addon') return item.webVisible !== false && Number(item.stock) >= 1;
  return item.webVisible === true && (limitsPlace(item.studios) || !limitsPlace(item.photobooths));
}

const extraForWeb = (category, item) => ({
  id: item.id,
  category,
  name: textOf(item.name),
  price: priceOf(item),
  image: item.image || '',
  stock: category === 'addon' ? null : Math.floor(Number(item.stock) || 0),
});

/** Jam buka ruangan di hari itu { open, close } (menit); null = tutup atau belum diatur. */
function hoursOf(room, openingHours, dayKey) {
  const day = openingHours?.[room.managerId]?.[dayKey];
  const open = minutesOf(day?.open);
  const close = day?.close === '24:00' ? DAY_MINUTES : minutesOf(day?.close);
  if (!day || day.closed || open === null || close === null) return null;
  // Tutup lewat tengah malam: booking tetap berhenti di 24:00 seperti Timeline
  return { open, close: close > open ? close : DAY_MINUTES };
}

/** Jam buka tiap hari untuk web: gabungan semua ruangan. */
function weekHours(studios, openingHours) {
  const entries = DAY_KEYS.map((key) => {
    const hours = studios.filter((s) => !s.archived).map((s) => hoursOf(s, openingHours, key)).filter(Boolean);
    if (!hours.length) return [key, null];
    const open = Math.min(...hours.map((h) => h.open));
    const close = Math.max(...hours.map((h) => h.close));
    return [key, { open: clock(open), close: clock(close) }];
  });
  return Object.fromEntries(entries);
}

/**
 * Nomor studio di Manager → Profil (settings/kasir.phone), mis. '0812-3456-7890' → '62812…' untuk wa.me; '' bila kosong
 * atau bukan nomor Indonesia yang sah. Sama dengan studioWaNumber di Desktop (utils/webBooking.js).
 */
function waNumberOf(profile) {
  const local = normalizePhone(String(profile?.phone || '').split('@')[0]);
  return /^0[2-9]\d{7,11}$/.test(local) ? `62${local.slice(1)}` : '';
}

function requireOpen(settings) {
  if (settings?.enabled !== true) throw closedBooking();
}

const closedDatesOf = (settings) =>
  Array.isArray(settings?.closedDates) ? settings.closedDates.filter(isDate) : [];

/** Jawaban `catalog` dari isi Firestore { settings, waNumber, openingHours, studios, packages, extras: [{ category, item }] }. */
function catalogForWeb({ settings, waNumber, openingHours, studios, packages, extras }, now) {
  const today = witaDate(now);
  return {
    waNumber,
    rules: LIMITS,
    closedDates: closedDatesOf(settings).filter((date) => date >= today).sort(),
    hours: weekHours(studios, openingHours),
    packages: packages
      .filter((pkg) => isPackageShown(pkg, studios))
      .sort(byOrder)
      .map((pkg) => {
        const maxPeople = maxPeopleOf(pkg, studios);
        return {
          id: pkg.id,
          name: textOf(pkg.name),
          price: priceOf(pkg),
          duration: durationOf(pkg),
          description: String(pkg.webDescription || '').slice(0, 300),
          image: pkg.image || '',
          maxPeople: Number.isFinite(maxPeople) ? maxPeople : null,
        };
      }),
    extras: extras
      .filter(({ category, item }) => isExtraShown(category, item))
      .sort((a, b) => byOrder(a.item, b.item))
      .map(({ category, item }) => extraForWeb(category, item)),
  };
}

// ----- Jadwal -----

const unknownPackage = () => fail(404, 'package', 'Paket ini sedang tidak tersedia. Pilih paket lain, ya.');

/** Paket yang dipilih beserta ruangannya; melempar bila tidak dijual atau rombongannya tidak muat. */
function requireRooms(pkg, studios, people) {
  if (!pkg || !isPackageShown(pkg, studios)) throw unknownPackage();
  const max = maxPeopleOf(pkg, studios);
  if (people > max) throw fail(400, 'people', `Paket ini untuk paling banyak ${max} orang.`);
  return roomsOf(pkg, studios, people);
}

/** Ruangan yang buka di tanggal itu, ditambah jam bukanya: [{ …room, open, close }]. */
const openRooms = (rooms, openingHours, date) =>
  rooms
    .map((room) => ({ ...room, hours: hoursOf(room, openingHours, DAY_KEYS[weekday(date)]) }))
    .filter((room) => room.hours);

/** Semua jam mulai hari itu (menit, urut): tiap ruangan melangkah sepanjang durasi dari jam bukanya. */
function startsOfDay(rooms, duration) {
  const starts = new Set();
  rooms.forEach(({ hours }) => {
    for (let start = hours.open; start + duration <= hours.close; start += duration) starts.add(start);
  });
  return [...starts].sort((a, b) => a - b);
}

const isHeld = (request, now) => request.status === 'held' && request.holdUntil > now;

/** Penahanan anonim di tanggal itu ditambah permintaan ini melewati jatah jam buka `rooms`. Yang pertama selalu boleh. */
function isShareFull(anonymousOnDate, { rooms, starts, duration }) {
  const held = busyRanges([], anonymousOnDate)
    .filter((range) => rooms.some((room) => room.id === range.studio))
    .reduce((sum, range) => sum + range.end - range.start, 0);
  const open = rooms.reduce((sum, { hours }) => sum + hours.close - hours.open, 0);
  return held > 0 && held + starts.length * duration > open * HOLD_LIMITS.anonymousShare;
}

/** Batas penahanan untuk permintaan baru. holds = penahanan lain yang masih aktif, di tanggal mana pun. */
function checkHoldLimits(holds, { ipHash, date, starts, rooms, duration }) {
  const own = ipHash ? holds.filter((h) => h.ipHash === ipHash) : [];
  const ownSlots = own.reduce((sum, h) => sum + h.starts.length, starts.length);
  if (own.length >= HOLD_LIMITS.clientHolds || ownSlots > HOLD_LIMITS.clientSlots) {
    throw fail(429, 'too_many', 'Terlalu banyak booking yang belum dikirim. Coba lagi beberapa menit lagi, ya.');
  }
  const anonymous = holds.filter((h) => !h.customerPhone);
  const onDate = anonymous.filter((h) => h.date === date);
  const isFull = onDate.length >= HOLD_LIMITS.anonymousPerDate || anonymous.length >= HOLD_LIMITS.anonymousTotal;
  if (isFull || isShareFull(onDate, { rooms, starts, duration })) {
    throw fail(429, 'too_many', 'Sedang banyak yang booking. Coba lagi beberapa menit lagi, atau chat admin di WhatsApp, ya.');
  }
}

const rangeOf = (booking) => {
  const start = (Number(booking.startHour) || 0) * 60 + (Number(booking.startMin) || 0);
  return { studio: booking.studio, start, end: start + (Number(booking.duration) || DEFAULT_DURATION) };
};

/** Waktu terisi [{ studio, start, end }] dari booking dan penahanan aktif di tanggal yang sama. */
const busyRanges = (bookings, holds) => [...bookings, ...holds.flatMap((h) => h.bookings || [])].map(rangeOf);

const isVacant = (studio, start, end, busy) =>
  !busy.some((b) => b.studio === studio && start < b.end && end > b.start);

const canHost = (room, start, end, busy) =>
  room.hours.open <= start && end <= room.hours.close && isVacant(room.id, start, end, busy);

/** Daftar jam untuk web. Jam yang terlalu dekat tidak dikirim. */
function slotsFor({ date, rooms, duration, busy, now }) {
  return startsOfDay(rooms, duration)
    .filter((start) => !isTooSoon(date, start, now))
    .map((start) => ({
      start: clock(start),
      end: clock(start + duration),
      free: rooms.some((room) => canHost(room, start, start + duration, busy)),
    }));
}

/** Jam urut → deretan tanpa jeda: [600, 630, 780] (30 menit) → [[600, 630], [780]]. */
function runsOf(starts, duration) {
  const runs = [];
  starts.forEach((start) => {
    const before = runs.find((run) => run.at(-1) + duration === start);
    if (before) before.push(start);
    else runs.push([start]);
  });
  return runs;
}

/**
 * Susun ruangan: tiap deretan di satu ruangan; bila tidak ada, potongan awal terpanjang yang muat lalu sisanya diulang.
 * Hasil: { pieces: [{ room, start, sessions }], unplaced: [start] }.
 */
function planRooms({ starts, duration, rooms, busy }) {
  const filled = [...busy];
  const pieces = [];
  const unplaced = [];
  const fits = (room, run) => {
    let count = 0;
    while (count < run.length && canHost(room, run[0], run[count] + duration, filled)) count += 1;
    return count;
  };
  runsOf(starts, duration).forEach((run) => {
    let rest = run;
    while (rest.length) {
      let best = { room: null, sessions: 0 };
      for (const room of rooms) {
        const sessions = fits(room, rest);
        if (sessions > best.sessions) best = { room, sessions };
      }
      if (best.room) {
        const end = rest[best.sessions - 1] + duration;
        pieces.push({ room: best.room, start: rest[0], sessions: best.sessions });
        filled.push({ studio: best.room.id, start: rest[0], end });
      } else unplaced.push(rest[0]);
      rest = rest.slice(best.sessions || 1);
    }
  });
  return { pieces, unplaced };
}

/**
 * Susunan saat di-acc: ruangan semula dipertahankan selama masih kosong, sisanya dicarikan ruangan cocok lain.
 * studios = semua ruangan yang belum diarsipkan; rooms = ruangan cocok yang buka di tanggal itu.
 */
function replanRooms({ bookings, studios, rooms, busy }) {
  const filled = [...busy];
  const pieces = [];
  const moved = [];
  bookings.forEach((booking) => {
    const range = rangeOf(booking);
    const room = studios.find((s) => s.id === booking.studio);
    if (room && isVacant(room.id, range.start, range.end, filled)) {
      pieces.push({ room, start: range.start, sessions: booking.sessions });
      filled.push(range);
    } else moved.push(booking);
  });
  const unplaced = [];
  moved.forEach((booking) => {
    const duration = booking.duration / booking.sessions;
    const { start } = rangeOf(booking);
    const starts = Array.from({ length: booking.sessions }, (_, i) => start + i * duration);
    const plan = planRooms({ starts, duration, rooms, busy: filled });
    plan.pieces.forEach((p) => {
      pieces.push(p);
      filled.push({ studio: p.room.id, start: p.start, end: p.start + p.sessions * duration });
    });
    unplaced.push(...plan.unplaced);
  });
  return { pieces: pieces.sort((a, b) => a.start - b.start), unplaced: unplaced.sort((a, b) => a - b) };
}

// ----- Isi permintaan -----

const nameKey = (name) => textOf(name).toLowerCase();

/** Nama yang sudah dipakai booking dan penahanan aktif di tanggal yang sama. */
const usedNames = (bookings, holds) =>
  [...bookings, ...holds.flatMap((h) => h.bookings || [])].map((b) => b.customerName);

const areFree = (names, used) => {
  const keys = new Set(used.map(nameKey));
  return !names.some((name) => keys.has(nameKey(name)));
};

/** Sebanyak `count` nama yang belum dipakai: "Rani", "Rani 2", "Rani 3". */
function uniqueNames(name, count, used) {
  const keys = new Set(used.map(nameKey));
  const names = [];
  for (let suffix = 1; names.length < count; suffix += 1) {
    const candidate = suffix === 1 ? name : `${name} ${suffix}`;
    if (!keys.has(nameKey(candidate))) names.push(candidate);
  }
  return names;
}

/** Potongan ruangan + nama → bentuk `bookingRequests.bookings`. */
const bookingsFrom = (pieces, names, duration) =>
  pieces.map(({ room, start, sessions }, i) => ({
    customerName: names[i],
    studio: room.id,
    startHour: Math.floor(start / 60),
    startMin: start % 60,
    duration: duration * sessions,
    sessions,
  }));

/** Tambahan terpilih → booking.addOns; items = Map id → { category, item } yang dibaca segar. */
function addOnsFrom(extras, items) {
  const entries = extras.map(({ id, qty }) => {
    const { category, item } = items.get(id);
    const isShown = isExtraShown(category, item);
    const stock = category === 'addon' ? Infinity : Math.floor(Number(item?.stock) || 0);
    const name = textOf(item?.name) || 'Tambahan';
    if (!isShown) throw fail(400, 'stock', `${name} sedang tidak tersedia.`, { item: id, stock: 0 });
    if (qty > stock) throw fail(400, 'stock', `Stok ${name} tinggal ${stock}.`, { item: id, stock });
    return [id, { name, price: priceOf(item), qty, category, image: item.image || '' }];
  });
  return Object.fromEntries(entries);
}

const totalOf = (packagePrice, sessions, addOns) =>
  Object.values(addOns).reduce((sum, a) => sum + a.price * a.qty, packagePrice * sessions);

const rupiah = (value) => `Rp ${String(Math.round(value)).replace(/\B(?=(\d{3})+$)/g, '.')}`;

/** Teks WA (§6). Jam ditulis per deretan, bukan per ruangan: pembagian ruangan bukan urusan customer. */
function messageOf({ code, name, date, starts, duration, packageName, people, addOns, total }) {
  const [year, month, day] = date.split('-');
  const times = runsOf(starts, duration).map((run) => `${clock(run[0])} - ${clock(run.at(-1) + duration)}`);
  const extras = Object.values(addOns).map((a) => `${a.qty}x ${a.name}`);
  return [
    '*BOOKING SNAP ME*',
    `Kode: ${code}`,
    '',
    `Nama: ${name}`,
    `Tanggal: ${DAY_NAMES[weekday(date)]}, ${day}/${month}/${year}`,
    `Waktu: ${times.join(', ')}${starts.length > 1 ? ` (${starts.length} sesi)` : ''}`,
    `Paket: ${packageName}`,
    `Jumlah orang: ${people}`,
    `Tambahan: ${extras.join(', ') || '-'}`,
    `Total: ${rupiah(total)}`,
    '',
    'Mohon dikonfirmasi ya kak 🙏',
  ].join('\n');
}

/** Kode diturunkan dari requestId supaya kiriman ulang menunjuk permintaan yang sama; salt dipakai bila kodenya bentrok. */
function codeFor(requestId, salt = 0) {
  const hash = crypto.createHash('sha256').update(`${requestId}:${salt}`).digest();
  return `BK-${Array.from(hash.subarray(0, 6), (byte) => CODE_LETTERS[byte % CODE_LETTERS.length]).join('')}`;
}

/** Kiriman ulang sungguhan? requestId yang sama dengan isi berbeda ditolak. */
function isSameRequest(saved, asked) {
  const qtys = (pairs) => JSON.stringify(pairs.sort(([a], [b]) => (a < b ? -1 : 1)));
  return (
    saved.packageId === asked.packageId &&
    saved.people === asked.people &&
    saved.date === asked.date &&
    saved.name === asked.name &&
    saved.starts.join() === asked.starts.map(clock).join() &&
    qtys(Object.entries(saved.addOns || {}).map(([id, a]) => [id, a.qty])) === qtys(asked.extras.map((e) => [e.id, e.qty]))
  );
}

/** Jawaban `reserve`; nama ruangan tidak ikut. accepted = kiriman ulang yang ternyata sudah di-acc admin. */
const reserveReply = (code, request, waNumber, now) => ({
  code,
  accepted: request.status === 'accepted',
  holdUntil: request.holdUntil,
  now,
  waNumber,
  message: request.message,
  total: request.total,
  bookings: request.bookings.map((b) => {
    const { start, end } = rangeOf(b);
    return { name: b.customerName, start: clock(start), end: clock(end), sessions: b.sessions };
  }),
});

module.exports = {
  EXTRA_SOURCES,
  HOLD_LIMITS,
  KEEP_DAYS,
  LIMITS,
  MINUTE_MS,
  addDays,
  addOnsFrom,
  areFree,
  bookingsFrom,
  busyRanges,
  catalogForWeb,
  checkHoldLimits,
  clientKey,
  clock,
  closedBooking,
  closedDatesOf,
  codeFor,
  durationOf,
  fail,
  isCode,
  isHeld,
  isOpenDate,
  isSameRequest,
  isTooSoon,
  messageOf,
  momentOf,
  openRooms,
  parseReserve,
  parseSlots,
  planRooms,
  priceOf,
  rangeOf,
  replanRooms,
  requireOpen,
  requireRooms,
  reserveReply,
  roomsOf,
  slotsFor,
  startsOfDay,
  textOf,
  totalOf,
  uniqueNames,
  unknownPackage,
  usedNames,
  waNumberOf,
};
