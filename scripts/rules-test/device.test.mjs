// Uji Cloud Function mesin absensi (functions/attendanceDevice.js + scanRules.js) terhadap Auth & Firestore Emulator
// (bagian dari npm test): hubungkan alat, registrasi sidik jari, absen online & offline, kiriman ulang.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(new URL('../../functions/index.js', import.meta.url));
const admin = require('firebase-admin');
admin.initializeApp({ projectId: 'demo-snapme' });
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { handle, attendanceDevice } = require('./attendanceDevice.js');
const { decideScan } = require('./scanRules.js');
const deviceFirmware = require('./deviceFirmware.js');

const db = getFirestore(admin.app(), 'default');
const ORG = 'orgAlat';
const WITA = 8 * 3600000;
const DAY = 86400000;
const device = { deviceId: 'a1b2c3d4e5f6', key: '0123456789abcdef0123456789abcdef' };

let pass = 0;
const fails = [];
async function t(name, fn) {
  try {
    await fn();
    pass += 1;
  } catch (e) {
    fails.push(`${name} — ${e.message.split('\n')[0]}`);
  }
}

// ----- Aturan scan (tanpa Firestore) -----
const rec = (start, end = '', more = {}) => ({ id: start, start, end, ...more });
const decide = (records, time, finger) => {
  const d = decideScan(records, time, finger);
  return [d.result, d.action, d.record?.id, d.fields];
};
await t('belum ada catatan = masuk', () =>
  assert.deepEqual(decide([], '08:55'), ['in', 'create', undefined, { start: '08:55', end: '' }]));
await t('sedang jaga = pulang', () =>
  assert.deepEqual(decide([rec('08:55')], '17:00'), ['out', 'update', '08:55', { end: '17:00' }]));
await t('tempel dua kali setelah masuk = sudah tercatat', () =>
  assert.deepEqual(decide([rec('08:55')], '08:58').slice(0, 2), ['duplicate', null]));
await t('tempel dua kali setelah pulang = sudah tercatat', () =>
  assert.deepEqual(decide([rec('08:55', '17:00')], '17:02').slice(0, 2), ['duplicate', null]));
await t('kembali setelah istirahat = masuk baru', () =>
  assert.deepEqual(decide([rec('08:55', '12:00')], '13:00'), ['in', 'create', undefined, { start: '13:00', end: '' }]));
await t('smart stop lalu scan pulang = jam pulang dikoreksi', () =>
  assert.deepEqual(decide([rec('08:55', '21:01', { autoEnded: true })], '21:20'), [
    'out', 'update', '08:55', { end: '21:20', autoEnded: false },
  ]));
await t('scan offline sebelum dipilih jaga di Manager = jam masuk dimajukan', () =>
  assert.deepEqual(decide([rec('09:00')], '08:55'), ['in', 'update', '09:00', { start: '08:55' }]));
await t('alat offline: dipilih di Manager berjam-jam setelah scan masuk = satu catatan', () => {
  const picked = (start, end = '') => rec(start, end, { source: 'manager' });
  const inAt = (records, later) => {
    const d = decideScan(records, '08:30', 'in', later);
    return [d.result, d.action, d.fields];
  };
  const merged = ['in', 'update', { start: '08:30' }];
  const separate = ['in', 'create', { start: '08:30', end: '' }];
  assert.deepEqual(inAt([picked('09:15')]), merged);
  assert.deepEqual(inAt([picked('13:00')], [{ time: '08:31', finger: 'in' }, { time: '17:00', finger: 'out' }]), merged);
  // Pulang dulu di antaranya, sudah ditutup owner, atau bukan pilihan owner: jaga yang berbeda
  assert.deepEqual(inAt([picked('13:00')], [{ time: '12:00', finger: 'out' }]), separate);
  assert.deepEqual(inAt([picked('13:00', '17:00')]), separate);
  assert.deepEqual(inAt([rec('13:00', '', { source: 'fingerprint' })]), separate);
});
await t('jam pulang otomatis yang dikoreksi owner tidak ditimpa scan pulang', () =>
  assert.deepEqual(decide([rec('08:55', '20:00', { autoEnded: false })], '21:20', 'out').slice(0, 2), ['duplicate', null]));
