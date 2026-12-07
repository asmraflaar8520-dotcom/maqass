// =============================================================================
// Maqass (مِقَصْ) — Centralized Data Access Layer (api.js)
// Production Hardened Edition: Strict RLS Auth, Timezone Safe, Walk-in Buffer Check
// & Automatic Zero-Setup Offline Demo Fallback for GitHub Pages
// =============================================================================

import { CONFIG } from './config.js';
import { getDb } from './db.js';
import { 
  timeToMinutes, 
  minutesToTime, 
  formatTime12H,
  getEgyptLocalDate, 
  getEgyptLocalTimeMinutes,
  getWorkingDaySchedule,
  getWorkingWindowMinutes,
  isMinuteInWorkingWindow,
  validateWorkingHours
} from './utils.js';

/**
 * Custom Error Class for Domain Errors with Arabic Messaging
 */
export class BookingError extends Error {
  constructor(message, code = 'BOOKING_ERROR') {
    super(message);
    this.name = 'BookingError';
    this.code = code;
  }
}

/**
 * Translates PostgreSQL/Supabase errors into reassuring, polite Arabic messages
 * Never bubbles raw error codes (e.g., 23P01, check_violation, 42501) to users.
 * @param {Error|Object|string} err
 * @returns {string}
 */
export function translateDatabaseError(err) {
  if (!err) return 'حدث خطأ غير متوقع، يرجى المحاولة مرة أخرى.';
  const message = typeof err === 'string' ? err : (err.message || err.details || err.hint || '');
  const code = (err.code || '').toString();

  // Exclusion constraint / overlapping booking (23P01)
  if (code === '23P01' || message.includes('no_overlapping_appointments') || message.includes('conflicting key value') || message.includes('exclusion')) {
    return 'عذراً، هذا الموعد تم حجزه للتو مع الحلاق المختار! يرجى اختيار موعد آخر.';
  }

  // Check constraint violations (23514)
  if (code === '23514' || message.includes('check_appointment_date_valid') || message.includes('appointment_date >= CURRENT_DATE')) {
    return 'لا يمكن حجز موعد في تاريخ ماضٍ. يرجى اختيار تاريخ اليوم أو يوم قادم.';
  }

  // Blacklist / unique constraint (23505)
  if (code === '23505' || message.includes('idx_blacklist_unique_salon_phone') || message.includes('unique constraint')) {
    return 'هذا العميل مسجل بالفعل في قائمة الحظر الخاصة بالصالون.';
  }

  // Row Level Security (RLS) violation (42501)
  if (code === '42501' || message.includes('row-level security') || message.includes('permission denied')) {
    return 'ليس لديك الصلاحية لتنفيذ هذا الإجراء.';
  }

  // Foreign key violation
  if (code === '23503') {
    return 'البيانات المرتبطة غير متوفرة أو تم تعديلها.';
  }

  // Suspension trigger & message
  if (message.includes('لا يمكن تعديل حالة تعليق الصالون')) {
    return 'لا يمكن تعديل حالة تعليق الصالون إلا من خلال الإدارة العليا.';
  }
  if (message.includes('متوقف') || message.includes('إدارة المنصة')) {
    return 'عذراً، هذا الصالون متوقف ومغلق حالياً بقرار من إدارة المنصة 🔒';
  }

  // Network / Connection
  if (message.toLowerCase().includes('failed to fetch') || message.toLowerCase().includes('networkerror')) {
    return 'تعذر الاتصال بالخادم، يرجى التحقق من اتصالك بالإنترنت.';
  }

  // If already clean Arabic without database jargon, preserve it
  if (/[\u0600-\u06FF]/.test(message) && !message.includes('PostgrestError') && !message.includes('column') && !message.includes('relation') && !message.includes('table')) {
    return message;
  }

  return 'حدث خطأ أثناء معالجة الطلب، يرجى المحاولة مرة أخرى لاحقاً.';
}

/**
 * Determines if application should run in Demo Mode (when Supabase is not configured yet)
 */
export function isDemoMode() {
  const isDefaultUrl = !CONFIG.SUPABASE_URL || CONFIG.SUPABASE_URL.includes('YOUR_PROJECT_ID');
  const isDefaultKey = !CONFIG.SUPABASE_ANON_KEY || CONFIG.SUPABASE_ANON_KEY.includes('YOUR_SUPABASE_ANON_KEY');

  // A real project is configured, so demo data must never stand in for it.
  // A "preview" flag left in this browser from before the project was set up
  // would otherwise render the demo salon for any URL, and would let the
  // dashboard login accept any credentials. Clear it and refuse demo mode.
  if (!isDefaultUrl && !isDefaultKey) {
    if (localStorage.getItem('MAQASS_DEMO_MODE') === 'true') {
      localStorage.removeItem('MAQASS_DEMO_MODE');
    }
    return false;
  }

  return true;
}

// =============================================================================
// MOCK DATA STORE (For instant GitHub Pages preview without database setup)
// =============================================================================
const DEMO_STORE_KEY = 'maqass_demo_store_v1';

function getDemoStore() {
  let store = null;
  try {
    store = JSON.parse(localStorage.getItem(DEMO_STORE_KEY) || 'null');
  } catch {
    store = null;
  }

  if (!store) {
    const today = getEgyptLocalDate();
    store = {
      salon_settings: {
        id: 1,
        salon_name: 'صالون مِقَصْ للحلاقة',
        phone: '01012345678',
        working_hours: {
          "0": { "day_ar": "الأحد",     "open": "11:00", "close": "23:00", "is_off": false },
          "1": { "day_ar": "الإثنين",   "open": "11:00", "close": "23:00", "is_off": false },
          "2": { "day_ar": "الثلاثاء",  "open": "11:00", "close": "23:00", "is_off": false },
          "3": { "day_ar": "الأربعاء",  "open": "11:00", "close": "23:00", "is_off": false },
          "4": { "day_ar": "الخميس",   "open": "11:00", "close": "23:59", "is_off": false },
          "5": { "day_ar": "الجمعة",    "open": "13:30", "close": "23:59", "is_off": false },
          "6": { "day_ar": "السبت",    "open": "11:00", "close": "23:00", "is_off": false }
        },
        is_paused: false,
        total_views: 128
      },
      services: [
        { id: 'srv-1', name: 'قص شعر كلاسيكي / مودرن', price: 70, duration_minutes: 30, is_active: true },
        { id: 'srv-2', name: 'تحديد وتهذيب اللحية', price: 40, duration_minutes: 20, is_active: true },
        { id: 'srv-3', name: 'سشوار وتصفيف', price: 30, duration_minutes: 15, is_active: true },
        { id: 'srv-4', name: 'ماسك وصنفرة بشرة بالبخار', price: 60, duration_minutes: 25, is_active: true },
        { id: 'srv-5', name: 'باكيدج كامل (شعر + دقن + ماسك)', price: 150, duration_minutes: 60, is_active: true }
      ],
      appointments: [
        {
          id: 'app-demo-1',
          service_id: 'srv-1',
          client_name: 'كريم محمود',
          client_phone: '01011112222',
          appointment_date: today,
          start_time: '12:00:00',
          end_time: '12:30:00',
          status: 'completed',
          booking_type: 'online',
          services: { id: 'srv-1', name: 'قص شعر كلاسيكي / مودرن', duration_minutes: 30, price: 70 }
        },
        {
          id: 'app-demo-2',
          service_id: 'srv-2',
          client_name: 'طارق حسام',
          client_phone: '01122223333',
          appointment_date: today,
          start_time: '13:00:00',
          end_time: '13:20:00',
          status: 'in_progress',
          booking_type: 'online',
          services: { id: 'srv-2', name: 'تحديد وتهذيب اللحية', duration_minutes: 20, price: 40 }
        },
        {
          id: 'app-demo-3',
          service_id: 'srv-5',
          client_name: 'أحمد فؤاد',
          client_phone: '01233334444',
          appointment_date: today,
          start_time: '15:00:00',
          end_time: '16:00:00',
          status: 'pending',
          booking_type: 'online',
          services: { id: 'srv-5', name: 'باكيدج كامل (شعر + دقن + ماسك)', duration_minutes: 60, price: 150 }
        }
      ],
      blacklist: [
        { id: 'bl-1', client_phone: '01099998888', no_show_count: 2, is_blocked: true }
      ]
    };
    saveDemoStore(store);
  }
  return store;
}

