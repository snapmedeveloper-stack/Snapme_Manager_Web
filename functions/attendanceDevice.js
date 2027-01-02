// Mesin absensi sidik jari (Snapme_IoT_Absensi_Fingerprint, ESP32). Alat tidak memegang akun Google atau kredensial
// Firestore: semua lewat function ini dengan kunci acak milik alat (yang disimpan di sini hanya hash-nya).
//
// Data:
// - iotPairings/{shortId}: ID tetap 6 angka milik satu alat { deviceId, keyHash, orgId, seenAt }. Dibuat sekali saat
//     alat pertama kali online, terikat ke kunci alat supaya tidak bisa dipakai alat lain. Hanya function.
// - organizations/{orgId}/attendanceDevices/{deviceId}: alat yang sudah terhubung ke satu cabang.
//     shortId: ID tetap yang tampil di layar alat, fingers: { [slot sensor]: { staffId, staffName, kind, finger, registeredAt } }, fingersRev: naik setiap fingers berubah,
//     kind: label jari 'in' (absen masuk) | 'out' (absen pulang); kosong = masuk/pulang bergantian,
//     finger: jari yang dipilih di Snapme Manager ('r_index', 'l_thumb', …; hanya tampilan, maks. 2 masuk + 2 pulang per staff),
//     command: perintah registrasi dari Snapme Manager { id, staffId, staffName, kind, finger, status, message, slot, requestedAt }
//     status: pending → place → lift → again → done | failed | cancelled
//     firmware: versi di alat, updateVersion: versi lebih baru yang bisa dipasang (null = sudah terbaru),
//     update: pembaruan terakhir { status: downloading → done | failed, version, message }. Versi baru ditawarkan
//     otomatis; yang gagal baru ditawarkan lagi setelah update dikosongkan dari Snapme Manager ("Coba lagi")
// - organizations/{orgId}/attendanceScans/{deviceId}_{eventId}: satu dokumen per scan. Id-nya membuat kiriman ulang
//     setelah offline tidak tercatat dua kali; Snapme Desktop di PC server WhatsApp menampilkannya sebagai popup.
const crypto = require('crypto');
const fs = require('fs');
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { decideScan } = require('./scanRules');
const deviceFirmware = require('./deviceFirmware');

const REGION = 'asia-southeast2';
const DATABASE = 'default';
const WITA_MS = 8 * 3600 * 1000;
const PAIRING_SEEN_MS = 10 * 60 * 1000;
const COMMAND_MS = 3 * 60 * 1000;
const LAST_SEEN_EVERY_MS = 2 * 60 * 1000;
const LATE_MS = 2 * 60 * 1000;
const CLOCK_AHEAD_MS = 5 * 60 * 1000;
const SCAN_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const MAX_EVENTS = 20;
const MAX_ON_DUTY = 20;
const ALREADY_EXISTS = 6; // kode gRPC
const ENROLL_STEPS = ['place', 'lift', 'again', 'done', 'failed'];
/** Nama jari dari Snapme Manager (src/components/tim/fingerprintData.js FINGER_NAMES). */
const FINGER_NAME = /^[lr]_(thumb|index|middle|ring|little)$/;

const db = () => getFirestore(admin.app(), DATABASE);
const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');
const fingerKind = (value) => (value === 'in' || value === 'out' ? value : null);
const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const deviceRef = (orgId, deviceId) => db().doc(`organizations/${orgId}/attendanceDevices/${deviceId}`);

