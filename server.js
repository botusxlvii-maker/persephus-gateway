import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Initialize Stripe with Managed Payments-compatible API version
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, {
      apiVersion: '2025-03-31.basil'
    })
  : null;

// Initialize Supabase (falls back to in-memory store if env vars are missing)
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
const supabase =
  supabaseUrl && supabaseKey
    ? createClient(supabaseUrl, supabaseKey)
    : null;

let memoryOrders = [];

// 1. Fetch all orders from Supabase (or in-memory fallback)
app.get('/api/orders', async (req, res) => {
  try {
    if (supabase) {
      const { data, error } = await supabase
        .from('orders')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) throw error;
      return res.json({ orders: data || [] });
    }
    return res.json({ orders: memoryOrders });
  } catch (err) {
    console.error('GET /api/orders error:', err.message);
    return res.status(500).json({ error: err.message, orders: memoryOrders });
  }
});

// 2. Create an order in Supabase + create a Stripe Checkout Session
app.post('/api/checkout', async (req, res) => {
  try {
    const {
      buyerName = 'Customer',
      itemName = '1 TB Orbital Cloud Storage Block (30-Day Lease)',
      amountUsd = 2500,
      escrowState = 'Pending Funding',
      currency = 'usd'
    } = req.body || {};

    const numericAmount = Math.max(1, Math.round(Number(amountUsd) || 2500));
    const orderId = 'ORD-' + Date.now();
    const deliveryToken = 'obx_dlv_' + Math.random().toString(36).slice(2, 12);

    const newOrder = {
      id: orderId,
      buyer_name: buyerName,
      item_name: itemName,
      amount_usd: numericAmount,
      escrow_state: escrowState,
      delivery_token: deliveryToken
    };

    // Save order to Supabase first
    if (supabase) {
      const { error: dbError } = await supabase.from('orders').insert([newOrder]);
      if (dbError) {
        console.error('Supabase insert error:', dbError.message);
      }
    } else {
      memoryOrders.unshift(newOrder);
    }

    // If user chose "Save as Funded in Escrow (Skip Stripe Redirect)", return immediately
    if (escrowState !== 'Pending Funding') {
      return res.json({ order: newOrder });
    }

    if (!stripe) {
      return res.status(400).json({
        error: 'STRIPE_SECRET_KEY is missing in .env'
      });
    }

    const origin = `${req.protocol}://${req.get('host')}`;

    // Stripe Checkout Session (with apiVersion 2025-03-31.basil + tax_code for Managed Payments)
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency,
            product_data: {
              name: itemName,
              description: `Buyer: ${buyerName} • Order ${orderId}`,
              tax_code: 'txcd_10103001'
            },
            unit_amount: numericAmount * 100
          },
          quantity: 1
        }
      ],
      metadata: {
        order_id: orderId,
        buyer_name: buyerName,
        item_name: itemName
      },
      success_url: `${origin}/vault.html?checkout=success&orderId=${encodeURIComponent(orderId)}#orders`,
      cancel_url: `${origin}/vault.html?checkout=cancelled&orderId=${encodeURIComponent(orderId)}#orders`
    });

    return res.json({
      order: newOrder,
      checkoutUrl: session.url
    });
  } catch (err) {
    console.error('POST /api/checkout error:', err.message);
    return res.status(err.statusCode || 400).json({
      error: err.message || 'Stripe Checkout session failed'
    });
  }
});

// 3. Update escrow state (Simulated Escrow, Downlink Complete, or Settled)
app.post('/api/orders/:id/settle', async (req, res) => {
  try {
    const { id } = req.params;
    const { escrowState = 'Funded in Escrow' } = req.body || {};

    if (supabase) {
      const { data, error } = await supabase
        .from('orders')
        .update({ escrow_state: escrowState })
        .eq('id', id)
        .select();

      if (error) throw error;
      return res.json({ order: data?.[0] || { id, escrow_state: escrowState } });
    }

    const found = memoryOrders.find((o) => String(o.id) === String(id));
    if (found) found.escrow_state = escrowState;
    return res.json({ order: found || { id, escrow_state: escrowState } });
  } catch (err) {
    console.error('POST /api/orders/:id/settle error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// 4. Optional workload dispatch endpoint
app.post('/workloads', (req, res) => {
  return res.json({ status: 'accepted', job: req.body });
});

app.listen(PORT, () => {
  console.log(`Persephus gateway running on http://localhost:${PORT}`);
});