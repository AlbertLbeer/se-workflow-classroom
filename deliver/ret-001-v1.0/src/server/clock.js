'use strict';

/**
 * Controllable UTC millisecond clock.
 *
 * Returns a callable function `() => Date` (matching all RET-001 services and
 * SimulatedPaymentProvider) with helper methods attached for testing and demo control.
 */
const STRICT_UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

function parseStrictUtcIso(value) {
  if (typeof value !== 'string') {
    throw new RangeError('ISO timestamp must be a UTC string ending in Z');
  }
  const m = STRICT_UTC_ISO_RE.exec(value);
  if (!m) {
    throw new RangeError(`Invalid UTC ISO-8601 timestamp (must end in Z): ${value}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const millis = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Invalid UTC ISO-8601 timestamp: ${value}`);
  }
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
    || check.getUTCMilliseconds() !== millis
  ) {
    throw new RangeError(`Invalid calendar date in UTC ISO-8601 timestamp: ${value}`);
  }
  return ms;
}

function validateNonNegativeFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} requires a finite non-negative number`);
  }
  return value;
}

function parseIsoOrMs(value) {
  if (value === undefined) return Date.now();
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw new RangeError('Invalid Date passed to clock');
    return ms;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('Invalid timestamp passed to clock');
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    return parseStrictUtcIso(value);
  }
  throw new TypeError('Clock value must be Date, number, UTC ISO string, or undefined');
}

function createClock(initial) {
  let initialMs = parseIsoOrMs(initial);
  let currentMs = initialMs;

  const clock = function getCurrentDate() {
    return new Date(currentMs);
  };

  clock.now = () => currentMs;
  clock.iso = () => new Date(currentMs).toISOString();

  clock.advanceMs = (ms) => {
    validateNonNegativeFinite(ms, 'advanceMs');
    const delta = Math.trunc(ms);
    if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(currentMs + delta)) {
      throw new RangeError('advanceMs overflow');
    }
    currentMs += delta;
    return currentMs;
  };

  clock.advanceHours = (hours) => {
    validateNonNegativeFinite(hours, 'advanceHours');
    const ms = Math.round(hours * 60 * 60 * 1000);
    if (!Number.isSafeInteger(ms)) throw new RangeError('advanceHours overflow');
    return clock.advanceMs(ms);
  };

  clock.advanceDays = (days) => {
    validateNonNegativeFinite(days, 'advanceDays');
    const ms = Math.round(days * 24 * 60 * 60 * 1000);
    if (!Number.isSafeInteger(ms)) throw new RangeError('advanceDays overflow');
    return clock.advanceMs(ms);
  };

  clock.setIso = (iso) => {
    currentMs = parseStrictUtcIso(iso);
    return currentMs;
  };

  clock.reset = (iso) => {
    if (iso !== undefined) initialMs = parseStrictUtcIso(iso);
    currentMs = initialMs;
    return currentMs;
  };

  clock.snapshot = () => ({ initialMs, currentMs });

  clock.restore = (snap) => {
    if (!snap || typeof snap !== 'object') throw new TypeError('Invalid clock snapshot');
    if (Number.isFinite(snap.initialMs)) initialMs = Math.trunc(snap.initialMs);
    if (Number.isFinite(snap.currentMs)) currentMs = Math.trunc(snap.currentMs);
    return currentMs;
  };

  return clock;
}

module.exports = { createClock, parseStrictUtcIso };
