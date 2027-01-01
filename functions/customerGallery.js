// API web customer (Snapme_Desktop/docs/RENCANA_PESANAN_WEB.md §8): POST /api/<aksi>, JSON berisi token galeri.
// Customer tidak login dan web tidak membaca Firestore; yang keluar dari sini hanya data yang disebut di kontrak
// (tanpa nomor HP, staff, dan booking lain). Firebase Hosting meneruskan /api/** ke function ini di alamat yang sama,
// jadi CORS sengaja tidak dibuka. Aturan hitungannya ada di customerGalleryRules.js.
//
// Data:
// - galleries/{token}: ditulis Desktop; daftar foto kecil satu booking.
// - organizations/{orgId}/bookings/{id}: printData/printRev/printOps ditulis di mode studio, cara yang sama dengan
//     usePrintSessions.js di Desktop, jadi perubahan dari HP dan PC tidak saling menghapus.
// - organizations/{orgId}/orders/{id}: pesanan tambahan (mode order), bentuknya sama dengan createOrderFromBooking.
const crypto = require('crypto');
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const rules = require('./customerGalleryRules');
const { withSmallImages } = require('./customerTemplateImage');

const { RequestError } = rules;
const REGION = 'asia-southeast2';
const DATABASE = 'default';
const MAX_BODY_BYTES = 256 * 1024;
const TEMPLATES_MS = 10 * 60 * 1000;
/** Template yang tidak dikenal dicari ulang paling sering tiap 30 detik: bisa saja baru dibuat staff. */
const TEMPLATES_RETRY_MS = 30 * 1000;
/** Saklar "Web customer" di Desktop dibaca ulang paling sering tiap menit per instance. */
const SWITCH_MS = 60 * 1000;
const MAX_TEMPLATES = 200;
const MAX_WAITING = 3;
/** Batas pesanan per booking (termasuk yang dibatalkan), sekaligus batas dokumen yang dibaca tiap `status`. */
const MAX_ORDERS = 20;
/** `wait` ditahan selama ini, lalu dijawab "tidak ada perubahan". Di bawah batas 60 detik Firebase Hosting. */
const WAIT_MS = 30 * 1000;
/** Kode gRPC sementara: DEADLINE_EXCEEDED, ABORTED (bentrok transaksi), UNAVAILABLE. */
const BUSY_CODES = [4, 10, 14];

const db = () => getFirestore(admin.app(), DATABASE);
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const isDocId = (value) => typeof value === 'string' && value !== '' && !value.includes('/');

// ----- Membaca -----

/** orgId → { at, isOn: Promise<boolean> }: settings/gallery.enabled, supaya link yang sudah terkirim ikut tertutup. */
const switchCache = new Map();

function isWebOn(orgId) {
  const cached = switchCache.get(orgId);
  if (cached && Date.now() - cached.at < SWITCH_MS) return cached.isOn;
  const read = db().doc(`organizations/${orgId}/settings/gallery`).get();
  const entry = { at: Date.now(), isOn: read.then((snap) => snap.data()?.enabled === true) };
  switchCache.set(orgId, entry);
  // Pembacaan yang gagal tidak disimpan
  entry.isOn.catch(() => {
    if (switchCache.get(orgId) === entry) switchCache.delete(orgId);
  });
  return entry.isOn;
}

const galleryRef = (token) => {
  if (!rules.isToken(token)) throw rules.closedGallery();
  return db().doc(`galleries/${token}`);
};

async function loadGallery(token) {
  return contextOf(token, (await galleryRef(token).get()).data());
}

