const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { GoogleGenAI } = require('@google/genai');
const {
  GEMINI_BATCH_SIZE,
  GEMINI_WAVE_DELAY_MS,
  MAX_CACHED_SUMMARIES,
} = require('../config/constants');
const {
  cleanHeadline,
  cleanSummaryOutput,
  isAuthenticAiSummary,
} = require('./classifierService');
const { calculateSimilarity } = require('./clusterService');
const { scrapeFullArticle } = require('./scraperService');
const {
  loadAllSummariesFromFirestore,
  saveSummaryToFirestore,
  saveTrainingDataToFirestore,
} = require('./firestoreService');
const { RSS_FEEDS } = require('../config/feeds');
const articleStore = require('./articleStore');

const apiKey = process.env.GEMINI_API_KEY;
let ai = null;
if (apiKey) {
  try {
    ai = new GoogleGenAI({ apiKey });
    console.log('[Gemini AI] Initialized successfully with API Key.');
  } catch (err) {
    console.warn('[Gemini AI] Initialization error:', err.message);
  }
} else {
  console.warn('[Gemini AI] No GEMINI_API_KEY found in .env. AI summarization will fall back to smart heuristic extractor.');
}

// In-memory RAM cache for 0ms API response times
let aiSummaryCache = {};
let hydrationPromise = null;

/**
 * Ensures Cloud Firestore summaries & articles are loaded into RAM at most once per cold boot.
 * Safe to await from request handlers so cold-started Cloud Functions serve cached Firestore articles in <1s.
 */
function ensureInitialHydration() {
  if (hydrationPromise) return hydrationPromise;
  hydrationPromise = (async () => {
    try {
      const cloudData = await loadAllSummariesFromFirestore();
      const summaryMap = cloudData.summaryMap || cloudData;
      const cloudArticles = cloudData.articles || [];
      const cloudCount = Object.keys(summaryMap).filter(k => k !== 'summaryMap' && k !== 'articles').length;
      if (cloudCount > 0) {
        let merged = 0;
        let rejected = 0;
        for (const [id, summary] of Object.entries(summaryMap)) {
          if (id !== 'summaryMap' && id !== 'articles' && !aiSummaryCache[id]) {
            const matchingArticle = cloudArticles.find(a => a.id === id);
            const title = matchingArticle ? matchingArticle.title : '';
            if (isAuthenticAiSummary(title, summary)) {
              aiSummaryCache[id] = summary;
              merged++;
            } else {
              rejected++;
            }
          }
        }
        if (merged > 0) {
          console.log(`[Firestore Sync] Loaded and merged ${merged} authentic AI summaries from Cloud Firestore into RAM (${rejected} invalid/pseudo-summaries filtered out).`);
        }
      }
      if (cloudArticles.length > 0) {
        for (const ca of cloudArticles) {
          if (ca && ca.id) {
            const hasAuthentic = isAuthenticAiSummary(ca.title, aiSummaryCache[ca.id] || ca.summary);
            ca.isAiGenerated = hasAuthentic;
            ca.isAiSummary = hasAuthentic;
            if (hasAuthentic && aiSummaryCache[ca.id]) {
              ca.summary = aiSummaryCache[ca.id];
            }
          }
        }
        articleStore.mergeArticles(cloudArticles);
        console.log(`[Firestore Sync] Hydrated articleStore with ${cloudArticles.length} complete articles from Cloud Firestore.`);
      }
    } catch (err) {
      console.warn('[Firestore Sync] Async sync warning:', err.message);
    }
  })();
  return hydrationPromise;
}

// Kick off background hydration immediately on module load
setImmediate(() => {
  ensureInitialHydration();
});



function pruneAiSummaryCache(activeArticles = []) {
  const cacheKeys = Object.keys(aiSummaryCache);
  if (cacheKeys.length > MAX_CACHED_SUMMARIES) {
    const validIds = new Set(activeArticles.map(a => a.id).filter(Boolean));
    for (const id of cacheKeys) {
      if (!validIds.has(id)) {
        delete aiSummaryCache[id];
        if (Object.keys(aiSummaryCache).length <= MAX_CACHED_SUMMARIES) break;
      }
    }
  }
}

function getLatestSummary(a) {
  if (!a) return '';
  const fromCache = a.id && aiSummaryCache[a.id];
  return fromCache || a.summary || '';
}

let geminiCoolingDownUntil = 0;
const failedSummarizationAttempts = new Map();

function findSimilarCachedSummary(targetTitle, targetPlayer, targetState, cachedArticles = []) {
  if (!targetTitle || !cachedArticles || cachedArticles.length === 0) return null;
  const cleanT = cleanHeadline(targetTitle);
  for (const article of cachedArticles) {
    if (!article.id || !aiSummaryCache[article.id] || aiSummaryCache[article.id].length < 100) continue;
    const sim = calculateSimilarity(article.title, cleanT);
    // Strict match only: identical or syndicated stories across publishers (sim >= 0.88)
    if (sim >= 0.88) {
      return aiSummaryCache[article.id];
    }
  }
  return null;
}

