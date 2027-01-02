// Aturan absen sidik jari: satu scan di jam tertentu berarti masuk, pulang, sudah tercatat, atau ditolak. Fungsi murni tanpa
// Firestore (dipakai attendanceDevice.js, diuji scripts/rules-test/device.test.mjs).
// Catatan kerja: koleksi attendance, jam "HH:mm", end '' = masih jaga (Snapme_Desktop/src/utils/attendance.js).

/** Scan ulang secepat ini setelah absen terakhir dianggap jari tertempel dua kali, bukan pulang/masuk lagi. */
const REPEAT_MIN = 5;
/** Masuk yang dipilih owner di Manager paling lama sekian menit setelah scan offline dianggap kedatangan yang sama. */
const SAME_ARRIVAL_MIN = 30;

const minutesOf = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
};

/**
 * records: catatan kerja staff itu di tanggal scan, tanpa yang dihapus. time: jam scan "HH:mm".
 * finger: label jari, 'in' (hanya masuk), 'out' (hanya pulang), atau null (belum dilabeli: masuk/pulang bergantian).
 * Hasil: { result: 'in' | 'out' | 'duplicate' | 'not_in', action: 'create' | 'update' | null, record, fields, kind?, time }
 * - duplicate membawa kind ('in' | 'out') dan jam yang sudah tercatat.
 * later: absen lain staff itu di tanggal yang sama yang menyusul di kiriman alat yang sama, [{ time, finger }].
 * - not_in: jari pulang dipakai padahal belum absen masuk.
 */
function decideScan(records, time, finger = null, later = []) {
  const now = minutesOf(time);
  const sorted = [...records].sort((a, b) => minutesOf(a.start) - minutesOf(b.start));
  const current = sorted.filter((r) => minutesOf(r.start) <= now).pop();
  const next = sorted.find((r) => minutesOf(r.start) > now);

  if (finger === 'out' && !current) return { result: 'not_in', action: null, time };
  if (finger === 'in' && current && !current.end) {
    return { result: 'duplicate', kind: 'in', action: null, time: current.start };
  }
  if (current && finger !== 'in') {
    const sinceStart = now - minutesOf(current.start);
    // Jam pulang dari smart stop hanya perkiraan, jadi scan staff sendiri yang dipakai
    if (!current.end || current.autoEnded) {
      if (!finger && sinceStart < REPEAT_MIN) {
        return { result: 'duplicate', kind: 'in', action: null, time: current.start };
      }
      const fields = current.autoEnded ? { end: time, autoEnded: false } : { end: time };
      return { result: 'out', action: 'update', record: current, fields, time };
    }
    if (finger === 'out' || now - minutesOf(current.end) < REPEAT_MIN) {
      return { result: 'duplicate', kind: 'out', action: null, time: current.end };
    }
  }
  // Scan saat offline, lalu owner juga memilih staff itu di Manager: majukan jamnya, jangan dobel
  // Owner memilih justru karena alat bermasalah, jadi jaraknya bisa berjam-jam. Kecuali staff sudah absen pulang dulu di
  // antaranya: itu dua jaga yang berbeda.
  const wentHome = ({ time: t, finger: f }) =>
    f !== 'in' && minutesOf(t) < minutesOf(next.start) && minutesOf(t) - now >= (f === 'out' ? 0 : REPEAT_MIN);
  const isPicked = next?.source === 'manager' && !next.end && !later.some(wentHome);
  if (next && (isPicked || minutesOf(next.start) - now <= SAME_ARRIVAL_MIN)) {
    return { result: 'in', action: 'update', record: next, fields: { start: time }, time };
  }
  return { result: 'in', action: 'create', fields: { start: time, end: '' }, time };
}

module.exports = { decideScan, minutesOf, REPEAT_MIN, SAME_ARRIVAL_MIN };
