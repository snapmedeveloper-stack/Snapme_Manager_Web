// Uji firestore.rules di Firestore Emulator (bagian dari npm test, lihat README.md). Setiap skenario harus
// boleh / ditolak sesuai peran: akun studio (Desktop), studio nonaktif, akun asing, owner, akses Manager tambahan,
// owner baru, admin.
import fs from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc, collection, query, where, getDocs, writeBatch,
  serverTimestamp, Timestamp, increment, limit,
} from 'firebase/firestore';

const RULES = new URL('../../firestore.rules', import.meta.url);
const env = await initializeTestEnvironment({
  projectId: 'demo-snapme',
  firestore: { rules: fs.readFileSync(RULES, 'utf8'), host: '127.0.0.1', port: 8089 },
});

const DAY = 86400000;
const pad = (n) => String(n).padStart(2, '0');
const dateStr = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const today = dateStr(Date.now());
const yesterday = dateStr(Date.now() - DAY);
const longAgo = dateStr(Date.now() - 10 * DAY);
const O = 'org1';

await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  await setDoc(doc(db, 'organizations', O), { ownerId: 'owner', name: 'Snap Me', wa_status: { isConnected: false }, ownerEmails: ['wakil@x.com'] });
  await setDoc(doc(db, 'organizations', 'org2'), { ownerId: 'owner2', name: 'Lain' });
  await setDoc(doc(db, 'studioAccounts', 'studio@x.com'), { orgId: O, managerId: 'm1', name: 'Cabang 1', active: true, uid: null });
  await setDoc(doc(db, 'studioAccounts', 'off@x.com'), { orgId: O, managerId: 'm1', name: 'Mati', active: false, uid: null });
  await setDoc(doc(db, 'studioAccounts', 'lain@x.com'), { orgId: 'org2', managerId: 'z', name: 'Org lain', active: true, uid: null });
  for (let i = 0; i < 30; i++) await setDoc(doc(db, `organizations/${O}/bookings/b${i}`), { customerName: `C${i}`, managerId: 'm1', date: today });
  await setDoc(doc(db, `organizations/${O}/transactions/tNew`), { total: 1, createdAt: Timestamp.fromMillis(Date.now() - DAY), createdBy: 'x', bookingId: 'b1' });
  await setDoc(doc(db, `organizations/${O}/transactions/tOld`), { total: 9, createdAt: Timestamp.fromMillis(Date.now() - 30 * DAY), createdBy: 'x', bookingId: 'b2' });
  await setDoc(doc(db, `organizations/${O}/packages/p1`), { name: 'Reguler', price: 100 });
  await setDoc(doc(db, `organizations/${O}/studios/s1`), { name: 'Studio 1', timerEnabled: false });
  await setDoc(doc(db, `organizations/${O}/makanan/f1`), { name: 'Roti', price: 5, stock: 5 });
  await setDoc(doc(db, `organizations/${O}/settings/kasir`), { businessName: 'X' });
  await setDoc(doc(db, `organizations/${O}/staff/s1`), { name: 'Rina', managerId: 'm1', active: true });
  await setDoc(doc(db, `organizations/${O}/attendance/aToday`), { staffId: 's1', managerId: 'm1', date: today, start: '09:00', end: '17:00', source: 'desktop', deletedAt: null, createdOn: { machineId: 'pc' } });
  const openRec = { staffId: 's1', managerId: 'm1', date: today, start: '09:00', end: '', source: 'fingerprint', deletedAt: null };
  await setDoc(doc(db, `organizations/${O}/attendance/aOpen`), openRec);
  await setDoc(doc(db, `organizations/${O}/attendance/aGone`), { ...openRec, deletedAt: Timestamp.now() });
  await setDoc(doc(db, `organizations/${O}/attendance/aOther`), { ...openRec, managerId: 'm2' });
  await setDoc(doc(db, `organizations/${O}/attendance/aOldOpen`), { ...openRec, date: longAgo });
  await setDoc(doc(db, `organizations/${O}/attendance/aOld`), { staffId: 's1', managerId: 'm1', date: longAgo, start: '09:00', end: '17:00', source: 'desktop', deletedAt: null });
  await setDoc(doc(db, `organizations/${O}/members/stu`), { role: 'manager', email: 'studio@x.com' });
  await setDoc(doc(db, `organizations/${O}/securityAlerts/al1`), { type: 'x' });
  await setDoc(doc(db, 'users', 'other'), { email: 'other@x.com' });
  await setDoc(doc(db, 'inviteCodes', 'OWN-AAA-111'), { role: 'owner', status: 'available', claimedBy: null });
});

const as = (uid, email) => env.authenticatedContext(uid, { email, email_verified: true }).firestore();
const studio = as('stu', 'studio@x.com');
const off = as('off', 'off@x.com');
const stranger = as('rnd', 'random@gmail.com');
const owner = as('owner', 'owner@x.com');
const newOwner = as('newowner', 'baru@x.com');
const admin = as('adm', 'bakmiekt@gmail.com');
const wakil = as('wakil', 'Wakil@x.com');

