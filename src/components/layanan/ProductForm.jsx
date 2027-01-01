// Salinan Snapme_Desktop/src/components/layanan/ProductForm.jsx: ubah keduanya bersamaan.
import { useId, useState } from 'react';
import { addDoc, increment, updateDoc } from 'firebase/firestore';
import { Button, Modal, useToast } from '../ui';
import { writeInBackground } from '../../utils/firestoreWrite';
import ImageField from './ImageField';
import { initialLocations, isWebVisible, orgCollection, orgDoc, PRODUCT_KINDS } from './layananUtils';
import LocationPicker from './LocationPicker';
import { useImageField } from './useImageField';
import WebSwitch from './WebSwitch';

/**
 * Form tambah/edit produk (item tambahan, makanan, minuman); item = null untuk produk baru.
 * Stok makanan/minuman: saat tambah = stok awal; saat edit = stok masuk yang ditambahkan (increment).
 * Simpan tidak menunggu server (modal langsung tertutup). Unggah gambar memang ditunggu, tetapi bisa dibatalkan:
 * bila modal ditutup saat mengunggah, tidak ada yang disimpan (jadi stok tidak bertambah dua kali).
 */
export default function ProductForm({ kind, item, places, orgId, ownerId, onClose }) {
  const { collection: collectionName, label, hasStock, hasLocations, webDefault } = PRODUCT_KINDS[kind];
  const formId = useId();
  const toast = useToast();
  const imageField = useImageField({ orgId, folder: collectionName, initial: item?.image });
  const { uploading } = imageField;
  const [form, setForm] = useState(() => ({
    name: item?.name || '',
    price: item?.price != null ? String(item.price) : '',
    stock: '',
    webVisible: isWebVisible(item, webDefault),
    // Makanan/minuman tidak punya pilihan lokasi: nilai lamanya disimpan apa adanya
    locations: hasLocations
      ? initialLocations(item, places)
      : { studios: item?.studios || [], photobooths: item?.photobooths || [] },
  }));
  const set = (key) => (value) => setForm((f) => ({ ...f, [key]: value }));
  const name = form.name.trim();

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!name || uploading) return;
    const image = await imageField.upload();
    if (image === null) return; // gagal atau dibatalkan saat mengunggah: jangan simpan apa pun
    const stock = Number(form.stock) || 0;
    const fields = {
      name,
      price: Number(form.price) || 0,
      studios: form.locations.studios,
      photobooths: form.locations.photobooths,
      image,
      webVisible: form.webVisible,
    };
    writeInBackground(
      () =>
        item
          ? updateDoc(orgDoc(orgId, collectionName, item.id), { ...fields, stock: hasStock ? increment(stock) : 0 })
          : addDoc(orgCollection(orgId, collectionName), {
              ...fields,
              stock: hasStock ? stock : 0,
              archived: false,
              managerId: ownerId,
              createdAt: new Date().toISOString(),
            }),
      (err) => toast.error(`Gagal menyimpan ${label.toLowerCase()}`, `${name}: ${err.message}`, { persistent: true }),
    );
    toast.success(item ? `${label} disimpan` : `${label} ditambahkan`, name);
    onClose();
  };

  return (
    <Modal
      open
      title={item ? `Edit ${label}` : `Tambah ${label}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Batal</Button>
          <Button type="submit" form={formId} variant="primary" loading={uploading} disabled={!name}>
            {item ? 'Simpan Perubahan' : `Tambah ${label}`}
          </Button>
        </>
      }
    >
      <form id={formId} className="form-stack" onSubmit={handleSubmit}>
        <div className="form-group">
          <label htmlFor={`${formId}-name`}>Nama</label>
          <input
            id={`${formId}-name`}
            className="input"
            placeholder={kind === 'addon' ? 'cth. Extra Cetak 4R' : `Nama ${label.toLowerCase()}`}
            value={form.name}
            autoFocus
            onChange={(e) => set('name')(e.target.value)}
          />
        </div>
        <div className="lyn-form-row">
          <div className="form-group">
            <label htmlFor={`${formId}-price`}>Harga (Rp)</label>
            <input
              id={`${formId}-price`}
              className="input"
              type="number"
              min="0"
              placeholder="0"
              value={form.price}
              onChange={(e) => set('price')(e.target.value)}
            />
          </div>
          {hasStock && (
            <div className="form-group">
              <label htmlFor={`${formId}-stock`}>{item ? 'Tambah stok masuk' : 'Stok awal'}</label>
              <input
                id={`${formId}-stock`}
                className="input"
                type="number"
                placeholder="0"
                value={form.stock}
                onChange={(e) => set('stock')(e.target.value)}
              />
              {item && <span className="form-hint">Stok sekarang {item.stock || 0}. Kosongkan bila tidak ada.</span>}
            </div>
          )}
        </div>
        <ImageField label="Gambar" field={imageField} />
        <WebSwitch
          checked={form.webVisible}
          onChange={set('webVisible')}
          hint={
            hasStock
              ? 'Ditawarkan di web booking hanya selama stoknya masih ada.'
              : 'Nyalakan bila customer boleh memilih item ini sendiri di web booking.'
          }
        />
        {hasLocations && <LocationPicker places={places} value={form.locations} onChange={set('locations')} />}
      </form>
    </Modal>
  );
}