function saveDemoStore(store) {
  try {
    localStorage.setItem(DEMO_STORE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota
  }
}

// =============================================================================
// 1. PUBLIC CLIENT APIS
// =============================================================================

/**
 * Fetches salon details and settings by slug, ID, or current logged-in owner
 * @param {string} [identifier] - Salon slug or UUID
 * @returns {Promise<Object>}
 */
export async function getSalonSettings(identifier = null) {
  if (isDemoMode()) {
    return getDemoStore().salon_settings;
  }

  // In multi-tenant architecture, if no specific salon is requested, return null
  // (prevents clients from accidentally booking with a random stranger's salon)
  if (!identifier) {
    return null;
  }

  // A link can arrive mangled: a quote, a comma, a stray <, or nothing but
  // spaces. None of that can be a salon, so it is answered here as "wrong link"
  // and never sent to the database. Sent as-is, the quote used to die at the
  // edge with HTTP 403 and the page told the customer to check their internet
  // (REVIEW.md — D1). Slugs are matched case-insensitively (?s=MAIN finds main).
  const rawIdentifier = String(identifier).trim();
  if (!rawIdentifier) {
    return null;
  }

  const normalized = rawIdentifier.toLowerCase();
  const looksLikeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(normalized);
  const looksLikeSlug = /^[a-z0-9][a-z0-9_-]{0,62}$/.test(normalized);

  if (!looksLikeUuid && !looksLikeSlug) {
    return null;
  }

  try {
    let q = getDb().from('salons').select('*');

    if (looksLikeUuid) {
      q = q.eq('id', normalized);
    } else {
      q = q.eq('slug', normalized);
    }

    const { data, error } = await q.maybeSingle();

    // "This link is wrong" and "the database did not answer" are two different
    // facts, and the page has to show them differently: null for the first,
    // a thrown BookingError for the second (REVIEW.md — D1).
    if (error) throw error;

    return data || null;
  } catch (err) {
    console.warn('getSalonSettings error:', err);
    throw new BookingError(translateDatabaseError(err), err?.code);
  }
}

export const getSalon = getSalonSettings;

/**
 * Fetches all barbers (active & inactive) for salon management in dashboard
 * @param {string} [salonId]
 * @returns {Promise<Array<Object>>}
 */
export async function getAllBarbers(salonId = null) {
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);
  if (isDemoMode()) {
    return getDemoStore().barbers || [
      { id: 'demo-barber-1', name: 'الأسطى أحمد', is_active: true },
      { id: 'demo-barber-2', name: 'الأسطى محمود', is_active: true }
    ];
  }

  try {
    let q = getDb()
      .from('barbers')
      .select('id, salon_id, name, is_active, created_at');

    if (targetSalonId) {
      q = q.eq('salon_id', targetSalonId);
    }

    const { data, error } = await q.order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  } catch (err) {
    console.warn('getAllBarbers warning:', err);
    return [];
  }
}

/**
 * Fetches active barbers / chairs for a salon
 * @param {string} [salonId]
 * @returns {Promise<Array<Object>>}
 */
export async function getBarbers(salonId = null) {
  if (isDemoMode()) {
    return [
      { id: 'demo-barber-1', name: 'الأسطى أحمد', is_active: true },
      { id: 'demo-barber-2', name: 'الأسطى محمود', is_active: true }
    ];
  }

  try {
    let q = getDb()
      .from('barbers')
      .select('id, salon_id, name, is_active, created_at')
      .eq('is_active', true);

    if (salonId) {
      q = q.eq('salon_id', salonId);
    }

    const { data, error } = await q.order('created_at', { ascending: true });

    if (!error && data) {
      return data;
    }

    return [];
  } catch (err) {
    console.warn('getBarbers warning:', err);
    return [];
  }
}

/**
 * Fetches active services catalog for client booking
 * @param {string} [salonId]
 * @returns {Promise<Array<Object>>}
 */
export async function getActiveServices(salonId = null) {
  if (isDemoMode()) {
    return getDemoStore().services.filter(s => s.is_active);
  }

  try {
    let q = getDb()
      .from('services')
      .select('id, salon_id, name, price, duration_minutes, is_active')
      .eq('is_active', true);

    if (salonId) {
      q = q.eq('salon_id', salonId);
    }

    const { data, error } = await q.order('duration_minutes', { ascending: true });

    if (error) {
      console.error('Error fetching active services:', error);
      throw new BookingError('فشل في جلب قائمة الخدمات المتاحة.', error.code);
    }

    return data || [];
  } catch (err) {
    if (err instanceof BookingError) throw err;
    console.warn('getActiveServices warning:', err);
    return [];
  }
}

/**
 * Fetches booked slots for a specific date (omits cancelled/no-show)
 * @param {string} date - "YYYY-MM-DD"
 * @param {string} [salonId]
 * @param {string} [barberId]
/**
 * Fetches only occupied time intervals for the booking wizard via privacy-preserving RPC
 * Client names and phone numbers are NEVER retrieved by public visitors
 * @param {string} date - "YYYY-MM-DD"
 * @param {string} [salonId] - Salon UUID
 * @param {string} [barberId] - Specific barber UUID
 * @returns {Promise<Array<Object>>}
 */
export async function getBookedSlots(date, salonId = null, barberId = null) {
  if (!date) return [];

  if (isDemoMode()) {
    const store = getDemoStore();
    return store.appointments
      .filter(a => a.appointment_date === date && !['cancelled', 'no_show'].includes(a.status))
      .map(a => ({ 
        id: a.id, 
        barber_id: a.barber_id || 'demo-barber-1',
        start_time: a.start_time, 
        end_time: a.end_time, 
        status: a.status 
      }));
  }

  // A booking page without a salon id must not ask the database for "any salon":
  // that call used to return every salon's bookings (REVIEW.md — B2).
  if (!salonId) {
    throw new BookingError(
      'تعذر تحديد الصالون المطلوب. أعد تحميل صفحة الحجز من رابط الصالون الصحيح.',
      'SALON_REQUIRED'
    );
  }

  try {
    const { data, error } = await getDb().rpc('get_booked_slots', {
      p_salon_id: salonId,
      p_date: date
    });

    if (error) {
      console.error('Error fetching booked slots via RPC:', error);
      throw new BookingError('فشل في جلب المواعيد المحجوزة لهذا اليوم.', error.code);
    }

    let slots = data || [];
    if (barberId && barberId !== 'any') {
      slots = slots.filter(s => s.barber_id === barberId);
    }

    return slots;
  } catch (err) {
    if (err instanceof BookingError) throw err;
    // No demo rows on failure: an unreachable database must not look like a day
    // that already has other people's bookings in it (REVIEW.md — B1).
    throw new BookingError(translateDatabaseError(err), err?.code);
  }
}

/**
 * Checks if a phone number is blocked via privacy-preserving RPC
 * The full blacklist table is NEVER exposed to public visitors
 * @param {string} rawPhone
 * @param {string} [salonId]
 * @returns {Promise<{ isBlocked: boolean, client: Object|null }>}
 */
export async function checkBlacklist(rawPhone, salonId = null) {
  if (!rawPhone) return { isBlocked: false, client: null };

  const sanitized = rawPhone.replace(/\s+/g, '').replace(/^(\+20|0020)/, '0');

  if (isDemoMode()) {
    const store = getDemoStore();
    const item = store.blacklist.find(b => b.client_phone === sanitized);
    return { isBlocked: !!(item && item.is_blocked), client: item || null };
  }

  // Same rule as getBookedSlots: no salon id means no blacklist answer.
  // "Blocked at some salon" is not "blocked here" (REVIEW.md — S6).
  if (!salonId) {
    throw new BookingError(
      'تعذر التحقق من الحجز: الصالون غير محدد. أعد تحميل صفحة الحجز من رابط الصالون الصحيح.',
      'SALON_REQUIRED'
    );
  }

  try {
    const { data, error } = await getDb().rpc('is_client_blocked', {
      p_salon_id: salonId,
      p_phone: sanitized
    });

    if (error) {
      console.warn('Blacklist check warning:', error.message);
      return { isBlocked: false, client: null };
    }

    return { isBlocked: !!data, client: null };
  } catch (err) {
    console.error('Error in checkBlacklist:', err);
    return { isBlocked: false, client: null };
  }
}

/**
 * Inserts a new client online booking
 * Catches PostgreSQL 23P01 (Exclusion Violation / Race Condition)
 * @param {Object} payload
 * @returns {Promise<Object>}
 */
