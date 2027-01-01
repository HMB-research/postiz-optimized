const CREATE_EVENT_URL = 'https://www.facebook.com/events/create/';
const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'web.facebook.com']);
const ACTION_TIMEOUT_MS = 10_000;
const SUGGESTION_TIMEOUT_MS = 2_000;
const CONFIRM_TIMEOUT_MS = 15_000;

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_INDEX = new Map([
  ...MONTHS_SHORT.map((m, i) => [m.toLowerCase(), i + 1]),
  ...MONTHS_LONG.map((m, i) => [m.toLowerCase(), i + 1]),
]);

function fail(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  throw err;
}

const normalizeText = (v) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
const normalizeLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const normalizeKey = (v) => normalizeLine(v).toLowerCase();
const escapeRegExp = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pad2 = (n) => String(n).padStart(2, '0');
const hasWord = (text, phrase) =>
  Boolean(phrase) && new RegExp(`(^|[^a-z0-9])${escapeRegExp(phrase)}([^a-z0-9]|$)`, 'i').test(text);

function parseUrl(raw) {
  try {
    return new URL(String(raw ?? ''));
  } catch {
    return null;
  }
}

function normalizeHttpUrl(raw) {
  const parsed = parseUrl(raw);
  return parsed && parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : null;
}

const isFacebookHost = (parsed) => Boolean(parsed && parsed.protocol === 'https:' && FACEBOOK_HOSTS.has(parsed.hostname.toLowerCase()));

function isAuthBlockedUrl(rawUrl) {
  const parsed = parseUrl(rawUrl);
  if (!isFacebookHost(parsed)) return true;
  return /^\/(login|checkpoint|two_step_verification|recover)(\/|$)/i.test(parsed.pathname) || /\/login\.php$/i.test(parsed.pathname);
}

function isCreateEventUrl(rawUrl) {
  const parsed = parseUrl(rawUrl);
  return isFacebookHost(parsed) && /^\/events\/create(\/|$)/i.test(parsed.pathname);
}

function canonicalizeEventUrl(rawUrl) {
  const parsed = parseUrl(rawUrl);
  if (!isFacebookHost(parsed)) return null;
  const match = parsed.pathname.match(/^\/events\/(\d+)(?:\/|$)/);
  return match ? `https://www.facebook.com/events/${match[1]}/` : null;
}

function isValidCalendarDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

