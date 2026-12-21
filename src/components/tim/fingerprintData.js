// Mesin absensi sidik jari (Snapme_IoT_Absensi_Fingerprint). Alat dihubungkan lewat Cloud Function attendanceDevice
// (functions/attendanceDevice.js, di sana juga bentuk datanya); perintah registrasi & hapus ditulis langsung di sini.
import { useEffect, useState } from 'react';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  increment,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db } from '../../firebase';

const FUNCTION_URL = 'https://asia-southeast2-snapme-database.cloudfunctions.net/attendanceDevice';
/** Alat menyapa tiap 10 detik, tetapi lastSeen hanya ditulis tiap 2 menit. */
const ONLINE_MS = 5 * 60 * 1000;

const devicesCollection = (orgId) => collection(db, 'organizations', orgId, 'attendanceDevices');
const deviceRef = (orgId, deviceId) => doc(devicesCollection(orgId), deviceId);

/** Mesin absensi satu cabang: { devices, loaded, error, retry }. Firestore menghentikan listener yang ditolak. */
export function useFingerprintDevices(orgId, managerId) {
  const key = `${orgId}/${managerId}`;
  const [state, setState] = useState({ key: null, devices: [], error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!orgId || !managerId) return undefined;
    return onSnapshot(
      query(devicesCollection(orgId), where('managerId', '==', managerId)),
      (snap) => setState({ key, devices: snap.docs.map((d) => ({ id: d.id, ...d.data() })), error: null }),
      (err) => {
        console.error('[Sidik jari] Gagal memuat mesin absensi', err);
        setState({ key, devices: [], error: err });
      },
    );
  }, [orgId, managerId, key, attempt]);
  const loaded = state.key === key;
  return {
    devices: loaded ? state.devices : [],
    loaded,
    error: loaded ? state.error : null,
    retry: () => setAttempt((n) => n + 1),
  };
}

/** Label jari: jari masuk hanya untuk absen masuk, jari pulang hanya untuk absen pulang (functions/scanRules.js). */
export const FINGER_KINDS = [
  { value: 'in', label: 'Masuk' },
  { value: 'out', label: 'Pulang' },
];

export const isOnline = (device, now) => now - (device.lastSeen?.toMillis() || 0) < ONLINE_MS;

/** Sidik jari seorang staff di semua alat cabang: [{ device, slot, kind }]. */
export const fingersOf = (devices, staffId) =>
  devices.flatMap((device) =>
    Object.entries(device.fingers || {})
      .filter(([, f]) => f.staffId === staffId)
      .map(([slot, f]) => ({ device, slot, kind: f.kind || '' })),
  );

/** ID alat seperti di layarnya: "482 913". */
export const formatShortId = (shortId) => `${shortId.slice(0, 3)} ${shortId.slice(3)}`;

/** Hubungkan alat dengan ID 6 angka di layarnya. Melempar Error dengan pesan yang bisa ditampilkan. */
export async function pairDevice({ user, orgId, managerId, shortId, name }) {
  const response = await fetch(FUNCTION_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken()}` },
    body: JSON.stringify({ action: 'pair', orgId, managerId, shortId, name }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Server error: ${response.status}`);
  }
}

/** Minta alat merekam sidik jari staff. Mengembalikan id perintah untuk diikuti lewat device.command. */
export async function startEnroll(orgId, deviceId, person, kind) {
  const id = crypto.randomUUID();
  await updateDoc(deviceRef(orgId, deviceId), {
    command: {
      id,
      staffId: person.id,
      staffName: person.name,
      kind,
      status: 'pending',
      message: '',
      requestedAt: serverTimestamp(),
    },
  });
  return id;
}

export const cancelEnroll = (orgId, deviceId) =>
  updateDoc(deviceRef(orgId, deviceId), { 'command.status': 'cancelled' });

/** Ganti label jari. Alat mengambil daftar barunya begitu melihat fingersRev berubah. */
export const setFingerKind = (orgId, deviceId, slot, kind) =>
  updateDoc(deviceRef(orgId, deviceId), { [`fingers.${slot}.kind`]: kind, fingersRev: increment(1) });

/** Alat menghapusnya dari sensor begitu melihat fingersRev berubah. */
export const deleteFinger = (orgId, deviceId, slot) =>
  updateDoc(deviceRef(orgId, deviceId), { [`fingers.${slot}`]: deleteField(), fingersRev: increment(1) });

/** Firmware baru dipasang alat dengan sendirinya. Yang gagal baru dicoba lagi setelah catatannya dikosongkan. */
export const retryUpdate = (orgId, deviceId) => updateDoc(deviceRef(orgId, deviceId), { update: null });

export const unpairDevice = (orgId, deviceId) => deleteDoc(deviceRef(orgId, deviceId));
