// API web booking (Desktop_Snapme_Operator/docs/RENCANA_BOOKING_WEB.md §5): /api/<aksi>, aksi = segmen terakhir alamat.
// Customer tidak login dan web tidak membaca Firestore; yang keluar dari sini hanya data yang disebut di kontrak (tanpa
// nama/nomor customer lain dan tanpa nama ruangan). Firebase Hosting meneruskan /api/** ke function ini di alamat yang
// sama, jadi CORS hanya dibuka untuk `accept` yang dipanggil Desktop. Hitungannya ada di customerBookingRules.js,
// pembatas aksi publik di customerBookingGuard.js.
//
// Data (organizations/{orgId}/…):
// - bookingRequests/{kode}: jam yang ditahan customer. Dibuat dan diubah statusnya hanya di sini.
// - bookingDays/{tanggal}: { rev }, ditulis tiap transaksi supaya permintaan di tanggal yang sama bergantian.
// - bookings/{id}: dibuat `accept`, bentuknya sama dengan booking dari bot WhatsApp.
const crypto = require('crypto');
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { RequestError, invalid, isId, isPlainObject } = require('./customerGalleryRules');
const rules = require('./customerBookingRules');
const { counted, requireBudget, requireRate } = require('./customerBookingGuard');

const { fail } = rules;
const REGION = 'asia-southeast2';
const DATABASE = 'default';
const MAX_BODY_BYTES = 16 * 1024;
const CATALOG_MS = 5 * 60 * 1000;
/** Studio yang tidak dikenal atau webnya ditutup tidak ditanyakan lagi ke Firestore selama ini. */
const CLOSED_MS = 60 * 1000;
/** Jadwal satu tanggal untuk `slots`. Ketersediaan yang menentukan tetap dibaca segar di transaksi `reserve`. */
const DAY_MS = 30 * 1000;
/** Sebelum `reserve` ditolak dari cache, jadwalnya dibaca ulang bila lebih tua dari ini: jamnya bisa baru saja kosong. */
const TAKEN_MS = 3 * 1000;
/** Batas isi tiap cache per instance, supaya id organisasi ngawur tidak menumpuk di memori. */
const MAX_CACHED = 200;
/** Penahanan aktif yang dibaca aksi publik; jauh di atas HOLD_LIMITS.anonymousTotal. */
const MAX_LIVE_HOLDS = 60;
/** Banyak customer bisa menekan kirim bersamaan di tanggal yang sama, jadi transaksinya dicoba lebih dari bawaan (5). */
const TRANSACTION = { maxAttempts: 10 };
const MAX_CODE_SALT = 5;
/** Batas menelusuri rantai penggantian saat kode lama di-acc. */
const MAX_REPLACED_HOPS = 10;
/** Kode gRPC sementara: DEADLINE_EXCEEDED, ABORTED (bentrok transaksi), UNAVAILABLE. */
const BUSY_CODES = [4, 10, 14];
/** Transaksi yang terlalu lama mengantre ditutup Firestore sebagai INVALID_ARGUMENT (3): juga sementara. */
const isExpiredTransaction = (err) => err.code === 3 && /transaction/i.test(err.message);

const db = () => getFirestore(admin.app(), DATABASE);
const orgRef = (orgId) => db().doc(`organizations/${orgId}`);
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const docOf = (snap) => ({ ...snap.data(), id: snap.id });
const busyError = () => fail(503, 'busy', 'Server sedang sibuk. Coba lagi sebentar.');

// ----- Membaca -----

const isFresh = (entry, maxAge) => !!entry && Date.now() - entry.at < maxAge;

function remember(cache, key, value) {
  if (cache.size >= MAX_CACHED) cache.clear();
  const entry = { at: Date.now(), value };
  cache.set(key, entry);
  return entry;
}

/** Isi cache bila belum lewat maxAge, atau bacaan baru. Pembacaan yang gagal tidak disimpan. */
function cached(cache, key, maxAge, read) {
  const saved = cache.get(key);
  if (isFresh(saved, maxAge)) return saved.value;
  const entry = remember(cache, key, read());
  entry.value.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.value;
}

/** orgId → katalog mentah: { settings, waNumber, openingHours, studios, packages, extras: [{ source, category, item }] }. */
const catalogCache = new Map();
/** orgId → kapan terakhir ketahuan tertutup. Terpisah supaya id ngawur tidak mengusir katalog yang sungguhan. */
const closedCache = new Map();
/** orgId → kapan katalognya terakhir dibaca ulang karena ada yang tidak dikenal. */
const retryCache = new Map();
/** `orgId/tanggal` → { bookings, holds }. */
const dayCache = new Map();