/** Keterangan galeri yang dipakai semua aksi; melempar bila galerinya tertutup. */
async function contextOf(token, gallery) {
  if (!rules.isGalleryOpen(gallery, Date.now())) throw rules.closedGallery();
  const { orgId } = gallery;
  const bookingId = String(gallery.bookingId ?? '');
  if (!isDocId(orgId) || !isDocId(bookingId)) throw rules.closedGallery();
  if (!(await isWebOn(orgId))) throw rules.closedGallery();
  const org = db().doc(`organizations/${orgId}`);
  return {
    token,
    gallery,
    orgId,
    bookingId,
    photos: gallery.photos || {},
    bookingRef: org.collection('bookings').doc(bookingId),
    orders: org.collection('orders'),
  };
}

/** Isi booking; booking yang dihapus atau yang sudah memakai kode lain berarti galerinya tertutup. */
function bookingOf(snap, token) {
  const booking = snap.data();
  if (!booking || (booking.galleryToken && booking.galleryToken !== token)) throw rules.closedGallery();
  return booking;
}

const ordersQuery = (ctx) => ctx.orders.where('bookingId', '==', ctx.bookingId).limit(MAX_ORDERS);

/** orgId → { at, list: Promise<Map<id, template>> }, selama instance function hidup. */
const templateCache = new Map();

async function readTemplates(orgId) {
  const snap = await db().collection(`organizations/${orgId}/templates`).limit(MAX_TEMPLATES).get();
  const sorted = rules.sortTemplates(snap.docs.map((d) => ({ ...d.data(), id: d.id })).filter(rules.isPrintable));
  return new Map(sorted.map((t) => [t.id, withSmallImages(orgId, rules.templateForPhone(t.id, t))]));
}

function templatesOf(orgId, maxAge = TEMPLATES_MS) {
  const cached = templateCache.get(orgId);
  if (cached && Date.now() - cached.at < maxAge) return cached.list;
  const entry = { at: Date.now(), list: readTemplates(orgId) };
  templateCache.set(orgId, entry);
  // Pembacaan yang gagal tidak disimpan
  entry.list.catch(() => {
    if (templateCache.get(orgId) === entry) templateCache.delete(orgId);
  });
  return entry.list;
}

async function templatesFor(orgId, drafts) {
  const templates = await templatesOf(orgId);
  return drafts.every((d) => templates.has(d.templateId)) ? templates : templatesOf(orgId, TEMPLATES_RETRY_MS);
}

// ----- Jawaban untuk HP -----

function orderForPhone(id, order, photos) {
  return {
    id,
    orderNumber: order.orderNumber || '',
    status: order.status,
    paid: order.paid === true,
    note: order.note || '',
    createdAt: rules.timeMs(order.createdAt) || Date.now(), // pesanan yang baru ditulis belum punya waktu server
    sheets: rules.sheetsOf(order.printData).map((s) => rules.sheetForPhone(s, photos)),
  };
}

const sheetsReply = (sheets, rev, photos) => ({
  sheets: sheets.map((s) => rules.sheetForPhone(s, photos)),
  sheetsRev: rev || 0,
});

/** Jawaban `status`. version = sidik isinya: `wait` menjawab begitu sidiknya berbeda dari yang dipegang HP. */
function statusReply(ctx, bookingSnap, orderSnap) {
  const booking = bookingOf(bookingSnap, ctx.token);
  const canDownload = rules.canDownload(booking);
  const photos = rules.photosForPhone(ctx.gallery, booking);
  const reply = {
    mode: rules.modeOf(booking, Date.now()),
    booking: {
      customerName: booking.customerName || ctx.gallery.customerName || '',
      date: booking.date || ctx.gallery.date || null,
    },
    needsPhone: !rules.phoneOf(booking), // web hanya menanyakan nomor bila booking belum punya
    canDownload,
    driveLink: canDownload ? rules.driveLinkOf(ctx.gallery, booking) : null, // folder Drive berisi semua foto asli
    ...sheetsReply(rules.sheetsOf(booking.printData), booking.printRev, ctx.photos),
    printedSheets: Array.isArray(booking.printedSheets) ? booking.printedSheets : [],
    orders: orderSnap.docs
      .map((d) => orderForPhone(d.id, d.data(), ctx.photos))
      .sort((a, b) => b.createdAt - a.createdAt),
    photosRev: sha(JSON.stringify(photos)).slice(0, 12), // berubah hanya bila daftar foto berubah
  };
  return { ...reply, version: rules.fingerprint(reply) };
}