const formatIsoDate = (y, m, d) => `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;

function parseLocalDateTime(value, fieldName) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) fail('FB_INVALID_INPUT', `${fieldName} must use local YYYY-MM-DDTHH:mm format`);
  const [year, month, day, hour, minute] = m.slice(1).map(Number);
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59) {
    fail('FB_INVALID_INPUT', `${fieldName} is not a valid local date/time`);
  }
  return { year, month, day, hour, minute, dateIso: formatIsoDate(year, month, day), time24: `${pad2(hour)}:${pad2(minute)}`, raw };
}

function formatDateForInput(parsed, inputType, existingValue) {
  const { year, month, day, dateIso } = parsed;
  if (inputType === 'date') return dateIso;
  const existing = normalizeLine(existingValue);
  if (/^\d{4}-\d{2}-\d{2}$/.test(existing)) return dateIso;
  if (/^[A-Z][a-z]{2}\s+\d{1,2},\s+\d{4}$/.test(existing)) return `${MONTHS_SHORT[month - 1]} ${day}, ${year}`;
  if (/^[A-Z][a-z]+\s+\d{1,2},\s+\d{4}$/.test(existing)) return `${MONTHS_LONG[month - 1]} ${day}, ${year}`;
  if (/^\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}$/.test(existing)) return `${day} ${MONTHS_SHORT[month - 1]} ${year}`;
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(existing)) return `${pad2(month)}/${pad2(day)}/${year}`;
  return `${MONTHS_SHORT[month - 1]} ${day}, ${year}`;
}

function parseDisplayedDate(raw) {
  const text = normalizeLine(raw);
  if (!text) return null;
  let m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return isValidCalendarDate(+m[1], +m[2], +m[3]) ? formatIsoDate(+m[1], +m[2], +m[3]) : null;
  m = text.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m) {
    const month = MONTH_INDEX.get(m[1].toLowerCase());
    return month && isValidCalendarDate(+m[3], month, +m[2]) ? formatIsoDate(+m[3], month, +m[2]) : null;
  }
  m = text.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (m) {
    const month = MONTH_INDEX.get(m[2].toLowerCase());
    return month && isValidCalendarDate(+m[3], month, +m[1]) ? formatIsoDate(+m[3], month, +m[1]) : null;
  }
  // English US Facebook numeric slash format (MM/DD/YYYY).
  m = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return isValidCalendarDate(+m[3], +m[1], +m[2]) ? formatIsoDate(+m[3], +m[1], +m[2]) : null;
  return null;
}

function formatTimeForInput(parsed, inputType, existingValue) {
  if (inputType === 'time') return parsed.time24;
  const existing = normalizeLine(existingValue);
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(existing)) return parsed.time24;
  const suffix = parsed.hour >= 12 ? 'PM' : 'AM';
  const h12 = parsed.hour % 12 === 0 ? 12 : parsed.hour % 12;
  return `${h12}:${pad2(parsed.minute)} ${suffix}`;
}

function parseDisplayedTime(raw) {
  const text = normalizeLine(raw);
  let m = text.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)$/i);
  if (m) {
    let hour = +m[1];
    const minute = +m[2];
    if (hour < 1 || hour > 12 || minute > 59) return null;
    if (m[3].toLowerCase().startsWith('p') && hour < 12) hour += 12;
    else if (m[3].toLowerCase().startsWith('a') && hour === 12) hour = 0;
    return `${pad2(hour)}:${pad2(minute)}`;
  }
  m = text.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m && +m[1] <= 23 && +m[2] <= 59) return `${pad2(+m[1])}:${pad2(+m[2])}`;
  return null;
}

function zonedParts(date, timeZone) {
  const out = {};
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  for (const p of parts) out[p.type] = Number(p.value);
  return out;
}

function zoneName(date, timeZone, timeZoneName) {
  return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName')?.value ?? '';
}

function describeTimezone(timezone, parsedStart) {
  const iana = normalizeLine(timezone);
  if (!iana) fail('FB_INVALID_INPUT', 'event.timezone is required');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: iana });
  } catch {
    fail('FB_INVALID_INPUT', `event.timezone "${iana}" is not a valid IANA time zone`);
  }
  const wallUtc = Date.UTC(parsedStart.year, parsedStart.month - 1, parsedStart.day, parsedStart.hour, parsedStart.minute);
  const offsetAt = (ms) => {
    const p = zonedParts(new Date(ms), iana);
    return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms) / 60_000);
  };
  let offsetMinutes = offsetAt(wallUtc);
  let instantMs = wallUtc - offsetMinutes * 60_000;
  offsetMinutes = offsetAt(instantMs);
  instantMs = wallUtc - offsetMinutes * 60_000;

  const check = zonedParts(new Date(instantMs), iana);
  if (check.year !== parsedStart.year || check.month !== parsedStart.month || check.day !== parsedStart.day || check.hour !== parsedStart.hour || check.minute !== parsedStart.minute) {
    fail('FB_INVALID_INPUT', `event.start "${parsedStart.raw}" does not exist in time zone "${iana}"`);
  }
  const instant = new Date(instantMs);
  const segments = iana.split('/');
  return {
    iana,
    city: segments.length > 1 ? segments[segments.length - 1].replace(/_/g, ' ') : null,
    offsetMinutes,
    shortName: normalizeLine(zoneName(instant, iana, 'short')),
    longName: normalizeLine(zoneName(instant, iana, 'long')),
    isUtc: /^(utc|etc\/utc|gmt|etc\/gmt)$/i.test(iana),
  };
}

function parseOffsetMinutesList(text) {
  const results = [];
  const re = /\b(?:GMT|UTC)(?:\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?)?\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (!m[1]) results.push(0);
    else if (+m[2] <= 14 && +(m[3] ?? 0) < 60) {
      results.push((m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +(m[3] ?? 0)));
    }
  }
  return results;
}

function matchTimezoneText(rawText, info) {
  const text = normalizeLine(rawText);
  if (!text) return 'none';
  const offsets = parseOffsetMinutesList(text);
  if (offsets.length > 0 && !offsets.includes(info.offsetMinutes)) return 'mismatch';
  if (hasWord(text, info.iana) || hasWord(text, info.longName) || hasWord(text, info.city)) return 'strong';
  if (info.isUtc && (hasWord(text, 'Coordinated Universal Time') || (offsets.includes(0) && /\b(UTC|GMT)\b/i.test(text)))) return 'strong';
  if (info.shortName && !/^(GMT|UTC)[+-]/i.test(info.shortName) && hasWord(text, info.shortName)) return 'weak';
  return offsets.includes(info.offsetMinutes) ? 'weak' : 'none';
}

function validateInputs(page, event, beforeSubmit) {
  if (!page || typeof page.goto !== 'function') fail('FB_INVALID_INPUT', 'A Playwright page instance is required');
  if (typeof beforeSubmit !== 'function') fail('FB_INVALID_INPUT', 'beforeSubmit must be a function');
  if (!event || typeof event !== 'object') fail('FB_INVALID_INPUT', 'event object is required');

  const pageName = normalizeLine(event.pageName);
  const name = normalizeLine(event.name);
  const location = normalizeLine(event.location);
  const description = normalizeText(event.description);
  if (!pageName || !name || !location || !description) {
    fail('FB_INVALID_INPUT', 'pageName, name, location, and description are required');
  }
  const start = parseLocalDateTime(event.start, 'event.start');
  const end = parseLocalDateTime(event.end, 'event.end');
  if (end.raw <= start.raw) fail('FB_INVALID_INPUT', 'event.end must be after event.start');
  const timezoneInfo = describeTimezone(event.timezone, start);
  describeTimezone(event.timezone, end);

  let ticketUrl = null;
  if (event.ticketUrl !== undefined && event.ticketUrl !== null && event.ticketUrl !== '') {
    ticketUrl = normalizeHttpUrl(event.ticketUrl);
    if (!ticketUrl) fail('FB_INVALID_INPUT', 'event.ticketUrl must be a valid HTTPS URL');
  }
  let cover = null;
  if (event.cover !== undefined && event.cover !== null) {
    const coverName = normalizeLine(event.cover.name);
    const mimeType = normalizeLine(event.cover.mimeType).toLowerCase();
    const buffer = event.cover.buffer;
    if (!coverName || !mimeType.startsWith('image/') || !Buffer.isBuffer(buffer) || buffer.length === 0) {
      fail('FB_INVALID_INPUT', 'event.cover must include non-empty name, image/* mimeType, and Buffer');
    }
    cover = { name: coverName, mimeType, buffer };
  }
  return { pageName, name, start, end, timezoneInfo, location, description, ticketUrl, cover };
}

async function allVisible(locator) {
  const count = await locator.count();
  const visible = [];
  for (let i = 0; i < count; i += 1) {
    const item = locator.nth(i);
    if (await item.isVisible()) visible.push(item);
  }
  return visible;
}

async function firstVisible(candidates) {
  for (const candidate of candidates) {
    const visible = await allVisible(candidate);
    if (visible.length > 0) return visible[0];
  }
  return null;
}

async function waitForFirstVisible(candidates, timeoutMs = ACTION_TIMEOUT_MS) {
  const existing = await firstVisible(candidates);
  if (existing) return existing;
  try {
    return await Promise.any(
      candidates.map(async (c) => {
        const target = c.filter({ visible: true }).first();
        await target.waitFor({ state: 'visible', timeout: timeoutMs });
        return target;
      })
    );
  } catch {
    return null;
  }
}

async function getInputType(locator) {
  try {
    return String((await locator.getAttribute('type')) ?? '').toLowerCase();
  } catch {
    return '';
  }
}

async function readControlValue(locator) {
  if (typeof locator.evaluate === 'function') {
    const val = await locator.evaluate((el) =>
      el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
        ? el.value ?? ''
        : el.innerText ?? el.textContent ?? ''
    );
    return String(val ?? '');
  }
  const ce = await locator.getAttribute('contenteditable');
  return ce === 'true' || ce === ''
    ? String((await locator.innerText()) ?? '')
    : String((await locator.inputValue()) ?? '');
}

async function readElementText(locator) {
  try {
    const text = await locator.innerText();
    if (text !== undefined && text !== null) return String(text);
  } catch {
    // Fall back to textContent.
  }
  return String((await locator.textContent()) ?? '');
}

function assertNotAuthBlocked(page) {
  const url = page.url();
  if (isAuthBlockedUrl(url)) {
    fail('FB_AUTH_REQUIRED', `Facebook session is not ready for event creation (${url})`);
  }
}

function assertOnCreatePage(page) {
  assertNotAuthBlocked(page);
  const url = page.url();
  if (!isCreateEventUrl(url)) {
    fail('FB_UNEXPECTED_PAGE', `Expected Facebook event creation page, got ${url}`);
  }
}

const isInPersonLabel = (text) => {
  const n = normalizeLine(text);
  return /\bin person\b/i.test(n) && !/\bvirtual\b/i.test(n);
};

function hostCandidates(page) {
  return [
    page.getByRole('button', { name: /^(?:event by|host|hosting as|who['’]s hosting)/i }),
    page.getByRole('combobox', { name: /^(?:event by|host|hosting as|who['’]s hosting)/i }),
    page.getByText(/^event by\s+.+/i),
    page.getByText(/^host\s*[:\-]\s*.+/i),
  ];
}

function extractHostNameCandidates(rawText) {
  const out = new Set();
  for (const rawLine of normalizeText(rawText).split('\n')) {
    const line = normalizeLine(rawLine);
    if (!line) continue;
    const stripped = line.replace(/^(?:event by|hosting as|who['’]s hosting\??|host)\s*:?\s+/i, '');
    const key = stripped.toLowerCase();
    if (stripped && !['host', 'event by', 'hosting as', "who's hosting?", 'who’s hosting?', 'page'].includes(key)) {
      out.add(stripped);
    }
  }
  return Array.from(out);
}

async function verifyHostPage(page, expectedPageName, wait = false) {
  const control = wait
    ? await waitForFirstVisible(hostCandidates(page))
    : await firstVisible(hostCandidates(page));
  if (!control) fail('FB_HOST_MISMATCH', 'Could not locate the Facebook event host control');
  const rawText = await readElementText(control);
  const expectedKey = normalizeKey(expectedPageName);
  if (!extractHostNameCandidates(rawText).some((c) => normalizeKey(c) === expectedKey)) {
    fail('FB_HOST_MISMATCH', `Host control shows "${normalizeLine(rawText)}", expected Page "${expectedPageName}"`);
  }
}

const findField = (page, re, roles = ['textbox'], placeholderRe = re) => [
  ...roles.map((role) => page.getByRole(role, { name: re })),
  page.getByLabel(re),
  page.getByPlaceholder(placeholderRe),
];

const formatCandidates = (page) => [
  page.getByRole('combobox', { name: /in person or virtual|event type|format/i }),
  page.getByRole('button', { name: /in person or virtual|event type|format/i }),
  page.getByLabel(/in person or virtual|event type|format/i),
];
const locationCandidates = (page) =>
  findField(page, /^location$/i, ['combobox', 'textbox'], /add location|location|venue|address/i);
const nameCandidates = (page) => findField(page, /^event name$/i);
const dateCandidates = (page, which) => findField(page, new RegExp(`^${which}\\s+date$`, 'i'));
const timeCandidates = (page, which) => findField(page, new RegExp(`^${which}\\s+time$`, 'i'), ['combobox', 'textbox']);
const descriptionCandidates = (page) =>
  findField(page, /what are the details|event description|description/i, ['textbox'], /what are the details|description/i);
const ticketCandidates = (page) => findField(page, /ticket\s*(link|url)/i);
const timezoneCandidates = (page) => [
  page.getByRole('combobox', { name: /time\s*zone/i }),
  page.getByRole('button', { name: /time\s*zone/i }),
  page.getByLabel(/time\s*zone/i),
  page.getByRole('button', { name: /\b(?:GMT|UTC)\s*[+-]\s*\d/i }),
];

async function ensureInPersonFormat(page) {
  const control = await firstVisible(formatCandidates(page));
  if (control) {
    if (isInPersonLabel(await readElementText(control))) return;
    await control.click({ timeout: ACTION_TIMEOUT_MS });
    const option = await waitForFirstVisible([
      page.getByRole('option', { name: /^in person$/i }),
      page.getByRole('menuitemradio', { name: /^in person$/i }),
      page.getByRole('menuitem', { name: /^in person$/i }),
      page.getByRole('radio', { name: /^in person$/i }),
    ]);
    if (!option) fail('FB_FORMAT_UNAVAILABLE', 'Could not find the "In person" event format option');
    await option.click({ timeout: ACTION_TIMEOUT_MS });
    return;
  }
  const radio = await firstVisible([
    page.getByRole('radio', { name: /^in person$/i }),
    page.getByRole('tab', { name: /^in person$/i }),
    page.getByRole('button', { name: /^in person$/i }),
  ]);
  if (radio) {
    const active = ['aria-checked', 'aria-pressed', 'aria-selected'];
    for (const attr of active) {
      if ((await radio.getAttribute(attr)) === 'true') return;
    }
    await radio.click({ timeout: ACTION_TIMEOUT_MS });
    return;
  }
  if (!(await firstVisible(locationCandidates(page)))) {
    fail('FB_FORMAT_UNAVAILABLE', 'Could not find event format selector or in-person location field');
  }
}

async function waitForVisibleOptions(page) {
  const listbox = page.getByRole('listbox');
  try {
    await listbox.filter({ visible: true }).first().waitFor({ state: 'visible', timeout: SUGGESTION_TIMEOUT_MS });
  } catch {
    return [];
  }
  return allVisible(listbox.getByRole('option'));
}

async function fillDateField(page, which, parsed) {
  const input = await firstVisible(dateCandidates(page, which));
  if (!input) fail('FB_FIELD_MISSING', `Could not locate "${which} date" input`);
  const inputType = await getInputType(input);
  await input.fill(formatDateForInput(parsed, inputType, await readControlValue(input)), { timeout: ACTION_TIMEOUT_MS });
  if (inputType !== 'date') await input.press('Tab', { timeout: ACTION_TIMEOUT_MS });
}

async function fillTimeField(page, which, parsed) {
  const input = await firstVisible(timeCandidates(page, which));
  if (!input) fail('FB_FIELD_MISSING', `Could not locate "${which} time" input`);
  const inputType = await getInputType(input);
  await input.fill(formatTimeForInput(parsed, inputType, await readControlValue(input)), { timeout: ACTION_TIMEOUT_MS });
  const options = await waitForVisibleOptions(page);
  for (const option of options) {
    if (parseDisplayedTime(await readElementText(option)) === parsed.time24) {
      await option.click({ timeout: ACTION_TIMEOUT_MS });
      return;
    }
  }
  if (inputType !== 'time') await input.press('Tab', { timeout: ACTION_TIMEOUT_MS });
}

async function ensureEndFieldsVisible(page) {
  if ((await firstVisible(dateCandidates(page, 'end'))) && (await firstVisible(timeCandidates(page, 'end')))) return;
  const toggle = await firstVisible([
    page.getByRole('button', { name: /^\+?\s*end date and time$/i }),
    page.getByRole('button', { name: /add end date/i }),
  ]);
  if (!toggle) fail('FB_FIELD_MISSING', 'Could not locate End date/time fields or toggle button');
  await toggle.click({ timeout: ACTION_TIMEOUT_MS });
  await waitForFirstVisible(dateCandidates(page, 'end'));
}

async function selectTimezone(page, tzInfo) {
  const control = await firstVisible(timezoneCandidates(page));
  if (!control) fail('FB_TIMEZONE_MISMATCH', 'Could not locate Facebook time zone control');
  const currentText = normalizeLine(await readElementText(control));
  if (matchTimezoneText(currentText, tzInfo) === 'strong') return false;

  await control.click({ timeout: ACTION_TIMEOUT_MS });
  const searchInput = await waitForFirstVisible(
    [
      page.getByRole('dialog').getByRole('combobox'),
      page.getByRole('dialog').getByRole('textbox'),
      page.getByRole('searchbox', { name: /time\s*zone|search/i }),
      page.getByPlaceholder(/search.*time\s*zone|city|time\s*zone/i),
    ],
    SUGGESTION_TIMEOUT_MS
  );
  if (searchInput) await searchInput.fill(tzInfo.city ?? tzInfo.iana, { timeout: ACTION_TIMEOUT_MS });

  const zoneLabel = new RegExp(escapeRegExp(tzInfo.city ?? tzInfo.iana), 'i');
  await waitForFirstVisible([
    page.getByRole('option', { name: zoneLabel }),
    page.getByRole('dialog').getByRole('button', { name: zoneLabel }),
  ], SUGGESTION_TIMEOUT_MS);
  let options = await allVisible(page.getByRole('option'));
  if (options.length === 0) options = await allVisible(page.getByRole('dialog').getByRole('button'));

  const matches = [];
  for (const option of options) {
    const label = normalizeLine(await readElementText(option));
    if (matchTimezoneText(label, tzInfo) === 'strong') {
      const score = hasWord(label, tzInfo.iana) ? 0 : tzInfo.city && hasWord(label, tzInfo.city) ? 1 : 2;
      matches.push({ option, label, score });
    }
  }
  if (matches.length === 0) {
    fail('FB_TIMEZONE_MISMATCH', `No Facebook time zone option matched "${tzInfo.iana}" (current: "${currentText}")`);
  }
  matches.sort((a, b) => a.score - b.score || a.label.length - b.label.length);
  await matches[0].option.click({ timeout: ACTION_TIMEOUT_MS });
  return true;
}

function locationMatches(candidate, requested) {
  const cand = normalizeKey(candidate);
  const req = normalizeKey(requested);
  return Boolean(cand && req && (cand === req || (cand.startsWith(req) && /^(?:$|\s|,|-|\()/.test(cand.slice(req.length)))));
}

function pickLocationOption(entries, requested) {
  const req = normalizeKey(requested);
  const exact = entries.filter((e) => normalizeKey(e.text) === req);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const freeformRe = new RegExp(`^use\\s+["']?${escapeRegExp(req)}["']?$`, 'i');
  const freeform = entries.find((e) => freeformRe.test(e.text));
  if (freeform) return freeform;
  const prefix = entries.filter((e) => locationMatches(e.text, requested));
  return prefix.length === 1 ? prefix[0] : null;
}

