import { Router, Response } from 'express';
import { asyncHandler } from '../utils/errorHandling';
import { authenticate, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import {
  getVapidPublicKey,
  isStaffPushConfigured,
  removeStaffSubscription,
  saveStaffSubscription,
  sendStaffTestNotification,
} from '../services/staffPushService';

/** Staff WhatsApp alerts (web push) for the Falisha Manpower Enterprises app. Same roles as the WhatsApp Inbox. */
const router = Router();

router.use(authenticate);
router.use(requireRole('admin', 'manager', 'recruiter'));

router.get(
  '/config',
  asyncHandler(async (_req: AuthRequest, res: Response) => {
    res.json({ enabled: isStaffPushConfigured(), publicKey: getVapidPublicKey() });
  }),
);

router.post(
  '/subscribe',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    if (!isStaffPushConfigured()) return res.status(503).json({ error: 'Alerts are not set up on the server yet' });
    try {
      const result = await saveStaffSubscription(req.user!.id, req.body?.subscription, String(req.headers['user-agent'] || ''));
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not save this device' });
    }
  }),
);

router.post(
  '/unsubscribe',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
    if (!endpoint) return res.status(400).json({ error: 'endpoint is required' });
    const result = await removeStaffSubscription(req.user!.id, endpoint);
    res.json({ ok: true, ...result });
  }),
);

router.post(
  '/test',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const result = await sendStaffTestNotification(req.user!.id);
    res.json({ ok: true, ...result });
  }),
);

export default router;
