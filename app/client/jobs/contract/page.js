'use client';
// Contract order: one pickup, several drops, fixed rate card, monthly invoice (2 Oct 2026).
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '../../../components/AuthContext';
import Sidebar from '../../../components/Sidebar';
import { useToast } from '../../../components/Toast';
import useMobile from '../../../components/useMobile';
import { toLocalDatetime } from '../../../../lib/job-helpers';
import { defaultPickupDate, pickupTooSoon, minPickupMessage, PICKUP_LEAD_NOTE } from '../../../../lib/job-rules';
import { cartonDropPrice, cartonRateLine } from '../../../../lib/carton-pricing';
import { readSpreadsheetFile } from '../../../../lib/xlsx-lite';

const DRAFT_KEY = 'tcg_trip_draft_v1';
const MAX_DROPS = 60;
const emptyDrop = () => ({ ref: '', address: '', unit: '', no_unit: false, contact: '', phone: '', instructions: '', item: '', small: '', medium: '', large: '', cot: '' });

// Spreadsheet columns (1 Dec 2026): a header row is matched by name; without one, columns are read in this order
const COLS_PER_DROP = ['address', 'unit', 'contact', 'phone', 'instructions', 'item'];
const COLS_CARTON = ['ref', 'address', 'unit', 'contact', 'phone', 'small', 'medium', 'large', 'cot', 'instructions'];
const HEADER_ALIASES = {
  ref: /invoice|^ref|reference|order no|^d\.?o\.? ?no/,
  address: /address|postal|post code|postcode|deliver to/,
  unit: /^unit|unit no|#/,
  contact: /contact|name|shop|recipient|customer|receiver/,
  phone: /phone|mobile|tel|contact no|hp/,
  small: /small/,
  medium: /medium|med\b/,
  large: /large|cot box|pram|car seat/,
  cot: /assembl|cot set ?up|install/,
  instructions: /instruction|remark|note|comment/,
  item: /item|description|goods|product/,
  restricted: /restricted|sentosa|jurong island|tuas/,
};
function rowsToDrops(rows, carton) {
  if (!rows.length) return [];
  const order = carton ? COLS_CARTON : COLS_PER_DROP;
  let map = order.map((k, i) => [k, i]);
  const head = rows[0].map((h) => String(h || '').toLowerCase().trim());
  const looksLikeHeader = head.some((h) => /address|postal|phone|contact|unit|small|medium|large|invoice/.test(h)) && !head.some((h) => /^\d{6}$/.test(h));
  if (looksLikeHeader) {
    const used = new Set();
    map = [];
    // assembly before large ("Cot assembly" must not be read as a large box)
    for (const k of ['cot', ...Object.keys(HEADER_ALIASES).filter((x) => x !== 'cot')]) {
      const idx = head.findIndex((h, i) => !used.has(i) && h && HEADER_ALIASES[k].test(h));
      if (idx >= 0) { used.add(idx); map.push([k, idx]); }
    }
    rows = rows.slice(1);
  }
  return rows.map((c) => {
    const d = emptyDrop();
    for (const [k, i] of map) d[k] = String(c[i] ?? '').trim();
    if (/^(-|no unit|n\/a|na|landed)$/i.test(d.unit)) { d.unit = ''; d.no_unit = true; }
    return d;
  }).filter((d) => d.address);
}
function downloadTemplate(carton) {
  const head = carton
    ? 'Invoice no.,Address or postal code,Unit no.,Contact / shop,Phone,Small cartons,Medium cartons,Large boxes,Cot assembly,Instructions'
    : 'Address or postal code,Unit no.,Contact / shop,Phone,Instructions,Item';
  const sample = carton
    ? 'INV-1001,"10 Paya Lebar Rd, Singapore 409057",#03-12,Jane Tan,91234567,4,0,0,0,Call before arrival\nINV-1002,"Blk 123 Ang Mo Kio Ave 3, Singapore 560123",#08-456,Mr Lim,98765432,0,0,1,1,Cot to be assembled'
    : '"10 Paya Lebar Rd, Singapore 409057",#03-12,Jane Tan,91234567,Call before arrival,Documents';
  const blob = new Blob(['\uFEFF' + head + '\n' + sample + '\n'], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = carton ? 'TCG-carton-order-template.csv' : 'TCG-trip-order-template.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function AddressInput({ value, onChange, placeholder, style }) {
  const [list, setList] = useState([]);
  const [show, setShow] = useState(false);
  const t = useRef(null);
  const search = useCallback(async (q) => {
    if (!q || q.trim().length < 3) { setList([]); setShow(false); return; }
    try {
      const res = await fetch(`/api/address/search?q=${encodeURIComponent(q.trim())}`);
      const data = await res.json();
      setList(data.results || []);
      setShow((data.results || []).length > 0);
    } catch { setList([]); }
  }, []);
  return (
    <div style={{ position: 'relative' }}>
      <input style={style} value={value} placeholder={placeholder}
        onChange={(e) => { onChange(e.target.value); clearTimeout(t.current); t.current = setTimeout(() => search(e.target.value), 400); }}
        onFocus={() => { if (list.length) setShow(true); }} onBlur={() => setTimeout(() => setShow(false), 200)} />
      {show && list.length > 0 && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: 'white', borderRadius: '10px', boxShadow: '0 4px 12px rgba(0,0,0,0.12)', border: '1px solid #e2e8f0', zIndex: 50, maxHeight: '220px', overflow: 'auto', marginTop: '4px' }}>
          {list.map((s, i) => (
            <div key={i} onClick={() => { onChange(s.address); setShow(false); }} style={{ padding: '9px 12px', cursor: 'pointer', borderBottom: '1px solid #f1f5f9', fontSize: '13px' }}>
              <div style={{ fontWeight: 500 }}>{s.address}</div>
              {(s.building || s.postal) && <div style={{ fontSize: '11px', color: '#94a3b8' }}>{[s.building, s.postal ? `S(${s.postal})` : ''].filter(Boolean).join(' · ')}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function ContractOrderPage() {
  const { user, loading } = useAuth();
  const router = useRouter();
  const toast = useToast();
  const m = useMobile();

  const [card, setCard] = useState(undefined); // undefined = loading, null = no contract
  const [pickup, setPickup] = useState({ address: '', unit: '', no_unit: false, contact: '', phone: '', instructions: '' });
  const [pickupBy, setPickupBy] = useState(() => toLocalDatetime(defaultPickupDate().getTime()));
  const [item, setItem] = useState('');
  const [drops, setDrops] = useState([emptyDrop()]);
  const [driverCode, setDriverCode] = useState('');
  const [errors, setErrors] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(null);
  const loaded = useRef(false);

  useEffect(() => {
    if (!loading && !user) router.push('/login');
    if (!loading && user && user.role !== 'client') router.push('/');
  }, [user, loading]);

  const loadCard = () => fetch('/api/jobs/trip').then((r) => r.json()).then((r) => setCard(r.data || null)).catch(() => setCard(null));
  useEffect(() => {
    if (!user) return;
    loadCard();
  }, [user]);

  // Company contracts (5 Oct 2026): staff link their own account with the company code
  const [joinCode, setJoinCode] = useState('');
  const [joining, setJoining] = useState(false);
  const joinCompany = async () => {
    if (joining || !joinCode.trim()) return;
    setJoining(true);
    try {
      const res = await fetch('/api/contract/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: joinCode.trim() }) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(r.error || 'Could not use that code'); return; }
      toast.success(`Linked to ${r.data?.company_name || 'your company'} contract`);
      setJoinCode('');
      await loadCard();
    } catch {
      toast.error('Could not use that code');
    } finally {
      setJoining(false);
    }
  };

  // Keep an unfinished order (pickup + drops) in this browser
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
      if (d?.pickup) setPickup(d.pickup);
      if (Array.isArray(d?.drops) && d.drops.length) setDrops(d.drops.map((x) => ({ ...emptyDrop(), ...x })));
      if (d?.item) setItem(d.item);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    if (!loaded.current || done) return;
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ pickup, drops, item })); } catch { /* ignore */ }
  }, [pickup, drops, item, done]);

  const isCarton = card?.pricing_model === 'carton_bands';
  const ops = card?.ops || {};
  const fixedPickup = ops.fixed_pickup || null;
  const dropPriceAt = (d, i) => (!card ? 0 : isCarton ? cartonDropPrice(card.price_rules, d) : (i === 0 ? card.first_drop_sgd : card.next_drop_sgd));
  const total = useMemo(() => {
    if (!card) return 0;
    return drops.reduce((sum, d, i) => sum + dropPriceAt(d, i), 0);
  }, [card, drops]);

  const setDrop = (i, k, v) => setDrops((ds) => ds.map((d, j) => (j === i ? { ...d, [k]: v } : d)));
  const clearErr = (k) => setErrors((p) => { const { [k]: _x, ...r } = p; return r; });

  // Rows from Excel / Google Sheets (paste) or an uploaded .xlsx / .csv file
  const addRows = (rows) => {
    const parsed = rowsToDrops(rows, isCarton);
    if (!parsed.length) { toast.error('No delivery rows found — check the address column'); return; }
    const keep = drops.filter((d) => d.address.trim());
    const room = MAX_DROPS - keep.length;
    setDrops([...keep, ...parsed].slice(0, MAX_DROPS));
    if (parsed.length > room) toast.error(`Only ${MAX_DROPS} drops per trip — ${parsed.length - room} row(s) left out. Post them as a second trip.`);
    else toast.success(`${parsed.length} drop${parsed.length > 1 ? 's' : ''} added — please check the highlighted rows`);
    setErrors({});
  };
  const pasteRows = (text) => {
    const rows = String(text || '').split(/\r?\n/).map((l) => l.split('\t').map((x) => x.trim())).filter((c) => c.join('').trim());
    if (rows.length) addRows(rows);
  };
  const fileRef = useRef(null);
  const onFile = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try { addRows(await readSpreadsheetFile(f)); } catch (x) { toast.error(x?.message || 'Could not read that file'); }
  };

  const validate = () => {
    const e = {};
    if (!fixedPickup) {
      if (!pickup.address.trim()) e.pickup_address = 'Pickup address is required';
      if (!pickup.no_unit && !pickup.unit.trim()) e.pickup_unit = 'Unit no. required, or tick "No unit"';
      if (!pickup.contact.trim()) e.pickup_contact = 'Required';
      if (!pickup.phone.trim()) e.pickup_phone = 'Required';
    }
    const seenRefs = {};
    if (pickupTooSoon(pickupBy)) e.pickup_by = minPickupMessage();
    drops.forEach((d, i) => {
      if (!d.address.trim()) e[`d${i}_address`] = 'Address required';
      if (!d.no_unit && !d.unit.trim()) e[`d${i}_unit`] = 'Unit required, or tick "No unit"';
      if (!d.contact.trim()) e[`d${i}_contact`] = 'Required';
      if (!d.phone.trim()) e[`d${i}_phone`] = 'Required';
      else if (!/^(\+?65)?\s*[3689]\d{3}\s*\d{4}$/.test(d.phone.trim().replace(/[-()]/g, ''))) e[`d${i}_phone`] = 'Check the phone number (8-digit SG number)';
      if (isCarton && !(dropPriceAt(d, i) > 0)) e[`d${i}_boxes`] = 'Enter the number of cartons';
      const ref = String(d.ref || '').trim().toUpperCase();
      if (ops.require_ref && !ref) e[`d${i}_ref`] = `${ops.ref_label || 'Reference'} required`;
      else if (ref && seenRefs[ref] !== undefined) e[`d${i}_ref`] = `Same ${ops.ref_label || 'reference'} as drop ${seenRefs[ref] + 1}`;
      if (ref) seenRefs[ref] = i;
    });
    setErrors(e);
    if (Object.keys(e).length) toast.error(Object.values(e)[0]);
    return !Object.keys(e).length;
  };

  const submit = async () => {
    if (submitting || !validate()) return;
    setSubmitting(true);
    try {
      const res = await fetch('/api/jobs/trip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pickup, pickup_by: new Date(pickupBy).toISOString(), item_description: item, drops, driver_code: driverCode.trim() || undefined }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(r.error || 'Could not post the trip'); return; }
      setDone(r.data);
      // Keep the pickup (same warehouse every day) ready for the next order; drops start empty
      try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ pickup, drops: [], item })); } catch { /* ignore */ }
    } catch {
      toast.error('Could not post the trip');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading || !user || card === undefined) return null;

  const input = { width: '100%', padding: '10px 12px', borderRadius: '9px', fontSize: '14px', background: '#f8fafc', border: '1px solid #e2e8f0', color: '#1e293b', outline: 'none', fontFamily: "'Inter', sans-serif", boxSizing: 'border-box' };
  const inp = (k) => ({ ...input, border: errors[k] ? '1.5px solid #ef4444' : '1px solid #e2e8f0' });
  const label = { fontSize: '12px', fontWeight: 600, color: '#374151', display: 'block', marginBottom: '4px' };
  const card$ = { background: 'white', borderRadius: '14px', padding: m ? '16px' : '22px', border: '1px solid #f1f5f9', marginBottom: '16px' };
  const err = (k) => (errors[k] ? <div style={{ fontSize: '11px', color: '#ef4444', marginTop: '3px' }}>{errors[k]}</div> : null);

  return (
    <div style={{ display: 'flex', minHeight: '100vh', background: '#f8fafc' }}>
      <Sidebar active="New Delivery" />
      <div style={{ flex: 1, padding: m ? '20px 16px' : '30px', maxWidth: '860px' }}>
        <h1 style={{ fontSize: '24px', fontWeight: 700, color: '#1e293b', marginBottom: '6px' }}>📦 Contract order</h1>

        {card === null ? (
          <div style={card$}>
            <h3 style={{ fontSize: '15px', fontWeight: 700, marginBottom: '6px' }}>Have a company code?</h3>
            <p style={{ fontSize: '13px', color: '#475569', marginBottom: '10px' }}>If your company has a contract with TCG Express, enter the code you were given. You only need to do this once; your orders then go on your company&apos;s invoice.</p>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input style={{ ...input, maxWidth: '240px', textTransform: 'uppercase', letterSpacing: '0.1em', fontWeight: 700 }} value={joinCode} onChange={(e) => setJoinCode(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') joinCompany(); }} placeholder="e.g. ABCMOB-7K3P" maxLength={20} />
              <button onClick={joinCompany} disabled={joining || !joinCode.trim()} style={{ padding: '10px 18px', borderRadius: '10px', border: 'none', background: '#0f172a', color: 'white', fontWeight: 700, cursor: 'pointer', opacity: joining || !joinCode.trim() ? 0.6 : 1 }}>{joining ? 'Checking…' : 'Use code'}</button>
            </div>
            <p style={{ fontSize: '12px', color: '#64748b', marginTop: '14px' }}>No code yet? Contract ordering (fixed rate per drop, one invoice) isn&apos;t set up for your account. WhatsApp us on +65 8976 3771 and we&apos;ll set it up.</p>
            <button onClick={() => router.push('/client/jobs/new')} style={{ marginTop: '10px', padding: '10px 18px', borderRadius: '10px', border: 'none', background: '#2563eb', color: 'white', fontWeight: 600, cursor: 'pointer' }}>Post a regular delivery</button>
          </div>
        ) : done ? (
          <div style={{ ...card$, textAlign: 'center', padding: '36px' }}>
            <div style={{ fontSize: '44px' }}>🎉</div>
            <h2 style={{ fontSize: '20px', fontWeight: 700, margin: '10px 0 6px' }}>Trip posted: {done.drops} drop{done.drops > 1 ? 's' : ''}</h2>
            <p style={{ fontSize: '14px', color: '#475569' }}>S${Number(done.total_sgd).toFixed(2)} on your {card.period || 'monthly'} invoice. {done.driver ? `${done.driver} has been notified.` : 'Our fleet drivers have been notified — one driver takes the whole trip.'}</p>
            <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', marginTop: '16px' }}>
              <button onClick={() => router.push('/client/jobs')} style={{ padding: '10px 18px', borderRadius: '10px', border: 'none', background: '#2563eb', color: 'white', fontWeight: 600, cursor: 'pointer' }}>View my jobs</button>
              <button onClick={() => { setDone(null); setDrops([emptyDrop()]); setPickupBy(toLocalDatetime(defaultPickupDate().getTime())); }} style={{ padding: '10px 18px', borderRadius: '10px', border: '1px solid #e2e8f0', background: 'white', fontWeight: 600, cursor: 'pointer' }}>New trip</button>
            </div>
          </div>
        ) : (
          <>
            <div style={{ ...card$, background: '#eff6ff', border: '1px solid #bfdbfe' }}>
              <div style={{ fontSize: '14px', color: '#1e3a8a', fontWeight: 700 }}>{card.company_name ? `${card.company_name} · ` : ''}{card.label}{isCarton ? '' : `: S$${card.first_drop_sgd.toFixed(2)} first drop · S$${card.next_drop_sgd.toFixed(2)} each additional drop`}</div>
              {isCarton && <div style={{ fontSize: '12px', color: '#1e40af', marginTop: '4px' }}>Per delivery address: {cartonRateLine(card.price_rules)}</div>}
              <div style={{ fontSize: '12px', color: '#1e40af', marginTop: '4px' }}>Billed on your {card.period || 'monthly'} invoice (payment {card.payment_terms_days} days). {card.driver_pool === 'tcg' ? 'Delivered by the TCG Express fleet.' : 'Delivered by on-call drivers.'} One driver takes the whole trip.</div>
              {card.join_code && <div style={{ fontSize: '12px', color: '#1e40af', marginTop: '4px' }}>Colleagues ordering for your company: they sign up and enter code <strong style={{ fontFamily: 'monospace', letterSpacing: '0.08em' }}>{card.join_code}</strong> here.</div>}
            </div>

            {fixedPickup ? (
            <div style={card$}>
              <h3 style={{ fontSize: '15px', fontWeight: 700, marginBottom: '8px' }}>📍 Pickup</h3>
              <div style={{ fontSize: '14px', color: '#1e293b', fontWeight: 600 }}>{fixedPickup.address}{fixedPickup.unit ? `, ${fixedPickup.unit}` : ''}</div>
              <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>{[fixedPickup.contact, fixedPickup.phone].filter(Boolean).join(' · ')}{fixedPickup.instructions ? ` · ${fixedPickup.instructions}` : ''}</div>
              <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr' : '1fr 1fr', gap: '10px', marginTop: '12px' }}>
                <div><label style={label}>Pickup time *</label><input type="datetime-local" style={inp('pickup_by')} value={pickupBy} min={toLocalDatetime(defaultPickupDate().getTime())} onChange={(e) => { setPickupBy(e.target.value); clearErr('pickup_by'); }} />{err('pickup_by')}</div>
              </div>
              <p style={{ fontSize: '11px', color: '#64748b', marginTop: '8px' }}>{PICKUP_LEAD_NOTE}</p>
            </div>
            ) : (
            <div style={card$}>
              <h3 style={{ fontSize: '15px', fontWeight: 700, marginBottom: '12px' }}>📍 Pickup</h3>
              <div style={{ marginBottom: '10px' }}><label style={label}>Address *</label><AddressInput style={inp('pickup_address')} value={pickup.address} onChange={(v) => { setPickup((p) => ({ ...p, address: v })); clearErr('pickup_address'); }} placeholder="Search address or postal code" />{err('pickup_address')}</div>
              <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr' : '1fr 1fr 1fr', gap: '10px' }}>
                <div><label style={label}>Unit no. *</label><input style={{ ...inp('pickup_unit'), opacity: pickup.no_unit ? 0.5 : 1 }} disabled={pickup.no_unit} value={pickup.no_unit ? '' : pickup.unit} onChange={(e) => { setPickup((p) => ({ ...p, unit: e.target.value })); clearErr('pickup_unit'); }} placeholder="#01-23" />
                  <label style={{ fontSize: '11px', color: '#64748b', display: 'flex', gap: '5px', marginTop: '4px' }}><input type="checkbox" checked={pickup.no_unit} onChange={(e) => { setPickup((p) => ({ ...p, no_unit: e.target.checked })); clearErr('pickup_unit'); }} />No unit</label>{err('pickup_unit')}</div>
                <div><label style={label}>Contact *</label><input style={inp('pickup_contact')} value={pickup.contact} onChange={(e) => { setPickup((p) => ({ ...p, contact: e.target.value })); clearErr('pickup_contact'); }} placeholder="Name" />{err('pickup_contact')}</div>
                <div><label style={label}>Phone *</label><input style={inp('pickup_phone')} value={pickup.phone} onChange={(e) => { setPickup((p) => ({ ...p, phone: e.target.value })); clearErr('pickup_phone'); }} placeholder="+65" />{err('pickup_phone')}</div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr' : '1fr 1fr', gap: '10px', marginTop: '10px' }}>
                <div><label style={label}>Pickup time *</label><input type="datetime-local" style={inp('pickup_by')} value={pickupBy} min={toLocalDatetime(defaultPickupDate().getTime())} onChange={(e) => { setPickupBy(e.target.value); clearErr('pickup_by'); }} />{err('pickup_by')}</div>
                <div><label style={label}>What are you sending?</label><input style={input} value={item} onChange={(e) => setItem(e.target.value)} placeholder="e.g. Phone parts (fragile LCD)" /></div>
              </div>
              <div style={{ marginTop: '10px' }}><label style={label}>Pickup instructions</label><input style={input} value={pickup.instructions} onChange={(e) => setPickup((p) => ({ ...p, instructions: e.target.value }))} placeholder="e.g. Collect from counter, call office if no one" /></div>
              <p style={{ fontSize: '11px', color: '#64748b', marginTop: '8px' }}>{PICKUP_LEAD_NOTE}</p>
            </div>
            )}

            <div style={card$}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', gap: '8px', flexWrap: 'wrap' }}>
                <h3 style={{ fontSize: '15px', fontWeight: 700 }}>📦 Drops ({drops.length})</h3>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <input ref={fileRef} type="file" accept=".xlsx,.csv" onChange={onFile} style={{ display: 'none' }} />
                  <button onClick={() => fileRef.current?.click()} style={{ padding: '8px 14px', borderRadius: '9px', border: 'none', background: '#0f172a', color: 'white', cursor: 'pointer', fontWeight: 600, fontSize: '13px' }}>⬆ Upload Excel / CSV</button>
                  <button onClick={() => downloadTemplate(isCarton)} style={{ padding: '8px 14px', borderRadius: '9px', border: '1px solid #e2e8f0', background: 'white', cursor: 'pointer', fontWeight: 600, fontSize: '13px' }}>Download template</button>
                </div>
              </div>
              <p style={{ fontSize: '12px', color: '#64748b', marginTop: '-4px', marginBottom: '10px' }}>Upload the template (.xlsx or .csv, up to {MAX_DROPS} rows), or copy rows from Excel and paste into any address box. Columns: {(isCarton ? COLS_CARTON : COLS_PER_DROP).join(', ')}.</p>
              {drops.map((d, i) => (
                <div key={i} style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px', marginBottom: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                    <strong style={{ fontSize: '13px' }}>Drop {i + 1} · S${dropPriceAt(d, i).toFixed(2)}</strong>
                    {drops.length > 1 && <button onClick={() => setDrops((ds) => ds.filter((_x, j) => j !== i))} style={{ border: 'none', background: 'none', color: '#ef4444', cursor: 'pointer', fontSize: '12px' }}>Remove</button>}
                  </div>
                  {(ops.require_ref || d.ref) && (
                    <div style={{ marginBottom: '8px' }}>
                      <input style={{ ...inp(`d${i}_ref`), maxWidth: m ? '100%' : '260px', fontWeight: 600 }} value={d.ref || ''} onChange={(e) => { setDrop(i, 'ref', e.target.value); clearErr(`d${i}_ref`); }} placeholder={`${ops.ref_label || 'Reference no.'}${ops.require_ref ? ' *' : ''}`} />
                      {err(`d${i}_ref`)}
                    </div>
                  )}
                  <div onPaste={(e) => { const t = e.clipboardData.getData('text'); if (t.includes('\t') || t.includes('\n')) { e.preventDefault(); pasteRows(t); } }}>
                    <AddressInput style={inp(`d${i}_address`)} value={d.address} onChange={(v) => { setDrop(i, 'address', v); clearErr(`d${i}_address`); }} placeholder="Delivery address or postal code" />
                  </div>
                  {err(`d${i}_address`)}
                  <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr' : '1fr 1fr 1fr', gap: '8px', marginTop: '8px' }}>
                    <div><input style={{ ...inp(`d${i}_unit`), opacity: d.no_unit ? 0.5 : 1 }} disabled={d.no_unit} value={d.no_unit ? '' : d.unit} onChange={(e) => { setDrop(i, 'unit', e.target.value); clearErr(`d${i}_unit`); }} placeholder="Unit no. *" />
                      <label style={{ fontSize: '11px', color: '#64748b', display: 'flex', gap: '5px', marginTop: '3px' }}><input type="checkbox" checked={d.no_unit} onChange={(e) => { setDrop(i, 'no_unit', e.target.checked); clearErr(`d${i}_unit`); }} />No unit</label>{err(`d${i}_unit`)}</div>
                    <div><input style={inp(`d${i}_contact`)} value={d.contact} onChange={(e) => { setDrop(i, 'contact', e.target.value); clearErr(`d${i}_contact`); }} placeholder="Shop / contact *" />{err(`d${i}_contact`)}</div>
                    <div><input style={inp(`d${i}_phone`)} value={d.phone} onChange={(e) => { setDrop(i, 'phone', e.target.value); clearErr(`d${i}_phone`); }} placeholder="Phone *" />{err(`d${i}_phone`)}</div>
                  </div>
                  {isCarton && (
                    <div style={{ marginTop: '8px' }}>
                      <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr 1fr' : 'repeat(4, 1fr)', gap: '8px' }}>
                        {[['small', 'Small cartons'], ['medium', 'Medium cartons'], ['large', 'Large (cot/pram/seat)'], ['cot', 'Cot assembly']].map(([k, lbl]) => (
                          <div key={k}><label style={{ ...label, fontSize: '11px' }}>{lbl}</label>
                            <input type="number" min="0" max="99" inputMode="numeric" style={inp(`d${i}_boxes`)} value={d[k]} onChange={(e) => { setDrop(i, k, e.target.value); clearErr(`d${i}_boxes`); }} placeholder="0" /></div>
                        ))}
                      </div>
                      <label style={{ fontSize: '11px', color: '#64748b', display: 'flex', gap: '5px', marginTop: '6px' }}><input type="checkbox" checked={d.restricted === true || /\b(sentosa|jurong island|tuas)\b/i.test(d.address)} disabled={/\b(sentosa|jurong island|tuas)\b/i.test(d.address)} onChange={(e) => setDrop(i, 'restricted', e.target.checked)} />Sentosa / Jurong Island / Tuas (+S${card.price_rules?.restricted_area ?? 10})</label>
                      {err(`d${i}_boxes`)}
                    </div>
                  )}
                  <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr' : '1fr 1fr', gap: '8px', marginTop: '8px' }}>
                    <input style={input} value={d.instructions} onChange={(e) => setDrop(i, 'instructions', e.target.value)} placeholder="Instructions (optional)" />
                    <input style={input} value={d.item} onChange={(e) => setDrop(i, 'item', e.target.value)} placeholder="Item (optional)" />
                  </div>
                </div>
              ))}
              {drops.length < MAX_DROPS && <button onClick={() => setDrops((ds) => [...ds, emptyDrop()])} style={{ padding: '9px 16px', borderRadius: '9px', border: '1px dashed #94a3b8', background: 'white', cursor: 'pointer', fontWeight: 600, fontSize: '13px' }}>+ Add drop</button>}
            </div>

            <div style={card$}>
              <label style={label}>Book a specific driver (optional)</label>
              <input style={{ ...input, maxWidth: '260px', textTransform: 'uppercase', letterSpacing: '0.12em', fontWeight: 700 }} value={driverCode} onChange={(e) => setDriverCode(e.target.value)} placeholder="Driver code" maxLength={8} />
              <p style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>Leave empty and the first available {card.driver_pool === 'tcg' ? 'fleet ' : ''}driver takes the whole trip.</p>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ fontSize: '15px', fontWeight: 700 }}>Total: S${total.toFixed(2)} <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>({drops.length} drop{drops.length > 1 ? 's' : ''}, {card.period || 'monthly'} invoice)</span></div>
              <button onClick={submit} disabled={submitting} style={{ padding: '13px 28px', borderRadius: '10px', border: 'none', background: 'linear-gradient(135deg, #10b981, #059669)', color: 'white', fontSize: '15px', fontWeight: 700, cursor: 'pointer', opacity: submitting ? 0.7 : 1 }}>{submitting ? 'Posting…' : 'Post trip'}</button>
            </div>
          </>
        )}
        {card && <DeliveryLog ops={ops} m={m} card$={card$} toast={toast} />}
      </div>
    </div>
  );
}

