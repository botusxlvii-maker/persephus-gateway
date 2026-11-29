import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const buyerName = String(body.buyerName || 'Customer').trim();
    const itemName = String(body.itemName || 'Orbital Storage Allocation').trim();
    const amountUsd = Math.max(1, Number(body.amountUsd || 0));
    const escrowState = body.escrowState || 'Pending Funding';

    const orderId = `ORD-${Date.now().toString().slice(-6)}`;
    const deliveryToken = `obx_dlv_${Math.random().toString(36).slice(2, 12)}`;

    const { error: dbError } = await supabase.from('orders').insert([
      {
        id: orderId,
        buyer_name: buyerName,
        item_name: itemName,
        amount_usd: amountUsd,
        escrow_state: escrowState,
        delivery_token: deliveryToken
      }
    ]);

    if (dbError) {
      return { statusCode: 500, body: JSON.stringify({ error: dbError.message }) };
    }

    if (escrowState === 'Funded in Escrow') {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, escrowState })
      };
    }

    const host = event.headers['x-forwarded-host'] || event.headers.host;
    const proto = event.headers['x-forwarded-proto'] || 'https';
    const origin = `${proto}://${host}`;

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: itemName,
              description: `Persephus OS Orbital Vault Order (${orderId}) — Buyer: ${buyerName}`
            },
            unit_amount: Math.round(amountUsd * 100)
          },
          quantity: 1
        }
      ],
      success_url: `${origin}/vault.html?checkout=success&orderId=${encodeURIComponent(orderId)}#orders`,
      cancel_url: `${origin}/vault.html?checkout=cancelled&orderId=${encodeURIComponent(orderId)}#orders`
    });

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, checkoutUrl: session.url })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: err.message })
    };
  }
};