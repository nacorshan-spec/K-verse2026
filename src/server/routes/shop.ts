import crypto from 'node:crypto';
import express from 'express';
import { insertRow, one, query, tx, type Row } from '../db.js';
import { isUuid, logActivity, requireCompanyAccess, requireUser } from '../auth.js';
import { config } from '../config.js';
import { notifyUser } from '../notify.js';
import { clientIp, escapeLike, fail, isEmail, now, pageParams, queryString, safeJson, uuid } from '../util.js';
import { mediaUrl, originOf, requireUuidParam } from './helpers.js';

export const shopRouter = express.Router();

export interface ShopSettings {
  currency: string;
  enabled: boolean;
  checkout_enabled: boolean;
  note: string;
  fee_bps: number;
}

export async function getShopSettings(): Promise<ShopSettings> {
  const row = await one<{ value: unknown }>('select value from platform_settings where key = $1', ['shop']);
  const raw = safeJson<Record<string, any>>(row?.value, {});
  const feeBpsRaw = Number(raw.fee_bps);
  return {
    currency: String(raw.currency ?? 'USD').toUpperCase().slice(0, 3) || 'USD',
    enabled: raw.enabled !== false,
    checkout_enabled: raw.checkout_enabled === true,
    note: String(raw.note ?? 'Checkout will be enabled once the payment provider is connected.'),
    fee_bps: Number.isFinite(feeBpsRaw) ? Math.min(Math.max(Math.trunc(feeBpsRaw), 0), 5000) : 0,
  };
}

/** Online payment is only possible when Stripe is configured AND checkout has been switched on by an admin. */
export const paymentsAvailable = (settings: ShopSettings): boolean => Boolean(config.stripeSecretKey) && settings.checkout_enabled;