/**
 * Generates an executive summary grounded in actual scraped publisher article content.
 */
async function generateGeminiPowerSummary(articleId, title, snippet, category, player, state, discom, url, cachedArticles = [], articleData = null) {
  // Reject short or low-quality cached stubs (< 90 characters)
  if (articleId && aiSummaryCache[articleId] && isAuthenticAiSummary(title, aiSummaryCache[articleId])) {
    return aiSummaryCache[articleId];
  }
  const cleanTitle = cleanHeadline(title);

  const fullArticle = articleData || (cachedArticles && cachedArticles.find(a => a.id === articleId)) || null;
  const categoriesList = (fullArticle && Array.isArray(fullArticle.categories) && fullArticle.categories.length > 0)
    ? fullArticle.categories
    : (category ? [category] : ['generation']);
  const primarySource = (fullArticle && fullArticle.source) || 'PowerNews';
  const sourcesList = (fullArticle && Array.isArray(fullArticle.sources) && fullArticle.sources.length > 0)
    ? fullArticle.sources
    : [primarySource];
  const sourceLinksList = (fullArticle && Array.isArray(fullArticle.sourceLinks) && fullArticle.sourceLinks.length > 0)
    ? fullArticle.sourceLinks
    : (url ? [{ source: primarySource, url }] : []);

  // Strict check: only reuse if the exact same story exists (syndicated wire copy)
  const similarSummary = findSimilarCachedSummary(cleanTitle, player, state, cachedArticles);
  if (similarSummary) {
    console.log(`[Gemini AI] Reusing identical syndicated story summary for: "${cleanTitle.slice(0, 40)}"`);
    if (articleId) {
      aiSummaryCache[articleId] = similarSummary;
      saveSummaryToFirestore(articleId, similarSummary, {
        title: cleanTitle,
        category: categoriesList[0],
        categories: categoriesList,
        player: (fullArticle && fullArticle.player) || player || null,
        city: (fullArticle && fullArticle.city) || null,
        state: (fullArticle && fullArticle.state) || state || 'National / Pan-India',
        discom: (fullArticle && fullArticle.discom) || discom || null,
        url: (fullArticle && fullArticle.url) || url || '',
        source: primarySource,
        publishedAt: (fullArticle && fullArticle.publishedAt) || new Date().toISOString(),
        fullText: (fullArticle && fullArticle.fullText) || null,
        sources: sourcesList,
        sourceLinks: sourceLinksList,
        coverageCount: (fullArticle && typeof fullArticle.coverageCount === 'number') ? fullArticle.coverageCount : sourcesList.length,
        imageUrl: (fullArticle && fullArticle.imageUrl) || null,
        isAiGenerated: true,
      });
    }
    return similarSummary;
  }

  let articleContent = (fullArticle && fullArticle.fullText) || '';
  let articleImageUrl = (fullArticle && fullArticle.imageUrl) || null;

  // Step 1: Scrape real publisher article body if not already present
  if (!articleContent && url && url.startsWith('http')) {
    try {
      const scraped = await scrapeFullArticle(url);
      if (scraped && scraped.fullText && scraped.fullText.length >= 150) {
        articleContent = scraped.fullText;
        if (fullArticle) {
          fullArticle.fullText = articleContent;
        }
        console.log(`[Scraper] Successfully extracted ${articleContent.length} chars from actual article: ${url.slice(0, 60)}...`);
      }
      if (scraped && scraped.imageUrl) {
        articleImageUrl = scraped.imageUrl;
        if (fullArticle) {
          fullArticle.imageUrl = scraped.imageUrl;
        }
      }
    } catch (err) {
      console.warn(`[Scraper] Could not scrape ${url.slice(0, 50)}: ${err.message}`);
    }
  }

  // Resilient grounding: If full article scrape returned < 120 chars, use authentic publisher snippet
  let sourceTextForAi = articleContent;
  let isSnippetGrounded = false;
  if (!sourceTextForAi || sourceTextForAi.length < 120) {
    const rawSnippet = (snippet && snippet.length >= 35) ? snippet : ((fullArticle && fullArticle.summary) || '');
    if (rawSnippet && rawSnippet.length >= 35) {
      sourceTextForAi = `${cleanTitle}. ${rawSnippet}`;
      isSnippetGrounded = true;
    }
  }

  // If both full article and snippet are completely missing or too short, record failed attempt
  if (!sourceTextForAi || sourceTextForAi.length < 40) {
    if (articleId) {
      failedSummarizationAttempts.set(articleId, (failedSummarizationAttempts.get(articleId) || 0) + 1);
    }
    return null;
  }

  // Step 2: Single-pass structured classification & narrative synthesis via Gemini AI
  if (ai && Date.now() > geminiCoolingDownUntil) {
    const prompt = `You are the Chief Editor and Senior Power Sector Intelligence Analyst for PowerNews India.
Analyze the following article and determine whether it genuinely pertains to the Indian power, electricity, or renewable energy sector (generation, transmission, distribution, tariffs, renewables, SCADA, DISCOMs, or grid equipment).

Return a strictly valid JSON object with the following schema:
{
  "is_power_sector": boolean,
  "primary_category": string ("generation", "transmission", "distribution", "renewables", "tariffs", "smart meters", "scada", or "policy"),
  "operational_metrics": array of strings (quantitative facts extracted directly from text like MW, GW, Rs Crore, kV, Rs/kWh),
  "city": string or null (specific Indian city, district, or project location if explicitly named, or null),
  "executive_brief": string (strictly under 60 words — crisp 40 to 55 words single fluid narrative paragraph, dense with facts, zero fluff, no bullets)
}

STRICT DOMAIN BOUNDARIES:
1. "is_power_sector" MUST be set to FALSE for personal tragedies, crimes, vehicular road accidents, murders, suicides, body discoveries, or domestic incidents involving individual utility staff. Only systemic occupational/industrial grid events (e.g. substation explosions, fatal electrocution while repairing live high-voltage feeders leading to regulatory safety inquiry) qualify as power sector news.
2. "is_power_sector" MUST be set to FALSE if the article lacks any industrial, regulatory, technological, or systemic utility relevance.

STRICT WRITING CONSTRAINTS:
1. The executive_brief MUST be strictly UNDER 60 words (target 40-55 words).
2. Pack in quantitative data (MW, GW, kV, Rs Crore, tariffs) and strategic grid impact if present in the text.
3. Write a single fluid paragraph with no bullet points, no introductory pleasantries, and no trailing boilerplate.
4. ABSOLUTE PROHIBITION ON META-COMMENTARY: NEVER write excuses or disclaimers about missing metrics or the briefing itself (e.g., do NOT write "While involving a utility stakeholder, the incident lacks direct operational or financial metrics", or "No financial details were disclosed", or "The article does not provide quantitative data"). Strictly narrate real-world facts with dignity, objectivity, and professional journalistic tone.

ARTICLE METADATA:
Headline: ${cleanTitle}
Key Entity: ${player || 'Power Sector Stakeholder'}
Geography: ${state || 'National / Pan-India'} ${discom ? `(${discom})` : ''}

${isSnippetGrounded ? 'AUTHENTIC DISPATCH SNIPPET:' : 'ACTUAL ARTICLE CONTENT:'}
"""
${sourceTextForAi.slice(0, 4000)}
"""`;

    const envModel = process.env.GEMINI_MODEL ? process.env.GEMINI_MODEL.trim() : null;
    const defaultModels = ['gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite'];
    const modelsToTry = envModel
      ? [envModel, ...defaultModels].filter((v, i, a) => a.indexOf(v) === i)
      : defaultModels;

    for (const model of modelsToTry) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
          },
        });

        let parsed = null;
        try {
          parsed = JSON.parse(response.text);
        } catch (_) {
          const match = (response.text || '').match(/\{[\s\S]*\}/);
          if (match) {
            try { parsed = JSON.parse(match[0]); } catch (__) {}
          }
        }

        if (parsed) {
          // If Gemini classified this article as NOT belonging to the power sector:
          if (parsed.is_power_sector === false) {
            console.log(`[Gemini Gate] Dropped non-power article: "${cleanTitle.slice(0, 50)}"`);
            if (fullArticle) {
              fullArticle.isRejected = true;
            }
            return null;
          }

          let aiText = cleanSummaryOutput(parsed.executive_brief || '');
          if (aiText && aiText.length > 25) {
            // Ensure crisp narrative ending on a complete sentence (target 40–60 words)
            const words = aiText.split(/\s+/).filter(Boolean);
            if (words.length > 65) {
              const candidate = words.slice(0, 65).join(' ');
              const lastPeriod = candidate.lastIndexOf('.');
              if (lastPeriod > candidate.length * 0.60) {
                aiText = candidate.slice(0, lastPeriod + 1).trim();
              } else {
                aiText = candidate.replace(/[,;:\s]+$/, '') + '.';
              }
            } else if (!/[.!?]$/.test(aiText.trim())) {
              aiText = aiText.trim() + '.';
            }

            if (articleId) {
              aiSummaryCache[articleId] = aiText;
              if (fullArticle) {
                fullArticle.summary = aiText;
                fullArticle.isAiGenerated = true;
                fullArticle.isAiSummary = true;
                if (parsed.primary_category && !categoriesList.includes(parsed.primary_category.toLowerCase())) {
                  categoriesList.unshift(parsed.primary_category.toLowerCase());
                }
                fullArticle.categories = categoriesList;
                fullArticle.category = categoriesList[0];
                if (Array.isArray(parsed.operational_metrics) && parsed.operational_metrics.length > 0) {
                  fullArticle.operationalMetrics = parsed.operational_metrics;
                }
                if (parsed.city && typeof parsed.city === 'string' && parsed.city.length > 2 && parsed.city.toLowerCase() !== 'null') {
                  fullArticle.city = parsed.city.trim();
                }
                if (articleImageUrl && !fullArticle.imageUrl) {
                  fullArticle.imageUrl = articleImageUrl;
                }
                fullArticle.fullText = articleContent;
              }

              saveSummaryToFirestore(articleId, aiText, {
                title: cleanTitle,
                category: categoriesList[0],
                categories: categoriesList,
                player: (fullArticle && fullArticle.player) || player || null,
                city: (fullArticle && fullArticle.city) || (parsed && parsed.city) || null,
                state: (fullArticle && fullArticle.state) || state || 'National / Pan-India',
                discom: (fullArticle && fullArticle.discom) || discom || null,
                url: (fullArticle && fullArticle.url) || url || '',
                source: primarySource,
                publishedAt: (fullArticle && fullArticle.publishedAt) || new Date().toISOString(),
                fullText: articleContent,
                operationalMetrics: (fullArticle && fullArticle.operationalMetrics) || (parsed.operational_metrics || []),
                sources: sourcesList,
                sourceLinks: sourceLinksList,
                coverageCount: (fullArticle && typeof fullArticle.coverageCount === 'number') ? fullArticle.coverageCount : sourcesList.length,
                imageUrl: (fullArticle && fullArticle.imageUrl) || articleImageUrl || null,
                isAiGenerated: true,
              });

              // [Power60 Flywheel] Log the original text + both summaries asynchronously
              setImmediate(() => {
                const feedDef = RSS_FEEDS.find(f => f.source === primarySource);
                const isStrictB2B = feedDef ? feedDef.isStrictPowerFeed : false;
                
                saveTrainingDataToFirestore({
                  articleId,
                  title: cleanTitle,
                  publisher: primarySource,
                  originalText: articleContent,
                  nativeSummary: (fullArticle && fullArticle.summary) || snippet || null,
                  geminiSummary: aiText,
                  categories: categoriesList,
                  isStrictB2B,
                });
              });
            }
            if (articleId) {
              failedSummarizationAttempts.delete(articleId);
            }
            const wordCount = aiText.split(/\s+/).filter(Boolean).length;
            console.log(`[Gemini AI] Synthesized narrative story (${wordCount} words) for "${cleanTitle.slice(0, 40)}" via ${model}`);
            return aiText;
          }
        }
      } catch (err) {
        if (err.message && (err.message.includes('429') || err.message.includes('503'))) {
          console.warn(`[Gemini AI] Quota/high-demand on model ${model}. Trying fallback model...`);
          continue;
        } else {
          console.warn(`[Gemini AI] Error with model ${model} for "${cleanTitle.slice(0, 40)}":`, err.message);
        }
      }
    }
    // If all models hit quota or failed, brief cooldown before next attempt
    if (articleId) {
      failedSummarizationAttempts.set(articleId, (failedSummarizationAttempts.get(articleId) || 0) + 1);
    }
    geminiCoolingDownUntil = Date.now() + 20000;
  }

  // Step 3: Executive Narrative Fallback Synthesizer (Zero-Downtime Resilience)
  let fallbackText = '';
  if (articleContent && articleContent.length > 80) {
    const sentences = articleContent
      .split(/(?<=[.!?])\s+/)
      .map(s => s.trim())
      .filter(s => s.length > 25 && !s.toLowerCase().startsWith(cleanTitle.toLowerCase().slice(0, 20)));

    if (sentences.length >= 2) {
      fallbackText = `${sentences[0]} ${sentences[1]}`;
    } else if (sentences.length === 1) {
      fallbackText = sentences[0];
    }
  }

  if (!fallbackText || fallbackText.length < 35) {
    if (snippet && snippet.length >= 35) {
      fallbackText = `${cleanTitle}. ${snippet.trim()}`;
    } else {
      fallbackText = `${cleanTitle}. The Indian power and renewable energy sector is advancing strategic capacity additions and infrastructure deployment across utilities.`;
    }
  }

  const result = cleanSummaryOutput(fallbackText);
  const words = result.split(/\s+/).filter(Boolean);
  let cleanNarrative = result;
  if (words.length > 60) {
    const candidate = words.slice(0, 60).join(' ');
    const lastDot = candidate.lastIndexOf('.');
    cleanNarrative = (lastDot > candidate.length * 0.6) ? candidate.slice(0, lastDot + 1).trim() : candidate.replace(/[,;:\s]+$/, '') + '.';
  } else if (!/[.!?]$/.test(cleanNarrative)) {
    cleanNarrative = cleanNarrative + '.';
  }

  // Validate narrative quality against anti-mirror & length standards
  const isAuthentic = isAuthenticAiSummary(cleanTitle, cleanNarrative);

  if (articleId && isAuthentic) {
    aiSummaryCache[articleId] = cleanNarrative;
    saveSummaryToFirestore(articleId, cleanNarrative, {
      title: cleanTitle,
      url: url || '',
      source: primarySource,
      categories: categoriesList,
      player: player || null,
      city: city || null,
      state: state || 'National / Pan-India',
      discom: discom || null,
      imageUrl: articleImageUrl || (fullArticle && fullArticle.imageUrl) || null,
      coverageCount: (fullArticle && fullArticle.coverageCount) || 1,
      sources: (fullArticle && fullArticle.sources) || [primarySource],
      sourceLinks: (fullArticle && fullArticle.sourceLinks) || (url ? [{ source: primarySource, url }] : []),
      isAiSummary: true,
      isAiGenerated: true,
      publishedAt: (fullArticle && fullArticle.publishedAt) || new Date().toISOString(),
    });
  }

  if (fullArticle) {
    fullArticle.summary = cleanNarrative;
    fullArticle.isAiGenerated = isAuthentic;
    fullArticle.isAiSummary = isAuthentic;
    if (articleContent) fullArticle.fullText = articleContent;
    if (articleImageUrl && !fullArticle.imageUrl) fullArticle.imageUrl = articleImageUrl;
  }
  return isAuthentic ? cleanNarrative : null;
}