/**
 * { settings, waNumber } bila webnya buka. Dibaca berurutan sebelum katalog: id ngawur atau saklar mati hanya memakan satu
 * bacaan, dan studio tanpa nomor yang sah (customer tidak punya tujuan mengirim bookingnya) dua.
 */
async function readOpenSettings(org) {
  const read = async (name) => (await counted(org.collection('settings').doc(name).get())).data();
  const settings = await read('booking');
  rules.requireOpen(settings);
  const waNumber = rules.waNumberOf(await read('kasir'));
  if (!waNumber) throw rules.closedBooking();
  return { settings, waNumber };
}

async function readCatalog(orgId) {
  requireBudget();
  const org = orgRef(orgId);
  const { settings, waNumber } = await readOpenSettings(org).catch((err) => {
    if (err.code === 'closed') remember(closedCache, orgId, true);
    throw err;
  });
  const sources = Object.keys(rules.EXTRA_SOURCES);
  const [attendance, studios, packages, ...extras] = await Promise.all([
    counted(org.collection('settings').doc('attendance').get()),
    ...['studios', 'packages', ...sources].map((name) => counted(org.collection(name).get())),
  ]);
  return {
    settings,
    waNumber,
    openingHours: attendance.data()?.openingHours,
    studios: studios.docs.map(docOf),
    packages: packages.docs.map(docOf),
    extras: sources.flatMap((source, i) =>
      extras[i].docs.map((d) => ({ source, category: rules.EXTRA_SOURCES[source], item: docOf(d) })),
    ),
  };
}

async function catalogOf(orgId, maxAge = CATALOG_MS) {
  if (isFresh(closedCache.get(orgId), CLOSED_MS)) throw rules.closedBooking();
  return cached(catalogCache, orgId, maxAge, () => readCatalog(orgId));
}

/**
 * Katalog untuk pilihan customer. Ada yang belum dikenal = bisa saja baru dibuat owner, jadi dibaca ulang; paling sering
 * sekali per CATALOG_MS supaya id ngawur tidak menghabiskan kuota.
 */
async function catalogWith(orgId, { packageId, extras = [] }) {
  const isComplete = (c) =>
    c.packages.some((p) => p.id === packageId) && extras.every((e) => c.extras.some((x) => x.item.id === e.id));
  const catalog = await catalogOf(orgId);
  if (isComplete(catalog) || isFresh(retryCache.get(orgId), CATALOG_MS)) return catalog;
  remember(retryCache, orgId, true);
  return catalogOf(orgId, 0);
}

const bookingsOn = (orgId, date) => orgRef(orgId).collection('bookings').where('date', '==', date);
/** Semua penahanan yang belum habis, di tanggal mana pun: satu bacaan kecil untuk ketersediaan dan HOLD_LIMITS. */
const liveHolds = (orgId, now) => orgRef(orgId).collection('bookingRequests').where('holdUntil', '>', now);
const someLiveHolds = (orgId, now) => liveHolds(orgId, now).limit(MAX_LIVE_HOLDS);

/** Daftar yang mungkin terpotong tidak boleh membuat jam tampak kosong. */
function requireComplete(holdSnap) {
  if (holdSnap.size >= MAX_LIVE_HOLDS) throw busyError();
}

/** Booking dan penahanan aktif satu tanggal, dari hasil kedua query di atas. */
const dayOf = (bookingSnap, holdSnap, date, now) => ({
  bookings: bookingSnap.docs.map(docOf),
  holds: holdSnap.docs.map(docOf).filter((h) => h.date === date && rules.isHeld(h, now)),
});

async function readDay(orgId, date) {
  requireBudget();
  const now = Date.now();
  const [bookings, holds] = await Promise.all([
    counted(bookingsOn(orgId, date).get()),
    counted(someLiveHolds(orgId, now).get()),
  ]);
  requireComplete(holds);
  return dayOf(bookings, holds, date, now);
}

const dayKey = (orgId, date) => `${orgId}/${date}`;
const cachedDay = (orgId, date, maxAge) =>
  cached(dayCache, dayKey(orgId, date), maxAge, () => readDay(orgId, date));
