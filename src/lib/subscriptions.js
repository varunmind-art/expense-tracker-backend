'use strict';

/**
 * Pure, zero-DB, IST (UTC+05:30) Subscription & Anomaly Radar engine.
 * Detects unregistered recurring charges, silent subscription price hikes
 * (>10%), and duplicate charges within 48 hours.
 */

const { daysInMonth, toCivil, fromCivil, periodKey, startOfAppDay } = require('./schedule');
const { toPaise, fromPaise } = require('./cashflow');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 180;
const DEFAULT_DUPLICATE_LOOKBACK_DAYS = 30;
const DUPLICATE_WINDOW_MS = 48 * 60 * 60 * 1000;
const PRICE_HIKE_THRESHOLD_PCT = 10;

const medianOf = (values) => {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const classifyCadence = (points) => {
  if (points.length < 2) return null;

  const intervals = [];
  for (let i = 1; i < points.length; i += 1) {
    const days = Math.round((points[i].dayMs - points[i - 1].dayMs) / MS_PER_DAY);
    intervals.push(days);
  }
  const med = medianOf(intervals);
  const ratioIn = (min, max) =>
    intervals.filter((d) => d >= min && d <= max).length / intervals.length;

  if (points.length >= 3 && med >= 6 && med <= 8 && ratioIn(5, 9) >= 0.7) {
    return 'WEEKLY';
  }
  if (med >= 26 && med <= 35 && ratioIn(25, 36) >= 0.7) {
    return 'MONTHLY';
  }
  if (med >= 84 && med <= 97 && ratioIn(82, 99) >= 0.7) {
    return 'QUARTERLY';
  }
  if (med >= 355 && med <= 375 && ratioIn(350, 380) >= 0.7) {
    return 'YEARLY';
  }
  return null;
};

const hasConsistentAmounts = (points) => {
  if (points.length < 2) return false;
  if (points.length === 2) {
    const a1 = points[0].amountPaise;
    const a2 = points[1].amountPaise;
    const maxA = Math.max(a1, a2);
    return maxA > 0 && Math.abs(a2 - a1) / maxA <= 0.35;
  }

  let consistentPairs = 0;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1].amountPaise;
    const curr = points[i].amountPaise;
    const maxA = Math.max(prev, curr);
    if (maxA > 0 && Math.abs(curr - prev) / maxA <= 0.3) {
      consistentPairs += 1;
    }
  }
  return consistentPairs >= Math.ceil((points.length - 1) * 0.7);
};

const addMonthsClamped = (instant, months) => {
  const civil = toCivil(instant);
  const target = new Date(Date.UTC(civil.year, civil.monthIndex + months, 1));
  const targetYear = target.getUTCFullYear();
  const targetMonthIndex = target.getUTCMonth();
  const clampedDay = Math.min(civil.day, daysInMonth(targetYear, targetMonthIndex));
  return fromCivil(targetYear, targetMonthIndex, clampedDay);
};

const estimateNextExpectedDate = (latestInstant, cadence) => {
  if (cadence === 'WEEKLY') {
    const civil = toCivil(latestInstant);
    return periodKey(fromCivil(civil.year, civil.monthIndex, civil.day + 7));
  }
  if (cadence === 'MONTHLY') {
    return periodKey(addMonthsClamped(latestInstant, 1));
  }
  if (cadence === 'QUARTERLY') {
    return periodKey(addMonthsClamped(latestInstant, 3));
  }
  if (cadence === 'YEARLY') {
    return periodKey(addMonthsClamped(latestInstant, 12));
  }
  return null;
};

const monthlyEquivalentPaiseFor = (amountPaise, cadence) => {
  if (cadence === 'WEEKLY') return Math.round((amountPaise * 52) / 12);
  if (cadence === 'MONTHLY') return amountPaise;
  if (cadence === 'QUARTERLY') return Math.round(amountPaise / 3);
  if (cadence === 'YEARLY') return Math.round(amountPaise / 12);
  return amountPaise;
};

const annualizedMultiplierFor = (cadence) => {
  if (cadence === 'WEEKLY') return 52;
  if (cadence === 'MONTHLY') return 12;
  if (cadence === 'QUARTERLY') return 4;
  if (cadence === 'YEARLY') return 1;
  return 12;
};

/**
 * Analyze historical expenses for unregistered recurring subscriptions, silent
 * price hikes, and 48-hour duplicate charges.
 */
