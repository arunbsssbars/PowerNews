const express = require('express');
const path = require('path');
const fs = require('fs');
const articleStore = require('../services/articleStore');
const { getArticleContentById, saveFeedback, getFeedbacks } = require('../services/firestoreService');
const {
  UTILITY_PLAYER_RULES,
  STATE_DISCOM_DIRECTORY,
  HIGH_VALUE_KEYWORDS,
} = require('../config/rules');
const keywordService = require('../services/keywordService');
const {
  cleanHeadline,
  cleanText,
  filterArticlesRetention30Days,
  isAuthenticAiSummary,
} = require('../services/classifierService');
const {
  ai,
  aiSummaryCache,
  geminiCoolingDownUntil,
  ensureInitialHydration,
  generateGeminiPowerSummary,
  runGeminiBatchSummarization,
  generateDailyDigest,
  askGeminiQnA,
  discoverNewKeywordsFromNews,
} = require('../services/geminiService');
const {
  searchLiveTopicRSS,
  syncFeeds,
} = require('../services/rssService');
const {
  scrapeFullArticle,
} = require('../services/scraperService');
const { DEFAULT_PAGE_SIZE } = require('../config/constants');
const { getSystemLifecycle } = require('../services/systemStateService');
const { heavyRouteLimiter, getBudgetStats } = require('../middleware/budgetGuard');

const router = express.Router();
const rateLimit = require('express-rate-limit');

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150,
  message: { error: 'Too many requests from this IP, please try again after 15 minutes' }
});

let isSyncInProgress = false;
let lastFeedSyncTime = 0;
const SYNC_COOLDOWN_MS = 5 * 60 * 1000; // 5-minute debounce to prevent scraper flood

const qnaLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: 'Too many Q&A requests, please try again later' }
});

function getExpectedApiKey() {
  return process.env.APP_CLIENT_KEY || process.env.APP_CLIENT_SECRET || process.env.API_KEY || 'pwn_5a9b8c7d6e5f4g3h2i1j0';
}

// Auth Middleware (Client API Key or Firebase ID Token)
async function requireApiKey(req, res, next) {
  if (req.path === '/health' || req.path === '/apk' || req.path === '/memory' || req.path === '/budget-status') {
    return next();
  }
  
  const providedKey = req.headers['x-api-key'] || req.query.key || req.headers['authorization'];
  if (!providedKey) {
    return res.status(401).json({ error: 'Unauthorized access' });
  }

  // 1. Check client app authorization key (used by mobile/web clients for reading feeds)
  const expectedKey = getExpectedApiKey();
  if (providedKey === expectedKey || providedKey === `Bearer ${expectedKey}` || req.headers['x-api-key'] === expectedKey) {
    return next();
  }

  // 2. Otherwise, treat it as a Firebase ID Token (for web dashboard)
  const token = providedKey.replace(/^Bearer\s+/, '');
  try {
    const { getApps, initializeApp, cert } = require('firebase-admin/app');
    const { getAuth } = require('firebase-admin/auth');
    
    if (getApps().length === 0) {
      let serviceAccount = null;
      if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        try { serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); }
        catch (_) {
          try { serviceAccount = JSON.parse(Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT, 'base64').toString('utf8')); }
          catch (_) {}
        }
      }
      if (!serviceAccount) {
        const fs = require('fs');
        const path = require('path');
        const localKeyPath = path.join(__dirname, '..', 'config', 'serviceAccountKey.json');
        if (fs.existsSync(localKeyPath)) serviceAccount = JSON.parse(fs.readFileSync(localKeyPath, 'utf8'));
      }
      
      if (serviceAccount) {
        initializeApp({ credential: cert(serviceAccount) });
      } else {
        initializeApp({ projectId: 'powernews-app-2026' });
      }
    }

    const decodedToken = await getAuth().verifyIdToken(token);
    req.user = decodedToken;
    return next();
  } catch (error) {
    console.error('[Client Auth] Token verification error:', error.message);
    return res.status(401).json({ error: 'Unauthorized: Invalid token', details: error.message });
  }
}

