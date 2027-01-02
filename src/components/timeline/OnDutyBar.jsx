import { UserCheck } from 'lucide-react';
import { Badge } from '../ui';
import { dutyMinutes, formatElapsed, isOnDuty } from '../../utils/attendance';
import { useTodayRecords } from '../tim/useTodayRecords';

/**
 * Staff yang sedang jaga sekarang (hanya lihat): absen masuk di mesin sidik jari atau dipilih di Tim → Absensi.
 * managerId kosong (owner melihat semua cabang) = semua cabang.
 */
export default function OnDutyBar({ orgId, managerId }) {
  // Lama jaga bertambah sendiri; hanya komponen ini yang dirender ulang, bukan seluruh Timeline
  const { now, records } = useTodayRecords(orgId, managerId);
  if (!records) return null;
  const onDuty = records.filter(isOnDuty).sort((a, b) => a.start.localeCompare(b.start));
  return (
    <div className="tl-duty" aria-label="Staff yang sedang jaga">
      <span className="tl-duty-label">
        <UserCheck size={14} aria-hidden="true" />
        Jaga
      </span>
      {onDuty.length === 0 ? (
        <span className="tl-duty-empty">Belum ada yang jaga</span>
      ) : (
        onDuty.map((r) => (
          <Badge key={r.id} tone="accent">
            {r.staffName} ·{' '}
            <span className="num">
              {r.start}, {formatElapsed(dutyMinutes(r, now))}
            </span>
          </Badge>
        ))
      )}
    </div>
  );
}