/** Waktu terisi dari jadwal di cache: penahanan bisa habis sejak dibaca. */
const busyOf = (day, now) => rules.busyRanges(day.bookings, day.holds.filter((h) => rules.isHeld(h, now)));

// ----- Web customer -----

async function catalog({ orgId }) {
  return rules.catalogForWeb(await catalogOf(orgId), Date.now());
}

async function slots({ orgId, body }) {
  const asked = rules.parseSlots(body);
  const { date, people, packageId } = asked;
  const { settings, openingHours, studios, packages } = await catalogWith(orgId, asked);
  const pkg = packages.find((p) => p.id === packageId);
  const rooms = rules.openRooms(rules.requireRooms(pkg, studios, people), openingHours, date);
  const now = Date.now();
  if (!rooms.length || !rules.isOpenDate(date, rules.closedDatesOf(settings), now)) return { date, now, slots: [] };
  const busy = busyOf(await cachedDay(orgId, date, DAY_MS), now);
  return { date, now, slots: rules.slotsFor({ date, rooms, duration: rules.durationOf(pkg), busy, now }) };
}

/** Dokumen permintaan untuk requestId ini: { ref, saved }. Kode yang sudah dipakai orang lain diturunkan ulang. */
async function findRequest(tx, requests, requestId) {
  for (let salt = 0; salt < MAX_CODE_SALT; salt += 1) {
    const ref = requests.doc(rules.codeFor(requestId, salt));
    const saved = (await counted(tx.get(ref))).data();
    if (!saved || saved.requestId === requestId) return { ref, saved };
  }
  throw busyError();
}

/** Penahanan lama milik HP ini yang boleh digantikan, atau null (bukan miliknya, sudah diganti). */
async function findPrevious(tx, requests, previous, ref) {
  if (!previous || previous.code === ref.id) return null;
  const snap = await counted(tx.get(requests.doc(previous.code)));
  const data = snap.data();
  if (data?.requestId !== previous.requestId) return null;
  // Sudah jadi booking: permintaan baru akan menjadi booking kedua, padahal maksud customer mengubah yang lama
  if (data.status === 'accepted') {
    const message = `Booking ${snap.id} sudah dikonfirmasi. Untuk mengubahnya, chat admin ya kak.`;
    throw fail(409, 'accepted', message, { code: snap.id });
  }
  return data.status === 'held' ? snap.ref : null;
}

/** 409 beserta jadwal terbaru, supaya web langsung menawarkan jam lain. */
const takenError = (unplaced, { date, rooms, duration, busy, now }) =>
  fail(409, 'taken', 'Yah, jamnya baru saja diambil orang lain. Pilih jam lain, ya.', {
    taken: unplaced.map(rules.clock),
    slots: rules.slotsFor({ date, rooms, duration, busy, now }),
  });

/**
 * Jam yang sudah pasti terisi ditolak tanpa transaksi, supaya kiriman berulang ke jam itu tidak terus membaca. Hanya
 * berlaku bila jadwalnya ada di cache, dan baru menolak sesudah dipastikan dari jadwal yang berumur di bawah TAKEN_MS.
 */
async function refuseTaken(orgId, { studios, openingHours, packages }, asked) {
  const { date, people, starts, requestId, previous } = asked;
  if (!isFresh(dayCache.get(dayKey(orgId, date)), DAY_MS)) return;
  const pkg = packages.find((p) => p.id === asked.packageId);
  const rooms = rules.openRooms(rules.roomsOf(pkg, studios, people), openingHours, date);
  const duration = rules.durationOf(pkg);
  const offered = duration ? rules.startsOfDay(rooms, duration) : [];
  if (!starts.every((start) => offered.includes(start))) return; // alasan tepatnya diperiksa transaksi

  const requestIds = [requestId, previous?.requestId];
  const codes = [rules.codeFor(requestId), previous?.code];
  for (const maxAge of [DAY_MS, TAKEN_MS]) {
    const day = await cachedDay(orgId, date, maxAge);
    // Jamnya mungkin terisi oleh customer ini sendiri (kiriman ulang, penggantian, atau sudah di-acc)
    const isOwn =
      day.holds.some((h) => requestIds.includes(h.requestId)) ||
      day.bookings.some((b) => b.webCode && codes.includes(b.webCode));
    const now = Date.now();
    const busy = busyOf(day, now);
    const { unplaced } = rules.planRooms({ starts, duration, rooms, busy });
    if (isOwn || !unplaced.length) return;
    if (maxAge === TAKEN_MS) throw takenError(unplaced, { date, rooms, duration, busy, now });
  }
}