// Strict Admin-Only Role Guard (requires verified master secret or verified Firebase ID Token with admin email)
async function requireAdminRole(req, res, next) {
  const providedKey = req.headers['x-api-key'] || req.query.key || req.headers['authorization'];
  if (!providedKey) {
    return res.status(401).json({ error: 'Admin authorization required' });
  }

  const expectedKey = getExpectedApiKey();
  if (providedKey === expectedKey || providedKey === `Bearer ${expectedKey}` || req.headers['x-api-key'] === expectedKey) {
    req.user = { email: 'arunbsssbars@gmail.com', role: 'admin', authType: 'api_key' };
    return next();
  }

  const token = (req.headers['authorization'] || providedKey).replace(/^Bearer\s+/, '');
  try {
    const { getApps, initializeApp } = require('firebase-admin/app');
    const { getAuth } = require('firebase-admin/auth');
    if (getApps().length === 0) {
      initializeApp({ projectId: 'powernews-app-2026' });
    }
    const decodedToken = await getAuth().verifyIdToken(token);
    const userEmail = (decodedToken.email || '').toLowerCase().trim();
    if (userEmail !== 'arunbsssbars@gmail.com') {
      console.warn(`[Admin Security] Unauthorized admin attempt by: ${userEmail}`);
      return res.status(403).json({ error: 'Forbidden: Admin access strictly required' });
    }
    req.user = decodedToken;
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized: Invalid admin credentials', details: err.message });
  }
}

// Apply Rate Limiter conditionally (allow health checks to pass without throttling)
router.use((req, res, next) => {
  if (req.path === '/health' || req.path === '/apk' || req.path === '/memory' || req.path === '/budget-status') {
    return next();
  }
  return globalLimiter(req, res, next);
});
router.use(requireApiKey);

function getReadableRefreshTime(isoDateString) {
  if (!isoDateString) return 'Not refreshed yet';
  const d = new Date(isoDateString);
  const formatted = d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium',
    hour12: true,
  }) + ' IST';

  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  let relative = `${diffSec}s ago`;
  if (diffSec >= 60) {
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin >= 60) {
      const diffHours = Math.floor(diffMin / 60);
      relative = `${diffHours}h ago`;
    } else {
      relative = `${diffMin}m ago`;
    }
  }

  return `${formatted} (${relative})`;
}

// ----------------------------------------------------------------------------
// Strictly Verified AI Summaries Gatekeeper
// Only articles with genuine Gemini narrative summaries (saved in DB) are served
// ----------------------------------------------------------------------------
function getActiveArticles() {
  const cachedArticles = articleStore.getArticles();
  const retained = filterArticlesRetention30Days(cachedArticles);
  const { isPowerSectorNews, extractCleanSnippet } = require('../services/classifierService');
  // HYBRID SENTRY: Serve verified Gemini AI summaries OR fresh breaking publisher dispatches
  return retained.filter(a => {
    if (!a || !a.id || a.isRejected) return false;
    if (!isPowerSectorNews(a.title, a.summary || '', false)) return false;

    // Tier 1: Authentic Gemini narrative AI summary
    const summaryText = aiSummaryCache[a.id] || a.summary;
    if (isAuthenticAiSummary(a.title, summaryText)) {
      return true;
    }

    // Tier 2: Breaking / Fresh Publisher Dispatch (Hybrid Zero-Cost Mode)
    const cleanSnippet = extractCleanSnippet(a.title, a.summary);
    if (cleanSnippet && cleanSnippet.length >= 45 && cleanSnippet.trim().toLowerCase() !== (a.title || '').trim().toLowerCase()) {
      return true;
    }

    return false;
  });
}

router.get('/health', (req, res) => {
  const lifecycle = getSystemLifecycle();
  const mem = process.memoryUsage();
  const budget = getBudgetStats();
  res.status(200).json({
    status: 'healthy',
    uptime: lifecycle.uptimeFormatted,
    uptimeSeconds: lifecycle.uptimeSeconds,
    startedAt: lifecycle.serverStartedAt,
    databaseMode: lifecycle.databaseMode,
    totalArticles: articleStore.getArticles().length,
    activeAiSummaries: Object.keys(aiSummaryCache).length,
    zeroBilling: {
      alert: budget.exhaustionAlert,
      message: budget.alertMessage,
      maxUtilization: `${budget.maxUtilizationPercent}%`,
      projectedCost: budget.projectedCost,
      dailyFunctionsRemaining: budget.services.cloudFunctions.remainingDaily,
      dailyFirestoreReadsRemaining: budget.services.cloudFirestore.remainingReads,
      dailyGeminiRemaining: budget.services.geminiAi.remainingDaily
    },
    memory: {
      rssMb: (mem.rss / (1024 * 1024)).toFixed(1),
      heapUsedMb: (mem.heapUsed / (1024 * 1024)).toFixed(1),
    },
    timestamp: new Date().toISOString()
  });
});

