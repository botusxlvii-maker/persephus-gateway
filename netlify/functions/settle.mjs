import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  try {
    const parts = event.path.split('/').filter(Boolean);
    const ordersIdx = parts.indexOf('orders');
    const orderId = ordersIdx !== -1 ? parts[ordersIdx + 1] : null;

    if (!orderId) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing orderId in URL' }) };
    }

    const body = JSON.parse(event.body || '{}');
    const nextState = body.escrowState || 'Funded in Escrow';

    const { data, error } = await supabase
      .from('orders')
      .update({ escrow_state: nextState })
      .eq('id', orderId)
      .select()
      .single();

    if (error) {
      return { statusCode: 500, body: JSON.stringify({ error: error.message }) };
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: data })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: err.message })
    };
  }
};