// Delivery log (1 Dec 2026): each drop with the customer's reference, status, proof photos, and whether the
// stamped paper invoice has come back. Staff tick the papers the driver hands back at the next pickup.
function DeliveryLog({ ops, m, card$, toast }) {
  const [rows, setRows] = useState(null);
  const [days, setDays] = useState(14);
  const [sel, setSel] = useState({});
  const [busy, setBusy] = useState(false);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const load = useCallback(() => {
    fetch(`/api/contract/deliveries?days=${days}`).then((r) => r.json()).then((r) => setRows(r.data || [])).catch(() => setRows([]));
  }, [days]);
  useEffect(() => { load(); }, [load]);
  const delivered = (j) => ['delivered', 'confirmed', 'completed'].includes(j.status);
  const list = (rows || []).filter((j) => !onlyMissing || (ops.stamped_doc && delivered(j) && !j.paper_returned_at));
  const pending = (rows || []).filter((j) => ops.stamped_doc && delivered(j) && !j.paper_returned_at).length;
  const mark = async (value) => {
    const ids = Object.keys(sel).filter((k) => sel[k]);
    if (!ids.length || busy) return;
    setBusy(true);
    try {
      const res = await fetch('/api/contract/deliveries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job_ids: ids, paper_returned: value }) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(r.error || 'Could not update'); return; }
      toast.success(value ? `${ids.length} paper invoice(s) marked as received` : 'Updated');
      setSel({});
      load();
    } finally { setBusy(false); }
  };
  const th = { textAlign: 'left', fontSize: '11px', color: '#64748b', fontWeight: 600, padding: '6px 8px', borderBottom: '1px solid #e2e8f0', whiteSpace: 'nowrap' };
  const td = { fontSize: '12px', color: '#1e293b', padding: '7px 8px', borderBottom: '1px solid #f1f5f9', verticalAlign: 'top' };
  const statusLabel = { open: 'Booked', bidding: 'Booked', assigned: 'Driver assigned', pickup_confirmed: 'Picked up', in_transit: 'On the way', delivered: 'Delivered', confirmed: 'Delivered', completed: 'Delivered', cancelled: 'Cancelled' };
  return (
    <div style={{ ...card$, marginTop: '20px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' }}>
        <h3 style={{ fontSize: '15px', fontWeight: 700 }}>🧾 Deliveries{ops.stamped_doc && pending ? ` · ${pending} stamped invoice${pending > 1 ? 's' : ''} to receive back` : ''}</h3>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          {ops.stamped_doc && <label style={{ fontSize: '12px', color: '#475569', display: 'flex', gap: '5px' }}><input type="checkbox" checked={onlyMissing} onChange={(e) => setOnlyMissing(e.target.checked)} />Paper not yet back</label>}
          <select value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ fontSize: '12px', padding: '5px 8px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
            <option value={7}>7 days</option><option value={14}>14 days</option><option value={30}>30 days</option><option value={90}>90 days</option>
          </select>
        </div>
      </div>
      {rows === null ? <div style={{ fontSize: '13px', color: '#64748b' }}>Loading…</div> : !list.length ? <div style={{ fontSize: '13px', color: '#64748b' }}>No deliveries in this period.</div> : (
        <>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: m ? '640px' : 0 }}>
              <thead><tr>
                {ops.stamped_doc && <th style={th}></th>}
                <th style={th}>{ops.ref_label || 'Ref'}</th><th style={th}>Deliver to</th><th style={th}>Status</th><th style={th}>Proof</th>{ops.stamped_doc && <th style={th}>Paper back</th>}
              </tr></thead>
              <tbody>
                {list.map((j) => (
                  <tr key={j.id}>
                    {ops.stamped_doc && <td style={td}>{delivered(j) && <input type="checkbox" checked={!!sel[j.id]} onChange={(e) => setSel((p) => ({ ...p, [j.id]: e.target.checked }))} />}</td>}
                    <td style={{ ...td, fontWeight: 600 }}>{j.customer_ref || '—'}<div style={{ fontSize: '10px', color: '#94a3b8', fontWeight: 400 }}>{j.job_number}</div></td>
                    <td style={td}>{j.delivery_contact}<div style={{ fontSize: '11px', color: '#64748b' }}>{j.delivery_address}</div></td>
                    <td style={td}>{statusLabel[j.status] || j.status}{j.delivered_at && <div style={{ fontSize: '10px', color: '#94a3b8' }}>{new Date(j.delivered_at).toLocaleString('en-SG', { timeZone: 'Asia/Singapore', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</div>}</td>
                    <td style={td}>
                      {j.stamped_doc_url && <a href={j.stamped_doc_url} target="_blank" rel="noreferrer" style={{ display: 'block', color: '#2563eb' }}>Stamped invoice</a>}
                      {j.assembly_photo_url && <a href={j.assembly_photo_url} target="_blank" rel="noreferrer" style={{ display: 'block', color: '#2563eb' }}>Assembled cot</a>}
                      {j.delivery_photo && <a href={j.delivery_photo} target="_blank" rel="noreferrer" style={{ display: 'block', color: '#2563eb' }}>Delivery photo</a>}
                      {j.customer_signature_url && <a href={j.customer_signature_url} target="_blank" rel="noreferrer" style={{ display: 'block', color: '#2563eb' }}>Signature</a>}
                    </td>
                    {ops.stamped_doc && <td style={td}>{j.paper_returned_at ? <span style={{ color: '#059669', fontWeight: 600 }}>✓ {new Date(j.paper_returned_at).toLocaleDateString('en-SG', { timeZone: 'Asia/Singapore', day: 'numeric', month: 'short' })}</span> : delivered(j) ? <span style={{ color: '#b45309' }}>Not yet</span> : '—'}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {ops.stamped_doc && (
            <div style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' }}>
              <button onClick={() => mark(true)} disabled={busy || !Object.values(sel).some(Boolean)} style={{ padding: '8px 14px', borderRadius: '9px', border: 'none', background: '#059669', color: 'white', fontWeight: 600, fontSize: '13px', cursor: 'pointer', opacity: busy || !Object.values(sel).some(Boolean) ? 0.5 : 1 }}>Mark paper received</button>
              <button onClick={() => mark(false)} disabled={busy || !Object.values(sel).some(Boolean)} style={{ padding: '8px 14px', borderRadius: '9px', border: '1px solid #e2e8f0', background: 'white', fontWeight: 600, fontSize: '13px', cursor: 'pointer', opacity: busy || !Object.values(sel).some(Boolean) ? 0.5 : 1 }}>Undo</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