/**
 * Batched background summarization queue
 */
async function runGeminiBatchSummarization(articles = []) {
  if (!articles || articles.length === 0) return;

  // Filter unsummarized and exclude articles that have failed repeatedly (>= 2 times) to prevent head-of-line blocking
  const candidates = articles.filter(a => a.id && !aiSummaryCache[a.id] && (failedSummarizationAttempts.get(a.id) || 0) < 2);
  if (candidates.length === 0) {
    console.log('[Gemini AI] All active articles already summarized or currently cooling down — nothing to do.');
    return;
  }

  // Sort candidates strictly NEWEST FIRST so fresh breaking news from today is prioritized and summarized immediately
  candidates.sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0));

  const unsummarized = candidates.slice(0, 4); // Capped to 4 per wave to guarantee <15s compute duration

  console.log(`[Gemini AI] Starting recency-first batch summarization: ${unsummarized.length} articles (newest: "${unsummarized[0]?.title?.slice(0, 40)}")...`);
  let processed = 0;

  for (let i = 0; i < unsummarized.length; i += GEMINI_BATCH_SIZE) {
    if (ai && Date.now() < geminiCoolingDownUntil) {
      const waitMs = geminiCoolingDownUntil - Date.now() + 1500;
      console.log(`[Gemini AI] Quota cooling down. Waiting ${Math.ceil(waitMs / 1000)}s before resuming batch (${processed}/${unsummarized.length} done so far)...`);
      await new Promise(r => setTimeout(r, waitMs));
    }

    const wave = unsummarized.slice(i, i + GEMINI_BATCH_SIZE);

    await Promise.allSettled(
      wave.map(async (a) => {
        try {
          const aiSum = await generateGeminiPowerSummary(
            a.id, a.title, a.summary,
            (a.categories && a.categories[0]) || 'generation', a.player, a.state, a.discom, a.url, articles, a
          );
          if (a.isRejected) {
            const idx = articles.findIndex(art => art.id === a.id);
            if (idx !== -1) {
              articles.splice(idx, 1);
            }
            articleStore.removeArticle(a.id);
            return;
          }
          if (aiSum && aiSum.length >= 75 && !aiSum.startsWith('• ') && aiSum.toLowerCase() !== a.title.trim().toLowerCase()) {
            a.summary = aiSum;
            processed++;
          }
        } catch (_) { /* non-fatal */ }
      })
    );

    if (i + GEMINI_BATCH_SIZE < unsummarized.length) {
      const waveDelay = (ai && Date.now() > geminiCoolingDownUntil) ? GEMINI_WAVE_DELAY_MS : 50;
      await new Promise(r => setTimeout(r, waveDelay));
    }
  }

  console.log(`[Gemini AI] Batch complete: ${processed}/${unsummarized.length} articles summarized. Total RAM cache: ${Object.keys(aiSummaryCache).length}`);
}

