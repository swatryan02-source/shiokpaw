// Shiok Paw checkout endpoint (Vercel Function).
// Contract with the site cart: POST { items: [{id, qty}], every: 0|2|4, total }
//   qty is bags of that flavour; total is the cents the shopper was shown,
//   delivery included. Returns { url } for Stripe Checkout, or { error }.
//
// Everything sells by the bag. Prices, tiers, delivery and the repeat discount
// below MUST stay identical to SITE_DATA in index.html. The server charges from
// this table and stops the order if the shopper was shown a different total.
//
// The price of a bag depends on how many bags are in the order, so each line
// sends its price to Stripe directly, against the product below. No Stripe
// price list or coupon is needed. To add a flavour, make its product in Stripe
// and add it here and in index.html.

const TREATS = {
  chicken: { name: 'Chicken Jerky', price: 990, product: 'prod_Vn2nkThk2FisRz' },
  salmon: { name: 'Salmon Jerky', price: 1790, product: 'prod_Vn2nfPhMYLzj2D' },
  beef: { name: 'Beef Jerky', price: 1290, product: 'prod_Vn2nQ6mF4nWfnh' },
};
const BAG = '60g bag';
const TIERS = [
  { min: 1, off: 0 },
  { min: 3, off: 10 },
  { min: 6, off: 15 }, // the 15% starting point: keep the same as in index.html
]; // % off every bag, by bags in the order (any flavours)
const SHIP = { fee: 500, freeFrom: 6000 }; // SGD cents, checked after discounts
const REPEAT_OFF = 10; // percent; repeat orders get this or the bag discount, whichever is bigger
const MAX_QTY = 20; // bags of one flavour

// SGD cents for one bag. A part cent is rounded down, in the customer's favour.
function unitCents(id, bags, every) {
  const tier = TIERS.reduce((a, t) => (bags >= t.min ? t : a), TIERS[0]);
  const off = Math.max(tier.off, every ? REPEAT_OFF : 0);
  return Math.floor((TREATS[id].price * (100 - off)) / 100);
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

  const { items, every: everyRaw, total } = req.body || {};
  const every = [2, 4].includes(everyRaw) ? everyRaw : 0;
  if (!Array.isArray(items) || !items.length || items.length > 12) {
    return res.status(400).json({ error: 'Your cart looks empty. Please add a treat first.' });
  }

  const qtyOf = new Map();
  for (const it of items) {
    const qty = Number(it?.qty);
    const known = typeof it?.id === 'string' && Object.hasOwn(TREATS, it.id);
    // Carts from before the shop sold by the bag carry a size. Ask for a refresh.
    if (!known || it.size !== undefined || !Number.isInteger(qty) || qty < 1) {
      return res.status(400).json({ error: 'One item in your cart is not available. Please refresh the page and try again.' });
    }
    qtyOf.set(it.id, (qtyOf.get(it.id) || 0) + qty);
  }
  if ([...qtyOf.values()].some((q) => q > MAX_QTY)) {
    return res.status(400).json({ error: `${MAX_QTY} bags of each flavour is the most in one order.` });
  }

  const bags = [...qtyOf.values()].reduce((n, q) => n + q, 0);
  const lines = [...qtyOf].map(([id, qty]) => ({ id, qty, unit: unitCents(id, bags, every) }));
  const subtotal = lines.reduce((n, l) => n + l.unit * l.qty, 0);
  const shipAmount = subtotal >= SHIP.freeFrom ? 0 : SHIP.fee;
  if (total !== subtotal + shipAmount) {
    return res.status(409).json({ error: 'Our prices have changed since you opened this page. Please refresh to see the new total.' });
  }

  try {
    const lineItems = lines.flatMap((l, i) => [
      [`line_items[${i}][price_data][currency]`, 'sgd'],
      [`line_items[${i}][price_data][unit_amount]`, String(l.unit)],
      [`line_items[${i}][price_data][tax_behavior]`, 'inclusive'],
      [`line_items[${i}][price_data][product]`, TREATS[l.id].product],
      ...(every
        ? [
            [`line_items[${i}][price_data][recurring][interval]`, 'week'],
            [`line_items[${i}][price_data][recurring][interval_count]`, String(every)],
          ]
        : []),
      [`line_items[${i}][quantity]`, String(l.qty)],
    ]);

    const origin = `https://${req.headers.host}`;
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
    // Plain packing list, e.g. "2 x Chicken Jerky (60g bag)", shown next to the
    // pay button and kept on the order record.
    const order = lines.map((l) => `${l.qty} x ${TREATS[l.id].name} (${BAG})`).join('; ').slice(0, 490);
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
      ['metadata[bags]', String(bags)],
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