/** Jam yang diminta harus ada di jadwal hari itu dan belum terlalu dekat. */
function checkStarts({ date, starts }, { rooms, duration, closedDates, now }) {
  const open = rules.isOpenDate(date, closedDates, now) ? rules.startsOfDay(rooms, duration) : [];
  if (!open.length) throw invalid('Studio tidak bisa dibooking di tanggal itu. Pilih tanggal lain, ya.');
  if (!starts.every((start) => open.includes(start))) throw invalid('Jadwalnya baru berubah. Pilih jamnya lagi, ya.');
  if (starts.some((start) => rules.isTooSoon(date, start, now))) {
    throw fail(400, 'too_soon', `Booking paling lambat ${rules.LIMITS.minLeadMinutes} menit sebelum jamnya. Pilih jam lain, ya.`);
  }
}

/**
 * Tahan jam customer. Semua yang menentukan (saklar, paket, stok, booking, penahanan) dibaca di dalam transaksi, dan
 * bookingDays membuat dua permintaan di tanggal yang sama selalu bergantian: tepat satu yang mendapat jam terakhir.
 */
async function reserve({ orgId, body, client }) {
  const asked = rules.parseReserve(body);
  const { date, people, starts, name } = asked;
  const catalogNow = await catalogWith(orgId, asked);
  const { waNumber, openingHours, studios } = catalogNow;
  if (!catalogNow.packages.some((p) => p.id === asked.packageId)) throw rules.unknownPackage();
  const org = orgRef(orgId);
  const requests = org.collection('bookingRequests');
  const dayRef = org.collection('bookingDays').doc(date);
  const packageRef = org.collection('packages').doc(asked.packageId);
  const extraRefs = asked.extras.map(({ id }) => {
    const known = catalogNow.extras.find((x) => x.item.id === id);
    if (!known) throw invalid('Ada tambahan yang tidak dikenal. Muat ulang halamannya, ya.');
    return { category: known.category, ref: org.collection(known.source).doc(id) };
  });
  await refuseTaken(orgId, catalogNow, asked);
  // Hanya sidiknya yang disimpan, untuk HOLD_LIMITS. Alamat tidak terbaca = hanya kena batas yang tidak bergantung alamat
  const ipHash = client ? sha(`snapme-booking:${orgId}:${client}`).slice(0, 32) : '';

  let seenDay = null;
  const hold = async (tx) => {
    requireBudget();
    const now = Date.now();
    const [daySnap, settingsSnap, packageSnap, { ref, saved }] = await Promise.all([
      counted(tx.get(dayRef)),
      counted(tx.get(org.collection('settings').doc('booking'))),
      counted(tx.get(packageRef)),
      findRequest(tx, requests, asked.requestId),
    ]);
    const settings = settingsSnap.data();
    if (saved) {
      if (!rules.isSameRequest(saved, asked)) throw invalid('Isi booking berubah. Pilih jamnya lagi, ya.');
      if (saved.status === 'replaced') throw invalid('Booking ini sudah diganti dengan pilihan yang baru.');
      // Jawaban sebelumnya hilang di jalan: jamnya masih ditahan, atau malah sudah di-acc
      if (saved.status === 'accepted' || rules.isHeld(saved, now)) return rules.reserveReply(ref.id, saved, waNumber, now);
    }
    rules.requireOpen(settings);
    const pkg = packageSnap.exists ? docOf(packageSnap) : null;
    const rooms = rules.openRooms(rules.requireRooms(pkg, studios, people), openingHours, date);
    const duration = rules.durationOf(pkg);
    checkStarts(asked, { rooms, duration, closedDates: rules.closedDatesOf(settings), now });

    const [previousRef, bookingSnap, holdSnap, extraSnaps] = await Promise.all([
      findPrevious(tx, requests, asked.previous, ref),
      counted(tx.get(bookingsOn(orgId, date))),
      counted(tx.get(someLiveHolds(orgId, now))),
      extraRefs.length ? counted(tx.getAll(...extraRefs.map((e) => e.ref))) : [],
    ]);
    requireComplete(holdSnap);
    seenDay = dayOf(bookingSnap, holdSnap, date, now);
    const items = new Map(
      extraSnaps.map((snap, i) => [snap.id, { category: extraRefs[i].category, item: snap.exists ? docOf(snap) : null }]),
    );
    const addOns = rules.addOnsFrom(asked.extras, items);

    // Penahanan lama milik customer ini sendiri tidak dihitung: jam, nama, maupun batasnya
    const others = { docs: holdSnap.docs.filter((d) => d.id !== ref.id && d.id !== previousRef?.id) };
    const day = dayOf(bookingSnap, others, date, now);
    const busy = rules.busyRanges(day.bookings, day.holds);
    const { pieces, unplaced } = rules.planRooms({ starts, duration, rooms, busy });
    if (unplaced.length) throw takenError(unplaced, { date, rooms, duration, busy, now });
    const activeHolds = others.docs.map((d) => d.data()).filter((h) => rules.isHeld(h, now));
    rules.checkHoldLimits(activeHolds, { ipHash, date, starts, rooms, duration });

    const names = rules.uniqueNames(name, pieces.length, rules.usedNames(day.bookings, day.holds));
    // Persis seperti di katalog: Kasir, DP, dan Timeline mencari paket dengan nama yang sama persis
    const packageName = pkg.name;
    const packagePrice = rules.priceOf(pkg);
    const total = rules.totalOf(packagePrice, starts.length, addOns);
    const request = {
      requestId: asked.requestId,
      status: 'held',
      date,
      packageId: pkg.id,
      packageName,
      packagePrice,
      packageDuration: duration,
      people,
      starts: starts.map(rules.clock),
      name,
      bookings: rules.bookingsFrom(pieces, names, duration),
      addOns,
      total,
      message: rules.messageOf({
        code: ref.id, name, date, starts, duration, packageName: rules.textOf(packageName), people, addOns, total,
      }),
      holdUntil: now + rules.LIMITS.holdMinutes * rules.MINUTE_MS,
      expireAt: Timestamp.fromMillis(rules.momentOf(rules.addDays(date, rules.KEEP_DAYS), 0)),
      ipHash,
    };
    // Penahanan yang diperpanjang tetap menyimpan nomor pengirim yang sudah dicatat Desktop
    if (saved) tx.update(ref, request);
    else tx.create(ref, { ...request, createdAt: FieldValue.serverTimestamp() });
    // holdUntil 0: yang selesai tidak ikut terbaca lagi di liveHolds
    if (previousRef) tx.update(previousRef, { status: 'replaced', replacedBy: ref.id, holdUntil: 0 });
    tx.set(dayRef, { rev: (daySnap.data()?.rev || 0) + 1 });
    return rules.reserveReply(ref.id, request, waNumber, now);
  };
  try {
    const reply = await db().runTransaction(hold, TRANSACTION);
    dayCache.delete(dayKey(orgId, date)); // `slots` berikutnya di instance ini langsung melihat jam yang baru ditahan
    return reply;
  } catch (err) {
    // Yang baru diketahui dari bacaan segar ikut memperbarui cache
    if (err.code === 'taken') remember(dayCache, dayKey(orgId, date), Promise.resolve(seenDay));
    if (err.code === 'closed') catalogCache.delete(orgId);
    throw err;
  }
}

