import axios, { AxiosInstance, AxiosResponse } from 'axios';
import * as cheerio from 'cheerio';

export interface Deal {
  id: string;
  title: string;
  price?: string;
  listPrice?: string;
  store: string;
  url: string;
  imageUrl?: string;
  thumbsUp: number;
  comments: number;
  views: number;
  timestamp: string;
  createdAt?: string;
  lastCommentedAt?: string;
  category?: string;
}

export interface ScrapeDiagnostics {
  url: string;
  status: number | null;
  ok: boolean;
  bytes: number;
  rowsMatched: number;
  dealsParsed: number;
  challenged: boolean;
  blocked: boolean;
  warmupCookies: number;
  server?: string;
  cfRay?: string;
  cfMitigated?: string;
  error?: string;
}

const HOME_URL = 'https://slickdeals.net/';
const BASE_URL = 'https://slickdeals.net/forums/forumdisplay.php?f=9';

// A full, current Chrome header set. Slickdeals sits behind Cloudflare, which
// scores requests on header fingerprint; a bare User-Agent is more likely to be
// served a JS challenge instead of the forum HTML.
const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'sec-ch-ua': '"Google Chrome";v="123", "Not:A-Brand";v="8", "Chromium";v="123"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
};

// Markers that indicate Cloudflare served an interstitial/challenge instead of
// the real page. Only consulted when zero deals were parsed, so incidental
// matches on a successful page are harmless.
const CHALLENGE_MARKERS = [
  'challenge-platform',
  'cf_chl_opt',
  '__cf_chl',
  'just a moment',
  'attention required',
  'enable javascript and cookies to continue',
  'cf-turnstile',
];

function detectChallenge(html: string): boolean {
  const head = html.slice(0, 8000).toLowerCase();
  return CHALLENGE_MARKERS.some((m) => head.includes(m));
}

function isBlockStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status === 503;
}

export class SlickdealsScraperService {
  private readonly client: AxiosInstance;
  private cookieJar = '';

  constructor() {
    this.client = axios.create({
      timeout: 20000,
      maxRedirects: 5,
      decompress: true,
      responseType: 'text',
      // Resolve every <600 status so we can inspect challenge bodies/headers
      // ourselves instead of axios throwing on 4xx/5xx.
      validateStatus: () => true,
    });
  }

  async fetchDeals(page: number = 1): Promise<Deal[]> {
    const maxAttempts = 3;
    let lastError = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let res: AxiosResponse;
      try {
        res = await this.getForum(page);
      } catch (err) {
        // Network-level failure (DNS, timeout, no route to host, TLS) — the
        // request never reached Slickdeals. Common when a container has no
        // outbound internet/DNS.
        lastError = `Network error reaching Slickdeals: ${
          err instanceof Error ? err.message : String(err)
        }`;
        console.error(`[scraper] page=${page} attempt=${attempt} ${lastError}`);
        this.cookieJar = '';
        await this.backoff(attempt);
        continue;
      }

      const html = typeof res.data === 'string' ? res.data : String(res.data ?? '');
      const status = res.status;
      const deals = this.parse(html);
      const cfRay = (res.headers['cf-ray'] as string) || '';
      const challenged =
        deals.length === 0 && (detectChallenge(html) || isBlockStatus(status));

      console.log(
        `[scraper] page=${page} attempt=${attempt} status=${status} bytes=${html.length} ` +
          `deals=${deals.length}${cfRay ? ` cf-ray=${cfRay}` : ''}${challenged ? ' BLOCKED' : ''}`
      );

      if (deals.length > 0) {
        return deals;
      }

      if (challenged) {
        lastError =
          `Slickdeals (Cloudflare) blocked this request — status ${status}` +
          `${cfRay ? `, cf-ray ${cfRay}` : ''}. This server's IP is being gated. ` +
          `See /api/diagnostics for details.`;
        this.cookieJar = ''; // drop session and re-warm on next attempt
        await this.backoff(attempt);
        continue;
      }

      // A 200 with zero deals and no challenge markers on later pages just means
      // we've reached the end of the forum listing — that is expected.
      if (page > 1) {
        return [];
      }

      // Page 1 returned content but nothing parsed and it isn't a known block:
      // the forum markup may have changed.
      lastError =
        `Fetched ${html.length} bytes (status ${status}) from Slickdeals but parsed 0 deals on ` +
        `page 1. The forum HTML may have changed, or an empty page was returned.`;
      console.error(`[scraper] page=${page} attempt=${attempt} ${lastError}`);
      await this.backoff(attempt);
    }

