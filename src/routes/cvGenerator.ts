import { Router, Request, Response } from 'express';
import { authenticate } from '../middleware/auth';
import { requireStaff, staffUnlessEmployerSafeCv } from '../middleware/access';
import {
  downloadCVController,
  forwardCVByEmailController,
  generateBulkCVsController,
  generateSingleCVController,
  getCVStatusController,
} from '../controllers/cvGeneratorController';

const router = Router();

// The employer-safe CV is public (shared CV links and the public profile page); every
// other format and route needs a staff login.
const staffOnly = [authenticate, requireStaff];

// Health check for Puppeteer
// GET /api/cv-generator/health
router.get('/health', async (req: Request, res: Response) => {
  try {
    const puppeteer = await import('puppeteer');
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
    
    // Try to launch Puppeteer
    const launchOptions: any = {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    };
    
    if (executablePath) {
      launchOptions.executablePath = executablePath;
    }
    
    const browser = await puppeteer.launch(launchOptions);
    await browser.close();
    
    res.json({
      status: 'ok',
      puppeteer: 'working',
      executablePath: executablePath || 'bundled',
      platform: process.platform,
    });
  } catch (error: any) {
    res.status(500).json({
      status: 'error',
      puppeteer: 'failed',
      error: error.message,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
      platform: process.platform,
    });
  }
});

// Download CV (redirect to signed URL)
// GET /api/cv-generator/:candidateId/download?format=employer-safe
router.get('/:candidateId/download', staffUnlessEmployerSafeCv, downloadCVController);

// Generate single CV (returns JSON)
// GET /api/cv-generator/:candidateId?format=employer-safe
router.get('/:candidateId', staffUnlessEmployerSafeCv, generateSingleCVController);

// Get CV generation status
// GET /api/cv-generator/:candidateId/status?format=employer-safe
router.get('/:candidateId/status', ...staffOnly, getCVStatusController);

// Generate bulk CVs
// POST /api/cv-generator/bulk
router.post('/bulk', ...staffOnly, generateBulkCVsController);

// Forward CV by email
// POST /api/cv-generator/:candidateId/forward-email
router.post('/:candidateId/forward-email', ...staffOnly, forwardCVByEmailController);

export default router;
