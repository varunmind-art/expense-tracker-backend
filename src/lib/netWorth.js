'use strict';

/**
 * Pure IST (UTC+05:30) Net Worth & Asset Allocation engine.
 * Integer paise arithmetic, zero database calls, zero host-local Date methods.
 */

const { toPaise, fromPaise } = require('./cashflow');
const { monthRangeForInstant } = require('./dateRange');
const { toCivil, fromCivil } = require('./schedule');

const VALID_ASSET_TYPES = [
  'MUTUAL_FUND',
  'STOCK',
  'EPF',
  'PPF',
  'FD',
  'GOLD',
  'REAL_ESTATE',
  'BANK_BALANCE',
  'OTHER',
];

const ASSET_TYPE_LABELS = {
  MUTUAL_FUND: 'Mutual Funds',
  STOCK: 'Stocks & Equity',
  EPF: 'EPF / VPF',
  PPF: 'PPF / NPS',
  FD: 'Fixed Deposits',
  GOLD: 'Gold / SGB',
  REAL_ESTATE: 'Real Estate',
  BANK_BALANCE: 'Bank & Cash',
  OTHER: 'Other Assets',
};

/**
 * Computes complete Net Worth snapshot, asset allocation breakdown, and
 * historical monthly trend from owned assets, active loans, and unpaid card statements.
 */
const computeNetWorthSnapshot = ({
  assets = [],
  loans = [],
  unpaidStatements = [],
  now = new Date(),
  months = 6,
}) => {
  const activeAssets = (assets || []).filter((a) => a && a.isActive !== false);
  const activeLoans = (loans || []).filter((l) => l && l.isActive !== false);

  let totalAssetsPaise = 0;
  let totalInvestedPaise = 0;
  let bankBalancesPaise = 0;
  let investmentAssetsPaise = 0;

  const byTypePaise = Object.create(null);

  for (const asset of activeAssets) {
    const valPaise = Math.max(0, toPaise(asset.currentValue));
    const invPaise = Math.max(0, toPaise(asset.investedAmount ?? asset.currentValue));

    totalAssetsPaise += valPaise;
    totalInvestedPaise += invPaise;
    if (asset.assetType === 'BANK_BALANCE') {
      bankBalancesPaise += valPaise;
    } else {
      investmentAssetsPaise += valPaise;
    }

    const t = VALID_ASSET_TYPES.includes(asset.assetType) ? asset.assetType : 'OTHER';
    byTypePaise[t] = (byTypePaise[t] || 0) + valPaise;
  }

  let loanLiabilitiesPaise = 0;
  for (const loan of activeLoans) {
    loanLiabilitiesPaise += Math.max(0, toPaise(loan.currentPrincipal));
  }

  let cardLiabilitiesPaise = 0;
  for (const stmt of unpaidStatements || []) {
    if (!stmt || stmt.status === 'PAID') continue;
    const billedPaise =
      stmt.amount !== undefined && stmt.amount !== null
        ? toPaise(stmt.amount)
        : toPaise(stmt.totalDue);
    const paidFromTransfers = Array.isArray(stmt.transfers)
      ? stmt.transfers.reduce((sum, t) => sum + Math.max(0, toPaise(t?.amount)), 0)
      : 0;
    const paidPaise =
      stmt.paidAmount !== undefined && stmt.paidAmount !== null
        ? toPaise(stmt.paidAmount)
        : paidFromTransfers;
    const unpaid = Math.max(0, billedPaise - paidPaise);
    cardLiabilitiesPaise += unpaid;
  }

  const totalLiabilitiesPaise = loanLiabilitiesPaise + cardLiabilitiesPaise;
  const netWorthPaise = totalAssetsPaise - totalLiabilitiesPaise;
  const unrealizedGainPaise = totalAssetsPaise - totalInvestedPaise;
  const unrealizedGainPercent =
    totalInvestedPaise > 0
      ? Math.round((unrealizedGainPaise / totalInvestedPaise) * 1000) / 10
      : 0;

  const allocation = Object.entries(byTypePaise)
    .map(([assetType, paise]) => ({
      assetType,
      label: ASSET_TYPE_LABELS[assetType] || assetType,
      value: fromPaise(paise),
      sharePercent:
        totalAssetsPaise > 0 ? Math.round((paise / totalAssetsPaise) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.value - a.value);

  // Build trailing historical monthly series in IST
  const span = Math.max(1, Math.min(24, Number(months) || 6));
  const nowCivil = toCivil(new Date(now));
  const history = [];

  for (let offset = span - 1; offset >= 0; offset -= 1) {
    let y = nowCivil.year;
    let mIdx = nowCivil.monthIndex - offset;
    while (mIdx < 0) {
      mIdx += 12;
      y -= 1;
    }
    const anchor = fromCivil(y, mIdx, 1);
    const range = monthRangeForInstant(anchor);
    const cutoffMs = range.end.getTime();

    let monthAssetsPaise = 0;
    if (offset === 0) {
      monthAssetsPaise = totalAssetsPaise;
    } else {
      for (const asset of activeAssets) {
        const valuations = Array.isArray(asset.valuations) ? asset.valuations : [];
        let picked = null;
        let pickedTime = -Infinity;
        for (const v of valuations) {
          const ts = new Date(v.asOfDate).getTime();
          if (Number.isFinite(ts) && ts < cutoffMs && ts >= pickedTime) {
            picked = v;
            pickedTime = ts;
          }
        }
        if (picked) {
          monthAssetsPaise += Math.max(0, toPaise(picked.value));
        } else {
          const createdTs = asset.createdAt ? new Date(asset.createdAt).getTime() : 0;
          if (!createdTs || createdTs < cutoffMs) {
            monthAssetsPaise += Math.max(0, toPaise(asset.currentValue));
          }
        }
      }
    }

    const monthLiabilitiesPaise = offset === 0 ? totalLiabilitiesPaise : loanLiabilitiesPaise;
    history.push({
      month: range.label,
      assets: fromPaise(monthAssetsPaise),
      liabilities: fromPaise(monthLiabilitiesPaise),
      netWorth: fromPaise(monthAssetsPaise - monthLiabilitiesPaise),
    });
  }

  return {
    netWorth: fromPaise(netWorthPaise),
    totalAssets: fromPaise(totalAssetsPaise),
    investmentAssets: fromPaise(investmentAssetsPaise),
    bankBalances: fromPaise(bankBalancesPaise),
    totalInvested: fromPaise(totalInvestedPaise),
    unrealizedGain: fromPaise(unrealizedGainPaise),
    unrealizedGainPercent,
    totalLiabilities: fromPaise(totalLiabilitiesPaise),
    loanLiabilities: fromPaise(loanLiabilitiesPaise),
    cardLiabilities: fromPaise(cardLiabilitiesPaise),
    assetCount: activeAssets.length,
    loanCount: activeLoans.length,
    allocation,
    history,
  };
};

module.exports = {
  VALID_ASSET_TYPES,
  ASSET_TYPE_LABELS,
  computeNetWorthSnapshot,
};