// ----- Acc dari Desktop -----

/** Hanya akun studio aktif atau owner organisasi ini, sama dengan isMember di firestore.rules. */
async function requireMember(orgId, idToken) {
  let token;
  try {
    token = await admin.auth().verifyIdToken(idToken || '');
  } catch {
    throw fail(401, 'login', 'Silakan login ulang');
  }
  // Email belum terverifikasi tidak dipercaya untuk akun studio dan ownerEmails
  const email = token.email_verified && token.email ? token.email.toLowerCase() : '';
  if (email && !email.includes('/')) {
    const account = (await db().doc(`studioAccounts/${email}`).get()).data();
    if (account && account.active !== false && account.orgId === orgId) return;
  }
  const org = (await orgRef(orgId).get()).data();
  const isOwner = !!org && (org.ownerId === token.uid || (email !== '' && (org.ownerEmails || []).includes(email)));
  if (!isOwner) throw fail(403, 'forbidden', 'Akun ini tidak punya akses ke studio ini');
}

const acceptReply = (code, request, bookings, studios, already) => ({
  code,
  already,
  customerPhone: request.customerPhone || '',
  people: request.people,
  total: request.total,
  addOns: request.addOns || {},
  packageName: rules.textOf(request.packageName),
  bookings: bookings.map((b) => ({
    id: b.id,
    customerName: b.customerName,
    date: b.date,
    startHour: b.startHour,
    startMin: b.startMin,
    duration: b.duration,
    sessions: b.sessions,
    studio: b.studio,
    studioName: studios.find((s) => s.id === b.studio)?.name || '',
  })),
});

