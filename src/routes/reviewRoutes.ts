import { Router } from 'express';
import {
  submitFeedbackController,
  trackAnalyticsController,
  listFeedbackController,
  getReviewStatsController,
} from '../controllers/reviewController';
import { authenticate } from '../middleware/auth';
import { requireStaff } from '../middleware/access';

const router = Router();

// Public (no auth) — called from the review page
router.post('/feedback', submitFeedbackController);
router.post('/analytics', trackAnalyticsController);

// Staff only
router.get('/admin/feedback', authenticate, requireStaff, listFeedbackController);
router.get('/admin/stats', authenticate, requireStaff, getReviewStatsController);

export default router;