async function status(body) {
  const ctx = await loadGallery(body.token);
  const [snap, orderSnap] = await Promise.all([ctx.bookingRef.get(), ordersQuery(ctx).get()]);
  return statusReply(ctx, snap, orderSnap);
}

async function open(body) {
  const ctx = await loadGallery(body.token);
  const [snap, orderSnap, templates] = await Promise.all([
    ctx.bookingRef.get(),
    ordersQuery(ctx).get(),
    templatesOf(ctx.orgId),
  ]);
  const reply = statusReply(ctx, snap, orderSnap);
  const photos = rules.photosForPhone(ctx.gallery, bookingOf(snap, ctx.token));
  return { ...reply, photos, templates: [...templates.values()] };
}

/**
 * Ditahan sampai ada yang berubah dibanding `version` yang dipegang HP, jadi perubahan dari PC tampil di HP tanpa HP
 * bertanya berulang. Hasil: isi `status` terbaru, atau { version } yang sama bila tidak ada perubahan selama WAIT_MS.
 * Firestore hanya menghitung dokumen yang dibaca di awal dan yang berubah. onHangUp(stop) dipakai saat HP menutup
 * sambungannya.
 */
function wait(body, onHangUp = () => {}) {
  const { version } = body;
  return new Promise((resolve, reject) => {
    const stops = [];
    let isDone = false;
    let ctx = null;
    let bookingSnap = null;
    let orderSnap = null;

    const finish = (settle, value) => {
      if (isDone) return;
      isDone = true;
      clearTimeout(timer);
      stops.forEach((stop) => stop());
      settle(value);
    };
    const fail = (err) => finish(reject, err);
    const check = () => {
      if (isDone || !bookingSnap || !orderSnap) return;
      try {
        const reply = statusReply(ctx, bookingSnap, orderSnap);
        if (reply.version !== version) finish(resolve, reply);
      } catch (err) {
        fail(err);
      }
    };
    const timer = setTimeout(() => {
      check(); // mode juga berubah karena jam (ganti hari), tanpa dokumen yang berubah
      if (bookingSnap && orderSnap) finish(resolve, { version });
      else fail(new RequestError(503, 'busy', 'Server sedang sibuk. Coba lagi sebentar.'));
    }, WAIT_MS);
    onHangUp(() => finish(resolve, { version }));

    const listenToBooking = () => {
      stops.push(
        ctx.bookingRef.onSnapshot((snap) => {
          bookingSnap = snap;
          check();
        }, fail),
        ordersQuery(ctx).onSnapshot((snap) => {
          orderSnap = snap;
          check();
        }, fail),
      );
    };
    const handleGallery = async (snap) => {
      try {
        const next = await contextOf(body.token, snap.data());
        if (isDone) return;
        const isFirst = !ctx;
        ctx = next;
        if (isFirst) listenToBooking();
        else check();
      } catch (err) {
        fail(err);
      }
    };
    try {
      stops.push(galleryRef(body.token).onSnapshot(handleGallery, fail));
    } catch (err) {
      fail(err);
    }
  });
}

// ----- Mode studio -----