/** Kesalahan yang jawabannya dikirim ke pemanggil: code dibaca alat, pesannya dibaca manusia. */
class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Epoch ms → { date: 'YYYY-MM-DD', time: 'HH:mm' } jam WITA. */
function witaParts(ms) {
  const iso = new Date(ms + WITA_MS).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

async function loadDevice(tx, { orgId, deviceId, key }) {
  if (!isId(orgId)) throw new RequestError(400, 'invalid', 'orgId tidak valid');
  const ref = deviceRef(orgId, deviceId);
  const snap = await (tx ? tx.get(ref) : ref.get());
  // Alat dihapus di Manager, atau sudah dihubungkan ulang dengan kunci lain: alat harus dihubungkan lagi
  if (!snap.exists || snap.data().keyHash !== hashKey(key)) {
    throw new RequestError(403, 'unpaired', 'Alat belum terhubung ke Snapme Manager');
  }
  return { ref, data: snap.data() };
}

// ----- Alat: belum terhubung -----

/** ID tetap untuk alat baru. create() gagal kalau ID-nya sudah dipakai, jadi dua alat tidak bisa mendapat ID yang sama. */
async function createShortId(deviceId, keyHash, orgId = null) {
  for (;;) {
    const ref = db().doc(`iotPairings/${String(crypto.randomInt(1000000)).padStart(6, '0')}`);
    try {
      await ref.create({ deviceId, keyHash, orgId, seenAt: FieldValue.serverTimestamp() });
      return ref.id;
    } catch (err) {
      if (err.code !== ALREADY_EXISTS) throw err;
    }
  }
}

/** Dipanggil berulang selama alat belum terhubung: ID tetapnya, dan organisasinya begitu dihubungkan di Manager. */
async function hello({ deviceId, key }) {
  const keyHash = hashKey(key);
  const own = db().collection('iotPairings').where('deviceId', '==', deviceId).where('keyHash', '==', keyHash);
  const [pairing] = (await own.limit(1).get()).docs;
  if (!pairing) return { shortId: await createShortId(deviceId, keyHash) };
  const { orgId, seenAt } = pairing.data();
  if (orgId) {
    const device = (await deviceRef(orgId, deviceId).get()).data();
    if (device?.keyHash === keyHash) return { shortId: pairing.id, orgId };
  }
  if (orgId || Date.now() - seenAt.toMillis() > LAST_SEEN_EVERY_MS) {
    await pairing.ref.update({ orgId: null, seenAt: FieldValue.serverTimestamp() });
  }
  return { shortId: pairing.id };
}

// ----- Alat: sudah terhubung -----

/** Staff cabang yang sedang jaga hari ini untuk layar alat. Hanya catatan yang masih terbuka yang dibaca. */
async function onDutyNow(orgId, managerId) {
  const open = await db()
    .collection(`organizations/${orgId}/attendance`)
    .where('date', '==', witaParts(Date.now()).date)
    .where('managerId', '==', managerId)
    .where('end', '==', '')
    .get();
  return open.docs
    .map((d) => d.data())
    .filter((r) => !r.deletedAt)
    .sort((a, b) => a.start.localeCompare(b.start))
    .slice(0, MAX_ON_DUTY)
    .map((r) => ({ name: r.staffName, start: r.start }));
}

/** Dipanggil berkala: jam server, daftar sidik jari bila berubah, dan perintah registrasi yang menunggu. */
async function sync(body) {
  const { ref, data } = await loadDevice(null, body);
  const now = Date.now();
  const firmware = String(body.firmware || '').slice(0, 20);
  // Firmware sebelum 1.2.0 belum bisa memperbarui dirinya, jadi tidak ditawari
  const release = body.ota === true ? deviceFirmware.newerThan(firmware) : null;
  const updateVersion = release?.version || null;
  const changes = {};
  if (
    now - (data.lastSeen ? data.lastSeen.toMillis() : 0) > LAST_SEEN_EVERY_MS ||
    data.firmware !== firmware ||
    (data.updateVersion || null) !== updateVersion
  ) {
    Object.assign(changes, { lastSeen: FieldValue.serverTimestamp(), firmware, updateVersion });
  }
  if (data.update?.status === 'downloading' && body.ota === true && !release) changes['update.status'] = 'done';
  if (Object.keys(changes).length > 0) await ref.update(changes);
  // Alat yang dihubungkan sebelum ada ID tetap mendapat ID-nya di sini
  if (!data.shortId) {
    data.shortId = await createShortId(body.deviceId, data.keyHash, body.orgId);
    await ref.update({ shortId: data.shortId });
  }
  const reply = { name: data.name, shortId: data.shortId, rev: data.fingersRev || 0 };
  if (body.rev !== reply.rev) {
    reply.fingers = Object.entries(data.fingers || {}).map(([slot, f]) => ({
      slot: Number(slot),
      staffId: f.staffId,
      name: f.staffName,
      kind: fingerKind(f.kind),
    }));
  }
  if (body.onDuty) reply.onDuty = await onDutyNow(body.orgId, data.managerId);
  const command = data.command;
  if (command && command.status === 'pending' && now - command.requestedAt.toMillis() < COMMAND_MS) {
    reply.command = { id: command.id, staffId: command.staffId, name: command.staffName, kind: fingerKind(command.kind) };
  }
  // Yang pernah gagal tidak ditawarkan lagi, supaya alat tidak terus-menerus mengunduh dan restart
  const refused = data.update?.status === 'failed' && data.update.version === updateVersion;
  if (release && !refused) reply.update = { version: release.version, size: release.size, sha256: release.sha256 };
  return reply;
}

/** Kemajuan pembaruan firmware dari alat. Berhasilnya diketahui dari versi yang dikirim saat sync. */
async function update(body) {
  if (!['downloading', 'failed'].includes(body.step)) throw new RequestError(400, 'invalid', 'Langkah tidak valid');
  const { ref, data } = await loadDevice(null, body);
  if (!data.updateVersion) return {}; // laporan terlambat, alat sudah memakai versi terbaru
  // Yang gagal adalah versi yang tadi diunduh, walaupun sementara itu sudah ada rilis yang lebih baru
  const version = data.update?.status === 'downloading' && body.step === 'failed' ? data.update.version : data.updateVersion;
  await ref.update({ update: { status: body.step, version, message: String(body.message || '').slice(0, 120) } });
  return {};
}

/** Isi firmware terbaru. */
async function firmware(body) {
  await loadDevice(null, body);
  if (!deviceFirmware.release) throw new RequestError(404, 'not_found', 'Belum ada firmware yang diterbitkan');
  return fs.promises.readFile(deviceFirmware.release.file);
}

/** Kemajuan registrasi dari alat. Boleh dikirim ulang: 'done' yang sama tidak mengubah apa pun. */
async function enroll(body) {
  const { commandId, step, slot } = body;
  if (!isId(commandId) || !ENROLL_STEPS.includes(step)) throw new RequestError(400, 'invalid', 'Langkah tidak valid');
  if (step === 'done' && !(Number.isInteger(slot) && slot > 0 && slot < 1000)) {
    throw new RequestError(400, 'invalid', 'Nomor sidik jari tidak valid');
  }
  return db().runTransaction(async (tx) => {
    const { ref, data } = await loadDevice(tx, body);
    const command = data.command;
    if (!command || command.id !== commandId) return { cancelled: true };
    if (command.status === step && ['done', 'failed'].includes(step)) return { rev: data.fingersRev || 0 };
    if (['done', 'failed', 'cancelled'].includes(command.status)) return { cancelled: true };

    const update = { 'command.status': step, 'command.message': String(body.message || '').slice(0, 120) };
    if (step !== 'done') {
      tx.update(ref, update);
      return {};
    }
    const rev = (data.fingersRev || 0) + 1;
    tx.update(ref, {
      ...update,
      'command.slot': slot,
      fingersRev: rev,
      [`fingers.${slot}`]: {
        staffId: command.staffId,
        staffName: command.staffName,
        kind: fingerKind(command.kind),
        ...(FINGER_NAME.test(command.finger || '') && { finger: command.finger }),
        registeredAt: FieldValue.serverTimestamp(),
      },
    });
    return { rev };
  });
}

/** Scan staff itu di tanggal yang sama yang menyusul di kiriman yang sama: [{ time, finger }]. */
const laterScans = (following, staffId, date) =>
  following
    .filter((e) => e?.staffId === staffId && Number.isFinite(Number(e.at)))
    .map((e) => ({ ...witaParts(Number(e.at) * 1000), finger: fingerKind(e.kind) }))
    .filter((e) => e.date === date);

/**
 * Satu scan dalam satu transaksi: dokumen scan + catatan kerja tersimpan bersama atau tidak sama sekali.
 * following: scan berikutnya di kiriman yang sama (antrean saat alat offline).
 */
async function recordScan(body, event, following = []) {
  if (!event || !isId(event.id) || !isId(event.staffId)) return { id: String(event?.id || ''), result: 'invalid' };
  const org = `organizations/${body.orgId}`;
  return db().runTransaction(async (tx) => {
    const { data: device } = await loadDevice(tx, body);
    const scanRef = db().doc(`${org}/attendanceScans/${body.deviceId}_${event.id}`);
    const saved = (await tx.get(scanRef)).data();
    const reply = (scan) => ({
      id: event.id,
      result: scan.result,
      kind: scan.kind || null,
      name: scan.staffName,
      time: scan.time,
    });
    if (saved) return reply(saved);

    const staff = (await tx.get(db().doc(`${org}/staff/${event.staffId}`))).data();
    const now = Date.now();
    const at = Number(event.at) * 1000;
    const clockOk = at > now - SCAN_MAX_AGE_MS && at < now + CLOCK_AHEAD_MS;
    const { date, time } = clockOk ? witaParts(at) : { date: null, time: null };
    const scan = {
      deviceId: body.deviceId,
      deviceName: device.name,
      managerId: device.managerId,
      staffId: event.staffId,
      staffName: staff?.name || '',
      date,
      time,
      occurredAt: clockOk ? Timestamp.fromMillis(at) : null,
      late: !clockOk || now - at > LATE_MS,
      createdAt: FieldValue.serverTimestamp(),
    };

    if (!staff || staff.managerId !== device.managerId || staff.active === false) scan.result = 'inactive';
    else if (!clockOk) scan.result = 'no_time';
    else {
      const attendance = db().collection(`${org}/attendance`);
      const found = await tx.get(attendance.where('date', '==', date).where('staffId', '==', event.staffId));
      const records = found.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((r) => !r.deletedAt && r.managerId === device.managerId);
      const decision = decideScan(records, time, fingerKind(event.kind), laterScans(following, event.staffId, date));
      const trail = { machineId: body.deviceId, machineName: device.name };
      scan.result = decision.result;
      scan.time = decision.time;
      if (decision.kind) scan.kind = decision.kind;
      if (decision.action === 'create') {
        const ref = attendance.doc();
        scan.attendanceId = ref.id;
        tx.set(ref, {
          staffId: event.staffId,
          staffName: staff.name,
          managerId: device.managerId,
          date,
          ...decision.fields,
          source: 'fingerprint',
          deletedAt: null,
          createdAt: FieldValue.serverTimestamp(),
          createdOn: trail,
        });
      } else if (decision.action === 'update') {
        scan.attendanceId = decision.record.id;
        tx.update(attendance.doc(decision.record.id), {
          ...decision.fields,
          updatedAt: FieldValue.serverTimestamp(),
          updatedOn: trail,
        });
      }
      // Popup Desktop menampilkan lama jaga saat pulang
      if (decision.result === 'out') scan.start = decision.record.start;
    }
    tx.set(scanRef, scan);
    return reply(scan);
  });
}

async function scan(body) {
  await loadDevice(null, body);
  const events = Array.isArray(body.events) ? body.events.slice(0, MAX_EVENTS) : [];
  const results = [];
  // Berurutan: scan pulang harus melihat catatan dari scan masuk sebelumnya
  for (const [i, event] of events.entries()) results.push(await recordScan(body, event, events.slice(i + 1)));
  return { results };
}

// ----- Snapme Manager -----

/** Owner memasukkan kode yang tampil di layar alat: alat terhubung ke satu cabang. */
async function pair(body, idToken) {
  let user;
  try {
    user = await admin.auth().verifyIdToken(idToken);
  } catch {
    throw new RequestError(401, 'login', 'Silakan login ulang');
  }
  const { orgId, managerId, shortId } = body;
  const name = String(body.name || '').trim().slice(0, 40) || 'Mesin absensi';
  if (!isId(orgId) || !isId(managerId)) throw new RequestError(400, 'invalid', 'Cabang tidak valid');
  // Owner utama atau akses Manager tambahan, sama dengan ownsOrg di firestore.rules
  const org = (await db().doc(`organizations/${orgId}`).get()).data();
  const listed = user.email_verified && (org?.ownerEmails || []).includes(String(user.email).toLowerCase());
  if (!org || (org.ownerId !== user.uid && !listed)) {
    throw new RequestError(403, 'forbidden', 'Alat hanya bisa dihubungkan oleh owner studio ini');
  }

  const pairing = /^\d{6}$/.test(shortId || '') ? await db().doc(`iotPairings/${shortId}`).get() : null;
  if (!pairing?.exists) throw new RequestError(404, 'not_found', 'ID alat tidak ditemukan. Cek lagi ID di layar alat.');
  const { deviceId, keyHash, orgId: pairedOrg, seenAt } = pairing.data();
  if (pairedOrg && (await deviceRef(pairedOrg, deviceId).get()).data()?.keyHash === keyHash) {
    throw new RequestError(409, 'paired', 'Alat ini sudah terhubung ke sebuah cabang. Lepaskan dulu dari cabang itu.');
  }
  // ID-nya tetap, jadi alat yang sedang mati tidak boleh dihubungkan oleh orang yang hanya hafal ID-nya
  if (pairedOrg || Date.now() - seenAt.toMillis() > PAIRING_SEEN_MS) {
    throw new RequestError(409, 'offline', 'Alat belum online. Nyalakan dan sambungkan ke WiFi, lalu coba lagi.');
  }
  const ref = deviceRef(orgId, deviceId);
  const existing = (await ref.get()).data();
  // Alat yang sama di cabang yang sama dihubungkan ulang: sidik jari di sensornya masih berlaku
  const keep = existing?.managerId === managerId;
  const batch = db().batch();
  batch.set(ref, {
    name,
    shortId,
    managerId,
    keyHash,
    fingers: keep ? existing.fingers || {} : {},
    fingersRev: (existing?.fingersRev || 0) + 1,
    command: null,
    lastSeen: null,
    pairedAt: FieldValue.serverTimestamp(),
    pairedBy: user.email || user.uid,
  });
  batch.update(pairing.ref, { orgId });
  await batch.commit();
  return { deviceId };
}

const DEVICE_ACTIONS = { hello, sync, enroll, scan, update, firmware };

async function handle(body, idToken) {
  if (body.action === 'pair') return pair(body, idToken);
  const action = Object.hasOwn(DEVICE_ACTIONS, body.action) ? DEVICE_ACTIONS[body.action] : null;
  if (!action || !/^[a-f0-9]{12}$/.test(body.deviceId || '') || !/^[a-f0-9]{32}$/.test(body.key || '')) {
    throw new RequestError(400, 'invalid', 'Permintaan tidak valid');
  }
  const reply = await action(body);
  return Buffer.isBuffer(reply) ? reply : { ...reply, now: Math.floor(Date.now() / 1000) };
}

exports.handle = handle;
exports.attendanceDevice = functions.region(REGION).https.onRequest(async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  try {
    const reply = await handle(req.body || {}, (req.get('Authorization') || '').replace(/^Bearer /, ''));
    if (Buffer.isBuffer(reply)) {
      res.set('Content-Type', 'application/octet-stream');
      res.send(reply);
      return;
    }
    res.json(reply);
  } catch (err) {
    if (err instanceof RequestError) {
      res.status(err.status).json({ code: err.code, error: err.message });
      return;
    }
    functions.logger.error('[attendanceDevice] Gagal', err);
    res.status(500).json({ code: 'server', error: 'Server gagal memproses' });
  }
});