// ------------------------------------------------------------------ DTOs
function productDto(p: Row): Row {
  return {
    id: p.id,
    company_id: p.company_id,
    company_name: p.company_name ?? null,
    company_slug: p.company_slug ?? null,
    name: p.name,
    slug: p.slug,
    description: p.description ?? null,
    price_cents: Number(p.price_cents ?? 0),
    currency: p.currency ?? 'USD',
    category: p.category ?? null,
    cover_media_id: p.cover_media_id ?? null,
    cover_url: mediaUrl(p.cover_media_id),
    inventory: Number(p.inventory ?? 0),
    status: p.status,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

function orderDto(o: Row, items: Row[]): Row {
  return {
    id: o.id,
    order_number: o.order_number,
    company_id: o.company_id,
    company_name: o.company_name ?? null,
    company_slug: o.company_slug ?? null,
    buyer_user_id: o.buyer_user_id ?? null,
    buyer_email: o.buyer_email ?? null,
    buyer_name: o.buyer_name ?? null,
    status: o.status,
    subtotal_cents: Number(o.subtotal_cents ?? 0),
    currency: o.currency ?? 'USD',
    payment_provider: o.payment_provider ?? null,
    payment_ref: o.payment_ref ?? null,
    customer_name: o.customer_name ?? null,
    customer_email: o.customer_email ?? null,
    shipping_address: safeJson<Record<string, unknown>>(o.shipping_address, {}),
    created_at: o.created_at,
    updated_at: o.updated_at,
    paid_at: o.paid_at ?? null,
    items: items.map((it) => ({
      id: it.id,
      product_id: it.product_id ?? null,
      name: it.name_snapshot,
      unit_price_cents: Number(it.unit_price_cents ?? 0),
      quantity: Number(it.quantity ?? 0),
      line_total_cents: Number(it.unit_price_cents ?? 0) * Number(it.quantity ?? 0),
    })),
  };
}

async function attachItems(orders: Row[]): Promise<Row[]> {
  if (orders.length === 0) return [];
  const ids = orders.map((o) => o.id);
  const ph = ids.map((_, i) => `$${i + 1}`).join(', ');
  const items = await query(`select * from order_items where order_id in (${ph}) order by created_at asc`, ids);
  const byOrder = new Map<string, Row[]>();
  for (const it of items) {
    const list = byOrder.get(it.order_id) ?? [];
    list.push(it);
    byOrder.set(it.order_id, list);
  }
  return orders.map((o) => orderDto(o, byOrder.get(o.id) ?? []));
}

const ORDER_SELECT = `select o.*, c.name as company_name, c.slug as company_slug, u.email as buyer_email, p.display_name as buyer_name
  from orders o join companies c on c.id = o.company_id
  left join users u on u.id = o.buyer_user_id
  left join profiles p on p.user_id = o.buyer_user_id`;

/** Generates a readable, collision-resistant order number. */
function orderNumber(): string {
  return `KV-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

// ------------------------------------------------------------------ payment fulfilment
/**
 * Marks a pending order as paid (called only after verified payment provider confirmation).
 * Decrements stock, records the sale and notifies buyer + company. Idempotent.
 */
export async function markOrderPaid(orderId: string, provider: string, ref: string | null): Promise<{ order: Row; alreadyPaid: boolean }> {
  const settings = await getShopSettings();
  const result = await tx(async (q) => {
    const rows = await q('select * from orders where id = $1 for update', [orderId]);
    const order = rows[0];
    if (!order) fail(404, 'Order not found');
    if (order!.status !== 'pending_payment') return { order: order!, alreadyPaid: true };
    const items = await q('select * from order_items where order_id = $1', [orderId]);
    for (const it of items) {
      if (it.product_id) {
        await q('update products set inventory = greatest(inventory - $2, 0), updated_at = now() where id = $1', [it.product_id, Number(it.quantity)]);
      }
    }
    const subtotal = Number(order!.subtotal_cents ?? 0);
    const fee = Math.round((subtotal * settings.fee_bps) / 10000);
    await insertRow(
      'sales',
      {
        id: uuid(),
        order_id: orderId,
        company_id: order!.company_id,
        gross_cents: subtotal,
        fee_cents: fee,
        net_cents: subtotal - fee,
        currency: order!.currency ?? settings.currency,
        recorded_at: now().toISOString(),
      },
      { q },
    );
    const updated = await q(
      `update orders
          set status = 'paid', payment_provider = coalesce(payment_provider, $2), payment_ref = coalesce($3, payment_ref),
              paid_at = now(), updated_at = now()
        where id = $1
        returning *`,
      [orderId, provider, ref],
    );
    return { order: updated[0]!, alreadyPaid: false };
  });

  if (!result.alreadyPaid) {
    const order = result.order;
    if (order.buyer_user_id) {
      await notifyUser(order.buyer_user_id, {
        type: 'order_update',
        title: `Order ${order.order_number} confirmed`,
        body: 'Your payment was confirmed. The company has been notified and will process your order.',
        link: `/shop/orders/${order.id}`,
        entityType: 'order',
        entityId: order.id,
      });
    }
    const company = await one<{ owner_user_id: string | null; name: string }>('select owner_user_id, name from companies where id = $1', [order.company_id]);
    if (company?.owner_user_id) {
      await notifyUser(company.owner_user_id, {
        type: 'order_update',
        title: `New paid order ${order.order_number}`,
        body: `A customer completed payment for order ${order.order_number}. Review it in your shop orders.`,
        link: `/dashboard/orders`,
        entityType: 'order',
        entityId: order.id,
      });
    }
    await logActivity(null, 'order.paid', 'order', order.id, { order_number: order.order_number, company_id: order.company_id, provider });
  }
  return result;
}

/** Applies a company/admin initiated order status change with validated transitions. */
export async function applyOrderStatus(order: Row, nextStatus: string, actorUserId: string | null, options: { restock?: boolean } = {}): Promise<Row> {
  const current = String(order.status);
  const allowed: Record<string, string[]> = {
    fulfilled: ['paid'],
    cancelled: ['pending_payment'],
    refunded: ['paid', 'fulfilled'],
  };
  if (!allowed[nextStatus]) fail(400, 'Unsupported order status');
  if (!allowed[nextStatus]!.includes(current)) fail(409, `An order that is "${current.replace('_', ' ')}" cannot be marked as "${nextStatus}"`);

  if (nextStatus === 'refunded' && options.restock !== false) {
    const items = await query('select product_id, quantity from order_items where order_id = $1', [order.id]);
    for (const it of items) {
      if (it.product_id) {
        await query('update products set inventory = inventory + $2, updated_at = now() where id = $1', [it.product_id, Number(it.quantity)]);
      }
    }
  }
  const updated = await one('update orders set status = $2, updated_at = now() where id = $1 returning *', [order.id, nextStatus]);
  if (order.buyer_user_id) {
    const title =
      nextStatus === 'fulfilled'
        ? `Order ${order.order_number} fulfilled`
        : nextStatus === 'refunded'
          ? `Order ${order.order_number} refunded`
          : `Order ${order.order_number} cancelled`;
    const body =
      nextStatus === 'refunded'
        ? 'This order was refunded by the company. Any payment is returned through the original payment method by the payment provider.'
        : nextStatus === 'cancelled'
          ? 'This order was cancelled before payment was completed. No charge was made.'
          : 'Your order has been marked as fulfilled.';
    await notifyUser(order.buyer_user_id, {
      type: 'order_update',
      title,
      body,
      link: `/shop/orders/${order.id}`,
      entityType: 'order',
      entityId: order.id,
    });
  }
  await logActivity(actorUserId, `order.${nextStatus}`, 'order', order.id, { order_number: order.order_number, from: current, to: nextStatus });
  return updated ?? order;
}

// ------------------------------------------------------------------ public shop
shopRouter.get('/shop/products', async (req, res) => {
  const settings = await getShopSettings();
  const { limit, offset } = pageParams(req, 12, 48);
  const company = queryString(req, 'company');
  const category = queryString(req, 'category');
  const q = queryString(req, 'q');
  const sort = queryString(req, 'sort');

  const where: string[] = [`p.status = 'active'`, `c.status = 'approved'`];
  const params: unknown[] = [];
  if (company) {
    params.push(isUuid(company) ? company : null, company);
    where.push(`(p.company_id = $${params.length - 1} or c.slug = $${params.length})`);
  }
  if (category) {
    params.push(category);
    where.push(`p.category = $${params.length}`);
  }
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`(p.name ilike $${params.length} escape '\\' or coalesce(p.description, '') ilike $${params.length} escape '\\')`);
  }
  const orderBy =
    sort === 'price_asc'
      ? 'p.price_cents asc, p.created_at desc'
      : sort === 'price_desc'
        ? 'p.price_cents desc, p.created_at desc'
        : sort === 'name'
          ? 'p.name asc'
          : 'p.created_at desc';
  const rows = await query(
    `select p.*, c.name as company_name, c.slug as company_slug
       from products p join companies c on c.id = p.company_id
      where ${where.join(' and ')}
      order by ${orderBy}
      limit ${limit} offset ${offset}`,
    params,
  );
  const total = await one<{ c: number }>(
    `select count(*)::int as c from products p join companies c on c.id = p.company_id where ${where.join(' and ')}`,
    params,
  );
  const cats = await query<{ category: string }>(
    `select distinct p.category from products p join companies c on c.id = p.company_id
      where p.status = 'active' and c.status = 'approved' and p.category is not null order by 1 limit 30`,
  );
  res.json({
    items: rows.map(productDto),
    total: total?.c ?? 0,
    currency: settings.currency,
    categories: cats.map((c) => c.category),
    checkout_enabled: paymentsAvailable(settings),
    note: settings.note,
    shop_enabled: settings.enabled,
  });
});

shopRouter.get('/shop/products/:idOrSlug', async (req, res) => {
  const settings = await getShopSettings();
  const value = String(req.params.idOrSlug ?? '');
  const row = await one(
    `select p.*, c.name as company_name, c.slug as company_slug, c.logo_media_id as company_logo_media_id, c.banner_media_id as company_banner_media_id
       from products p join companies c on c.id = p.company_id
      where (p.id::text = $1 or p.slug = $1) and c.status = 'approved'
      limit 1`,
    [isUuid(value) ? value : '', value],
  );
  if (!row || row.status === 'archived') fail(404, 'Product not found');
  if (row.status !== 'active') fail(404, 'Product is not available');
  const related = await query(
    `select p.*, c.name as company_name, c.slug as company_slug
       from products p join companies c on c.id = p.company_id
      where p.company_id = $1 and p.status = 'active' and p.id <> $2
      order by p.created_at desc limit 4`,
    [row.company_id, row.id],
  );
  res.json({
    product: productDto(row),
    company: {
      id: row.company_id,
      name: row.company_name,
      slug: row.company_slug,
      logo_url: mediaUrl(row.company_logo_media_id),
      banner_url: mediaUrl(row.company_banner_media_id),
    },
    related: related.map(productDto),
    checkout_enabled: paymentsAvailable(settings),
    note: settings.note,
    currency: settings.currency,
  });
});

interface CartLine {
  product_id: string;
  quantity: number;
}

shopRouter.post('/shop/checkout', async (req, res) => {
  const user = requireUser(req);
  const body = (req.body ?? {}) as Record<string, any>;
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (rawItems.length === 0) fail(400, 'Your cart is empty');
  if (rawItems.length > 20) fail(400, 'An order can contain at most 20 different items');

  const merged = new Map<string, number>();
  for (const raw of rawItems) {
    const productId = requireUuidParam(raw?.product_id, 'items');
    const quantity = Math.trunc(Number(raw?.quantity ?? 1));
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > 20) fail(400, 'Quantity must be between 1 and 20');
    merged.set(productId, (merged.get(productId) ?? 0) + quantity);
  }
  const lines: CartLine[] = [...merged.entries()].map(([product_id, quantity]) => ({ product_id, quantity }));
  const ids = lines.map((l) => l.product_id);
  const ph = ids.map((_, i) => `$${i + 1}`).join(', ');
  const products = await query(
    `select p.*, c.status as company_status from products p join companies c on c.id = p.company_id where p.id in (${ph})`,
    ids,
  );
  const byId = new Map(products.map((p) => [p.id, p]));

  let companyId = '';
  let subtotal = 0;
  const currencies = new Set<string>();
  for (const line of lines) {
    const p = byId.get(line.product_id);
    if (!p) fail(404, 'An item in your cart is no longer available');
    if (p!.status !== 'active' || p!.company_status !== 'approved') fail(409, `"${p!.name}" is not available for purchase`);
    if (companyId && p!.company_id !== companyId) fail(400, 'One order can only contain items from a single company');
    companyId = p!.company_id;
    if (Number(p!.inventory) < line.quantity) fail(409, `Only ${Number(p!.inventory)} of "${p!.name}" left in stock`);
    subtotal += Number(p!.price_cents) * line.quantity;
    currencies.add(String(p!.currency ?? 'USD'));
  }
  if (currencies.size > 1) fail(400, 'All items in one order must use the same currency');
  const currency = [...currencies][0] ?? 'USD';

  const customerEmail = String(body.customer_email ?? user.email).trim().toLowerCase();
  if (!isEmail(customerEmail)) fail(400, 'A valid email address is required', { customer_email: 'invalid' });
  const customerName = String(body.customer_name ?? user.displayName ?? '').trim().slice(0, 160) || user.displayName;
  let shippingAddress: Record<string, unknown> = {};
  if (body.shipping_address && typeof body.shipping_address === 'object' && !Array.isArray(body.shipping_address)) {
    shippingAddress = body.shipping_address as Record<string, unknown>;
    if (JSON.stringify(shippingAddress).length > 4000) fail(400, 'Shipping address is too long');
  }

  const settings = await getShopSettings();
  if (!settings.enabled) fail(503, 'The shop is currently disabled by the platform');

  const orderId = uuid();
  const ts = now().toISOString();
  const number = orderNumber();
  await tx(async (q) => {
    await insertRow(
      'orders',
      {
        id: orderId,
        company_id: companyId,
        buyer_user_id: user.id,
        order_number: number,
        status: 'pending_payment',
        subtotal_cents: subtotal,
        currency,
        customer_name: customerName,
        customer_email: customerEmail,
        shipping_address: JSON.stringify(shippingAddress),
        created_at: ts,
        updated_at: ts,
      },
      { q },
    );
    for (const line of lines) {
      const p = byId.get(line.product_id)!;
      await insertRow(
        'order_items',
        {
          id: uuid(),
          order_id: orderId,
          product_id: p.id,
          name_snapshot: p.name,
          unit_price_cents: Number(p.price_cents),
          quantity: line.quantity,
          created_at: ts,
        },
        { q },
      );
    }
  });
  await logActivity(user.id, 'order.created', 'order', orderId, { order_number: number, company_id: companyId, subtotal_cents: subtotal }, clientIp(req));

  const order = await one(`${ORDER_SELECT} where o.id = $1`, [orderId]);
  const items = await query('select * from order_items where order_id = $1 order by created_at asc', [orderId]);
  const dto = orderDto(order!, items);

  if (!paymentsAvailable(settings)) {
    return res.status(201).json({
      checkout_enabled: false,
      message: settings.note || 'Online checkout is not enabled yet. Your order has been recorded as awaiting payment.',
      order: dto,
    });
  }

  // Create a real Stripe Checkout session for the recorded order.
  const params = new URLSearchParams();
  params.append('mode', 'payment');
  params.append('customer_email', customerEmail);
  params.append('client_reference_id', orderId);
  params.append('metadata[order_id]', orderId);
  params.append('success_url', `${originOf(req)}/shop/orders/${orderId}?checkout=success`);
  params.append('cancel_url', `${originOf(req)}/shop/orders/${orderId}?checkout=cancelled`);
  lines.forEach((line, index) => {
    const p = byId.get(line.product_id)!;
    params.append(`line_items[${index}][quantity]`, String(line.quantity));
    params.append(`line_items[${index}][price_data][currency]`, String(p.currency ?? currency).toLowerCase());
    params.append(`line_items[${index}][price_data][unit_amount]`, String(Number(p.price_cents)));
    params.append(`line_items[${index}][price_data][product_data][name]`, String(p.name).slice(0, 240));
  });

  try {
    const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.stripeSecretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });
    const data = (await stripeRes.json()) as Record<string, any>;
    if (!stripeRes.ok || !data?.id || !data?.url) {
      await query(`update orders set status = 'cancelled', updated_at = now() where id = $1 and status = 'pending_payment'`, [orderId]);
      fail(502, String(data?.error?.message ?? 'The payment provider could not start a checkout session'));
    }
    await query(`update orders set payment_provider = 'stripe', payment_ref = $2, updated_at = now() where id = $1`, [orderId, String(data.id)]);
    res.status(201).json({
      checkout_enabled: true,
      order: dto,
      checkout_url: String(data.url),
      checkout_session_id: String(data.id),
    });
  } catch (error) {
    if ((error as { status?: number; message?: string }).status) throw error;
    await query(`update orders set status = 'cancelled', updated_at = now() where id = $1 and status = 'pending_payment'`, [orderId]);
    fail(502, 'The payment provider is unreachable right now. Your order was not charged.');
  }
});

shopRouter.get('/shop/orders/mine', async (req, res) => {
  const user = requireUser(req);
  const orders = await query(`${ORDER_SELECT} where o.buyer_user_id = $1 order by o.created_at desc limit 100`, [user.id]);
  res.json({ items: await attachItems(orders) });
});

async function loadOrderForUser(req: express.Request, orderId: string): Promise<Row> {
  const user = requireUser(req);
  const order = await one(`${ORDER_SELECT} where o.id = $1`, [orderId]);
  if (!order) fail(404, 'Order not found');
  const allowed = user.isAdmin || order!.buyer_user_id === user.id || user.companies.some((c) => c.companyId === order!.company_id);
  if (!allowed) fail(403, 'You do not have access to this order');
  return order!;
}

shopRouter.get('/shop/orders/:id', async (req, res) => {
  const orderId = requireUuidParam(req.params.id, 'order');
  const order = await loadOrderForUser(req, orderId);
  const items = await query('select * from order_items where order_id = $1 order by created_at asc', [order.id]);
  res.json({ order: orderDto(order, items) });
});

/** After returning from the payment provider, re-verifies the session server-side before recording the sale. */
shopRouter.post('/shop/orders/:id/verify', async (req, res) => {
  const orderId = requireUuidParam(req.params.id, 'order');
  const order = await loadOrderForUser(req, orderId);
  if (order.status !== 'pending_payment' || order.payment_provider !== 'stripe' || !order.payment_ref || !config.stripeSecretKey) {
    const items = await query('select * from order_items where order_id = $1 order by created_at asc', [order.id]);
    return res.json({ order: orderDto(order, items), verified: false });
  }
  const stripeRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(String(order.payment_ref))}`, {
    headers: { Authorization: `Bearer ${config.stripeSecretKey}` },
  });
  const session = (await stripeRes.json()) as Record<string, any>;
  if (!stripeRes.ok) fail(502, 'Could not reach the payment provider to verify this payment');
  let verified = false;
  if (session?.payment_status === 'paid' || session?.payment_status === 'no_payment_required') {
    if (String(session?.metadata?.order_id ?? order.id) === order.id) {
      await markOrderPaid(order.id, 'stripe', String(session.payment_intent ?? session.id ?? ''));
      verified = true;
    }
  }
  const fresh = await one(`${ORDER_SELECT} where o.id = $1`, [order.id]);
  const items = await query('select * from order_items where order_id = $1 order by created_at asc', [order.id]);
  res.json({ order: orderDto(fresh!, items), verified });
});

