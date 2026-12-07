import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { db, hashPassword } from './db.js';
import { signAuthTokenAsync, verifyAuthTokenAsync } from './authToken.js';
import { JazzCashGateway, EasypaisaGateway } from './payments.js';
import {
  getSupabaseClient,
  isSupabaseConfigured,
  getSupabaseDiagnostics,
  fetchSettingsFromSupabase,
  updateSettingsInSupabase,
  fetchCategoriesFromSupabase,
  saveCategoryInSupabase,
  deleteCategoryInSupabase,
  fetchProductsFromSupabase,
  fetchProductBySlugOrIdFromSupabase,
  saveProductInSupabase,
  deleteProductInSupabase,
  fetchBannersFromSupabase,
  saveBannerInSupabase,
  deleteBannerInSupabase,
  fetchSectionsFromSupabase,
  saveSectionsInSupabase,
  fetchLaunchSoonFromSupabase,
  saveLaunchSoonInSupabase,
  deleteLaunchSoonInSupabase,
  fetchCouponsFromSupabase,
  saveCouponInSupabase,
  deleteCouponInSupabase,
  fetchOrdersFromSupabase,
  fetchCustomerOrdersFromSupabase,
  updateOrderStatusInSupabase,
  createOrderInSupabase,
  fetchStaffFromSupabase,
  updateStaffPasswordInSupabase,
  upsertStaffAccountInSupabase,
  uploadImageToSupabaseStorage,
  generateLiveDatabaseSchema,
  fetchNotificationsFromSupabase,
  createNotificationInSupabase,
  markNotificationReadInSupabase,
  markAllNotificationsReadInSupabase,
  deleteNotificationInSupabase,
  fetchWishlistFromSupabase,
  toggleWishlistInSupabase,
  fetchProductsByIdsFromSupabase,
  createReminderInSupabase,
} from './supabaseStore.js';

export const router = express.Router();

type SyncDomain =
  | 'products'
  | 'categories'
  | 'orders'
  | 'banners'
  | 'homepage'
  | 'launch_soon'
  | 'coupons'
  | 'settings'
  | 'staff'
  | 'notifications';

interface SyncStatePayload {
  version: number;
  updatedAt: string;
  domains: Record<string, number>;
}

function getLocalSyncState(): SyncStatePayload {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = '_sync_state'").get() as { value: string } | undefined;
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      return {
        version: Number(parsed.version) || 1,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        domains: parsed.domains && typeof parsed.domains === 'object' ? parsed.domains : {},
      };
    }
  } catch {}
  return { version: 1, updatedAt: new Date().toISOString(), domains: {} };
}

async function getSyncStateAsync(): Promise<SyncStatePayload> {
  if (isSupabaseConfigured()) {
    try {
      const sbSettings = await fetchSettingsFromSupabase();
      if (sbSettings && sbSettings._sync_state) {
        const parsed = typeof sbSettings._sync_state === 'string'
          ? JSON.parse(sbSettings._sync_state)
          : sbSettings._sync_state;
        return {
          version: Number(parsed?.version) || 1,
          updatedAt: parsed?.updatedAt || new Date().toISOString(),
          domains: parsed?.domains && typeof parsed.domains === 'object' ? parsed.domains : {},
        };
      }
    } catch {}
  }
  return getLocalSyncState();
}

function bumpSyncState(domains: SyncDomain[]): SyncStatePayload {
  const prev = getLocalSyncState();
  const nextVersion = (Number(prev.version) || 1) + 1;
  const nowIso = new Date().toISOString();
  const nextDomains = { ...(prev.domains || {}) };
  for (const d of domains) {
    nextDomains[d] = nextVersion;
  }
  const nextState: SyncStatePayload = {
    version: nextVersion,
    updatedAt: nowIso,
    domains: nextDomains,
  };
  const serialized = JSON.stringify(nextState);
  try {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('_sync_state', ?)").run(serialized);
  } catch {}
  if (isSupabaseConfigured()) {
    updateSettingsInSupabase({ _sync_state: serialized }).catch(() => {});
  }
  return nextState;
}

const GMAIL_REGEX = /^[a-z0-9._%+-]+@gmail\.com$/i;
function isValidGmail(email: string): boolean {
  return GMAIL_REGEX.test(String(email || '').trim());
}

function isStaffOrAdminRole(role?: string | null): boolean {
  return role === 'admin' || role === 'staff' || role === 'employee';
}

function stripInternalObjectSettings(settings: Record<string, any>): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(settings || {})) {
    if (!k.startsWith('_')) clean[k] = v;
  }
  return clean;
}

function stripPublicSensitiveSettings(settings: Record<string, any>): Record<string, any> {
  const clean = stripInternalObjectSettings(settings);
  delete clean['jazzcash_password'];
  delete clean['jazzcash_integrity_salt'];
  delete clean['easypaisa_hash_key'];
  return clean;
}

// Helper to parse JSON fields safely
function safeJsonParse<T>(val: string | null | undefined, fallback: T): T {
  if (!val) return fallback;
  try {
    return JSON.parse(val) as T;
  } catch {
    return fallback;
  }
}

// Signed Session / Token Verification (Unified across Express & Cloudflare Edge)
async function getAuthenticatedUserAsync(req: Request) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return null;
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;

  const verified = await verifyAuthTokenAsync(token);
  if (!verified) return null;

  if (isSupabaseConfigured()) {
    try {
      const client = getSupabaseClient();
      if (client) {
        const { data: sbUser } = await client
          .from('customers')
          .select('id, email, full_name, phone, role')
          .eq('id', verified.userId)
          .maybeSingle();
        if (sbUser) return sbUser;
      }
    } catch {}
  }

  try {
    let user = db.prepare('SELECT id, email, full_name, phone, role FROM customers WHERE id = ?').get(verified.userId) as any;
    if (!user) {
      if (verified.userId === 'usr_admin_uatal') {
        user = { id: 'usr_admin_uatal', email: 'uatal.pk@atal.pak', full_name: 'Umer (Administrator)', phone: '03719150297', role: 'admin' };
      } else if (verified.userId === 'usr_emp_ali') {
        user = { id: 'usr_emp_ali', email: 'ali@atal.pak', full_name: 'Ali (Staff)', phone: '03719150297', role: 'staff' };
      }
    }
    return user || null;
  } catch {
    return null;
  }
}

async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const user = await getAuthenticatedUserAsync(req);
  if (!user || !isStaffOrAdminRole(user.role)) {
    return res.status(403).json({ error: 'Unauthorized: Staff or Administrator access required' });
  }
  (req as any).user = user;
  next();
}

// Prevent proxy/browser caching on all admin endpoints
router.use('/admin', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Lightweight public sync version check for cross-device storefront cache invalidation
router.get('/sync-version', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const state = await getSyncStateAsync();
  res.json({ version: state.version, updatedAt: state.updatedAt });
});

// -------------------------------------------------------------
// 1. PUBLIC STORE CONFIG & HOMEPAGE
// -------------------------------------------------------------

const NUMERIC_SETTING_KEYS = new Set([
  'free_shipping_threshold',
  'default_shipping_fee',
  'min_order_amount',
  'header_logo_height',
]);

function formatPublicSettings(rows: { key: string; value: string }[]): Record<string, any> {
  const settings: Record<string, any> = {};
  for (const r of rows) {
    if (r.key.startsWith('_')) continue;
    if (r.value === 'true') {
      settings[r.key] = true;
    } else if (r.value === 'false') {
      settings[r.key] = false;
    } else if (NUMERIC_SETTING_KEYS.has(r.key)) {
      const num = Number(r.value);
      settings[r.key] = !isNaN(num) ? num : 0;
    } else {
      settings[r.key] = String(r.value ?? '');
    }
  }
  // Don't expose sensitive gateway passwords/salts publicly
  delete settings['jazzcash_password'];
  delete settings['jazzcash_integrity_salt'];
  delete settings['easypaisa_hash_key'];
  return settings;
}

