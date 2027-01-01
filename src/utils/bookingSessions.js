// Jumlah sesi & jumlah orang booking (Snapme_Desktop/docs/RENCANA_BOOKING_WEB.md §3): fungsi murni.

/** Bilangan bulat ≥ 1 dari isian; kosong / tidak sah → null. */
export function positiveInt(value) {
  const number = Math.round(Number(value));
  return number >= 1 && Number.isFinite(number) ? number : null;
}

/** Jumlah sesi booking; booking lama tanpa field sessions = 1. */
export const sessionsOf = (booking) => positiveInt(booking?.sessions) ?? 1;

/** Keterangan tambahan booking: ["2 sesi", "4 orang"]; satu sesi dan jumlah orang kosong tidak disebut. */
export function sessionPeopleTexts(booking) {
  const sessions = sessionsOf(booking);
  const people = positiveInt(booking?.people);
  return [...(sessions > 1 ? [`${sessions} sesi`] : []), ...(people ? [`${people} orang`] : [])];
}

/**
 * Durasi setelah jumlah sesi diubah = durasi paket × sesi. Kembali ke sesi & paket semula = durasi tersimpan, karena
 * admin bisa sudah memanjangkannya. Paket yang sudah tidak ada di katalog dihitung dari durasi booking per sesi.
 */
export function sessionDuration(original, { sessions, package: packageName, pkg }) {
  const before = sessionsOf(original);
  if (sessions === before && packageName === original.package) return original.duration;
  const perSession = pkg ? Number(pkg.duration) || 30 : original.duration / before;
  return Math.round(perSession * sessions);
}

/**
 * Field packagePrice (harga SATU sesi) saat paket booking diganti, supaya harga paket lama tidak tertinggal.
 * Booking yang memang tidak menyimpan packagePrice tidak ditambahi.
 */
export const packagePriceFields = (booking, pkg) =>
  booking.packagePrice == null || !pkg ? {} : { packagePrice: Number(pkg.price) || 0 };
