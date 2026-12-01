// Contract operating rules per customer (1 Dec 2026, first customer: Baby Kingdom).
// Browser-safe (no imports): used by the order page, the trip / status / proof API routes and driver screens.
//
// customer_rate_cards.ops (jsonb), all optional:
//   fixed_pickup:     { address, unit|no_unit, contact, phone, instructions }  pickup is always here; staff don't type it
//   require_ref:      true   each drop needs the customer's own reference (Baby Kingdom: their invoice no.)
//   ref_label:        'Invoice no.'
//   stamped_doc:      true   driver gets the customer's paper invoice stamped/signed, photographs it at delivery
//                            and brings the paper back to the pickup (always the same place)
//   assembly_photo:   true   drops with cot assembly need a photo of the finished cot before "delivered"
//   assembly_whatsapp:'6589731183'  where the driver sends the finished-cot photo (customer's own WhatsApp)
//
// Each job carries what applies to it in special_requirements (JSON) so drivers and the status route
// don't need the rate card: { contract, ref, stamped_doc, cartons: {small, medium, large, cot}, assembly_whatsapp }

export function contractOps(card) {
  const o = card?.ops && typeof card.ops === 'object' ? card.ops : {};
  return {
    fixed_pickup: o.fixed_pickup && o.fixed_pickup.address ? o.fixed_pickup : null,
    require_ref: !!o.require_ref,
    ref_label: o.ref_label || 'Reference no.',
    stamped_doc: !!o.stamped_doc,
    assembly_photo: !!o.assembly_photo,
    assembly_whatsapp: o.assembly_whatsapp ? String(o.assembly_whatsapp).replace(/[^\d]/g, '') : null,
  };
}

/** What a job asks of the driver (from special_requirements). */
export function jobNeeds(job) {
  let sr = job?.special_requirements;
  if (typeof sr === 'string') {
    try { sr = JSON.parse(sr); } catch { sr = null; }
  }
  if (!sr || typeof sr !== 'object' || !sr.contract) return { contract: false, ref: null, stampedDoc: false, cots: 0, assemblyWhatsapp: null, refLabel: null };
  const cots = Number(sr.cartons?.cot || 0) || 0;
  return {
    contract: true,
    ref: sr.ref || null,
    refLabel: sr.ref_label || 'Ref',
    stampedDoc: !!sr.stamped_doc,
    cots: sr.assembly_photo === false ? 0 : cots,
    assemblyWhatsapp: sr.assembly_whatsapp || null,
  };
}

/** Extra proof stored on the job (express_jobs.proof_extras). */
export function proofExtras(job) {
  const p = job?.proof_extras;
  if (p && typeof p === 'object') return p;
  if (typeof p === 'string') { try { return JSON.parse(p) || {}; } catch { return {}; } }
  return {};
}

/** wa.me link for sending the finished-cot photo to the customer's WhatsApp. */
export function assemblyWhatsappLink(job, photoUrl) {
  const n = jobNeeds(job);
  if (!n.assemblyWhatsapp) return null;
  const num = n.assemblyWhatsapp.length === 8 ? `65${n.assemblyWhatsapp}` : n.assemblyWhatsapp;
  const text = [
    `Cot assembly completed${n.ref ? ` - ${n.refLabel} ${n.ref}` : ''}`,
    job?.delivery_address ? `Address: ${job.delivery_address}` : '',
    job?.job_number ? `TCG job ${job.job_number}` : '',
    photoUrl ? `Photo: ${photoUrl}` : '',
  ].filter(Boolean).join('\n');
  return `https://wa.me/${num}?text=${encodeURIComponent(text)}`;
}
