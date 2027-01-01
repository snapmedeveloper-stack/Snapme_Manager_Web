import { useId, useState } from 'react';
import { updateDoc } from 'firebase/firestore';
import { Button, Modal, useToast } from '../ui';
import { positiveInt } from '../../utils/bookingSessions';
import { writeInBackground } from '../../utils/firestoreWrite';
import { orgDoc } from './layananUtils';

/** Batas orang satu ruangan studio (maxPeople, null = tanpa batas), dipakai web booking untuk memilih ruangan yang muat. */
export default function StudioForm({ studio, orgId, onClose }) {
  const formId = useId();
  const toast = useToast();
  const [maxPeople, setMaxPeople] = useState(studio.maxPeople ? String(studio.maxPeople) : '');

  const handleSubmit = (e) => {
    e.preventDefault();
    writeInBackground(
      () => updateDoc(orgDoc(orgId, 'studios', studio.id), { maxPeople: positiveInt(maxPeople) }),
      (err) => toast.error('Gagal menyimpan ruangan', `${studio.name}: ${err.message}`, { persistent: true }),
    );
    toast.success('Ruangan disimpan', studio.name);
    onClose();
  };

  return (
    <Modal
      open
      size="sm"
      title={`Edit ${studio.name}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Batal</Button>
          <Button type="submit" form={formId} variant="primary">
            Simpan
          </Button>
        </>
      }
    >
      <form id={formId} className="form-stack" onSubmit={handleSubmit}>
        <div className="form-group">
          <label htmlFor={`${formId}-people`}>Maks. orang</label>
          <input
            id={`${formId}-people`}
            className="input"
            type="number"
            inputMode="numeric"
            min="1"
            placeholder="Kosong = tanpa batas"
            value={maxPeople}
            autoFocus
            onChange={(e) => setMaxPeople(e.target.value)}
          />
          <span className="form-hint">Web booking hanya menawarkan ruangan yang muat untuk rombongannya.</span>
        </div>
      </form>
    </Modal>
  );
}
