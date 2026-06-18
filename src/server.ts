import express, { Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import { readFileSync } from 'fs';
import { SlickdealsScraperService } from './scraper';
import { MockDataService } from './mockData';

const pkg = JSON.parse(readFileSync(path.join(__dirname, '../package.json'), 'utf-8'));

const app = express();
const PORT = process.env.PORT || 3000;
const USE_MOCK = process.env.USE_MOCK === 'true';

// Enable CORS
app.use(cors());

// Disable caching for HTML files (Safari is aggressive about caching)
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});

app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.set('Surrogate-Control', 'no-store');
  next();
});

// Serve static files from public directory
app.use(express.static(path.join(__dirname, '../public'), {
  etag: true,
  lastModified: true,
  maxAge: 0,
}));

const scraperService = new SlickdealsScraperService();
const mockService = new MockDataService();

// API endpoint to get deals with pagination
app.get('/api/deals', async (req: Request, res: Response) => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    
    if (page < 1) {
      return res.status(400).json({ error: 'Page must be greater than 0' });
    }
    
    let deals;
    
    if (USE_MOCK) {
      deals = await mockService.fetchDeals(page);
    } else {
      deals = await scraperService.fetchDeals(page);
    }
    
    res.json({
      page,
      deals,
      hasMore: deals.length > 0
    });
  } catch (error) {
    console.error('Error in /api/deals:', error);
    res.status(500).json({ 
      error: 'Failed to fetch deals',
      message: error instanceof Error ? error.message : 'Unknown error',
      hint: 'Open /api/diagnostics to see what Slickdeals returned to this server.'
    });
  }
});

// Diagnostics endpoint: reports exactly what the scraper sees (HTTP status,
// bytes, rows matched, Cloudflare challenge/block detection) without throwing.
// Hit this from the host's browser to tell a Cloudflare block apart from a
// network/DNS problem or a markup change.
app.get('/api/diagnostics', async (req: Request, res: Response) => {
  const page = parseInt(req.query.page as string) || 1;
  if (USE_MOCK) {
    return res.json({ mode: 'mock', note: 'USE_MOCK=true — the live scraper is not in use.' });
  }
  const diagnostics = await scraperService.fetchDiagnostics(page);
  res.json(diagnostics);
});

// Health check endpoint
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

// Version endpoint
app.get('/api/version', (req: Request, res: Response) => {
  res.json({ version: pkg.version });
});

// Start server
app.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
  console.log(`API available at http://localhost:${PORT}/api/deals`);
  console.log(`Using ${USE_MOCK ? 'MOCK' : 'REAL'} data source`);
});