await t('jaga sore tidak dimajukan oleh scan pagi', () =>
  assert.deepEqual(decide([rec('13:00')], '08:55').slice(0, 2), ['in', 'create']));

await t('jari masuk: masuk, lalu dipakai lagi kapan pun = sudah masuk', () => {
  assert.deepEqual(decide([], '08:55', 'in').slice(0, 2), ['in', 'create']);
  for (const time of ['08:56', '17:00']) {
    const d = decideScan([rec('08:55')], time, 'in');
    assert.deepEqual([d.result, d.kind, d.action, d.time], ['duplicate', 'in', null, '08:55']);
  }
});
await t('jari pulang: pulang, juga beberapa menit setelah masuk', () => {
  assert.deepEqual(decide([rec('08:55')], '17:00', 'out'), ['out', 'update', '08:55', { end: '17:00' }]);
  assert.deepEqual(decide([rec('08:55')], '08:57', 'out').slice(0, 2), ['out', 'update']);
});
await t('jari pulang sebelum masuk = ditolak', () => {
  assert.deepEqual(decide([], '17:00', 'out').slice(0, 2), ['not_in', null]);
  assert.deepEqual(decide([rec('13:00')], '12:50', 'out').slice(0, 2), ['not_in', null]);
});
await t('jari pulang dua kali = sudah pulang', () => {
  const d = decideScan([rec('08:55', '17:00')], '18:30', 'out');
  assert.deepEqual([d.result, d.kind, d.action, d.time], ['duplicate', 'out', null, '17:00']);
});
await t('jari masuk setelah pulang = masuk baru; jari pulang mengoreksi smart stop', () => {
  assert.deepEqual(decide([rec('08:55', '12:00')], '12:01', 'in').slice(0, 2), ['in', 'create']);
  assert.deepEqual(decide([rec('08:55', '21:01', { autoEnded: true })], '21:20', 'out'), [
    'out', 'update', '08:55', { end: '21:20', autoEnded: false },
  ]);
});

