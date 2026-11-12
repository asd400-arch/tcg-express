import { NextResponse } from 'next/server';
import { rateLimit } from '../../../lib/rate-limit';
import { alertAdmins } from '../../../lib/admin-alerts';
import { sendEmail } from '../../../lib/email';

// Public international quote request (Express courier / Air freight) — 12 Nov 2026.
// No database table: the request is sent to the admins (in-app + push + email to ADMIN_ALERT_EMAILS)
// and a short acknowledgement goes to the requester. TCG replies with a quote by email.
const limiter = rateLimit({ interval: 60 * 1000, maxRequests: 5, name: 'quote-request' });

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const SERVICES = { express: 'Express courier', air: 'Air freight' };
const GOODS = { documents: 'Documents', parcel: 'Parcel / samples', cargo: 'General cargo' };

const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export async function POST(request) {
  try {
    const ip =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      request.headers.get('x-real-ip') ||
      'unknown';
    if (!limiter.check(ip).success) {
      return NextResponse.json({ error: 'Too many requests. Please try again shortly.' }, { status: 429 });
    }

    const b = await request.json().catch(() => ({}));
    // Honeypot — bots fill every field.
    if (str(b.website)) return NextResponse.json({ ok: true });

    const r = {
      service: SERVICES[b.service] ? b.service : 'express',
      goods: GOODS[b.goods] ? b.goods : 'documents',
      direction: b.direction === 'import' ? 'import' : 'export',
      originCountry: str(b.originCountry, 60) || 'Singapore',
      originCity: str(b.originCity, 80),
      destCountry: str(b.destCountry, 60),
      destCity: str(b.destCity, 80),
      pieces: Math.min(Math.max(parseInt(b.pieces, 10) || 1, 1), 999),
      weightKg: num(b.weightKg),
      dims: str(b.dims, 120),
      description: str(b.description, 300),
      value: str(b.value, 40),
      dangerous: !!b.dangerous,
      readyDate: str(b.readyDate, 20),
      frequency: str(b.frequency, 60),
      company: str(b.company, 120),
      name: str(b.name, 80),
      email: str(b.email, 254).toLowerCase(),
      phone: str(b.phone, 30),
      notes: str(b.notes, 1000),
    };

    if (!r.name || !EMAIL_REGEX.test(r.email)) {
      return NextResponse.json({ error: 'Please enter your name and a valid email address.' }, { status: 400 });
    }
    if (!r.destCountry || (r.direction === 'import' && !r.originCountry)) {
      return NextResponse.json({ error: 'Please enter the origin and destination country.' }, { status: 400 });
    }
    if (r.weightKg === null || r.weightKg <= 0) {
      return NextResponse.json({ error: 'Please enter the approximate weight.' }, { status: 400 });
    }

    const from = `${r.originCity ? r.originCity + ', ' : ''}${r.originCountry}`;
    const to = `${r.destCity ? r.destCity + ', ' : ''}${r.destCountry}`;
    const title = `${SERVICES[r.service]} quote request — ${from} → ${to}`;
    const message = `${r.company || r.name}: ${r.pieces} pc, ${r.weightKg} kg ${GOODS[r.goods].toLowerCase()}. Reply to ${r.email}`;

    const rows = [
      ['Service', SERVICES[r.service]],
      ['Goods', GOODS[r.goods] + (r.description ? ` — ${r.description}` : '')],
      ['From', from],
      ['To', to],
      ['Pieces', r.pieces],
      ['Weight (kg)', r.weightKg],
      ['Dimensions', r.dims || '—'],
      ['Declared value', r.value || '—'],
      ['Dangerous goods / batteries', r.dangerous ? 'YES' : 'No'],
      ['Ready date', r.readyDate || '—'],
      ['Frequency', r.frequency || '—'],
      ['Company', r.company || '—'],
      ['Contact', `${r.name} · ${r.email}${r.phone ? ' · ' + r.phone : ''}`],
      ['Notes', r.notes || '—'],
    ];
    const html =
      `<h2 style="margin:0 0 12px">${esc(title)}</h2><table style="border-collapse:collapse;font-size:14px">` +
      rows.map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#64748b;vertical-align:top">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`).join('') +
      `</table><p style="margin-top:12px">Reply to the customer: <a href="mailto:${esc(r.email)}">${esc(r.email)}</a></p>`;

    await alertAdmins({ type: 'quote_request', title, message, html, url: '/admin' });

    try {
      await sendEmail(
        r.email,
        'We received your quote request — TCG Express',
        `<p>Dear ${esc(r.name)},</p><p>Thank you for your ${esc(SERVICES[r.service].toLowerCase())} request (${esc(from)} → ${esc(to)}, ${esc(r.pieces)} pc, ${esc(r.weightKg)} kg). Our team will email you a quotation within one working day.</p><p>Best regards,<br/>TCG Express · Tech Chain Global Pte Ltd<br/>admin@techchainglobal.com · +65 8976 3771</p>`,
      );
    } catch (e) {
      console.error('[quote-request] ack email failed:', e?.message);
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[quote-request] error:', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again or email admin@techchainglobal.com.' }, { status: 500 });
  }
}