/** Kode terbaru yang menggantikan permintaan ini (customer bisa mengubah pilihannya berkali-kali); '' bila tidak tercatat. */
async function latestCodeOf(tx, requests, request) {
  let latest = '';
  let next = request.replacedBy;
  for (let hops = 0; next && hops < MAX_REPLACED_HOPS; hops += 1) {
    latest = next;
    next = (await tx.get(requests.doc(latest))).data()?.replacedBy;
  }
  return latest;
}

/** Jadikan permintaan sebagai booking. Isinya dari data yang tercatat saat `reserve`, bukan dari teks WA. */
async function accept({ orgId, body, idToken }) {
  await requireMember(orgId, idToken);
  const { code } = body;
  if (!rules.isCode(code)) throw invalid('Kode booking tidak valid');
  const org = orgRef(orgId);
  const ref = org.collection('bookingRequests').doc(code);
  const bookingsRef = org.collection('bookings');

  const reply = await db().runTransaction(async (tx) => {
    const now = Date.now();
    const request = (await tx.get(ref)).data();
    if (!request) throw fail(404, 'unknown', `Kode ${code} tidak ditemukan`);
    if (request.status === 'replaced') {
      const latest = await latestCodeOf(tx, ref.parent, request);
      throw fail(409, 'replaced', `${code} sudah diganti customer dengan ${latest || 'booking lain'}`, { latest });
    }
    const studioSnap = await tx.get(org.collection('studios'));
    const allStudios = studioSnap.docs.map(docOf);
    if (request.status === 'accepted') {
      const ids = request.bookingIds || [];
      const snaps = ids.length ? await tx.getAll(...ids.map((id) => bookingsRef.doc(id))) : [];
      return acceptReply(code, request, snaps.filter((s) => s.exists).map(docOf), allStudios, true);
    }
    const { date, people } = request;
    if (request.bookings.some((b) => rules.momentOf(date, rules.rangeOf(b).start) < now)) {
      throw fail(409, 'past', `Jam booking ${code} sudah lewat`);
    }

    const dayRef = org.collection('bookingDays').doc(date);
    const [daySnap, packageSnap, attendanceSnap, bookingSnap, holdSnap] = await Promise.all([
      tx.get(dayRef),
      tx.get(org.collection('packages').doc(request.packageId)),
      tx.get(org.collection('settings').doc('attendance')),
      tx.get(bookingsOn(orgId, date)),
      tx.get(liveHolds(orgId, now)),
    ]);
    const day = dayOf(bookingSnap, { docs: holdSnap.docs.filter((d) => d.id !== code) }, date, now);
    const studios = allStudios.filter((s) => !s.archived);
    // Paket yang sudah dihapus tidak punya daftar ruangan: hanya ruangan semula yang dicoba
    const suitable = packageSnap.exists ? rules.roomsOf(packageSnap.data(), studios, people) : [];
    const { pieces, unplaced } = rules.replanRooms({
      bookings: request.bookings,
      studios,
      rooms: rules.openRooms(suitable, attendanceSnap.data()?.openingHours, date),
      busy: rules.busyRanges(day.bookings, day.holds),
    });
    if (unplaced.length) {
      const taken = unplaced.map(rules.clock);
      throw fail(409, 'taken', `Jam ${taken.join(', ')} sudah terisi dan tidak ada ruangan lain yang cocok`, { taken });
    }

    const used = rules.usedNames(day.bookings, day.holds);
    const held = request.bookings.map((b) => b.customerName);
    // Nama yang sudah disebut ke customer dipakai selama belum bentrok dan jumlah bookingnya tidak berubah
    const keepsNames = pieces.length === held.length && rules.areFree(held, used);
    const names = keepsNames ? held : rules.uniqueNames(request.name, pieces.length, used);
    const placed = rules.bookingsFrom(pieces, names, request.packageDuration);
    const phone = request.customerPhone || '';
    const created = placed.map((b, i) => ({
      ref: bookingsRef.doc(),
      data: {
        customerName: b.customerName,
        customerPhone: phone,
        waNumber: phone,
        date,
        startHour: b.startHour,
        startMin: b.startMin,
        duration: b.duration,
        package: request.packageName,
        packagePrice: request.packagePrice,
        addOns: i === 0 ? request.addOns || {} : {},
        studio: b.studio,
        managerId: studios.find((s) => s.id === b.studio).managerId || '',
        cashier: 'Web Booking',
        createdAt: now,
        sessions: b.sessions,
        people,
        webCode: code,
      },
    }));
    created.forEach((b) => tx.create(b.ref, b.data));
    tx.update(ref, {
      status: 'accepted',
      holdUntil: 0,
      acceptedAt: FieldValue.serverTimestamp(),
      bookingIds: created.map((b) => b.ref.id),
      bookings: placed,
    });
    tx.set(dayRef, { rev: (daySnap.data()?.rev || 0) + 1 });
    return acceptReply(code, request, created.map((b) => ({ ...b.data, id: b.ref.id })), studios, false);
  }, TRANSACTION);
  dayCache.clear();
  return reply;
}

