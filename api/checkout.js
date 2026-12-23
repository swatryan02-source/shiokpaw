// Shiok Paw checkout endpoint (Vercel Function).
// Contract with the site cart: POST { items: [{id, size, qty}], every: 0|2|4 }
// Returns { url } for Stripe Checkout, or { error }.
//
// Prices below MUST stay identical to SITE_DATA in index.html.
// Stripe catalog sync: each line resolves a Stripe Price by lookup key
//   one-off:  chicken_s, chicken_m, chicken_l, salmon_*, beef_*, trio_s
//   repeat:   same keys with _r2 / _r4 suffix (recurring, 10% off baked in)
// Create those prices in Stripe (test mode first) before switching the
// site's checkoutUrl on. Amounts are validated against this table, so a
// mismatched Stripe price fails loudly instead of charging wrong.

const TREATS = {
  chicken: { name: 'Chicken Jerky', price: { S: 990, M: 1340, L: 1490 } },
  salmon: { name: 'Salmon Jerky', price: { S: 1790, M: 2690, L: 2990 } },
  beef: { name: 'Beef Jerky', price: { S: 1290, M: 1790, L: 1990 } },
  trio: { name: 'Taster trio', price: { S: 3690 } },
};
const SIZES = { S: 'Small, 60g', M: 'Medium, 80g', L: 'Large, 100g' };
const SHIP = { fee: 500, freeFrom: 6000 }; // SGD cents
const REPEAT_OFF = 10; // percent
const MAX_QTY = 20;

function unitCents(id, size, every) {
  const t = TREATS[id];
  if (!t || !(size in t.price)) return null;
  const base = t.price[size];
  return every ? Math.round((base * (100 - REPEAT_OFF)) / 100) : base;
}

function lookupKey(id, size, every) {
  return `${id}_${size.toLowerCase()}${every ? `_r${every}` : ''}`;
}

// Plain packing line, e.g. "2 x Chicken Jerky (Small, 60g)".
function packLine(id, size, qty) {
  const label = id === 'trio' ? 'Small 60g each: chicken, salmon, beef' : SIZES[size];
  return `${qty} x ${TREATS[id].name} (${label})`;
}

async function stripe(path, params, key) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: params ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${key}`,
      ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Stripe error ${res.status}`);
  return data;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const key = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY_Shiokpaw;
  if (!key) return res.status(503).json({ error: 'Checkout is not configured yet' });

  const { items, every: everyRaw } = req.body || {};
  const every = [2, 4].includes(everyRaw) ? everyRaw : 0;
  if (!Array.isArray(items) || !items.length || items.length > 12) {
    return res.status(400).json({ error: 'Your cart looks empty. Please add a treat first.' });
  }

  const lines = [];
  let subtotal = 0;
  for (const it of items) {
    const qty = Number(it?.qty);
    const unit = unitCents(it?.id, it?.size, every);
    if (unit == null || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
      return res.status(400).json({ error: 'One item in your cart is not available. Please refresh and try again.' });
    }
    subtotal += unit * qty;
    lines.push({ key: lookupKey(it.id, it.size, every), unit, qty, pack: packLine(it.id, it.size, qty) });
  }

  try {
    // Resolve catalog prices by lookup key and verify amounts match this table.
    const qs = lines.map((l) => `lookup_keys[]=${encodeURIComponent(l.key)}`).join('&');
    const found = await stripe(`prices?active=true&limit=100&${qs}`, null, key);
    const byKey = new Map((found.data || []).map((p) => [p.lookup_key, p]));
    const lineItems = [];
    lines.forEach((l, i) => {
      const p = byKey.get(l.key);
      if (!p) throw new Error(`Missing Stripe price for ${l.key}`);
      if (p.unit_amount !== l.unit || p.currency !== 'sgd') {
        throw new Error(`Stripe price for ${l.key} does not match the site price`);
      }
      lineItems.push([`line_items[${i}][price]`, p.id], [`line_items[${i}][quantity]`, String(l.qty)]);
    });

    const origin = `https://${req.headers.host}`;
    const shipAmount = subtotal >= SHIP.freeFrom ? 0 : SHIP.fee;
    // shipping_options is payment-mode only. For repeat (subscription) orders,
    // delivery rides as a recurring line item charged each cycle, matching
    // the per-delivery shipping promise (S$5, free at S$60+).
    const shipParams = every
      ? [
          [`line_items[${lines.length}][price_data][currency]`, 'sgd'],
          [`line_items[${lines.length}][price_data][unit_amount]`, String(shipAmount)],
          [`line_items[${lines.length}][price_data][product_data][name]`, shipAmount === 0 ? 'Free delivery' : 'Delivery'],
          [`line_items[${lines.length}][price_data][recurring][interval]`, 'week'],
          [`line_items[${lines.length}][price_data][recurring][interval_count]`, String(every)],
          [`line_items[${lines.length}][quantity]`, '1'],
        ]
      : [
          ['shipping_options[0][shipping_rate_data][type]', 'fixed_amount'],
          ['shipping_options[0][shipping_rate_data][fixed_amount][amount]', String(shipAmount)],
          ['shipping_options[0][shipping_rate_data][fixed_amount][currency]', 'sgd'],
          ['shipping_options[0][shipping_rate_data][display_name]', shipAmount === 0 ? 'Free delivery' : 'Delivery'],
        ];
    // Stripe shows one name for every size, so spell out the sizes for the
    // buyer (next to the pay button) and for packing (on the order record).
    const order = lines.map((l) => l.pack).join('; ').slice(0, 490);
    const record = every ? 'subscription_data' : 'payment_intent_data';
    const params = [
      ['mode', every ? 'subscription' : 'payment'],
      ['success_url', `${origin}/#thanks`],
      ['cancel_url', `${origin}/#treats`],
      ['shipping_address_collection[allowed_countries][0]', 'SG'],
      ['phone_number_collection[enabled]', 'true'],
      ...shipParams,
      ['metadata[source]', 'shiokpaw-site'],
      ['metadata[every_weeks]', String(every)],
      ['metadata[order]', order],
      [`${record}[description]`, order],
      [`${record}[metadata][order]`, order],
      ['custom_text[submit][message]', `Your order: ${order}`],
      ...lineItems,
    ];
    const session = await stripe('checkout/sessions', params, key);
    return res.status(200).json({ url: session.url });
  } catch (e) {
    console.error('checkout failed:', e.message);
    return res.status(502).json({ error: 'We could not open checkout just now. Please try again in a moment.' });
  }
}