    throw new Error(lastError || 'Failed to fetch deals from Slickdeals.');
  }

  /**
   * Fetches the forum page once and reports exactly what the scraper saw,
   * without throwing. Powers GET /api/diagnostics so a blocked host is
   * self-evident from a browser.
   */
  async fetchDiagnostics(page: number = 1): Promise<ScrapeDiagnostics> {
    const url = `${BASE_URL}&page=${page}`;
    let warmupCookies = 0;
    try {
      warmupCookies = await this.warmup(true);
      const res = await this.getForum(page);
      const html = typeof res.data === 'string' ? res.data : String(res.data ?? '');
      const deals = this.parse(html);
      const rowsMatched = (html.match(/sdpostrow_/g) || []).length;
      const challenged = detectChallenge(html);
      const blocked = isBlockStatus(res.status) || (deals.length === 0 && challenged);
      return {
        url,
        status: res.status,
        ok: res.status === 200 && deals.length > 0,
        bytes: html.length,
        rowsMatched,
        dealsParsed: deals.length,
        challenged,
        blocked,
        warmupCookies,
        server: res.headers['server'] as string | undefined,
        cfRay: res.headers['cf-ray'] as string | undefined,
        cfMitigated: res.headers['cf-mitigated'] as string | undefined,
      };
    } catch (err) {
      return {
        url,
        status: null,
        ok: false,
        bytes: 0,
        rowsMatched: 0,
        dealsParsed: 0,
        challenged: false,
        blocked: false,
        warmupCookies,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Visits the homepage to obtain Cloudflare/Slickdeals session cookies, which
   * are then replayed on the forum request. Many soft blocks are simply the
   * result of requesting a deep URL with no cookies.
   */
  private async warmup(force = false): Promise<number> {
    if (this.cookieJar && !force) {
      return this.cookieJar.split('; ').filter(Boolean).length;
    }
    try {
      const res = await this.client.get(HOME_URL, { headers: BROWSER_HEADERS });
      const setCookies = (res.headers['set-cookie'] as string[] | undefined) || [];
      this.cookieJar = setCookies
        .map((c) => c.split(';')[0].trim())
        .filter(Boolean)
        .join('; ');
      return setCookies.length;
    } catch {
      // Warmup is best-effort; the forum request can still proceed without cookies.
      this.cookieJar = '';
      return 0;
    }
  }

  private async getForum(page: number): Promise<AxiosResponse> {
    await this.warmup();
    const url = `${BASE_URL}&page=${page}&_=${Date.now()}`;
    const headers: Record<string, string> = {
      ...BROWSER_HEADERS,
      Referer: HOME_URL,
      'sec-fetch-site': 'same-origin',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    };
    if (this.cookieJar) {
      headers['Cookie'] = this.cookieJar;
    }
    return this.client.get(url, { headers });
  }

  private parse(html: string): Deal[] {
    const $ = cheerio.load(html);
    const deals: Deal[] = [];

    $('tr[id^="sdpostrow_"]').each((_index, element) => {
      const $el = $(element);

      // Find the title link with deal data
      const titleLink = $el.find('a[id^="thread_title_"]');
      const title = titleLink.text().trim();
      if (!title) return;

      // Skip sticky threads
      const threadLine = $el.find('.threadtitleline').text();
      if (threadLine.includes('Sticky:')) return;

      const threadId = titleLink.attr('data-thread-id') || '';
      const dealPath = titleLink.attr('href') || '';
      const dealUrl = dealPath.startsWith('http') ? dealPath : `https://slickdeals.net${dealPath}`;

      // Price from data attributes
      const finalPrice = titleLink.attr('data-final-price') || undefined;
      const listPrice = titleLink.attr('data-list-price') || undefined;

      // Image from data-thread-image on the row
      const threadImage = $el.attr('data-thread-image');
      let imageUrl: string | undefined;
      if (threadImage && !threadImage.includes('deal-tag.png')) {
        imageUrl = threadImage.startsWith('http')
          ? threadImage
          : `https://static.slickdealscdn.com${threadImage}`;
      }

      // Category
      const category = $el.find('.threadCategoryForm button').text().trim() || undefined;

      // Vote score from rating image alt text (e.g., "Votes: 83 Score: 73")
      const ratingAlt = $el.find('img[class*="rating"]').attr('alt') || '';
      const scoreMatch = ratingAlt.match(/Score:\s*(\d+)/);
      const thumbsUp = scoreMatch ? parseInt(scoreMatch[1]) : 0;

      // Replies and views from the table cells
      const cells = $el.find('td[align="center"]');
      const replies = parseInt($(cells[0]).text().trim().replace(/,/g, '')) || 0;
      const views = parseInt($(cells[1]).text().trim().replace(/,/g, '')) || 0;

      // Timestamp from post date cell (thread creation date)
      const postDateCell = $el.find('td[id^="td_postdate_"] .smallfont');
      const dateText = postDateCell.contents().first().text().trim();
      const timeText = postDateCell.find('.time').text().trim();
      const timestamp = timeText ? `${dateText} ${timeText}` : dateText;
      const createdAt = timestamp;

      // Last post / last comment date (6th td, 0-indexed)
      const lastPostTd = $el.find('td').eq(6);
      const lastPostCell = lastPostTd.find('.smallfont');
      const lastDateText = lastPostCell.contents().first().text().trim();
      const lastTimeText = lastPostCell.find('.time').text().trim();
      const lastCommentedAt = lastTimeText ? `${lastDateText} ${lastTimeText}` : lastDateText || undefined;

      deals.push({
        id: threadId,
        title,
        price: finalPrice,
        listPrice,
        store: 'Various',
        url: dealUrl,
        imageUrl,
        thumbsUp,
        comments: replies,
        views,
        timestamp,
        createdAt,
        lastCommentedAt,
        category,
      });
    });

    return deals;
  }

  private backoff(attempt: number): Promise<void> {
    const ms = 400 * attempt + Math.floor(Math.random() * 300);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