let pass = 0;
const fails = [];
async function t(name, expectOk, fn) {
  try {
    await (expectOk ? assertSucceeds(fn()) : assertFails(fn()));
    pass += 1;
  } catch (e) {
    fails.push(`${expectOk ? 'HARUS BOLEH' : 'HARUS DITOLAK'}: ${name} — ${e.message.split('\n')[0]}`);
  }
}
const recent = Timestamp.fromMillis(Date.now() - 6 * DAY);
const rec = (over = {}) => ({ staffId: 's1', staffName: 'Rina', managerId: 'm1', date: today, start: '10:00', end: '12:00', source: 'desktop', deletedAt: null, createdAt: serverTimestamp(), createdOn: { machineId: 'pc1', machineName: 'PC 1' }, ...over });

// ----- Akun studio (Snapme Desktop) -----
await t('studio baca akunnya', true, () => getDoc(doc(studio, 'studioAccounts', 'studio@x.com')));
await t('studio baca akun studio lain', false, () => getDoc(doc(studio, 'studioAccounts', 'lain@x.com')));
await t('studio ganti managerId akunnya', false, () => updateDoc(doc(studio, 'studioAccounts', 'studio@x.com'), { managerId: 'm9' }));
await t('studio isi uid pertama kali', true, () => updateDoc(doc(studio, 'studioAccounts', 'studio@x.com'), { uid: 'stu' }));
await t('studio isi uid kedua kali', false, () => updateDoc(doc(studio, 'studioAccounts', 'studio@x.com'), { uid: 'stu2' }));
await t('studio baca organisasinya', true, () => getDoc(doc(studio, 'organizations', O)));
await t('studio baca organisasi lain', false, () => getDoc(doc(studio, 'organizations', 'org2')));
await t('studio tulis wa_status', true, () => updateDoc(doc(studio, 'organizations', O), { 'wa_status.isConnected': true }));
await t('studio ubah nama organisasi', false, () => updateDoc(doc(studio, 'organizations', O), { name: 'Hack' }));
await t('studio ubah ownerId', false, () => updateDoc(doc(studio, 'organizations', O), { ownerId: 'stu' }));
await t('studio query booking per cabang', true, () => getDocs(query(collection(studio, `organizations/${O}/bookings`), where('managerId', 'in', ['m1']), where('date', '==', today))));
await t('studio batch ubah 30 booking (batas get)', true, async () => {
  const b = writeBatch(studio);
  for (let i = 0; i < 30; i++) b.update(doc(studio, `organizations/${O}/bookings/b${i}`), { note: 'x' });
  return b.commit();
});
await t('studio hapus booking', true, () => deleteDoc(doc(studio, `organizations/${O}/bookings/b29`)));
await t('studio tulis pesan WA', true, () => setDoc(doc(studio, `organizations/${O}/messages/m1`), { status: 'pending' }));
await t('studio query transaksi 7 hari', true, () => getDocs(query(collection(studio, `organizations/${O}/transactions`), where('createdAt', '>=', recent))));
await t('studio query struk per booking + 7 hari', true, () => getDocs(query(collection(studio, `organizations/${O}/transactions`), where('bookingId', '==', 'b1'), where('createdAt', '>=', recent), limit(1))));
await t('studio query transaksi tanpa batas tanggal', false, () => getDocs(collection(studio, `organizations/${O}/transactions`)));
await t('studio query transaksi 30 hari', false, () => getDocs(query(collection(studio, `organizations/${O}/transactions`), where('createdAt', '>=', Timestamp.fromMillis(Date.now() - 30 * DAY)))));
await t('studio baca transaksi lama', false, () => getDoc(doc(studio, `organizations/${O}/transactions/tOld`)));
await t('studio buat transaksi (Kasir)', true, () => addDoc(collection(studio, `organizations/${O}/transactions`), { total: 5, createdBy: 'stu', createdAt: serverTimestamp() }));
await t('studio buat transaksi atas nama lain', false, () => addDoc(collection(studio, `organizations/${O}/transactions`), { total: 5, createdBy: 'owner', createdAt: serverTimestamp() }));
await t('studio buat transaksi + penanggung jawab paket', true, () => addDoc(collection(studio, `organizations/${O}/transactions`), { total: 5, createdBy: 'stu', createdAt: serverTimestamp(), handlers: [{ staffId: 's1', name: 'Rina' }], handlerFee: 25000 }));
await t('studio koreksi penanggung jawab', false, () => updateDoc(doc(studio, `organizations/${O}/transactions/tNew`), { handlers: [{ staffId: 's1', name: 'Rina' }] }));
await t('studio hapus transaksi (isDeleted)', false, () => updateDoc(doc(studio, `organizations/${O}/transactions/tNew`), { isDeleted: true }));
await t('studio baca paket', true, () => getDoc(doc(studio, `organizations/${O}/packages/p1`)));
await t('studio ubah harga paket', false, () => updateDoc(doc(studio, `organizations/${O}/packages/p1`), { price: 1 }));
await t('studio tambah paket', false, () => addDoc(collection(studio, `organizations/${O}/packages`), { name: 'X', price: 1 }));
await t('studio nyalakan timer ruangan', true, () => updateDoc(doc(studio, `organizations/${O}/studios/s1`), { timerEnabled: true }));
await t('studio ganti nama ruangan', false, () => updateDoc(doc(studio, `organizations/${O}/studios/s1`), { name: 'X' }));
await t('studio kurangi stok (Kasir)', true, () => updateDoc(doc(studio, `organizations/${O}/makanan/f1`), { stock: increment(-1) }));
await t('studio ubah harga makanan', false, () => updateDoc(doc(studio, `organizations/${O}/makanan/f1`), { price: 1 }));
await t('studio baca pengaturan nota', true, () => getDoc(doc(studio, `organizations/${O}/settings/kasir`)));
await t('studio ubah pengaturan nota', false, () => setDoc(doc(studio, `organizations/${O}/settings/kasir`), { businessName: 'Y' }, { merge: true }));
await t('studio ubah template pesan WA', true, () => setDoc(doc(studio, `organizations/${O}/settings/reminder_message`), { template: 'hai' }, { merge: true }));
await t('studio ubah toleransi absensi', false, () => setDoc(doc(studio, `organizations/${O}/settings/attendance`), { lateToleranceMin: 99 }));
await t('studio baca folder induk Drive', true, () => getDoc(doc(studio, `organizations/${O}/settings/drive`)));
await t('studio ubah folder induk Drive', false, () => setDoc(doc(studio, `organizations/${O}/settings/drive`), { rootFolders: { m1: { folderId: 'x' } } }, { merge: true }));
await t('studio baca nama PC dari owner', true, () => getDoc(doc(studio, `organizations/${O}/settings/deviceNames`)));
await t('studio ubah nama PC (hanya owner)', false, () => setDoc(doc(studio, `organizations/${O}/settings/deviceNames`), { names: { pc_1: { name: 'x' } } }, { merge: true }));
await t('studio catat folder bulan Drive', true, () => setDoc(doc(studio, `organizations/${O}/settings/driveFolders`), { months: { 'm1_2026-11': { folderId: 'f', rootId: 'r' } } }, { merge: true }));
await t('studio klaim folder Drive booking', true, () => setDoc(doc(studio, `organizations/${O}/bookings/b1`), { driveFolderClaim: { machineId: 'pc', at: 1 } }, { merge: true }));
await t('studio baca staff', true, () => getDocs(collection(studio, `organizations/${O}/staff`)));
await t('studio tambah staff', false, () => addDoc(collection(studio, `organizations/${O}/staff`), { name: 'X', managerId: 'm1' }));
await t('studio ubah jadwal', false, () => setDoc(doc(studio, `organizations/${O}/shiftSchedules/m1_2026-10-26`), { managerId: 'm1' }));
await t('studio query absensi rentang tanggal', true, () => getDocs(query(collection(studio, `organizations/${O}/attendance`), where('date', '>=', longAgo), where('date', '<=', today))));
await t('studio catat kerja hari ini', false, () => addDoc(collection(studio, `organizations/${O}/attendance`), rec()));
await t('studio mulai jaga (end kosong)', false, () => addDoc(collection(studio, `organizations/${O}/attendance`), rec({ end: '' })));
await t('studio catat kerja kemarin', false, () => addDoc(collection(studio, `organizations/${O}/attendance`), rec({ date: yesterday })));
await t('studio catat kerja 10 hari lalu', false, () => addDoc(collection(studio, `organizations/${O}/attendance`), rec({ date: longAgo })));
await t('studio catat kerja cabang lain', false, () => addDoc(collection(studio, `organizations/${O}/attendance`), rec({ managerId: 'm2' })));
await t('studio catat kerja tanggal rusak', false, () => addDoc(collection(studio, `organizations/${O}/attendance`), rec({ date: 'kemarin' })));
await t('studio ubah jam catatan hari ini', false, () => updateDoc(doc(studio, `organizations/${O}/attendance/aToday`), { end: '18:00', updatedAt: serverTimestamp(), updatedOn: { machineId: 'pc2' } }));
await t('studio hapus (deletedAt) catatan hari ini', false, () => updateDoc(doc(studio, `organizations/${O}/attendance/aToday`), { deletedAt: serverTimestamp() }));
await t('studio ubah jejak pencatat', false, () => updateDoc(doc(studio, `organizations/${O}/attendance/aToday`), { createdOn: { machineId: 'palsu' } }));
await t('studio ubah catatan lama', false, () => updateDoc(doc(studio, `organizations/${O}/attendance/aOld`), { end: '18:00' }));
const open = (id = 'aOpen') => doc(studio, `organizations/${O}/attendance/${id}`);
const autoEnd = (over = {}) => ({ end: '21:05', autoEnded: true, updatedAt: serverTimestamp(), updatedOn: { machineId: 'pc2' }, ...over });
await t('studio selesai jaga manual', false, () => updateDoc(open(), { end: '21:05', updatedAt: serverTimestamp() }));
await t('studio batal jaga', false, () => updateDoc(open(), { deletedAt: serverTimestamp() }));
await t('studio tutup otomatis sambil ubah jam mulai', false, () => updateDoc(open(), autoEnd({ start: '08:00' })));
await t('studio tutup otomatis tanpa jam', false, () => updateDoc(open(), autoEnd({ end: '' })));
await t('studio tutup otomatis jam rusak', false, () => updateDoc(open(), autoEnd({ end: '25:99' })));
await t('studio tutup otomatis sebelum jam mulai', false, () => updateDoc(open(), autoEnd({ end: '08:59' })));
await t('studio tutup otomatis dengan updatedAt palsu', false, () => updateDoc(open(), autoEnd({ updatedAt: Timestamp.fromMillis(0) })));
await t('studio tutup otomatis catatan terhapus', false, () => updateDoc(open('aGone'), autoEnd()));
await t('studio tutup otomatis catatan cabang lain', false, () => updateDoc(open('aOther'), autoEnd()));
await t('studio tutup otomatis jaga lama', false, () => updateDoc(open('aOldOpen'), autoEnd()));
await t('studio tutup otomatis jaga yang terbuka', true, () => updateDoc(open(), autoEnd()));
await t('studio tutup otomatis dua kali', false, () => updateDoc(open(), autoEnd({ end: '22:00' })));
await t('owner pilih staff jaga', true, () => addDoc(collection(owner, `organizations/${O}/attendance`), rec({ end: '', source: 'manager' })));
await t('studio pindah catatan lama ke hari ini', false, () => updateDoc(doc(studio, `organizations/${O}/attendance/aOld`), { date: today }));
await t('studio hapus permanen catatan', false, () => deleteDoc(doc(studio, `organizations/${O}/attendance/aToday`)));
await t('studio baca anggota lama (transisi)', true, () => getDocs(collection(studio, `organizations/${O}/members`)));
await t('studio baca log keamanan', false, () => getDocs(collection(studio, `organizations/${O}/securityAlerts`)));
await t('studio tulis profil sendiri (lastLogin)', true, () => setDoc(doc(studio, 'users', 'stu'), { email: 'studio@x.com', lastLogin: 'x', appVersion: '2.1.0' }, { merge: true }));
await t('studio jadikan dirinya owner', false, () => setDoc(doc(studio, 'users', 'stu'), { role: 'owner' }, { merge: true }));
await t('studio baca profil user lain', false, () => getDoc(doc(studio, 'users', 'other')));
await t('studio daftarkan akun studio baru', false, () => setDoc(doc(studio, 'studioAccounts', 'baru@x.com'), { orgId: O, managerId: 'm1' }));