router.get(['/config', '/settings'], async (req, res) => {
  try {
    const isFresh = req.query.fresh === '1';
    res.setHeader('Cache-Control', isFresh ? 'no-store' : 'public, max-age=30, stale-while-revalidate=120');
    if (isSupabaseConfigured()) {
      const sbSettings = await fetchSettingsFromSupabase();
      if (sbSettings) return res.json(stripPublicSensitiveSettings(sbSettings));
    }
    const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const settings = formatPublicSettings(rows);
    res.json(settings);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/homepage', async (req, res) => {
  try {
    const isFresh = req.query.fresh === '1';
    res.setHeader('Cache-Control', isFresh ? 'no-store' : 'public, max-age=30, stale-while-revalidate=120');

    if (isSupabaseConfigured()) {
      const [sbSettings, sbSections, sbBanners, sbCats, sbProds, sbLaunch] = await Promise.all([
        fetchSettingsFromSupabase(),
        fetchSectionsFromSupabase(),
        fetchBannersFromSupabase(),
        fetchCategoriesFromSupabase(),
        fetchProductsFromSupabase(),
        fetchLaunchSoonFromSupabase(),
      ]);
      if (sbSettings && sbCats && sbProds) {
        return res.json({
          settings: stripPublicSensitiveSettings(sbSettings),
          sections: sbSections && sbSections.length > 0 ? sbSections : db.prepare('SELECT * FROM homepage_sections ORDER BY display_order ASC').all(),
          banners: sbBanners ? sbBanners.filter((b: any) => b.is_active) : [],
          categories: sbCats,
          festive_deals: sbProds.filter((p: any) => p.festive_deal === 1).slice(0, 10),
          spotlight_products: sbProds.filter((p: any) => p.spotlight === 1).slice(0, 6),
          new_launches: sbProds.filter((p: any) => p.new_launch === 1).slice(0, 10),
          launch_soon: sbLaunch ? sbLaunch.filter((l: any) => l.is_active) : [],
          catalog_sample: sbProds.slice(0, 12),
        });
      }
    }

    // 1. Settings
    const settingRows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const settings = formatPublicSettings(settingRows);

    // 2. Sections
    const sections = db.prepare('SELECT * FROM homepage_sections ORDER BY display_order ASC').all();

    // 3. Active Banners
    const banners = db.prepare(`
      SELECT * FROM banners 
      WHERE is_active = 1 
      ORDER BY display_order ASC
    `).all();

    // 4. Categories (Main 5 in row)
    const categories = db.prepare(`
      SELECT * FROM categories 
      ORDER BY display_order ASC
    `).all() as any[];

    for (const cat of categories) {
      const subs = db.prepare('SELECT * FROM subcategories WHERE category_id = ? ORDER BY display_order ASC').all(cat.id);
      cat.subcategories = subs;
      const count = db.prepare('SELECT COUNT(*) as c FROM products WHERE category_id = ?').get(cat.id) as { c: number };
      cat.product_count = count.c;
    }

    // Helper to enrich product with parsed images and variants
    const enrichProduct = (p: any) => {
      p.images = safeJsonParse(p.images, []);
      p.variants = db.prepare('SELECT * FROM product_variants WHERE product_id = ?').all(p.id);
      return p;
    };

    // 5. Section 3: Festive Deals
    const festiveRaw = db.prepare(`
      SELECT p.*, c.name as category_name 
      FROM products p 
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.festive_deal = 1
      ORDER BY p.festive_deal_order ASC, p.created_at DESC
      LIMIT 10
    `).all();
    const festive_deals = festiveRaw.map(enrichProduct);

    // 6. Section 4: Spotlight Products
    const spotlightRaw = db.prepare(`
      SELECT p.*, c.name as category_name 
      FROM products p 
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.spotlight = 1
      ORDER BY p.spotlight_order ASC, p.created_at DESC
      LIMIT 6
    `).all();
    const spotlight_products = spotlightRaw.map(enrichProduct);

    // 7. Section 6: New Launch
    const newLaunchRaw = db.prepare(`
      SELECT p.*, c.name as category_name 
      FROM products p 
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.new_launch = 1
      ORDER BY p.new_launch_order ASC, p.created_at DESC
      LIMIT 10
    `).all();
    const new_launches = newLaunchRaw.map(enrichProduct);

    // 8. Section 7: Launch Soon
    const launch_soon = db.prepare(`
      SELECT * FROM launch_soon 
      WHERE is_active = 1
      ORDER BY display_order ASC
    `).all();

    // 9. Section 5: Initial Catalog Sample
    const catalogRaw = db.prepare(`
      SELECT p.*, c.name as category_name 
      FROM products p 
      LEFT JOIN categories c ON p.category_id = c.id
      ORDER BY p.created_at DESC
      LIMIT 12
    `).all();
    const catalog_sample = catalogRaw.map(enrichProduct);

    res.json({
      settings,
      sections,
      banners,
      categories,
      festive_deals,
      spotlight_products,
      new_launches,
      launch_soon,
      catalog_sample
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 2. CATEGORIES & TAXONOMY
// -------------------------------------------------------------

router.get('/categories', async (req, res) => {
  try {
    const isFresh = req.query.fresh === '1';
    res.setHeader('Cache-Control', isFresh ? 'no-store' : 'public, max-age=60, stale-while-revalidate=180');
    if (isSupabaseConfigured()) {
      const sbCats = await fetchCategoriesFromSupabase();
      if (sbCats) return res.json(sbCats);
    }
    const cats = db.prepare('SELECT * FROM categories ORDER BY display_order ASC').all() as any[];
    for (const c of cats) {
      c.subcategories = db.prepare('SELECT * FROM subcategories WHERE category_id = ? ORDER BY display_order ASC').all(c.id);
      const count = db.prepare('SELECT COUNT(*) as c FROM products WHERE category_id = ?').get(c.id) as { c: number };
      c.product_count = count.c;
    }
    res.json(cats);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 3. PRODUCTS & SEARCH
// -------------------------------------------------------------

router.get('/products', async (req, res) => {
  try {
    const isFresh = req.query.fresh === '1';
    res.setHeader('Cache-Control', isFresh ? 'no-store' : 'public, max-age=30, stale-while-revalidate=120');
    const {
      search,
      category,
      subcategory,
      min_price,
      max_price,
      brand,
      sort = 'newest',
      page = '1',
      limit = '12'
    } = req.query;

    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNum = Math.max(1, Math.min(50, parseInt(limit as string, 10) || 12));
    const offset = (pageNum - 1) * limitNum;

    if (isSupabaseConfigured()) {
      const sbProds = await fetchProductsFromSupabase();
      if (sbProds) {
        let prods = [...sbProds];
        if (category) {
          const catStr = String(category);
          prods = prods.filter((p: any) => p.category_id === catStr || p.category_slug === catStr);
        }
        if (subcategory) {
          const subStr = String(subcategory);
          prods = prods.filter((p: any) => p.subcategory_id === subStr || p.subcategory_slug === subStr);
        }
        if (brand) {
          prods = prods.filter((p: any) => String(p.brand || '').toLowerCase() === String(brand).toLowerCase());
        }
        if (min_price !== undefined && min_price !== '') {
          const minP = Number(min_price);
          if (!isNaN(minP)) prods = prods.filter((p: any) => Number(p.sale_price || 0) >= minP);
        }
        if (max_price !== undefined && max_price !== '') {
          const maxP = Number(max_price);
          if (!isNaN(maxP)) prods = prods.filter((p: any) => Number(p.sale_price || 0) <= maxP);
        }
        if (search) {
          const q = String(search).toLowerCase();
          prods = prods.filter((p: any) =>
            p.name?.toLowerCase().includes(q) ||
            p.brand?.toLowerCase().includes(q) ||
            p.description?.toLowerCase().includes(q) ||
            p.sku?.toLowerCase().includes(q)
          );
        }
        if (sort === 'price_asc') {
          prods.sort((a: any, b: any) => Number(a.sale_price || 0) - Number(b.sale_price || 0));
        } else if (sort === 'price_desc') {
          prods.sort((a: any, b: any) => Number(b.sale_price || 0) - Number(a.sale_price || 0));
        } else if (sort === 'popular') {
          prods.sort((a: any, b: any) => (Number(b.reviews_count || 0) - Number(a.reviews_count || 0)) || (Number(b.rating || 0) - Number(a.rating || 0)));
        } else {
          prods.sort((a: any, b: any) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
        }
        const total = prods.length;
        return res.json({
          products: prods.slice(offset, offset + limitNum),
          pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.max(1, Math.ceil(total / limitNum)) },
        });
      }
    }

    const conditions: string[] = [];
    const params: any[] = [];

    if (search) {
      conditions.push('(p.name LIKE ? OR p.brand LIKE ? OR p.description LIKE ? OR p.sku LIKE ?)');
      const q = `%${search}%`;
      params.push(q, q, q, q);
    }

    if (category) {
      conditions.push('(c.slug = ? OR p.category_id = ?)');
      params.push(category, category);
    }

    if (subcategory) {
      conditions.push('(sc.slug = ? OR p.subcategory_id = ?)');
      params.push(subcategory, subcategory);
    }

    if (brand) {
      conditions.push('p.brand = ?');
      params.push(brand);
    }

    if (min_price) {
      conditions.push('p.sale_price >= ?');
      params.push(Number(min_price));
    }

    if (max_price) {
      conditions.push('p.sale_price <= ?');
      params.push(Number(max_price));
    }

    let orderBy = 'p.created_at DESC';
    if (sort === 'price_asc') orderBy = 'p.sale_price ASC';
    else if (sort === 'price_desc') orderBy = 'p.sale_price DESC';
    else if (sort === 'popular') orderBy = 'p.reviews_count DESC, p.rating DESC';

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countSql = `
      SELECT COUNT(*) as total 
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN subcategories sc ON p.subcategory_id = sc.id
      ${whereClause}
    `;
    const totalCount = (db.prepare(countSql).get(...params) as { total: number }).total;

    const sql = `
      SELECT p.*, c.name as category_name, c.slug as category_slug, sc.name as subcategory_name 
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN subcategories sc ON p.subcategory_id = sc.id
      ${whereClause}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `;

    const products = (db.prepare(sql).all(...params, limitNum, offset) as any[]).map(p => {
      p.images = safeJsonParse(p.images, []);
      p.variants = db.prepare('SELECT * FROM product_variants WHERE product_id = ?').all(p.id);
      return p;
    });

    res.json({
      products,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: totalCount,
        totalPages: Math.ceil(totalCount / limitNum)
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Unique Product URL Resolution with Redirect Support
router.get('/products/:slug', async (req, res) => {
  try {
    const isFresh = req.query.fresh === '1';
    res.setHeader('Cache-Control', isFresh ? 'no-store' : 'public, max-age=30, stale-while-revalidate=120');
    const slug = req.params.slug;

    if (isSupabaseConfigured()) {
      const sbRes = await fetchProductBySlugOrIdFromSupabase(slug);
      if (sbRes) return res.json(sbRes);
    }

    // First direct lookup by slug or ID
    let product = db.prepare(`
      SELECT p.*, c.name as category_name, c.slug as category_slug, sc.name as subcategory_name 
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN subcategories sc ON p.subcategory_id = sc.id
      WHERE p.slug = ? OR p.id = ?
    `).get(slug, slug) as any;

    // Check slug redirect table if not found
    if (!product) {
      const redirect = db.prepare('SELECT new_slug FROM slug_redirects WHERE old_slug = ?').get(slug) as { new_slug: string } | undefined;
      if (redirect) {
        return res.json({
          redirect_to: `/product/${redirect.new_slug}`
        });
      }
      return res.status(404).json({ error: 'Product not found' });
    }

    product.images = safeJsonParse(product.images, []);
    if (!Array.isArray(product.images) || product.images.length === 0) {
      product.images = ['/icon.svg'];
    }
    product.rating = typeof product.rating === 'number' && !isNaN(product.rating) ? product.rating : 5.0;
    product.reviews_count = typeof product.reviews_count === 'number' && !isNaN(product.reviews_count) ? product.reviews_count : 0;
    product.sale_price = typeof product.sale_price === 'number' && !isNaN(product.sale_price) ? product.sale_price : 0;
    product.original_price = typeof product.original_price === 'number' && !isNaN(product.original_price) ? product.original_price : product.sale_price;

    product.variants = db.prepare('SELECT * FROM product_variants WHERE product_id = ?').all(product.id);

    // Fetch related products in the same category
    const related = (db.prepare(`
      SELECT p.*, c.name as category_name 
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.category_id = ? AND p.id != ?
      LIMIT 4
    `).all(product.category_id, product.id) as any[]).map(r => {
      r.images = safeJsonParse(r.images, []);
      if (!Array.isArray(r.images) || r.images.length === 0) r.images = ['/icon.svg'];
      r.rating = typeof r.rating === 'number' && !isNaN(r.rating) ? r.rating : 5.0;
      r.reviews_count = typeof r.reviews_count === 'number' && !isNaN(r.reviews_count) ? r.reviews_count : 0;
      r.sale_price = typeof r.sale_price === 'number' && !isNaN(r.sale_price) ? r.sale_price : 0;
      return r;
    });

    res.json({ product, related });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Launch Soon Reminder Signup
router.post('/reminders', async (req, res) => {
  try {
    const { launch_soon_id, email, phone } = req.body;
    if (!launch_soon_id || (!email && !phone)) {
      return res.status(400).json({ error: 'Launch Soon ID and either email or phone is required' });
    }

    if (isSupabaseConfigured()) {
      const remRes = await createReminderInSupabase(launch_soon_id, email || null, phone || null);
      if (remRes.success) {
        return res.json({ success: true, message: 'You have been added to the VIP priority launch notification list!' });
      }
    }

    const id = `rem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    db.prepare(`
      INSERT INTO reminders (id, launch_soon_id, email, phone)
      VALUES (?, ?, ?, ?)
    `).run(id, launch_soon_id, email || null, phone || null);

    res.json({ success: true, message: 'You have been added to the VIP priority launch notification list!' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Coupon Validation
router.post('/coupons/validate', async (req, res) => {
  try {
    const { code, subtotal } = req.body;
    if (!code) return res.status(400).json({ error: 'Coupon code required' });

    const numericSubtotal = Math.max(0, Number(subtotal) || 0);
    let coupon: any = null;
    if (isSupabaseConfigured()) {
      const sbCoupons = await fetchCouponsFromSupabase();
      if (sbCoupons) {
        coupon = sbCoupons.find((c: any) => String(c.code || '').toUpperCase() === String(code).trim().toUpperCase() && c.is_active === 1);
      }
    }
    if (!coupon) {
      coupon = db.prepare('SELECT * FROM coupons WHERE UPPER(code) = UPPER(?) AND is_active = 1').get(String(code).trim()) as any;
    }
    if (!coupon) {
      return res.status(404).json({ error: 'Invalid or expired coupon code' });
    }

    if (coupon.expires_at) {
      const expMs = new Date(coupon.expires_at).getTime();
      if (!isNaN(expMs) && expMs <= Date.now()) {
        return res.status(400).json({ error: 'This coupon code has expired.' });
      }
    }

    if (coupon.usage_limit && Number(coupon.usage_count || 0) >= Number(coupon.usage_limit)) {
      return res.status(400).json({ error: 'This coupon has reached its maximum usage limit.' });
    }

    if (coupon.min_order_amount && numericSubtotal < coupon.min_order_amount) {
      return res.status(400).json({
        error: `This coupon requires a minimum order of Rs. ${coupon.min_order_amount.toLocaleString('en-PK')}`
      });
    }

    let discount = 0;
    if (coupon.discount_type === 'percentage') {
      discount = (numericSubtotal * coupon.discount_value) / 100;
      if (coupon.max_discount && discount > coupon.max_discount) {
        discount = coupon.max_discount;
      }
    } else {
      discount = coupon.discount_value;
    }

    discount = Math.min(discount, numericSubtotal);

    res.json({
      valid: true,
      code: coupon.code,
      discount,
      discount_type: coupon.discount_type,
      discount_value: coupon.discount_value
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 4. TRANSACTIONAL ORDERS & CHECKOUT
// -------------------------------------------------------------

router.post('/orders', async (req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const sbRes = await createOrderInSupabase(req.body);
      if (!sbRes.success) {
        return res.status(400).json({ error: sbRes.error || 'Failed to place order' });
      }
      bumpSyncState(['orders', 'products', 'notifications', 'coupons']);
      return res.json({
        success: true,
        orderId: sbRes.order.id,
        order: sbRes.order,
      });
    }
    const {
      customer_id,
      customer_name,
      customer_email,
      phone,
      province,
      city,
      area,
      street_address,
      landmark,
      order_notes,
      payment_method, // 'cod' | 'jazzcash' | 'easypaisa'
      transaction_id,
      coupon_code,
      items // Array of { product_id, variant_id, quantity }
    } = req.body;

    // Validate Pakistani mobile number
    const cleanPhone = (phone || '').replace(/[\s-]/g, '');
    const pkPhoneRegex = /^(\+92|0092|92|0)?3[0-9]{9}$/;
    if (!cleanPhone || !pkPhoneRegex.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid Pakistani mobile number (e.g. 03001234567 or +923001234567)' });
    }

    if (!customer_name || !province || !city || !street_address || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Missing required shipping information or empty order items' });
    }

    const normalizedMethod = String(payment_method || 'cod').toLowerCase();
    if (!['cod', 'jazzcash', 'easypaisa'].includes(normalizedMethod)) {
      return res.status(400).json({ error: 'Unsupported payment method selected.' });
    }

    if (normalizedMethod === 'cod') {
      const codEnabledRow = db.prepare("SELECT value FROM settings WHERE key = 'cod_enabled'").get() as { value: string } | undefined;
      if (codEnabledRow && codEnabledRow.value === 'false') {
        return res.status(400).json({ error: 'Cash on Delivery (COD) is currently disabled by the store administrator.' });
      }
    } else if (normalizedMethod === 'jazzcash') {
      const jcEnabledRow = db.prepare("SELECT value FROM settings WHERE key = 'jazzcash_enabled'").get() as { value: string } | undefined;
      if (jcEnabledRow && jcEnabledRow.value === 'false') {
        return res.status(400).json({ error: 'JazzCash is currently disabled by the store administrator.' });
      }
    } else if (normalizedMethod === 'easypaisa') {
      const epEnabledRow = db.prepare("SELECT value FROM settings WHERE key = 'easypaisa_enabled'").get() as { value: string } | undefined;
      if (epEnabledRow && epEnabledRow.value === 'false') {
        return res.status(400).json({ error: 'Easypaisa is currently disabled by the store administrator.' });
      }
    }

    const advSettingRow = db.prepare("SELECT value FROM settings WHERE key = 'delivery_advance_mandatory'").get() as { value: string } | undefined;
    const isAdvanceMandatory = advSettingRow ? advSettingRow.value !== 'false' : true;
    const requiresTxId = normalizedMethod !== 'cod' || isAdvanceMandatory;

    if (requiresTxId && (!transaction_id || !String(transaction_id).trim())) {
      return res.status(400).json({
        error: normalizedMethod === 'cod'
          ? 'Transaction ID / Receipt Number for advance shipping payment is required.'
          : 'Transaction ID / Receipt Number is mandatory for this payment option.'
      });
    }

    // Get shipping fee rules from settings (respecting 0 properly)
    const freeThresholdRow = db.prepare("SELECT value FROM settings WHERE key = 'free_shipping_threshold'").get() as { value: string } | undefined;
    const freeThreshold =
      freeThresholdRow?.value !== undefined && freeThresholdRow.value !== ''
        ? Number(freeThresholdRow.value)
        : 9999;

    const standardShippingFeeRow = db.prepare("SELECT value FROM settings WHERE key = 'default_shipping_fee'").get() as { value: string } | undefined;
    const standardShippingFee =
      standardShippingFeeRow?.value !== undefined && standardShippingFeeRow.value !== ''
        ? Number(standardShippingFeeRow.value)
        : 290;

    const notificationsToSync: Array<{
      type: 'new_order' | 'low_stock';
      title: string;
      message: string;
      link: string;
      entity_id: string;
    }> = [];
    const stockUpdatesToSync: Array<{ product_id: string; new_stock: number }> = [];

    // Execute atomic transaction for inventory check, stock deduction & order creation
    const createOrderTx = db.transaction(() => {
      let subtotal = 0;
      const orderItemsToInsert: Array<{
        id: string;
        product_id: string;
        product_name: string;
        variant_title: string | null;
        price: number;
        quantity: number;
        image_url: string;
        total: number;
      }> = [];

      for (const item of items) {
        const parsedQuantity = Math.floor(Number(item.quantity));
        if (!Number.isFinite(parsedQuantity) || parsedQuantity < 1) {
          throw new Error('Each order item must have a valid positive quantity.');
        }

        const targetPid = item.product_id || item.id;
        let prod = db.prepare('SELECT id, name, sku, sale_price, available_stock, low_stock_threshold, images FROM products WHERE id = ? OR slug = ?').get(targetPid, targetPid) as any;
        if (!prod && item.product_name) {
          prod = db.prepare('SELECT id, name, sku, sale_price, available_stock, low_stock_threshold, images FROM products WHERE name = ?').get(item.product_name) as any;
        }

        if (!prod) {
          throw new Error(`Product "${targetPid || item.product_name || 'item'}" was not found or is no longer available.`);
        }

        let canonicalUnitPrice = Number(prod.sale_price);
        let variantTitle: string | null = item.variant_title || item.variant_name || null;

        // Product image extraction
        let itemImg = '/icon.svg';
        if (prod.images) {
          if (typeof prod.images === 'string') {
            try {
              const parsed = JSON.parse(prod.images);
              if (Array.isArray(parsed) && parsed.length > 0 && parsed[0]) itemImg = parsed[0];
              else if (prod.images.startsWith('http') || prod.images.startsWith('/')) itemImg = prod.images;
            } catch {
              if (prod.images.startsWith('http') || prod.images.startsWith('/')) itemImg = prod.images;
            }
          } else if (Array.isArray(prod.images) && prod.images.length > 0) {
            itemImg = prod.images[0];
          }
        }

        if (item.variant_id) {
          const variant = db.prepare('SELECT * FROM product_variants WHERE id = ? AND product_id = ?').get(item.variant_id, prod.id) as any;
          if (!variant) {
            throw new Error(`Selected option for "${prod.name}" is no longer available.`);
          }
          if (variant.price !== undefined && variant.price !== null && Number(variant.price) > 0) {
            canonicalUnitPrice = Number(variant.price);
          }
          variantTitle = `${variant.color_name || ''} ${variant.size || ''}`.trim() || variantTitle;
          if (variant.image_url) itemImg = variant.image_url;
          if (variant.stock < parsedQuantity) {
            throw new Error(`Insufficient stock for ${prod.name} (${variantTitle}). Only ${variant.stock} left.`);
          }
          db.prepare('UPDATE product_variants SET stock = stock - ? WHERE id = ?').run(parsedQuantity, item.variant_id);
        }

        if (isNaN(canonicalUnitPrice) || canonicalUnitPrice <= 0) {
          throw new Error(`Product "${prod.name}" has an invalid price (Rs. ${canonicalUnitPrice}). Cannot process order.`);
        }

        if (prod.available_stock < parsedQuantity) {
          throw new Error(`Insufficient stock for ${prod.name}. Available: ${prod.available_stock}`);
        }

        const nextStock = Math.max(0, Number(prod.available_stock) - parsedQuantity);
        db.prepare("UPDATE products SET available_stock = ?, updated_at = datetime('now') WHERE id = ?").run(nextStock, prod.id);
        stockUpdatesToSync.push({ product_id: prod.id, new_stock: nextStock });

        const lineTotal = canonicalUnitPrice * parsedQuantity;
        subtotal += lineTotal;

        orderItemsToInsert.push({
          id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          product_id: prod.id,
          product_name: prod.name,
          variant_title: variantTitle,
          price: canonicalUnitPrice,
          quantity: parsedQuantity,
          image_url: itemImg,
          total: lineTotal
        });
      }

      // Calculate coupon discount with usage_limit & expires_at checks
      let discount = 0;
      if (coupon_code) {
        const coupon = db.prepare('SELECT * FROM coupons WHERE UPPER(code) = UPPER(?) AND is_active = 1').get(String(coupon_code).trim()) as any;
        const notExpired = !coupon?.expires_at || isNaN(new Date(coupon.expires_at).getTime()) || new Date(coupon.expires_at).getTime() > Date.now();
        const withinLimit = !coupon?.usage_limit || Number(coupon.usage_count || 0) < Number(coupon.usage_limit);
        const meetsMin = !coupon?.min_order_amount || subtotal >= coupon.min_order_amount;

        if (coupon && notExpired && withinLimit && meetsMin) {
          if (coupon.discount_type === 'percentage') {
            discount = (subtotal * coupon.discount_value) / 100;
            if (coupon.max_discount && discount > coupon.max_discount) discount = coupon.max_discount;
          } else {
            discount = coupon.discount_value;
          }
          discount = Math.min(discount, subtotal);
          db.prepare('UPDATE coupons SET usage_count = usage_count + 1 WHERE id = ?').run(coupon.id);
        }
      }

      const shipping_fee = subtotal >= freeThreshold ? 0 : standardShippingFee;
      const total_amount = Math.max(0, subtotal - discount + shipping_fee);

      // Generate clean, guaranteed 9-digit numeric trackable order number (e.g. 901827463)
      let orderId = Math.floor(100000000 + Math.random() * 900000000).toString();
      let attempts = 0;
      while (db.prepare('SELECT id FROM orders WHERE id = ?').get(orderId) && attempts < 10) {
        orderId = Math.floor(100000000 + Math.random() * 900000000).toString();
        attempts++;
      }

      const initialPaymentStatus = 'pending';
      const initialOrderStatus = 'Pending';
      const cleanTxId = (transaction_id || '').trim();

      db.prepare(`
        INSERT INTO orders (
          id, customer_id, customer_name, customer_email, phone, province, city, area, street_address, landmark,
          order_notes, subtotal, discount, shipping_fee, total_amount, payment_method, payment_status, order_status, transaction_id, transaction_ref
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `).run(
        orderId, customer_id || null, String(customer_name).trim(), customer_email || null, cleanPhone, province, city, area || city || 'Central', street_address, landmark || null,
        order_notes || null, subtotal, discount, shipping_fee, total_amount, normalizedMethod, initialPaymentStatus, initialOrderStatus, cleanTxId, cleanTxId
      );

      const insertItemStmt = db.prepare(`
        INSERT INTO order_items (id, order_id, product_id, product_name, variant_title, price, quantity, image_url, total)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const it of orderItemsToInsert) {
        insertItemStmt.run(it.id, orderId, it.product_id, it.product_name, it.variant_title, it.price, it.quantity, it.image_url, it.total);
      }

      // Insert Order & Low Stock Notifications
      try {
        const orderNotif = {
          type: 'new_order' as const,
          title: `🛒 New Order #${orderId}`,
          message: `New order of Rs. ${total_amount.toLocaleString('en-PK')} placed by ${customer_name} (${cleanPhone}).`,
          link: `/admin/orders?order=${orderId}`,
          entity_id: orderId
        };
        const notifId = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        db.prepare(`
          INSERT INTO notifications (id, type, title, message, link, entity_id)
          VALUES (?, 'new_order', ?, ?, ?, ?)
        `).run(notifId, orderNotif.title, orderNotif.message, orderNotif.link, orderNotif.entity_id);
        notificationsToSync.push(orderNotif);

        for (const it of orderItemsToInsert) {
          if (it.product_id) {
            const pInfo = db.prepare('SELECT id, name, sku, available_stock, low_stock_threshold FROM products WHERE id = ?').get(it.product_id) as any;
            if (pInfo && pInfo.available_stock <= (pInfo.low_stock_threshold ?? 5)) {
              const lowStockNotif = {
                type: 'low_stock' as const,
                title: `⚠️ Low Stock Alert: ${pInfo.name}`,
                message: `Inventory for "${pInfo.name}" (${pInfo.sku}) dropped to ${pInfo.available_stock} units (Threshold: ${pInfo.low_stock_threshold ?? 5}).`,
                link: `/admin/products?search=${encodeURIComponent(pInfo.sku || pInfo.name)}`,
                entity_id: pInfo.id
              };
              const lNotifId = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
              db.prepare(`
                INSERT INTO notifications (id, type, title, message, link, entity_id)
                VALUES (?, 'low_stock', ?, ?, ?, ?)
              `).run(lNotifId, lowStockNotif.title, lowStockNotif.message, lowStockNotif.link, lowStockNotif.entity_id);
              notificationsToSync.push(lowStockNotif);
            }
          }
        }
      } catch (nErr) {
        console.warn('Failed to insert SQLite notification:', nErr);
      }

      db.prepare(`
        INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
        VALUES (?, ?, 'ORDER_CREATED', 'ORDER', ?, ?)
      `).run(
        `aud_${Date.now()}`,
        customer_id || 'guest',
        orderId,
        JSON.stringify({ total: total_amount, payment_method: normalizedMethod, phone: cleanPhone, transaction_id: cleanTxId })
      );

      return {
        orderId,
        id: orderId,
        order_id: orderId,
        customer_name,
        customer_email,
        phone: cleanPhone,
        province,
        city,
        area,
        street_address,
        landmark,
        subtotal,
        discount,
        shipping_fee,
        total_amount,
        payment_method: normalizedMethod,
        payment_status: initialPaymentStatus,
        order_status: initialOrderStatus,
        transaction_id: cleanTxId,
        items: orderItemsToInsert
      };
    });

    const result = createOrderTx();

    // Best-effort sync of notifications to Supabase so GET /admin/notifications never misses SQLite orders
    if (isSupabaseConfigured()) {
      for (const n of notificationsToSync) {
        try {
          await createNotificationInSupabase(n);
        } catch {}
      }
      const sbClient = getSupabaseClient();
      if (sbClient) {
        for (const s of stockUpdatesToSync) {
          try {
            await sbClient.from('products').update({ available_stock: s.new_stock }).eq('id', s.product_id);
          } catch {}
        }
      }
    }

    bumpSyncState(['orders', 'products', 'notifications', 'coupons']);

    res.json({
      success: true,
      orderId: result.orderId,
      order: result
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Helper to normalize and verify order subtotal & financial amounts
function normalizeOrder(order: any) {
  if (!order) return order;

  if (!order.items || !Array.isArray(order.items) || order.items.length === 0) {
    const rawId = String(order.id || '').trim();
    order.items = db.prepare(`
      SELECT * FROM order_items 
      WHERE UPPER(TRIM(order_id)) = UPPER(?) 
         OR UPPER(TRIM(order_id)) = UPPER(?)
         OR UPPER(TRIM(order_id)) = UPPER(?)
    `).all(
      rawId,
      `ATL-${rawId}`,
      rawId.replace(/^ATL-/i, '')
    ) as any[];
  }

  let computedSubtotal = 0;
  if (Array.isArray(order.items)) {
    for (const item of order.items) {
      let itemPrice = Number(item.price || item.unit_price || 0);

      // If price is 0 or missing, look up canonical price from products database table!
      if (itemPrice <= 0 && item.product_id) {
        const prod = db.prepare('SELECT sale_price, original_price FROM products WHERE id = ?').get(item.product_id) as any;
        if (prod && Number(prod.sale_price) > 0) {
          itemPrice = Number(prod.sale_price);
        } else if (prod && Number(prod.original_price) > 0) {
          itemPrice = Number(prod.original_price);
        }
      }

      item.price = itemPrice;
      item.quantity = Math.max(1, Number(item.quantity || 1));
      
      // If image_url is missing or placeholder, look up from product table
      if ((!item.image_url || item.image_url === '/icon.svg') && item.product_id) {
        const prod = db.prepare('SELECT images FROM products WHERE id = ?').get(item.product_id) as any;
        if (prod && prod.images) {
          try {
            const parsed = JSON.parse(prod.images);
            if (Array.isArray(parsed) && parsed.length > 0) item.image_url = parsed[0];
            else if (typeof prod.images === 'string' && (prod.images.startsWith('http') || prod.images.startsWith('/'))) item.image_url = prod.images;
          } catch {
            if (typeof prod.images === 'string' && (prod.images.startsWith('http') || prod.images.startsWith('/'))) item.image_url = prod.images;
          }
        }
      }

      // Force recalculation of line total
      item.total = item.price * item.quantity;
      computedSubtotal += item.total;

      // Update SQLite DB table if item price was 0 to permanently heal database record
      if (item.id && itemPrice > 0) {
        try {
          db.prepare('UPDATE order_items SET price = ?, total = ? WHERE id = ?').run(itemPrice, item.total, item.id);
        } catch {}
      }
      
      console.log(`🔍 [Normalize Order Item] Order: ${order.id} | Product: ${item.product_name} | Price: ${item.price} | Qty: ${item.quantity} | Computed Total: ${item.total}`);
    }
  }

  const existingSubtotal = Number(order.subtotal);
  order.subtotal = computedSubtotal > 0 ? computedSubtotal : existingSubtotal;
  order.discount = Number(order.discount || 0);
  order.shipping_fee = Number(order.shipping_fee !== undefined && order.shipping_fee !== null ? order.shipping_fee : 290);
  order.total_amount = Math.max(0, order.subtotal - order.discount + order.shipping_fee);

  // Auto-heal orders table in DB if subtotal/total_amount was 0
  if (order.id && computedSubtotal > 0 && (existingSubtotal <= 0 || isNaN(existingSubtotal))) {
    try {
      db.prepare('UPDATE orders SET subtotal = ?, total_amount = ? WHERE id = ?').run(order.subtotal, order.total_amount, order.id);
    } catch {}
  }

  console.log(`🧾 [Normalize Order Summary] Order: ${order.id} | Subtotal: ${order.subtotal} | Discount: ${order.discount} | Shipping: ${order.shipping_fee} | Total: ${order.total_amount}`);

  return order;
}

router.get('/orders/my', async (req, res) => {
  const user = await getAuthenticatedUserAsync(req);
  if (!user) return res.status(401).json({ error: 'Please log in to view your orders' });

  if (isSupabaseConfigured()) {
    const sbOrders = await fetchCustomerOrdersFromSupabase(user);
    if (sbOrders) return res.json(sbOrders);
  }

  const cleanPhone = user.phone ? user.phone.replace(/\D/g, '').slice(-10) : '';

  const rawOrders = db.prepare(`
    SELECT * FROM orders 
    WHERE customer_id = ? 
       OR (customer_email IS NOT NULL AND LOWER(customer_email) = LOWER(?))
       OR (phone IS NOT NULL AND LENGTH(?) > 5 AND REPLACE(REPLACE(phone, ' ', ''), '-', '') LIKE ?)
    ORDER BY created_at DESC
  `).all(
    user.id,
    user.email,
    cleanPhone,
    `%${cleanPhone}%`
  ) as any[];

  const orders = rawOrders.map(o => normalizeOrder(o));
  res.json(orders);
});

// Order Lookup / Confirmation Detail
router.get('/orders/:id', async (req, res) => {
  try {
    const rawId = (req.params.id || '').trim().replace(/^#/, '');
    const cleanDigits = rawId.replace(/\D/g, '');

    if (isSupabaseConfigured()) {
      const sbOrders = await fetchOrdersFromSupabase();
      const match = sbOrders?.find((o: any) => {
        const oid = String(o.id || '').toUpperCase();
        return oid === rawId.toUpperCase() || oid === `ATL-${rawId.toUpperCase()}` || (cleanDigits && oid === cleanDigits);
      });
      if (match) return res.json(match);
    }

    let order = db.prepare(`
      SELECT * FROM orders 
      WHERE UPPER(TRIM(id)) = UPPER(?) 
         OR UPPER(TRIM(id)) = UPPER(?)
         OR (LENGTH(?) > 0 AND UPPER(TRIM(id)) = UPPER(?))
         OR UPPER(TRIM(tracking_number)) = UPPER(?)
         OR UPPER(TRIM(transaction_id)) = UPPER(?)
      LIMIT 1
    `).get(
      rawId,
      `ATL-${rawId}`,
      cleanDigits,
      cleanDigits,
      rawId,
      rawId
    ) as any;

    if (!order) return res.status(404).json({ error: `Order #${rawId} was not found in our database.` });

    res.json(normalizeOrder(order));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Public Order Tracking by Order ID (or Consignment #) and optional Phone
router.post('/orders/track', async (req, res) => {
  try {
    const { order_id, phone } = req.body;
    if (!order_id || !order_id.toString().trim()) {
      return res.status(400).json({ error: 'Please enter your Order Number or Courier Consignment Number.' });
    }

    const rawInput = order_id.toString().trim();
    const cleanInputOrder = rawInput.replace(/^[#\s]+/, '').replace(/^order\s*#?\s*/i, '');
    const cleanDigits = rawInput.replace(/\D/g, '');

    let order: any = null;
    if (isSupabaseConfigured()) {
      const sbOrders = await fetchOrdersFromSupabase();
      const targetUpper = cleanInputOrder.toUpperCase();
      order = sbOrders?.find((o: any) => {
        const idUpper = String(o.id || '').toUpperCase();
        const trkUpper = String(o.tracking_number || '').toUpperCase();
        const txUpper = String(o.transaction_id || o.transaction_ref || '').toUpperCase();
        return (
          idUpper === targetUpper ||
          idUpper === `ATL-${targetUpper}` ||
          idUpper === targetUpper.replace(/^ATL-/, '') ||
          trkUpper === targetUpper ||
          txUpper === targetUpper
        );
      }) || null;
    }

    if (!order) {
      // Search by exact ID, stripped prefix (e.g. 582910 matching ATL-582910), or courier tracking number
      order = db.prepare(`
        SELECT * FROM orders 
        WHERE UPPER(TRIM(id)) = UPPER(?) 
           OR UPPER(TRIM(id)) = UPPER(?)
           OR UPPER(TRIM(id)) = UPPER(?)
           OR (LENGTH(?) > 0 AND UPPER(TRIM(id)) = UPPER(?))
           OR UPPER(TRIM(tracking_number)) = UPPER(?)
           OR UPPER(TRIM(tracking_number)) = UPPER(?)
           OR UPPER(TRIM(transaction_id)) = UPPER(?)
           OR UPPER(TRIM(transaction_id)) = UPPER(?)
        LIMIT 1
      `).get(
        rawInput,
        cleanInputOrder,
        `ATL-${cleanInputOrder}`,
        cleanDigits,
        cleanDigits,
        rawInput,
        cleanInputOrder,
        rawInput,
        cleanInputOrder
      ) as any;
    }

    if (!order) {
      return res.status(404).json({ error: `No active order found with identifier "${rawInput}". Please verify your Order Number or SMS receipt.` });
    }

    // If phone number is supplied, perform safe validation on the last 7 digits
    if (phone && phone.toString().trim()) {
      const cleanInputDigits = phone.toString().replace(/\D/g, '').slice(-7);
      const cleanOrderDigits = (order.phone || '').toString().replace(/\D/g, '').slice(-7);
      if (cleanInputDigits && cleanOrderDigits && cleanInputDigits !== cleanOrderDigits) {
        return res.status(403).json({ error: 'The provided phone number does not match this order. Please verify your phone number.' });
      }
    }

    res.json(Array.isArray(order.items) ? order : normalizeOrder(order));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 5. JAZZCASH & EASYPAISA PAYMENT HANDLERS
// -------------------------------------------------------------

router.post('/payments/initiate', (req, res) => {
  try {
    const { order_id, gateway } = req.body;
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(order_id) as any;
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const host = req.get('host') || 'localhost:3000';
    const protocol = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const baseUrl = `${protocol}://${host}`;

    if (gateway === 'jazzcash') {
      const returnUrl = `${baseUrl}/api/payments/jazzcash/callback`;
      const response = JazzCashGateway.initiatePayment({
        orderId: order.id,
        amount: order.total_amount,
        billReference: order.id,
        description: `ATAL STORE Order ${order.id}`,
        returnUrl
      });
      return res.json(response);
    } else if (gateway === 'easypaisa') {
      const returnUrl = `${baseUrl}/api/payments/easypaisa/callback`;
      const response = EasypaisaGateway.initiatePayment({
        orderId: order.id,
        amount: order.total_amount,
        email: order.customer_email || undefined,
        mobile: order.phone,
        returnUrl
      });
      return res.json(response);
    } else {
      return res.status(400).json({ error: 'Unsupported payment gateway' });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// JazzCash Callback Receiver (POST or GET)
router.all('/payments/jazzcash/callback', (req, res) => {
  try {
    const params = req.method === 'POST' ? req.body : req.query;
    const result = JazzCashGateway.verifyCallback(params);

    if (result.isValid && (result.responseCode === '000' || result.responseCode === '121' || params.simulated === 'true')) {
      if (result.orderId) {
        db.prepare(`
          UPDATE orders 
          SET payment_status = 'paid', transaction_ref = ?, order_status = 'Confirmed', updated_at = datetime('now')
          WHERE id = ?
        `).run(result.txnRef || `JC_${Date.now()}`, result.orderId);

        db.prepare(`
          INSERT INTO audit_logs (id, action, entity_type, entity_id, details)
          VALUES (?, 'PAYMENT_SUCCESS', 'ORDER', ?, ?)
        `).run(`aud_${Date.now()}`, result.orderId, JSON.stringify({ gateway: 'jazzcash', ref: result.txnRef }));
        bumpSyncState(['orders', 'notifications']);
      }
      return res.redirect(`/order-success/${result.orderId}?payment=success&gateway=jazzcash`);
    } else {
      if (result.orderId) {
        db.prepare("UPDATE orders SET payment_status = 'failed' WHERE id = ?").run(result.orderId);
        bumpSyncState(['orders']);
      }
      return res.redirect(`/checkout?error=Payment+verification+failed+or+cancelled&orderId=${result.orderId}`);
    }
  } catch (err: any) {
    res.redirect('/checkout?error=Payment+processing+error');
  }
});

// Easypaisa Callback Receiver
router.all('/payments/easypaisa/callback', (req, res) => {
  try {
    const params = req.method === 'POST' ? req.body : req.query;
    const result = EasypaisaGateway.verifyCallback(params);

    if (result.isValid) {
      if (result.orderId) {
        db.prepare(`
          UPDATE orders 
          SET payment_status = 'paid', transaction_ref = ?, order_status = 'Confirmed', updated_at = datetime('now')
          WHERE id = ?
        `).run(result.txnRef, result.orderId);

        db.prepare(`
          INSERT INTO audit_logs (id, action, entity_type, entity_id, details)
          VALUES (?, 'PAYMENT_SUCCESS', 'ORDER', ?, ?)
        `).run(`aud_${Date.now()}`, result.orderId, JSON.stringify({ gateway: 'easypaisa', ref: result.txnRef }));
        bumpSyncState(['orders', 'notifications']);
      }
      return res.redirect(`/order-success/${result.orderId}?payment=success&gateway=easypaisa`);
    } else {
      if (result.orderId) {
        db.prepare("UPDATE orders SET payment_status = 'failed' WHERE id = ?").run(result.orderId);
        bumpSyncState(['orders']);
      }
      return res.redirect(`/checkout?error=Easypaisa+transaction+declined&orderId=${result.orderId}`);
    }
  } catch (err: any) {
    res.redirect('/checkout?error=Easypaisa+processing+error');
  }
});

// Test Simulation Confirm Endpoint (Restricted to active Sandbox mode or Admin staff)
router.post('/payments/test-confirm', async (req, res) => {
  try {
    const { order_id, gateway, status = 'success' } = req.body;
    if (!order_id || (gateway !== 'jazzcash' && gateway !== 'easypaisa')) {
      return res.status(400).json({ error: 'Valid order_id and supported gateway (jazzcash or easypaisa) required' });
    }

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(order_id) as any;
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const authUser = await getAuthenticatedUserAsync(req);
    const isStaff = authUser && isStaffOrAdminRole(authUser.role);

    const sandboxKey = gateway === 'jazzcash' ? 'jazzcash_sandbox' : 'easypaisa_sandbox';
    const sandboxRow = db.prepare('SELECT value FROM settings WHERE key = ?').get(sandboxKey) as { value: string } | undefined;
    const isSandboxEnabled = sandboxRow ? sandboxRow.value !== 'false' : true;

    if (!isStaff && (!isSandboxEnabled || order.payment_method !== gateway || Boolean(order.transaction_id))) {
      return res.status(403).json({ error: 'Test confirmation is disabled for manual or live gateway orders.' });
    }

    if (status === 'success') {
      const txnRef = `${gateway.toUpperCase()}_TEST_${Date.now()}`;
      db.prepare(`
        UPDATE orders 
        SET payment_status = 'paid', transaction_ref = ?, order_status = 'Confirmed', updated_at = datetime('now')
        WHERE id = ?
      `).run(txnRef, order_id);

      db.prepare(`
        INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
        VALUES (?, ?, 'TEST_PAYMENT_SUCCESS', 'ORDER', ?, ?)
      `).run(`aud_${Date.now()}`, authUser?.id || 'system', order_id, JSON.stringify({ gateway, txnRef, note: 'Approved in verified test mode' }));
      bumpSyncState(['orders', 'notifications']);

      return res.json({ success: true, message: `${gateway} payment verified and approved!`, transaction_ref: txnRef });
    } else {
      db.prepare("UPDATE orders SET payment_status = 'failed', updated_at = datetime('now') WHERE id = ?").run(order_id);
      bumpSyncState(['orders']);
      return res.json({ success: false, message: `${gateway} payment declined as requested for test verification.` });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 6. CUSTOMER AUTHENTICATION & PROFILE
// -------------------------------------------------------------

router.post('/auth/register', async (req, res) => {
  try {
    const { email, password, confirm_password, full_name, phone } = req.body;
    if (!email || !password || !full_name || !phone) {
      return res.status(400).json({ error: 'Full name, email, WhatsApp number, password, and confirmation are required' });
    }

    if (String(password).trim().length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters long' });
    }

    if (password !== confirm_password) {
      return res.status(400).json({ error: 'Password and Confirm Password do not match' });
    }

    const cleanPhone = String(phone).replace(/[\s-]/g, '');
    const pkPhoneRegex = /^(\+92|0092|92|0)?3[0-9]{9}$/;
    if (!pkPhoneRegex.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid Pakistani WhatsApp mobile number (e.g. 03001234567)' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    if (!isValidGmail(cleanEmail)) {
      return res.status(400).json({ error: 'Customer registration is only allowed with a valid Gmail address (@gmail.com).' });
    }

    const existing = db.prepare('SELECT id FROM customers WHERE email = ?').get(cleanEmail);
    if (existing) {
      return res.status(400).json({ error: 'An account with this Gmail address already exists' });
    }

    if (isSupabaseConfigured()) {
      const sbClient = getSupabaseClient();
      if (sbClient) {
        const { data: sbExisting } = await sbClient.from('customers').select('id').eq('email', cleanEmail).maybeSingle();
        if (sbExisting) {
          return res.status(400).json({ error: 'An account with this Gmail address already exists' });
        }
      }
    }

    const id = `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const passHash = hashPassword(String(password).trim());

    db.prepare(`
      INSERT INTO customers (id, email, password_hash, full_name, phone, role)
      VALUES (?, ?, ?, ?, ?, 'customer')
    `).run(id, cleanEmail, passHash, String(full_name).trim(), cleanPhone);

    if (isSupabaseConfigured()) {
      const sbClient = getSupabaseClient();
      if (sbClient) {
        try {
          await sbClient.from('customers').upsert({
            id,
            email: cleanEmail,
            password_hash: passHash,
            full_name: String(full_name).trim(),
            phone: cleanPhone,
            role: 'customer',
          }, { onConflict: 'email' });
        } catch {}
      }
    }

    const token = await signAuthTokenAsync(id, 'customer');
    res.json({
      user: { id, email: cleanEmail, full_name: String(full_name).trim(), phone: cleanPhone, role: 'customer' },
      token
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/auth/login', async (req, res) => {
  try {
    const { email, password, portal } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const rawPass = String(password).trim();
    const passHash = hashPassword(rawPass);
    const requestedPortal = portal === 'admin' || portal === 'customer' ? portal : undefined;

    if (requestedPortal === 'customer' && !isValidGmail(cleanEmail)) {
      return res.status(400).json({ error: 'Customer login requires a valid Gmail address (@gmail.com).' });
    }

    let user: any = null;

    // 1. Check Supabase first when configured so cross-device password changes & accounts apply immediately
    if (isSupabaseConfigured()) {
      const sbClient = getSupabaseClient();
      if (sbClient) {
        let { data: sbUser } = await sbClient
          .from('customers')
          .select('id, email, password_hash, full_name, phone, role')
          .eq('email', cleanEmail)
          .maybeSingle();

        if (!sbUser && cleanEmail === 'uatal.pk@atal.pak') {
          const legacyRes = await sbClient
            .from('customers')
            .select('id, email, password_hash, full_name, phone, role')
            .eq('email', 'uatal.pk@gmail.com')
            .maybeSingle();
          if (legacyRes.data) {
            await sbClient
              .from('customers')
              .update({ email: 'uatal.pk@atal.pak', full_name: 'Umer (Administrator)', role: 'admin', updated_at: new Date().toISOString() })
              .eq('id', legacyRes.data.id);
            sbUser = { ...legacyRes.data, email: 'uatal.pk@atal.pak', full_name: 'Umer (Administrator)', role: 'admin' };
          }
        } else if (!sbUser && cleanEmail === 'ali@atal.pak') {
          const legacyRes = await sbClient
            .from('customers')
            .select('id, email, password_hash, full_name, phone, role')
            .eq('email', 'ali@atal.com')
            .maybeSingle();
          if (legacyRes.data) {
            await sbClient
              .from('customers')
              .update({ email: 'ali@atal.pak', full_name: 'Ali (Staff)', role: 'staff', updated_at: new Date().toISOString() })
              .eq('id', legacyRes.data.id);
            sbUser = { ...legacyRes.data, email: 'ali@atal.pak', full_name: 'Ali (Staff)', role: 'staff' };
          }
        }

        if (sbUser) {
          user = sbUser;
        }
      }
    }

    // 2. Fallback to local SQLite
    if (!user) {
      user = db.prepare('SELECT * FROM customers WHERE LOWER(email) = ?').get(cleanEmail) as any;
    }

    if (user) {
      const storedBuf = Buffer.from(String(user.password_hash || '').toLowerCase(), 'utf8');
      const givenBuf = Buffer.from(passHash.toLowerCase(), 'utf8');
      if (storedBuf.length !== givenBuf.length || !crypto.timingSafeEqual(storedBuf, givenBuf)) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }
    } else {
      // Bootstrap initial staff row ONLY if it does not yet exist in customers table
      if (cleanEmail === 'uatal.pk@atal.pak' && rawPass === 'Umer@9157') {
        const id = 'usr_admin_uatal';
        db.prepare(`
          INSERT OR IGNORE INTO customers (id, email, password_hash, full_name, phone, role)
          VALUES (?, ?, ?, 'Umer (Administrator)', '03719150297', 'admin')
        `).run(id, cleanEmail, passHash);
        user = { id, email: cleanEmail, full_name: 'Umer (Administrator)', phone: '03719150297', role: 'admin' };
        if (isSupabaseConfigured()) {
          await upsertStaffAccountInSupabase({
            id,
            email: cleanEmail,
            password_hash: passHash,
            full_name: 'Umer (Administrator)',
            phone: '03719150297',
            role: 'admin',
            legacyEmails: ['uatal.pk@gmail.com'],
          }).catch(() => {});
        }
      } else if (cleanEmail === 'ali@atal.pak' && rawPass === 'Ali@297') {
        const id = 'usr_emp_ali';
        db.prepare(`
          INSERT OR IGNORE INTO customers (id, email, password_hash, full_name, phone, role)
          VALUES (?, ?, ?, 'Ali (Staff)', '03719150297', 'staff')
        `).run(id, cleanEmail, passHash);
        user = { id, email: cleanEmail, full_name: 'Ali (Staff)', phone: '03719150297', role: 'staff' };
        if (isSupabaseConfigured()) {
          await upsertStaffAccountInSupabase({
            id,
            email: cleanEmail,
            password_hash: passHash,
            full_name: 'Ali (Staff)',
            phone: '03719150297',
            role: 'staff',
            legacyEmails: ['ali@atal.com'],
          }).catch(() => {});
        }
      } else {
        return res.status(401).json({ error: 'Invalid email or password' });
      }
    }

    const userIsStaff = isStaffOrAdminRole(user.role);
    if (requestedPortal === 'customer' && userIsStaff) {
      return res.status(403).json({
        error: 'Administrator and staff accounts must sign in through the Admin / Staff Portal at the bottom of the website.',
      });
    }
    if (requestedPortal === 'admin' && !userIsStaff) {
      return res.status(403).json({
        error: 'Unauthorized: Customer accounts cannot sign in to the Admin / Staff Portal.',
      });
    }
    if (!requestedPortal && !userIsStaff && !isValidGmail(cleanEmail)) {
      return res.status(403).json({
        error: 'Customer login requires a valid Gmail address (@gmail.com).',
      });
    }

    const token = await signAuthTokenAsync(user.id, user.role);
    res.json({
      user: {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        phone: user.phone,
        role: user.role
      },
      token
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/auth/me', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = await getAuthenticatedUserAsync(req);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ user });
});


// Wishlist
router.get('/wishlist', async (req, res) => {
  const user = await getAuthenticatedUserAsync(req);
  if (!user) return res.json({ product_ids: [] });

  if (isSupabaseConfigured()) {
    const sbIds = await fetchWishlistFromSupabase(user.id);
    if (sbIds) return res.json({ product_ids: sbIds });
  }

  const rows = db.prepare('SELECT product_id FROM wishlist_items WHERE customer_id = ?').all(user.id) as { product_id: string }[];
  res.json({ product_ids: rows.map(r => r.product_id) });
});

router.post('/wishlist/toggle', async (req, res) => {
  const user = await getAuthenticatedUserAsync(req);
  if (!user) return res.status(401).json({ error: 'Please sign in to save your wishlist permanently.' });

  const { product_id } = req.body;
  if (isSupabaseConfigured()) {
    const sbToggle = await toggleWishlistInSupabase(user.id, product_id);
    if (sbToggle) return res.json(sbToggle);
  }

  const existing = db.prepare('SELECT id FROM wishlist_items WHERE customer_id = ? AND product_id = ?').get(user.id, product_id);

  if (existing) {
    db.prepare('DELETE FROM wishlist_items WHERE customer_id = ? AND product_id = ?').run(user.id, product_id);
    return res.json({ inWishlist: false });
  } else {
    const id = `wish_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    db.prepare('INSERT INTO wishlist_items (id, customer_id, product_id) VALUES (?, ?, ?)').run(id, user.id, product_id);
    return res.json({ inWishlist: true });
  }
});

router.post('/wishlist/products', async (req, res) => {
  try {
    const { product_ids } = req.body;
    if (!Array.isArray(product_ids) || product_ids.length === 0) {
      return res.json({ products: [] });
    }

    if (isSupabaseConfigured()) {
      const sbProducts = await fetchProductsByIdsFromSupabase(product_ids);
      if (sbProducts) return res.json({ products: sbProducts });
    }

    const placeholders = product_ids.map(() => '?').join(',');
    const sql = `
      SELECT p.*, c.name as category_name, c.slug as category_slug 
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.id IN (${placeholders})
    `;

    const products = (db.prepare(sql).all(...product_ids) as any[]).map(p => {
      p.images = safeJsonParse(p.images, []);
      p.variants = db.prepare('SELECT * FROM product_variants WHERE product_id = ?').all(p.id);
      return p;
    });

    res.json({ products });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 7. ADMIN PROTECTED ROUTES
// -------------------------------------------------------------

router.get('/admin/db-status', requireAdmin, async (req, res) => {
  try {
    const diag = await getSupabaseDiagnostics();
    res.json(diag);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/supabase-schema', requireAdmin, async (req, res) => {
  try {
    const resData = await generateLiveDatabaseSchema();
    if (resData.success) {
      return res.json(resData);
    }
    // Fallback to local schema file if generate failed
    const schemaPath = path.join(process.cwd(), 'supabase_schema.sql');
    if (fs.existsSync(schemaPath)) {
      const sql = fs.readFileSync(schemaPath, 'utf8');
      return res.json({ success: true, sql, source: 'schema_file' });
    }
    return res.status(500).json({ error: resData.error || 'Failed to generate schema from connected database' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/admin/supabase-sync-all', requireAdmin, async (req, res) => {
  try {
    if (!isSupabaseConfigured()) {
      return res.status(503).json({ error: 'Supabase credentials not configured' });
    }

    const settingsRows = (db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[])
      .filter((r) => !r.key.startsWith('_'));
    const settingsObj: Record<string, any> = {};
    for (const r of settingsRows) settingsObj[r.key] = r.value;
    await updateSettingsInSupabase(settingsObj);

    const categories = db.prepare('SELECT * FROM categories').all() as any[];
    for (const cat of categories) {
      await saveCategoryInSupabase(cat);
    }

    const products = db.prepare('SELECT * FROM products').all() as any[];
    for (const prod of products) {
      prod.images = safeJsonParse(prod.images, []);
      prod.variants = db.prepare('SELECT * FROM product_variants WHERE product_id = ?').all(prod.id);
      await saveProductInSupabase(prod);
    }

    const banners = db.prepare('SELECT * FROM banners').all() as any[];
    for (const b of banners) {
      await saveBannerInSupabase(b);
    }

    const sections = db.prepare('SELECT * FROM homepage_sections').all() as any[];
    if (sections.length > 0) {
      await saveSectionsInSupabase(sections);
    }

    const coupons = db.prepare('SELECT * FROM coupons').all() as any[];
    for (const c of coupons) {
      await saveCouponInSupabase(c);
    }

    const launchSoon = db.prepare('SELECT * FROM launch_soon').all() as any[];
    for (const ls of launchSoon) {
      await saveLaunchSoonInSupabase(ls);
    }

    return res.json({
      success: true,
      message: 'All store data successfully synced to Supabase!',
      synced: {
        settings: settingsRows.length,
        categories: categories.length,
        products: products.length,
        banners: banners.length,
        coupons: coupons.length,
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// ADMIN HELPERS, FAST BOOTSTRAP & LIVE SYNC STATE
// -------------------------------------------------------------

function buildAdminMetrics() {
  const totalOrders = (db.prepare('SELECT COUNT(*) as c FROM orders').get() as { c: number }).c;
  const todayOrders = (db.prepare("SELECT COUNT(*) as c FROM orders WHERE date(created_at) = date('now')").get() as { c: number }).c;
  const pendingOrders = (db.prepare("SELECT COUNT(*) as c FROM orders WHERE order_status = 'Pending'").get() as { c: number }).c;
  const processingOrders = (db.prepare("SELECT COUNT(*) as c FROM orders WHERE order_status = 'Processing' OR order_status = 'Confirmed'").get() as { c: number }).c;
  const shippedOrders = (db.prepare("SELECT COUNT(*) as c FROM orders WHERE order_status = 'Shipped' OR order_status = 'Ready to Ship'").get() as { c: number }).c;
  const deliveredOrders = (db.prepare("SELECT COUNT(*) as c FROM orders WHERE order_status = 'Delivered'").get() as { c: number }).c;
  const cancelledOrders = (db.prepare("SELECT COUNT(*) as c FROM orders WHERE order_status = 'Cancelled'").get() as { c: number }).c;

  const rawOrders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all() as any[];
  const allNormalizedOrders = rawOrders.map(o => normalizeOrder(o));
  const todayDateStr = new Date().toISOString().slice(0, 10);

  let totalSales = 0;
  let todaySales = 0;

  for (const o of allNormalizedOrders) {
    if (o.order_status !== 'Cancelled') {
      let amt = Number(o.total_amount || 0);
      if (amt <= 0 && Number(o.subtotal) > 0) {
        amt = Math.max(0, Number(o.subtotal) - Number(o.discount || 0) + Number(o.shipping_fee !== undefined ? o.shipping_fee : 290));
      }
      totalSales += amt;

      const orderDate = (o.created_at || '').slice(0, 10);
      if (orderDate === todayDateStr || !o.created_at) {
        todaySales += amt;
      }
    }
  }

  const lowStockProducts = db.prepare('SELECT id, name, sku, available_stock, low_stock_threshold FROM products WHERE available_stock <= low_stock_threshold').all();
  const recentOrders = allNormalizedOrders.slice(0, 8);

  return {
    metrics: {
      totalOrders,
      todayOrders,
      pendingOrders,
      processingOrders,
      shippedOrders,
      deliveredOrders,
      cancelledOrders,
      totalSales,
      todaySales,
      lowStockProducts,
      recentOrders
    },
    orders: allNormalizedOrders,
  };
}

function buildAdminProducts() {
  return (db.prepare(`
    SELECT p.*, c.name as category_name, sc.name as subcategory_name 
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    LEFT JOIN subcategories sc ON p.subcategory_id = sc.id
    ORDER BY p.created_at DESC
  `).all() as any[]).map(p => {
    p.images = safeJsonParse(p.images, []);
    p.variants = db.prepare('SELECT * FROM product_variants WHERE product_id = ?').all(p.id);
    return p;
  });
}

function buildAdminCategories() {
  const cats = db.prepare('SELECT * FROM categories ORDER BY display_order ASC').all() as any[];
  for (const c of cats) {
    c.subcategories = db.prepare('SELECT * FROM subcategories WHERE category_id = ? ORDER BY display_order ASC').all(c.id);
    const count = db.prepare('SELECT COUNT(*) as c FROM products WHERE category_id = ?').get(c.id) as { c: number };
    c.product_count = count.c;
  }
  return cats;
}

function buildAdminSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  const settings: Record<string, string> = {};
  for (const r of rows) {
    if (!r.key.startsWith('_')) settings[r.key] = r.value;
  }
  return settings;
}

function buildAdminStaff() {
  return db.prepare(`
    SELECT id, email, full_name, phone, role, created_at, updated_at
    FROM customers
    WHERE role IN ('admin', 'staff', 'employee')
    ORDER BY role ASC, email ASC
  `).all();
}

router.get('/admin/sync-state', requireAdmin, async (_req, res) => {
  try {
    const syncState = await getSyncStateAsync();
    let unreadCount = 0;
    if (isSupabaseConfigured()) {
      const sbNotifs = await fetchNotificationsFromSupabase();
      if (sbNotifs) {
        unreadCount = sbNotifs.filter((n: any) => !n.is_read).length;
        return res.json({ ...syncState, unreadCount });
      }
    }
    unreadCount = (db.prepare('SELECT COUNT(*) as c FROM notifications WHERE is_read = 0').get() as { c: number }).c;
    res.json({ ...syncState, unreadCount });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// ADMIN NOTIFICATIONS SYSTEM ENDPOINTS
// -------------------------------------------------------------

router.get('/admin/notifications', requireAdmin, async (req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const sbNotifs = await fetchNotificationsFromSupabase();
      if (sbNotifs) {
        const unreadCount = sbNotifs.filter(n => !n.is_read).length;
        return res.json({ notifications: sbNotifs, unreadCount });
      }
    }
    const notifs = db.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 100').all() as any[];
    const unreadCount = (db.prepare('SELECT COUNT(*) as c FROM notifications WHERE is_read = 0').get() as { c: number }).c;
    res.json({ notifications: notifs, unreadCount });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/notifications/read-all', requireAdmin, async (req, res) => {
  try {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE is_read = 0').run();
    if (isSupabaseConfigured()) {
      try { await markAllNotificationsReadInSupabase(); } catch {}
    }
    bumpSyncState(['notifications']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/notifications/:id/read', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run(id);
    if (isSupabaseConfigured()) {
      try { await markNotificationReadInSupabase(id); } catch {}
    }
    bumpSyncState(['notifications']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/admin/notifications/:id', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    db.prepare('DELETE FROM notifications WHERE id = ?').run(id);
    if (isSupabaseConfigured()) {
      try { await deleteNotificationInSupabase(id); } catch {}
    }
    bumpSyncState(['notifications']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/metrics', requireAdmin, async (_req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const [ordersList, productsList] = await Promise.all([
        fetchOrdersFromSupabase(),
        fetchProductsFromSupabase(),
      ]);
      if (ordersList && productsList) {
        const todayDateStr = new Date().toISOString().slice(0, 10);
        let totalSales = 0;
        let todaySales = 0;
        for (const o of ordersList) {
          if (o.order_status !== 'Cancelled') {
            const amt = Number(o.total_amount || 0);
            totalSales += amt;
            const orderDate = (o.created_at || '').slice(0, 10);
            if (orderDate === todayDateStr || !o.created_at) todaySales += amt;
          }
        }
        return res.json({
          totalOrders: ordersList.length,
          todayOrders: ordersList.filter((o: any) => (o.created_at || '').slice(0, 10) === todayDateStr).length,
          pendingOrders: ordersList.filter((o: any) => o.order_status === 'Pending').length,
          processingOrders: ordersList.filter((o: any) => o.order_status === 'Processing' || o.order_status === 'Confirmed').length,
          shippedOrders: ordersList.filter((o: any) => o.order_status === 'Shipped' || o.order_status === 'Ready to Ship').length,
          deliveredOrders: ordersList.filter((o: any) => o.order_status === 'Delivered').length,
          cancelledOrders: ordersList.filter((o: any) => o.order_status === 'Cancelled').length,
          totalSales,
          todaySales,
          lowStockProducts: productsList.filter((p: any) => (p.available_stock || 0) <= (p.low_stock_threshold || 5)),
          recentOrders: ordersList.slice(0, 8),
        });
      }
    }
    const { metrics } = buildAdminMetrics();
    res.json(metrics);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Products CRUD
router.get('/admin/products', requireAdmin, async (_req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const sbProds = await fetchProductsFromSupabase();
      if (sbProds) return res.json(sbProds);
    }
    res.json(buildAdminProducts());
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/products', requireAdmin, async (req, res) => {
  try {
    const p = req.body;
    if (!p.name || !p.sale_price || !p.category_id) {
      return res.status(400).json({ error: 'Name, Category, and Sale Price are required' });
    }

    // Generate or validate unique slug
    let slug = (p.slug || p.name).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    let existing = db.prepare('SELECT id FROM products WHERE slug = ?').get(slug);
    if (existing) {
      slug = `${slug}-${Date.now().toString().slice(-4)}`;
    }

    const id = `prod_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const sku = p.sku || `ATAL-${slug.toUpperCase().slice(0, 8)}-${Date.now().toString().slice(-3)}`;

    db.prepare(`
      INSERT INTO products (
        id, name, slug, sku, brand, category_id, subcategory_id, short_description, description, images,
        purchase_price, original_price, sale_price, currency, available_stock, low_stock_threshold,
        weight, dimensions, shipping_requirements, seo_title, seo_description,
        new_launch, spotlight, festive_deal, festive_deal_order, spotlight_order, new_launch_order
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, 'PKR', ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `).run(
      id, p.name, slug, sku, p.brand || 'ATAL', p.category_id, p.subcategory_id || null,
      p.short_description || '', p.description || '', JSON.stringify(p.images || []),
      Number(p.purchase_price || 0), Number(p.original_price || p.sale_price), Number(p.sale_price),
      Number(p.available_stock || 10), Number(p.low_stock_threshold || 5),
      Number(p.weight || 0), p.dimensions || '', p.shipping_requirements || '',
      p.seo_title || p.name, p.seo_description || p.short_description,
      p.new_launch ? 1 : 0, p.spotlight ? 1 : 0, p.festive_deal ? 1 : 0,
      Number(p.festive_deal_order || 0), Number(p.spotlight_order || 0), Number(p.new_launch_order || 0)
    );

    // Insert variants
    if (p.variants && Array.isArray(p.variants)) {
      const insVar = db.prepare(`
        INSERT INTO product_variants (id, product_id, color_name, color_code, size, sku, price, stock, image_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      p.variants.forEach((v: any, idx: number) => {
        insVar.run(
          `var_${id}_${idx + 1}`,
          id,
          v.color_name || null,
          v.color_code || null,
          v.size || null,
          v.sku || `${sku}-V${idx + 1}`,
          Number(v.price || p.sale_price),
          Number(v.stock || 0),
          v.image_url || null
        );
      });
    }

    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
      VALUES (?, ?, 'PRODUCT_CREATED', 'PRODUCT', ?, ?)
    `).run(`aud_${Date.now()}`, (req as any).user.id, id, JSON.stringify({ name: p.name, slug, price: p.sale_price }));

    if (isSupabaseConfigured()) {
      try {
        await saveProductInSupabase({ ...p, id, slug, sku });
      } catch (sbErr) {
        console.warn('Supabase product sync warning:', sbErr);
      }
    }

    bumpSyncState(['products', 'categories']);
    res.json({ success: true, id, slug });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    const p = req.body;

    const existingProduct = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
    if (!existingProduct) {
      if (isSupabaseConfigured()) {
        const sbRes = await saveProductInSupabase({ ...p, id });
        if (sbRes.success) {
          bumpSyncState(['products', 'categories']);
          return res.json({ success: true, slug: sbRes.slug });
        }
        return res.status(404).json({ error: sbRes.error || 'Product not found' });
      }
      return res.status(404).json({ error: 'Product not found' });
    }

    // Handle slug change & redirect record
    let slug = (p.slug || existingProduct.slug).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (slug !== existingProduct.slug) {
      const duplicate = db.prepare('SELECT id FROM products WHERE slug = ? AND id != ?').get(slug, id);
      if (duplicate) {
        slug = `${slug}-${Date.now().toString().slice(-4)}`;
      }
      // Record automated redirect so old URLs never return 404
      db.prepare(`
        INSERT OR REPLACE INTO slug_redirects (id, old_slug, new_slug)
        VALUES (?, ?, ?)
      `).run(`redir_${Date.now()}`, existingProduct.slug, slug);
    }

    const updatedName = p.name !== undefined ? p.name : existingProduct.name;
    const updatedSku = (p.sku !== undefined && p.sku !== null && p.sku !== '') ? p.sku : (existingProduct.sku || `SKU-${id}`);
    const updatedBrand = p.brand !== undefined ? p.brand : (existingProduct.brand || 'ATAL');
    const updatedCategoryId = p.category_id || existingProduct.category_id;
    const updatedSubcategoryId = p.subcategory_id !== undefined ? p.subcategory_id : (existingProduct.subcategory_id || null);
    const updatedShortDesc = p.short_description !== undefined ? p.short_description : (existingProduct.short_description || '');
    const updatedDesc = p.description !== undefined ? p.description : (existingProduct.description || '');
    const updatedImages = p.images !== undefined ? JSON.stringify(p.images || []) : (existingProduct.images || '[]');
    const updatedPurchasePrice = p.purchase_price !== undefined ? Number(p.purchase_price) : Number(existingProduct.purchase_price || 0);
    const updatedOriginalPrice = p.original_price !== undefined ? Number(p.original_price) : Number(existingProduct.original_price || existingProduct.sale_price || 0);
    const updatedSalePrice = p.sale_price !== undefined ? Number(p.sale_price) : Number(existingProduct.sale_price || 0);
    const updatedStock = p.available_stock !== undefined ? Number(p.available_stock) : Number(existingProduct.available_stock || 0);
    const updatedThreshold = p.low_stock_threshold !== undefined ? Number(p.low_stock_threshold) : Number(existingProduct.low_stock_threshold || 5);
    const updatedWeight = p.weight !== undefined ? Number(p.weight) : Number(existingProduct.weight || 0);
    const updatedDimensions = p.dimensions !== undefined ? p.dimensions : (existingProduct.dimensions || '');
    const updatedShippingReq = p.shipping_requirements !== undefined ? p.shipping_requirements : (existingProduct.shipping_requirements || '');
    const updatedSeoTitle = p.seo_title !== undefined ? p.seo_title : (existingProduct.seo_title || updatedName);
    const updatedSeoDesc = p.seo_description !== undefined ? p.seo_description : (existingProduct.seo_description || updatedShortDesc);
    const updatedNewLaunch = p.new_launch !== undefined ? (p.new_launch ? 1 : 0) : (existingProduct.new_launch ? 1 : 0);
    const updatedSpotlight = p.spotlight !== undefined ? (p.spotlight ? 1 : 0) : (existingProduct.spotlight ? 1 : 0);
    const updatedFestiveDeal = p.festive_deal !== undefined ? (p.festive_deal ? 1 : 0) : (existingProduct.festive_deal ? 1 : 0);
    const updatedFestiveOrder = p.festive_deal_order !== undefined ? Number(p.festive_deal_order) : Number(existingProduct.festive_deal_order || 0);
    const updatedSpotlightOrder = p.spotlight_order !== undefined ? Number(p.spotlight_order) : Number(existingProduct.spotlight_order || 0);
    const updatedNewLaunchOrder = p.new_launch_order !== undefined ? Number(p.new_launch_order) : Number(existingProduct.new_launch_order || 0);

    db.prepare(`
      UPDATE products SET
        name = ?, slug = ?, sku = ?, brand = ?, category_id = ?, subcategory_id = ?,
        short_description = ?, description = ?, images = ?,
        purchase_price = ?, original_price = ?, sale_price = ?, available_stock = ?, low_stock_threshold = ?,
        weight = ?, dimensions = ?, shipping_requirements = ?, seo_title = ?, seo_description = ?,
        new_launch = ?, spotlight = ?, festive_deal = ?, festive_deal_order = ?, spotlight_order = ?, new_launch_order = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(
      updatedName, slug, updatedSku, updatedBrand, updatedCategoryId, updatedSubcategoryId,
      updatedShortDesc, updatedDesc, updatedImages,
      updatedPurchasePrice, updatedOriginalPrice, updatedSalePrice,
      updatedStock, updatedThreshold,
      updatedWeight, updatedDimensions, updatedShippingReq,
      updatedSeoTitle, updatedSeoDesc,
      updatedNewLaunch, updatedSpotlight, updatedFestiveDeal,
      updatedFestiveOrder, updatedSpotlightOrder, updatedNewLaunchOrder,
      id
    );

    // Update variants
    db.prepare('DELETE FROM product_variants WHERE product_id = ?').run(id);
    if (p.variants && Array.isArray(p.variants)) {
      const insVar = db.prepare(`
        INSERT INTO product_variants (id, product_id, color_name, color_code, size, sku, price, stock, image_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      p.variants.forEach((v: any, idx: number) => {
        insVar.run(
          `var_${id}_${idx + 1}`,
          id,
          v.color_name || null,
          v.color_code || null,
          v.size || null,
          v.sku || `${updatedSku}-V${idx + 1}`,
          Number(v.price || updatedSalePrice),
          Number(v.stock || 0),
          v.image_url || null
        );
      });
    }

    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
      VALUES (?, ?, 'PRODUCT_UPDATED', 'PRODUCT', ?, ?)
    `).run(`aud_${Date.now()}`, (req as any).user.id, id, JSON.stringify({ name: updatedName, slug, price: updatedSalePrice }));

    if (isSupabaseConfigured()) {
      try {
        await saveProductInSupabase({ ...existingProduct, ...p, id, slug, sku: updatedSku });
      } catch (sbErr) {
        console.warn('Supabase product update sync warning:', sbErr);
      }
    }

    bumpSyncState(['products', 'categories']);
    res.json({ success: true, slug });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    db.prepare('DELETE FROM products WHERE id = ?').run(id);
    db.prepare('DELETE FROM product_variants WHERE product_id = ?').run(id);

    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id)
      VALUES (?, ?, 'PRODUCT_DELETED', 'PRODUCT', ?)
    `).run(`aud_${Date.now()}`, (req as any).user.id, id);

    if (isSupabaseConfigured()) {
      try {
        await deleteProductInSupabase(id);
      } catch (sbErr) {
        console.warn('Supabase product delete sync warning:', sbErr);
      }
    }

    bumpSyncState(['products', 'categories']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Duplicate product
router.post('/admin/products/:id/duplicate', requireAdmin, async (req, res) => {
  try {
    let original = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id) as any;
    if (!original && isSupabaseConfigured()) {
      const sbProds = await fetchProductsFromSupabase();
      const sbOrig = sbProds?.find((p: any) => p.id === req.params.id);
      if (sbOrig) {
        const newId = `prod_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const newSlug = `${sbOrig.slug}-copy-${Date.now().toString().slice(-4)}`;
        const copy = { ...sbOrig, id: newId, slug: newSlug, sku: `${sbOrig.sku}-COPY`, name: `${sbOrig.name} (Copy)`, festive_deal: 0, spotlight: 0, new_launch: 0 };
        const sbRes = await saveProductInSupabase(copy);
        if (sbRes.success) {
          bumpSyncState(['products', 'categories']);
          return res.json({ success: true, id: newId, slug: newSlug });
        }
      }
    }
    if (!original) return res.status(404).json({ error: 'Original product not found' });

    const newId = `prod_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const newSlug = `${original.slug}-copy-${Date.now().toString().slice(-4)}`;
    const newSku = `${original.sku}-COPY`;
    const newName = `${original.name} (Copy)`;

    db.prepare(`
      INSERT INTO products (
        id, name, slug, sku, brand, category_id, subcategory_id, short_description, description, images,
        purchase_price, original_price, sale_price, currency, available_stock, low_stock_threshold,
        weight, dimensions, shipping_requirements, seo_title, seo_description,
        new_launch, spotlight, festive_deal
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, 'PKR', ?, ?,
        ?, ?, ?, ?, ?,
        0, 0, 0
      )
    `).run(
      newId, newName, newSlug, newSku, original.brand, original.category_id, original.subcategory_id,
      original.short_description, original.description, original.images,
      original.purchase_price, original.original_price, original.sale_price, original.available_stock, original.low_stock_threshold,
      original.weight, original.dimensions, original.shipping_requirements, newName, original.seo_description
    );

    if (isSupabaseConfigured()) {
      try {
        await saveProductInSupabase({ ...original, id: newId, slug: newSlug, sku: newSku, name: newName });
      } catch (sbErr) {
        console.warn('Supabase duplicate sync warning:', sbErr);
      }
    }

    bumpSyncState(['products', 'categories']);
    res.json({ success: true, id: newId, slug: newSlug });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Categories
router.get('/admin/categories', requireAdmin, async (_req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const sbCats = await fetchCategoriesFromSupabase();
      if (sbCats) return res.json(sbCats);
    }
    res.json(buildAdminCategories());
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/categories', requireAdmin, async (req, res) => {
  try {
    const { name, icon, image, description, display_order, subcategories } = req.body;
    if (!name) return res.status(400).json({ error: 'Category name required' });

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const id = `cat_${Date.now()}`;

    db.prepare(`
      INSERT INTO categories (id, name, slug, icon, image, description, display_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, name, slug, icon || 'Folder', image || 'https://images.unsplash.com/photo-1546868871-7041f2a55e12?auto=format&fit=crop&w=600&q=80', description || '', Number(display_order || 0));

    // Handle subcategories in SQLite
    if (subcategories && Array.isArray(subcategories)) {
      db.prepare('DELETE FROM subcategories WHERE category_id = ?').run(id);
      const insSub = db.prepare(`
        INSERT INTO subcategories (id, category_id, name, slug, display_order)
        VALUES (?, ?, ?, ?, ?)
      `);
      subcategories.forEach((sc: any, idx: number) => {
        const scName = typeof sc === 'string' ? sc : sc.name || 'Subcategory';
        const scSlug = typeof sc === 'object' && sc.slug
          ? sc.slug
          : scName.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const scId = typeof sc === 'object' && sc.id ? sc.id : `sub_${id}_${idx + 1}`;
        insSub.run(scId, id, scName, scSlug || `sub-${idx}`, idx + 1);
      });
    }

    if (isSupabaseConfigured()) {
      try {
        await saveCategoryInSupabase({ id, name, slug, icon, image, description, display_order, subcategories });
      } catch (sbErr) {
        console.warn('Supabase category sync warning:', sbErr);
      }
    }

    bumpSyncState(['categories']);
    res.json({ success: true, id, slug });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/categories/:id', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    const existing = db.prepare('SELECT * FROM categories WHERE id = ?').get(id) as any;
    if (!existing) {
      if (isSupabaseConfigured()) {
        const sbRes = await saveCategoryInSupabase({ ...req.body, id });
        if (sbRes.success) {
          bumpSyncState(['categories', 'products']);
          return res.json({ success: true, slug: sbRes.slug });
        }
        return res.status(404).json({ error: sbRes.error || 'Category not found' });
      }
      return res.status(404).json({ error: 'Category not found' });
    }

    const { name, icon, image, description, display_order, subcategories } = req.body;
    const updatedName = name !== undefined ? name : existing.name;
    if (!updatedName) return res.status(400).json({ error: 'Category name required' });

    const slug = updatedName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const updatedIcon = icon !== undefined ? icon : existing.icon;
    const updatedImage = (image !== undefined && image !== null) ? image : existing.image;
    const updatedDescription = description !== undefined ? description : (existing.description || '');
    const updatedDisplayOrder = display_order !== undefined ? Number(display_order) : Number(existing.display_order || 0);

    db.prepare(`
      UPDATE categories 
      SET name = ?, slug = ?, icon = ?, image = ?, description = ?, display_order = ?
      WHERE id = ?
    `).run(updatedName, slug, updatedIcon || 'Folder', updatedImage, updatedDescription, updatedDisplayOrder, id);

    // Handle subcategories in SQLite
    if (subcategories && Array.isArray(subcategories)) {
      db.prepare('DELETE FROM subcategories WHERE category_id = ?').run(id);
      const insSub = db.prepare(`
        INSERT INTO subcategories (id, category_id, name, slug, display_order)
        VALUES (?, ?, ?, ?, ?)
      `);
      subcategories.forEach((sc: any, idx: number) => {
        const scName = typeof sc === 'string' ? sc : sc.name || 'Subcategory';
        const scSlug = typeof sc === 'object' && sc.slug
          ? sc.slug
          : scName.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const scId = typeof sc === 'object' && sc.id ? sc.id : `sub_${id}_${idx + 1}`;
        insSub.run(scId, id, scName, scSlug || `sub-${idx}`, idx + 1);
      });
    }

    if (isSupabaseConfigured()) {
      try {
        await saveCategoryInSupabase({
          id,
          name: updatedName,
          slug,
          icon: updatedIcon,
          image: updatedImage,
          description: updatedDescription,
          display_order: updatedDisplayOrder,
          subcategories
        });
      } catch (sbErr) {
        console.warn('Supabase category update sync warning:', sbErr);
      }
    }

    bumpSyncState(['categories', 'products']);
    res.json({ success: true, slug });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/admin/categories/:id', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    if (isSupabaseConfigured()) {
      const sbRes = await deleteCategoryInSupabase(id);
      if (!sbRes.success && sbRes.error?.includes('assigned products')) {
        return res.status(400).json({ error: sbRes.error });
      }
    }

    // Check if category has products
    const productCount = (db.prepare('SELECT COUNT(*) as c FROM products WHERE category_id = ?').get(id) as { c: number }).c;
    if (productCount > 0) {
      return res.status(400).json({
        error: `Cannot delete category: Contains ${productCount} assigned products. Please reassign or delete the products first.`
      });
    }

    db.prepare('DELETE FROM subcategories WHERE category_id = ?').run(id);
    db.prepare('DELETE FROM categories WHERE id = ?').run(id);

    bumpSyncState(['categories']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Orders
router.get('/admin/orders', requireAdmin, async (_req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const sbOrders = await fetchOrdersFromSupabase();
      if (sbOrders) return res.json(sbOrders);
    }
    const rawOrders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all() as any[];
    const orders = rawOrders.map(o => normalizeOrder(o));
    res.json(orders);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/orders/:id', requireAdmin, async (req, res) => {
  try {
    const orderId = req.params.id;
    const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
    if (!existing) {
      if (isSupabaseConfigured()) {
        const sbRes = await updateOrderStatusInSupabase(orderId, req.body);
        if (sbRes.success) {
          bumpSyncState(['orders', 'notifications']);
          const sbOrders = await fetchOrdersFromSupabase();
          const updated = sbOrders?.find((o: any) => o.id === orderId);
          return res.json({ success: true, order: updated || null });
        }
        return res.status(404).json({ error: sbRes.error || 'Order not found' });
      }
      return res.status(404).json({ error: 'Order not found' });
    }

    const order_status = req.body.order_status !== undefined ? req.body.order_status : existing.order_status;
    const payment_status = req.body.payment_status !== undefined ? req.body.payment_status : existing.payment_status;
    const tracking_number = req.body.tracking_number !== undefined ? req.body.tracking_number : existing.tracking_number;
    const tracking_courier = req.body.tracking_courier !== undefined ? req.body.tracking_courier : existing.tracking_courier;
    const transaction_id = req.body.transaction_id !== undefined ? req.body.transaction_id : (existing.transaction_id || existing.transaction_ref);

    db.prepare(`
      UPDATE orders 
      SET order_status = ?, payment_status = ?, tracking_number = ?, tracking_courier = ?, transaction_id = ?, transaction_ref = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(order_status, payment_status, tracking_number || null, tracking_courier || null, transaction_id || null, transaction_id || null, orderId);

    // Sync to Supabase if configured
    if (isSupabaseConfigured()) {
      try {
        await updateOrderStatusInSupabase(orderId, {
          order_status,
          payment_status,
          tracking_number,
          tracking_courier,
          transaction_id,
        });
      } catch (sbErr) {
        console.warn('Supabase order update sync warning:', sbErr);
      }
    }

    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
      VALUES (?, ?, 'ORDER_STATUS_UPDATED', 'ORDER', ?, ?)
    `).run(`aud_${Date.now()}`, (req as any).user.id, orderId, JSON.stringify({ order_status, payment_status, tracking_number, tracking_courier, transaction_id }));

    const updatedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;

    bumpSyncState(['orders', 'notifications']);
    res.json({ success: true, order: normalizeOrder(updatedOrder) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Homepage Sections Controls
router.get('/admin/homepage', requireAdmin, async (_req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const sbSections = await fetchSectionsFromSupabase();
      if (sbSections && sbSections.length > 0) return res.json(sbSections);
    }
    const sections = db.prepare('SELECT * FROM homepage_sections ORDER BY display_order ASC').all();
    res.json(sections);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/homepage', requireAdmin, async (req, res) => {
  try {
    const { sections } = req.body; // Array of HomepageSection
    if (!Array.isArray(sections)) return res.status(400).json({ error: 'Sections array required' });

    const updateStmt = db.prepare(`
      UPDATE homepage_sections 
      SET title = ?, subtitle = ?, is_enabled = ?, display_order = ?, layout = ?, max_items = ?
      WHERE section_key = ?
    `);

    for (const s of sections) {
      updateStmt.run(s.title, s.subtitle || '', s.is_enabled ? 1 : 0, s.display_order, s.layout || 'standard', s.max_items || 12, s.section_key);
    }

    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
      VALUES (?, ?, 'HOMEPAGE_SECTIONS_UPDATED', 'HOMEPAGE', 'settings', ?)
    `).run(`aud_${Date.now()}`, (req as any).user.id, JSON.stringify({ count: sections.length }));

    if (isSupabaseConfigured()) {
      try {
        await saveSectionsInSupabase(sections);
      } catch (sbErr) {
        console.warn('Supabase sections sync warning:', sbErr);
      }
    }

    bumpSyncState(['homepage']);
    res.json({ success: true, message: 'Homepage sections updated and persisted.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Banners
router.get('/admin/banners', requireAdmin, async (_req, res) => {
  if (isSupabaseConfigured()) {
    const sbBanners = await fetchBannersFromSupabase();
    if (sbBanners) return res.json(sbBanners);
  }
  const banners = db.prepare('SELECT * FROM banners ORDER BY display_order ASC').all();
  res.json(banners);
});

router.post('/admin/banners', requireAdmin, async (req, res) => {
  try {
    const { title, subtitle, image_url, cta_text, cta_url, display_order, is_active } = req.body;
    const id = `ban_${Date.now()}`;
    db.prepare(`
      INSERT INTO banners (id, title, subtitle, image_url, cta_text, cta_url, display_order, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, title, subtitle || '', image_url, cta_text || 'Shop Now', cta_url || '/', Number(display_order || 0), is_active ? 1 : 0);

    if (isSupabaseConfigured()) {
      try {
        await saveBannerInSupabase({ id, title, subtitle, image_url, cta_text, cta_url, display_order, is_active });
      } catch (sbErr) {
        console.warn('Supabase banner sync warning:', sbErr);
      }
    }

    bumpSyncState(['banners']);
    res.json({ success: true, id });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/banners/:id', requireAdmin, async (req, res) => {
  try {
    const { title, subtitle, image_url, cta_text, cta_url, display_order, is_active } = req.body;
    db.prepare(`
      UPDATE banners 
      SET title = ?, subtitle = ?, image_url = ?, cta_text = ?, cta_url = ?, display_order = ?, is_active = ?
      WHERE id = ?
    `).run(title, subtitle || '', image_url, cta_text || 'Shop Now', cta_url || '/', Number(display_order || 0), is_active ? 1 : 0, req.params.id);

    if (isSupabaseConfigured()) {
      try {
        await saveBannerInSupabase({ id: req.params.id, title, subtitle, image_url, cta_text, cta_url, display_order, is_active });
      } catch (sbErr) {
        console.warn('Supabase banner update sync warning:', sbErr);
      }
    }

    bumpSyncState(['banners']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/admin/banners/:id', requireAdmin, async (req, res) => {
  try {
    db.prepare('DELETE FROM banners WHERE id = ?').run(req.params.id);

    if (isSupabaseConfigured()) {
      try {
        await deleteBannerInSupabase(req.params.id);
      } catch (sbErr) {
        console.warn('Supabase banner delete sync warning:', sbErr);
      }
    }

    bumpSyncState(['banners']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Launch Soon Items
router.get('/admin/launch-soon', requireAdmin, async (_req, res) => {
  if (isSupabaseConfigured()) {
    const sbItems = await fetchLaunchSoonFromSupabase();
    if (sbItems) return res.json(sbItems);
  }
  const items = db.prepare('SELECT * FROM launch_soon ORDER BY display_order ASC').all();
  res.json(items);
});

router.post('/admin/launch-soon', requireAdmin, async (req, res) => {
  try {
    const { product_name, short_description, image_url, expected_launch_date, coming_soon_badge, display_order, is_active } = req.body;
    const slug = (product_name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const id = `ls_${Date.now()}`;
    db.prepare(`
      INSERT INTO launch_soon (id, product_name, slug, short_description, image_url, expected_launch_date, coming_soon_badge, display_order, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, product_name, slug, short_description, image_url, expected_launch_date, coming_soon_badge || 'Coming Soon', Number(display_order || 0), is_active ? 1 : 0);

    if (isSupabaseConfigured()) {
      try {
        await saveLaunchSoonInSupabase({ id, product_name, slug, short_description, image_url, expected_launch_date, coming_soon_badge, display_order, is_active });
      } catch (sbErr) {
        console.warn('Supabase launch soon sync warning:', sbErr);
      }
    }

    bumpSyncState(['launch_soon']);
    res.json({ success: true, id });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/launch-soon/:id', requireAdmin, async (req, res) => {
  try {
    const { product_name, short_description, image_url, expected_launch_date, coming_soon_badge, display_order, is_active } = req.body;
    db.prepare(`
      UPDATE launch_soon 
      SET product_name = ?, short_description = ?, image_url = ?, expected_launch_date = ?, coming_soon_badge = ?, display_order = ?, is_active = ?
      WHERE id = ?
    `).run(product_name, short_description, image_url, expected_launch_date, coming_soon_badge, Number(display_order || 0), is_active ? 1 : 0, req.params.id);

    if (isSupabaseConfigured()) {
      try {
        await saveLaunchSoonInSupabase({ id: req.params.id, product_name, short_description, image_url, expected_launch_date, coming_soon_badge, display_order, is_active });
      } catch (sbErr) {
        console.warn('Supabase launch soon update sync warning:', sbErr);
      }
    }

    bumpSyncState(['launch_soon']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/admin/launch-soon/:id', requireAdmin, async (req, res) => {
  try {
    db.prepare('DELETE FROM launch_soon WHERE id = ?').run(req.params.id);

    if (isSupabaseConfigured()) {
      try {
        await deleteLaunchSoonInSupabase(req.params.id);
      } catch (sbErr) {
        console.warn('Supabase launch soon delete sync warning:', sbErr);
      }
    }

    bumpSyncState(['launch_soon']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Settings (Header, Footer, Shipping, Gateways)
router.get('/admin/settings', requireAdmin, async (_req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const sbSettings = await fetchSettingsFromSupabase();
      if (sbSettings) return res.json(stripInternalObjectSettings(sbSettings));
    }
    res.json(buildAdminSettings());
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/settings', requireAdmin, async (req, res) => {
  try {
    const updates = req.body; // Key-value object
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      return res.status(400).json({ error: 'Invalid JSON payload: Object required' });
    }

    const cleanUpdates: Record<string, string> = {};
    const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(updates)) {
      if (k.startsWith('_')) continue;
      const valStr = String(v ?? '');
      cleanUpdates[k] = valStr;
      stmt.run(k, valStr);
    }

    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
      VALUES (?, ?, 'SETTINGS_UPDATED', 'SETTINGS', 'global', ?)
    `).run(`aud_${Date.now()}`, (req as any).user.id, JSON.stringify({ keys: Object.keys(cleanUpdates) }));

    if (isSupabaseConfigured()) {
      try {
        await updateSettingsInSupabase(cleanUpdates);
      } catch (sbErr) {
        console.warn('Supabase settings sync warning:', sbErr);
      }
    }

    bumpSyncState(['settings']);
    res.json({ success: true, message: 'Settings saved permanently.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Coupons
router.get('/admin/coupons', requireAdmin, async (_req, res) => {
  if (isSupabaseConfigured()) {
    const sbCoupons = await fetchCouponsFromSupabase();
    if (sbCoupons) return res.json(sbCoupons);
  }
  const coupons = db.prepare('SELECT * FROM coupons ORDER BY created_at DESC').all();
  res.json(coupons);
});

router.post('/admin/coupons', requireAdmin, async (req, res) => {
  try {
    const { code, discount_type, discount_value, min_order_amount, max_discount, usage_limit, is_active, expires_at } = req.body;
    const cleanCode = String(code || '').trim().toUpperCase();
    const numericVal = Number(discount_value);
    if (!cleanCode || !['percentage', 'fixed'].includes(String(discount_type)) || isNaN(numericVal) || numericVal <= 0) {
      return res.status(400).json({ error: 'Valid coupon code, discount_type (percentage or fixed), and positive discount_value are required.' });
    }
    const activeInt = is_active === false || is_active === 0 ? 0 : 1;
    const cleanExpiresAt = expires_at ? String(expires_at).trim() : null;
    const id = `cp_${Date.now()}`;
    db.prepare(`
      INSERT INTO coupons (id, code, discount_type, discount_value, min_order_amount, max_discount, usage_limit, is_active, expires_at)
      VALUES (?, UPPER(?), ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      cleanCode,
      discount_type,
      numericVal,
      Number(min_order_amount || 0),
      max_discount ? Number(max_discount) : null,
      usage_limit ? Number(usage_limit) : null,
      activeInt,
      cleanExpiresAt
    );

    if (isSupabaseConfigured()) {
      try {
        await saveCouponInSupabase({
          id,
          code: cleanCode,
          discount_type,
          discount_value: numericVal,
          min_order_amount,
          max_discount,
          usage_limit,
          is_active: activeInt,
          expires_at: cleanExpiresAt,
        });
      } catch (sbErr) {
        console.warn('Supabase coupon sync warning:', sbErr);
      }
    }

    bumpSyncState(['coupons']);
    res.json({ success: true, id });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/admin/coupons/:id', requireAdmin, async (req, res) => {
  try {
    db.prepare('DELETE FROM coupons WHERE id = ?').run(req.params.id);

    if (isSupabaseConfigured()) {
      try {
        await deleteCouponInSupabase(req.params.id);
      } catch (sbErr) {
        console.warn('Supabase coupon delete sync warning:', sbErr);
      }
    }

    bumpSyncState(['coupons']);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Image File Upload
router.post('/admin/upload', requireAdmin, async (req, res) => {
  try {
    const { filename, base64Data } = req.body;
    if (!filename || !base64Data || typeof filename !== 'string' || typeof base64Data !== 'string') {
      return res.status(400).json({ error: 'Filename and base64Data required' });
    }

    const matches = base64Data.match(/^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,(.+)$/i);
    if (!matches || matches.length !== 3) {
      return res.status(400).json({ error: 'Only JPEG, PNG, WebP, or GIF image uploads are allowed.' });
    }

    const buffer = Buffer.from(matches[2], 'base64');
    if (buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Uploaded image exceeds the 5MB limit.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const publicUrl = await uploadImageToSupabaseStorage(filename, base64Data);
        if (publicUrl && publicUrl.startsWith('http')) {
          return res.json({ success: true, url: publicUrl });
        }
      } catch (sbErr) {
        console.warn('Supabase storage upload fallback:', sbErr);
      }
    }

    const rawExt = path.extname(path.basename(filename)).toLowerCase();
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(rawExt) ? rawExt : '.jpg';
    const safeName = `upload_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${safeExt}`;
    const uploadsDir = path.resolve(process.cwd(), 'public', 'uploads');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }
    const uploadPath = path.resolve(uploadsDir, safeName);
    if (!uploadPath.startsWith(uploadsDir + path.sep)) {
      return res.status(400).json({ error: 'Invalid upload destination path' });
    }

    fs.writeFileSync(uploadPath, buffer);
    const url = `/uploads/${safeName}`;

    res.json({ success: true, url });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 7.5. STAFF ACCOUNTS & PASSWORD MANAGEMENT
// -------------------------------------------------------------

router.get('/admin/staff', requireAdmin, async (_req, res) => {
  try {
    if (isSupabaseConfigured()) {
      const sbStaff = await fetchStaffFromSupabase();
      if (sbStaff && sbStaff.length > 0) return res.json(sbStaff);
    }
    res.json(buildAdminStaff());
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/staff/update-password', requireAdmin, async (req, res) => {
  try {
    const { user_id, new_password } = req.body;
    if (!user_id || !new_password || new_password.trim().length < 4) {
      return res.status(400).json({ error: 'Valid user ID and new password (min 4 characters) are required.' });
    }

    let targetUser = db.prepare('SELECT id, email, role FROM customers WHERE id = ?').get(user_id) as any;
    const passHash = hashPassword(new_password.trim());

    if (!targetUser && isSupabaseConfigured()) {
      const sbStaff = await fetchStaffFromSupabase();
      targetUser = sbStaff?.find((s: any) => s.id === user_id) || null;
    }

    if (!targetUser) {
      return res.status(404).json({ error: 'Staff account not found' });
    }

    db.prepare("UPDATE customers SET password_hash = ?, updated_at = datetime('now') WHERE id = ?").run(passHash, user_id);

    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
      VALUES (?, ?, 'STAFF_PASSWORD_UPDATED', 'CUSTOMER', ?, ?)
    `).run(`aud_${Date.now()}`, (req as any).user.id, user_id, JSON.stringify({ email: targetUser.email, role: targetUser.role }));

    if (isSupabaseConfigured()) {
      try {
        await updateStaffPasswordInSupabase(user_id, passHash);
      } catch (sbErr) {
        console.warn('Supabase staff password sync warning:', sbErr);
      }
    }

    bumpSyncState(['staff']);
    res.json({ success: true, message: `Password successfully updated for ${targetUser.email}` });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/staff/reset-defaults', requireAdmin, async (req, res) => {
  try {
    const adminEmail = 'uatal.pk@atal.pak';
    const adminDefaultPass = 'Umer@9157';
    const adminHash = hashPassword(adminDefaultPass);

    const staffEmail = 'ali@atal.pak';
    const staffDefaultPass = 'Ali@297';
    const staffHash = hashPassword(staffDefaultPass);

    // Clean up legacy emails if still present
    db.prepare("DELETE FROM customers WHERE LOWER(email) = 'uatal.pk@gmail.com' AND LOWER(email) != LOWER(?)").run(adminEmail);
    db.prepare("DELETE FROM customers WHERE LOWER(email) = 'ali@atal.com' AND LOWER(email) != LOWER(?)").run(staffEmail);

    let adminId = 'usr_admin_uatal';
    const existingAdmin = db.prepare('SELECT id FROM customers WHERE LOWER(email) = LOWER(?)').get(adminEmail) as any;
    if (existingAdmin) {
      adminId = existingAdmin.id;
      db.prepare("UPDATE customers SET email = ?, password_hash = ?, full_name = 'Umer (Administrator)', role = 'admin', updated_at = datetime('now') WHERE id = ?").run(adminEmail, adminHash, existingAdmin.id);
    } else {
      db.prepare(`
        INSERT INTO customers (id, email, password_hash, full_name, phone, role)
        VALUES (?, ?, ?, 'Umer (Administrator)', '03719150297', 'admin')
      `).run(adminId, adminEmail, adminHash);
    }

    let staffId = 'usr_emp_ali';
    const existingStaff = db.prepare('SELECT id FROM customers WHERE LOWER(email) = LOWER(?)').get(staffEmail) as any;
    if (existingStaff) {
      staffId = existingStaff.id;
      db.prepare("UPDATE customers SET email = ?, password_hash = ?, full_name = 'Ali (Staff)', role = 'staff', updated_at = datetime('now') WHERE id = ?").run(staffEmail, staffHash, existingStaff.id);
    } else {
      db.prepare(`
        INSERT INTO customers (id, email, password_hash, full_name, phone, role)
        VALUES (?, ?, ?, 'Ali (Staff)', '03719150297', 'staff')
      `).run(staffId, staffEmail, staffHash);
    }

    if (isSupabaseConfigured()) {
      try {
        await upsertStaffAccountInSupabase({
          id: adminId,
          email: adminEmail,
          password_hash: adminHash,
          full_name: 'Umer (Administrator)',
          phone: '03719150297',
          role: 'admin',
          legacyEmails: ['uatal.pk@gmail.com'],
        });
        await upsertStaffAccountInSupabase({
          id: staffId,
          email: staffEmail,
          password_hash: staffHash,
          full_name: 'Ali (Staff)',
          phone: '03719150297',
          role: 'staff',
          legacyEmails: ['ali@atal.com'],
        });
      } catch (sbErr) {
        console.warn('Supabase staff reset sync warning:', sbErr);
      }
    }

    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
      VALUES (?, ?, 'STAFF_PASSWORDS_RESET_TO_DEFAULT', 'SYSTEM', 'STAFF', ?)
    `).run(`aud_${Date.now()}`, (req as any).user.id, JSON.stringify({
      admin: adminEmail,
      staff: staffEmail,
      timestamp: new Date().toISOString()
    }));

    bumpSyncState(['staff']);
    res.json({
      success: true,
      message: 'Default passwords restored: Admin (uatal.pk@atal.pak -> Umer@9157) & Staff (ali@atal.pak -> Ali@297).'
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 8. BACKUP EXPORT & IMPORT (Section 16)
// -------------------------------------------------------------

router.get('/admin/backup/export', requireAdmin, (req, res) => {
  try {
    const backup = {
      version: '1.0.0',
      exported_at: new Date().toISOString(),
      store_name: 'ATAL STORE',
      settings: (db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]).filter(r => !r.key.startsWith('_')),
      categories: db.prepare('SELECT * FROM categories').all(),
      subcategories: db.prepare('SELECT * FROM subcategories').all(),
      products: db.prepare('SELECT * FROM products').all(),
      product_variants: db.prepare('SELECT * FROM product_variants').all(),
      banners: db.prepare('SELECT * FROM banners').all(),
      homepage_sections: db.prepare('SELECT * FROM homepage_sections').all(),
      launch_soon: db.prepare('SELECT * FROM launch_soon').all(),
      coupons: db.prepare('SELECT * FROM coupons').all(),
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=atal-store-backup-${Date.now()}.json`);
    res.json(backup);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/backup/import', requireAdmin, (req, res) => {
  try {
    const { backupData, dryRun = false } = req.body;
    if (!backupData || typeof backupData !== 'object') {
      return res.status(400).json({ error: 'Invalid backup file: Not a valid JSON document' });
    }

    if (!backupData.version) {
      return res.status(400).json({ error: 'Invalid backup: Missing version declaration.' });
    }

    const preview = {
      categories: Array.isArray(backupData.categories) ? backupData.categories.length : 0,
      subcategories: Array.isArray(backupData.subcategories) ? backupData.subcategories.length : 0,
      products: Array.isArray(backupData.products) ? backupData.products.length : 0,
      product_variants: Array.isArray(backupData.product_variants) ? backupData.product_variants.length : 0,
      banners: Array.isArray(backupData.banners) ? backupData.banners.length : 0,
      settings: Array.isArray(backupData.settings) ? backupData.settings.length : 0,
    };

    if (dryRun) {
      return res.json({
        success: true,
        dryRun: true,
        preview,
        message: 'Backup validation passed. Ready to restore.'
      });
    }

    // Transactional restore
    const restoreTx = db.transaction(() => {
      if (Array.isArray(backupData.settings)) {
        const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
        for (const s of backupData.settings) {
          if (s.key && s.value !== undefined) stmt.run(s.key, String(s.value));
        }
      }

      if (Array.isArray(backupData.categories)) {
        const stmt = db.prepare(`
          INSERT OR REPLACE INTO categories (id, name, slug, icon, image, description, display_order)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        for (const c of backupData.categories) {
          stmt.run(c.id, c.name, c.slug, c.icon, c.image, c.description || '', c.display_order || 0);
        }
      }

      if (Array.isArray(backupData.products)) {
        const stmt = db.prepare(`
          INSERT OR REPLACE INTO products (
            id, name, slug, sku, brand, category_id, subcategory_id, short_description, description, images,
            purchase_price, original_price, sale_price, currency, available_stock, low_stock_threshold,
            new_launch, spotlight, festive_deal, festive_deal_order, spotlight_order, new_launch_order
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, 'PKR', ?, ?,
            ?, ?, ?, ?, ?, ?
          )
        `);
        for (const p of backupData.products) {
          stmt.run(
            p.id, p.name, p.slug, p.sku, p.brand, p.category_id, p.subcategory_id || null,
            p.short_description || '', p.description || '', typeof p.images === 'string' ? p.images : JSON.stringify(p.images || []),
            p.purchase_price || 0, p.original_price || p.sale_price, p.sale_price, p.available_stock || 10, p.low_stock_threshold || 5,
            p.new_launch ? 1 : 0, p.spotlight ? 1 : 0, p.festive_deal ? 1 : 0,
            p.festive_deal_order || 0, p.spotlight_order || 0, p.new_launch_order || 0
          );
        }
      }

      if (Array.isArray(backupData.banners)) {
        const stmt = db.prepare(`
          INSERT OR REPLACE INTO banners (id, title, subtitle, image_url, cta_text, cta_url, display_order, is_active)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const b of backupData.banners) {
          stmt.run(b.id, b.title, b.subtitle || '', b.image_url, b.cta_text || 'Shop Now', b.cta_url || '/', b.display_order || 0, b.is_active ? 1 : 0);
        }
      }

      db.prepare(`
        INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
        VALUES (?, ?, 'BACKUP_RESTORED', 'SYSTEM', 'DATABASE', ?)
      `).run(`aud_${Date.now()}`, (req as any).user.id, JSON.stringify(preview));
    });

    restoreTx();

    bumpSyncState([
      'products',
      'categories',
      'orders',
      'banners',
      'homepage',
      'launch_soon',
      'coupons',
      'settings',
      'staff',
      'notifications',
    ]);

    res.json({
      success: true,
      message: 'Backup imported and records restored safely without corruption.',
      recordsRestored: preview
    });
  } catch (err: any) {
    res.status(400).json({ error: `Import failed: ${err.message}` });
  }
});

export default router;