/** Pilihan di HP langsung ke bookings.printData. requestId yang sama tidak pernah diterapkan dua kali. */
async function sheets(body) {
  const ops = rules.parseOps(body.ops);
  if (body.requestId !== undefined && !rules.isRequestId(body.requestId)) throw rules.invalid();
  const opToken = `web-${body.requestId || crypto.randomBytes(12).toString('hex')}`;
  const ctx = await loadGallery(body.token);
  const templates = await templatesFor(ctx.orgId, ops.filter((op) => op.draft).map((op) => op.draft));
  return db().runTransaction(async (tx) => {
    const booking = bookingOf(await tx.get(ctx.bookingRef), ctx.token);
    const current = rules.sheetsOf(booking.printData);
    const done = Array.isArray(booking.printOps) ? booking.printOps : [];
    // Balasan sebelumnya hilang di jalan: perubahannya sudah tersimpan, walaupun booking sesudahnya dibayar
    if (done.includes(opToken)) return sheetsReply(current, booking.printRev, ctx.photos);
    rules.requireMode(booking, 'studio', Date.now());
    const next = rules.applyOps(current, ops, {
      printedSheets: Array.isArray(booking.printedSheets) ? booking.printedSheets : [],
      templates,
      photos: ctx.photos,
    });
    if (next === current) return sheetsReply(current, booking.printRev, ctx.photos);
    const printRev = (booking.printRev || 0) + 1;
    tx.update(ctx.bookingRef, {
      printData: rules.withoutTemplateData(next),
      printRev,
      printOps: [...done.slice(-(rules.MAX_PRINT_OPS - 1)), opToken],
    });
    return sheetsReply(next, printRev, ctx.photos);
  });
}

// ----- Pesanan tambahan -----

/** Pesanan baru menunggu acc. Harga tidak pernah diambil dari HP: Desktop menghitungnya dari katalog. */
async function order(body) {
  if (!rules.isRequestId(body.requestId)) throw rules.invalid();
  const drafts = rules.parseOrderSheets(body.sheets);
  const note = rules.parseNote(body.note);
  const typedPhone = rules.parsePhone(body.phone);
  const ctx = await loadGallery(body.token);
  const templates = await templatesFor(ctx.orgId, drafts);
  // Id berisi requestId (web mengenali pesanannya bila jawaban hilang) dan sidik kode galeri: requestId buatan orang lain
  // tidak bisa menunjuk pesanan booking lain
  const ref = ctx.orders.doc(`web-${sha(ctx.token).slice(0, 12)}-${body.requestId}`);
  return db().runTransaction(async (tx) => {
    const [bookingSnap, saved, existing] = await Promise.all([
      tx.get(ctx.bookingRef),
      tx.get(ref),
      tx.get(ordersQuery(ctx)),
    ]);
    const booking = bookingOf(bookingSnap, ctx.token);
    if (saved.exists) return { order: orderForPhone(ref.id, saved.data(), ctx.photos) };
    const now = Date.now();
    rules.requireMode(booking, 'order', now);
    if (existing.docs.filter((d) => d.data().status === 'waiting').length >= MAX_WAITING) {
      throw new RequestError(409, 'too_many_waiting', `Masih ada ${MAX_WAITING} pesanan yang menunggu diterima studio.`);
    }
    if (existing.size >= MAX_ORDERS) {
      throw new RequestError(409, 'too_many_orders', 'Pesanan untuk sesi ini sudah terlalu banyak. Hubungi studio, ya.');
    }
    const data = {
      orderNumber: `PSN-${now}`,
      date: rules.witaDate(now),
      managerId: booking.managerId || ctx.gallery.managerId || null,
      customerName: booking.customerName || '',
      phone: rules.phoneOf(booking) || typedPhone,
      bookingId: ctx.bookingId,
      bookingDate: booking.date || null,
      driveFolderId: booking.driveFolderId || rules.folderIdOf(booking.driveLink) || ctx.gallery.driveFolderId || null,
      source: 'web',
      status: 'waiting',
      note,
      printData: drafts.map((d) => rules.buildSheet(d, { templates, photos: ctx.photos })),
      printRev: 0,
      printOps: [],
      addOns: {},
      paid: false,
      createdAt: FieldValue.serverTimestamp(),
    };
    tx.create(ref, data);
    return { order: orderForPhone(ref.id, { ...data, createdAt: now }, ctx.photos) };
  });
}

