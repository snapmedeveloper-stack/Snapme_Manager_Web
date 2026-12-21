import { useEffect, useId, useState } from 'react';
import { Fingerprint, Plus, Unplug } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Modal, useConfirm, useToast } from '../ui';
import { formatShortId, isOnline, pairDevice, retryUpdate, unpairDevice } from './fingerprintData';

const SHORT_ID = /^\d{6}$/;

/** Isi ID dari layar alat dan namanya. */
function PairDeviceForm({ user, orgId, managerId, onClose }) {
  const formId = useId();
  const toast = useToast();
  const [shortId, setShortId] = useState('');
  const [name, setName] = useState('Mesin absensi');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!SHORT_ID.test(shortId) || busy) return;
    setBusy(true);
    setError('');
    try {
      await pairDevice({ user, orgId, managerId, shortId, name });
      toast.success('Alat terhubung', 'Sekarang sidik jari staff bisa diregistrasi.');
      onClose();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      size="sm"
      title="Hubungkan mesin absensi"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Batal</Button>
          <Button type="submit" form={formId} variant="primary" loading={busy} disabled={!SHORT_ID.test(shortId)}>
            Hubungkan
          </Button>
        </>
      }
    >
      <form id={formId} className="form-stack" onSubmit={handleSubmit}>
        <div className="form-group">
          <label htmlFor={`${formId}-id`}>ID di layar alat</label>
          <input
            id={`${formId}-id`}
            className={`input num${error ? ' is-error' : ''}`}
            inputMode="numeric"
            autoComplete="off"
            placeholder="6 angka"
            value={shortId}
            onChange={(e) => {
              setShortId(e.target.value.replace(/\D/g, '').slice(0, 6));
              setError('');
            }}
          />
          {error ? (
            <span className="form-error">{error}</span>
          ) : (
            <span className="form-hint">ID muncul setelah alat terhubung ke WiFi, dan tidak berubah.</span>
          )}
        </div>
        <div className="form-group">
          <label htmlFor={`${formId}-name`}>Nama alat</label>
          <input
            id={`${formId}-name`}
            className="input"
            maxLength={40}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      </form>
    </Modal>
  );
}

/** Alat menolak versi terbaru dan menunggu "Coba lagi". */
const updateFailed = ({ update, updateVersion }) =>
  Boolean(updateVersion) && update?.status === 'failed' && update.version === updateVersion;

/** Status firmware satu alat. Tidak menampilkan apa pun kalau sudah versi terbaru. */
function FirmwareBadge({ device }) {
  if (!device.updateVersion) return null;
  if (updateFailed(device)) return <Badge tone="danger">Gagal diperbarui</Badge>;
  if (device.update?.status === 'downloading') return <Badge tone="accent">Memperbarui</Badge>;
  return <Badge tone="accent">Segera diperbarui ke {device.updateVersion}</Badge>;
}

/** Mesin absensi sidik jari di cabang ini: status tersambung, hubungkan alat baru, lepaskan alat. */
export default function FingerprintDeviceCard({ user, orgId, managerId, devices, error, onRetry }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [pairing, setPairing] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);

  const handleUnpair = async (device) => {
    const ok = await confirm({
      title: `Lepaskan ${device.name}?`,
      message:
        'Alat berhenti mencatat absen, dan semua staff harus registrasi sidik jari lagi bila alat dihubungkan ulang.',
      confirmText: 'Lepaskan',
      destructive: true,
    });
    if (!ok) return;
    try {
      await unpairDevice(orgId, device.id);
    } catch (err) {
      toast.error('Gagal melepaskan alat', err.message, { persistent: true });
    }
  };

  const handleRetryUpdate = async (device) => {
    try {
      await retryUpdate(orgId, device.id);
    } catch (err) {
      toast.error('Gagal meminta pembaruan', err.message, { persistent: true });
    }
  };

  return (
    <Card
      title={
        <>
          <Fingerprint size={18} aria-hidden="true" />
          Mesin absensi
        </>
      }
      description="Staff menempelkan jari untuk absen masuk dan pulang."
      actions={
        devices.length > 0 && (
          <Button size="sm" icon={Plus} onClick={() => setPairing(true)}>
            Tambah
          </Button>
        )
      }
    >
      {error ? (
        <EmptyState
          icon={Fingerprint}
          title="Mesin absensi gagal dimuat"
          description={`Alat yang sudah terhubung tidak hilang. ${error.message}`}
          action={<Button onClick={onRetry}>Coba lagi</Button>}
        />
      ) : devices.length === 0 ? (
        <EmptyState
          icon={Fingerprint}
          title="Belum ada mesin absensi"
          description="Nyalakan alat, sambungkan ke WiFi, lalu masukkan ID yang tampil di layarnya."
          action={
            <Button variant="primary" icon={Plus} onClick={() => setPairing(true)}>
              Hubungkan alat
            </Button>
          }
        />
      ) : (
        <ul className="tim-list">
          {devices.map((device) => (
            <li key={device.id} className="tim-row">
              <div className="tim-row-main">
                <span className="tim-row-title">{device.name}</span>
                <span className="tim-row-meta">
                  {device.shortId && `ID ${formatShortId(device.shortId)} · `}
                  {Object.keys(device.fingers || {}).length} sidik jari terdaftar
                </span>
                {device.firmware && <span className="tim-row-meta">Firmware {device.firmware}</span>}
                {updateFailed(device) && <span className="form-error">{device.update.message}</span>}
                <span className="tim-row-badges">
                  {isOnline(device, now) ? <Badge tone="success">Online</Badge> : <Badge tone="warning">Offline</Badge>}
                  <FirmwareBadge device={device} />
                </span>
              </div>
              {updateFailed(device) && (
                <Button size="sm" onClick={() => handleRetryUpdate(device)}>
                  Coba lagi
                </Button>
              )}
              <Button
                variant="ghost"
                iconOnly
                icon={Unplug}
                aria-label={`Lepaskan ${device.name}`}
                onClick={() => handleUnpair(device)}
              />
            </li>
          ))}
        </ul>
      )}
      {pairing && <PairDeviceForm user={user} orgId={orgId} managerId={managerId} onClose={() => setPairing(false)} />}
    </Card>
  );
}