async function fillLocation(page, location) {
  const input = await waitForFirstVisible(locationCandidates(page));
  if (!input) fail('FB_FIELD_MISSING', 'Could not locate Location input');
  await input.fill(location, { timeout: ACTION_TIMEOUT_MS });
  const options = await waitForVisibleOptions(page);
  if (options.length === 0) {
    await input.press('Tab', { timeout: ACTION_TIMEOUT_MS });
    return;
  }
  const entries = [];
  for (const option of options) {
    entries.push({ option, text: normalizeLine(await readElementText(option)) });
  }
  const chosen = pickLocationOption(entries, location);
  if (!chosen) fail('FB_LOCATION_MISMATCH', `No Location suggestion matched "${location}"`);
  await chosen.option.click({ timeout: ACTION_TIMEOUT_MS });
}

async function fillTicketUrl(page, ticketUrl) {
  let input = await firstVisible(ticketCandidates(page));
  if (!input) {
    const toggle = await firstVisible([
      page.getByRole('button', { name: /^(?:additional settings|admission|add tickets|add ticket link|tickets)$/i }),
    ]);
    if (toggle) {
      await toggle.click({ timeout: ACTION_TIMEOUT_MS });
      input = await waitForFirstVisible(ticketCandidates(page), SUGGESTION_TIMEOUT_MS);
    }
  }
  if (!input) fail('FB_TICKET_FIELD_MISSING', 'Could not locate Ticket link input after expanding settings');
  await input.fill(ticketUrl, { timeout: ACTION_TIMEOUT_MS });
}