// ----- Akun studio nonaktif & akun Google asing -----
await t('studio nonaktif baca booking', false, () => getDoc(doc(off, `organizations/${O}/bookings/b1`)));
await t('akun asing baca booking', false, () => getDoc(doc(stranger, `organizations/${O}/bookings/b1`)));
await t('akun asing baca organisasi', false, () => getDoc(doc(stranger, 'organizations', O)));
await t('akun asing query organisasi', false, () => getDocs(collection(stranger, 'organizations')));
await t('akun asing cek email belum terdaftar', true, () => getDoc(doc(stranger, 'studioAccounts', 'random@gmail.com')));
await t('akun asing baca kode undangan (per id)', true, () => getDoc(doc(stranger, 'inviteCodes', 'OWN-AAA-111')));
await t('akun asing daftar semua kode undangan', false, () => getDocs(collection(stranger, 'inviteCodes')));
await t('akun asing buat organisasi tanpa kode', false, () => setDoc(doc(stranger, 'organizations', 'orgX'), { ownerId: 'rnd', name: 'X' }));

// ----- Owner (Snapme Manager) -----
await t('owner cari organisasinya (ownerId)', true, () => getDocs(query(collection(owner, 'organizations'), where('ownerId', '==', 'owner'))));
await t('owner ubah harga paket', true, () => updateDoc(doc(owner, `organizations/${O}/packages/p1`), { price: 150 }));
await t('owner ubah nota', true, () => setDoc(doc(owner, `organizations/${O}/settings/kasir`), { businessName: 'Z' }, { merge: true }));
await t('owner atur nama PC', true, () => setDoc(doc(owner, `organizations/${O}/settings/deviceNames`), { names: { pc_1: { name: 'PC Kasir' } } }, { merge: true }));
await t('owner atur folder induk Drive', true, () => setDoc(doc(owner, `organizations/${O}/settings/drive`), { rootFolders: { m1: { folderId: 'abc' } } }, { merge: true }));
await t('owner daftar akun studio orgnya', true, () => getDocs(query(collection(owner, 'studioAccounts'), where('orgId', '==', O))));
await t('owner tambah akun studio', true, () => setDoc(doc(owner, 'studioAccounts', 'cabang2@x.com'), { orgId: O, managerId: 'm2', name: 'Cabang 2', active: true, uid: null }));
await t('owner tambah akun studio ke org lain', false, () => setDoc(doc(owner, 'studioAccounts', 'cabang3@x.com'), { orgId: 'org2', managerId: 'm3' }));
await t('owner ambil alih akun studio org lain', false, () => setDoc(doc(owner, 'studioAccounts', 'lain@x.com'), { orgId: O, managerId: 'm1' }));
await t('owner nonaktifkan akun studio', true, () => updateDoc(doc(owner, 'studioAccounts', 'studio@x.com'), { active: false }));
await t('owner baca transaksi lama', true, () => getDoc(doc(owner, `organizations/${O}/transactions/tOld`)));
await t('owner hapus transaksi (isDeleted)', true, () => updateDoc(doc(owner, `organizations/${O}/transactions/tOld`), { isDeleted: true }));
await t('owner koreksi absensi lama', true, () => updateDoc(doc(owner, `organizations/${O}/attendance/aOld`), { end: '16:00' }));
await t('owner atur staff & jadwal', true, () => setDoc(doc(owner, `organizations/${O}/shiftSchedules/m1_2026-10-26`), { managerId: 'm1', days: {} }));
await t('owner simpan tarif gaji', true, () => setDoc(doc(owner, `organizations/${O}/payrollSettings/m1_2026-10`), { managerId: 'm1', month: '2026-10', hourlyRate: 15000, mealAllowance: 20000 }));
await t('owner query tarif gaji cabang', true, () => getDocs(query(collection(owner, `organizations/${O}/payrollSettings`), where('managerId', '==', 'm1'))));
await t('owner tandai gaji dibayar', true, () => setDoc(doc(owner, `organizations/${O}/payrolls/2026-10_s1`), { month: '2026-10', staffId: 's1', total: 2025000 }));
await t('owner query gaji dibayar per bulan', true, () => getDocs(query(collection(owner, `organizations/${O}/payrolls`), where('month', '==', '2026-10'))));
await t('owner koreksi penanggung jawab', true, () => updateDoc(doc(owner, `organizations/${O}/transactions/tOld`), { handlers: [{ staffId: 's1', name: 'Rina' }], handlerFee: 25000 }));
await t('studio baca tarif gaji', false, () => getDocs(query(collection(studio, `organizations/${O}/payrollSettings`), where('managerId', '==', 'm1'))));
await t('studio ubah tarif gaji', false, () => setDoc(doc(studio, `organizations/${O}/payrollSettings/m1_2026-10`), { hourlyRate: 9 }));
await t('studio baca gaji dibayar', false, () => getDocs(query(collection(studio, `organizations/${O}/payrolls`), where('month', '==', '2026-10'))));
await t('owner tambah bonus staff', true, () => addDoc(collection(owner, `organizations/${O}/payrollBonuses`), { managerId: 'm1', month: '2026-10', staffId: 's1', amount: 100000, note: 'Target' }));
await t('owner query bonus per bulan', true, () => getDocs(query(collection(owner, `organizations/${O}/payrollBonuses`), where('month', '==', '2026-10'))));
await t('studio baca bonus', false, () => getDocs(query(collection(studio, `organizations/${O}/payrollBonuses`), where('month', '==', '2026-10'))));
await t('studio tambah bonus', false, () => addDoc(collection(studio, `organizations/${O}/payrollBonuses`), { staffId: 's1', amount: 1 }));
await t('orang lain baca tarif gaji', false, () => getDoc(doc(stranger, `organizations/${O}/payrollSettings/m1_2026-10`)));
await t('owner baca log keamanan', true, () => getDocs(collection(owner, `organizations/${O}/securityAlerts`)));
await t('owner baca organisasi lain', false, () => getDoc(doc(owner, 'organizations', 'org2')));
await t('studio yang dinonaktifkan owner kehilangan akses', false, () => getDoc(doc(studio, `organizations/${O}/bookings/b1`)));

