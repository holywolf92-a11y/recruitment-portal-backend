import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import { validateEnv } from './config/env';
import { supabaseAdminClient } from './config/database';
import routes from './routes';
import { errorHandler, createLogger } from './utils/errorHandling';
import { isHostingerImapConfigured } from './services/hostingerMailboxService';
import { startHeapWatcher } from './utils/heapWatcher';

dotenv.config();
validateEnv();

const logger = createLogger('Server');

function isHistoricalGmailBackfillEnabled(): boolean {
  return process.env.RUN_GMAIL_HISTORICAL_BACKFILL === 'true';
}

logger.info('Environment variables loaded', {
  supabaseUrl: process.env.SUPABASE_URL ? 'loaded' : 'missing',
  supabaseKey: process.env.SUPABASE_ANON_KEY ? 'loaded' : 'missing',
  port: process.env.PORT
});

try {
  const app = express();
  const PORT = parseInt(process.env.PORT || '1000', 10);
  
  // Email feature fix: Ensure JSON middleware is properly configured

  app.use(helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    crossOriginEmbedderPolicy: false, // Disable COEP to allow CORS
  }));
  app.use(cors({
    origin: '*', // Allow all origins
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-HMAC-Signature'],
    credentials: false,
  }));

  // Handle preflight OPTIONS requests explicitly
  app.options('*', cors());

  // Parse JSON bodies - MUST come before routes.
  // File uploads go through multer (multipart) with their own size limits, so
  // JSON/urlencoded bodies only carry API data. Cap them well below the 512MB
  // container heap so a single large (or malicious) body can't spike toward OOM.
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // Increase request timeout for file uploads (5 minutes)
  app.use((req, res, next) => {
    req.setTimeout(300000, () => {
      if (!res.headersSent) {
        res.status(408).json({ error: 'Request timeout' });
      }
    });
    next();
  });

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  // Railway/K8s liveness probe — same payload, alternate path so probes can
  // hit /healthz without rerouting and without burning an auth token.
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', ts: new Date().toISOString() }));

  app.get('/health/supabase', async (_req, res) => {
    try {
      const supabase = supabaseAdminClient();
      // Lightweight connectivity/permission check. Avoid returning any data.
      const { error } = await supabase
        .from('candidates')
        .select('id', { head: true, count: 'exact' })
        .limit(1);

      if (error) {
        return res.status(500).json({
          status: 'error',
          service: 'supabase',
          message: error.message,
          code: error.code || null
        });
      }

      return res.json({ status: 'ok', service: 'supabase' });
    } catch (err: any) {
      return res.status(500).json({
        status: 'error',
        service: 'supabase',
        message: err?.message || 'Unknown error'
      });
    }
  });

  logger.info('Loading routes...');
  app.use('/api', routes);
  logger.info('Routes loaded successfully');

  // Global error handler
  app.use(errorHandler);

  app.listen(PORT, '0.0.0.0', () => {
    logger.info(`Server listening on port ${PORT}`);

    // Log email provider status (all outbound email is sent as cv@falishamanpower.com)
    import('./services/emailService').then(({ getEmailProvider, isEmailSendingDisabled }) => {
      const provider = getEmailProvider();
      if (isEmailSendingDisabled()) {
        logger.warn('Email sending: DISABLED (EMAIL_SENDING_DISABLED=true) — no email will be sent');
      } else if (provider === 'none') {
        logger.warn('Email provider: NOT configured — set CV_SMTP_PASSWORD (Google app password for cv@falishamanpower.com)');
      } else {
        logger.info(`Email provider: ${provider} (from cv@falishamanpower.com)`);
      }
    }).catch(() => undefined);

    import('./workers/hostingerPollingWorker').then(({ ensureHostingerPollingStarted, getHostingerPollingIntervalMinutes, isHostingerPollingEnabled }) => {
      if (!isHostingerPollingEnabled()) {
        logger.info('Hostinger mailbox polling worker disabled');
        return;
      }

      if (!isHostingerImapConfigured()) {
        logger.warn('Hostinger mailbox polling enabled but IMAP credentials are missing; polling disabled');
        return;
      }

      ensureHostingerPollingStarted(getHostingerPollingIntervalMinutes()).catch((err) => {
        logger.error('Failed to start Hostinger mailbox polling', err);
      });
    }).catch((err) => logger.error('Failed to load Hostinger mailbox polling worker', err));

    // IMAP CV intake mailboxes (info@ etc.) — read-only, checkpointed, single runner via DB lock
    import('./workers/mailboxIntakePollingWorker').then(({ startIntakeMailboxPolling }) => {
      const started = startIntakeMailboxPolling();
      logger.info('IMAP intake mailbox polling', { started });
    }).catch((err) => logger.error('Failed to load IMAP intake mailbox polling worker', err));

    // Nightly automatic recruiter-lead sweep (fixes leads going stale between
    // manual "Run sweep now" clicks). Gate with RUN_LEAD_SWEEP=false.
    import('./workers/leadSweepScheduler').then(({ startLeadSweepScheduler }) => {
      startLeadSweepScheduler()
        .then((started) => logger.info('Lead sweep scheduler', { started }))
        .catch((err) => logger.error('Lead sweep scheduler failed to start', err));
    }).catch((err) => logger.error('Failed to load lead sweep scheduler', err));

    // WhatsApp automatic replies: one per customer turn, after a short wait for the rest of a
    // burst. Runs here (not in the worker service) so it deploys with the API. WHATSAPP_TURN_WORKER=off stops it.
    import('./services/whatsappAssistant/turnService').then(({ startWhatsAppTurnWorker }) => {
      logger.info('WhatsApp turn worker', { started: startWhatsAppTurnWorker() });
    }).catch((err) => logger.error('Failed to start WhatsApp turn worker', err));

    // WhatsApp bridge disconnect monitor — emails admin when any account goes offline
    import('./workers/whatsappMonitorWorker').then(({ startWhatsAppMonitor }) => {
      startWhatsAppMonitor();
    }).catch((err) => logger.error('Failed to load WhatsApp monitor worker', err));

    // Gmail polling is disabled — outgoing email now uses Hostinger SMTP
    if (process.env.RUN_GMAIL_POLLING === 'true') {
      if (process.env.GMAIL_CLIENT_ID && (process.env.GMAIL_REFRESH_TOKEN || process.env.GMAIL3_REFRESH_TOKEN)) {
        import('./workers/gmailPollingWorker').then(({ startGmailPolling }) => {
          startGmailPolling(1440).catch((err) => {
            logger.error('Failed to start Gmail polling', err);
          });
        }).catch((err) => logger.error('Failed to load Gmail polling worker', err));

        if (isHistoricalGmailBackfillEnabled()) {
          // Auto-trigger historical backfill only when explicitly enabled.
          import('./workers/gmailBackfillWorker').then(async ({ startGmailBackfill, getBackfillState }) => {
            const { createOAuth2ClientForAccount2, isAccount2Configured, createOAuth2ClientForAccount3, isAccount3Configured } =
              await import('./services/gmailService');

            // Account 2: backfill from last known poll date (2026-03-11)
            if (isAccount2Configured()) {
              const since20260311 = new Date('2026-03-11T00:00:00.000Z');
              try {
                await startGmailBackfill({ afterDate: since20260311, account: 2, authClient: createOAuth2ClientForAccount2(), maxTotal: 10_000 });
                logger.info('Gmail account 2 (falishaoep4035@gmail.com) backfill started (from 2026-03-11)');
                await new Promise<void>((resolve) => {
                  const check = setInterval(() => {
                    if (!getBackfillState().running) { clearInterval(check); resolve(); }
                  }, 10_000);
                });
                logger.info('Gmail account 2 backfill finished — starting account 3');
              } catch (err: any) {
                logger.warn('Gmail account 2 backfill skipped', { msg: err?.message });
              }
            } else {
              logger.warn('GMAIL2_REFRESH_TOKEN not set — skipping backfill for falishaoep4035@gmail.com');
            }

            if (isAccount3Configured()) {
              startGmailBackfill({ afterDate: new Date('2024-01-01T00:00:00.000Z'), account: 3, authClient: createOAuth2ClientForAccount3(), maxTotal: 50_000 })
                .then(() => logger.info('Gmail account 3 (cv.falishaoep@gmail.com) historical backfill started (2024-present)'))
                .catch((err: any) => logger.warn('Gmail account 3 backfill skipped', { msg: err?.message }));
            } else {
              logger.warn('GMAIL3_REFRESH_TOKEN not set — skipping historical backfill for cv.falishaoep@gmail.com');
            }
          }).catch((err) => logger.error('Failed to load backfill worker for historical scan', err));
        } else {
          logger.info('Historical Gmail backfill disabled on API boot');
        }
      } else {
        logger.warn('RUN_GMAIL_POLLING=true but Gmail credentials are missing; polling disabled');
      }
    } else {
      logger.info('Gmail polling worker disabled');
    }

    // Google Drive polling — picks up CV files from watched Drive folders
    if (process.env.RUN_GOOGLE_DRIVE_POLLING === 'true') {
      import('./workers/googleDrivePollingWorker').then(({ startGoogleDrivePolling, isDrivePollingEnabled }) => {
        if (!isDrivePollingEnabled()) {
          logger.info('Google Drive polling disabled (RUN_GOOGLE_DRIVE_POLLING != true)');
          return;
        }
        startGoogleDrivePolling(10).catch((err) => {
          logger.error('Failed to start Google Drive polling', err);
        });
      }).catch((err) => logger.error('Failed to load Google Drive polling worker', err));
    } else {
      logger.info('Google Drive polling disabled');
    }

    logger.info('Queue workers are disabled in the API server process');
    logger.info('Run the dedicated worker service with `npm run start:worker` to process BullMQ jobs');
  }).on('error', (err) => {
    logger.error('Server failed to start', err);
    process.exit(1);
  }).on('listening', () => {
    logger.info('Server is now listening for connections');
    startHeapWatcher();
  });
} catch (error) {
  logger.error('Failed to initialize server', error);
  process.exit(1);
}
