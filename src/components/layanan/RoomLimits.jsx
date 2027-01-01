import { useId } from 'react';

/**
 * Batas orang paket di tiap ruangan tempat paketnya berlaku. rooms = ruangan yang berlaku (roomsOf); value = { [studioId]:
 * isian }, boleh memuat ruangan yang baru dilepas supaya isiannya kembali bila ruangannya dipilih lagi.
 */
export default function RoomLimits({ rooms, value, onChange }) {
  const id = useId();
  return (
    <div className="form-group" role="group" aria-labelledby={`${id}-label`}>
      <span id={`${id}-label`} className="form-label">
        Maks. orang per ruangan
      </span>
      <div className="lyn-limits">
        {rooms.map((room) => (
          <div key={room.id} className="lyn-limit">
            <label htmlFor={`${id}-${room.id}`}>{room.name}</label>
            <input
              id={`${id}-${room.id}`}
              className="input num"
              type="number"
              inputMode="numeric"
              min="1"
              placeholder="Tanpa batas"
              value={value[room.id] ?? ''}
              onChange={(e) => onChange({ ...value, [room.id]: e.target.value })}
            />
          </div>
        ))}
      </div>
      <span className="form-hint">
        Untuk paket ini saja. Web booking hanya menawarkan ruangan yang muat. Kosong = tanpa batas.
      </span>
    </div>
  );
}