async function getVisibleAlerts(page) {
  const messages = [];
  for (const alert of await allVisible(page.getByRole('alert'))) {
    const text = normalizeLine(await readElementText(alert));
    if (text) messages.push(text);
  }
  return messages;
}

function coverPreviews(page) {
  return [
    page.getByRole('button', { name: /^(?:remove photo|delete photo|edit cover photo|change cover photo|change photo|reposition)$/i }),
    page.getByRole('img', { name: /cover photo preview|event cover photo|cover preview/i }),
  ];
}

async function uploadCover(page, cover) {
  const imageInputs = page.locator('input[type="file"][accept*="image"]');
  const fileInput = (await imageInputs.count()) === 1 ? imageInputs.first() : null;
  if (fileInput) {
    await fileInput.setInputFiles(cover, { timeout: ACTION_TIMEOUT_MS });
  } else {
    const uploadBtn = await firstVisible([
      page.getByRole('button', { name: /^(?:upload cover photo|add cover photo|add photo|upload photo)$/i }),
    ]);
    if (!uploadBtn) fail('FB_COVER_UPLOAD_FAILED', 'Could not locate cover photo file input or upload button');
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: ACTION_TIMEOUT_MS }),
      uploadBtn.click({ timeout: ACTION_TIMEOUT_MS }),
    ]);
    await chooser.setFiles(cover, { timeout: ACTION_TIMEOUT_MS });
  }

  await waitForFirstVisible([...coverPreviews(page), page.getByRole('alert')]);
  const uploadAlert = (await getVisibleAlerts(page)).find((msg) => /upload|photo|image|cover|file|size|format/i.test(msg));
  if (uploadAlert) fail('FB_COVER_UPLOAD_FAILED', `Cover photo upload failed: ${uploadAlert}`);
  if (!(await firstVisible(coverPreviews(page)))) {
    fail('FB_COVER_UPLOAD_FAILED', 'Could not confirm cover photo attachment after upload');
  }
}

