// Firmware mesin absensi yang dibagikan attendanceDevice. Isinya disalin ke functions/firmware oleh
// perintah `release` di Snapme_IoT_Absensi_Fingerprint, lalu ikut ter-deploy bersama function.
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'firmware');

/** Rilis terbaru { version, size, sha256, file }, null bila belum ada yang diterbitkan. */
function loadRelease(dir = DIR) {
  const info = path.join(dir, 'attendance.json');
  if (!fs.existsSync(info)) return null;
  return { ...JSON.parse(fs.readFileSync(info, 'utf8')), file: path.join(dir, 'attendance.bin') };
}

const numbers = (version) => String(version).split('.').map((part) => Number(part) || 0);

/** '1.10.0' lebih baru dari '1.9.3'. */
function isNewer(version, than) {
  const [a, b] = [numbers(version), numbers(than)];
  const at = [0, 1, 2].find((i) => (a[i] || 0) !== (b[i] || 0));
  return at !== undefined && (a[at] || 0) > (b[at] || 0);
}

const firmware = {
  release: loadRelease(),
  isNewer,
  /** Rilis terbaru bila lebih baru dari versi alat, selain itu null. */
  newerThan(version) {
    return firmware.release && isNewer(firmware.release.version, version) ? firmware.release : null;
  },
};

module.exports = firmware;
