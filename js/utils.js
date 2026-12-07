// =============================================================================
// Maqass (مِقَصْ) — Utility Functions & Business Logic Engine
// Zero-Dependency, Pure ES6 Browser Modules (Egypt Local Timezone Hardened)
// =============================================================================

const TIMEZONE = 'Africa/Cairo';
const DEFAULT_SLOT_INTERVAL_MINUTES = 15;

/**
 * Ultra-fast HTML sanitizer to prevent Cross-Site Scripting (XSS)
 * @param {string} str - Raw untrusted string
 * @returns {string} Sanitized HTML-safe string
 */
export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  const s = String(str);
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Returns the current date in Egypt local time ("YYYY-MM-DD")
 * Avoids naive `toISOString().split('T')[0]` which shifts date backwards past 10 PM.
 * @param {Date} [date] - Base date object (defaults to now)
 * @returns {string} Formatted local date string "YYYY-MM-DD"
 */
export function getEgyptLocalDate(date = new Date()) {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    return formatter.format(date);
  } catch {
    // Fallback using local device date
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
}

/**
 * Returns current minutes from midnight in Egypt local time
 * @param {Date} [date] - Base date object (defaults to now)
 * @returns {number} Current minutes (0 - 1439)
 */
export function getEgyptLocalTimeMinutes(date = new Date()) {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: TIMEZONE,
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23'
    });
    const parts = formatter.formatToParts(date);
    const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10) % 24;
    const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
    return (hour * 60) + minute;
  } catch {
    return (date.getHours() * 60) + date.getMinutes();
  }
}

/**
 * Converts a 24-hour time string ("HH:mm" or "HH:mm:ss") to total minutes from midnight
 * @param {string} timeStr - Example: "14:30"
 * @returns {number} Total minutes
 */
export function timeToMinutes(timeStr) {
  if (!timeStr) return 0;
  const parts = timeStr.split(':');
  const hours = parseInt(parts[0], 10);
  const minutes = parseInt(parts[1], 10);
  return (hours * 60) + minutes;
}

/**
 * Converts total minutes from midnight into a 24-hour "HH:mm" string
 * @param {number} totalMinutes
 * @returns {string} Example: "14:30"
 */
export function minutesToTime(totalMinutes) {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const padH = String(hours).padStart(2, '0');
  const padM = String(minutes).padStart(2, '0');
  return `${padH}:${padM}`;
}

/**
 * Formats a 24-hour time string into Egyptian Arabic 12-hour format ("02:30 م")
 * @param {string} timeStr - Example: "14:30:00"
 * @returns {string} Example: "02:30 م"
 */
export function formatTime12H(timeStr) {
  if (!timeStr) return '';
  const totalMins = timeToMinutes(timeStr);
  let hours = Math.floor(totalMins / 60);
  const minutes = totalMins % 60;
  const period = hours >= 12 ? 'م' : 'ص';

  hours = hours % 12;
  if (hours === 0) hours = 12;

  const padH = String(hours).padStart(2, '0');
  const padM = String(minutes).padStart(2, '0');
  return `${padH}:${padM} ${period}`;
}

/**
 * Formats a YYYY-MM-DD date string into a friendly Arabic localized string
 * @param {string} dateStr - Example: "2026-11-01"
 * @returns {string} Example: "الأحد، 1 نوفمبر 2026"
 */