// ----- Akses Manager tambahan (ownerEmails) -----
await t('akun tambahan cari organisasi (ownerEmails)', true, () => getDocs(query(collection(wakil, 'organizations'), where('ownerEmails', 'array-contains', 'wakil@x.com'))));
await t('akun tambahan baca organisasi', true, () => getDoc(doc(wakil, 'organizations', O)));
await t('akun tambahan baca booking', true, () => getDoc(doc(wakil, `organizations/${O}/bookings/b1`)));
await t('akun tambahan ubah harga paket', true, () => updateDoc(doc(wakil, `organizations/${O}/packages/p1`), { price: 175 }));
await t('akun tambahan baca transaksi lama', true, () => getDoc(doc(wakil, `organizations/${O}/transactions/tOld`)));
await t('akun tambahan kelola akun studio', true, () => updateDoc(doc(wakil, 'studioAccounts', 'cabang2@x.com'), { name: 'Cabang Dua' }));
await t('akun tambahan ubah nama studio', true, () => updateDoc(doc(wakil, 'organizations', O), { name: 'Snap Me Studio' }));
await t('akun tambahan tambah akses Manager', false, () => updateDoc(doc(wakil, 'organizations', O), { ownerEmails: ['wakil@x.com', 'teman@x.com'] }));
await t('akun tambahan jadikan dirinya owner utama', false, () => updateDoc(doc(wakil, 'organizations', O), { ownerId: 'wakil' }));
await t('akun tambahan tidak bisa baca org lain', false, () => getDoc(doc(wakil, 'organizations', 'org2')));
await t('owner utama tambah akses Manager', true, () => updateDoc(doc(owner, 'organizations', O), { ownerEmails: ['wakil@x.com', 'teman@x.com'] }));
await t('owner utama hapus akses Manager', true, () => updateDoc(doc(owner, 'organizations', O), { ownerEmails: ['teman@x.com'] }));
await t('akses dihapus: akun tambahan tertolak', false, () => getDoc(doc(wakil, `organizations/${O}/bookings/b1`)));

