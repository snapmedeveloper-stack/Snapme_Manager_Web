import { useId, useState } from 'react';
import { CircleAlert, LogIn, LogOut, UserCheck, Users } from 'lucide-react';
import { Avatar, Button, Card, EmptyState, Modal, Spinner, TimeInput, useToast } from '../ui';
import { writeInBackground } from '../../utils/firestoreWrite';
import { studioNow } from '../../utils/studioTime';
import {
  activeRecords,
  currentTime,
  dutyMinutes,
  formatDay,
  formatElapsed,
  isOnDuty,
  minutesOf,
  overlapsRecord,
  recordRange,
  shiftMinutes,
} from '../../utils/attendance';
import { addRecord, updateRecord } from './timData';
import { useTodayRecords } from './useTodayRecords';

/** Pesan kesalahan jam mulai/selesai jaga, atau '' bila valid. record: jaga yang sedang berjalan (null = mulai jaga). */
function dutyTimeError({ time, record, person, today, records }) {
  if (minutesOf(time) === null) return 'Isi jam, contoh 09:00.';
  if (minutesOf(time) > minutesOf(currentTime(studioNow()))) return 'Jam ini belum lewat.';
  if (record) {
    if (!records.some((r) => r.id === record.id && isOnDuty(r))) return 'Jaga ini sudah selesai dicatat.';
    if (!shiftMinutes(record.start, time))
      return `Jam selesai harus setelah ${record.start}. Kalau salah pilih staff, hapus catatannya lewat kalender di bawah.`;
    return '';
  }
  // Jaga yang baru dimulai berlangsung sampai akhir hari
  const fields = { staffId: person.id, date: today, start: time, end: '23:59' };
  return overlapsRecord(records, fields) ? 'Jam ini bertumpuk dengan catatan lain milik staff ini hari ini.' : '';
}

/** Konfirmasi mulai / selesai jaga dengan jam yang bisa disesuaikan (owner sering memilih belakangan dari HP). */
function DutyTimeForm({ person, record, today, records, onSave, onClose }) {
  const formId = useId();
  const [time, setTime] = useState(() => currentTime(studioNow()));
  const [error, setError] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    const message = dutyTimeError({ time, record, person, today, records });
    if (message) setError(message);
    else onSave(time);
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      title={record ? `${person.name} selesai jaga` : `${person.name} mulai jaga`}
      footer={
        <>
          <Button onClick={onClose}>Batal</Button>
          <Button type="submit" form={formId} variant="primary">
            {record ? 'Selesai jaga' : 'Mulai jaga'}
          </Button>
        </>
      }
    >
      <form id={formId} className="form-stack" onSubmit={handleSubmit}>
        {record && <p className="form-hint num">Jaga sejak {record.start}.</p>}
        <div className="form-group">
          <label htmlFor={`${formId}-time`}>{record ? 'Jam selesai' : 'Jam mulai'}</label>
          <TimeInput
            id={`${formId}-time`}
            value={time}
            onChange={(next) => {
              setTime(next);
              setError('');
            }}
          />
          {error && (
            <span className="form-error" role="alert">
              {error}
            </span>
          )}
          {!record && <span className="form-hint">Isi jam staff datang, bukan jam Anda memilihnya.</span>}
        </div>
      </form>
    </Modal>
  );
}

/**
 * Pilih staff yang jaga hari ini dari Manager, untuk staff yang belum punya sidik jari atau saat mesin absensi
 * bermasalah. Catatannya sama dengan absen di mesin: langsung tampil di Snapme Desktop (membuka popup wajib absen,
 * penanggung jawab Kasir) dan bisa ditutup staff dengan jari pulang. Jaga sebelum hari ini yang lupa ditutup (monthRecords)
 * ikut diperingatkan, karena jamnya belum masuk Gaji. onFix(record) membuka koreksinya.
 */