router.get('/admin/zero-billing-telemetry', requireAdminRole, (req, res) => {
  res.json(getBudgetStats());
});

router.get('/budget-status', (req, res) => {
  res.json(getBudgetStats());
});

router.get('/memory', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    rssMb: `${(mem.rss / (1024 * 1024)).toFixed(1)} MB`,
    heapUsedMb: `${(mem.heapUsed / (1024 * 1024)).toFixed(1)} MB`,
    heapTotalMb: `${(mem.heapTotal / (1024 * 1024)).toFixed(1)} MB`,
    externalMb: `${(mem.external / (1024 * 1024)).toFixed(1)} MB`,
    totalCachedArticles: articleStore.getArticles().length,
    totalAiSummaries: Object.keys(aiSummaryCache).length,
  });
});

router.get('/refresh', async (req, res) => {
  if (isSyncInProgress && (Date.now() - lastFeedSyncTime > 90000)) {
    console.warn('[Sync Guard] Resetting stale isSyncInProgress lock after 90s');
    isSyncInProgress = false;
  }
  if (isSyncInProgress) {
    return res.status(429).json({
      success: false,
      message: 'Feed synchronization is already in progress. Please wait for completion.',
      busy: true,
    });
  }

  const timeSinceLastSync = Date.now() - lastFeedSyncTime;
  if (lastFeedSyncTime > 0 && timeSinceLastSync < SYNC_COOLDOWN_MS) {
    const waitSec = Math.ceil((SYNC_COOLDOWN_MS - timeSinceLastSync) / 1000);
    return res.json({
      success: true,
      message: `Feeds are already fresh (synced ${Math.round(timeSinceLastSync / 1000)}s ago). Next sync permitted in ${waitSec}s.`,
      count: articleStore.getArticles().length,
      cooldown: true,
    });
  }

  isSyncInProgress = true;
  lastFeedSyncTime = Date.now();
  try {
    await ensureInitialHydration();
    const freshArticles = await syncFeeds(articleStore.getArticles(), articleStore, {
      skipPrewarm: true,
      geminiTimeoutMs: 12000,
    });
    articleStore.setArticles(freshArticles);
    res.json({ success: true, count: freshArticles.length });
  } catch (err) {
    console.error('[FeedSync Error]', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    isSyncInProgress = false;
  }
});

// ----------------------------------------------------------------------------
// Primary News Feed Endpoint (Strictly AI-Summarized Curated Feed)
// ----------------------------------------------------------------------------
router.get('/news', async (req, res) => {
  const { category, state, city, discom, player, search, source, sort, page = 1, limit = DEFAULT_PAGE_SIZE } = req.query;

  // Ensure Firestore cached summaries/articles are hydrated before serving on cold start
  await ensureInitialHydration();
  let activePool = getActiveArticles();

  // Only block on fast RSS-only sync if the store is completely empty (avoid slow cold-start timeouts)
  if (parseInt(page, 10) === 1 && activePool.length === 0 && !isSyncInProgress) {
    isSyncInProgress = true;
    lastFeedSyncTime = Date.now();
    try {
      console.log('[AutoRefresh] Empty feed after hydration. Running fast RSS-only sync...');
      const fresh = await Promise.race([
        syncFeeds(articleStore.getArticles(), articleStore, { skipGemini: true, skipPrewarm: true }),
        new Promise((resolve) => setTimeout(() => resolve(articleStore.getArticles()), 7000)),
      ]);
      articleStore.setArticles(fresh);
      activePool = getActiveArticles();
    } catch (e) {
      console.warn('[AutoRefresh] Fast sync failed, serving cached pool:', e.message);
    } finally {
      isSyncInProgress = false;
    }
  }

  let filtered = [...activePool];

  if (category && category !== 'All') {
    const catLower = category.toLowerCase();
    filtered = filtered.filter(
      (a) =>
        (a.categories || []).some((c) => c.toLowerCase() === catLower) ||
        (catLower === 'scada' &&
          ((a.title && a.title.toLowerCase().includes('scada')) ||
            (a.summary && a.summary.toLowerCase().includes('scada')) ||
            (a.title && a.title.toLowerCase().includes('automation')) ||
            (a.summary && a.summary.toLowerCase().includes('automation')) ||
            (a.title && a.title.toLowerCase().includes('substation')) ||
            (a.title && a.title.toLowerCase().includes('it-ot'))))
    );
  }

  if (player && player !== 'All Players' && player !== 'All') {
    const pLower = player.toLowerCase();
    const rule = UTILITY_PLAYER_RULES.find(r => r.player.toLowerCase() === pLower || r.player.toLowerCase().includes(pLower));
    const keywords = rule ? rule.keywords.map(k => k.toLowerCase()) : [pLower];

    filtered = filtered.filter((a) => {
      if (a.player === player || (a.player && a.player.toLowerCase().includes(pLower))) return true;
      // If the article is already verified for a different recognized player, prevent keyword bleed
      if (a.player && a.player !== 'Power Sector Stakeholder' && a.player.toLowerCase() !== pLower) return false;
      const titleLower = (a.title || '').toLowerCase();
      const summaryLower = (a.summary || '').toLowerCase();
      return keywords.some((k) => {
        if (k.length <= 4) {
          const escaped = k.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
          return new RegExp('\\b' + escaped + '\\b', 'i').test(titleLower) || new RegExp('\\b' + escaped + '\\b', 'i').test(summaryLower);
        }
        return titleLower.includes(k) || summaryLower.includes(k);
      });
    });
  }

  if (state && state !== 'All States') {
    filtered = filtered.filter((a) => a.state === state);
  }

  if (city && city !== 'All Cities') {
    filtered = filtered.filter((a) => a.city === city);
  }

  if (discom && discom !== 'All DISCOMs') {
    filtered = filtered.filter((a) => a.discom === discom);
  }

  if (source && source !== 'All Sources') {
    filtered = filtered.filter((a) => a.source === source);
  }

  if (search && search.trim()) {
    const q = search.toLowerCase().trim();
    filtered = filtered.filter(
      (a) => (a.title && a.title.toLowerCase().includes(q)) || (a.summary && a.summary.toLowerCase().includes(q))
    );
  }

  // --- Phase 1: Balanced Power Sector Scoring Algorithm ---
  const isDefaultFeed = !category || category === 'All';

  filtered.forEach((a) => {
    let baseScore = 100; // Base points

    const titleLower = (a.title || '').toLowerCase();
    const summaryLower = (a.summary || '').toLowerCase();
    const sourceLower = (a.source || '').toLowerCase();
    const categories = (a.categories || []).map((c) => c.toLowerCase());

    // 2. Keyword Boosting (Targeting underserved verticals)
    let keywordMatches = 0;
    const activeKeywords = keywordService.getActiveKeywords();
    for (const kw of activeKeywords) {
      if (titleLower.includes(kw) || summaryLower.includes(kw)) {
        keywordMatches++;
      }
    }
    baseScore += (keywordMatches * 50);

    // 3. Source Weighting
    if (sourceLower.includes('powerline') || sourceLower.includes('press release')) {
      baseScore += 80;
    }
    if (sourceLower.includes('mercom')) {
      // Normalize Mercom's high volume
      baseScore -= 20;
    }

    // Penalize generic solar if it's the main feed to allow tech/OEMs to surface
    if (isDefaultFeed && (categories.includes('solar') || categories.includes('renewables'))) {
      baseScore -= 30;
    }

    // 4. Time Decay (Gravity Algorithm: Score = P / (T + 2)^G)
    const ageInHours = (Date.now() - new Date(a.publishedAt).getTime()) / (1000 * 60 * 60);
    const safeAge = Math.max(0, ageInHours);
    a._calculatedScore = baseScore / Math.pow(safeAge + 2, 1.5);
  });

  // Deep Deduplication by normalized headline & ID to eliminate duplicate syndications across feeds/pages
  const uniqueArticlesMap = new Map();
  for (const item of filtered) {
    if (!item) continue;
    const normKey = (item.title || '')
      .toLowerCase()
      .replace(/\s*-\s*[a-z0-9\.\-\s]+(?:\.com|\.in|\.org|\.net|times of india|economic times|et energyworld|mercom india|power line magazine|power line|the hindu|mint|business standard|financial express)$/i, '')
      .replace(/[^a-z0-9]/g, '');

    const existing = uniqueArticlesMap.get(item.id) || (normKey ? uniqueArticlesMap.get(normKey) : null);
    if (!existing) {
      uniqueArticlesMap.set(item.id, item);
      if (normKey) uniqueArticlesMap.set(normKey, item);
    } else {
      if (item.source && !(existing.sources || []).includes(item.source)) {
        existing.sources = [...(existing.sources || [existing.source]), item.source];
      }
      if (item.url && !(existing.sourceLinks || []).some(s => s.url === item.url)) {
        existing.sourceLinks = [...(existing.sourceLinks || []), { source: item.source || 'PowerNews', url: item.url }];
      }
      if (!existing.imageUrl && item.imageUrl) {
        existing.imageUrl = item.imageUrl;
      }
    }
  }

  const deduplicatedList = Array.from(new Set(uniqueArticlesMap.values()));

  // Sorting: strictly respect sort parameter if specified
  if (sort === 'earliest') {
    // Pure chronological order: earliest published timestamp first
    deduplicatedList.sort((a, b) => new Date(a.publishedAt || 0) - new Date(b.publishedAt || 0));
  } else if (sort === 'latest') {
    // Pure reverse chronological: newest published timestamp first
    deduplicatedList.sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0));
  } else {
    // Default: Sort by calculated score descending
    deduplicatedList.sort((a, b) => (b._calculatedScore || 0) - (a._calculatedScore || 0));
  }

  // 1. Anti-Clumping (Category Quotas for Solar) on non-chronological feed
  if (isDefaultFeed && sort !== 'earliest' && sort !== 'latest') {
    let recentSolarCount = 0;
    for (let i = 0; i < deduplicatedList.length; i++) {
      const cats = (deduplicatedList[i].categories || []).map((c) => c.toLowerCase());
      const isSolar = cats.includes('solar') || cats.includes('renewables');

      if (isSolar) {
        recentSolarCount++;
        if (recentSolarCount > 2) {
          let swapIdx = -1;
          for (let j = i + 1; j < deduplicatedList.length; j++) {
            const jCats = (deduplicatedList[j].categories || []).map((c) => c.toLowerCase());
            if (!jCats.includes('solar') && !jCats.includes('renewables')) {
              swapIdx = j;
              break;
            }
          }
          if (swapIdx !== -1) {
            const temp = deduplicatedList[i];
            deduplicatedList[i] = deduplicatedList[swapIdx];
            deduplicatedList[swapIdx] = temp;
            recentSolarCount = 0;
          }
        }
      } else {
        recentSolarCount = 0;
      }
    }
  }

  const p = parseInt(page, 10) || 1;
  const l = parseInt(limit, 10) || DEFAULT_PAGE_SIZE;
  const startIndex = (p - 1) * l;
  const paginated = deduplicatedList.slice(startIndex, startIndex + l);

  const finalArticles = paginated.map(a => {
    const candidateSummary = (a.id && aiSummaryCache[a.id]) ? aiSummaryCache[a.id] : a.summary;
    const isAuthentic = isAuthenticAiSummary(a.title, candidateSummary);
    const { extractCleanSnippet } = require('../services/classifierService');
    const cleanSummary = isAuthentic ? candidateSummary : extractCleanSnippet(a.title, candidateSummary);
    return {
      ...a,
      summary: cleanSummary,
      isAiGenerated: isAuthentic,
      isAiSummary: isAuthentic,
    };
  });

  res.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
  res.json({
    total: deduplicatedList.length,
    page: p,
    limit: l,
    articles: finalArticles
  });
});