const analyzeSubscriptionsAndAnomalies = ({
  expenses = [],
  recurringRules = [],
  merchants = [],
  now = new Date(),
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  duplicateLookbackDays = DEFAULT_DUPLICATE_LOOKBACK_DAYS,
  priceHikeThresholdPct = PRICE_HIKE_THRESHOLD_PCT,
} = {}) => {
  const todayStart = startOfAppDay(now);
  if (!todayStart) {
    throw new Error('Invalid now instant.');
  }
  const todayCivil = toCivil(todayStart);

  const safeLookback =
    Number.isInteger(lookbackDays) && lookbackDays >= 1 ? lookbackDays : DEFAULT_LOOKBACK_DAYS;
  const safeDupLookback =
    Number.isInteger(duplicateLookbackDays) && duplicateLookbackDays >= 1
      ? duplicateLookbackDays
      : DEFAULT_DUPLICATE_LOOKBACK_DAYS;

  const lookbackStart = fromCivil(
    todayCivil.year,
    todayCivil.monthIndex,
    todayCivil.day - safeLookback
  );
  const windowEnd = fromCivil(todayCivil.year, todayCivil.monthIndex, todayCivil.day + 1);
  const duplicateCutoff = fromCivil(
    todayCivil.year,
    todayCivil.monthIndex,
    todayCivil.day - safeDupLookback
  );

  const aliasMap = new Map();
  for (const m of Array.isArray(merchants) ? merchants : []) {
    if (!m || typeof m.name !== 'string' || !m.name.trim()) continue;
    const canonical = m.name.trim();
    aliasMap.set(canonical.toLowerCase(), canonical);
    if (Array.isArray(m.aliases)) {
      for (const alias of m.aliases) {
        if (typeof alias === 'string' && alias.trim()) {
          aliasMap.set(alias.trim().toLowerCase(), canonical);
        }
      }
    }
  }

  const resolveMerchantName = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    return aliasMap.get(trimmed.toLowerCase()) || trimmed;
  };

  const validExpenses = [];
  for (const row of Array.isArray(expenses) ? expenses : []) {
    if (!row || row.type === 'SAVINGS') continue;
    const canonicalMerchant = resolveMerchantName(row.merchant);
    if (!canonicalMerchant) continue;
    if (!row.date) continue;
    const instant = new Date(row.date);
    if (Number.isNaN(instant.getTime())) continue;
    if (instant.getTime() < lookbackStart.getTime() || instant.getTime() >= windowEnd.getTime()) {
      continue;
    }
    const amountPaise = toPaise(row.amount);
    if (amountPaise <= 0) continue;

    validExpenses.push({
      id: row.id || null,
      merchant: canonicalMerchant,
      merchantKey: canonicalMerchant.toLowerCase(),
      amountPaise,
      date: instant,
      dateKey: periodKey(instant),
      dayMs: startOfAppDay(instant).getTime(),
      note: row.note || null,
      paymentChannel: row.paymentChannel || null,
      categoryId: row.category?.id || row.categoryId || null,
      categoryName: row.category?.name || null,
    });
  }

  validExpenses.sort((a, b) => a.date.getTime() - b.date.getTime());

  const byMerchant = new Map();
  for (const exp of validExpenses) {
    const bucket = byMerchant.get(exp.merchantKey) || {
      merchant: exp.merchant,
      items: [],
    };
    bucket.items.push(exp);
    byMerchant.set(exp.merchantKey, bucket);
  }

  const activeRules = (Array.isArray(recurringRules) ? recurringRules : []).filter(
    (r) => r && r.isActive !== false && typeof r.description === 'string'
  );

  const detectedSubscriptions = [];
  const priceHikes = [];

  for (const [merchantKey, group] of byMerchant.entries()) {
    const items = group.items;
    if (items.length < 2) continue;

    // Collapse near-duplicate bursts (< 5 days apart with identical amount) before measuring cadence.
    const points = [];
    for (const item of items) {
      const prev = points[points.length - 1];
      if (
        prev &&
        item.dayMs - prev.dayMs < 5 * MS_PER_DAY &&
        item.amountPaise === prev.amountPaise
      ) {
        continue;
      }
      points.push(item);
    }

    const cadence = classifyCadence(points);
    if (!cadence || !hasConsistentAmounts(points)) continue;

    const latestPoint = points[points.length - 1];
    const previousPoint = points[points.length - 2];
    const latestPaise = latestPoint.amountPaise;

    const matchingRule = activeRules.find((rule) => {
      const descLower = rule.description.trim().toLowerCase();
      if (!descLower) return false;
      const nameMatches =
        descLower.includes(merchantKey) || merchantKey.includes(descLower);
      if (!nameMatches) return false;
      const rulePaise = toPaise(rule.amount);
      const maxA = Math.max(rulePaise, latestPaise);
      return maxA > 0 && Math.abs(rulePaise - latestPaise) / maxA <= 0.25;
    });

    const isRegistered = Boolean(matchingRule);
    const monthlyEquivPaise = monthlyEquivalentPaiseFor(latestPaise, cadence);
    const annualizedPaise = monthlyEquivPaise * 12;

    const sub = {
      merchant: group.merchant,
      cadence,
      latestAmount: fromPaise(latestPaise),
      averageAmount: fromPaise(
        Math.round(points.reduce((s, p) => s + p.amountPaise, 0) / points.length)
      ),
      monthlyEquivalent: fromPaise(monthlyEquivPaise),
      annualizedCost: fromPaise(annualizedPaise),
      occurrences: points.length,
      lastChargedDate: latestPoint.dateKey,
      nextExpectedDate: estimateNextExpectedDate(latestPoint.date, cadence),
      categoryId: latestPoint.categoryId,
      categoryName: latestPoint.categoryName,
      confidence: points.length >= 3 ? 'HIGH' : 'MEDIUM',
      isRegistered,
      ...(matchingRule ? { recurringRuleId: matchingRule.id } : {}),
    };

    detectedSubscriptions.push(sub);

    const prevPaise = previousPoint.amountPaise;
    if (prevPaise > 0 && latestPaise > prevPaise) {
      const increasePct = ((latestPaise - prevPaise) / prevPaise) * 100;
      if (increasePct > priceHikeThresholdPct) {
        const diffPaise = latestPaise - prevPaise;
        priceHikes.push({
          merchant: group.merchant,
          cadence,
          previousAmount: fromPaise(prevPaise),
          latestAmount: fromPaise(latestPaise),
          increaseAmount: fromPaise(diffPaise),
          increasePct: Number(increasePct.toFixed(1)),
          previousDate: previousPoint.dateKey,
          latestDate: latestPoint.dateKey,
          categoryName: latestPoint.categoryName,
          annualizedExtraCost: fromPaise(diffPaise * annualizedMultiplierFor(cadence)),
          isRegistered,
        });
      }
    }
  }

  detectedSubscriptions.sort((a, b) => b.monthlyEquivalent - a.monthlyEquivalent);
  priceHikes.sort((a, b) => b.increasePct - a.increasePct);
  const unregisteredSubscriptions = detectedSubscriptions.filter((s) => !s.isRegistered);

  // Detector C: Duplicate charges within 48 hours
  const dupGroups = new Map();
  for (const exp of validExpenses) {
    if (exp.date.getTime() < duplicateCutoff.getTime()) continue;
    const key = `${exp.merchantKey}|${exp.amountPaise}`;
    const bucket = dupGroups.get(key) || [];
    bucket.push(exp);
    dupGroups.set(key, bucket);
  }

  const duplicateCharges = [];
  for (const bucket of dupGroups.values()) {
    if (bucket.length < 2) continue;
    for (let i = 1; i < bucket.length; i += 1) {
      const first = bucket[i - 1];
      const second = bucket[i];
      if (first.id && second.id && first.id === second.id) continue;
      const diffMs = second.date.getTime() - first.date.getTime();
      if (diffMs >= 0 && diffMs <= DUPLICATE_WINDOW_MS) {
        duplicateCharges.push({
          merchant: second.merchant,
          amount: fromPaise(second.amountPaise),
          hoursApart: Number((diffMs / (60 * 60 * 1000)).toFixed(1)),
          firstExpense: {
            id: first.id,
            date: first.date.toISOString(),
            dateKey: first.dateKey,
            note: first.note,
            paymentChannel: first.paymentChannel,
          },
          secondExpense: {
            id: second.id,
            date: second.date.toISOString(),
            dateKey: second.dateKey,
            note: second.note,
            paymentChannel: second.paymentChannel,
          },
        });
      }
    }
  }

  duplicateCharges.sort((a, b) =>
    a.secondExpense.date < b.secondExpense.date
      ? 1
      : a.secondExpense.date > b.secondExpense.date
        ? -1
        : 0
  );

  const estimatedMonthlySpendPaise = detectedSubscriptions.reduce(
    (sum, s) => sum + toPaise(s.monthlyEquivalent),
    0
  );
  const unregisteredMonthlySpendPaise = unregisteredSubscriptions.reduce(
    (sum, s) => sum + toPaise(s.monthlyEquivalent),
    0
  );

  return {
    asOf: new Date(now).toISOString(),
    lookbackDays: safeLookback,
    duplicateLookbackDays: safeDupLookback,
    summary: {
      detectedCount: detectedSubscriptions.length,
      unregisteredCount: unregisteredSubscriptions.length,
      estimatedMonthlySpend: fromPaise(estimatedMonthlySpendPaise),
      unregisteredMonthlySpend: fromPaise(unregisteredMonthlySpendPaise),
      priceHikeCount: priceHikes.length,
      duplicateChargeCount: duplicateCharges.length,
    },
    unregisteredSubscriptions,
    detectedSubscriptions,
    priceHikes,
    duplicateCharges,
  };
};

module.exports = {
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_DUPLICATE_LOOKBACK_DAYS,
  DUPLICATE_WINDOW_MS,
  PRICE_HIKE_THRESHOLD_PCT,
  analyzeSubscriptionsAndAnomalies,
};