function verifyStripeSignature(payload: Buffer, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const entries = header.split(',').map((part) => part.split('='));
  const timestamp = entries.find((p) => p[0] === 't')?.[1];
  const signatures = entries.filter((p) => p[0] === 'v1').map((p) => p[1] ?? '');
  if (!timestamp || signatures.length === 0) return false;
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > 900) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
  const expectedBuf = Buffer.from(expected);
  return signatures.some((sig) => {
    const buf = Buffer.from(sig);
    return buf.length === expectedBuf.length && crypto.timingSafeEqual(buf, expectedBuf);
  });
}

shopRouter.post('/shop/stripe/webhook', async (req, res) => {
  const secret = config.stripeWebhookSecret;
  if (!secret) fail(503, 'Payment webhooks are not configured');
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
  const signature = req.headers['stripe-signature'];
  if (!verifyStripeSignature(raw, typeof signature === 'string' ? signature : undefined, secret!)) {
    fail(400, 'Invalid webhook signature');
  }
  let event: Record<string, any> = {};
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') fail(400, 'Invalid webhook payload');
    event = parsed as Record<string, any>;
  } catch {
    fail(400, 'Invalid webhook payload');
  }
  const type = String(event?.type ?? '');
  const object = event?.data?.object ?? {};
  let handled = false;
  if (
    (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') &&
    (object.payment_status === 'paid' || object.payment_status === 'no_payment_required')
  ) {
    const orderId = String(object.metadata?.order_id ?? '');
    if (isUuid(orderId)) {
      const exists = await one('select id from orders where id = $1', [orderId]);
      if (exists) {
        await markOrderPaid(orderId, 'stripe', String(object.payment_intent ?? object.id ?? ''));
        handled = true;
      }
    }
  }
  res.json({ received: true, handled });
});