async function readbackAndVerify(page, input, state) {
  assertOnCreatePage(page);
  const alerts = await getVisibleAlerts(page);
  if (alerts.length > 0) fail('FB_FORM_ALERT', `Facebook form shows alert: ${alerts[0]}`);

  await verifyHostPage(page, input.pageName);
  const formatControl = await firstVisible(formatCandidates(page));
  if (formatControl && !isInPersonLabel(await readElementText(formatControl))) {
    fail('FB_READBACK_MISMATCH', 'Event format is not set to "In person"');
  }

  const nameInput = await firstVisible(nameCandidates(page));
  const actualName = nameInput ? normalizeLine(await readControlValue(nameInput)) : '';
  if (actualName !== input.name) {
    fail('FB_READBACK_MISMATCH', `Event name readback "${actualName}" does not match "${input.name}"`);
  }

  for (const [which, expected] of [['start', input.start], ['end', input.end]]) {
    const dateInput = await firstVisible(dateCandidates(page, which));
    const rawDate = dateInput ? await readControlValue(dateInput) : '';
    if (parseDisplayedDate(rawDate) !== expected.dateIso) {
      fail('FB_READBACK_MISMATCH', `${which} date readback "${rawDate}" does not match "${expected.dateIso}"`);
    }
    const timeInput = await firstVisible(timeCandidates(page, which));
    const rawTime = timeInput ? await readControlValue(timeInput) : '';
    if (parseDisplayedTime(rawTime) !== expected.time24) {
      fail('FB_READBACK_MISMATCH', `${which} time readback "${rawTime}" does not match "${expected.time24}"`);
    }
  }

  const tzControl = await firstVisible(timezoneCandidates(page));
  const actualTz = tzControl ? normalizeLine(await readElementText(tzControl)) : '';
  const tzMatch = matchTimezoneText(actualTz, input.timezoneInfo);
  if (tzMatch !== 'strong' && !(tzMatch === 'weak' && state.selectedStrongTimezone)) {
    fail('FB_TIMEZONE_MISMATCH', `Time zone readback "${actualTz}" does not match "${input.timezoneInfo.iana}"`);
  }

  const locationInput = await firstVisible(locationCandidates(page));
  const actualLocation = locationInput ? normalizeLine(await readControlValue(locationInput)) : '';
  if (!locationMatches(actualLocation, input.location)) {
    fail('FB_READBACK_MISMATCH', `Location readback "${actualLocation}" does not match "${input.location}"`);
  }

  const descInput = await firstVisible(descriptionCandidates(page));
  const actualDesc = descInput ? normalizeText(await readControlValue(descInput)) : '';
  if (actualDesc !== input.description) {
    fail('FB_READBACK_MISMATCH', 'Description readback does not match expected text');
  }

  if (input.ticketUrl) {
    const ticketInput = await firstVisible(ticketCandidates(page));
    if (!ticketInput) fail('FB_TICKET_FIELD_MISSING', 'Ticket link input missing during readback');
    const rawTicket = normalizeLine(await readControlValue(ticketInput));
    if (normalizeHttpUrl(rawTicket) !== input.ticketUrl) {
      fail('FB_READBACK_MISMATCH', `Ticket link readback "${rawTicket}" does not match "${input.ticketUrl}"`);
    }
  }

  if (input.cover && !(await firstVisible(coverPreviews(page)))) {
    fail('FB_COVER_UPLOAD_FAILED', 'Cover photo is no longer confirmed during readback');
  }
}

