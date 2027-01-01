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

/** Batas per staff: 2 jari absen masuk + 2 jari absen pulang. */
export const MAX_FINGERS_PER_KIND = 2;
export const MAX_FINGERS = MAX_FINGERS_PER_KIND * FINGER_KINDS.length;

/** Jari yang bisa didaftarkan (dipilih sebelum registrasi, disimpan di fingers[slot].finger). */
export const FINGER_NAMES = [
  { value: 'r_thumb', label: 'Jempol kanan' },
  { value: 'r_index', label: 'Telunjuk kanan' },
  { value: 'r_middle', label: 'Jari tengah kanan' },
  { value: 'r_ring', label: 'Jari manis kanan' },
  { value: 'r_little', label: 'Kelingking kanan' },
  { value: 'l_thumb', label: 'Jempol kiri' },
  { value: 'l_index', label: 'Telunjuk kiri' },
  { value: 'l_middle', label: 'Jari tengah kiri' },
  { value: 'l_ring', label: 'Jari manis kiri' },
  { value: 'l_little', label: 'Kelingking kiri' },
];
export const fingerNameOf = (value) => FINGER_NAMES.find((f) => f.value === value)?.label || '';

/** Jumlah jari per label: { in, out }. Jari lama tanpa label tidak dihitung ke salah satunya. */
export const kindCounts = (fingers) => ({
  in: fingers.filter((f) => f.kind === 'in').length,
  out: fingers.filter((f) => f.kind === 'out').length,
});

export const isOnline = (device, now) => now - (device.lastSeen?.toMillis() || 0) < ONLINE_MS;

/** Sidik jari seorang staff di semua alat cabang: [{ device, slot, kind }]. */
export const fingersOf = (devices, staffId) =>
  devices.flatMap((device) =>
    Object.entries(device.fingers || {})
      .filter(([, f]) => f.staffId === staffId)
      .map(([slot, f]) => ({ device, slot, kind: f.kind || '', finger: f.finger || '' })),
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

/**
 * Minta alat merekam sidik jari staff. finger = jari yang dipilih (FINGER_NAMES), dicatat di perintah lalu di
 * fingers[slot].finger setelah selesai (saveEnrolledFinger). Mengembalikan id perintah untuk diikuti lewat device.command.
 */
export async function startEnroll(orgId, deviceId, person, kind, finger) {
  const id = crypto.randomUUID();
  await updateDoc(deviceRef(orgId, deviceId), {
    command: {
      id,
      staffId: person.id,
      staffName: person.name,
      kind,
      finger,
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

/** Ganti / isi nama jari (hanya tampilan di Manager; alat tidak memakainya, jadi fingersRev tidak naik). */
export const setFingerName = (orgId, deviceId, slot, finger) =>
  updateDoc(deviceRef(orgId, deviceId), { [`fingers.${slot}.finger`]: finger });

/** Alat menghapusnya dari sensor begitu melihat fingersRev berubah. */
export const deleteFinger = (orgId, deviceId, slot) =>
  updateDoc(deviceRef(orgId, deviceId), { [`fingers.${slot}`]: deleteField(), fingersRev: increment(1) });

/** Firmware baru dipasang alat dengan sendirinya. Yang gagal baru dicoba lagi setelah catatannya dikosongkan. */
export const retryUpdate = (orgId, deviceId) => updateDoc(deviceRef(orgId, deviceId), { update: null });

export const unpairDevice = (orgId, deviceId) => deleteDoc(deviceRef(orgId, deviceId));
