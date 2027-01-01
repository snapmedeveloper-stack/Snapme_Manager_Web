import { useRef } from 'react';
import { ImagePlus, Trash2 } from 'lucide-react';
import { Button } from '../ui';
import ProductThumb from './ProductThumb';

/** Pilih/ganti/hapus gambar di form Layanan; field dari useImageField. */
export default function ImageField({ label, field }) {
  const { image, uploading, pick, clear } = field;
  const fileInput = useRef(null);

  const handlePick = (e) => {
    const file = e.target.files[0];
    e.target.value = ''; // supaya file yang sama bisa dipilih lagi
    if (file) pick(file);
  };

  return (
    <div className="form-group">
      <span className="form-label">{label}</span>
      <div className="lyn-image-field">
        <ProductThumb src={image} large placeholder={ImagePlus} />
        <Button size="sm" icon={ImagePlus} disabled={uploading} onClick={() => fileInput.current?.click()}>
          {image ? 'Ganti gambar' : 'Pilih gambar'}
        </Button>
        {image && (
          <Button size="sm" variant="ghost" icon={Trash2} disabled={uploading} onClick={clear}>
            Hapus
          </Button>
        )}
        <input ref={fileInput} type="file" accept="image/*" hidden onChange={handlePick} />
      </div>
      {uploading && <span className="form-hint">Mengunggah gambar… Tekan Batal untuk membatalkan.</span>}
    </div>
  );
}
