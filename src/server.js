'use strict';

// src/server.js — Express application entrypoint & router composition.
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { PrismaClient } = require('@prisma/client');
const nodemailer = require('nodemailer');
const cron = require('node-cron');

const {
  securityHeaders,
  buildCorsOptions,
  createRateLimiter,
} = require('./lib/security');
const { createDomainHelpers } = require('./lib/domain-helpers');
const { createCategorizationService } = require('./lib/categorization-service');
const { createAuthenticateToken } = require('./middleware/authenticate');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

const { registerAuthRoutes } = require('./routes/auth');
const { registerExpenseRoutes } = require('./routes/expenses');
const { registerMerchantRoutes } = require('./routes/merchants');
const { registerAccountRoutes } = require('./routes/accounts');
const { registerIncomeRoutes } = require('./routes/incomes');
const { registerCategoryRoutes } = require('./routes/categories');
const { registerRecurringRoutes } = require('./routes/recurring');
const { registerGmailRoutes } = require('./routes/gmail');
const { registerLoanRoutes } = require('./routes/loans');
const { registerPaymentModeRoutes } = require('./routes/paymentModes');
const { registerInsightsRoutes } = require('./routes/insights');
const { registerCategorizationRoutes } = require('./routes/categorization');
const { registerBillRoutes } = require('./routes/bills');
const { registerSplitsAndWatchlistsRoutes } = require('./routes/splitsAndWatchlists');
const { registerGoalRoutes } = require('./routes/goals');
const { registerNetWorthRoutes } = require('./routes/netWorth');
const { registerCopilotRoutes } = require('./routes/copilot');

const prisma = new PrismaClient();
const app = express();
const PORT = process.env.PORT || 5001;

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeaders);
app.use(cors(buildCorsOptions(process.env)));
app.use(express.json({ limit: '10mb' }));

const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 25,
});

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_APP_PASSWORD,
  },
});

const authenticateToken = createAuthenticateToken(prisma);
const helpers = createDomainHelpers(prisma);
const categorization = createCategorizationService(prisma, helpers);

const deps = {
  prisma,
  authenticateToken,
  authRateLimiter,
  transporter,
  helpers,
  categorization,
};

// Mount modular domain routers
registerAuthRoutes(app, deps);
registerExpenseRoutes(app, deps);
registerMerchantRoutes(app, deps);
registerAccountRoutes(app, deps);
registerIncomeRoutes(app, deps);
registerCategoryRoutes(app, deps);
const { processRecurringExpenses } = registerRecurringRoutes(app, deps);
registerGmailRoutes(app, deps);
registerLoanRoutes(app, deps);
registerPaymentModeRoutes(app, deps);
registerInsightsRoutes(app, deps);
registerCategorizationRoutes(app, deps);
const { processUpcomingBillAlerts } = registerBillRoutes(app, deps);
registerSplitsAndWatchlistsRoutes(app, deps);
registerGoalRoutes(app, deps);
registerNetWorthRoutes(app, deps);
registerCopilotRoutes(app, deps);

// Liveness & readiness probes
app.get('/ping', (_req, res) =>
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  })
);

app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({
      status: 'ok',
      db: 'connected',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Health check failed:', error.message);
    res.status(503).json({
      status: 'error',
      db: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }
});

// Centralized JSON 404 & error handler (must be registered after all routes)
app.use(notFoundHandler);
app.use(errorHandler);

// P0-7 integration testing: schedulers must not start when the module is merely
// imported by a test, and a test may disable them explicitly.
const SCHEDULERS_DISABLED = process.env.DISABLE_SCHEDULERS === 'true';

if (!SCHEDULERS_DISABLED) {
  cron.schedule('30 18 * * *', processRecurringExpenses);
  cron.schedule('30 3 * * *', processUpcomingBillAlerts);
  setTimeout(processRecurringExpenses, 10000);
}

const START_SERVER = require.main === module;

if (START_SERVER) {
  const server = app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Email configured for: ${process.env.EMAIL_USER}`);
    console.log('Recurring job scheduled daily at 18:30 UTC (00:00 IST).');
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}. Shutting down gracefully...`);
    server.close(async () => {
      try {
        await prisma.$disconnect();
      } catch (err) {
        console.error('Error disconnecting Prisma:', err);
      } finally {
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = {
  app,
  prisma,
  processRecurringExpenses,
  processUpcomingBillAlerts,
};