export async function createAppointment(payload) {
  const sanitizedPhone = payload.client_phone.replace(/\s+/g, '').replace(/^(\+20|0020)/, '0');
  const startTime = payload.start_time.length === 5 ? `${payload.start_time}:00` : payload.start_time;
  const endTime = payload.end_time.length === 5 ? `${payload.end_time}:00` : payload.end_time;

  if (isDemoMode()) {
    const store = getDemoStore();
    if (store.salon_settings?.is_suspended) {
      throw new BookingError(
        store.salon_settings.suspended_reason || 'عذراً، هذا الصالون متوقف ومغلق حالياً بقرار من إدارة المنصة 🔒',
        'SALON_SUSPENDED'
      );
    }
    const startMins = timeToMinutes(startTime);
    const endMins = timeToMinutes(endTime);

    const hasCollision = store.appointments.some(a => {
      if (a.appointment_date !== payload.appointment_date || ['cancelled', 'no_show'].includes(a.status)) {
        return false;
      }
      if (payload.barber_id && a.barber_id && a.barber_id !== payload.barber_id) {
        return false;
      }
      const bStart = timeToMinutes(a.start_time);
      const bEnd = timeToMinutes(a.end_time);
      return (startMins < bEnd && endMins > bStart);
    });

    if (hasCollision) {
      throw new BookingError(
        'عذراً، هذا الموعد تم حجزه للتو مع الحلاق المختار! يرجى اختيار موعد آخر.',
        'DOUBLE_BOOKING'
      );
    }

    const srv = store.services.find(s => s.id === payload.service_id) || { name: 'خدمة حلاقة', duration_minutes: 30, price: 70 };
    const newApp = {
      id: 'app-' + Date.now(),
      salon_id: payload.salon_id || 'demo-salon',
      barber_id: payload.barber_id || 'demo-barber-1',
      service_id: payload.service_id,
      client_name: payload.client_name.trim(),
      client_phone: sanitizedPhone,
      appointment_date: payload.appointment_date,
      start_time: startTime,
      end_time: endTime,
      status: 'pending',
      booking_type: payload.booking_type || 'online',
      created_at: new Date().toISOString(),
      services: srv,
      barbers: { name: payload.barber_name || 'الحلاق' }
    };

    store.appointments.push(newApp);
    saveDemoStore(store);
    return newApp;
  }

  // Multi-tenant Hard Kill-switch: Block booking if salon is suspended
  if (payload.salon_id) {
    try {
      const { data: salonCheck } = await getDb()
        .from('salons')
        .select('is_suspended, suspended_reason')
        .eq('id', payload.salon_id)
        .maybeSingle();

      if (salonCheck?.is_suspended) {
        throw new BookingError(
          salonCheck.suspended_reason 
            ? `عذراً، هذا الصالون متوقف حالياً: ${salonCheck.suspended_reason}` 
            : 'عذراً، هذا الصالون متوقف ومغلق حالياً بقرار من إدارة المنصة 🔒',
          'SALON_SUSPENDED'
        );
      }
    } catch (checkErr) {
      if (checkErr instanceof BookingError) throw checkErr;
    }
  }

  const generatedId = (typeof crypto !== 'undefined' && crypto.randomUUID) 
    ? crypto.randomUUID() 
    : '00000000-0000-4000-8000-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0');

  const insertData = {
    id: generatedId,
    salon_id: payload.salon_id || null,
    barber_id: (payload.barber_id && payload.barber_id !== 'any') ? payload.barber_id : null,
    service_id: payload.service_id,
    client_name: payload.client_name.trim(),
    client_phone: sanitizedPhone,
    appointment_date: payload.appointment_date,
    start_time: startTime,
    end_time: endTime,
    status: 'pending',
    booking_type: payload.booking_type || 'online'
  };

  // If barber was 'any' or unassigned, auto-resolve to first active chair to satisfy strict RLS
  if (!insertData.barber_id && insertData.salon_id) {
    try {
      const { data: bData } = await getDb()
        .from('barbers')
        .select('id')
        .eq('salon_id', insertData.salon_id)
        .eq('is_active', true)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      if (bData?.id) {
        insertData.barber_id = bData.id;
      }
    } catch (bErr) {
      console.warn('Could not auto-resolve barber_id:', bErr);
    }
  }

  try {
    // Perform minimal insert without .select() to preserve strict RLS zero-PII security
    const { error } = await getDb()
      .from('appointments')
      .insert(insertData);

    if (error) {
      if (
        error.code === 'P0001' || 
        error.message?.includes('متوقف') || 
        error.message?.includes('إدارة المنصة')
      ) {
        throw new BookingError('عذراً، هذا الصالون متوقف ومغلق حالياً بقرار من إدارة المنصة 🔒', 'SALON_SUSPENDED');
      }

      if (
        error.code === '23P01' || 
        error.message?.includes('no_double_booking') ||
        error.message?.includes('conflicting key value') ||
        error.message?.includes('exclusion')
      ) {
        throw new BookingError(
          'عذراً، هذا الموعد تم حجزه للتو مع الحلاق المختار! يرجى اختيار موعد أو حلاق آخر.',
          'DOUBLE_BOOKING'
        );
      }

      console.error('Database error creating appointment:', error);
      throw new BookingError(translateDatabaseError(error), error.code);
    }

    return {
      id: generatedId,
      ...insertData,
      services: {
        name: payload.service_name || 'خدمة حلاقة',
        duration_minutes: payload.duration_minutes || 30,
        price: payload.price || 0
      },
      barbers: {
        name: payload.barber_name || 'الكرسي الرئيسي'
      }
    };
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError(translateDatabaseError(err));
  }
}

// =============================================================================
// 2. BARBER AUTHENTICATION & ACCESS CONTROL (SECURE AUTH HARDENED)
// =============================================================================

const ADMIN_PASSCODE_KEY = 'maqass_admin_authenticated';

/**
 * Signs in the barber/owner securely via authenticated credentials
 * Attaches valid JWT token to supabase client so hardened RLS policies pass
 * @param {string} email
 * @param {string} password
 * @returns {Promise<boolean>}
 */
export async function signInBarber(email, password = '') {
  if (isDemoMode()) {
    sessionStorage.setItem(ADMIN_PASSCODE_KEY, 'true');
    return { success: true };
  }

  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanPassword = (password || '').trim();

  if (!cleanEmail || !cleanPassword) {
    throw new BookingError('يرجى إدخال البريد الإلكتروني وكلمة المرور.');
  }

  // Proactively authenticate via Supabase Auth
  try {
    const { data, error } = await getDb().auth.signInWithPassword({
      email: cleanEmail,
      password: cleanPassword
    });

    if (error) {
      if (error.message.includes('Invalid login credentials')) {
        throw new BookingError('البريد الإلكتروني أو كلمة المرور غير صحيحة.');
      }
      if (error.message.includes('Email not confirmed')) {
        throw new BookingError('يرجى تأكيد بريدك الإلكتروني من الرابط المرسل إلى صندوق الوارد.');
      }
      throw new BookingError('تعذر تسجيل الدخول: ' + error.message);
    }

    if (data?.session) {
      sessionStorage.setItem(ADMIN_PASSCODE_KEY, 'true');

      // Pre-load and cache user's salon in localStorage
      const user = data.user;
      if (user) {
        const { data: salon } = await getDb()
          .from('salons')
          .select('*')
          .eq('owner_id', user.id)
          .maybeSingle();

        if (salon) {
          localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID, salon.id);
          localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_SLUG, salon.slug);
        }
      }
      return { success: true };
    }
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError('تعذر تسجيل الدخول، يرجى المحاولة مرة أخرى.');
  }

  throw new BookingError('بيانات الدخول غير صحيحة، يرجى التأكد من صحة الحساب.');
}

/**
 * Sends a password reset email to the barber
 * @param {string} email
 * @returns {Promise<Object>}
 */
export async function resetBarberPassword(email) {
  if (isDemoMode()) {
    return { success: true, message: 'في الوضع التجريبي يمكنك تسجيل الدخول بكلمة المرور: 123456' };
  }

  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail) {
    throw new BookingError('يرجى إدخال البريد الإلكتروني لإرسال رابط الاستعادة.');
  }

  // Ensure redirect URL explicitly targets dashboard.html cleanly
  let targetOrigin = window.location.origin;
  let targetPath = window.location.pathname;
  if (targetPath.endsWith('index.html')) {
    targetPath = targetPath.replace(/index\.html$/, 'dashboard.html');
  } else if (!targetPath.endsWith('dashboard.html')) {
    targetPath = (targetPath.replace(/\/+$/, '') + '/dashboard.html').replace(/\/+/g, '/');
  }
  const redirectTarget = `${targetOrigin}${targetPath}`;

  const { error } = await getDb().auth.resetPasswordForEmail(cleanEmail, {
    redirectTo: redirectTarget
  });

  if (error) {
    if (error.message?.includes('rate limit') || error.message?.includes('over_email_send_rate_limit')) {
      throw new BookingError('تم إرسال عدة رسائل مؤخراً، يرجى مراجعة بريدك الآن (الرابط المرسل مسبقاً صالح للاستخدام) أو الانتظار بضع دقائق.');
    }
    throw new BookingError('تعذر إرسال رابط الاستعادة: ' + (error.message || 'خطأ غير متوقع'));
  }

  return { success: true };
}