export default function DutyCard({ orgId, user, managerId, staff, monthRecords, onFix }) {
  const toast = useToast();
  const { today, now, records, failed } = useTodayRecords(orgId, managerId);
  const [form, setForm] = useState(null); // null | { person, record: jaga yang diselesaikan | null }

  const openRecords = new Map((records || []).filter(isOnDuty).map((r) => [r.staffId, r]));
  // Staff yang masih jaga tetap tampil walau sudah nonaktif atau tidak ada lagi di daftar cabang ini
  const known = new Set(staff.map((s) => s.id));
  const unlisted = [...openRecords.values()].filter((r) => !known.has(r.staffId));
  const rows = [
    ...staff.filter((s) => s.active !== false || openRecords.has(s.id)),
    ...unlisted.map((r) => ({ id: r.staffId, name: r.staffName || 'Staff tidak dikenal' })),
  ].sort((a, b) => Number(openRecords.has(b.id)) - Number(openRecords.has(a.id)));
  const forgotten = activeRecords(monthRecords).filter((r) => isOnDuty(r) && r.date < today);

  const metaOf = (person) => {
    const open = openRecords.get(person.id);
    if (open) return `Sejak ${open.start} · ${formatElapsed(dutyMinutes(open, now))}`;
    const done = records.filter((r) => r.staffId === person.id).sort((a, b) => a.start.localeCompare(b.start));
    return done.length ? `Hari ini ${done.map(recordRange).join(', ')}` : 'Tidak jaga';
  };

  const handleSave = (time) => {
    const { person, record } = form;
    const fail = (err) => toast.error(`Gagal mencatat jaga ${person.name}`, err.message, { persistent: true });
    if (record) {
      writeInBackground(() => updateRecord(orgId, user, record.id, { end: time }), fail);
      toast.success(`${person.name} selesai jaga`, `Jam ${time}`);
    } else {
      const fields = { staffId: person.id, staffName: person.name, managerId, date: today, start: time, end: '' };
      writeInBackground(() => addRecord(orgId, user, fields), fail);
      toast.success(`${person.name} mulai jaga`, `Jam ${time}`);
    }
    setForm(null);
  };

  return (
    <Card
      title={
        <>
          <UserCheck size={18} aria-hidden="true" />
          Staff jaga sekarang
        </>
      }
      description="Staff absen di mesin sidik jari. Pilih di sini bila mesinnya bermasalah atau staff belum punya sidik jari."
    >
      {forgotten.map((r) => (
        <div key={r.id} className="tim-duty-forgotten">
          <span>
            {r.staffName || 'Staff'} belum absen pulang {formatDay(r.date, { short: true })} (mulai {r.start}). Jamnya belum
            dihitung di Gaji.
          </span>
          <Button size="sm" onClick={() => onFix(r)}>
            Isi jam
          </Button>
        </div>
      ))}
      {!records ? (
        <div className="page-loading">
          <Spinner />
        </div>
      ) : failed ? (
        <EmptyState
          icon={CircleAlert}
          title="Gagal memuat staff jaga"
          description="Periksa koneksi, lalu buka ulang halaman ini."
        />
      ) : rows.length === 0 ? (
        <EmptyState icon={Users} title="Belum ada staff" description="Tambahkan staff cabang ini di bagian Staff." />
      ) : (
        <ul className="tim-list">
          {rows.map((person) => {
            const record = openRecords.get(person.id) || null;
            return (
              <li key={person.id} className={`tim-row${record ? ' is-on' : ''}`}>
                <Avatar name={person.name} size={32} />
                <span className="tim-row-main">
                  <span className="tim-row-title">{person.name}</span>
                  <span className="tim-row-meta tim-duty-meta num">{metaOf(person)}</span>
                </span>
                <Button
                  variant={record ? 'default' : 'primary'}
                  icon={record ? LogOut : LogIn}
                  aria-label={`${person.name} ${record ? 'selesai' : 'mulai'} jaga`}
                  onClick={() => setForm({ person, record })}
                >
                  {record ? 'Selesai' : 'Mulai'}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {form && (
        <DutyTimeForm
          person={form.person}
          record={form.record}
          today={today}
          records={records || []}
          onSave={handleSave}
          onClose={() => setForm(null)}
        />
      )}
    </Card>
  );
}
