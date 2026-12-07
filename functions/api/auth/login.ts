// Cloudflare Pages Function for /api/auth/login
import { getSupabaseClient, isSupabaseConfigured } from '../../../src/server/supabaseStore.js';
import { signAuthTokenAsync } from '../../../src/server/authToken.js';

function getCorsHeaders(request?: Request): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
  };
  if (request) {
    const origin = request.headers.get('Origin');
    const urlOrigin = new URL(request.url).origin;
    if (origin && origin === urlOrigin) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }
  }
  return headers;
}

function jsonResponse(data: any, status = 200, request?: Request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...getCorsHeaders(request),
    },
  });
}

async function computeHmacSha256(password: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyData = encoder.encode('atal_salt_2026_pk');
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(password));
  return Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export const onRequestOptions = async ({ request }: { request: Request }) => {
  return new Response(null, { status: 204, headers: getCorsHeaders(request) });
};

const GMAIL_REGEX = /^[a-z0-9._%+-]+@gmail\.com$/i;
function isValidGmail(email: string): boolean {
  return GMAIL_REGEX.test(String(email || '').trim());
}
function isStaffOrAdminRole(role?: string | null): boolean {
  return role === 'admin' || role === 'staff' || role === 'employee';
}

export const onRequestPost = async (context: { request: Request; env?: any }) => {
  const { request, env } = context;
  try {
    const body: any = await request.json().catch(() => ({}));
    const { email, password, portal } = body || {};

    if (!email || !password) {
      return jsonResponse({ error: 'Email and password required' }, 400, request);
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const rawPass = String(password).trim();
    const passHash = await computeHmacSha256(rawPass);
    const requestedPortal = portal === 'admin' || portal === 'customer' ? portal : undefined;

    if (requestedPortal === 'customer' && !isValidGmail(cleanEmail)) {
      return jsonResponse({ error: 'Customer login requires a valid Gmail address (@gmail.com).' }, 400, request);
    }

    // 1. If Supabase is configured, verify strictly against stored password_hash
    if (isSupabaseConfigured(env)) {
      const client = getSupabaseClient(env);
      if (client) {
        let { data: dbUser, error } = await client
          .from('customers')
          .select('id, email, password_hash, full_name, phone, role')
          .eq('email', cleanEmail)
          .maybeSingle();

        // Auto-migrate legacy Supabase email if signing in with new @atal.pak username
        if (!dbUser && cleanEmail === 'uatal.pk@atal.pak') {
          const legacyRes = await client
            .from('customers')
            .select('id, email, password_hash, full_name, phone, role')
            .eq('email', 'uatal.pk@gmail.com')
            .maybeSingle();
          if (legacyRes.data) {
            await client
              .from('customers')
              .update({ email: 'uatal.pk@atal.pak', full_name: 'Umer (Administrator)', role: 'admin', updated_at: new Date().toISOString() })
              .eq('id', legacyRes.data.id);
            dbUser = { ...legacyRes.data, email: 'uatal.pk@atal.pak', full_name: 'Umer (Administrator)', role: 'admin' };
            error = null;
          }
        } else if (!dbUser && cleanEmail === 'ali@atal.pak') {
          const legacyRes = await client
            .from('customers')
            .select('id, email, password_hash, full_name, phone, role')
            .eq('email', 'ali@atal.com')
            .maybeSingle();
          if (legacyRes.data) {
            await client
              .from('customers')
              .update({ email: 'ali@atal.pak', full_name: 'Ali (Staff)', role: 'staff', updated_at: new Date().toISOString() })
              .eq('id', legacyRes.data.id);
            dbUser = { ...legacyRes.data, email: 'ali@atal.pak', full_name: 'Ali (Staff)', role: 'staff' };
            error = null;
          }
        }

        if (dbUser && !error) {
          if (!constantTimeEqual(String(dbUser.password_hash || '').toLowerCase(), passHash.toLowerCase())) {
            return jsonResponse({ error: 'Invalid email or password' }, 401, request);
          }

          const userIsStaff = isStaffOrAdminRole(dbUser.role);
          if (requestedPortal === 'customer' && userIsStaff) {
            return jsonResponse({
              error: 'Administrator and staff accounts must sign in through the Admin / Staff Portal at the bottom of the website.',
            }, 403, request);
          }
          if (requestedPortal === 'admin' && !userIsStaff) {
            return jsonResponse({
              error: 'Unauthorized: Customer accounts cannot sign in to the Admin / Staff Portal.',
            }, 403, request);
          }
          if (!requestedPortal && !userIsStaff && !isValidGmail(cleanEmail)) {
            return jsonResponse({
              error: 'Customer login requires a valid Gmail address (@gmail.com).',
            }, 403, request);
          }

          const user = {
            id: dbUser.id,
            email: dbUser.email,
            full_name: dbUser.full_name,
            phone: dbUser.phone || '03719150297',
            role: dbUser.role || 'customer',
          };
          const token = await signAuthTokenAsync(user.id, user.role, env);
          return jsonResponse({ user, token }, 200, request);
        }
      }
    }

    // 2. Bootstrap default Staff / Admin account ONLY when not found in customers table
    if (cleanEmail === 'uatal.pk@atal.pak' && rawPass === 'Umer@9157') {
      if (requestedPortal === 'customer') {
        return jsonResponse({
          error: 'Administrator and staff accounts must sign in through the Admin / Staff Portal at the bottom of the website.',
        }, 403, request);
      }
      const user = {
        id: 'usr_admin_uatal',
        email: 'uatal.pk@atal.pak',
        full_name: 'Umer (Administrator)',
        phone: '03719150297',
        role: 'admin',
      };
      if (isSupabaseConfigured(env)) {
        const client = getSupabaseClient(env);
        if (client) {
          await client.from('customers').upsert({
            id: user.id,
            email: user.email,
            password_hash: passHash,
            full_name: user.full_name,
            phone: user.phone,
            role: user.role,
          }, { onConflict: 'email' });
        }
      }
      const token = await signAuthTokenAsync(user.id, user.role, env);
      return jsonResponse({ user, token }, 200, request);
    }

    if (cleanEmail === 'ali@atal.pak' && rawPass === 'Ali@297') {
      if (requestedPortal === 'customer') {
        return jsonResponse({
          error: 'Administrator and staff accounts must sign in through the Admin / Staff Portal at the bottom of the website.',
        }, 403, request);
      }
      const user = {
        id: 'usr_emp_ali',
        email: 'ali@atal.pak',
        full_name: 'Ali (Staff)',
        phone: '03719150297',
        role: 'staff',
      };
      if (isSupabaseConfigured(env)) {
        const client = getSupabaseClient(env);
        if (client) {
          await client.from('customers').upsert({
            id: user.id,
            email: user.email,
            password_hash: passHash,
            full_name: user.full_name,
            phone: user.phone,
            role: user.role,
          }, { onConflict: 'email' });
        }
      }
      const token = await signAuthTokenAsync(user.id, user.role, env);
      return jsonResponse({ user, token }, 200, request);
    }

    return jsonResponse({ error: 'Invalid email or password' }, 401, request);
  } catch (err: any) {
    return jsonResponse({ error: err?.message || 'Authentication error' }, 500, request);
  }
};

export const onRequest = async (context: { request: Request; env?: any }) => {
  const { request } = context;
  if (request.method === 'OPTIONS') return onRequestOptions({ request });
  if (request.method === 'POST') return onRequestPost(context);

  return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
    status: 405,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Allow: 'POST, OPTIONS',
      ...getCorsHeaders(request),
    },
  });
};