/**
 * Updates user password during password recovery or settings change
 * @param {string} newPassword
 * @returns {Promise<Object>}
 */
export async function updateUserPassword(newPassword) {
  if (isDemoMode()) {
    return { success: true };
  }

  const cleanPassword = (newPassword || '').trim();
  if (!cleanPassword || cleanPassword.length < 6) {
    throw new BookingError('كلمة المرور يجب ألا تقل عن 6 أحرف أو أرقام.');
  }

  const { data, error } = await getDb().auth.updateUser({
    password: cleanPassword
  });

  if (error) {
    throw new BookingError('فشل تحديث كلمة المرور: ' + error.message);
  }

  sessionStorage.setItem(ADMIN_PASSCODE_KEY, 'true');

  if (data?.user) {
    const { data: salon } = await getDb()
      .from('salons')
      .select('*')
      .eq('owner_id', data.user.id)
      .maybeSingle();

    if (salon) {
      localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID, salon.id);
      localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_SLUG, salon.slug);
    }
  }

  return { success: true, user: data.user };
}

/**
 * Checks if the barber currently has a valid authenticated session
 * @returns {Promise<boolean>}
 */
export async function getBarberSession() {
  if (isDemoMode()) {
    return sessionStorage.getItem(ADMIN_PASSCODE_KEY) === 'true';
  }

  try {
    const { data } = await getDb().auth.getSession();
    if (data?.session) {
      sessionStorage.setItem(ADMIN_PASSCODE_KEY, 'true');
      return true;
    }
  } catch (err) {
    console.warn('Session check warning:', err);
  }

  sessionStorage.removeItem(ADMIN_PASSCODE_KEY);
  return false;
}

/**
 * Signs out the barber and clears session tokens
 */
export async function signOutBarber() {
  sessionStorage.removeItem(ADMIN_PASSCODE_KEY);
  localStorage.removeItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);
  localStorage.removeItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_SLUG);
  try {
    await getDb().auth.signOut();
  } catch {
    // Ignore sign out error
  }
}

/**
 * Registers a new barber account, provisions their unique salon, chairs, and starter services.
 * Features smart seamless auth: if account already exists with matching password, logs them in directly.
 * @param {Object} payload - { email, password, salonName, phone, barberType, barberNames }
 * @returns {Promise<Object>} Created salon and barbers list
 */
export async function signUpNewSalon({ email, password, salonName, phone, barberType = 'single', barberNames = '' }) {
  if (isDemoMode()) {
    sessionStorage.setItem(ADMIN_PASSCODE_KEY, 'true');
    return { salon: getDemoStore().salon_settings, barbers: getDemoStore().barbers, isNew: true };
  }

  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanPassword = (password || '').trim();
  const cleanName = (salonName || '').trim() || 'صالون الحلاقة';
  const cleanPhone = (phone || '').trim().replace(/\s+/g, '').replace(/^(\+20|0020)/, '0');

  if (!cleanEmail || !cleanPassword) {
    throw new BookingError('يرجى إدخال البريد الإلكتروني وكلمة المرور.');
  }
  if (cleanPassword.length < 6) {
    throw new BookingError('يجب أن تكون كلمة المرور 6 أحرف أو أرقام على الأقل.');
  }

  // 1. Attempt standard signUp in Supabase Auth
  let activeUser = null;
  let isExistingUser = false;

  const { data: authData, error: authErr } = await getDb().auth.signUp({
    email: cleanEmail,
    password: cleanPassword
  });

  if (authErr) {
    if (authErr.message.toLowerCase().includes('already registered')) {
      isExistingUser = true;
    } else {
      throw new BookingError('فشل إنشاء الحساب: ' + authErr.message);
    }
  } else if (authData?.user) {
    activeUser = authData.user;
    if (activeUser.identities && activeUser.identities.length === 0) {
      isExistingUser = true;
    }
  }

  // 3. Ensure an active session (call signInWithPassword if needed)
  if (!authData?.session) {
    const { data: signInData, error: signInErr } = await getDb().auth.signInWithPassword({
      email: cleanEmail,
      password: cleanPassword
    });

    if (signInErr) {
      if (isExistingUser) {
        // Smart frictionless error: clean, brief, with error code for UI auto-tab switch
        const err = new BookingError('هذا البريد مسجل مسبقاً، تفضل بتسجيل الدخول بكلمة المرور الخاصة به.');
        err.code = 'EMAIL_ALREADY_EXISTS';
        err.email = cleanEmail;
        throw err;
      }
      if (signInErr.message.includes('Invalid login credentials')) {
        throw new BookingError('البريد الإلكتروني أو كلمة المرور غير صحيحة.');
      }
      if (signInErr.message.includes('Email not confirmed')) {
        throw new BookingError('يرجى تأكيد بريدك الإلكتروني من الرابط المرسل إلى صندوق الوارد.');
      }
      throw new BookingError(signInErr.message);
    }

    if (signInData?.user) {
      activeUser = signInData.user;
    }
  }

  if (!activeUser) {
    throw new BookingError('تعذر إتمام تسجيل الحساب، يرجى المحاولة مرة أخرى.');
  }

  sessionStorage.setItem(ADMIN_PASSCODE_KEY, 'true');

  // 4. Check if this user already has an existing registered salon
  const { data: existingSalon } = await getDb()
    .from('salons')
    .select('*')
    .eq('owner_id', activeUser.id)
    .maybeSingle();

  if (existingSalon) {
    localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID, existingSalon.id);
    localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_SLUG, existingSalon.slug);
    const existingBarbers = await getBarbers(existingSalon.id);
    return { 
      salon: existingSalon, 
      barbers: existingBarbers,
      isExistingLogin: true 
    };
  }

  // 5. Generate unique random slug & create Salon record
  const randomSuffix = Math.random().toString(36).substring(2, 8);
  const slug = 'salon-' + randomSuffix;

  const { data: salon, error: salonErr } = await getDb()
    .from('salons')
    .insert({
      owner_id: activeUser.id,
      slug: slug,
      salon_name: cleanName,
      phone: cleanPhone || '01000000000',
      is_paused: false,
      total_views: 0
    })
    .select()
    .single();

  if (salonErr) {
    console.error('Error creating salon record:', salonErr);
    throw new BookingError('تم إنشاء الحساب ولكن تعذر تجهيز الصالون: ' + salonErr.message);
  }

  // 6. Create Barbers / Chairs
  let barbersToInsert = [];
  if (barberType === 'multi' && barberNames.trim()) {
    const names = barberNames.split(/[,،\n]/).map(n => n.trim()).filter(Boolean);
    if (names.length > 0) {
      barbersToInsert = names.map(name => ({
        salon_id: salon.id,
        name: name,
        is_active: true
      }));
    }
  }
  if (barbersToInsert.length === 0) {
    barbersToInsert = [{
      salon_id: salon.id,
      name: cleanName,
      is_active: true
    }];
  }

  const { data: createdBarbers, error: barberErr } = await getDb()
    .from('barbers')
    .insert(barbersToInsert)
    .select();

  if (barberErr) {
    console.warn('Barber creation warning:', barberErr);
  }

  // 7. Create default initial services for this salon
  const defaultServices = [
    { salon_id: salon.id, name: 'قص شعر كلاسيكي / مودرن', price: 70, duration_minutes: 30, is_active: true },
    { salon_id: salon.id, name: 'تحديد وتهذيب اللحية', price: 40, duration_minutes: 20, is_active: true },
    { salon_id: salon.id, name: 'سشوار وتصفيف', price: 30, duration_minutes: 15, is_active: true },
    { salon_id: salon.id, name: 'ماسك وصنفرة بشرة بالبخار', price: 60, duration_minutes: 25, is_active: true },
    { salon_id: salon.id, name: 'باكيدج كامل (شعر + دقن + ماسك)', price: 150, duration_minutes: 60, is_active: true }
  ];

  await getDb().from('services').insert(defaultServices);

  // 8. Store active salon in localStorage
  localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID, salon.id);
  localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_SLUG, salon.slug);

  return { salon, barbers: createdBarbers || [], isNew: true };
}