// ----- Function -----
const auth = admin.auth();
const tokenOf = async (uid) => {
  const custom = await auth.createCustomToken(uid);
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const res = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=x`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: custom, returnSecureToken: true }),
  });
  return (await res.json()).idToken;
};
await auth.createUser({ uid: 'ownerAlat', email: 'owneralat@x.com', emailVerified: true });
await auth.createUser({ uid: 'bukanOwner', email: 'bukan@x.com', emailVerified: true });
const ownerToken = await tokenOf('ownerAlat');
const otherToken = await tokenOf('bukanOwner');
const org = db.doc(`organizations/${ORG}`);
await org.set({ ownerId: 'ownerAlat', name: 'Uji alat' });
await org.collection('staff').doc('s1').set({ name: 'Ani', managerId: 'm1', active: true });
await org.collection('staff').doc('s2').set({ name: 'Budi', managerId: 'm1', active: false });
await org.collection('staff').doc('s3').set({ name: 'Cici', managerId: 'm2', active: true });

const call = (action, body = {}) => handle({ ...device, orgId: ORG, action, ...body });
const deviceDoc = async () => (await org.collection('attendanceDevices').doc(device.deviceId).get()).data();
const records = async (date) =>
  (await org.collection('attendance').where('date', '==', date).get()).docs.map((d) => d.data())
    .sort((a, b) => a.start.localeCompare(b.start));
const rejects = (promise, code) => assert.rejects(promise, (e) => e.code === code);
/** Epoch detik untuk jam WITA di tanggal `daysAgo` hari lalu. */
const dayOf = (daysAgo) => new Date(Date.now() + WITA - daysAgo * DAY).toISOString().slice(0, 10);
const at = (daysAgo, time) => Date.parse(`${dayOf(daysAgo)}T${time}:00+08:00`) / 1000;

let shortId;
const pairingOf = (id) => db.doc(`iotPairings/${id}`);
const longAgo = () => Timestamp.fromMillis(Date.now() - DAY);
await t('alat baru mendapat ID, ID sama saat ditanya lagi', async () => {
  ({ shortId } = await call('hello'));
  assert.match(shortId, /^\d{6}$/);
  assert.equal((await call('hello')).shortId, shortId);
});
await t('ID tetap sama setelah alat lama mati, dan alat tercatat online lagi', async () => {
  await pairingOf(shortId).update({ seenAt: longAgo() });
  assert.equal((await call('hello')).shortId, shortId);
  assert.ok((await pairingOf(shortId).get()).data().seenAt.toMillis() > Date.now() - 60000);
});
await t('alat lain yang meniru nomor seri mendapat ID lain', async () => {
  assert.notEqual((await call('hello', { key: 'e'.repeat(32) })).shortId, shortId);
});
await t('alat belum terhubung tidak bisa sync / scan', async () => {
  await rejects(call('sync'), 'unpaired');
  await rejects(call('scan', { events: [{ id: 'x', staffId: 's1', at: at(1, '08:00') }] }), 'unpaired');
});
const pair = (token, over = {}) => handle({ action: 'pair', orgId: ORG, managerId: 'm1', shortId, name: 'Mesin depan', ...over }, token);
await t('bukan owner tidak bisa menghubungkan', () => rejects(pair(otherToken), 'forbidden'));
await t('tanpa login tidak bisa menghubungkan', () => rejects(pair(''), 'login'));
await t('ID salah ditolak', async () => {
  await rejects(pair(ownerToken, { shortId: 'abc/def' }), 'not_found');
  const unused = shortId === '000000' ? '000001' : '000000';
  await pairingOf(unused).delete();
  await rejects(pair(ownerToken, { shortId: unused }), 'not_found');
});
await t('alat yang sedang mati tidak bisa dihubungkan', async () => {
  await pairingOf(shortId).update({ seenAt: longAgo() });
  await rejects(pair(ownerToken), 'offline');
  await call('hello');
});
await t('owner menghubungkan, alat mendapat organisasinya', async () => {
  assert.equal((await pair(ownerToken)).deviceId, device.deviceId);
  const reply = await call('hello');
  assert.deepEqual([reply.orgId, reply.shortId], [ORG, shortId]);
  assert.equal((await deviceDoc()).shortId, shortId);
});
await t('alat yang sudah terhubung tidak bisa dihubungkan lagi', () => rejects(pair(ownerToken), 'paired'));
await t('kunci alat salah ditolak', () => rejects(call('sync', { key: 'f'.repeat(32) }), 'unpaired'));
await t('kunci / aksi tidak sah ditolak', async () => {
  await rejects(call('sync', { key: 'pendek' }), 'invalid');
  await rejects(call('constructor'), 'invalid');
});

const command = (id, over = {}) =>
  org.collection('attendanceDevices').doc(device.deviceId).update({
    command: { id, staffId: 's1', staffName: 'Ani', kind: 'in', status: 'pending', message: '', requestedAt: Timestamp.now(), ...over },
  });
await t('registrasi: perintah diterima, langkah tercatat, sidik jari tersimpan', async () => {
  await command('c1');
  assert.deepEqual((await call('sync', { rev: 1 })).command, { id: 'c1', staffId: 's1', name: 'Ani', kind: 'in' });
  await call('enroll', { commandId: 'c1', step: 'place' });
  assert.equal((await deviceDoc()).command.status, 'place');
  assert.equal((await call('sync', { rev: 1 })).command, undefined);
  const { rev } = await call('enroll', { commandId: 'c1', step: 'done', slot: 3 });
  assert.equal((await call('enroll', { commandId: 'c1', step: 'done', slot: 3 })).rev, rev); // kiriman ulang
  const synced = await call('sync', { rev: 1 });
  assert.equal(synced.rev, rev);
  assert.deepEqual(synced.fingers, [{ slot: 3, staffId: 's1', name: 'Ani', kind: 'in' }]);
  assert.equal((await call('sync', { rev })).fingers, undefined);
});
await t('registrasi dibatalkan di Manager: alat diberi tahu, tidak tersimpan', async () => {
  await command('c2', { status: 'cancelled' });
  assert.equal((await call('enroll', { commandId: 'c2', step: 'done', slot: 4 })).cancelled, true);
  assert.equal((await deviceDoc()).fingers['4'], undefined);
});
await t('perintah lama tidak dikirim ke alat', async () => {
  await command('c3', { requestedAt: Timestamp.fromMillis(Date.now() - 10 * 60000) });
  assert.equal((await call('sync', { rev: 0 })).command, undefined);
});

const yesterday = dayOf(1);
const events = [
  { id: 'e1', staffId: 's1', at: at(1, '08:55') },
  { id: 'e2', staffId: 's1', at: at(1, '08:56') },
  { id: 'e3', staffId: 's1', at: at(1, '17:05') },
];
await t('antrean offline: masuk, dobel, pulang dalam satu kiriman', async () => {
  const { results } = await call('scan', { events });
  assert.deepEqual(results.map((r) => [r.result, r.name, r.time]), [
    ['in', 'Ani', '08:55'], ['duplicate', 'Ani', '08:55'], ['out', 'Ani', '17:05'],
  ]);
  const [r, ...rest] = await records(yesterday);
  assert.equal(rest.length, 0);
  assert.deepEqual([r.start, r.end, r.source, r.createdOn.machineName], ['08:55', '17:05', 'fingerprint', 'Mesin depan']);
});
await t('kiriman ulang tidak mencatat dua kali', async () => {
  const { results } = await call('scan', { events });
  assert.deepEqual(results.map((r) => r.result), ['in', 'duplicate', 'out']);
  assert.equal((await records(yesterday)).length, 1);
});
await t('scan ditandai terlambat & membawa jam mulai untuk popup', async () => {
  const scan = (await org.collection('attendanceScans').doc(`${device.deviceId}_e3`).get()).data();
  assert.deepEqual([scan.late, scan.start, scan.managerId], [true, '08:55', 'm1']);
});
await t('staff nonaktif, cabang lain, tidak dikenal: tidak dicatat', async () => {
  const { results } = await call('scan', { events: ['s2', 's3', 's9'].map((staffId, i) => ({ id: `n${i}`, staffId, at: at(1, '10:00') })) });
  assert.deepEqual(results.map((r) => r.result), ['inactive', 'inactive', 'inactive']);
  assert.equal((await records(yesterday)).length, 1);
});
await t('jam tidak diketahui: dilaporkan, tidak dicatat', async () => {
  const { results } = await call('scan', { events: [{ id: 'z1', staffId: 's1', at: null }, { id: 'z2', staffId: 's1', at: at(-2, '10:00') }] });
  assert.deepEqual(results.map((r) => r.result), ['no_time', 'no_time']);
});
await t('scan rusak tidak menahan scan berikutnya', async () => {
  const { results } = await call('scan', { events: [null, { id: 'a/b', staffId: 's1' }, { id: 'ok1', staffId: 's1', at: at(2, '09:00') }] });
  assert.deepEqual(results.map((r) => r.result), ['invalid', 'invalid', 'in']);
});
await t('catatan yang dihapus diabaikan', async () => {
  const ref = org.collection('attendance').doc('hapus');
  await ref.set({ staffId: 's1', managerId: 'm1', date: dayOf(3), start: '08:00', end: '', deletedAt: Timestamp.now() });
  const { results } = await call('scan', { events: [{ id: 'h1', staffId: 's1', at: at(3, '17:00') }] });
  assert.equal(results[0].result, 'in');
});
await t('jari berlabel: daftar staff jaga di layar ikut berubah, pulang tanpa masuk ditolak', async () => {
  // Jam sekarang, jadi catatan yang dibuat adalah catatan hari ini
  const now = Math.floor(Date.now() / 1000);
  const send = async (id, kind) => (await call('scan', { events: [{ id, staffId: 's1', at: now, kind }] })).results[0];
  const duty = async () => (await call('sync', { onDuty: true })).onDuty.map((r) => r.name);
  assert.equal((await send('k1', 'out')).result, 'not_in');
  assert.deepEqual(await duty(), []);
  assert.equal((await send('k2', 'in')).result, 'in');
  assert.deepEqual(await duty(), ['Ani']);
  const again = await send('k3', 'in');
  assert.deepEqual([again.result, again.kind], ['duplicate', 'in']);
  assert.equal((await send('k4', 'out')).result, 'out');
  assert.deepEqual(await duty(), []);
  assert.equal((await call('sync')).onDuty, undefined);
});
await t('dua sesi sehari: masuk, pulang, masuk lagi sore, pulang lagi', async () => {
  const day = [['in', '09:00'], ['out', '12:00'], ['in', '15:30'], ['in', '15:31'], ['out', '20:00'], ['out', '20:01']];
  const { results } = await call('scan', {
    events: day.map(([kind, time], i) => ({ id: `d${i}`, staffId: 's1', at: at(5, time), kind })),
  });
  assert.deepEqual(results.map((r) => r.result), ['in', 'out', 'in', 'duplicate', 'out', 'duplicate']);
  assert.deepEqual((await records(dayOf(5))).map((r) => [r.start, r.end]), [['09:00', '12:00'], ['15:30', '20:00']]);
});
await t('alat dilepas di Manager: ID tetap sama, bisa dihubungkan lagi', async () => {
  await org.collection('attendanceDevices').doc(device.deviceId).delete();
  await rejects(call('sync'), 'unpaired');
  const again = await call('hello');
  assert.equal(again.shortId, shortId);
  assert.equal(again.orgId, undefined);
  assert.equal((await pair(ownerToken)).deviceId, device.deviceId);
  assert.equal((await call('hello')).orgId, ORG);
});
await t('alat yang terhubung sebelum ada ID tetap mendapat ID saat sync', async () => {
  const old = { deviceId: 'b1b2c3d4e5f6', key: 'a'.repeat(32) };
  const ref = org.collection('attendanceDevices').doc(old.deviceId);
  const keyHash = createHash('sha256').update(old.key).digest('hex');
  await ref.set({ name: 'Lama', managerId: 'm1', keyHash, fingers: {}, fingersRev: 1, command: null, lastSeen: null });
  const { shortId: given } = await call('sync', old);
  assert.match(given, /^\d{6}$/);
  assert.equal((await ref.get()).data().shortId, given);
  assert.equal((await call('sync', old)).shortId, given);
  assert.deepEqual([(await call('hello', old)).shortId, (await call('hello', old)).orgId], [given, ORG]);
});

// ----- Pembaruan firmware -----
const binary = Buffer.from('isi firmware uji');
const release = {
  version: '1.10.0',
  size: binary.length,
  sha256: createHash('sha256').update(binary).digest('hex'),
  file: join(mkdtempSync(join(tmpdir(), 'snapme-')), 'attendance.bin'),
};
writeFileSync(release.file, binary);
const retryUpdate = () => org.collection('attendanceDevices').doc(device.deviceId).update({ update: null });
const syncAs = (firmware, over = {}) => call('sync', { firmware, ota: true, ...over });
const updateState = async () => {
  const { updateVersion, update } = await deviceDoc();
  return [updateVersion, update?.status];
};
await t('urutan versi dibandingkan sebagai angka', () => {
  assert.equal(deviceFirmware.isNewer('1.10.0', '1.9.3'), true);
  assert.equal(deviceFirmware.isNewer('1.2.0', '1.2.0'), false);
  assert.equal(deviceFirmware.isNewer('1.2.0', '2.0.0'), false);
  assert.equal(deviceFirmware.isNewer('1.2.0', ''), true);
});
await t('belum ada firmware terbit: tidak ditawarkan, tidak bisa diunduh', async () => {
  deviceFirmware.release = null;
  await syncAs('1.2.0');
  assert.equal((await deviceDoc()).updateVersion, null);
  await rejects(call('firmware'), 'not_found');
  deviceFirmware.release = release;
});
await t('versi baru ditawarkan otomatis dan ditandai untuk Manager', async () => {
  assert.deepEqual((await syncAs('1.2.0')).update, { version: '1.10.0', size: release.size, sha256: release.sha256 });
  assert.deepEqual(await updateState(), ['1.10.0', undefined]);
});
await t('firmware lama yang belum bisa OTA tidak ditawari', async () => {
  assert.equal((await syncAs('1.1.1', { ota: undefined })).update, undefined);
  assert.equal((await deviceDoc()).updateVersion, null);
});
await t('unduhan terputus ditawarkan lagi', async () => {
  await syncAs('1.2.0');
  await call('update', { step: 'downloading' });
  assert.deepEqual(await updateState(), ['1.10.0', 'downloading']);
  assert.ok((await syncAs('1.2.0')).update);
  await rejects(call('update', { step: 'done' }), 'invalid');
});
await t('versi yang gagal tidak ditawarkan lagi sampai dicoba lagi dari Manager', async () => {
  await call('update', { step: 'failed', message: 'Internet putus' });
  assert.equal((await syncAs('1.2.0')).update, undefined);
  assert.deepEqual((await deviceDoc()).update, { status: 'failed', version: '1.10.0', message: 'Internet putus' });
  await retryUpdate();
  assert.ok((await syncAs('1.2.0')).update);
});
await t('gagal tetap tercatat walau laporan mulai mengunduh tidak sampai', async () => {
  await call('update', { step: 'failed', message: 'x' });
  assert.equal((await syncAs('1.2.0')).update, undefined);
});
await t('rilis berikutnya ditawarkan walau yang sebelumnya gagal', async () => {
  deviceFirmware.release = { ...release, version: '1.10.1' };
  assert.equal((await syncAs('1.2.0')).update.version, '1.10.1');
  // Alat baru melaporkan kegagalan 1.10.1 setelah 1.10.2 dirilis
  await call('update', { step: 'downloading' });
  deviceFirmware.release = { ...release, version: '1.10.2' };
  await call('update', { step: 'failed', message: 'x' });
  assert.equal((await syncAs('1.2.0')).update.version, '1.10.2');
  deviceFirmware.release = release;
});
await t('terpasang = selesai; laporan terlambat diabaikan', async () => {
  await syncAs('1.2.0');
  await call('update', { step: 'downloading' });
  assert.equal((await syncAs('1.10.0')).update, undefined);
  assert.deepEqual(await updateState(), [null, 'done']);
  await call('update', { step: 'failed', message: 'x' });
  assert.deepEqual(await updateState(), [null, 'done']);
});
await t('firmware hanya untuk alat yang terhubung', async () => {
  assert.ok((await call('firmware')).equals(binary));
  await rejects(call('firmware', { key: 'f'.repeat(32) }), 'unpaired');
});

await t('lewat HTTP: jawaban sukses, penolakan, dan metode salah', async () => {
  const http = (method, body) =>
    new Promise((resolve) => {
      const res = { code: 200, set() {}, on() {}, status(c) { this.code = c; return this; }, send() { resolve([this.code]); }, json(b) { resolve([this.code, b]); } };
      attendanceDevice({ method, body, headers: {}, get: () => undefined, on() {} }, res);
    });
  const [ok, hello] = await http('POST', { ...device, action: 'hello' });
  assert.equal(ok, 200);
  assert.ok(Math.abs(hello.now - Date.now() / 1000) < 5);
  const [status, denied] = await http('POST', { ...device, key: 'f'.repeat(32), orgId: ORG, action: 'sync' });
  assert.deepEqual([status, denied.code], [403, 'unpaired']);
  assert.equal((await http('GET'))[0], 405);
  const sent = await new Promise((resolve) => {
    const headers = {};
    const res = { set(k, v) { headers[k] = v; }, on() {}, status() { return this; }, send(b) { resolve([headers['Content-Type'], b]); }, json: resolve };
    attendanceDevice({ method: 'POST', body: { ...device, orgId: ORG, action: 'firmware' }, headers: {}, get: () => undefined, on() {} }, res);
  });
  assert.deepEqual(sent, ['application/octet-stream', binary]);
});

console.log(`Mesin absensi: LULUS ${pass} / ${pass + fails.length}`);
fails.forEach((f) => console.log('  ✗', f));
process.exit(fails.length ? 1 : 0);
