import { useEffect, useState } from 'react';
import { CircleCheck, CircleX, Fingerprint, Trash2 } from 'lucide-react';
import { Button, Modal, Select, Spinner, useConfirm, useToast } from '../ui';
import { FINGER_KINDS, cancelEnroll, deleteFinger, fingersOf, setFingerKind, startEnroll } from './fingerprintData';

/** Tanpa kabar dari alat selama ini, registrasi dianggap gagal. */
const NO_REPLY_MS = 45000;

const STEP_TEXT = {
  pending: 'Menghubungi alat…',
  place: 'Tempelkan jari di alat',
  lift: 'Angkat jari',
  again: 'Tempelkan jari yang sama sekali lagi',
  done: 'Sidik jari terdaftar',
};

/** Registrasi dan hapus sidik jari satu staff. Langkah di alat tampil langsung di sini (device.command.status). */
export default function FingerprintDialog({ orgId, person, devices, onClose }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [deviceId, setDeviceId] = useState(devices[0]?.id || '');
  const [commandId, setCommandId] = useState(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const device = devices.find((d) => d.id === deviceId);
  const fingers = fingersOf(devices, person.id);
  const missingKind = FINGER_KINDS.find((k) => !fingers.some((f) => f.kind === k.value))?.value || 'in';
  const [chosenKind, setChosenKind] = useState(null);
  const kind = chosenKind || missingKind; // bawaan: label yang belum dimiliki staff ini

  const command = commandId && device?.command?.id === commandId ? device.command : null;
  const status = command?.status || null;
  const running = !error && ['pending', 'place', 'lift', 'again'].includes(status);
  const problem =
    error ||
    (status === 'failed' && (command.message || 'Registrasi gagal.')) ||
    (commandId && !device && 'Alat dilepas.');

  useEffect(() => {
    if (!running) return undefined;
    const timer = setTimeout(() => {
      setError('Alat tidak merespons. Pastikan alat menyala dan layarnya tidak bertuliskan OFFLINE.');
      cancelEnroll(orgId, deviceId).catch((err) => console.error('[Sidik jari] Gagal membatalkan registrasi', err));
    }, NO_REPLY_MS);
    return () => clearTimeout(timer);
  }, [running, status, orgId, deviceId]);

  const start = async () => {
    setError('');
    setStarting(true);
    try {
      setCommandId(await startEnroll(orgId, deviceId, person, kind));
      setChosenKind(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  };

  const relabel = async ({ device: owner, slot }, value) => {
    try {
      await setFingerKind(orgId, owner.id, slot, value);
    } catch (err) {
      toast.error('Gagal mengganti label jari', err.message, { persistent: true });
    }
  };

  const close = () => {
    if (running) {
      cancelEnroll(orgId, deviceId).catch((err) => console.error('[Sidik jari] Gagal membatalkan registrasi', err));
    }
    onClose();
  };

  const remove = async ({ device: owner, slot }) => {
    const ok = await confirm({
      title: 'Hapus sidik jari?',
      message: `${person.name} tidak bisa lagi absen dengan jari ini di ${owner.name}.`,
      confirmText: 'Hapus',
      destructive: true,
    });
    if (!ok) return;
    try {
      await deleteFinger(orgId, owner.id, slot);
    } catch (err) {
      toast.error('Gagal menghapus sidik jari', err.message, { persistent: true });
    }
  };

  return (
    <Modal
      open
      size="sm"
      title={`Sidik jari · ${person.name}`}
      onClose={close}
      closeOnOverlay={!running}
      footer={
        <>
          <Button onClick={close}>{running ? 'Batalkan' : 'Tutup'}</Button>
          {!running && (
            <Button variant="primary" icon={Fingerprint} onClick={start} loading={starting} disabled={!device}>
              {problem ? 'Coba lagi' : fingers.length ? 'Tambah jari' : 'Mulai registrasi'}
            </Button>
          )}
        </>
      }
    >
      <div className="form-stack">
        {devices.length > 1 && (
          <div className="form-group">
            <label htmlFor="sidik-alat">Alat</label>
            <Select id="sidik-alat" value={deviceId} onChange={setDeviceId} disabled={running}>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          </div>
        )}

        {!running && (
          <div className="form-group">
            <label htmlFor="sidik-label">Jari yang didaftarkan untuk</label>
            <Select id="sidik-label" value={kind} onChange={setChosenKind}>
              {FINGER_KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  Absen {k.label.toLowerCase()}
                </option>
              ))}
            </Select>
          </div>
        )}

        {running || status === 'done' || problem ? (
          <div className="tim-finger-step" role="status" aria-live="polite">
            {problem ? (
              <CircleX size={32} className="is-danger" aria-hidden="true" />
            ) : status === 'done' ? (
              <CircleCheck size={32} className="is-success" aria-hidden="true" />
            ) : status === 'pending' ? (
              <Spinner size="lg" />
            ) : (
              <Fingerprint size={32} className="is-accent" aria-hidden="true" />
            )}
            <strong>{problem || STEP_TEXT[status]}</strong>
            {!problem && status === 'pending' && <span className="form-hint">Biasanya kurang dari 10 detik.</span>}
          </div>
        ) : (
          <p className="form-hint">
            Minta {person.name} berdiri di depan alat, lalu mulai. Daftarkan minimal dua jari berbeda: satu untuk
            absen masuk, satu untuk absen pulang.
          </p>
        )}

        {fingers.length > 0 && (
          <ul className="tim-list">
            {fingers.map((finger, index) => (
              <li key={`${finger.device.id}-${finger.slot}`} className="tim-row">
                <div className="tim-row-main">
                  <span className="tim-row-title">Jari {index + 1}</span>
                  <span className="tim-row-meta">{finger.device.name}</span>
                </div>
                <Select
                  value={finger.kind}
                  aria-label={`Label jari ${index + 1}`}
                  disabled={running}
                  onChange={(value) => relabel(finger, value)}
                >
                  {!finger.kind && (
                    <option value="" disabled>
                      Pilih label
                    </option>
                  )}
                  {FINGER_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </Select>
                <Button
                  variant="ghost"
                  iconOnly
                  icon={Trash2}
                  aria-label={`Hapus jari ${index + 1}`}
                  disabled={running}
                  onClick={() => remove(finger)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