/**
 * Fetches the salon owned by the currently logged-in barber
 * @returns {Promise<Object>}
 */
export async function getSalonForCurrentBarber() {
  if (isDemoMode()) {
    return getDemoStore().salon_settings;
  }

  try {
    const { data: sessionData } = await getDb().auth.getSession();
    const currentUserId = sessionData?.session?.user?.id;

    if (currentUserId) {
      const { data, error } = await getDb()
        .from('salons')
        .select('*')
        .eq('owner_id', currentUserId)
        .maybeSingle();

      if (!error && data) {
        localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID, data.id);
        localStorage.setItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_SLUG, data.slug);
        return data;
      }
    }

    // Fallback: check localStorage cached ID
    const cachedId = localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);
    if (cachedId) {
      const { data } = await getDb().from('salons').select('*').eq('id', cachedId).maybeSingle();
      if (data) return data;
    }

    return null;
  } catch (err) {
    console.warn('getSalonForCurrentBarber fallback:', err);
    return null;
  }
}

/**
 * Manages (creates or updates) a barber chair
 */
export async function manageBarber({ id = null, salonId = null, name, isActive = true }) {
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);
  try {
    if (id) {
      const { data, error } = await getDb()
        .from('barbers')
        .update({ name: name.trim(), is_active: isActive })
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      return data;
    } else {
      const { data, error } = await getDb()
        .from('barbers')
        .insert({ salon_id: targetSalonId, name: name.trim(), is_active: isActive })
        .select()
        .single();
      if (error) throw error;
      return data;
    }
  } catch (err) {
    throw new BookingError('فشل في حفظ بيانات الحلاق: ' + err.message);
  }
}

/**
 * Deletes a barber chair
 */
export async function deleteBarber(barberId) {
  try {
    const { error } = await getDb()
      .from('barbers')
      .delete()
      .eq('id', barberId);
    if (error) throw error;
    return true;
  } catch (err) {
    throw new BookingError('فشل في حذف الحلاق: ' + err.message);
  }
}

/**
 * Increments visitor counter for a salon
 */
export async function incrementSalonViews(salonId = null) {
  if (isDemoMode()) return null;
  const sessionKey = (CONFIG.STORAGE_KEYS.VIEW_RECORDED || 'maqass_view') + '_' + (salonId || 'main');
  if (sessionStorage.getItem(sessionKey)) return null;

  try {
    if (salonId) {
      const { data, error } = await getDb().rpc('increment_salon_views', { p_salon_id: salonId });
      if (!error && data !== null) {
        sessionStorage.setItem(sessionKey, 'true');
        return data;
      }
    }
    const { data, error } = await getDb().rpc('increment_views');
    if (!error && data !== null) {
      sessionStorage.setItem(sessionKey, 'true');
      return data;
    }
  } catch (err) {
    console.warn('increment views warning:', err);
  }
  return null;
}

// =============================================================================
// 3. BARBER DASHBOARD MANAGEMENT APIS
// =============================================================================

/**
 * 1-Tap Toggle for Salon Operational Break Status (is_paused)
 * @param {boolean} isPaused
 * @param {string} [salonId]
 * @returns {Promise<boolean>}
 */
export async function toggleSalonPause(isPaused, salonId = null) {
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);

  if (isDemoMode()) {
    const store = getDemoStore();
    if (store.salon_settings?.is_suspended) {
      throw new BookingError('لا يمكن تغيير حالة الصالون: الحساب معلق ومقفل من إدارة المنصة 🔒');
    }
    store.salon_settings.is_paused = isPaused;
    saveDemoStore(store);
    return isPaused;
  }

  try {
    if (targetSalonId) {
      const { data: salon } = await getDb()
        .from('salons')
        .select('is_suspended')
        .eq('id', targetSalonId)
        .maybeSingle();

      if (salon?.is_suspended) {
        throw new BookingError('لا يمكن تغيير حالة الصالون: الحساب معلق ومقفل من إدارة المنصة 🔒');
      }

      const { error } = await getDb()
        .from('salons')
        .update({ is_paused: isPaused, updated_at: new Date().toISOString() })
        .eq('id', targetSalonId);

      if (error) throw error;
      return isPaused;
    }

    // Fallback: legacy salon_settings table
    const { error } = await getDb()
      .from('salon_settings')
      .update({ is_paused: isPaused, updated_at: new Date().toISOString() })
      .eq('id', 1);

    if (error) throw error;
    return isPaused;
  } catch (err) {
    console.error('Error toggling salon pause:', err);
    throw new BookingError('فشل في تغيير حالة عمل الصالون.');
  }
}

/**
 * Fetches all appointments for specified Egypt local date ordered by start_time
 * @param {string} date - "YYYY-MM-DD"
 * @param {string} [salonId]
 * @param {string} [barberId]
 * @returns {Promise<Array<Object>>}
 */
export async function getTodayAppointments(date, salonId = null, barberId = null) {
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);

  if (isDemoMode()) {
    const store = getDemoStore();
    return store.appointments
      .filter(a => a.appointment_date === date)
      .sort((a, b) => timeToMinutes(a.start_time) - timeToMinutes(b.start_time));
  }

  try {
    let q = getDb()
      .from('appointments')
      .select(`
        id,
        salon_id,
        barber_id,
        service_id,
        client_name,
        client_phone,
        appointment_date,
        start_time,
        end_time,
        status,
        booking_type,
        created_at,
        services (
          id,
          name,
          duration_minutes,
          price
        ),
        barbers (
          id,
          name
        )
      `)
      .eq('appointment_date', date);

    if (targetSalonId) {
      q = q.eq('salon_id', targetSalonId);
    }
    if (barberId && barberId !== 'all') {
      q = q.eq('barber_id', barberId);
    }

    const { data, error } = await q.order('start_time', { ascending: true });

    if (error) {
      console.error('Error fetching today appointments:', error);
      throw new BookingError('فشل في جلب جدول مواعيد اليوم.');
    }

    return data || [];
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError(translateDatabaseError(err), err?.code);
  }
}


/**
 * 1-Tap Update Appointment Status
 * Automatically increments no-show count and blocks phone on >= 2 no-shows
 * @param {string} id
 * @param {'in_progress'|'completed'|'no_show'|'cancelled'} status
 * @param {string} clientPhone
 * @returns {Promise<Object>}
 */
export async function updateAppointmentStatus(id, status, clientPhone = '', salonId = null) {
  if (isDemoMode()) {
    const store = getDemoStore();
    const app = store.appointments.find(a => a.id === id);
    if (app) {
      app.status = status;
      if (status === 'no_show' && clientPhone && clientPhone !== '01000000000') {
        const sanitized = clientPhone.replace(/\s+/g, '').replace(/^(\+20|0020)/, '0');
        const existing = store.blacklist.find(b => b.client_phone === sanitized);
        if (existing) {
          existing.no_show_count = (existing.no_show_count || 1) + 1;
          existing.is_blocked = existing.no_show_count >= 2;
        } else {
          store.blacklist.push({
            id: 'bl-' + Date.now(),
            salon_id: salonId || 'demo-salon',
            client_phone: sanitized,
            no_show_count: 1,
            is_blocked: false
          });
        }
      }
      saveDemoStore(store);
      return app;
    }
    throw new BookingError('الموعد غير موجود.');
  }

  try {
    const { data, error } = await getDb()
      .from('appointments')
      .update({ status })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    const targetSalonId = salonId || data?.salon_id;
    if (status === 'no_show' && clientPhone && clientPhone !== '01000000000' && targetSalonId) {
      await handleNoShowBlacklist(clientPhone, targetSalonId);
    }

    return data;
  } catch (err) {
    console.error('Error updating appointment status:', err);
    throw new BookingError('فشل في تحديث حالة الموعد. تأكد من تسجيل دخول الحلاق بصلاحيات كاملة.');
  }
}

/**
 * Auto-blacklisting handler (Strict Multi-Tenant Isolation)
 * @param {string} rawPhone
 * @param {string} salonId
 */
