'use strict';

const { parseOptionalDate, createRateLimiter } = require('../lib/security');
const { VALID_ASSET_TYPES, computeNetWorthSnapshot } = require('../lib/netWorth');
const { extractTextFromPdfBuffer, parseCasText } = require('../lib/casParser');

const MAX_CAS_PDF_BYTES = 6 * 1024 * 1024;

const parseNonNegativeDecimal = (raw, label) => {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: undefined };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: `${label} must be a non-negative number.` };
  }
  return { ok: true, value: Number(n.toFixed(4)) };
};

const registerNetWorthRoutes = (app, { prisma, authenticateToken }) => {
  const casImportRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 15,
    keyFn: (req) => `cas:${req.user?.id || req.ip || 'unknown'}`,
  });
  // ==========================================
  // 20. NET WORTH & ASSETS (MF / EPF / FD / CAS PDF)
  // ==========================================

  app.get('/api/net-worth', authenticateToken, async (req, res) => {
    try {
      const monthsRaw = Number.parseInt(String(req.query.months || '6'), 10);
      const months = Number.isInteger(monthsRaw) ? Math.max(1, Math.min(24, monthsRaw)) : 6;

      const [assets, loans, unpaidStatements] = await Promise.all([
        prisma.asset.findMany({
          where: { userId: req.user.id, isActive: true },
          include: {
            valuations: {
              orderBy: { asOfDate: 'asc' },
            },
          },
          orderBy: { currentValue: 'desc' },
        }),
        prisma.loan.findMany({
          where: { userId: req.user.id, isActive: true },
          select: { id: true, name: true, loanType: true, lender: true, currentPrincipal: true },
        }),
        prisma.cardStatement.findMany({
          where: {
            userId: req.user.id,
          },
          select: {
            id: true,
            amount: true,
            dueDate: true,
            transfers: {
              where: { status: 'CONFIRMED' },
              select: { amount: true },
            },
          },
        }),
      ]);

      const snapshot = computeNetWorthSnapshot({
        assets,
        loans,
        unpaidStatements,
        months,
      });

      res.json(snapshot);
    } catch (error) {
      console.error('Net worth fetch error:', error);
      res.status(500).json({ error: 'Failed to compute net worth.' });
    }
  });

  app.get('/api/assets', authenticateToken, async (req, res) => {
    try {
      const assets = await prisma.asset.findMany({
        where: { userId: req.user.id },
        include: {
          valuations: {
            orderBy: { asOfDate: 'desc' },
            take: 10,
          },
        },
        orderBy: [{ isActive: 'desc' }, { currentValue: 'desc' }],
      });
      res.json(assets);
    } catch (error) {
      console.error('List assets error:', error);
      res.status(500).json({ error: 'Failed to fetch assets.' });
    }
  });

  app.post('/api/assets', authenticateToken, async (req, res) => {
    try {
      const {
        name,
        assetType,
        institution,
        folioNumber,
        isin,
        units,
        nav,
        investedAmount,
        currentValue,
        asOfDate,
        notes,
      } = req.body || {};

      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (!cleanName || cleanName.length > 140) {
        return res.status(400).json({ error: 'Asset name must be 1–140 characters.' });
      }

      const normType = typeof assetType === 'string' ? assetType.trim().toUpperCase() : '';
      if (!VALID_ASSET_TYPES.includes(normType)) {
        return res.status(400).json({
          error: `assetType must be one of: ${VALID_ASSET_TYPES.join(', ')}.`,
        });
      }

      const parsedVal = parseNonNegativeDecimal(currentValue, 'currentValue');
      if (!parsedVal.ok || parsedVal.value === undefined) {
        return res.status(400).json({ error: parsedVal.error || 'currentValue is required.' });
      }

      const parsedInv = parseNonNegativeDecimal(investedAmount, 'investedAmount');
      if (!parsedInv.ok) {
        return res.status(400).json({ error: parsedInv.error });
      }

      const parsedUnits = parseNonNegativeDecimal(units, 'units');
      if (!parsedUnits.ok) {
        return res.status(400).json({ error: parsedUnits.error });
      }

      const parsedNav = parseNonNegativeDecimal(nav, 'nav');
      if (!parsedNav.ok) {
        return res.status(400).json({ error: parsedNav.error });
      }

      const parsedDate = parseOptionalDate(asOfDate, 'asOfDate');
      if (!parsedDate.ok) {
        return res.status(400).json({ error: parsedDate.error });
      }

      const effectiveDate = parsedDate.value || new Date();
      const valFixed = Number(parsedVal.value.toFixed(2));
      const invFixed =
        parsedInv.value !== undefined ? Number(parsedInv.value.toFixed(2)) : valFixed;

      const created = await prisma.$transaction(async (tx) => {
        return tx.asset.create({
          data: {
            userId: req.user.id,
            name: cleanName,
            assetType: normType,
            institution:
              typeof institution === 'string' && institution.trim()
                ? institution.trim().slice(0, 100)
                : null,
            folioNumber:
              typeof folioNumber === 'string' && folioNumber.trim()
                ? folioNumber.trim().slice(0, 40)
                : null,
            isin:
              typeof isin === 'string' && isin.trim() ? isin.trim().toUpperCase().slice(0, 20) : null,
            units: parsedUnits.value ?? null,
            nav: parsedNav.value ?? null,
            investedAmount: invFixed,
            currentValue: valFixed,
            lastValuedAt: effectiveDate,
            notes: typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 300) : null,
            valuations: {
              create: {
                value: valFixed,
                investedAmount: invFixed,
                units: parsedUnits.value ?? null,
                nav: parsedNav.value ?? null,
                asOfDate: effectiveDate,
                source: 'MANUAL',
              },
            },
          },
          include: {
            valuations: true,
          },
        });
      });

      res.status(201).json(created);
    } catch (error) {
      console.error('Create asset error:', error);
      res.status(500).json({ error: 'Failed to create asset.' });
    }
  });

  app.put('/api/assets/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.asset.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Asset not found.' });
      }

      const {
        name,
        assetType,
        institution,
        folioNumber,
        isin,
        units,
        nav,
        investedAmount,
        currentValue,
        notes,
        isActive,
      } = req.body || {};

      const data = {};
      if (name !== undefined) {
        const clean = typeof name === 'string' ? name.trim() : '';
        if (!clean || clean.length > 140) {
          return res.status(400).json({ error: 'Asset name must be 1–140 characters.' });
        }
        data.name = clean;
      }

      if (assetType !== undefined) {
        const normType = String(assetType).trim().toUpperCase();
        if (!VALID_ASSET_TYPES.includes(normType)) {
          return res.status(400).json({ error: 'Invalid assetType.' });
        }
        data.assetType = normType;
      }

      if (institution !== undefined) {
        data.institution =
          typeof institution === 'string' && institution.trim() ? institution.trim().slice(0, 100) : null;
      }
      if (folioNumber !== undefined) {
        data.folioNumber =
          typeof folioNumber === 'string' && folioNumber.trim() ? folioNumber.trim().slice(0, 40) : null;
      }
      if (isin !== undefined) {
        data.isin =
          typeof isin === 'string' && isin.trim() ? isin.trim().toUpperCase().slice(0, 20) : null;
      }
      if (notes !== undefined) {
        data.notes = typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 300) : null;
      }
      if (isActive !== undefined) {
        data.isActive = Boolean(isActive);
      }

      const parsedVal = parseNonNegativeDecimal(currentValue, 'currentValue');
      if (!parsedVal.ok) return res.status(400).json({ error: parsedVal.error });
      if (parsedVal.value !== undefined) {
        data.currentValue = Number(parsedVal.value.toFixed(2));
        data.lastValuedAt = new Date();
      }

      const parsedInv = parseNonNegativeDecimal(investedAmount, 'investedAmount');
      if (!parsedInv.ok) return res.status(400).json({ error: parsedInv.error });
      if (parsedInv.value !== undefined) data.investedAmount = Number(parsedInv.value.toFixed(2));

      const parsedUnits = parseNonNegativeDecimal(units, 'units');
      if (!parsedUnits.ok) return res.status(400).json({ error: parsedUnits.error });
      if (parsedUnits.value !== undefined) data.units = parsedUnits.value;

      const parsedNav = parseNonNegativeDecimal(nav, 'nav');
      if (!parsedNav.ok) return res.status(400).json({ error: parsedNav.error });
      if (parsedNav.value !== undefined) data.nav = parsedNav.value;

      const updated = await prisma.$transaction(async (tx) => {
        const asset = await tx.asset.update({
          where: { id: existing.id },
          data,
        });
        if (parsedVal.value !== undefined && Number(existing.currentValue) !== data.currentValue) {
          await tx.assetValuation.create({
            data: {
              assetId: existing.id,
              value: data.currentValue,
              investedAmount: data.investedAmount ?? existing.investedAmount,
              units: data.units ?? existing.units,
              nav: data.nav ?? existing.nav,
              asOfDate: new Date(),
              source: 'MANUAL',
            },
          });
        }
        return tx.asset.findUnique({
          where: { id: asset.id },
          include: { valuations: { orderBy: { asOfDate: 'desc' }, take: 10 } },
        });
      });

      res.json(updated);
    } catch (error) {
      console.error('Update asset error:', error);
      res.status(500).json({ error: 'Failed to update asset.' });
    }
  });

  app.delete('/api/assets/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.asset.findFirst({
        where: { id: req.params.id, userId: req.user.id },
        select: { id: true },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Asset not found.' });
      }
      await prisma.asset.delete({ where: { id: existing.id } });
      res.json({ message: 'Asset deleted.' });
    } catch (error) {
      console.error('Delete asset error:', error);
      res.status(500).json({ error: 'Failed to delete asset.' });
    }
  });

  app.post('/api/assets/:id/valuations', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.asset.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Asset not found.' });
      }

      const { value, investedAmount, units, nav, asOfDate } = req.body || {};
      const parsedVal = parseNonNegativeDecimal(value, 'value');
      if (!parsedVal.ok || parsedVal.value === undefined) {
        return res.status(400).json({ error: parsedVal.error || 'value is required.' });
      }

      const parsedInv = parseNonNegativeDecimal(investedAmount, 'investedAmount');
      if (!parsedInv.ok) return res.status(400).json({ error: parsedInv.error });

      const parsedUnits = parseNonNegativeDecimal(units, 'units');
      if (!parsedUnits.ok) return res.status(400).json({ error: parsedUnits.error });

      const parsedNav = parseNonNegativeDecimal(nav, 'nav');
      if (!parsedNav.ok) return res.status(400).json({ error: parsedNav.error });

      const parsedDate = parseOptionalDate(asOfDate, 'asOfDate');
      if (!parsedDate.ok) return res.status(400).json({ error: parsedDate.error });

      const effectiveDate = parsedDate.value || new Date();
      const valFixed = Number(parsedVal.value.toFixed(2));
      const invFixed =
        parsedInv.value !== undefined ? Number(parsedInv.value.toFixed(2)) : undefined;

      const updatedAsset = await prisma.$transaction(async (tx) => {
        await tx.assetValuation.create({
          data: {
            assetId: existing.id,
            value: valFixed,
            investedAmount: invFixed ?? existing.investedAmount,
            units: parsedUnits.value ?? existing.units,
            nav: parsedNav.value ?? existing.nav,
            asOfDate: effectiveDate,
            source: 'MANUAL',
          },
        });
        return tx.asset.update({
          where: { id: existing.id },
          data: {
            currentValue: valFixed,
            ...(invFixed !== undefined && { investedAmount: invFixed }),
            ...(parsedUnits.value !== undefined && { units: parsedUnits.value }),
            ...(parsedNav.value !== undefined && { nav: parsedNav.value }),
            lastValuedAt: effectiveDate,
          },
          include: {
            valuations: { orderBy: { asOfDate: 'desc' }, take: 10 },
          },
        });
      });

      res.status(201).json(updatedAsset);
    } catch (error) {
      console.error('Add valuation error:', error);
      res.status(500).json({ error: 'Failed to record valuation snapshot.' });
    }
  });

  app.post('/api/assets/import/cas', authenticateToken, casImportRateLimiter, async (req, res) => {
    try {
      const { casText, pdfBase64, preview } = req.body || {};
      let rawText = typeof casText === 'string' ? casText : '';

      if (typeof pdfBase64 === 'string' && pdfBase64.trim()) {
        const cleanB64 = pdfBase64.replace(/^data:application\/pdf;base64,/i, '').trim();
        const buf = Buffer.from(cleanB64, 'base64');
        if (buf.length > MAX_CAS_PDF_BYTES) {
          return res.status(413).json({ error: 'CAS PDF exceeds maximum 6 MB limit.' });
        }
        const extracted = extractTextFromPdfBuffer(buf);
        if (!extracted.ok) {
          return res.status(400).json({ error: extracted.error });
        }
        rawText = extracted.text;
      }

      if (!rawText.trim()) {
        return res.status(400).json({ error: 'Provide either a CAS PDF file or CAS statement text.' });
      }

      const parsed = parseCasText(rawText);
      if (preview === true) {
        return res.json({ preview: true, ...parsed });
      }

      if (parsed.holdings.length === 0) {
        return res.status(400).json({
          error: parsed.warnings[0] || 'No mutual fund holdings found in the statement.',
        });
      }

      let importedCount = 0;
      let updatedCount = 0;

      const persisted = await prisma.$transaction(async (tx) => {
        const out = [];
        for (const h of parsed.holdings) {
          const matchWhere = h.isin
            ? {
                userId: req.user.id,
                isin: h.isin,
                ...(h.folioNumber ? { folioNumber: h.folioNumber } : {}),
              }
            : {
                userId: req.user.id,
                name: h.name,
                ...(h.folioNumber ? { folioNumber: h.folioNumber } : {}),
              };

          const existing = await tx.asset.findFirst({ where: matchWhere });
          const asOf = h.asOfDate ? new Date(h.asOfDate) : new Date();

          if (existing) {
            const updated = await tx.asset.update({
              where: { id: existing.id },
              data: {
                currentValue: h.currentValue,
                investedAmount: h.investedAmount,
                units: h.units,
                nav: h.nav,
                lastValuedAt: asOf,
                isActive: true,
              },
            });
            await tx.assetValuation.create({
              data: {
                assetId: existing.id,
                value: h.currentValue,
                investedAmount: h.investedAmount,
                units: h.units,
                nav: h.nav,
                asOfDate: asOf,
                source: 'CAS_PDF',
              },
            });
            updatedCount += 1;
            out.push(updated);
          } else {
            const created = await tx.asset.create({
              data: {
                userId: req.user.id,
                name: h.name,
                assetType: 'MUTUAL_FUND',
                institution: h.institution,
                folioNumber: h.folioNumber,
                isin: h.isin,
                units: h.units,
                nav: h.nav,
                investedAmount: h.investedAmount,
                currentValue: h.currentValue,
                lastValuedAt: asOf,
                valuations: {
                  create: {
                    value: h.currentValue,
                    investedAmount: h.investedAmount,
                    units: h.units,
                    nav: h.nav,
                    asOfDate: asOf,
                    source: 'CAS_PDF',
                  },
                },
              },
            });
            importedCount += 1;
            out.push(created);
          }
        }
        return out;
      });

      res.status(201).json({
        importedCount,
        updatedCount,
        summary: parsed.summary,
        holdings: persisted,
      });
    } catch (error) {
      console.error('CAS import error:', error);
      res.status(500).json({ error: 'Failed to import CAS statement.' });
    }
  });
};

module.exports = { registerNetWorthRoutes };
