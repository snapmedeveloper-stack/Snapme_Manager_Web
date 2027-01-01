// Penjaga kuota Firestore untuk aksi publik customerBooking. Semuanya di memori instance, jadi menolak permintaan tidak
// memakan bacaan. `accept` dari Desktop tidak melewati penjaga ini.
//
// Yang tidak bisa dijamin: hitungannya per instance dan mulai dari nol saat instance baru bangun, jadi batas seluruh
// server kira-kira maxInstances × angka di bawah. Batas per alamat hanya menahan yang alamatnya jujur (lihat clientKey).
const functions = require('firebase-functions');
const { witaDate } = require('./customerGalleryRules');
const { MINUTE_MS, fail } = require('./customerBookingRules');

/** Jatah baca satu instance per hari WITA. Kuota gratis 50.000 per hari juga dipakai Desktop dan Manager. */
const READS_PER_DAY = 8000;

let minute = { at: 0, counts: new Map() };
let day = { date: '', reads: 0, isLogged: false };

/** Batas permintaan per alamat per menit. Alamat yang tidak terbaca berbagi satu hitungan. */
function requireRate(action, client, limit) {
  const at = Math.floor(Date.now() / MINUTE_MS);
  if (minute.at !== at) minute = { at, counts: new Map() };
  const key = `${action}:${client}`;
  const count = (minute.counts.get(key) || 0) + 1;
  minute.counts.set(key, count);
  if (count > limit) throw fail(429, 'too_many', 'Terlalu banyak permintaan. Tunggu sebentar lalu coba lagi, ya.');
}

function today() {
  const date = witaDate(Date.now());
  if (day.date !== date) day = { date, reads: 0, isLogged: false };
  return day;
}

/** Dipanggil sebelum membaca Firestore. Jatah habis = web berhenti dulu supaya aplikasi studio tetap jalan. */
function requireBudget() {
  const spent = today();
  if (spent.reads < READS_PER_DAY) return;
  if (!spent.isLogged) {
    spent.isLogged = true;
    functions.logger.error(`[customerBooking] Jatah baca hari ini habis (${spent.reads}) di instance ini`);
  }
  throw fail(503, 'busy', 'Server sedang sibuk. Coba lagi nanti, atau chat admin di WhatsApp, ya.');
}

const readsOf = (result) => (Array.isArray(result) ? result.length : Math.max(1, result.docs?.length ?? 1));

/** Catat bacaan (dokumen, query, atau getAll) ke jatah, lalu teruskan hasilnya. Query kosong tetap dihitung satu. */
async function counted(reading) {
  const result = await reading;
  today().reads += readsOf(result);
  return result;
}

module.exports = { READS_PER_DAY, counted, requireBudget, requireRate };