async function handleNoShowBlacklist(rawPhone, salonId) {
  if (!rawPhone || !salonId) return;
  const sanitized = rawPhone.replace(/\s+/g, '').replace(/^(\+20|0020)/, '0');

  try {
    const { data: existing } = await getDb()
      .from('blacklist')
      .select('id, no_show_count, is_blocked')
      .eq('salon_id', salonId)
      .eq('client_phone', sanitized)
      .maybeSingle();

    if (existing) {
      const newCount = (existing.no_show_count || 1) + 1;
      const shouldBlock = newCount >= 2;

      await getDb()
        .from('blacklist')
        .update({
          no_show_count: newCount,
          is_blocked: shouldBlock,
          updated_at: new Date().toISOString()
        })
        .eq('id', existing.id);
    } else {
      await getDb()
        .from('blacklist')
        .insert({
          salon_id: salonId,
          client_phone: sanitized,
          no_show_count: 1,
          is_blocked: false
        });
    }
  } catch (err) {
    console.warn('Auto-blacklist warning:', err);
  }
}

/**
 * 1-TAP WALK-IN APPOINTMENT CREATOR WITH TIME BUFFER CHECK
 * @param {string} serviceId
 * @param {boolean} [force=false]
 * @param {string} [salonId=null]
 * @param {string} [barberId=null]
 * @returns {Promise<Object>} Created appointment OR buffer warning object
 */
export async function addWalkInAppointment(serviceId, force = false, salonId = null, barberId = null) {
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);
  let salonRow = null;

  // Hard Killswitch: verify salon is not suspended
  if (isDemoMode()) {
    const store = getDemoStore();
    if (store.salon_settings?.is_suspended) {
      throw new BookingError(
        store.salon_settings.suspended_reason || 'لا يمكن تسجيل زبائن: تم تعليق وقفل حساب هذا الصالون من قِبل إدارة المنصة 🔒',
        'SALON_SUSPENDED'
      );
    }
  } else if (targetSalonId) {
    const { data: salonCheck } = await getDb()
      .from('salons')
      .select('is_suspended, suspended_reason, working_hours')
      .eq('id', targetSalonId)
      .maybeSingle();

    salonRow = salonCheck || null;

    if (salonCheck?.is_suspended) {
      throw new BookingError(
        salonCheck.suspended_reason
          ? `لا يمكن تسجيل زبائن: تم تعليق حساب هذا الصالون (${salonCheck.suspended_reason})`
          : 'لا يمكن تسجيل زبائن: تم تعليق وقفل حساب هذا الصالون من قِبل إدارة المنصة 🔒',
        'SALON_SUSPENDED'
      );
    }
  }

  const todayEgypt = getEgyptLocalDate();
  const currentMins = getEgyptLocalTimeMinutes();
  let slotStart = Math.ceil(currentMins / 5) * 5;

  // A walk-in only exists while the salon is open. Without this the chair was
  // locked at any hour of the day: before opening, after closing, and on a day
  // the salon is off, and the queue then showed "on the chair now" at 00:10
  // for a salon that opens at 11:00.
  const daySchedule = salonRow ? getWorkingDaySchedule(salonRow.working_hours, todayEgypt) : null;

  // The same rule generateSlots uses: an overnight close (20:00-02:00) is
  // 1200-1560, so 00:30 counts as inside the shift instead of before opening,
  // and the slot limit is 02:00 rather than minute 120.
  const dayWindow = daySchedule ? getWorkingWindowMinutes(daySchedule) : null;
  const closedMessage = daySchedule
    ? `الصالون مقفول دلوقتي، مواعيد العمل اليوم من ${formatTime12H(daySchedule.open)} لـ ${formatTime12H(daySchedule.close)}.`
    : '';

  if (daySchedule) {
    if (daySchedule.is_off) {
      throw new BookingError(
        `الصالون في عطلة اليوم (${daySchedule.day_ar})، مفيش زبائن مباشرين.`,
        'SALON_CLOSED'
      );
    }

    // Off, malformed hours and open == close all come back as null: a day with
    // no hours is closed, not a day that never closes.
    if (!dayWindow || !isMinuteInWorkingWindow(dayWindow, currentMins)) {
      throw new BookingError(closedMessage, 'SALON_CLOSED');
    }

    // After midnight, "now" belongs to the window that opened the day before.
    if (slotStart < dayWindow.open) slotStart += 1440;
  }

  let service = null;
  if (isDemoMode()) {
    service = getDemoStore().services.find(s => s.id === serviceId);
  } else {
    try {
      const { data: sData, error: serviceError } = await getDb()
        .from('services')
        .select('id, name, duration_minutes, price')
        .eq('id', serviceId)
        .single();

      if (serviceError) {
        if (serviceError.code === 'PGRST116') {
          throw new BookingError('الخدمة المطلوبة غير موجودة', 'SERVICE_NOT_FOUND');
        }
        throw serviceError;
      }

      service = sData;
    } catch (err) {
      if (err instanceof BookingError) throw err;
      // No demo service on failure: a walk-in must not be recorded against a
      // service that was never actually read (REVIEW.md — B1).
      throw new BookingError(translateDatabaseError(err), err?.code);
    }
  }

  if (!service) throw new Error('الخدمة المطلوبة غير موجودة');
  const duration = service.duration_minutes || 30;

  // Fetch booked slots for today
  const booked = await getBookedSlots(todayEgypt, targetSalonId, barberId);
  // Same minute space as slotStart: after midnight a 00:30 booking becomes
  // 1470, so it collides with a 00:30 walk-in instead of being ignored.
  const activeIntervals = booked.map(b => {
    let start = timeToMinutes(b.start_time);
    let end = timeToMinutes(b.end_time);
    if (dayWindow && start < dayWindow.open) {
      start += 1440;
      end += 1440;
    }
    return { start, end };
  });

  // Buffer Check: find next upcoming active booking
  const upcomingBookings = booked
    .filter(b => timeToMinutes(b.start_time) > currentMins)
    .sort((a, b) => timeToMinutes(a.start_time) - timeToMinutes(b.start_time));

  if (upcomingBookings.length > 0 && !force) {
    const nextBooking = upcomingBookings[0];
    const nextStartMins = timeToMinutes(nextBooking.start_time);
    const remainingMinutes = nextStartMins - currentMins;

    if (remainingMinutes < duration && remainingMinutes > 0) {
      return {
        warning: true,
        remainingMinutes: remainingMinutes,
        nextAppointmentTime: formatTime12H(nextBooking.start_time),
        serviceName: service.name,
        durationMinutes: duration,
        serviceId: service.id,
        message: `تنبيه: متبقي ${remainingMinutes} دقيقة فقط حتى موعد الزبون القادم (${formatTime12H(nextBooking.start_time)})، بينما الخدمة تحتاج ${duration} دقيقة.`
      };
    }
  }

  // Find first collision-free slot that also ends before the salon closes
  let foundSlot = null;
  const slotLimit = dayWindow ? dayWindow.close : 1439;
  for (let testStart = slotStart; testStart + duration <= slotLimit; testStart += 5) {
    const testEnd = testStart + duration;

    // A slot that ends exactly at midnight would be stored as end_time '00:00',
    // earlier than its start, and the database CHECK rejects it (REVIEW.md — B4).
    // generateSlots skips that slot too; the walk-in now does the same.
    if (testStart < 1440 && testEnd >= 1440) continue;

    const collides = activeIntervals.some(b => testStart < b.end && testEnd > b.start);
    if (!collides) {
      const normStart = testStart >= 1440 ? testStart - 1440 : testStart;
      const normEnd = testEnd >= 1440 ? testEnd - 1440 : testEnd;
      foundSlot = {
        start: minutesToTime(normStart),
        end: minutesToTime(normEnd)
      };
      break;
    }
  }

  if (!foundSlot) {
    if (daySchedule) {
      throw new BookingError(
        `مفيش خانة شاغرة قبل إغلاق الصالون الساعة ${formatTime12H(daySchedule.close)} تكفي خدمة مدتها ${duration} دقيقة.`,
        'NO_SLOT_BEFORE_CLOSE'
      );
    }
    throw new BookingError(`لا توجد خانة شاغرة اليوم تكفي خدمة مدتها ${duration} دقيقة دون تعارض.`);
  }

  if (isDemoMode()) {
    const store = getDemoStore();
    const newWalkIn = {
      id: 'app-walkin-' + Date.now(),
      service_id: service.id,
      client_name: 'زبون مباشر (Walk-in)',
      client_phone: '01000000000',
      appointment_date: todayEgypt,
      start_time: `${foundSlot.start}:00`,
      end_time: `${foundSlot.end}:00`,
      status: 'in_progress',
      booking_type: 'walk_in',
      created_at: new Date().toISOString(),
      services: service
    };
    store.appointments.push(newWalkIn);
    saveDemoStore(store);
    return newWalkIn;
  }

  let resolvedBarberId = (barberId && barberId !== 'any') ? barberId : null;
  if (!resolvedBarberId && targetSalonId) {
    try {
      const { data: bData } = await getDb()
        .from('barbers')
        .select('id')
        .eq('salon_id', targetSalonId)
        .eq('is_active', true)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      if (bData?.id) {
        resolvedBarberId = bData.id;
      }
    } catch (bErr) {
      console.warn('Could not auto-resolve barber_id for walk-in:', bErr);
    }
  }

  try {
    const { data: walkIn, error: wErr } = await getDb()
      .from('appointments')
      .insert({
        salon_id: targetSalonId || null,
        barber_id: resolvedBarberId,
        service_id: service.id,
        client_name: 'زبون مباشر (Walk-in)',
        client_phone: '01000000000',
        appointment_date: todayEgypt,
        start_time: `${foundSlot.start}:00`,
        end_time: `${foundSlot.end}:00`,
        status: 'in_progress',
        booking_type: 'walk_in'
      })
      .select()
      .single();

    if (wErr) {
      if (wErr.code === '23P01') {
        throw new BookingError('الكرسي محجوز حالياً في هذا التوقيت لموعد آخر.');
      }
      throw wErr;
    }

    return walkIn;
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError(err.message || 'فشل في إضافة زبون مباشر.');
  }
}

