import { useEffect, useState } from 'react';
import { CircleCheck, CircleX, Fingerprint, Trash2 } from 'lucide-react';
import { Button, Modal, Select, Spinner, useConfirm, useToast } from '../ui';
import {
  FINGER_KINDS,
  FINGER_NAMES,
  MAX_FINGERS,
  MAX_FINGERS_PER_KIND,
  cancelEnroll,
  deleteFinger,
  fingerNameOf,
  fingersOf,
  kindCounts,
  setFingerKind,
  setFingerName,
  startEnroll,
} from './fingerprintData';

/** Tanpa kabar dari alat selama ini, registrasi dianggap gagal. */
const NO_REPLY_MS = 45000;

const stepText = (status, fingerLabel) =>
  ({
    pending: 'Menghubungi alat…',
    place: `Tempelkan ${fingerLabel || 'jari'} di alat`,
    lift: 'Angkat jari',
    again: `Tempelkan ${fingerLabel || 'jari yang sama'} sekali lagi`,
    done: `${fingerLabel ? `${fingerLabel[0].toUpperCase()}${fingerLabel.slice(1)}` : 'Sidik jari'} terdaftar`,
  })[status];

/**
 * Registrasi dan hapus sidik jari satu staff. Sebelum mulai, pilih untuk absen apa (masuk/pulang) dan jari mana;
 * maksimal 4 jari per staff: 2 masuk + 2 pulang. Langkah di alat tampil langsung di sini (device.command.status).
 */