// ----- Log aplikasi (Snapme_Desktop/docs/RENCANA_LOG_APLIKASI.md §7.3, §8.3) -----
await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  // Uji sebelumnya menonaktifkan akun studio; bagian ini butuh akun studio aktif
  await updateDoc(doc(db, 'studioAccounts', 'studio@x.com'), { active: true });
  await setDoc(doc(db, `organizations/${O}/appLogs/pc_a_1`), { managerId: 'm1', event: 'sistem.app_start', machineId: 'pc_a', seq: 1 });
  await setDoc(doc(db, `organizations/${O}/appLogs/pc_z_1`), { managerId: 'm2', event: 'sistem.app_start', machineId: 'pc_z', seq: 1 });
  await setDoc(doc(db, `organizations/${O}/devices/pc_z`), { managerId: 'm2', machineName: 'PC cabang 2' });
});
let logSeq = 100;
const ts = (ms) => Timestamp.fromMillis(ms);
const logDoc = (over = {}) => {
  const seq = over.seq ?? (logSeq += 1);
  const at = Date.now() - 60000;
  const base = {
    type: 'activity', level: 'info', category: 'sistem', event: 'sistem.app_start', status: null, opId: null,
    message: 'Aplikasi dibuka (versi 3.0.2)', context: { version: '3.0.2' }, subject: null, source: 'auto', count: 1,
    seq, machineId: 'pc_a', machineName: 'PC Kasir', appVersion: '3.0.2', managerId: 'm1', studioEmail: 'studio@x.com',
    occurredAt: ts(at), firstAt: ts(at), lastAt: ts(at), createdAt: serverTimestamp(), expireAt: ts(at + 30 * DAY),
  };
  const data = { ...base, ...over };
  for (const k of Object.keys(data)) if (data[k] === undefined) delete data[k];
  return { id: over.id || `${data.machineId}_${seq}`, data };
};
const errDoc = (over = {}) => logDoc({ type: 'error', level: 'error', category: 'crash', event: 'crash.renderer', message: 'Error di halaman Kasir: x', context: { page: 'Kasir', error: 'x' }, source: 'user', expireAt: undefined, fingerprint: 'crash.renderer:abc', ...over });
const writeLog = (fs_, { id, data }) => setDoc(doc(fs_, `organizations/${O}/appLogs/${id}`), data);
const opLog = (status, opId, extra = {}) => logDoc({ category: 'wa', event: 'wa.contact_save', status, opId, message: 'Kontak Ani tersimpan di WhatsApp', context: { name: 'Ani' }, source: 'user', ...extra });

