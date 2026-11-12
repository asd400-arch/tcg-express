'use client';
import { useState } from 'react';

// Public request form for international Express courier and Air freight (12 Nov 2026).
// Bookings in the app cover Singapore and Malaysia; overseas shipments are quoted by the TCG team.
const SERVICES = [
  { key: 'express', title: 'Express courier', desc: 'Documents and small parcels, door to door in 1–4 days' },
  { key: 'air', title: 'Air freight', desc: 'Cartons, pallets and larger cargo, airport or door to door' },
];
const GOODS = [
  { key: 'documents', label: 'Documents' },
  { key: 'parcel', label: 'Parcel / samples' },
  { key: 'cargo', label: 'General cargo' },
];

const box = { background: 'white', border: '1px solid #e2e8f0', borderRadius: '14px', padding: '20px', marginBottom: '16px' };
const label = { display: 'block', fontSize: '13px', fontWeight: 600, color: '#334155', marginBottom: '6px' };
const input = { width: '100%', boxSizing: 'border-box', padding: '11px 12px', border: '1px solid #cbd5e1', borderRadius: '10px', fontSize: '15px', background: 'white' };
const row = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', marginBottom: '12px' };

function Field({ title, children }) {
  return (
    <div>
      <span style={label}>{title}</span>
      {children}
    </div>
  );
}