// Daily Digest Cache
let dailyDigestCache = {};

function generateDailyDigest(cachedArticles = []) {
  const todayKey = new Date().toISOString().slice(0, 10);
  const cachedDigest = dailyDigestCache[todayKey];

  // If cached digest exists, check if all items have genuine AI summaries.
  // If any item was cached before its AI summary was ready, but an AI summary is now available, refresh the digest!
  if (cachedDigest && cachedDigest.items.length >= 3) {
    const hasUnsummarizedItems = cachedDigest.items.some(it => !it.isAiSummary);
    const anyNewlySummarized = hasUnsummarizedItems && cachedDigest.items.some(it =>
      it.articleId && aiSummaryCache[it.articleId] && aiSummaryCache[it.articleId].length >= 75 && !aiSummaryCache[it.articleId].startsWith('• ')
    );
    if (!anyNewlySummarized && !hasUnsummarizedItems) {
      return cachedDigest;
    }
  }

  const selected = [];
  const usedIds = new Set();

  function pickOne(predicate, pillarLabel) {
    // Strictly pick an article matching predicate that already has a genuine Gemini AI summary
    const candidate = cachedArticles.find(a =>
      !usedIds.has(a.id) &&
      predicate(a) &&
      a.id &&
      aiSummaryCache[a.id] &&
      aiSummaryCache[a.id].length >= 75 &&
      !aiSummaryCache[a.id].startsWith('• ') &&
      !aiSummaryCache[a.id].startsWith('- ') &&
      !aiSummaryCache[a.id].startsWith('* ') &&
      aiSummaryCache[a.id].toLowerCase() !== (a.title || '').trim().toLowerCase()
    );

    if (candidate) {
      usedIds.add(candidate.id);
      const fullSummary = aiSummaryCache[candidate.id];
      const firstSentence = fullSummary.split(/[.!?]\s+/)[0].trim();
      const cleanBullet = firstSentence.endsWith('.') ? firstSentence : `${firstSentence}.`;

      selected.push({
        pillar: pillarLabel,
        articleId: candidate.id,
        headline: cleanHeadline(candidate.title),
        bullet: cleanBullet,
        fullSummary: fullSummary,
        source: candidate.source,
        sources: candidate.sources || [candidate.source],
        coverageCount: candidate.coverageCount || 1,
        state: candidate.state,
        player: candidate.player,
        url: candidate.url,
        isAiSummary: true,
      });
    }
  }

  pickOne(a => (a.categories || []).some(c => ['transmission', 'scada', 'substation'].includes(c.toLowerCase())) || /transmission|substation|hvdc|grid|scada/i.test(a.title), 'Transmission & Grid');
  pickOne(a => (a.categories || []).some(c => ['renewables', 'generation'].includes(c.toLowerCase())) || /solar|wind|tender|auction|bess|green energy/i.test(a.title), 'Renewables & Generation');
  pickOne(a => (a.categories || []).some(c => ['distribution', 'smart meters', 'tariffs'].includes(c.toLowerCase())) || /discom|meter|tariff|rdss|consumer|bill/i.test(a.title), 'DISCOMs & Smart Metering');
  pickOne(a => a.player && a.player !== 'Power Sector Stakeholder' && /bhel|hitachi|siemens|abb|schneider|apar|genus|premier|waaree|inox|suzlon|larsen/i.test(a.player), 'OEMs & Equipment');
  pickOne(a => /cerc|serc|cea|ministry|ntpc|powergrid|nhpc|sjvn|seci/i.test(a.title + (a.player || '')), 'Policy & Regulators');

  // Fill up to 5 items if any pillar was missing, strictly using AI-summarized articles
  const remainingCandidates = cachedArticles
    .filter(a =>
      !usedIds.has(a.id) &&
      a.id &&
      aiSummaryCache[a.id] &&
      aiSummaryCache[a.id].length >= 75 &&
      !aiSummaryCache[a.id].startsWith('• ') &&
      !aiSummaryCache[a.id].startsWith('- ') &&
      !aiSummaryCache[a.id].startsWith('* ') &&
      aiSummaryCache[a.id].toLowerCase() !== (a.title || '').trim().toLowerCase()
    )
    .sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0));

  for (const a of remainingCandidates) {
    if (selected.length >= 5) break;
    usedIds.add(a.id);
    const fullSummary = aiSummaryCache[a.id];
    const firstSentence = fullSummary.split(/[.!?]\s+/)[0].trim();
    const cleanBullet = firstSentence.endsWith('.') ? firstSentence : `${firstSentence}.`;

    selected.push({
      pillar: a.categories && a.categories[0] ? a.categories[0].toUpperCase() : 'Sector News',
      articleId: a.id,
      headline: cleanHeadline(a.title),
      bullet: cleanBullet,
      fullSummary: fullSummary,
      source: a.source,
      sources: a.sources || [a.source],
      coverageCount: a.coverageCount || 1,
      state: a.state,
      player: a.player,
      url: a.url,
      isAiSummary: isAi,
    });
  }

  const expandForTTS = (text) => {
    if (!text) return '';
    return text
      .replace(/₹/g, 'Rupees ')
      .replace(/\bRs\.?\b/g, 'Rupees ')
      .replace(/\bcr\b/gi, 'crore')
      .replace(/\bMW\b/g, 'Megawatts')
      .replace(/\bGW\b/g, 'Gigawatts')
      .replace(/\bkV\b/g, 'kilovolts')
      .replace(/\bPGCIL\b/g, 'Power Grid Corporation')
      .replace(/\bNTPC\b/g, 'N.T.P.C.')
      .replace(/\bSECI\b/g, 'S.E.C.I.')
      .replace(/\bMoP\b/g, 'Ministry of Power')
      .replace(/\bCERC\b/g, 'C.E.R.C.')
      .replace(/\bDISCOMs\b/gi, 'distribution companies')
      .replace(/\bDISCOM\b/gi, 'distribution company')
      .replace(/\bBESS\b/g, 'Battery Energy Storage Systems')
      .replace(/\bHVDC\b/g, 'High Voltage D.C.')
      .replace(/\bEPC\b/g, 'E.P.C.')
      .replace(/\bTBCB\b/g, 'T.B.C.B.')
      .replace(/&/g, 'and');
  };

  const broadcastTransitions = [
    "Leading our headlines,",
    "Turning to",
    "In other developments,",
    "Moving on to",
    "And finally, wrapping up our digest,"
  ];

  let audioScript = `Good morning. You're tuned into the Daily Power Executive Briefing. Here are the top stories shaping the Indian grid today. `;

  selected.forEach((item, idx) => {
    const transition = idx === 0
      ? broadcastTransitions[0]
      : (idx === selected.length - 1 ? broadcastTransitions[4] : broadcastTransitions[(idx % 3) + 1]);

    const pillarTTS = expandForTTS(item.pillar);
    const headlineTTS = expandForTTS(item.headline);
    const bulletTTS = expandForTTS(item.bullet);

    audioScript += `${transition} the ${pillarTTS} sector: ${headlineTTS}. ${bulletTTS}. `;
  });

  audioScript += `That concludes your executive power digest for today. Thank you for listening, and have a highly productive day ahead!`;

  const digest = {
    date: todayKey,
    title: 'Daily Power Executive Briefing',
    subtitle: `${selected.length} Top Grid, DISCOM & OEM Developments`,
    generatedAt: new Date().toISOString(),
    audioScript,
    items: selected
  };

  if (selected.length >= 3) {
    dailyDigestCache = { [todayKey]: digest };
  }
  return digest;
}