await t('studio tambah log aktivitas', true, () => writeLog(studio, logDoc()));
await t('studio tambah log error (tanpa expireAt)', true, () => writeLog(studio, errDoc()));
await t('studio tambah hasil operasi dengan opId', true, () => writeLog(studio, opLog('succeeded', 'op1', { subject: { kind: 'chat', id: '6281****7890@c.us', name: 'Ani' } })));
await t('studio tambah log batch', true, () => {
  const b = writeBatch(studio);
  for (let i = 0; i < 3; i++) { const l = logDoc(); b.set(doc(studio, `organizations/${O}/appLogs/${l.id}`), l.data); }
  return b.commit();
});
await t('studio daftar log (list)', false, () => getDocs(collection(studio, `organizations/${O}/appLogs`)));
await t('studio cek log cabangnya (get)', true, () => getDoc(doc(studio, `organizations/${O}/appLogs/pc_a_1`)));
await t('studio cek log yang belum ada (get)', true, () => getDoc(doc(studio, `organizations/${O}/appLogs/pc_a_99999`)));
await t('studio baca log cabang lain', false, () => getDoc(doc(studio, `organizations/${O}/appLogs/pc_z_1`)));
await t('studio tulis ulang log yang sudah ada', false, () => writeLog(studio, logDoc({ seq: 1 })));
await t('studio ubah log', false, () => updateDoc(doc(studio, `organizations/${O}/appLogs/pc_a_1`), { message: 'diganti' }));
await t('studio hapus log', false, () => deleteDoc(doc(studio, `organizations/${O}/appLogs/pc_a_1`)));
await t('studio log atas nama cabang lain', false, () => writeLog(studio, logDoc({ managerId: 'm2' })));
await t('studio log dengan email akun lain', false, () => writeLog(studio, logDoc({ studioEmail: 'lain@x.com' })));
await t('studio log id tidak cocok machineId_seq', false, () => writeLog(studio, logDoc({ id: 'pc_a_abc' })));
await t('studio log field tambahan', false, () => writeLog(studio, logDoc({ hacked: true })));
await t('studio log tanpa field wajib', false, () => writeLog(studio, logDoc({ source: undefined })));
await t('studio log event tidak sah', false, () => writeLog(studio, logDoc({ event: 'Sistem.App', category: 'Sistem' })));
await t('studio log kategori tidak cocok event', false, () => writeLog(studio, logDoc({ category: 'kasir' })));
await t('studio log kalimat kosong', false, () => writeLog(studio, logDoc({ message: '' })));
await t('studio log kalimat > 500', false, () => writeLog(studio, logDoc({ message: 'x'.repeat(501) })));
await t('studio log status asing', false, () => writeLog(studio, opLog('delivered', 'op2')));
await t('studio log hasil tanpa opId', false, () => writeLog(studio, opLog('succeeded', null)));
await t('studio log opId tanpa status', false, () => writeLog(studio, logDoc({ opId: 'op3' })));
await t('studio log sumber asing', false, () => writeLog(studio, logDoc({ source: 'hacker' })));
await t('studio log subject jenis asing', false, () => writeLog(studio, logDoc({ subject: { kind: 'x', id: '1', name: 'a' } })));
await t('studio log count 0', false, () => writeLog(studio, logDoc({ count: 0 })));
await t('studio aktivitas tanpa expireAt', false, () => writeLog(studio, logDoc({ expireAt: undefined })));
await t('studio aktivitas disimpan 60 hari', false, () => writeLog(studio, logDoc({ expireAt: ts(Date.now() + 60 * DAY) })));
await t('studio error dengan expireAt (harus disimpan terus)', false, () => writeLog(studio, errDoc({ expireAt: ts(Date.now() + 30 * DAY) })));
await t('studio error tanpa sidik jari', false, () => writeLog(studio, errDoc({ fingerprint: undefined })));
await t('studio log waktu di masa depan', false, () => { const f = Date.now() + 2 * 3600000; return writeLog(studio, logDoc({ occurredAt: ts(f), firstAt: ts(f), lastAt: ts(f), expireAt: ts(f + 30 * DAY) })); });
await t('studio log waktu 100 hari lalu', false, () => { const p = Date.now() - 100 * DAY; return writeLog(studio, logDoc({ occurredAt: ts(p), firstAt: ts(p), lastAt: ts(p), expireAt: ts(p + 30 * DAY) })); });
await t('studio log createdAt jam PC (bukan server)', false, () => writeLog(studio, logDoc({ createdAt: ts(Date.now()) })));
await t('studio log firstAt setelah lastAt', false, () => writeLog(studio, errDoc({ firstAt: ts(Date.now()), lastAt: ts(Date.now() - 3600000) })));
await t('studio nonaktif tambah log', false, () => writeLog(off, logDoc({ studioEmail: 'off@x.com' })));
await t('orang lain tambah log', false, () => writeLog(stranger, logDoc({ studioEmail: 'random@gmail.com' })));
await t('owner daftar log', true, () => getDocs(query(collection(owner, `organizations/${O}/appLogs`), where('type', '==', 'activity'))));
await t('owner ubah log', false, () => updateDoc(doc(owner, `organizations/${O}/appLogs/pc_a_1`), { message: 'diganti' }));
await t('owner hapus log', true, () => deleteDoc(doc(owner, `organizations/${O}/appLogs/pc_z_1`)));
await t('orang lain baca log', false, () => getDoc(doc(stranger, `organizations/${O}/appLogs/pc_a_1`)));