/**
 * Saves salon settings (name, phone, working hours)
 * @param {Object} settings
 * @returns {Promise<boolean>}
 */
export async function saveSalonSettings(settings, salonId = null) {
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);

  // Refuse unreadable or 25-hour opening hours at the boundary too, so no
  // caller can store a day the slot engine cannot read (REVIEW.md — L4).
  const hoursCheck = validateWorkingHours(settings?.working_hours);
  if (!hoursCheck.ok) {
    throw new BookingError(hoursCheck.message, 'INVALID_WORKING_HOURS');
  }

  if (isDemoMode()) {
    const store = getDemoStore();
    if (store.salon_settings?.is_suspended) {
      throw new BookingError('لا يمكن حفظ الإعدادات: الحساب معلق ومقفل من إدارة المنصة 🔒');
    }
    store.salon_settings = { ...store.salon_settings, ...settings };
    saveDemoStore(store);
    return true;
  }

  try {
    if (targetSalonId) {
      const { data: salon } = await getDb()
        .from('salons')
        .select('is_suspended')
        .eq('id', targetSalonId)
        .maybeSingle();

      if (salon?.is_suspended) {
        throw new BookingError('لا يمكن حفظ الإعدادات: الحساب معلق ومقفل من إدارة المنصة 🔒');
      }

      const { error } = await getDb()
        .from('salons')
        .update({
          salon_name: settings.salon_name,
          phone: settings.phone,
          working_hours: settings.working_hours,
          updated_at: new Date().toISOString()
        })
        .eq('id', targetSalonId);

      if (error) throw error;
      return true;
    }

    const { error } = await getDb()
      .from('salon_settings')
      .update({
        salon_name: settings.salon_name,
        phone: settings.phone,
        working_hours: settings.working_hours,
        updated_at: new Date().toISOString()
      })
      .eq('id', 1);

    if (error) throw error;
    return true;
  } catch (err) {
    console.error('Error saving salon settings:', err);
    throw new BookingError('فشل في حفظ إعدادات الصالون.');
  }
}

/**
 * Fetches all services (active & inactive) for salon management
 * @param {string} [salonId]
 * @returns {Promise<Array<Object>>}
 */
export async function getAllServices(salonId = null) {
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);

  if (isDemoMode()) {
    return getDemoStore().services;
  }

  try {
    let q = getDb()
      .from('services')
      .select('*');

    if (targetSalonId) {
      q = q.eq('salon_id', targetSalonId);
    }

    const { data, error } = await q.order('created_at', { ascending: true });

    if (error) throw error;
    return data || [];
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError(translateDatabaseError(err), err?.code);
  }
}

/**
 * Adds or updates a service
 * @param {Object} serviceData
 * @returns {Promise<Object>}
 */
export async function manageService(serviceData) {
  if (isDemoMode()) {
    const store = getDemoStore();
    if (serviceData.id) {
      const idx = store.services.findIndex(s => s.id === serviceData.id);
      if (idx !== -1) {
        store.services[idx] = {
          ...store.services[idx],
          name: serviceData.name,
          duration_minutes: parseInt(serviceData.duration_minutes, 10),
          price: parseFloat(serviceData.price || 0)
        };
        saveDemoStore(store);
        return store.services[idx];
      }
    } else {
      const newSrv = {
        id: 'srv-' + Date.now(),
        name: serviceData.name,
        duration_minutes: parseInt(serviceData.duration_minutes, 10),
        price: parseFloat(serviceData.price || 0),
        is_active: true
      };
      store.services.push(newSrv);
      saveDemoStore(store);
      return newSrv;
    }
  }

  try {
    const targetSalonId = serviceData.salon_id || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);

    if (targetSalonId) {
      const { data: salon } = await getDb()
        .from('salons')
        .select('is_suspended')
        .eq('id', targetSalonId)
        .maybeSingle();

      if (salon?.is_suspended) {
        throw new BookingError('لا يمكن تعديل أو إضافة خدمات: الحساب معلق ومقفل من إدارة المنصة 🔒');
      }
    }

    if (serviceData.id) {
      const { data, error } = await getDb()
        .from('services')
        .update({
          name: serviceData.name,
          duration_minutes: parseInt(serviceData.duration_minutes, 10),
          price: parseFloat(serviceData.price || 0),
          is_active: serviceData.is_active
        })
        .eq('id', serviceData.id)
        .select()
        .single();

      if (error) throw error;
      return data;
    } else {
      const { data, error } = await getDb()
        .from('services')
        .insert({
          salon_id: targetSalonId || null,
          name: serviceData.name,
          duration_minutes: parseInt(serviceData.duration_minutes, 10),
          price: parseFloat(serviceData.price || 0),
          is_active: serviceData.is_active !== false
        })
        .select()
        .single();

      if (error) throw error;
      return data;
    }
  } catch (err) {
    console.error('Error managing service:', err);
    // A salon may hold one row per service name (unique index
    // uq_services_salon_name, see migrations/003_duplicate_services.sql), so
    // adding or renaming a service onto a name that already exists comes back as
    // 23505. Say so: the generic save failure reads as "nothing was saved, try
    // again", which is the one thing that will not work.
    if (err?.code === '23505' && `${err.message || ''} ${err.details || ''}`.includes('uq_services_salon_name')) {
      throw new BookingError('هذه الخدمة موجودة بالفعل.', '23505');
    }
    throw new BookingError('فشل في حفظ بيانات الخدمة.');
  }
}

/**
 * Toggles a service active/inactive status
 * @param {string} id
 * @param {boolean} isActive
 * @returns {Promise<boolean>}
 */
export async function toggleServiceStatus(id, isActive) {
  if (isDemoMode()) {
    const store = getDemoStore();
    const s = store.services.find(item => item.id === id);
    if (s) {
      s.is_active = isActive;
      saveDemoStore(store);
      return isActive;
    }
  }

  try {
    const { error } = await getDb()
      .from('services')
      .update({ is_active: isActive })
      .eq('id', id);

    if (error) throw error;
    return isActive;
  } catch (err) {
    console.error('Error toggling service status:', err);
    throw new BookingError('فشل في تغيير حالة الخدمة.');
  }
}

/**
 * Fetches all records from blacklist table for current salon
 * @param {string} [salonId]
 * @returns {Promise<Array<Object>>}
 */
export async function getBlacklist(salonId = null) {
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);
  if (isDemoMode()) {
    return getDemoStore().blacklist;
  }

  try {
    let q = getDb().from('blacklist').select('*');
    if (targetSalonId) {
      q = q.eq('salon_id', targetSalonId);
    }
    const { data, error } = await q.order('updated_at', { ascending: false });

    if (error) throw error;
    return data || [];
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError(translateDatabaseError(err), err?.code);
  }
}

/**
 * Unblocks a client and resets no-show count to 0
 * @param {string} clientPhone
 * @param {string} [salonId]
 * @returns {Promise<boolean>}
 */
