/** Studio memakai WITA (UTC+8, tanpa musim panas), sama dengan mesin absensi (functions/attendanceDevice.js). */
const WITA_OFFSET_MIN = 8 * 60;

/**
 * Jam dinding studio saat ini sebagai Date lokal, untuk dipakai bersama currentTime / getLocalDateString. HP owner bisa
 * memakai zona waktu lain; absen yang dipilih di Manager harus sejajar dengan absen di mesin.
 */
export function studioNow(now = new Date()) {
  const wita = new Date(now.getTime() + WITA_OFFSET_MIN * 60000);
  return new Date(
    wita.getUTCFullYear(),
    wita.getUTCMonth(),
    wita.getUTCDate(),
    wita.getUTCHours(),
    wita.getUTCMinutes(),
    wita.getUTCSeconds(),
  );
}