const device = (over = {}) => ({ machineName: 'PC Kasir', managerId: 'm1', studioEmail: 'studio@x.com', appVersion: '3.0.2', lastSeen: serverTimestamp(), isWaHost: true, waConnected: true, logsQueued: 0, ...over });
await t('studio tulis kondisi PC-nya', true, () => setDoc(doc(studio, `organizations/${O}/devices/pc_a`), device()));
await t('studio kondisi PC lastSeen jam PC', false, () => setDoc(doc(studio, `organizations/${O}/devices/pc_a`), device({ lastSeen: ts(Date.now()) })));
await t('studio kondisi PC field tambahan', false, () => setDoc(doc(studio, `organizations/${O}/devices/pc_a`), device({ hacked: 1 })));
await t('studio kondisi PC cabang lain', false, () => setDoc(doc(studio, `organizations/${O}/devices/pc_b`), device({ managerId: 'm2' })));
await t('studio timpa PC milik cabang lain', false, () => setDoc(doc(studio, `organizations/${O}/devices/pc_z`), device()));
await t('owner baca kondisi PC', true, () => getDocs(collection(owner, `organizations/${O}/devices`)));
await t('orang lain baca kondisi PC', false, () => getDocs(collection(stranger, `organizations/${O}/devices`)));
await t('owner tandai error ditangani', true, () => setDoc(doc(owner, `organizations/${O}/logIssues/crash.renderer:abc`), { resolvedAt: serverTimestamp(), resolvedBy: 'owner@x.com' }));
await t('studio tandai error ditangani', false, () => setDoc(doc(studio, `organizations/${O}/logIssues/crash.renderer:abc`), { resolvedAt: serverTimestamp() }));
await t('studio baca status error', false, () => getDoc(doc(studio, `organizations/${O}/logIssues/crash.renderer:abc`)));