export function formatDateArabic(dateStr) {
  if (!dateStr) return '';
  const date = new Date(dateStr + 'T00:00:00');
  return new Intl.DateTimeFormat('ar-EG', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(date);
}

/**
 * Validates Egyptian Mobile Phone numbers (Vodafone, Orange, Etisalat, WE)
 * Matches: 010..., 011..., 012..., 015... (11 digits)
 * @param {string} phone
 * @returns {boolean}
 */
export function isValidEgyptianPhone(phone) {
  if (!phone) return false;
  const sanitized = phone.replace(/\s+/g, '').replace(/^(\+20|0020)/, '0');
  const regex = /^01[0125][0-9]{8}$/;
  return regex.test(sanitized);
}

/**
 * Normalizes phone numbers to Egyptian international format for WhatsApp (201xxxxxxxxx)
 * @param {string} phone
 * @returns {string}
 */
export function normalizePhoneForWhatsApp(phone) {
  if (!phone) return '';
  let cleaned = phone.replace(/[^0-9]/g, '');
  if (cleaned.startsWith('0020')) {
    cleaned = cleaned.substring(2);
  } else if (cleaned.startsWith('01') && cleaned.length === 11) {
    cleaned = '2' + cleaned;
  }
  return cleaned;
}

/**
 * True when the value is a real 24-hour "HH:mm" string ("24:00" and "" are not).
 * @param {*} value
 * @returns {boolean}
 */
function isValidTimeString(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

/**
 * Validates a working-hours map before it is saved or used to build slots.
 * A day with a missing time, or with opening equal to closing, is not a valid
 * working day: it used to be read as a 25-hour day (REVIEW.md — L4).
 * @param {Object} workingHours - { '0': { day_ar, open, close, is_off }, ... }
 * @returns {{ ok: boolean, message: string }}
 */
export function validateWorkingHours(workingHours = {}) {
  for (const [key, day] of Object.entries(workingHours || {})) {
    if (!day || day.is_off) continue;
    const label = day.day_ar || key;

    if (!isValidTimeString(day.open) || !isValidTimeString(day.close)) {
      return { ok: false, message: `يوم ${label}: وقت الفتح أو الإغلاق غير مكتمل.` };
    }

    const open = timeToMinutes(day.open);
    const close = timeToMinutes(day.close);

    if (open === close) {
      return { ok: false, message: `يوم ${label}: وقت الفتح والإغلاق متساويين، حدد وقت إغلاق مختلف.` };
    }

    const span = close > open ? close - open : (close + 1440) - open;
    if (span <= 0 || span > 1440) {
      return { ok: false, message: `يوم ${label}: مدة العمل غير صحيحة، لازم تكون أقل من ٢٤ ساعة.` };
    }
  }

  return { ok: true, message: '' };
}

/** Arabic weekday names, indexed like Date#getDay (0 = Sunday). */
const ARABIC_WEEKDAYS = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/**
 * Reads one date's schedule out of a salon's working_hours map, the same way
 * the customer page reads it: keyed by Date#getDay (0 = Sunday).
 * A salon that never saved hours falls back to the 11:00-23:00 shift, which is
 * what the customer page has always shown for it.
 * @param {Object} workingHours - salon.working_hours
 * @param {string} dateStr - YYYY-MM-DD in Africa/Cairo
 * @returns {{open: string, close: string, is_off: boolean, day_ar: string, day_index: number}}
 */
export function getWorkingDaySchedule(workingHours = {}, dateStr) {
  const dateObj = new Date(`${dateStr}T00:00:00`);
  const dayIndex = Number.isNaN(dateObj.getTime()) ? new Date().getDay() : dateObj.getDay();
  const day = (workingHours || {})[String(dayIndex)] || {};

  return {
    open: day.open || '11:00',
    close: day.close || '23:00',
    is_off: Boolean(day.is_off),
    day_ar: day.day_ar || ARABIC_WEEKDAYS[dayIndex] || '',
    day_index: dayIndex
  };
}

/**
 * The day's working window in minutes, with an overnight close pushed past
 * midnight: 20:00-02:00 is 1200 to 1560, not 1200 to 120.
 * Returns null for a day with no usable hours: off, malformed, or open == close.
 * @param {Object} schedule - as returned by getWorkingDaySchedule
 * @returns {{open: number, close: number}|null}
 */
export function getWorkingWindowMinutes(schedule) {
  if (!schedule || schedule.is_off) return null;

  // A day with no opening or closing time is not a working day: it used to be
  // read as a day that opens at 00:00 (REVIEW.md — L4).
  if (!isValidTimeString(schedule.open) || !isValidTimeString(schedule.close)) return null;

  const open = timeToMinutes(schedule.open);
  let close = timeToMinutes(schedule.close);

  // Handle midnight crossing (e.g. opens 11:00 AM / 660 mins, closes 01:00 AM / 60 + 1440 = 1500 mins)
  if (close < open) close += 1440;

  // Opening equal to closing is not a 25-hour day, it is a day with no hours:
  // the old `<=` here added 24 hours and produced slots from 11:00 to 11:00
  // (REVIEW.md — L4).
  if (close <= open) return null;

  return { open, close };
}

/**
 * True when a wall-clock minute (0-1439) falls inside a working window. After
 * midnight the minute is read as part of the window that opened the day before,
 * so 00:30 is inside 20:00-02:00 and 03:00 is not.
 * @param {{open: number, close: number}|null} window
 * @param {number} minutes
 * @returns {boolean}
 */
export function isMinuteInWorkingWindow(window, minutes) {
  if (!window) return false;
  const minute = minutes < window.open ? minutes + 1440 : minutes;
  return minute >= window.open && minute < window.close;
}

/**
 * Drops the cached copy of a salon (and its services) for one slug.
 * Used when the network answers "no such salon", so a browser that once
 * visited a bad link cannot keep showing that salon's name (REVIEW.md — D1).
 * @param {Storage} storage - localStorage (or any object with get/set/removeItem)
 * @param {string} slug
 * @returns {boolean} true when something was removed
 */
export function forgetCachedSalon(storage, slug) {
  if (!storage || !slug) return false;
  const key = `maqass_cached_salon_${slug}`;

  try {
    const raw = storage.getItem(key);
    if (raw === null || raw === undefined) return false;

    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.id) {
        storage.removeItem(`maqass_cached_services_${parsed.id}`);
      }
    } catch {
      // Unreadable cache entry: still remove it.
    }

    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * TIME-SLOT CALCULATOR (Multi-Barber Capacity Aware)
 * Generates available appointment slots by subtracting active bookings from working hours.
 * Supports multiple chairs/barbers: a slot is available if at least 1 barber is free.
 * 
 * @param {Object} workingDaySchedule - { open: "11:00", close: "23:00", is_off: false }
 * @param {Array} bookedAppointments  - [{ start_time: "14:00", end_time: "14:30", barber_id: "...", status: "pending" }]
 * @param {number} serviceDurationMinutes - e.g. 30
 * @param {string} targetDate - "YYYY-MM-DD"
 * @param {Array} activeBarbers - [{ id: "...", name: "الأسطى أحمد" }]
 * @param {string} selectedBarberId - Specific barber UUID or 'any'
 * @returns {Array<Object>} List of available slot objects
 */
export function calculateAvailableSlots(
  workingDaySchedule,
  bookedAppointments = [],
  serviceDurationMinutes = 30,
  targetDate = null,
  activeBarbers = [],
  selectedBarberId = 'any'
) {
  // One rule for a day's hours, shared with the walk-in flow: off, malformed
  // and open == close are days with no slots, and an overnight close is pushed
  // past midnight (REVIEW.md — L4).
  const dayWindow = getWorkingWindowMinutes(workingDaySchedule);
  if (!dayWindow) {
    return [];
  }

  const openMinutes = dayWindow.open;
  const closeMinutes = dayWindow.close;

  // Pre-filter active appointments that occupy the chair
  const activeBookings = bookedAppointments
    .filter(app => !['cancelled', 'no_show'].includes(app.status))
    .map(app => ({
      barber_id: app.barber_id,
      start: timeToMinutes(app.start_time),
      end: timeToMinutes(app.end_time)
    }));

  // Determine current Egypt time in minutes if targetDate is today
  let currentDayMinutes = -1;
  const todayEgyptStr = getEgyptLocalDate();

  if (targetDate === todayEgyptStr) {
    currentDayMinutes = getEgyptLocalTimeMinutes() + 15; // 15-min preparation buffer
  }

  const availableSlots = [];
  const step = DEFAULT_SLOT_INTERVAL_MINUTES;
  const barbersList = (activeBarbers && activeBarbers.length > 0) 
    ? activeBarbers 
    : [];

  if (barbersList.length === 0) {
    return [];
  }

  for (let slotStart = openMinutes; slotStart + serviceDurationMinutes <= closeMinutes; slotStart += step) {
    const slotEnd = slotStart + serviceDurationMinutes;

    // Filter out past slots for today
    if (currentDayMinutes !== -1 && slotStart < currentDayMinutes) {
      continue;
    }

    // A slot that ends exactly at midnight would be stored as end_time '00:00',
    // which is earlier than start_time and gets rejected by the database CHECK
    // (REVIEW.md — B4). Slots that START after midnight are fine: they are moved
    // to the next calendar day below.
    if (slotStart < 1440 && slotEnd >= 1440) {
      continue;
    }

    const normStart = slotStart >= 1440 ? slotStart - 1440 : slotStart;
    const normEnd = slotEnd >= 1440 ? slotEnd - 1440 : slotEnd;

    // Collision checker with normalized active bookings
    const collidesWith = (b) => {
      if (slotStart < 1440 && slotEnd <= 1440) {
        return (slotStart < b.end && slotEnd > b.start);
      }
      return (normStart < b.end && normEnd > b.start);
    };

    // Determine available barbers for this slot
    let availableBarber = null;

    if (selectedBarberId && selectedBarberId !== 'any') {
      // Specific barber chosen
      const isOccupied = activeBookings.some(b => 
        b.barber_id === selectedBarberId && collidesWith(b)
      );
      if (!isOccupied) {
        availableBarber = barbersList.find(b => b.id === selectedBarberId) || { id: selectedBarberId, name: 'الحلاق المختار' };
      }
    } else {
      // Any barber: Find first available barber for this slot
      availableBarber = barbersList.find(b => {
        return !activeBookings.some(app => 
          app.barber_id === b.id && collidesWith(app)
        );
      });
    }

    if (availableBarber) {
      const time24 = minutesToTime(normStart);
      const endTime24 = minutesToTime(normEnd);
      // For after-midnight slots, the appointment belongs to the next calendar day
      const slotDate = (normStart < openMinutes && targetDate) 
        ? (() => { const d = new Date(targetDate + 'T00:00:00'); d.setDate(d.getDate() + 1); return getEgyptLocalDate(d); })()
        : targetDate;
      availableSlots.push({
        time: time24,
        endTime: endTime24,
        label: formatTime12H(time24),
        endLabel: formatTime12H(endTime24),
        startMinutes: slotStart,
        endMinutes: slotEnd,
        barberId: availableBarber.id,
        barberName: availableBarber.name,
        appointmentDate: slotDate || targetDate
      });
    }
  }

  return availableSlots;
}

/**
 * WHATSAPP LINK GENERATOR (Egyptian Arabic)
 * Creates instant wa.me click-to-chat links with tailored Egyptian Arabic messages
 * 
 * @param {Object} details
 * @returns {string} Direct WhatsApp URL
 */
export function generateWhatsAppLink({
  clientPhone,
  clientName = '',
  salonName = 'مِقَصْ',
  serviceName = '',
  barberName = '',
  date = '',
  time = '',
  type = 'confirmation'
}) {
  const normalizedPhone = normalizePhoneForWhatsApp(clientPhone);
  const formattedTime = time ? formatTime12H(time) : '';
  const formattedDate = date ? formatDateArabic(date) : '';

  let message = '';

  switch (type) {
    case 'confirmation':
      message = 
`يا هلا يا ${clientName || 'حبيبنا'}! ✂️
تم تأكيد حجز موعدك بنجاح في *${salonName}*.

💈 *الخدمة:* ${serviceName}
📅 *اليوم:* ${formattedDate}
⏰ *الميعاد:* ${formattedTime}

📍 مستنينك تنورنا في ميعادك بالظبط عشان منأخركش.
لو حبيت تعتذر أو تعدل ميعادك كلمنا قبلها بوقت كافي.`;
      break;

    case 'reminder':
      message = 
`صباح الفل يا ${clientName}! 💈
تذكير بميعادك النهاردة في *${salonName}*:
⏰ الميعاد: ${formattedTime}
💈 الخدمة: ${serviceName}

مستنينك، نعيماً مقدماً! ✨`;
      break;

    case 'cancellation':
      message = 
`أهلاً يا ${clientName}، تم إلغاء موعدك في *${salonName}* ليوم ${formattedDate} (${formattedTime}).
تقدر تحجز ميعاد تاني في أي وقت يناسبك من خلال الرابط. نتشرف بيك دايمًا!`;
      break;

    case 'client_to_salon':
      message =
`السلام عليكم ✂️
أنا *${clientName || 'عميل'}* وحابب أأكد حجزي في *${salonName}*:

💈 *الخدمة:* ${serviceName}${barberName ? `\n💇 *الحلاق:* ${barberName}` : ''}
📅 *اليوم:* ${formattedDate}
⏰ *الميعاد:* ${formattedTime}

شكراً ليكم ومستنيكم! 🙏`;
      break;

    case 'inquiry':
    default:
      message = `السلام عليكم، بخصوص الحجز في ${salonName}...`;
      break;
  }

  const encodedMessage = encodeURIComponent(message);
  return `https://wa.me/${normalizedPhone}?text=${encodedMessage}`;
}

/**
 * ATOMIC VISITOR COUNTER TRIGGER (Session-Guarded)
 * Prevents redundant writes to Supabase Free Tier by storing a flag in sessionStorage.
 * @returns {Promise<number|null>} Total views count or null
 */
export async function triggerVisitorCounter(supabaseClient = null) {
  if (typeof sessionStorage === 'undefined') return null;
  const sessionKey = 'maqass_view_counted_session';

  if (sessionStorage.getItem(sessionKey)) {
    return null;
  }

  const client = supabaseClient || (typeof window !== 'undefined' && window.supabase);
  if (!client || !client.rpc) return null;

  try {
    const { data, error } = await client.rpc('increment_views');
    if (!error) {
      sessionStorage.setItem(sessionKey, 'true');
      return data;
    } else {
      console.warn('Visitor counter RPC warning:', error.message);
      return null;
    }
  } catch (err) {
    console.error('Visitor counter error:', err);
    return null;
  }
}

/**
 * Lightweight Toast Notification (Pure DOM, zero external dependencies)
 * Guarantees at most ONE clean toast notification is active at any time.
 * @param {string} message - Text to display
 * @param {'info'|'success'|'error'} type - Style variant
 * @param {number} duration - Milliseconds to stay visible
 */
export function showToast(message, type = 'info', duration = 3000) {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
  } else {
    // Clear any previous active toasts immediately to prevent vertical stacking/spamming
    container.innerHTML = '';
  }

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;

  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(15px)';
    toast.style.transition = 'all 0.3s ease';
    setTimeout(() => {
      toast.remove();
      if (container && container.children.length === 0) {
        container.remove();
      }
    }, 300);
  }, duration);
}
