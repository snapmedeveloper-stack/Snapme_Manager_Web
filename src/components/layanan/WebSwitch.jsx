import { Switch } from '../ui';

/** Saklar "Tampil di web" (field webVisible) di form paket & produk. */
export default function WebSwitch({ checked, onChange, hint }) {
  return (
    <label className="lyn-switch">
      <span className="lyn-switch-text">
        <span className="form-label">Tampil di web</span>
        <span className="form-hint">{hint}</span>
      </span>
      <Switch checked={checked} onChange={onChange} ariaLabel="Tampil di web" />
    </label>
  );
}