// ----- Mesin absensi sidik jari (ditulis Cloud Function, rules hanya untuk klien) -----
await env.withSecurityRulesDisabled(async (ctx) => {
  await setDoc(doc(ctx.firestore(), `organizations/${O}/attendanceDevices/d1`), { name: 'Mesin', managerId: 'm1', keyHash: 'x', fingers: {}, command: null });
  await setDoc(doc(ctx.firestore(), `organizations/${O}/attendanceScans/d1_a`), { staffId: 's1', result: 'in' });
  await setDoc(doc(ctx.firestore(), 'iotPairings/123456'), { deviceId: 'd2' });
});
await t('owner baca mesin absensi cabang', true, () => getDocs(query(collection(owner, `organizations/${O}/attendanceDevices`), where('managerId', '==', 'm1'))));
await t('owner kirim perintah registrasi', true, () => updateDoc(doc(owner, `organizations/${O}/attendanceDevices/d1`), { command: { id: 'c1', status: 'pending' } }));
await t('owner buat mesin absensi tanpa function', false, () => setDoc(doc(owner, `organizations/${O}/attendanceDevices/d9`), { name: 'Palsu' }));
await t('studio baca mesin absensi', false, () => getDoc(doc(studio, `organizations/${O}/attendanceDevices/d1`)));
await t('studio ubah mesin absensi', false, () => updateDoc(doc(studio, `organizations/${O}/attendanceDevices/d1`), { name: 'x' }));
await t('studio baca hasil scan', true, () => getDocs(query(collection(studio, `organizations/${O}/attendanceScans`), limit(10))));
await t('studio palsukan hasil scan', false, () => setDoc(doc(studio, `organizations/${O}/attendanceScans/d1_b`), { result: 'in' }));
await t('orang lain baca hasil scan', false, () => getDoc(doc(stranger, `organizations/${O}/attendanceScans/d1_a`)));
await t('owner baca ID alat yang belum terhubung', false, () => getDoc(doc(owner, 'iotPairings/123456')));
await t('owner lepas mesin absensi', true, () => deleteDoc(doc(owner, `organizations/${O}/attendanceDevices/d1`)));

// ----- Owner baru menebus kode owner (Snapme Manager) -----
await t('owner baru: tebus kode + buat organisasi (batch)', true, () => {
  const b = writeBatch(newOwner);
  b.update(doc(newOwner, 'inviteCodes', 'OWN-AAA-111'), { status: 'claimed', claimedBy: 'newowner', claimedAt: 'x', orgId: 'orgBaru' });
  b.set(doc(newOwner, 'organizations', 'orgBaru'), { ownerId: 'newowner', name: 'Studio Baru', inviteCode: 'OWN-AAA-111' });
  return b.commit();
});
await t('kode yang sudah ditebus tidak bisa dipakai lagi', false, () => {
  const b = writeBatch(stranger);
  b.update(doc(stranger, 'inviteCodes', 'OWN-AAA-111'), { status: 'claimed', claimedBy: 'rnd', claimedAt: 'y', orgId: 'orgY' });
  b.set(doc(stranger, 'organizations', 'orgY'), { ownerId: 'rnd', name: 'Y', inviteCode: 'OWN-AAA-111' });
  return b.commit();
});

// ----- Admin (Snapme_Developer_Web) -----
await t('admin daftar semua user', true, () => getDocs(collection(admin, 'users')));
await t('admin buat kode owner', true, () => setDoc(doc(admin, 'inviteCodes', 'OWN-BBB-222'), { role: 'owner', status: 'available' }));

console.log(`Firestore rules: LULUS ${pass} / ${pass + fails.length}`);
fails.forEach((f) => console.log('  ✗', f));
await env.cleanup();
process.exit(fails.length ? 1 : 0);