/**
 * Interactive Q&A with Gemini using cached articles as grounded context
 */
async function askGeminiQnA(question, persona, cachedArticles = []) {
  const qTrim = (question || '').trim();
  const qLower = qTrim.toLowerCase();

  const queryTokens = qLower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length > 2);
  const scored = cachedArticles.map(a => {
    let score = 0;
    const latestSum = getLatestSummary(a);
    const text = `${a.title} ${latestSum} ${a.player || ''} ${a.state || ''} ${a.discom || ''} ${(a.categories || []).join(' ')}`.toLowerCase();
    for (const t of queryTokens) {
      if (text.includes(t)) score += 10;
      if ((a.title || '').toLowerCase().includes(t)) score += 15;
    }
    return { article: a, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const topMatches = scored.filter(s => s.score > 0).slice(0, 8).map(s => s.article);
  const contextArticles = topMatches.length >= 2 ? topMatches : cachedArticles.slice(0, 5);

  const contextText = contextArticles.map((a, i) =>
    `[${i + 1}] "${a.title}" (${a.publishedAt ? a.publishedAt.slice(0, 10) : ''} | ${a.source || 'PowerNews'} | Category: ${a.categories ? a.categories.join(', ') : 'General'} | Player: ${a.player || 'Sector'} | State: ${a.state || 'National'})\nSummary: ${getLatestSummary(a)}`
  ).join('\n\n');

  const personaContext = persona && persona !== 'all'
    ? `The user's sector role is: ${persona.toUpperCase()}. Prioritize operational, financial, and regulatory aspects most relevant to this role.`
    : `The user is an Indian Power Sector executive or engineer.`;

  const prompt = `You are "PowerNews Grid AI" — an elite Senior Analyst specializing in the Indian Power & Energy Grid (Generation, Transmission, Distribution, Renewables, Utilities, DISCOMs, OEMs, and Regulations).

${personaContext}

USER QUESTION: "${qTrim}"

CURRENT SECTOR INTELLIGENCE & NEWS CONTEXT:
${contextText}

INSTRUCTIONS:
1. Provide a direct, authoritative, and fact-grounded answer based on the sector news and domain knowledge.
2. Structure your response as a short story covering the complete answer in 3 to 5 sequential bullet points:
   - • **What's happening** (REQUIRED) — The core development, decision, or status
   - • **Key figures & facts** (only if data exists) — Specific metrics, capacities, costs, dates, or entities; omit if unavailable
   - • **Grid / regulatory impact** (only if applicable) — Operational, policy, or sector-level implication; omit if not relevant
   - • **Stakeholder angle** (only if applicable) — Who is affected and how (DISCOM, OEM, PSU, etc.)
   - • **Outlook / next steps** (only if applicable) — What comes next or the broader significance
   - Only include bullets where the information genuinely exists. Do not pad with generic content.
3. If specific citations apply from the context, mention the publisher or entity (e.g. "According to POWERGRID...", "As per CERC norms...").
4. Keep the response crisp, professional, and directly actionable for grid, DISCOM, OEM and other power sector professionals.`;

  if (ai && Date.now() > geminiCoolingDownUntil) {
    const envModel = process.env.GEMINI_MODEL ? process.env.GEMINI_MODEL.trim() : null;
    const modelsToTry = envModel ? [envModel, 'gemini-flash-lite-latest', 'gemini-3.5-flash-lite'] : ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-3.5-flash'];

    for (const model of modelsToTry) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
        });

        const answer = (response.text || '').trim();
        if (answer.length > 40) {
          return {
            success: true,
            question: qTrim,
            answer,
            groundingArticles: contextArticles.slice(0, 4).map(a => ({
              id: a.id,
              title: a.title,
              source: a.source,
              publishedAt: a.publishedAt,
              url: a.url,
            })),
          };
        }
      } catch (err) {
        if (err.message && err.message.includes('429')) {
          geminiCoolingDownUntil = Date.now() + 30000;
          console.warn(`[Gemini AI Q&A] Quota cooling down (429). Pausing for 30s.`);
          break; // Stop trying other models on quota error
        }
        console.warn(`[Gemini AI Q&A] Error with model ${model}:`, err.message);
      }
    }
  }

  // Fallback
  const fallbackBulletPoints = contextArticles.slice(0, 3).map(a => `• **${a.title}**: ${a.summary.slice(0, 150)}...`).join('\n\n');
  const heuristicAnswer = `**Executive Takeaway**:\nBased on current sector intelligence on "${qTrim}", state utilities, grid operators, and OEMs are actively executing related milestones.\n\n**Key Grid Developments & Data**:\n${fallbackBulletPoints}\n\n**Strategic Outlook**:\nStakeholders are tracking regulatory notifications and tender timelines to optimize project commissioning.`;

  return {
    success: true,
    question: qTrim,
    answer: heuristicAnswer,
    groundingArticles: contextArticles.slice(0, 3).map(a => ({
      id: a.id,
      title: a.title,
      source: a.source,
      publishedAt: a.publishedAt,
      url: a.url,
    })),
  };
}