export async function unblockClient(clientPhone, salonId = null) {
  const sanitized = clientPhone.replace(/\s+/g, '').replace(/^(\+20|0020)/, '0');
  const targetSalonId = salonId || localStorage.getItem(CONFIG.STORAGE_KEYS.CURRENT_SALON_ID);

  if (isDemoMode()) {
    const store = getDemoStore();
    const b = store.blacklist.find(item => item.client_phone === sanitized);
    if (b) {
      b.is_blocked = false;
      b.no_show_count = 0;
      saveDemoStore(store);
      return true;
    }
  }

  try {
    let q = getDb()
      .from('blacklist')
      .update({
        is_blocked: false,
        no_show_count: 0,
        updated_at: new Date().toISOString()
      })
      .eq('client_phone', sanitized);

    if (targetSalonId) {
      q = q.eq('salon_id', targetSalonId);
    }

    const { error } = await q;

    if (error) throw error;
    return true;
  } catch (err) {
    console.error('Error unblocking client:', err);
    throw new BookingError('فشل في فك حظر هذا الرقم.');
  }
}

// =============================================================================
// SUPER ADMIN HUB API (PLATFORM OWNER LEVEL)
// =============================================================================

export const SUPER_ADMIN_STORAGE_KEY = 'maqass_super_admin_session';

/**
 * Logs in the Super Admin using secure pgcrypto Bcrypt RPC authentication
 * @param {Object} credentials - { email, password }
 * @returns {Promise<Object>}
 */
export async function loginSuperAdmin({ email, password }) {
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail || !password) {
    throw new BookingError('يرجى إدخال البريد الإلكتروني وكلمة المرور.');
  }

  if (isDemoMode()) {
    const demoSession = { 
      token: '00000000-0000-0000-0000-000000000000', 
      email: cleanEmail,
      timestamp: Date.now()
    };
    sessionStorage.setItem(SUPER_ADMIN_STORAGE_KEY, JSON.stringify(demoSession));
    return demoSession;
  }

  try {
    const { data, error } = await getDb().rpc('super_admin_login', {
      p_email: cleanEmail,
      p_password: password
    });

    if (error) {
      throw new BookingError('فشل الدخول: ' + (error.message || 'تعذر التحقق من البيانات.'));
    }

    if (!data || !data.success) {
      throw new BookingError(data?.message || 'البريد الإلكتروني أو كلمة المرور غير صحيحة.');
    }

    const sessionData = {
      token: data.token,
      email: data.email,
      message: data.message,
      timestamp: Date.now()
    };

    sessionStorage.setItem(SUPER_ADMIN_STORAGE_KEY, JSON.stringify(sessionData));
    return sessionData;
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError(err.message || 'تعذر الاتصال بقاعدة البيانات.');
  }
}

/**
 * Checks if the platform super admin has an active valid session (strictly <= 24 hours old)
 * @returns {Promise<boolean>}
 */
export async function getSuperAdminSession() {
  const sessionRaw = sessionStorage.getItem(SUPER_ADMIN_STORAGE_KEY);
  if (!sessionRaw) return false;

  try {
    const session = JSON.parse(sessionRaw);
    if (!session || !session.token) return false;

    // Smell 3.2: Enforce 24-hour session expiration
    const MAX_SESSION_AGE_MS = 24 * 60 * 60 * 1000;
    if (session.timestamp && (Date.now() - session.timestamp > MAX_SESSION_AGE_MS)) {
      sessionStorage.removeItem(SUPER_ADMIN_STORAGE_KEY);
      return false;
    }

    return true;
  } catch {
    sessionStorage.removeItem(SUPER_ADMIN_STORAGE_KEY);
    return false;
  }
}

/**
 * Helper to get the active session token (validates expiration)
 * @returns {string|null}
 */
export function getSuperAdminToken() {
  const sessionRaw = sessionStorage.getItem(SUPER_ADMIN_STORAGE_KEY);
  if (!sessionRaw) return null;
  try {
    const session = JSON.parse(sessionRaw);
    const MAX_SESSION_AGE_MS = 24 * 60 * 60 * 1000;
    if (session?.timestamp && (Date.now() - session.timestamp > MAX_SESSION_AGE_MS)) {
      sessionStorage.removeItem(SUPER_ADMIN_STORAGE_KEY);
      return null;
    }
    return session?.token || null;
  } catch {
    sessionStorage.removeItem(SUPER_ADMIN_STORAGE_KEY);
    return null;
  }
}

/**
 * Signs out the Super Admin
 */
export async function signOutSuperAdmin() {
  const token = getSuperAdminToken();
  if (token && !isDemoMode()) {
    try {
      await getDb().rpc('super_admin_logout', { p_token: token });
    } catch (err) {
      console.warn('super_admin_logout RPC warning:', err);
    }
  }
  sessionStorage.removeItem(SUPER_ADMIN_STORAGE_KEY);
}

/**
 * Validates active session and returns Super Admin overview & salon directory
 * @returns {Promise<Object>}
 */
export async function getSuperAdminOverview() {
  if (isDemoMode()) {
    const store = getDemoStore();
    return {
      success: true,
      metrics: {
        total_salons: 1,
        active_salons: store.salon_settings?.is_suspended ? 0 : 1,
        suspended_salons: store.salon_settings?.is_suspended ? 1 : 0,
        total_barbers: 1,
        total_appointments: store.appointments.length,
        today_appointments: store.appointments.length
      },
      salons: [{
        ...store.salon_settings,
        barbers_count: 1,
        barber_names: 'الحلاق الرئيسي',
        appointments_count: store.appointments.length
      }]
    };
  }

  const token = getSuperAdminToken();
  if (!token) {
    throw new BookingError('يرجى تسجيل الدخول كمالك للمنصة.');
  }

  try {
    const { data, error } = await getDb().rpc('super_admin_get_overview', {
      p_token: token
    });

    if (error) {
      if (error.message?.includes('Unauthorized') || error.code === '42501') {
        sessionStorage.removeItem(SUPER_ADMIN_STORAGE_KEY);
        throw new BookingError('انتهت صلاحية الجلسة أو غير مصرح لك: يرجى تسجيل الدخول مجدداً.');
      }
      throw new BookingError(error.message || 'تعذر جلب بيانات الصالونات.');
    }

    if (data && data.success) {
      return data;
    }
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError(err.message || 'تعذر الاتصال بقاعدة البيانات.');
  }

  throw new BookingError('فشل التحقق من صلاحيات المالك.');
}

/**
 * Toggles a salon suspension status via secure PostgreSQL RPC (token verified)
 * @param {Object} params - { salonId, suspend, reason }
 * @returns {Promise<boolean>}
 */
export async function toggleSalonSuspension({ salonId, suspend, reason = null }) {
  if (isDemoMode()) {
    const store = getDemoStore();
    if (store.salon_settings) {
      store.salon_settings.is_suspended = suspend;
      store.salon_settings.suspended_reason = suspend ? (reason || 'معلق بأمر الإدارة') : null;
      saveDemoStore(store);
    }
    return true;
  }

  const token = getSuperAdminToken();
  if (!token) {
    throw new BookingError('يرجى تسجيل الدخول كمالك للمنصة أولاً.');
  }

  try {
    const { data, error } = await getDb().rpc('super_admin_toggle_salon', {
      p_token: token,
      p_salon_id: salonId,
      p_suspend: suspend,
      p_reason: reason
    });

    if (error) {
      if (error.message?.includes('Unauthorized') || error.code === '42501') {
        throw new BookingError('غير مصرح لك بتنفيذ هذا الإجراء: الجلسة غير صالحة.');
      }
      if (error.message?.includes('is_suspended') || error.code === '42703') {
        throw new BookingError('قاعدة البيانات ينقصها عمود is_suspended. يرجى تشغيل كود SQL في Supabase أولاً لتفعيل خاصية القفل والفتح الحقيقية.');
      }
      throw new BookingError('فشل تعديل حالة قفل الصالون: ' + error.message);
    }

    if (data && data.success) {
      return true;
    }
  } catch (err) {
    if (err instanceof BookingError) throw err;
    throw new BookingError(err.message || 'فشل تعديل حالة قفل الصالون.');
  }

  return true;
}

/**
 * Fetches appointments of a specific salon for inspection
 * @param {string} salonId
 * @returns {Promise<Array<Object>>}
 */
export async function getSalonAppointmentsAdmin(salonId) {
  if (isDemoMode()) {
    return getDemoStore().appointments.filter(a => a.salon_id === salonId);
  }

  const token = getSuperAdminToken();
  if (!token) return [];

  try {
    const { data, error } = await getDb().rpc('super_admin_get_salon_appointments', {
      p_token: token,
      p_salon_id: salonId
    });

    if (error) throw error;
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.appointments)) return data.appointments;
    return [];
  } catch (err) {
    console.error('Error fetching salon appointments for inspection:', err);
    return [];
  }
}