/** Batal dari HP hanya selama belum diterima studio. Menekan dua kali tidak menjadi kesalahan. */
async function cancelOrder(body) {
  if (!rules.isId(body.orderId)) throw rules.invalid();
  const ctx = await loadGallery(body.token);
  const ref = ctx.orders.doc(body.orderId);
  return db().runTransaction(async (tx) => {
    const [bookingSnap, snap] = await Promise.all([tx.get(ctx.bookingRef), tx.get(ref)]);
    bookingOf(bookingSnap, ctx.token);
    const data = snap.data();
    if (!data || data.bookingId !== ctx.bookingId) throw new RequestError(404, 'order_missing', 'Pesanan tidak ditemukan');
    if (data.status !== 'cancelled') {
      if (data.status !== 'waiting') {
        throw new RequestError(409, 'order_accepted', 'Pesanan sudah diterima studio. Hubungi studio untuk membatalkannya.');
      }
      tx.update(ref, { status: 'cancelled', closedAt: FieldValue.serverTimestamp() });
    }
    return { order: orderForPhone(ref.id, { ...data, status: 'cancelled' }, ctx.photos) };
  });
}

// ----- HTTP -----

const ACTIONS = { open, status, sheets, order, cancelOrder };

async function handle(action, body) {
  if (!Object.hasOwn(ACTIONS, action)) throw new RequestError(404, 'not_found', 'Alamat tidak ditemukan');
  if (!rules.isPlainObject(body)) throw rules.invalid();
  return ACTIONS[action](body);
}

function readBody(req) {
  // Hanya JSON: halaman di alamat lain tidak bisa mengirimnya tanpa izin CORS
  if (!req.is('application/json')) throw rules.invalid();
  if ((req.rawBody?.length || 0) > MAX_BODY_BYTES) throw new RequestError(413, 'too_large', 'Data yang dikirim terlalu besar');
  return req.body;
}

/** Pembungkus HTTP: run(req, res) → isi jawaban; kesalahan dijawab { error: { code, message } }. */
const respond = (run) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') throw new RequestError(405, 'method', 'Metode tidak didukung');
    res.json(await run(req, res));
  } catch (err) {
    let known = err;
    if (!(err instanceof RequestError)) {
      const busy = BUSY_CODES.includes(err.code);
      functions.logger[busy ? 'warn' : 'error']('[customerGallery] Gagal', err);
      known = busy
        ? new RequestError(503, 'busy', 'Server sedang sibuk. Coba lagi sebentar.')
        : new RequestError(500, 'server', 'Server gagal memproses. Coba lagi sebentar.');
    }
    res.status(known.status).json({ error: { code: known.code, message: known.message } });
  }
};

exports.handle = handle;
exports.wait = wait;
exports.customerGallery = functions
  .region(REGION)
  // Alamatnya terbuka untuk umum: jumlah instance dibatasi supaya lonjakan tidak menghabiskan kuota Firestore
  // 1GB bukan karena memorinya, tetapi jatah CPU-nya: dengan 256MB server butuh ±10 detik untuk bangun
  .runWith({ timeoutSeconds: 30, memory: '1GB', maxInstances: 20 })
  .https.onRequest(respond((req) => handle(req.path.split('/').filter(Boolean).pop() || '', readBody(req))));

/**
 * POST /api/wait. Function sendiri karena satu instance hanya melayani satu permintaan: HP yang sedang menunggu tidak
 * boleh menghabiskan jatah customerGallery. Bila semua instance terpakai, HP kembali bertanya `status` berkala.
 */
exports.customerGalleryWait = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 60, memory: '256MB', maxInstances: 30 })
  .https.onRequest(
    respond((req, res) => {
      const body = readBody(req);
      if (!rules.isPlainObject(body)) throw rules.invalid();
      return wait(body, (stop) => res.on('close', stop));
    }),
  );