async function discoverNewKeywordsFromNews(articles, existingKeywords = []) {
  if (!ai || articles.length === 0) return { success: false, message: 'AI not configured or no articles provided.' };

  const recentContent = articles.slice(0, 300).map(a => `${a.title} - ${a.summary}`).join('\n\n');
  const existingListStr = existingKeywords.join(', ');

  const prompt = `You are an expert analyst in the Indian Power Sector.
Review the following recent news articles and identify emerging technologies, new OEMs, grid policies, or key stakeholders gaining traction.
Compare them against our current tracked list: [${existingListStr}].

Return a JSON array of the top 5 to 10 NEW keywords or entities we should add to our system to ensure we don't miss anything.
Output strictly valid JSON array of strings (e.g., ["STATCOM", "Green Hydrogen", "Apar Industries"]). No markdown wrapping.

Recent News Context:
${recentContent.substring(0, 40000)} // Ensure we don't blow up token limits
`;

  try {
    const model = process.env.GEMINI_MODEL ? process.env.GEMINI_MODEL.trim() : 'gemini-flash-lite-latest';
    const response = await ai.models.generateContent({
      model: model,
      contents: prompt,
    });
    
    let text = (response.text || '').trim();
    if (text.startsWith('\`\`\`json')) text = text.replace(/\`\`\`json/, '');
    if (text.startsWith('\`\`\`')) text = text.replace(/\`\`\`/, '');
    if (text.endsWith('\`\`\`')) text = text.replace(/\`\`\`$/, '');
    
    const suggestedKeywords = JSON.parse(text.trim());
    return { success: true, suggestedKeywords };
  } catch (err) {
    console.warn('[Gemini Discovery] Error:', err.message);
    return { success: false, error: err.message };
  }
}

module.exports = {
  ai,
  aiSummaryCache,
  geminiCoolingDownUntil,
  ensureInitialHydration,
  pruneAiSummaryCache,
  getLatestSummary,
  findSimilarCachedSummary,
  generateGeminiPowerSummary,
  runGeminiBatchSummarization,
  generateDailyDigest,
  askGeminiQnA,
  discoverNewKeywordsFromNews,
};