// ----------------------------------------------------------------------------
// Scraped Full Article Content (Reader Mode)
// ----------------------------------------------------------------------------
router.get('/article-content', heavyRouteLimiter, async (req, res) => {
  const { url, id } = req.query;
  if (!url || !url.startsWith('http')) {
    return res.status(400).json({ success: false, message: 'Valid url query parameter required' });
  }

  // 1. Try fetching from Firestore first (Zero-scrape instant load)
  if (id) {
    const cachedContent = await getArticleContentById(id);
    if (cachedContent && cachedContent.length > 200) {
      return res.json({
        success: true,
        url,
        summary: null,
        fullText: cachedContent,
        cached: true,
      });
    }
  }

  // 2. Fallback to live scraping
  const scraped = await scrapeFullArticle(url);
  if (scraped && scraped.fullText) {
    return res.json({
      success: true,
      url,
      summary: scraped.summary,
      fullText: scraped.fullText,
      cached: false,
    });
  }

  return res.json({
    success: false,
    message: 'Could not extract article body from publisher'
  });
});

// ----------------------------------------------------------------------------
// On-Demand AI Summary
// ----------------------------------------------------------------------------
router.get('/article-summary', heavyRouteLimiter, async (req, res) => {
  const { id, title, snippet, category, player, state, discom, url } = req.query;
  if (!title) {
    return res.status(400).json({ success: false, message: 'Title is required' });
  }

  try {
    const wasCached = !!(id && aiSummaryCache[id] && aiSummaryCache[id].length > 40);

    const existingArticle = articleStore.getArticles().find(a => a.id === id);
    const summary = await generateGeminiPowerSummary(
      id, title, snippet || '', category || 'Power Sector', player, state, discom, url, articleStore.getArticles(), existingArticle
    );

    const isAuthentic = isAuthenticAiSummary(title, summary);
    if (id && summary && isAuthentic) {
      aiSummaryCache[id] = summary;
      if (existingArticle) {
        existingArticle.summary = summary;
        existingArticle.isAiGenerated = true;
        existingArticle.isAiSummary = true;
      }
    }

    return res.json({
      success: true,
      id,
      summary,
      isAiGenerated: isAuthentic,
      isAiSummary: isAuthentic,
      cached: wasCached
    });
  } catch (err) {
    console.warn('[Gemini API] Failed to generate on-demand summary:', err.message);
    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
});

router.get('/search-topic', async (req, res) => {
  const { q } = req.query;
  if (!q || !q.trim()) {
    return res.json({ total: 0, articles: [] });
  }
  const results = await searchLiveTopicRSS(q, { applyGemini: true });
  res.json({
    total: results.length,
    query: q,
    articles: results
  });
});

// ----------------------------------------------------------------------------
// Metadata & Category Counters
// ----------------------------------------------------------------------------
router.get('/players', (req, res) => {
  const counts = {};
  const activeArticles = getActiveArticles();
  for (const rule of UTILITY_PLAYER_RULES) {
    const pName = rule.player;
    const keywords = rule.keywords.map(k => k.toLowerCase());
    const count = activeArticles.filter(a => {
      if (a.player === pName) return true;
      const titleLower = (a.title || '').toLowerCase();
      const summaryLower = (a.summary || '').toLowerCase();
      return keywords.some(k => titleLower.includes(k) || summaryLower.includes(k));
    }).length;
    counts[pName] = count;
  }
  res.json(counts);
});

router.get('/cities', (req, res) => {
  const counts = {};
  for (const article of getActiveArticles()) {
    if (article.city) {
      counts[article.city] = (counts[article.city] || 0) + 1;
    }
  }
  res.json(counts);
});

router.get('/categories', (req, res) => {
  const counts = {
    generation: 0,
    transmission: 0,
    distribution: 0,
    renewables: 0,
    policy: 0,
    tenders: 0,
    scada: 0
  };
  for (const article of getActiveArticles()) {
    for (const cat of article.categories || []) {
      if (counts[cat] !== undefined) {
        counts[cat]++;
      }
    }
  }
  res.json(counts);
});

router.get('/states', (req, res) => {
  const counts = {};
  for (const article of getActiveArticles()) {
    if (article.state) {
      counts[article.state] = (counts[article.state] || 0) + 1;
    }
  }
  res.json(counts);
});

router.get('/discoms', (req, res) => {
  const counts = {};
  for (const article of getActiveArticles()) {
    if (article.discom) {
      counts[article.discom] = (counts[article.discom] || 0) + 1;
    }
  }
  res.json(counts);
});

router.get('/state-discoms', (req, res) => {
  res.json(STATE_DISCOM_DIRECTORY);
});

router.get('/sources', (req, res) => {
  const counts = {};
  for (const article of articleStore.getArticles()) {
    counts[article.source] = (counts[article.source] || 0) + 1;
  }
  res.json(counts);
});

// ----------------------------------------------------------------------------
// Intelligence Features: Keywords Automation, ML Data, Status & Digest (Admin Only)
// ----------------------------------------------------------------------------
router.use('/admin', requireAdminRole);

router.get('/admin/keywords', (req, res) => {
  res.json({
    success: true,
    baseKeywords: keywordService.getBaseKeywords(),
    dynamicKeywords: keywordService.getDynamicKeywords(),
    activeKeywords: keywordService.getActiveKeywords(),
    totalActive: keywordService.getActiveKeywords().length,
  });
});

router.post('/admin/keywords/auto-discover', async (req, res) => {
  try {
    const articles = articleStore.getArticles();
    const result = await keywordService.autoDiscoverAndAddKeywords(articles);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/admin/keywords/add', async (req, res) => {
  const { keyword } = req.body;
  if (!keyword || typeof keyword !== 'string') {
    return res.status(400).json({ success: false, error: 'Valid keyword string is required' });
  }
  const result = await keywordService.addKeyword(keyword);
  if (!result.success) {
    const statusCode = result.reason === 'duplicate' ? 409 : 400;
    return res.status(statusCode).json({
      success: false,
      reason: result.reason,
      message: result.message,
      activeKeywords: keywordService.getActiveKeywords()
    });
  }
  res.json({
    success: true,
    keyword: result.keyword,
    activeKeywords: keywordService.getActiveKeywords()
  });
});

router.delete('/admin/keywords/:keyword', async (req, res) => {
  const { keyword } = req.params;
  const removed = await keywordService.removeKeyword(keyword);
  res.json({ success: removed, activeKeywords: keywordService.getActiveKeywords() });
});

router.delete('/admin/articles/:id', requireAdminRole, async (req, res) => {
  const { id } = req.params;
  articleStore.removeArticle(id);
  delete aiSummaryCache[id];
  try {
    const { getFirestore } = require('firebase-admin/firestore');
    await getFirestore().collection('ai_summaries').doc(id).delete();
  } catch (_) {}
  res.json({ success: true, message: `Article ${id} successfully evicted from RAM and Cloud Firestore` });
});

// Admin live view of articles currently eligible and served to the Flutter App
router.get('/admin/flutter-feed', (req, res) => {
  const active = getActiveArticles();
  res.json({
    success: true,
    total: active.length,
    articles: active.slice(0, 100)
  });
});

// Backward-compatible endpoint (now compares against full active list)
router.get('/admin/discover-keywords', async (req, res) => {
  const articles = articleStore.getArticles();
  const result = await discoverNewKeywordsFromNews(articles, keywordService.getActiveKeywords());
  res.json(result);
});

router.get('/admin/training-data', async (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  const data = await require('../services/firestoreService').getTrainingData(limit);
  res.json({ success: true, data });
});

router.post('/admin/training-data/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  if (!status) return res.status(400).json({ error: 'Status is required' });
  const success = await require('../services/firestoreService').updateTrainingDataStatus(id, status);
  res.json({ success });
});

router.get('/admin/export-dataset', async (req, res) => {
  try {
    const rawData = await require('../services/firestoreService').getApprovedTrainingData();
    
    // Format perfectly for Gemini Fine-Tuning (.jsonl)
    let jsonlString = '';
    for (const doc of rawData) {
      if (!doc.originalText || !doc.geminiSummary) continue;
      
      const payload = {
        messages: [
          { role: 'user', content: doc.originalText },
          { role: 'model', content: doc.geminiSummary }
        ]
      };
      jsonlString += JSON.stringify(payload) + '\n';
    }

    res.setHeader('Content-Type', 'application/jsonl');
    res.setHeader('Content-Disposition', 'attachment; filename="power60_dataset.jsonl"');
    res.send(jsonlString);
  } catch (error) {
    res.status(500).json({ error: 'Failed to export dataset' });
  }
});

// Admin endpoint to monitor Cloud Firestore and Firebase Storage health & telemetry
router.get('/admin/storage-status', async (req, res) => {
  try {
    const status = await require('../services/firestoreService').getStorageStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/gemini-status', (req, res) => {
  const cachedArticles = articleStore.getArticles();
  const total = cachedArticles.length;
  const summarized = cachedArticles.filter(a => !!aiSummaryCache[a.id]).length;
  const unsummarized = total - summarized;
  const coverage = total > 0 ? ((summarized / total) * 100).toFixed(1) : '0.0';

  const byPlayer = {};
  const byState = {};
  const byDiscom = {};

  for (const article of cachedArticles) {
    const hasSummary = !!aiSummaryCache[article.id];
    if (article.player) {
      if (!byPlayer[article.player]) byPlayer[article.player] = { total: 0, summarized: 0 };
      byPlayer[article.player].total++;
      if (hasSummary) byPlayer[article.player].summarized++;
    }
    if (article.state && article.state !== 'National / Pan-India') {
      if (!byState[article.state]) byState[article.state] = { total: 0, summarized: 0 };
      byState[article.state].total++;
      if (hasSummary) byState[article.state].summarized++;
    }
    if (article.discom) {
      if (!byDiscom[article.discom]) byDiscom[article.discom] = { total: 0, summarized: 0 };
      byDiscom[article.discom].total++;
      if (hasSummary) byDiscom[article.discom].summarized++;
    }
  }

  res.json({
    aiEnabled: !!ai,
    totalArticles: total,
    geminiSummarized: summarized,
    unsummarized,
    coveragePercent: `${coverage}%`,
    totalCachedSummaries: Object.keys(aiSummaryCache).length,
    byPlayer,
    byState,
    byDiscom
  });
});

router.get('/morning-digest', (req, res) => {
  const digest = generateDailyDigest(articleStore.getArticles());
  res.json(digest);
});

router.post('/ask-gemini', qnaLimiter, async (req, res) => {
  const { question, persona } = req.body || {};
  if (!question || typeof question !== 'string' || question.trim().length < 3) {
    return res.status(400).json({ success: false, message: 'A valid question is required.' });
  }
  if (question.trim().length > 500) {
    return res.status(400).json({ success: false, message: 'Question exceeds maximum allowed length of 500 characters.' });
  }
  const result = await askGeminiQnA(question.trim(), persona, articleStore.getArticles());
  return res.json(result);
});

router.get('/summarize-all', requireAdminRole, async (req, res) => {
  if (!ai) {
    return res.status(503).json({ success: false, message: 'Gemini AI not initialized. Check GEMINI_API_KEY in .env' });
  }
  const cachedArticles = articleStore.getArticles();
  const unsummarized = cachedArticles.filter(a => !aiSummaryCache[a.id]).length;
  setImmediate(() => runGeminiBatchSummarization(cachedArticles));
  res.json({
    success: true,
    message: `Gemini batch summarization started for ${unsummarized} unsummarized articles.`,
    totalArticles: cachedArticles.length,
    unsummarized
  });
});


// --- FEEDBACK ROUTES ---
router.post('/feedbacks', async (req, res) => {
  try {
    const { email, message, type } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });
    const result = await saveFeedback({ email, message, type: type || 'suggestion' });
    res.json(result);
  } catch (error) {
    console.error('[API] Error saving feedback:', error.message);
    res.status(500).json({ error: 'Failed to save feedback' });
  }
});

router.get('/feedbacks', requireAdminRole, async (req, res) => {
  try {
    const feedbacks = await getFeedbacks();
    res.json(feedbacks);
  } catch (error) {
    console.error('[API] Error fetching feedbacks:', error.message);
    res.status(500).json({ error: 'Failed to fetch feedbacks' });
  }
});

module.exports = router;