export default function InternationalQuotePage() {
  const [f, setF] = useState({
    service: 'express', goods: 'documents', direction: 'export',
    originCountry: 'Singapore', originCity: '', destCountry: '', destCity: '',
    pieces: '1', weightKg: '', dims: '', description: '', value: '', dangerous: false,
    readyDate: '', frequency: '', company: '', name: '', email: '', phone: '', notes: '', website: '',
  });
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  const setDirection = (d) => setF((s) => ({
    ...s,
    direction: d,
    originCountry: d === 'export' ? 'Singapore' : (s.originCountry === 'Singapore' ? '' : s.originCountry),
    destCountry: d === 'import' ? 'Singapore' : (s.destCountry === 'Singapore' ? '' : s.destCountry),
  }));

  async function submit(e) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await fetch('/api/quote-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(f),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Something went wrong.');
      setDone(true);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ minHeight: '100vh', background: '#f8fafc', fontFamily: "'Inter', sans-serif" }}>
      <div style={{ background: 'white', borderBottom: '1px solid #e2e8f0', padding: '14px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <a href="/" style={{ fontWeight: 800, fontSize: '18px', color: '#0B1F3A', textDecoration: 'none' }}>TCG Express</a>
        <a href="/services" style={{ fontSize: '14px', color: '#2E7CF6', textDecoration: 'none' }}>All services</a>
      </div>

      <div style={{ maxWidth: '760px', margin: '0 auto', padding: '28px 16px 60px' }}>
        <h1 style={{ fontSize: '28px', margin: '0 0 8px', color: '#0B1F3A' }}>International Express &amp; Air Freight</h1>
        <p style={{ margin: '0 0 22px', color: '#475569', fontSize: '15px', lineHeight: 1.6 }}>
          Tell us what you are sending and where. Our team emails you a quotation within one working day, with pickup from your office in Singapore.
          Local and Malaysia deliveries can be booked directly in the app.
        </p>

        {done ? (
          <div style={{ ...box, borderColor: '#10b981', background: '#ecfdf5' }}>
            <h2 style={{ margin: '0 0 8px', fontSize: '20px', color: '#065f46' }}>Request received</h2>
            <p style={{ margin: 0, color: '#065f46', lineHeight: 1.6 }}>
              Thank you. We have sent a confirmation to {f.email} and will email your quotation within one working day.
              For anything urgent, WhatsApp us at +65 8976 3771.
            </p>
          </div>
        ) : (
          <form onSubmit={submit}>
            <div style={box}>
              <span style={label}>Service</span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' }}>
                {SERVICES.map((s) => (
                  <button type="button" key={s.key} onClick={() => setF((x) => ({ ...x, service: s.key, goods: s.key === 'air' && x.goods === 'documents' ? 'cargo' : x.goods }))}
                    style={{ textAlign: 'left', padding: '14px', borderRadius: '12px', cursor: 'pointer', border: f.service === s.key ? '2px solid #2E7CF6' : '1px solid #cbd5e1', background: f.service === s.key ? '#eff6ff' : 'white' }}>
                    <div style={{ fontWeight: 700, color: '#0B1F3A' }}>{s.title}</div>
                    <div style={{ fontSize: '13px', color: '#64748b', marginTop: '4px' }}>{s.desc}</div>
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: '8px', marginTop: '14px', flexWrap: 'wrap' }}>
                {[['export', 'Sending from Singapore'], ['import', 'Sending to Singapore']].map(([k, t]) => (
                  <button type="button" key={k} onClick={() => setDirection(k)}
                    style={{ padding: '8px 14px', borderRadius: '999px', cursor: 'pointer', fontSize: '14px', border: f.direction === k ? '2px solid #0B1F3A' : '1px solid #cbd5e1', background: f.direction === k ? '#0B1F3A' : 'white', color: f.direction === k ? 'white' : '#334155' }}>
                    {t}
                  </button>
                ))}
              </div>
            </div>

            <div style={box}>
              <div style={row}>
                <Field title="From — country"><input style={input} value={f.originCountry} onChange={set('originCountry')} required /></Field>
                <Field title="From — city"><input style={input} value={f.originCity} onChange={set('originCity')} placeholder="e.g. Ang Mo Kio" /></Field>
              </div>
              <div style={{ ...row, marginBottom: 0 }}>
                <Field title="To — country"><input style={input} value={f.destCountry} onChange={set('destCountry')} placeholder="e.g. China" required /></Field>
                <Field title="To — city"><input style={input} value={f.destCity} onChange={set('destCity')} placeholder="e.g. Shanghai" /></Field>
              </div>
            </div>

            <div style={box}>
              <span style={label}>What are you sending?</span>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '14px' }}>
                {GOODS.map((g) => (
                  <button type="button" key={g.key} onClick={() => setF((x) => ({ ...x, goods: g.key }))}
                    style={{ padding: '8px 14px', borderRadius: '999px', cursor: 'pointer', fontSize: '14px', border: f.goods === g.key ? '2px solid #2E7CF6' : '1px solid #cbd5e1', background: f.goods === g.key ? '#eff6ff' : 'white', color: '#0B1F3A' }}>
                    {g.label}
                  </button>
                ))}
              </div>
              <div style={row}>
                <Field title="Number of pieces"><input style={input} type="number" min="1" value={f.pieces} onChange={set('pieces')} /></Field>
                <Field title="Total weight (kg)"><input style={input} type="number" min="0" step="0.1" value={f.weightKg} onChange={set('weightKg')} placeholder="e.g. 0.5" required /></Field>
                <Field title="Size per piece (L×W×H cm)"><input style={input} value={f.dims} onChange={set('dims')} placeholder="e.g. 32×28×8" /></Field>
              </div>
              <div style={row}>
                <Field title="Description"><input style={input} value={f.description} onChange={set('description')} placeholder="e.g. signed contracts, A4 file" /></Field>
                <Field title="Declared value (optional)"><input style={input} value={f.value} onChange={set('value')} placeholder="e.g. SGD 200" /></Field>
              </div>
              <label style={{ display: 'flex', gap: '8px', alignItems: 'center', fontSize: '14px', color: '#334155' }}>
                <input type="checkbox" checked={f.dangerous} onChange={set('dangerous')} />
                Contains batteries, liquids, chemicals or other dangerous goods
              </label>
            </div>

            <div style={box}>
              <div style={row}>
                <Field title="Ready date"><input style={input} type="date" value={f.readyDate} onChange={set('readyDate')} /></Field>
                <Field title="How often?">
                  <select style={input} value={f.frequency} onChange={set('frequency')}>
                    <option value="">One-off</option>
                    <option>Weekly</option>
                    <option>A few times a month</option>
                    <option>Monthly</option>
                  </select>
                </Field>
              </div>
              <div style={row}>
                <Field title="Company"><input style={input} value={f.company} onChange={set('company')} /></Field>
                <Field title="Your name"><input style={input} value={f.name} onChange={set('name')} required /></Field>
              </div>
              <div style={row}>
                <Field title="Email"><input style={input} type="email" value={f.email} onChange={set('email')} required /></Field>
                <Field title="Phone / WhatsApp"><input style={input} value={f.phone} onChange={set('phone')} /></Field>
              </div>
              <Field title="Anything else we should know?">
                <textarea style={{ ...input, minHeight: '80px' }} value={f.notes} onChange={set('notes')} />
              </Field>
              <input type="text" value={f.website} onChange={set('website')} tabIndex={-1} autoComplete="off" aria-hidden="true" style={{ position: 'absolute', left: '-9999px' }} />
            </div>

            {error && <p style={{ color: '#b91c1c', margin: '0 0 12px' }}>{error}</p>}
            <button type="submit" disabled={busy}
              style={{ width: '100%', padding: '15px', borderRadius: '12px', border: 'none', background: busy ? '#94a3b8' : 'linear-gradient(135deg, #2E7CF6, #1d4ed8)', color: 'white', fontSize: '16px', fontWeight: 700, cursor: busy ? 'default' : 'pointer' }}>
              {busy ? 'Sending…' : 'Request a quote'}
            </button>
            <p style={{ fontSize: '12px', color: '#64748b', marginTop: '10px', textAlign: 'center' }}>
              No account needed. Rates are quoted per shipment; nothing is booked until you accept.
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