// ------------------------------------------------------------------ company shop management
async function requireShop(req: express.Request, companyParam: string) {
  const ctx = await requireCompanyAccess(req, companyParam, 'shop');
  return ctx;
}

function productFields(body: Record<string, any>, partial: boolean): Row {
  const out: Row = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name ?? '').trim();
    if (name.length < 2 || name.length > 160) fail(400, 'Product name must be between 2 and 160 characters', { name: 'invalid' });
    out.name = name;
  }
  if (!partial || body.description !== undefined) {
    const d = body.description === null || body.description === undefined ? null : String(body.description).trim();
    if (d && d.length > 8000) fail(400, 'Description is too long (max 8000 characters)');
    out.description = d && d.length ? d : null;
  }
  if (!partial || body.price_cents !== undefined) {
    const price = Math.trunc(Number(body.price_cents ?? 0));
    if (!Number.isFinite(price) || price < 0 || price > 100_000_000) fail(400, 'Price must be a non-negative amount');
    out.price_cents = price;
  }
  if (!partial || body.currency !== undefined) {
    const cur = String(body.currency ?? 'USD').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(cur)) fail(400, 'Currency must be a 3-letter code such as USD');
    out.currency = cur;
  }
  if (!partial || body.category !== undefined) {
    const cat = body.category === null || body.category === undefined ? null : String(body.category).trim();
    if (cat && cat.length > 80) fail(400, 'Category is too long (max 80 characters)');
    out.category = cat && cat.length ? cat : null;
  }
  if (!partial || body.inventory !== undefined) {
    const inv = Math.trunc(Number(body.inventory ?? 0));
    if (!Number.isFinite(inv) || inv < 0 || inv > 10_000_000) fail(400, 'Inventory must be a non-negative whole number');
    out.inventory = inv;
  }
  if (!partial || body.status !== undefined) {
    const status = String(body.status ?? 'draft');
    if (!['draft', 'active', 'archived'].includes(status)) fail(400, 'Status must be draft, active or archived');
    out.status = status;
  }
  if (!partial || body.cover_media_id !== undefined) {
    const cover = body.cover_media_id;
    if (cover === null || cover === '' || cover === undefined) out.cover_media_id = null;
    else {
      const id = requireUuidParam(cover, 'cover_media_id');
      out.cover_media_id = id;
    }
  }
  return out;
}