async function findSubmitButton(page) {
  const button = await firstVisible([
    page.getByRole('button', { name: /^create event$/i }),
    page.getByRole('button', { name: /^publish$/i }),
  ]);
  if (!button) fail('FB_SUBMIT_UNAVAILABLE', 'Could not locate "Create event" submit button');
  if (!(await button.isEnabled())) fail('FB_SUBMIT_UNAVAILABLE', '"Create event" submit button is disabled');
  return button;
}

export async function openEventForm(page, pageName) {
  await page.goto(CREATE_EVENT_URL, { waitUntil: 'domcontentloaded' });
  assertOnCreatePage(page);

  await verifyHostPage(page, pageName, true);
}

export async function publishEvent(page, event, beforeSubmit) {
  const input = validateInputs(page, event, beforeSubmit);
  await openEventForm(page, input.pageName);
  await ensureInPersonFormat(page);

  const nameInput = await waitForFirstVisible(nameCandidates(page));
  if (!nameInput) fail('FB_FIELD_MISSING', 'Could not locate "Event name" input');
  await nameInput.fill(input.name, { timeout: ACTION_TIMEOUT_MS });

  await fillDateField(page, 'start', input.start);
  await fillTimeField(page, 'start', input.start);
  await ensureEndFieldsVisible(page);
  await fillDateField(page, 'end', input.end);
  await fillTimeField(page, 'end', input.end);

  const selectedStrongTimezone = await selectTimezone(page, input.timezoneInfo);
  await fillLocation(page, input.location);

  const descInput = await firstVisible(descriptionCandidates(page));
  if (!descInput) fail('FB_FIELD_MISSING', 'Could not locate Description input');
  await descInput.click({ timeout: ACTION_TIMEOUT_MS });
  await descInput.fill(input.description, { timeout: ACTION_TIMEOUT_MS });

  if (input.ticketUrl) await fillTicketUrl(page, input.ticketUrl);
  if (input.cover) await uploadCover(page, input.cover);

  await readbackAndVerify(page, input, { selectedStrongTimezone });

  const submitButton = await findSubmitButton(page);
  if (!(await submitButton.isEnabled())) {
    fail('FB_SUBMIT_UNAVAILABLE', '"Create event" button became disabled before click', { submitted: false });
  }

  await beforeSubmit();
  try {
    await submitButton.click({ timeout: ACTION_TIMEOUT_MS });
  } catch (cause) {
    fail('FB_SUBMIT_UNCERTAIN', `Clicking "Create event" failed; outcome is uncertain: ${cause?.message ?? cause}`, {
      submitted: true,
      cause,
    });
  }

  const immediate = canonicalizeEventUrl(page.url());
  if (immediate) return immediate;

  try {
    await page.waitForURL(
      (url) => Boolean(canonicalizeEventUrl(String(url)) || isAuthBlockedUrl(String(url))),
      { timeout: CONFIRM_TIMEOUT_MS }
    );
  } catch (cause) {
    const alerts = await getVisibleAlerts(page).catch(() => []);
    const detail = alerts.length > 0 ? ` (${alerts[0]})` : '';
    fail('FB_CONFIRMATION_FAILED', `Event creation click did not navigate to a canonical event URL${detail}`, {
      submitted: true,
      lastUrl: page.url(),
      cause,
    });
  }

  const confirmedUrl = page.url();
  if (isAuthBlockedUrl(confirmedUrl)) {
    fail('FB_AUTH_REQUIRED', `Redirected to auth page after clicking "Create event" (${confirmedUrl})`, {
      submitted: true,
      lastUrl: confirmedUrl,
    });
  }
  const canonical = canonicalizeEventUrl(confirmedUrl);
  if (!canonical) {
    fail('FB_CONFIRMATION_FAILED', `Post-submit URL is not a canonical event URL: ${confirmedUrl}`, {
      submitted: true,
      lastUrl: confirmedUrl,
    });
  }
  return canonical;
}