export default function FingerprintDialog({ orgId, person, devices, onClose }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [deviceId, setDeviceId] = useState(devices[0]?.id || '');
  const [commandId, setCommandId] = useState(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [chosenKind, setChosenKind] = useState(null);
  const [chosenFinger, setChosenFinger] = useState(null);
  const device = devices.find((d) => d.id === deviceId);
  const fingers = fingersOf(devices, person.id);
  const counts = kindCounts(fingers);
  const isFull = fingers.length >= MAX_FINGERS;
  const isKindFull = (value) => counts[value] >= MAX_FINGERS_PER_KIND;

  // Bawaan: label yang jarinya paling sedikit (masuk dulu bila sama), lalu jari pertama yang belum terdaftar
  const openKinds = FINGER_KINDS.filter((k) => !isKindFull(k.value));
  const defaultKind = [...openKinds].sort((a, b) => counts[a.value] - counts[b.value])[0]?.value || '';
  const kind = chosenKind && !isKindFull(chosenKind) ? chosenKind : defaultKind;
  const usedFingers = new Set(fingers.map((f) => f.finger).filter(Boolean));
  const defaultFinger = FINGER_NAMES.find((f) => !usedFingers.has(f.value))?.value || '';
  const finger = chosenFinger && !usedFingers.has(chosenFinger) ? chosenFinger : defaultFinger;
  const canStart = !!device && !isFull && !!kind && !!finger;

  const command = commandId && device?.command?.id === commandId ? device.command : null;
  const status = command?.status || null;
  const running = !error && ['pending', 'place', 'lift', 'again'].includes(status);
  const problem =
    error ||
    (status === 'failed' && (command.message || 'Registrasi gagal.')) ||
    (commandId && !device && 'Alat dilepas.');
  const commandFinger = fingerNameOf(command?.finger).toLowerCase();

  useEffect(() => {
    if (!running) return undefined;
    const timer = setTimeout(() => {
      setError('Alat tidak merespons. Pastikan alat menyala dan layarnya tidak bertuliskan OFFLINE.');
      cancelEnroll(orgId, deviceId).catch((err) => console.error('[Sidik jari] Gagal membatalkan registrasi', err));
    }, NO_REPLY_MS);
    return () => clearTimeout(timer);
  }, [running, status, orgId, deviceId]);

  // Jari yang dipilih dicatat di sidik jari yang baru terdaftar (function alat hanya menyimpan staff & label)
  const doneSlot = status === 'done' ? command?.slot : null;
  const doneFinger = command?.finger;
  const savedFinger = doneSlot ? device?.fingers?.[doneSlot] : null;
  useEffect(() => {
    if (!doneSlot || !doneFinger || !savedFinger || savedFinger.finger) return;
    setFingerName(orgId, deviceId, doneSlot, doneFinger).catch((err) =>
      console.error('[Sidik jari] Gagal menyimpan nama jari', err),
    );
  }, [doneSlot, doneFinger, savedFinger, orgId, deviceId]);

  const start = async () => {
    setError('');
    setStarting(true);
    try {
      setCommandId(await startEnroll(orgId, deviceId, person, kind, finger));
      setChosenKind(null);
      setChosenFinger(null);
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

  const rename = async ({ device: owner, slot }, value) => {
    try {
      await setFingerName(orgId, owner.id, slot, value);
    } catch (err) {
      toast.error('Gagal mengganti nama jari', err.message, { persistent: true });
    }
  };

  const close = () => {
    if (running) {
      cancelEnroll(orgId, deviceId).catch((err) => console.error('[Sidik jari] Gagal membatalkan registrasi', err));
    }
    onClose();
  };

  const remove = async ({ device: owner, slot, finger: name }) => {
    const ok = await confirm({
      title: 'Hapus sidik jari?',
      message: `${person.name} tidak bisa lagi absen dengan ${fingerNameOf(name).toLowerCase() || 'jari ini'} di ${owner.name}.`,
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
            <Button variant="primary" icon={Fingerprint} onClick={start} loading={starting} disabled={!canStart}>
              {problem ? 'Coba lagi' : 'Mulai registrasi'}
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

        {!running && !isFull && (
          <div className="tim-finger-pick">
            <div className="form-group">
              <label htmlFor="sidik-label">Untuk absen</label>
              <Select id="sidik-label" value={kind} onChange={setChosenKind}>
                {FINGER_KINDS.map((k) => (
                  <option key={k.value} value={k.value} disabled={isKindFull(k.value)}>
                    {k.label} ({counts[k.value]}/{MAX_FINGERS_PER_KIND})
                  </option>
                ))}
              </Select>
            </div>
            <div className="form-group">
              <label htmlFor="sidik-jari">Jari</label>
              <Select id="sidik-jari" value={finger} onChange={setChosenFinger}>
                {FINGER_NAMES.map((f) => (
                  <option key={f.value} value={f.value} disabled={usedFingers.has(f.value)}>
                    {f.label}
                    {usedFingers.has(f.value) ? ' (sudah terdaftar)' : ''}
                  </option>
                ))}
              </Select>
            </div>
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
            <strong>{problem || stepText(status, commandFinger)}</strong>
            {!problem && status === 'pending' && <span className="form-hint">Biasanya kurang dari 10 detik.</span>}
          </div>
        ) : (
          <p className="form-hint">
            {isFull
              ? `${person.name} sudah punya ${MAX_FINGERS} jari (batas maksimal). Hapus salah satu untuk menggantinya.`
              : `Maksimal ${MAX_FINGERS} jari: ${MAX_FINGERS_PER_KIND} untuk absen masuk dan ${MAX_FINGERS_PER_KIND} untuk absen pulang. Pilih jarinya, minta ${person.name} berdiri di depan alat, lalu mulai.`}
          </p>
        )}

        {fingers.length > 0 && (
          <ul className="tim-list">
            {fingers.map((item, index) => (
              <li key={`${item.device.id}-${item.slot}`} className="tim-row">
                <div className="tim-row-main">
                  {item.finger ? (
                    <span className="tim-row-title">{fingerNameOf(item.finger)}</span>
                  ) : (
                    <Select
                      value=""
                      aria-label={`Nama jari ${index + 1}`}
                      disabled={running}
                      onChange={(value) => rename(item, value)}
                    >
                      <option value="" disabled>
                        Jari {index + 1}: pilih nama jari
                      </option>
                      {FINGER_NAMES.map((f) => (
                        <option key={f.value} value={f.value} disabled={usedFingers.has(f.value)}>
                          {f.label}
                        </option>
                      ))}
                    </Select>
                  )}
                  <span className="tim-row-meta">{item.device.name}</span>
                </div>
                <Select
                  value={item.kind}
                  aria-label={`Label jari ${index + 1}`}
                  disabled={running}
                  onChange={(value) => relabel(item, value)}
                >
                  {!item.kind && (
                    <option value="" disabled>
                      Pilih label
                    </option>
                  )}
                  {FINGER_KINDS.map((k) => (
                    <option key={k.value} value={k.value} disabled={k.value !== item.kind && isKindFull(k.value)}>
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
                  onClick={() => remove(item)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
