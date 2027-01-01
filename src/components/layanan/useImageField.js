import { useEffect, useRef, useState } from 'react';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { storage } from '../../firebase';
import { useToast } from '../ui';

/**
 * Isian gambar form Layanan (ProductForm, PackageForm): pratinjau file baru, lalu unggah ke
 * organizations/{orgId}/{folder}/ saat form disimpan. Ditampilkan oleh ImageField.
 * upload() mengembalikan URL ('' = tanpa gambar), atau null bila gagal / form ditutup saat mengunggah: jangan simpan.
 */
export function useImageField({ orgId, folder, initial }) {
  const toast = useToast();
  const closed = useRef(false);
  const [uploading, setUploading] = useState(false);
  // image = URL tersimpan, pratinjau blob: dari file baru, atau kosong
  const [{ image, file }, setValue] = useState({ image: initial || '', file: null });

  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  // Lepas URL pratinjau file lama saat diganti atau form ditutup
  useEffect(
    () => () => {
      if (image.startsWith('blob:')) URL.revokeObjectURL(image);
    },
    [image],
  );

  const upload = async () => {
    if (!file) return image;
    setUploading(true);
    try {
      const fileRef = ref(storage, `organizations/${orgId}/${folder}/${Date.now()}_${file.name}`);
      await uploadBytes(fileRef, file);
      const url = await getDownloadURL(fileRef);
      return closed.current ? null : url;
    } catch (err) {
      if (!closed.current) {
        toast.error('Gagal mengunggah gambar', err.message);
        setUploading(false);
      }
      return null;
    }
  };

  return {
    image,
    uploading,
    pick: (next) => setValue({ image: URL.createObjectURL(next), file: next }),
    clear: () => setValue({ image: '', file: null }),
    upload,
  };
}