// ----- HTTP -----

/** perMinute = batas aksi publik per alamat per menit per instance. `accept` dijaga login, bukan batas ini. */
const ACTIONS = {
  catalog: { method: 'GET', run: catalog, perMinute: 60 },
  slots: { method: 'POST', run: slots, perMinute: 40 },
  reserve: { method: 'POST', run: reserve, perMinute: 10 },
  accept: { method: 'POST', run: accept },
};

/** body = isi JSON, atau query untuk GET. context = { client, idToken }; client dari rules.clientKey. */
async function handle(action, body, context = {}) {
  if (!Object.hasOwn(ACTIONS, action)) throw fail(404, 'not_found', 'Alamat tidak ditemukan');
  if (!isPlainObject(body) || !isId(body.studio)) throw invalid();
  const { run, perMinute } = ACTIONS[action];
  if (perMinute) requireRate(action, context.client || '', perMinute);
  return run({ ...context, orgId: body.studio, body });
}

function readBody(req) {
  // Hanya JSON: halaman di alamat lain tidak bisa mengirimnya tanpa izin CORS
  if (!req.is('application/json')) throw invalid();
  if ((req.rawBody?.length || 0) > MAX_BODY_BYTES) throw fail(413, 'too_large', 'Data yang dikirim terlalu besar');
  return req.body;
}

/** Kesalahan apa pun → RequestError yang boleh dibaca customer; yang tidak dikenal dicatat. */
function knownError(err) {
  if (err instanceof RequestError) return err;
  const isBusy = BUSY_CODES.includes(err.code) || isExpiredTransaction(err);
  functions.logger[isBusy ? 'warn' : 'error']('[customerBooking] Gagal', err);
  return isBusy
    ? busyError()
    : fail(500, 'server', 'Server gagal memproses. Coba lagi sebentar.');
}

async function respond(req, res) {
  const action = req.path.split('/').filter(Boolean).pop() || '';
  res.set('Cache-Control', 'no-store');
  if (action === 'accept') {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
  }
  try {
    const method = Object.hasOwn(ACTIONS, action) ? ACTIONS[action].method : req.method;
    if (req.method !== method) throw fail(405, 'method', 'Metode tidak didukung');
    const reply = await handle(action, method === 'GET' ? { ...req.query } : readBody(req), {
      client: rules.clientKey((name) => req.get(name)),
      idToken: (req.get('Authorization') || '').replace(/^Bearer /, ''),
    });
    // Katalog sama untuk semua customer: disimpan CDN Hosting supaya tidak memakan kuota Firestore
    if (action === 'catalog') res.set('Cache-Control', 'public, max-age=0, s-maxage=300');
    res.json(reply);
  } catch (err) {
    const known = knownError(err);
    res.status(known.status).json({ error: { code: known.code, message: known.message }, ...known.extra });
  }
}

exports.handle = handle;
exports.customerBooking = functions
  .region(REGION)
  // Alamatnya terbuka untuk umum: jumlah instance ikut menentukan jatah baca harian (customerBookingGuard.js).
  // 1GB demi jatah CPU-nya, sama dengan customerGallery: dengan memori kecil server lama bangun
  .runWith({ timeoutSeconds: 30, memory: '1GB', maxInstances: 3 })
  .https.onRequest(respond);
