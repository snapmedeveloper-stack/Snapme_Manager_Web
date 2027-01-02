import { useEffect, useState } from 'react';
import { onSnapshot, query, where } from 'firebase/firestore';
import { activeRecords } from '../../utils/attendance';
import { getLocalDateString } from '../../utils/format';
import { studioNow } from '../../utils/studioTime';
import { attendanceCollection } from './timData';

const CLOCK_MS = 30000;

/**
 * Catatan kerja hari ini (tanpa yang dihapus), dipantau langsung. managerId kosong = semua cabang.
 * now = jam studio (WITA), diperbarui tiap 30 detik supaya lama jaga bertambah sendiri dan tanggalnya berganti lewat
 * tengah malam. records: null selama memuat; failed: pemantauan gagal, jadi siapa yang jaga tidak diketahui.
 */
export function useTodayRecords(orgId, managerId) {
  const [now, setNow] = useState(studioNow);
  const [state, setState] = useState({ key: null, records: null, failed: false });
  const today = getLocalDateString(now);
  const key = `${orgId}/${managerId || ''}/${today}`;

  useEffect(() => {
    const timer = setInterval(() => setNow(studioNow()), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!orgId) return undefined;
    return onSnapshot(
      query(attendanceCollection(orgId), where('date', '==', today)),
      (snap) => {
        const records = activeRecords(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
        setState({ key, records: records.filter((r) => !managerId || r.managerId === managerId), failed: false });
      },
      (err) => {
        console.error('[Jaga] Gagal memuat catatan kerja hari ini', err);
        setState({ key, records: [], failed: true });
      },
    );
  }, [orgId, managerId, today, key]);

  const isCurrent = state.key === key;
  return { today, now, records: isCurrent ? state.records : null, failed: isCurrent && state.failed };
}