shopRouter.get('/company/:companyId/products', async (req, res) => {
  const { company } = await requireShop(req, String(req.params.companyId));
  const products = await query('select * from products where company_id = $1 order by created_at desc', [company.id]);
  const stats = await one(
    `select count(*) filter (where status = 'paid' or status = 'fulfilled')::int as paid_orders,
            count(*) filter (where status = 'pending_payment')::int as pending_orders
       from orders where company_id = $1`,
    [company.id],
  );
  const revenue = await one<{ gross: number; net: number }>(
    `select coalesce(sum(s.gross_cents), 0)::int as gross, coalesce(sum(s.net_cents), 0)::int as net
       from sales s join orders o on o.id = s.order_id
      where s.company_id = $1 and o.status in ('paid', 'fulfilled')`,
    [company.id],
  );
  res.json({
    items: products.map(productDto),
    stats: { paid_orders: stats?.paid_orders ?? 0, pending_orders: stats?.pending_orders ?? 0, gross_cents: revenue?.gross ?? 0, net_cents: revenue?.net ?? 0 },
  });
});

shopRouter.post('/company/:companyId/products', async (req, res) => {
  const { company } = await requireShop(req, String(req.params.companyId));
  const body = (req.body ?? {}) as Record<string, any>;
  const fields = productFields(body, false);
  if (fields.cover_media_id) {
    const media = await one('select id from media where id = $1 and company_id = $2', [fields.cover_media_id, company.id]);
    if (!media) fail(400, 'Cover image must be selected from this company’s media library');
  }
  const baseSlug = String(fields.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'product';
  let slug = baseSlug;
  const existing = await query<{ slug: string }>('select slug from products where company_id = $1', [company.id]);
  const taken = new Set(existing.map((e) => e.slug));
  if (taken.has(slug)) {
    let i = 2;
    while (taken.has(`${baseSlug}-${i}`)) i += 1;
    slug = `${baseSlug}-${i}`;
  }
  const ts = now().toISOString();
  const product = await insertRow('products', {
    id: uuid(),
    company_id: company.id,
    ...fields,
    slug,
    created_at: ts,
    updated_at: ts,
  });
  await logActivity(req.user!.id, 'product.created', 'product', product.id, { company_id: company.id }, clientIp(req));
  res.status(201).json({ product: productDto(product) });
});

shopRouter.patch('/company/:companyId/products/:id', async (req, res) => {
  const { company } = await requireShop(req, String(req.params.companyId));
  const productId = requireUuidParam(req.params.id, 'product');
  const existing = await one('select * from products where id = $1 and company_id = $2', [productId, company.id]);
  if (!existing) fail(404, 'Product not found');
  const fields = productFields((req.body ?? {}) as Record<string, any>, true);
  if (fields.cover_media_id) {
    const media = await one('select id from media where id = $1 and company_id = $2', [fields.cover_media_id, company.id]);
    if (!media) fail(400, 'Cover image must be selected from this company’s media library');
  }
  const cols = Object.keys(fields);
  if (cols.length === 0) return res.json({ product: productDto(existing!) });
  const params = cols.map((c) => fields[c]);
  params.push(productId);
  const sets = cols.map((c, i) => `${c} = $${i + 1}`);
  const updated = await one(`update products set ${sets.join(', ')}, updated_at = now() where id = $${params.length} returning *`, params);
  await logActivity(req.user!.id, 'product.updated', 'product', productId, { company_id: company.id, fields: cols }, clientIp(req));
  res.json({ product: productDto(updated!) });
});

shopRouter.delete('/company/:companyId/products/:id', async (req, res) => {
  const { company } = await requireShop(req, String(req.params.companyId));
  const productId = requireUuidParam(req.params.id, 'product');
  const existing = await one('select * from products where id = $1 and company_id = $2', [productId, company.id]);
  if (!existing) fail(404, 'Product not found');
  await query(`update products set status = 'archived', updated_at = now() where id = $1`, [productId]);
  await logActivity(req.user!.id, 'product.archived', 'product', productId, { company_id: company.id }, clientIp(req));
  res.json({ ok: true });
});

shopRouter.get('/company/:companyId/orders', async (req, res) => {
  const { company } = await requireShop(req, String(req.params.companyId));
  const status = queryString(req, 'status');
  const q = queryString(req, 'q');
  const { limit, offset } = pageParams(req, 20, 60);
  const where = ['o.company_id = $1'];
  const params: unknown[] = [company.id];
  if (status) {
    params.push(status);
    where.push(`o.status = $${params.length}`);
  }
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`(o.order_number ilike $${params.length} escape '\\' or coalesce(o.customer_email, '') ilike $${params.length} escape '\\' or coalesce(o.customer_name, '') ilike $${params.length} escape '\\')`);
  }
  const rows = await query(
    `${ORDER_SELECT} where ${where.join(' and ')} order by o.created_at desc limit ${limit} offset ${offset}`,
    params,
  );
  const total = await one<{ c: number }>(`select count(*)::int as c from orders o where ${where.join(' and ')}`, params);
  res.json({ items: await attachItems(rows), total: total?.c ?? 0 });
});

shopRouter.patch('/company/:companyId/orders/:id', async (req, res) => {
  const { company } = await requireShop(req, String(req.params.companyId));
  const orderId = requireUuidParam(req.params.id, 'order');
  const order = await one('select * from orders where id = $1 and company_id = $2', [orderId, company.id]);
  if (!order) fail(404, 'Order not found');
  const status = String((req.body ?? {}).status ?? '');
  const updated = await applyOrderStatus(order, status, req.user!.id);
  const full = await one(`${ORDER_SELECT} where o.id = $1`, [orderId]);
  const items = await query('select * from order_items where order_id = $1 order by created_at asc', [orderId]);
  res.json({ order: orderDto(full ?? updated, items) });
});
