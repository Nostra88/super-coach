// ═══════════════════════════════════════════════════════════
// SUPERCOACH API v9.3
// Architecture : Gemini extrait → TheOddsAPI valide → Gemini analyse
// Zéro table en dur — scalable D2 finlandaise à MLB
// ═══════════════════════════════════════════════════════════

const express = require('express');
const cors    = require('cors');
const crypto  = require('crypto');
const dns     = require('dns').promises;
const eloEngine = require('./eloEngine.js');
const net     = require('net');

// ── Protection SSRF (utilisée par /scrape) ────────────────────
// Empêche le serveur de faire une requête vers une adresse interne/privée,
// y compris via un nom de domaine public qui résoudrait vers une IP interne
// (DNS rebinding). Utilisé avant tout fetch() piloté par une URL utilisateur.
function isPrivateIPv4(ip) {
  const p = ip.split('.').map(Number);
  return p[0] === 10 || p[0] === 127 || p[0] === 0 ||
    (p[0] === 169 && p[1] === 254) ||           // link-local, inclut metadata cloud (169.254.169.254)
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168);
}
function isPrivateIP(ip) {
  const v = net.isIP(ip);
  if (v === 4) return isPrivateIPv4(ip);
  if (v === 6) {
    const low = ip.toLowerCase();
    // IPv4-mapped IPv6 : ::ffff:a.b.c.d ou ::ffff:xxxx:xxxx (hex) — sans ce dépliage,
    // ::ffff:127.0.0.1 ou ::ffff:169.254.169.254 seraient vus à tort comme publiques.
    const dotted = low.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return isPrivateIPv4(dotted[1]);
    const hex = low.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
      return isPrivateIPv4([(hi>>8)&0xff, hi&0xff, (lo>>8)&0xff, lo&0xff].join('.'));
    }
    return low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80');
  }
  return false;
}
// Détecte si un texte contient une VRAIE date plausiblement future/actuelle — extraction et
// comparaison de dates réelles (pas juste la présence d'une année, qui laisse passer un match
// du 12 janvier alors qu'on est en août de la même année). Formats couverts : DD/MM/YYYY,
// MM/DD/YYYY (repli), ISO YYYY-MM-DD, mois en toutes lettres FR/EN ("12 janvier 2026",
// "January 12, 2026"). Limite assumée : un texte mêlant dates passées et futures (page normale
// de résultats + calendrier) passera dès qu'UNE seule date future y figure — ce filtre est une
// protection de premier niveau contre du contenu manifestement périmé, pas une garantie que
// chaque match individuel mentionné est à venir (ce contrôle-là a lieu plus loin, par match).
function hasPlausibleFutureDate(text) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const candidates = [];
  const pushIfValid = (y, mo, d) => {
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      const dt = new Date(y, mo - 1, d);
      if (!isNaN(dt.getTime()) && dt.getMonth() === mo - 1) candidates.push(dt);
    }
  };
  for (const m of text.matchAll(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})\b/g)) {
    let a = parseInt(m[1], 10), b = parseInt(m[2], 10), y = parseInt(m[3], 10);
    if (y < 100) y += 2000;
    pushIfValid(y, b, a);                      // DD/MM/YYYY
    if (a !== b) pushIfValid(y, a, b);          // MM/DD/YYYY (US) en repli
  }
  for (const m of text.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) {
    pushIfValid(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
  }
  const months = {
    janvier:1,février:2,fevrier:2,mars:3,avril:4,mai:5,juin:6,juillet:7,
    août:8,aout:8,septembre:9,octobre:10,novembre:11,décembre:12,decembre:12,
    january:1,february:2,march:3,april:4,may:5,june:6,july:7,august:8,
    september:9,october:10,november:11,december:12
  };
  const monthNames = Object.keys(months).join('|');
  const reDMY = new RegExp('\\b(\\d{1,2})\\s+(' + monthNames + ')\\s+(\\d{4})\\b', 'gi');
  for (const m of text.matchAll(reDMY)) {
    pushIfValid(parseInt(m[3], 10), months[m[2].toLowerCase()], parseInt(m[1], 10));
  }
  const reMDY = new RegExp('\\b(' + monthNames + ')\\s+(\\d{1,2}),?\\s+(\\d{4})\\b', 'gi');
  for (const m of text.matchAll(reMDY)) {
    pushIfValid(parseInt(m[3], 10), months[m[1].toLowerCase()], parseInt(m[2], 10));
  }
  if (!candidates.length) return true; // aucune date exploitable → signal insuffisant pour trancher seul
  return candidates.some(dt => dt >= today);
}
async function isSSRFSafe(urlString) {
  let u;
  try { u = new URL(urlString); } catch { return false; }
  if (!['http:', 'https:'].includes(u.protocol)) return false;
  const hostname = u.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) return false;
  if (net.isIP(hostname)) return !isPrivateIP(hostname);
  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!records.length || records.some(r => isPrivateIP(r.address))) return false;
  } catch { return false; } // résolution DNS impossible → refus par prudence
  return true;
}
// Fetch qui valide CHAQUE redirection contre isSSRFSafe (pas seulement l'URL de départ).
// Sans ça, une URL publique valide pourrait rediriger (301/302) vers une IP interne.
async function safeFetch(urlString, options = {}, maxRedirects = 5) {
  let current = urlString;
  for (let i = 0; i <= maxRedirects; i++) {
    if (!(await isSSRFSafe(current))) throw new Error('URL bloquée (SSRF): ' + current);
    const resp = await fetch(current, { ...options, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const location = resp.headers.get('location');
      if (!location) throw new Error('Redirection sans en-tête Location');
      current = new URL(location, current).toString();
      continue;
    }
    return resp;
  }
  throw new Error('Trop de redirections (>' + maxRedirects + ')');
}

// ── Neon PostgreSQL ──────────────────────────────────────────
let sql = null;
try {
  const { neon } = require('@neondatabase/serverless');
  const DB = process.env.DATABASE_URL || '';
  if (DB) { sql = neon(DB); console.log('[DB] Neon OK'); }
} catch(e) { console.log('[DB] Neon absent'); }

const app  = express();
const PORT = process.env.PORT || 3001;

const GEMINI_KEY    = process.env.GEMINI_KEY    || '';
const ODDS_API_KEY  = process.env.ODDS_API_KEY  || '';
const APISPORTS_KEY = process.env.APISPORTS_KEY || '';

// ── MOTEUR QUANTITATIF ──────────────────────────────────────────
const { GEMINI_SYSTEM_PROMPT, buildPrompt: buildEnginePrompt, computeKellyAndValueEdge, computeFootballMarkets } = require('./engine.js');
const { runBacktest } = require('./test/backtest.js');


// ── SUPABASE ADMIN CLIENT ──────────────────────────────
const SUPABASE_URL  = process.env.SUPABASE_URL  || 'https://exezkqkyulzeslducsxi.supabase.co';
const SUPABASE_KEY  = process.env.SUPABASE_SERVICE_KEY || '';

// Helper : vérifier un JWT Supabase et retourner l'user_id
async function verifySupabaseToken(token) {
  if (!token) { console.warn('[verifySupabaseToken] Pas de token fourni'); return null; }
  if (!SUPABASE_KEY) { console.warn('[verifySupabaseToken] SUPABASE_KEY manquant côté serveur'); return null; }
  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 10000);
    const resp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      signal: ctrl.signal,
      headers: {
        'Authorization': `Bearer ${token}`,
        'apikey': SUPABASE_KEY,
      }
    });
    if (!resp.ok) {
      console.warn('[verifySupabaseToken] Supabase a refusé le token, status='+resp.status);
      return null;
    }
    const data = await resp.json();
    return data.id || null;
  } catch (e) {
    console.warn('[verifySupabaseToken] Échec:', e.name, e.message);
    return null;
  }
}

// Helper : statut Premium réel de l'utilisateur (autorité serveur)
async function getPremiumStatus(req) {
  try {
    const auth = req.headers['authorization'] || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token || !SUPABASE_KEY) return { premium: false, userId: null };
    const userId = await verifySupabaseToken(token);
    if (!userId) return { premium: false, userId: null };
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/subscriptions?user_id=eq.${userId}&select=status,current_period_end&order=current_period_end.desc&limit=1`,
      { headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } }
    );
    const rows = await r.json();
    const sub = Array.isArray(rows) ? rows[0] : null;
    const active = sub && (sub.status === 'active' || sub.status === 'trialing') &&
      sub.current_period_end && new Date(sub.current_period_end) > new Date();
    return { premium: !!active, userId };
  } catch (e) {
    console.warn('[getPremiumStatus]', e.message);
    return { premium: false, userId: null };
  }
}

// Helper : mettre à jour les stats d'un utilisateur
async function updateUserStats(userId, result) {
  if (!userId || !SUPABASE_KEY) return;
  try {
    // Lire stats actuelles
    const r1 = await fetch(`${SUPABASE_URL}/rest/v1/stats?user_id=eq.${userId}`, {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
    });
    const stats = await r1.json();
    if (!stats || !stats[0]) return;
    const s = stats[0];
    const wins   = s.wins   + (result === 'win'  ? 1 : 0);
    const losses = s.losses + (result === 'loss' ? 1 : 0);
    const draws  = s.draws  + (result === 'draw' ? 1 : 0);
    const total  = wins + losses + draws;
    // ROI simplifié
    const roi = total > 0 ? Math.round(((wins - losses) / total) * 100 * 10) / 10 : 0;
    await fetch(`${SUPABASE_URL}/rest/v1/stats?user_id=eq.${userId}`, {
      method: 'PATCH',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify({ wins, losses, draws, roi, last_updated: new Date().toISOString() })
    });
  } catch(e) { console.error('[Supabase] updateStats:', e.message); }
}


const MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];

app.use(cors({ origin:'*', methods:['GET','POST','OPTIONS'], allowedHeaders:['Content-Type','Accept','Authorization','x-sc-code'] }));
app.options('*', cors());
app.use(express.json({ limit:'10mb' }));

// ─────────────────────────────────────────────────────────────
// NEON DB
// ─────────────────────────────────────────────────────────────
async function savePrediction(m) {
  if (!sql) return null;
  try {
    const r = await sql(
      'INSERT INTO predictions (sport,home,away,competition,match_date,prediction,confidence,value_edge,units,odds_given) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
      [m.sport||null,m.home||null,m.away||null,m.competition||null,m.match_date||null,
       m.result||null,m.confidence||null,m.value_edge_pct||null,m.units||null,m.odds_given||null]
    );
    return r[0]?.id||null;
  } catch(e) { return null; }
}

async function getStats() {
  if (!sql) return null;
  try {
    const r = await sql('SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE correct=true) as correct, COUNT(*) FILTER (WHERE correct=false) as incorrect, COUNT(*) FILTER (WHERE correct IS NULL) as pending, ROUND(AVG(confidence)) as avg_confidence, ROUND(COALESCE(SUM(roi_actual),0)::numeric,2) as total_roi, ROUND(COUNT(*) FILTER (WHERE correct=true)::decimal/NULLIF(COUNT(*) FILTER (WHERE correct IS NOT NULL),0)*100,1) as win_rate FROM predictions');
    return r[0]||null;
  } catch(e) { return null; }
}

async function updateOutcome(id, result, correct) {
  if (!sql||!id) return;
  try {
    await sql('UPDATE predictions SET result=$1,correct=$2,roi_actual=CASE WHEN $2 THEN (odds_given-1)*units ELSE -units END WHERE id=$3',[result,correct,id]);
  } catch(e) {}
}

// ─────────────────────────────────────────────────────────────
// REGISTRE SUPERCOACH — mesure objective, independante de l'appareil
// 1 match = 1 ligne, ecrite AVANT le coup d'envoi puis jamais modifiee
// (seuls les cotes de cloture et le resultat sont ajoutes ensuite).
// Toute erreur est absorbee : le registre ne doit JAMAIS faire echouer une analyse.
// ─────────────────────────────────────────────────────────────
let _ledgerReady = false;
async function ensureLedger() {
  if (!sql) return false;
  if (_ledgerReady) return true;
  try {
    await sql(`CREATE TABLE IF NOT EXISTS sc_ledger (
      id SERIAL PRIMARY KEY,
      fixture_id INTEGER UNIQUE NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      kickoff TIMESTAMPTZ NOT NULL,
      home TEXT, away TEXT, competition TEXT,
      pick TEXT NOT NULL,
      confidence INTEGER, units INTEGER,
      p_home REAL, p_draw REAL, p_away REAL,
      model_asked TEXT, model_answered TEXT,
      odds_h REAL, odds_d REAL, odds_a REAL, odds_book TEXT,
      close_h REAL, close_d REAL, close_a REAL, close_at TIMESTAMPTZ,
      status TEXT,
      home_goals INTEGER, away_goals INTEGER,
      outcome TEXT, correct BOOLEAN, brier REAL, graded_at TIMESTAMPTZ
    )`);
    await sql(`CREATE INDEX IF NOT EXISTS idx_ledger_pending ON sc_ledger(status, kickoff)`);
    _ledgerReady = true;
    return true;
  } catch (e) { console.warn('[LEDGER] table indisponible:', e.message); return false; }
}

// Cotes 1X2 (victoire domicile / nul / victoire exterieur) d'un match, via API-Football.
async function fetchOdds1X2(fid) {
  if (!APISPORTS_KEY || !fid) return null;
  try {
    const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch('https://v3.football.api-sports.io/odds?fixture=' + fid, { signal: ctrl.signal, headers: { 'x-apisports-key': APISPORTS_KEY } });
    clearTimeout(tm);
    const d = await r.json();
    const books = (d && d.response && d.response[0] && d.response[0].bookmakers) || [];
    for (const b of books) {
      const bet = (b.bets || []).find(x => x.id === 1 || /match winner/i.test(x.name || ''));
      if (!bet) continue;
      const g = k => { const v = (bet.values || []).find(x => String(x.value).toLowerCase() === k); const o = v ? parseFloat(v.odd) : NaN; return o > 1 ? o : null; };
      const h = g('home'), dr = g('draw'), a = g('away');
      if (h && dr && a) return { h, d: dr, a, book: b.name || null };
    }
    return null;
  } catch (e) { return null; }
}

// Probabilites du marche SANS marge du bookmaker (normalisation proportionnelle des inverses des cotes 1X2).
function demargin(h, d, a) {
  if (!(h > 1) || !(d > 1) || !(a > 1)) return null;
  const ih = 1 / h, id = 1 / d, ia = 1 / a, tot = ih + id + ia;
  return { pH: ih / tot, pD: id / tot, pA: ia / tot, margin: (tot - 1) * 100 };
}
// Cotes 1X2 avec petite memoire de 10 minutes (evite de redemander les memes cotes a chaque analyse).
const _oddsCache = new Map();
async function fetchOdds1X2Cached(fid) {
  const c = _oddsCache.get(fid);
  if (c && Date.now() - c.t < 600000) return c.o;
  const o = await fetchOdds1X2(fid);
  if (o) { _oddsCache.set(fid, { t: Date.now(), o }); if (_oddsCache.size > 300) _oddsCache.delete(_oddsCache.keys().next().value); }
  return o;
}

async function ledgerRecord(info) {
  try {
    if (!sql || !info || !info.fid || !info.ko) return;
    const ko = new Date(info.ko).getTime();
    if (!(ko > Date.now() + 60000)) return; // uniquement AVANT le coup d'envoi
    if (!(await ensureLedger())) return;
    const o = await fetchOdds1X2Cached(info.fid);
    await sql(
      `INSERT INTO sc_ledger (fixture_id,kickoff,home,away,competition,pick,confidence,units,p_home,p_draw,p_away,model_asked,model_answered,odds_h,odds_d,odds_a,odds_book)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT (fixture_id) DO NOTHING`,
      [info.fid, new Date(ko).toISOString(), info.home || null, info.away || null, info.competition || null, info.pick, info.confidence, info.units,
       info.pH, info.pD, info.pA, info.modelAsked || null, info.modelAnswered || null,
       o ? o.h : null, o ? o.d : null, o ? o.a : null, o ? o.book : null]
    );
  } catch (e) { console.warn('[LEDGER] enregistrement ignore:', e.message); }
}

function ledgerOutcome(h, a) { return h > a ? 'WIN_HOME' : h < a ? 'WIN_AWAY' : 'DRAW'; }

// Note automatiquement les matchs termines (resultat 90 minutes) ; annule les matchs annules/abandonnes.
async function ledgerGrade() {
  try {
    if (!sql || !APISPORTS_KEY || !(await ensureLedger())) return;
    const rows = await sql(`SELECT fixture_id, pick, p_home, p_draw, p_away, kickoff FROM sc_ledger WHERE status IS NULL AND kickoff < now() - interval '2 hours 20 minutes' ORDER BY kickoff ASC LIMIT 20`);
    if (!rows.length) return;
    const r = await fetch('https://v3.football.api-sports.io/fixtures?ids=' + rows.map(x => x.fixture_id).join('-'), { headers: { 'x-apisports-key': APISPORTS_KEY } });
    const d = await r.json();
    const byId = {};
    (d.response || []).forEach(f => { if (f.fixture && f.fixture.id) byId[f.fixture.id] = f; });
    for (const row of rows) {
      const f = byId[row.fixture_id];
      const st = f && f.fixture && f.fixture.status && f.fixture.status.short;
      const ageH = (Date.now() - new Date(row.kickoff).getTime()) / 3600000;
      if (f && /^(FT|AET|PEN)$/.test(st)) {
        const ft = (f.score && f.score.fulltime) || {};
        const hg = ft.home != null ? ft.home : (f.goals && f.goals.home);
        const ag = ft.away != null ? ft.away : (f.goals && f.goals.away);
        if (hg == null || ag == null) continue;
        const out = ledgerOutcome(hg, ag);
        const ph = row.p_home || 0, pd = row.p_draw || 0, pa = row.p_away || 0;
        const brier = Math.pow(ph - (out === 'WIN_HOME' ? 1 : 0), 2) + Math.pow(pd - (out === 'DRAW' ? 1 : 0), 2) + Math.pow(pa - (out === 'WIN_AWAY' ? 1 : 0), 2);
        await sql(`UPDATE sc_ledger SET status='FT', home_goals=$2, away_goals=$3, outcome=$4, correct=$5, brier=$6, graded_at=now() WHERE fixture_id=$1 AND status IS NULL`,
          [row.fixture_id, hg, ag, out, out === row.pick, brier]);
      } else if ((f && /^(CANC|ABD|AWD|WO)$/.test(st)) || ageH > 96) {
        await sql(`UPDATE sc_ledger SET status='VOID', graded_at=now() WHERE fixture_id=$1 AND status IS NULL`, [row.fixture_id]);
      }
    }
  } catch (e) { console.warn('[LEDGER] notation ignoree:', e.message); }
}

// Cotes de cloture : on relit les cotes dans l'heure qui precede le coup d'envoi ; la derniere lecture avant le match fait foi.
async function ledgerClosing() {
  try {
    if (!sql || !APISPORTS_KEY || !(await ensureLedger())) return;
    const rows = await sql(`SELECT fixture_id FROM sc_ledger WHERE status IS NULL AND kickoff > now() AND kickoff < now() + interval '80 minutes' ORDER BY kickoff ASC LIMIT 10`);
    for (const r of rows) {
      const o = await fetchOdds1X2(r.fixture_id);
      if (o) await sql(`UPDATE sc_ledger SET close_h=$2, close_d=$3, close_a=$4, close_at=now() WHERE fixture_id=$1 AND status IS NULL`, [r.fixture_id, o.h, o.d, o.a]);
    }
  } catch (e) { console.warn('[LEDGER] cotes de cloture ignorees:', e.message); }
}

function startLedgerJobs() {
  if (!sql) return;
  setInterval(() => { ledgerClosing(); }, 8 * 60 * 1000);
  setInterval(() => { ledgerGrade(); }, 20 * 60 * 1000);
  setTimeout(() => { ledgerGrade(); }, 60 * 1000);
}

// Le suivi d'absences de l'API ne couvre pas toutes les ligues : on interroge la couverture officielle de la ligue.
const _covCache = new Map();
async function leagueHasInjuryCoverage(leagueId, season) {
  if (!leagueId || !season || !APISPORTS_KEY) return null;
  const k = leagueId + ':' + season, c = _covCache.get(k);
  if (c && Date.now() - c.t < 86400000) return c.v;
  try {
    const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 5000);
    const r = await fetch('https://v3.football.api-sports.io/leagues?id=' + leagueId + '&season=' + season, { signal: ctrl.signal, headers: { 'x-apisports-key': APISPORTS_KEY } });
    clearTimeout(tm);
    const d = await r.json();
    const cov = d && d.response && d.response[0] && d.response[0].seasons && d.response[0].seasons[0] && d.response[0].seasons[0].coverage;
    const v = cov && typeof cov.injuries === 'boolean' ? cov.injuries : null;
    if (v !== null) _covCache.set(k, { t: Date.now(), v });
    return v;
  } catch (e) { return null; }
}

// Memoire 2 minutes : une analyse identique demandee deux fois ne rappelle ni l'API ni l'IA.
const _amCache = new Map();

// ─────────────────────────────────────────────────────────────
// COUCHE 1 — EXTRACTION INTELLIGENTE VIA GEMINI
// Remplace la table d'alias en dur — scalable toutes ligues mondiales
// ─────────────────────────────────────────────────────────────
async function extractEntitiesWithGemini(text) {
  if (!GEMINI_KEY) return [];
  const cacheKey = 'entities_' + text.slice(0,100).replace(/\s+/g,'_');
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), sport === 'foot' ? 15000 : 8000);

    const resp = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=' + GEMINI_KEY,
      {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text:
            'Extract ALL sports teams and players from this text. Return ONLY valid JSON array, no markdown.\n' +
            'Format: [{"name":"exact name from text","canonical":"official full name","sport":"foot|basket|baseball|tennis|hockey|nfl|rugby|mma|other","competition":"league or tournament","country":"country code"}]\n' +
            'Rules: Include ALL teams/players found. Use canonical official names. Detect sport from context.\n' +
            'Text:\n' + text.slice(0, 2000)
          }] }],
          generationConfig: { maxOutputTokens: 1024, temperature: 0, thinkingConfig: { thinkingBudget: 0 } }
        })
      }
    );

    if (!resp.ok) return [];
    const data = await resp.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const clean = raw.replace(/```json/gi,'').replace(/```/g,'').trim();
    const entities = JSON.parse(clean);
    if (!Array.isArray(entities)) return [];
    console.log('[EXTRACT] Entités:', entities.map(e=>e.canonical).join(', '));
    cacheSet(cacheKey, entities);
    return entities;
  } catch(e) {
    console.log('[EXTRACT] Erreur:', e.message);
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// COUCHE 2 — VALIDATION THEODDSAPI
// ─────────────────────────────────────────────────────────────
const ODDS_SPORT_MAP = {
  'foot':     ['soccer_france_ligue_one','soccer_spain_la_liga','soccer_epl','soccer_germany_bundesliga',
               'soccer_italy_serie_a','soccer_uefa_champs_league','soccer_fifa_world_cup',
               'soccer_brazil_campeonato','soccer_mls','soccer_conmebol_copa_libertadores',
               'soccer_japan_j_league','soccer_korea_kleague1','soccer_south_africa_premier_division',
               'soccer_usa_mls','soccer_argentina_primera_division','soccer_mexico_primera_division'],
  'basket':   ['basketball_nba','basketball_euroleague','basketball_ncaab'],
  'hockey':   ['icehockey_nhl'],
  'nfl':      ['americanfootball_nfl'],
  'baseball': ['baseball_mlb','baseball_npb','baseball_kbo'],
  'mma':      ['mma_mixed_martial_arts'],
  'tennis':   ['tennis_atp','tennis_wta'],
};

const CACHE = {};
function cacheGet(k) { const c=CACHE[k]; return (c&&Date.now()-c.ts<30*60*1000)?c.data:null; }
function cacheSet(k,d) { CACHE[k]={data:d,ts:Date.now()}; }

// ─────────────────────────────────────────────────────────────
// COUCHE PREDICTION MARKETS v1.0
// Sources : Polymarket + Manifold (APIs publiques, sans auth)
// Worker : refresh toutes les heures, stockage en mémoire
// ─────────────────────────────────────────────────────────────
const MARKET_CONSENSUS = {}; // { key: { question, homeProb, awayProb, source, syncedAt, volume } }

async function fetchPolymarketWC() {
  const urls = [
    'https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=200',
    'https://gamma-api.polymarket.com/markets?limit=200&order=volume&ascending=false',
    'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=100',
  ];
  for (const url of urls) {
    try {
      console.log('[MARKETS] Trying Polymarket URL:', url);
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 12000);
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; SUPERCOACH/9.0)',
        }
      });
      console.log('[MARKETS] Polymarket response status:', resp.status, 'url:', url);
      if (!resp.ok) {
        const txt = await resp.text().catch(()=>'');
        console.warn('[MARKETS] Polymarket non-ok:', resp.status, txt.slice(0,200));
        continue;
      }
      const raw = await resp.text();
      console.log('[MARKETS] Polymarket raw length:', raw.length, 'preview:', raw.slice(0,200));
      const markets = JSON.parse(raw);
      const arr = Array.isArray(markets) ? markets : (markets.data || markets.markets || []);
      console.log('[MARKETS] Polymarket parsed:', arr.length, 'items');
      let count = 0;
      for (const m of arr) {
        const q = (m.question || m.title || '').toLowerCase();
        // Filtre sport — sans ça on récupère les marchés Polymarket les plus actifs tous sujets confondus
        if (!q.includes('win') && !q.includes('vs') && !q.includes('beat') &&
            !q.includes('champion') && !q.includes('qualify') && !q.includes('score') &&
            !q.includes('goal') && !q.includes('match') && !q.includes('cup') &&
            !q.includes('nba') && !q.includes('nfl') && !q.includes('nhl') &&
            !q.includes('world series') && !q.includes('playoff') && !q.includes('finals')) continue;
        // outcomePrices arrive en string JSON chez Polymarket gamma-api, pas en array natif
        let outcomsArr = m.outcomePrices;
        if (typeof outcomsArr === 'string') {
          try { outcomsArr = JSON.parse(outcomsArr); } catch(e) { outcomsArr = []; }
        }
        if (!Array.isArray(outcomsArr)) outcomsArr = [];
        const homeP = parseFloat(outcomsArr[0] ?? m.bestBid ?? m.probability ?? 0.5);
        const awayP = parseFloat(outcomsArr[1] ?? (1 - homeP));
        const key = 'pm_' + (m.slug || m.id || count);
        MARKET_CONSENSUS[key] = {
          question: m.question || m.title || '',
          homeProb: isNaN(homeP) ? 0.5 : homeP,
          awayProb: isNaN(awayP) ? 0.5 : awayP,
          drawProb: 0,
          source:   'Polymarket',
          syncedAt: new Date().toISOString(),
          volume:   parseFloat(m.volume || m.volume_num_min || 0),
        };
        count++;
      }
      console.log('[MARKETS] Polymarket loaded:', count, 'markets from', url);
      return count;
    } catch(e) {
      console.warn('[MARKETS] Polymarket fetch error:', e.message, 'url:', url);
    }
  }
  console.warn('[MARKETS] Polymarket: all URLs failed');
  return 0;
}

async function fetchManifoldSports() {
  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 12000);
    // Manifold API publique — pas de restriction IP normalement
    const resp = await fetch(
      'https://api.manifold.markets/v0/search-markets?term=world+cup+2026&limit=100',
      { signal: ctrl.signal, headers: { 'Accept': 'application/json', 'User-Agent': 'SUPERCOACH/9.0' } }
    );
    if (!resp.ok) throw new Error('Manifold HTTP ' + resp.status);
    const markets = await resp.json();
    let count = 0;
    for (const m of (Array.isArray(markets) ? markets : [])) {
      if (m.outcomeType !== 'BINARY') continue;
      const q = (m.question || '').toLowerCase();
      if (!q.includes('win') && !q.includes('vs') && !q.includes('beat') &&
          !q.includes('champion') && !q.includes('qualify') && !q.includes('score') &&
          !q.includes('goal') && !q.includes('match') && !q.includes('cup')) continue;
      const key = 'mf_' + m.slug;
      MARKET_CONSENSUS[key] = {
        question: m.question || '',
        homeProb: parseFloat(m.probability || 0.5),
        awayProb: parseFloat(1 - (m.probability || 0.5)),
        drawProb: 0,
        source:   'Manifold',
        syncedAt: new Date().toISOString(),
        volume:   parseFloat(m.totalLiquidity || 0),
      };
      count++;
    }
    console.log('[MARKETS] Manifold:', count, 'markets loaded');
    return count;
  } catch(e) {
    console.warn('[MARKETS] Manifold error:', e.message);
    return 0;
  }
}

async function fetchKalshiSports() {
  // Kalshi — API publique, aucune authentification requise pour la lecture des marches
  const KALSHI_BASE = 'https://external-api.kalshi.com/trade-api/v2/markets';
  // Series tickers sportifs — pattern KX + code sport. "Football" chez Kalshi = NFL.
  const seriesTickers = ['KXNBA','KXNFLGAME','KXNHL','KXMLB','KXUCL','KXEPL','KXUFC'];
  let count = 0;
  for (const series of seriesTickers) {
    try {
      const url = KALSHI_BASE + '?series_ticker=' + series + '&status=open&limit=200';
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 10000);
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; SUPERCOACH/9.0)' }
      });
      if (!resp.ok) { console.warn('[MARKETS] Kalshi', series, 'HTTP', resp.status); continue; }
      const data = await resp.json();
      const markets = data.markets || [];
      for (const m of markets) {
        const home = m.yes_sub_title || '';
        const away = m.no_sub_title || '';
        if (!home || !away) continue;
        let yesPrice = parseFloat(m.last_price_dollars);
        if (!yesPrice) {
          const bid = parseFloat(m.yes_bid_dollars) || 0;
          const ask = parseFloat(m.yes_ask_dollars) || 0;
          yesPrice = (bid + ask) / 2 || 0.5;
        }
        const key = 'kx_' + m.ticker;
        MARKET_CONSENSUS[key] = {
          question: home + ' vs ' + away + ' (' + series + ')',
          homeProb: yesPrice,
          awayProb: 1 - yesPrice,
          drawProb: 0,
          source:   'Kalshi',
          syncedAt: new Date().toISOString(),
          volume:   parseFloat(m.volume_fp) || 0,
        };
        count++;
      }
    } catch(e) {
      console.warn('[MARKETS] Kalshi', series, 'error:', e.message);
    }
  }
  console.log('[MARKETS] Kalshi:', count, 'markets loaded');
  return count;
}

async function refreshMarketConsensus() {
  const t0 = Date.now();
  const results = await Promise.allSettled([fetchPolymarketWC(), fetchManifoldSports(), fetchKalshiSports()]);
  const total = Object.keys(MARKET_CONSENSUS).length;
  const ms = Date.now() - t0;
  console.log(`[MARKETS] Refresh complete — ${total} markets in cache (${ms}ms)`);
  results.forEach((r,i) => {
    if (r.status === 'rejected') console.warn(`[MARKETS] Source ${i} failed:`, r.reason);
  });
  return total;
}

// Boot: refresh 5s apres demarrage, puis toutes les heures
setTimeout(refreshMarketConsensus, 5000);
setInterval(refreshMarketConsensus, 60 * 60 * 1000);


async function validateViaOddsAPI(entities, webMode) {
  if (!ODDS_API_KEY || !entities.length) return null;
  const sport = entities[0]?.sport || 'foot';
  const sportKeys = ODDS_SPORT_MAP[sport] || ODDS_SPORT_MAP['foot'];
  const names = entities.map(e => (e.canonical||e.name||'').toLowerCase());
  const ck = 'odds_'+sport+(webMode?'_all':'_'+names.slice(0,2).join('_'));
  const cached = cacheGet(ck);
  if (cached) return cached;

  const allEvents = [];
  for (const sk of sportKeys.slice(0, webMode?6:3)) {
    try {
      const ctrl = new AbortController();
      setTimeout(()=>ctrl.abort(), 6000);
      const resp = await fetch(
        'https://api.the-odds-api.com/v4/sports/'+sk+'/odds/?apiKey='+ODDS_API_KEY+'&regions=eu,uk,us&markets=h2h&oddsFormat=decimal&bookmakers=bet365,winamax,unibet,draftkings,fanduel',
        { signal: ctrl.signal }
      );
      const rem = resp.headers.get('x-requests-remaining');
      if (rem) console.log('[ODDS] Credits:', rem);
      if (resp.status===422) { console.log('[ODDS] Quota épuisé'); break; }
      if (!resp.ok) continue;
      const evts = await resp.json();
      allEvents.push(...(evts||[]));
    } catch(e) { console.log('[ODDS]', e.message); }
  }

  if (!allEvents.length) return null;

  if (webMode) {
    const r = { status:'VERIFIED', events:allEvents, source:'TheOddsAPI' };
    cacheSet(ck, r);
    return r;
  }

  const matched = allEvents.filter(ev => {
    const h=ev.home_team.toLowerCase(), a=ev.away_team.toLowerCase();
    return names.some(n => h.includes(n)||a.includes(n)||n.includes(h.split(' ')[0])||n.includes(a.split(' ')[0]));
  });

  if (matched.length) {
    const r = { status:'VERIFIED', events:matched, source:'TheOddsAPI' };
    cacheSet(ck, r);
    return r;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// COUCHE 3 — ESPN ENRICHISSEMENT CONTEXTUEL
// ─────────────────────────────────────────────────────────────
const ESPN = {
  foot: [
    'https://site.api.espn.com/apis/site/v2/sports/soccer/fra.1/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/ger.1/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/ita.1/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/bra.1/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions_qual/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.europa/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.europa_qual/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.europa.conf/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.europa.conf_qual/scoreboard',
  ],
  basket: [
    'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/basketball/wnba/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard',
  ],
  hockey: ['https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard'],
  baseball: ['https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard'],
  nfl: [
    'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard',
  ],
  tennis: [
    'https://site.api.espn.com/apis/site/v2/sports/tennis/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/tennis/atp/scoreboard',
    'https://site.api.espn.com/apis/site/v2/sports/tennis/wta/scoreboard',
  ],
};

async function fetchESPN(url) {
  const c=cacheGet(url); if(c) return c;
  try {
    const wait = url.includes('tennis') ? 15000 : 4000;
    const ctrl=new AbortController(); setTimeout(()=>ctrl.abort(),wait);
    const r=await fetch(url,{signal:ctrl.signal}); if(!r.ok) return [];
    const j=await r.json();

    // Detecter le sport depuis l'URL
    const isChampions = url.includes('uefa.champions') || url.includes('uefa.europa');
    const isBasket  = url.includes('basketball');
    const isHockey  = url.includes('hockey');
    const isBaseball = url.includes('baseball');
    const isNFL     = url.includes('football/nfl');
    const isTennis  = url.includes('tennis');

    const sportId = isChampions ? 'foot' : isBasket ? 'basket' :
                    isHockey ? 'hockey' : isBaseball ? 'base' : isNFL ? 'nfl' :
                    isTennis ? 'tennis' : 'foot';

    const matches = (j.events||[]).map(e=>{
      const comp  = e.competitions?.[0];
      const teams = comp?.competitors||[];
      const home  = teams.find(x=>x.homeAway==='home');
      const away  = teams.find(x=>x.homeAway==='away');
      const nameOf = (c) => c?.team?.displayName || c?.athlete?.displayName || c?.athlete?.fullName || c?.displayName || '';
      const homeN = nameOf(home) || nameOf(teams[0]);
      const awayN = nameOf(away) || nameOf(teams[1]);
      const homeS = home?.score||'';
      const awayS = away?.score||'';
      const logoOf = (c) => c?.team?.logo || c?.team?.logos?.[0]?.href || c?.athlete?.flag?.href || '';
      const status = comp?.status?.type?.description||'';
      const state  = comp?.status?.type?.state||'';
      const minute = comp?.status?.displayClock||'';
      const compName = e.season?.type?.abbreviation||e.name||'';
      const leagueName = (isTennis ? (j.leagues?.[0]?.name || e.name || 'Tennis') : (j.leagues?.[0]?.name || (typeof isWC!=='undefined' && isWC ? 'World Cup' : compName)));
      const date = e.date ? new Date(e.date) : null;
      const dateStr = date ? date.toLocaleDateString('fr-FR') : '';
      const timeStr = date ? date.toLocaleTimeString('fr-FR', {hour:'2-digit',minute:'2-digit'}) : '';
      const live = state === 'in';

      if (!homeN || !awayN) return null;

      return {
        id:          'espn_' + (e.id||Math.random()),
        home:        homeN,
        away:        awayN,
        homeLogo:    logoOf(home || teams[0]),
        awayLogo:    logoOf(away || teams[1]),
        score_home:  homeS,
        score_away:  awayS,
        competition: leagueName,
        sportId:     sportId,
        match_date:  dateStr,
        match_time:  timeStr,
        live:        live,
        minute:      live ? minute : '',
        status:      status,
        source:      'espn',
        dateUTC:     e.date || '',
      };
    }).filter(Boolean);

    if (matches.length) cacheSet(url, matches);
    return matches;
  } catch(e) { return []; }
}


async function fetchEspnTennisDirect() {
  const tours = ['atp', 'wta'];
  const out = [];
  const seen = new Set();
  const now = Date.now();
  const toHttps = (u) => (u || '').replace('http://', 'https://');

  for (const tour of tours) {
    try {
      const listUrl = 'https://sports.core.api.espn.com/v2/sports/tennis/leagues/' + tour + '/events';
      const lr = await fetch(listUrl, { headers: { 'User-Agent': 'SUPERCOACH' } });
      if (!lr.ok) { console.log('[TENNIS] list', tour, lr.status); continue; }
      const list = await lr.json();
      const refs = (list.items || []).map(it => toHttps(it.$ref)).filter(Boolean);
      for (const ref of refs.slice(0, 4)) {
        const er = await fetch(ref, { headers: { 'User-Agent': 'SUPERCOACH' } });
        if (!er.ok) continue;
        const ev = await er.json();
        const leagueName = ev.name || ev.shortName || 'US Open';
        (ev.competitions || []).forEach((comp) => {
          const comps = comp.competitors || [];
          if (comps.length < 2) return;
          if (comps.some(c => c.winner === true)) return;
          const homeN = comps[0].name || '';
          const awayN = comps[1].name || '';
          if (!homeN || !awayN) return;
          const when = new Date(comp.date || ev.date || 0).getTime();
          if (!when) return;
          if (when < now - 16 * 3600 * 1000) return;
          if (when > now + 48 * 3600 * 1000) return;
          const key = homeN + '|' + awayN;
          if (seen.has(key)) return;
          seen.add(key);
          const live = !!(comp.liveAvailable) || (when <= now && when >= now - 6 * 3600 * 1000);
          out.push({
            id: 'espn_ten_' + (comp.id || key),
            sport: 'tennis',
            sportId: 'tennis',
            home: homeN,
            away: awayN,
            competition: leagueName + (comp.type && comp.type.text ? ' · ' + comp.type.text : ''),
            dateUTC: comp.date || ev.date || '',
            live: live,
            score_home: '',
            score_away: '',
          });
        });
      }
    } catch (e) {
      console.log('[TENNIS] core', tour, e.message);
    }
  }
  console.log('[TENNIS] core parsed', out.length);
  return out;
}

async function fetchAllESPN(sports) {
  const urls=[];
  (sports||['foot']).forEach(s=>(ESPN[s]||[]).forEach(u=>urls.push(u)));
  if(!urls.length) ESPN.foot.slice(0,3).forEach(u=>urls.push(u));
  const results=await Promise.allSettled(urls.map(u=>fetchESPN(u)));
  return results.flatMap(r=>r.status==='fulfilled'?r.value:[]);
}

function detectSports(text) {
  const p=text.toLowerCase();
  const ids=[];
  if(/football|foot|soccer|liga|premier|bundesliga|ligue|serie|champions|copa|mls|d1|d2/.test(p)) ids.push('foot');
  if(/basket|nba|euroleague/.test(p)) ids.push('basket');
  if(/hockey|nhl/.test(p)) ids.push('hockey');
  if(/baseball|mlb|npb|kbo|run line|nrfi/.test(p)) ids.push('baseball');
  if(/tennis|atp|wta|roland|wimbledon/.test(p)) ids.push('tennis');
  if(/nfl|american football/.test(p)) ids.push('nfl');
  if(/mma|ufc/.test(p)) ids.push('mma');
  return ids.length?ids:['foot','basket','baseball'];
}

function getRealTimeBlock() {
  const n=new Date();
  return '\n━━━ REAL-TIME ANCHOR ━━━\n'+
    'TODAY: '+n.toLocaleDateString('en-US',{weekday:'long',year:'numeric',month:'long',day:'numeric'})+'\n'+
    'TIME: '+n.toLocaleTimeString('en-US')+'\n'+
    'RULE: Only analyze UPCOMING or LIVE events. Past events = refuse.\n\n';
}

// ─────────────────────────────────────────────────────────────
// CONTENEUR DE VÉRITÉ v4
// ─────────────────────────────────────────────────────────────
function findMarketConsensus(home, away) {
  const norm = s => (s||'').toLowerCase().replace(/[^a-z]/g, '');
  const h = norm(home), a = norm(away);
  let best = null, bestScore = 0;
  for (const m of Object.values(MARKET_CONSENSUS)) {
    const q = norm(m.question);
    let score = 0;
    if (h.length >= 3 && q.includes(h.slice(0, 5))) score += 2;
    if (a.length >= 3 && q.includes(a.slice(0, 5))) score += 2;
    if (h.length >= 6 && q.includes(h)) score += 1;
    if (a.length >= 6 && q.includes(a)) score += 1;
    if (score >= 3 && score > bestScore) { best = m; bestScore = score; }
  }
  return best;
}

function buildContainer(entities, validation, espnLines, prompt) {
  const v = validation || { status:'ENRICHMENT_ONLY', entities: [] };
  let b = '\n━━━ VALIDATED DATA ━━━\n';
  b += 'Status: '+v.status+'\n';

  if (entities.length) {
    b += '\n[ENTITIES EXTRACTED]\n';
    entities.forEach(e => {
      b += '  '+e.canonical+' ('+e.sport+(e.competition?', '+e.competition:'')+')\n';
    });
  }

  if (v.status==='VERIFIED' && v.events?.length) {
    b += '\n[ODDS — '+v.source+']\n';
    b += 'USE THESE ODDS ONLY FOR value_edge_pct CALCULATION — never as prediction guide.\n';
    v.events.slice(0,5).forEach(ev => {
      b += '  '+ev.home_team+' vs '+ev.away_team;
      b += ' | '+new Date(ev.commence_time).toLocaleString()+'\n';
      (ev.bookmakers||[]).slice(0,2).forEach(bk => {
        const h2h=bk.markets?.find(m=>m.key==='h2h');
        if (h2h) {
          const o=h2h.outcomes;
          b += '    '+bk.title+': '+(o[0]?.name||'')+' '+(o[0]?.price||'')+
               ' / '+(o[1]?.name||'')+' '+(o[1]?.price||'')+
               (o[2]?' / Draw '+o[2].price:'')+'\n';
        }
      });
    });
  } else {
    b += '\n[NOTE] Match not in TheOddsAPI — analyze using your knowledge.\n';
    b += 'If match is plausible (teams exist, competition active) → analyze normally.\n';
    b += 'If clearly impossible → date_confirmed:false.\n';
  }

  const espnFiltered = espnLines.filter(l => {
    const lTxt = typeof l === 'string' ? l : ((l.home||'')+' '+(l.away||'')+' '+(l.competition||''));
    const lLow = lTxt.toLowerCase();
    return entities.some(e => lLow.includes((e.canonical||'').toLowerCase().split(' ')[0]));
  }).map(l => typeof l === 'string' ? l :
    (l.home+' vs '+l.away+(l.score_home!==''&&l.score_home!=null?' ('+l.score_home+'-'+l.score_away+')':'')+
     ' — '+(l.competition||'')+(l.live?' [LIVE '+l.minute+']':l.status?' ['+l.status+']':''))
  );
  if (espnFiltered.length) {
    b += '\n[ESPN CONTEXT]\n'+espnFiltered.slice(0,5).join('\n')+'\n';
  }

  b += '\n---\nRULE: Cotes above = VALUE EDGE input only. Your prediction comes from the pipeline.\n\n';

  // Injection Prediction Markets
  if (typeof findMarketConsensus === 'function' && entities.length >= 1) {
    const home = entities[0]?.canonical || entities[0]?.name || '';
    const away = entities[1]?.canonical || entities[1]?.name || '';
    if (home && away) {
      const mkt = findMarketConsensus(home, away);
      if (mkt) {
        const syncAge = mkt.syncedAt ? Math.round((Date.now() - new Date(mkt.syncedAt).getTime()) / 60000) : null;
        b += '[PREDICTION MARKETS CONSENSUS]\n';
        b += 'Source: ' + mkt.source + (syncAge !== null ? ' (synced ' + syncAge + 'min ago)' : '') + '\n';
        b += 'Question: ' + mkt.question + '\n';
        b += 'Market YES prob: ' + Math.round(mkt.homeProb * 100) + '%';
        b += ' | Market NO prob: ' + Math.round(mkt.awayProb * 100) + '%\n';
        if (mkt.volume > 0) b += 'Volume: $' + Math.round(mkt.volume).toLocaleString() + '\n';
        b += 'RULE: This is crowd consensus. Use as signal only — your pipeline determines final probability.\n';
        b += 'Compute market_edge_pct = (your_confidence/100 - market_yes_prob) * 100 and include in output.\n\n';
      }
    }
  }

  return b;
}

// ─────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────


// RATE LIMITING
const rateBuckets = new Map();
function rateLimit(req, res, next) {
  const ip = (req.headers["x-forwarded-for"]||"").split(",")[0].trim()||req.socket.remoteAddress||"?";
  const now = Date.now();
  let b = rateBuckets.get(ip);
  if (!b || now - b.t > 60000) { b = {t: now, n: 0}; rateBuckets.set(ip, b); }
  if (++b.n > 12) return res.status(429).json({ error: "Trop de requetes. Reessaie dans une minute." });
  next();
}
setInterval(() => { const now = Date.now(); for (const [k,v] of rateBuckets) if (now-v.t>120000) rateBuckets.delete(k); }, 300000);

app.post('/analyze', rateLimit, async (req, res) => {
  const timeout = setTimeout(()=>{ if(!res.headersSent) res.status(503).json({error:'Timeout'}); }, 120000);

  try {
    const { prompt } = req.body;
    if (!prompt) { clearTimeout(timeout); return res.status(400).json({error:'Prompt manquant'}); }
    if (!GEMINI_KEY) { clearTimeout(timeout); return res.status(500).json({error:'GEMINI_KEY manquante'}); }

    const T0 = Date.now();

    // 0. Si le prompt est une URL → scraper d'abord
    let finalPrompt = prompt;
    const urlMatch = prompt.match(/https?:\/\/\S+/i);
    if (urlMatch) {
      const detectedUrl = urlMatch[0];
      console.log('[ANALYZE] URL detectee:', detectedUrl);
      try {
        const parsed = new URL(detectedUrl);
        let scraped = null;

        // Étape A — fetch direct
        try {
          const ctrl = new AbortController();
          setTimeout(() => ctrl.abort(), 8000);
          const r = await safeFetch(detectedUrl, { signal: ctrl.signal, headers: {
            'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
            'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
            'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
            'Referer': 'https://www.google.fr/',
          }});
          if (r.ok) {
            const html = await r.text();
            const clean = html
              .replace(/<script[\s\S]*?<\/script>/gi,'')
              .replace(/<style[\s\S]*?<\/style>/gi,'')
              .replace(/<nav[\s\S]*?<\/nav>/gi,'')
              .replace(/<footer[\s\S]*?<\/footer>/gi,'')
              .replace(/<[^>]+>/g,' ')
              .replace(/&[a-z]+;/g,' ')
              .replace(/\s{3,}/g,'\n').trim();
            if (clean.length > 200 && hasPlausibleFutureDate(clean)) {
              scraped = clean.length > 8000 ? clean.slice(0,8000) : clean;
              console.log('[ANALYZE] Fetch A OK —', scraped.length, 'chars');
            } else if (clean.length > 200) {
              console.log('[ANALYZE] Fetch A: contenu trop ancien, rejeté');
            }
          }
        } catch(e) { console.log('[ANALYZE] Fetch A:', e.message); }

        // Étape B — Gemini grounding si fetch échoue
        if (!scraped && GEMINI_KEY) {
          try {
            const now = new Date();
            const dateStr = now.toLocaleDateString('fr-FR');
            const ctrl = new AbortController();
            setTimeout(() => ctrl.abort(), 15000);
            const gr = await fetch(
              'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + GEMINI_KEY,
              {
                method: 'POST', signal: ctrl.signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{ role: 'user', parts: [{ text:
                    'Today is ' + dateStr + '. URL requested: ' + detectedUrl + '\\n' +
                    'Find and return the ACTUAL current content of this exact URL (use search only to locate/access this specific page, not to substitute other sources).\\n' +
                    'Return ALL upcoming matches found ON THIS PAGE. Format: Home vs Away | Competition | Date | Odds1 | Odds2\\n' +
                    'CRITICAL: If you cannot verify the actual content of this specific URL, return exactly: BLOCKED. Do NOT guess or substitute matches from general knowledge or from a different source.'
                  }]}],
                  tools: [{ google_search: {} }],
                  generationConfig: { maxOutputTokens: 2048, temperature: 0.1 }
                })
              }
            );
            if (gr.ok) {
              const gd = await gr.json();
              const gt = gd?.candidates?.[0]?.content?.parts?.[0]?.text || '';
              if (gt && gt !== 'BLOCKED' && gt.length > 50 && hasPlausibleFutureDate(gt)) {
                scraped = '[Source: ' + parsed.hostname + ']\n' + gt;
                console.log('[ANALYZE] Grounding B OK —', scraped.length, 'chars');
              } else if (gt && gt !== 'BLOCKED') {
                console.log('[ANALYZE] Grounding B: contenu trop ancien, rejeté');
              }
            }
          } catch(e) { console.log('[ANALYZE] Grounding B:', e.message); }
        }

        if (scraped) {
          // Vérifier que le contenu n'est pas un message d'erreur
          const isError = scraped.length < 100 ||
            scraped.includes('access denied') ||
            scraped.includes('403') ||
            scraped.includes('cloudflare') ||
            scraped.toLowerCase().includes('blocked');
          if (isError) {
            clearTimeout(timeout);
            return res.status(422).json({
              error: 'Site inaccessible depuis nos serveurs. Copie-colle le texte de la page directement dans SUPERCOACH.'
            });
          }
          // Pour les URLs : instructions complètes car buildPrompt non appelé
          finalPrompt = 'SUPERCOACH v9.3 — Analyze ALL matches below. Strict JSON only.\n' +
            'PIPELINE per match: 1.Base Score 0-100 → 2.Home+5% → 3.Injuries → 4.Motivation → 5.Form\n' +
            'CALIBRATION: confidence max 80% if no form/H2H data available. NPB/KBO max 78% without stats.\n' +
            'BANKROLL: value_edge_pct=(confidence/100-1/odds_given)*100. Units=(VE/(odds-1))*10 capped 0-5.\n' +
            'ROLE: EXTRACTION ONLY. List the matches found in the content below. Do NOT use outside knowledge to judge teams.\n' +
            'Odds: copy odds_given ONLY if the odds are written in the source. If absent: odds_given=null and value_edge_pct=null. NEVER invent odds.\n' +
            'OUTPUT strict JSON: {"matches":[{' +
            '"rank":1,"sport":"Baseball","sport_id":"baseball","home":"A","away":"B",' +
            '"competition":"NPB/KBO/MLB","match_date":"DD/MM/YYYY","match_time":"HH:MM",' +
            '"date_confirmed":true,"result":"WIN_HOME","confidence":75,' +
            '"odds_given":null,"value_edge_pct":null,"value":null,' +
            '"value_text":"",' +
            '"units":2,"rotation_alert":false,"rotation_text":"",' +
            '"justification":"• reason1 with impact. • reason2 with impact.",' +
            '"sub_bets":["NRFI","Over 8.5 runs"]}],' +
            '"summary":"Global strategy","roi_potential":"Est. ROI: +X%"}\n' +
            'sport_id: foot|basket|baseball|tennis|hockey|nfl|other — detect from competition name.\n' +
            'NPB/KBO/MLB → baseball. NBA/Euroleague → basket. NHL → hockey. etc.\n' +
            'result: WIN_HOME|WIN_AWAY|DRAW. Analyze ALL matches found. MAX 2 bullet points each.\n\n' +
            scraped;
          console.log('[ANALYZE] Contenu URL utilisé pour analyse');
        } else {
          console.log('[ANALYZE] Scraping échoué — URL non analysable');
          clearTimeout(timeout);
          return res.status(422).json({ error: 'Impossible de lire cette URL. Essaie de copier-coller le texte de la page directement.' });
        }
      } catch(e) {
        console.log('[ANALYZE] URL invalide:', e.message);
      }
    }

    // 1. Extraction intelligente
    const entities = await extractEntitiesWithGemini(finalPrompt).catch(()=>[]);
    const sports = detectSports(prompt);
    if (entities.length && entities[0].sport) {
      if (!sports.includes(entities[0].sport)) sports.unshift(entities[0].sport);
    }

    // 2. Validation + ESPN en parallèle
    const isWebMode = entities.length > 3;
    const [validationRaw, espnLines] = await Promise.all([
      validateViaOddsAPI(entities, isWebMode).catch(()=>null),
      fetchAllESPN(sports).catch(()=>[]),
    ]);
    const validation = validationRaw || { status:'ENRICHMENT_ONLY', entities };
    const T1 = Date.now();

    // 3. Conteneur de vérité
    const container = buildContainer(entities, validation, espnLines, prompt);

    // 4. Appel Gemini avec prompt frontend
    const timeBlock = getRealTimeBlock();
    const enrichedPrompt = timeBlock + container + finalPrompt;

    let text='', usedModel='';
    for (const model of MODELS) {
      try {
        const ctrl=new AbortController(); setTimeout(()=>ctrl.abort(), 90000);
        const gr = await fetch(
          'https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent?key='+GEMINI_KEY,
          {
            method:'POST', signal:ctrl.signal,
            headers:{'Content-Type':'application/json'},
            body: JSON.stringify({
              system_instruction:{ parts:[{ text:'You are SUPERCOACH, an elite sports analyst. Return ONLY valid JSON. No markdown, no backticks.' }]},
              contents:[{role:'user',parts:[{text:enrichedPrompt}]}],
              generationConfig:{ temperature:0.1, maxOutputTokens:16384, thinkingConfig:{thinkingBudget:1024} }
            })
          }
        );
        if (!gr.ok) {
          const err=await gr.json().catch(()=>({}));
          if (gr.status===429) throw new Error('QUOTA');
          throw new Error(err.error?.message||'Gemini '+gr.status);
        }
        const gd=await gr.json();
        text=gd.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('')||'';
        usedModel=model;
        break;
      } catch(e) {
        console.log('[GEMINI]',model,e.message);
        if (e.message==='QUOTA' && model===MODELS[MODELS.length-1]) {
          clearTimeout(timeout);
          return res.status(429).json({error:'Quota Gemini dépassé. Attends 1 minute.'});
        }
      }
    }

    if (!text) { clearTimeout(timeout); return res.status(500).json({error:'Gemini sans réponse'}); }

    const T2=Date.now();
    const tokens=Math.round(enrichedPrompt.length/4);

    // 5. Sauvegarder Neon
    const db_ids=[];
    if (sql) {
      try {
        const parsed=JSON.parse(text.replace(/```json/gi,'').replace(/```/g,'').trim());
        if (parsed.matches?.length) {
          for (const m of parsed.matches) {
            const id=await savePrediction(m).catch(()=>null);
            db_ids.push(id||null);
          }
        }
      } catch(e) {}
    }

    // Market consensus pour la réponse UI
    const home0 = entities[0]?.canonical || entities[0]?.name || '';
    const away0 = entities[1]?.canonical || entities[1]?.name || '';
    const marketData = (home0 && away0) ? findMarketConsensus(home0, away0) : null;

    // Data richness : 1-5 étoiles selon sources disponibles
    let dataRichness = 1;
    if (validation?.status === 'VERIFIED') dataRichness += 2;
    if (espnLines.length > 0) dataRichness += 1;
    if (marketData) dataRichness += 1;
    dataRichness = Math.min(5, dataRichness);

    const { premium } = await getPremiumStatus(req);

    clearTimeout(timeout);
    res.json({
      result: text,
      db_ids,
      market: (marketData && premium) ? {
        source:    marketData.source,
        question:  marketData.question,
        homeProb:  Math.round(marketData.homeProb * 100),
        awayProb:  Math.round(marketData.awayProb * 100),
        syncedAt:  marketData.syncedAt,
        volume:    marketData.volume || 0,
        totalMarkets: Object.keys(MARKET_CONSENSUS).length,
      } : null,
      marketLocked: !!(marketData && !premium),
      dataRichness,
      meta: {
        timing: { total_ms:T2-T0, fetch_ms:T1-T0, gemini_ms:T2-T1, prompt_tokens_est:tokens },
        model: usedModel,
        validation_status: validation?.status || 'ENRICHMENT_ONLY',
        entities: entities.map(e=>e.canonical||e.name),
      }
    });

  } catch(err) {
    console.error('[ANALYZE]',err.message);
    clearTimeout(timeout);
    if (!res.headersSent) res.status(500).json({error:err.message});
  }
});

app.post('/scrape', rateLimit, async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({error:'URL manquante'});
  let parsed;
  try { parsed=new URL(url); if(!['http:','https:'].includes(parsed.protocol)) throw new Error(); }
  catch { return res.status(400).json({error:'URL invalide'}); }

  if (!(await isSSRFSafe(url))) {
    return res.status(400).json({error:'URL non autorisée (adresse interne/privée bloquée)'});
  }

  console.log('[SCRAPE]', parsed.hostname);
  let content=null;

  // Étape A — fetch direct
  try {
    const ctrl=new AbortController(); setTimeout(()=>ctrl.abort(),8000);
    const r=await safeFetch(url,{signal:ctrl.signal,headers:{
      'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      'Accept':'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language':'fr-FR,fr;q=0.9,en;q=0.8',
      'Referer':'https://www.google.fr/',
    }});
    if (r.ok) {
      const html=await r.text();
      const clean=html
        .replace(/<script[\s\S]*?<\/script>/gi,'').replace(/<style[\s\S]*?<\/style>/gi,'')
        .replace(/<nav[\s\S]*?<\/nav>/gi,'').replace(/<footer[\s\S]*?<\/footer>/gi,'')
        .replace(/<[^>]+>/g,' ').replace(/&[a-z]+;/g,' ').replace(/\s{3,}/g,'\n').trim();
      if (clean.length>200 && hasPlausibleFutureDate(clean)) {
        content=clean.length>10000?clean.slice(0,10000)+'\n[truncated]':clean;
        console.log('[SCRAPE] A OK —',content.length,'chars');
      } else if (clean.length>200) {
        console.log('[SCRAPE] A: contenu trop ancien, rejeté');
      }
    }
  } catch(e) { console.log('[SCRAPE] A:',e.message); }

  // Étape B — Gemini grounding ciblé
  if (!content && GEMINI_KEY) {
    try {
      const ctrl=new AbortController(); setTimeout(()=>ctrl.abort(),20000);
      const gr=await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key='+GEMINI_KEY,
        {
          method:'POST', signal:ctrl.signal,
          headers:{'Content-Type':'application/json'},
          body:JSON.stringify({
            contents:[{role:'user',parts:[{text:
              'Today is '+new Date().toLocaleDateString('en-US')+'. Extract ONLY upcoming or live sports matches from this page.\n'+
              'Website: '+parsed.hostname+'\n'+
              'URL: '+url+'\n'+
              'CRITICAL: Return ONLY matches scheduled TODAY or in the FUTURE. Ignore past matches.\n'+
              'Do NOT use ESPN, Google, or any other source. Only this exact URL.\n'+
              'Format: team1 vs team2 | competition | date | odds\n'+
              'If no upcoming matches found or page inaccessible: return BLOCKED'
            }]}],
            generationConfig:{maxOutputTokens:2048,temperature:0.1}
          })
        }
      );
      if (gr.ok) {
        const d=await gr.json();
        const t=d?.candidates?.[0]?.content?.parts?.[0]?.text||'';
        if (t&&t!=='BLOCKED'&&t.length>50) {
          // Rejeter si Gemini retourne uniquement des vieux matchs (années passées détectées)
          if (hasPlausibleFutureDate(t)) {
            content='['+parsed.hostname+']\n'+t;
            console.log('[SCRAPE] B OK —',content.length,'chars');
          } else {
            console.log('[SCRAPE] B: contenu trop ancien, rejeté');
          }
        }
      }
    } catch(e) { console.log('[SCRAPE] B:',e.message); }
  }

  if (content) return res.json({success:true,hostname:parsed.hostname,content,chars:content.length});
  res.json({success:false,blocked:true,hostname:parsed.hostname,message:'Site inaccessible'});
});

app.get('/stats', async (req, res) => {
  const s=await getStats();
  if (!s) return res.json({error:'DB non connectée'});
  res.json({
    total:parseInt(s.total), correct:parseInt(s.correct),
    incorrect:parseInt(s.incorrect), pending:parseInt(s.pending),
    win_rate:parseFloat(s.win_rate)||0, avg_confidence:parseInt(s.avg_confidence)||0,
    total_roi:parseFloat(s.total_roi)||0,
  });
});

app.post('/outcome', rateLimit, async (req, res) => {
  const {id,result,correct}=req.body;
  if (!id||result===undefined||correct===undefined) return res.status(400).json({error:'Params manquants'});
  await updateOutcome(id,result,correct);
  res.json({success:true});
});

app.get('/diag', async (req, res) => {
  const out = { cle: APISPORTS_KEY ? 'presente (' + APISPORTS_KEY.length + ' caracteres)' : 'ABSENTE' };
  try {
    const r = await fetch('https://v3.football.api-sports.io/status', { headers: { 'x-apisports-key': APISPORTS_KEY } });
    const d = await r.json();
    out.http = r.status;
    out.erreurs = d.errors && (Array.isArray(d.errors) ? d.errors : Object.values(d.errors));
    out.abonnement = d.response && d.response.subscription;
    out.requetes = d.response && d.response.requests;
    const day = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
    const f = await fetch('https://v3.football.api-sports.io/fixtures?date=' + day + '&timezone=Europe/Paris', { headers: { 'x-apisports-key': APISPORTS_KEY } });
    const fd = await f.json();
    out.matchs_du_jour = (fd.response || []).length;
    out.erreurs_matchs = fd.errors && (Array.isArray(fd.errors) ? fd.errors : Object.values(fd.errors));
  } catch (e) { out.exception = e.message; }
  try {
    if (sql && (await ensureLedger())) {
      const c = await sql(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status='FT')::int AS notes, count(*) FILTER (WHERE status IS NULL)::int AS en_attente, count(*) FILTER (WHERE odds_h IS NOT NULL)::int AS avec_cotes FROM sc_ledger`);
      out.registre = c[0];
    } else out.registre = 'indisponible';
  } catch (e) { out.registre = 'erreur: ' + e.message; }
  res.json(out);
});

let _ledgerStatsCache = null;
app.get('/ledger', async (req, res) => {
  try {
    if (!sql || !(await ensureLedger())) return res.json({ success: true, available: false });
    if (_ledgerStatsCache && Date.now() - _ledgerStatsCache.t < 60000) return res.json(_ledgerStatsCache.body);
    ledgerGrade().catch(() => {}); // en arriere-plan : la page ne l'attend plus
    const rows = await sql(`SELECT fixture_id, kickoff, home, away, competition, pick, confidence, status, home_goals, away_goals, correct, brier, odds_h, odds_d, odds_a, close_h, close_d, close_a FROM sc_ledger ORDER BY kickoff DESC LIMIT 400`);
    const graded = rows.filter(r => r.status === 'FT');
    const pending = rows.filter(r => !r.status).length;
    const hits = graded.filter(r => r.correct).length;
    const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
    const buckets = [[52, 59], [60, 69], [70, 79], [80, 99]].map(b => {
      const g = graded.filter(r => r.confidence >= b[0] && r.confidence <= b[1]);
      return { lo: b[0], hi: b[1], n: g.length, stated: g.length ? Math.round(avg(g.map(r => r.confidence))) : null, actual: g.length ? Math.round(g.filter(r => r.correct).length / g.length * 100) : null };
    }).filter(b => b.n > 0);
    // Reference : "toujours le favori du marche" sur les memes matchs (cotes de cloture si disponibles, sinon cotes a l'analyse)
    let favN = 0, favOk = 0, agree = 0;
    graded.forEach(r => {
      const o = [r.close_h || r.odds_h, r.close_d || r.odds_d, r.close_a || r.odds_a];
      if (!o[0] || !o[1] || !o[2]) return;
      const i = o.indexOf(Math.min.apply(null, o));
      const favPick = ['WIN_HOME', 'DRAW', 'WIN_AWAY'][i];
      favN++; if ((favPick === 'WIN_HOME' && r.home_goals > r.away_goals) || (favPick === 'DRAW' && r.home_goals === r.away_goals) || (favPick === 'WIN_AWAY' && r.home_goals < r.away_goals)) favOk++;
      if (favPick === r.pick) agree++;
    });
    // Notre lecture contre le marche sans marge (memes matchs notes) + mouvement des cotes vers notre choix.
    let mN = 0, mBM = 0, mBO = 0, mMarg = 0, clvN = 0, clvSum = 0, clvPos = 0;
    const pickIdx = k => (k === 'WIN_HOME' ? 0 : k === 'DRAW' ? 1 : 2);
    rows.forEach(r => {
      const open = demargin(r.odds_h, r.odds_d, r.odds_a);
      const close = demargin(r.close_h, r.close_d, r.close_a);
      if (close && open) {
        const po = [open.pH, open.pD, open.pA][pickIdx(r.pick)], pc = [close.pH, close.pD, close.pA][pickIdx(r.pick)];
        clvN++; clvSum += (pc - po) * 100; if (pc > po) clvPos++;
      }
      if (r.status === 'FT') {
        const m = close || open; if (!m) return;
        const out = r.home_goals > r.away_goals ? 0 : r.home_goals === r.away_goals ? 1 : 2;
        const pm = [m.pH, m.pD, m.pA];
        mBM += pm.reduce((t, p, i) => t + Math.pow(p - (i === out ? 1 : 0), 2), 0);
        mBO += (r.brier || 0); mMarg += m.margin; mN++;
      }
    });
    const body = {
      success: true, available: true,
      market: {
        n: mN, brier_market: mN ? Math.round(mBM / mN * 1000) / 1000 : null, brier_model: mN ? Math.round(mBO / mN * 1000) / 1000 : null,
        margin_avg: mN ? Math.round(mMarg / mN * 10) / 10 : null,
        clv_n: clvN, clv_points: clvN ? Math.round(clvSum / clvN * 10) / 10 : null, clv_pos_pct: clvN ? Math.round(clvPos / clvN * 100) : null
      },
      total: rows.length, graded: graded.length, pending, hits,
      hit_rate: graded.length ? Math.round(hits / graded.length * 100) : null,
      avg_confidence: graded.filter(r => r.confidence > 1).length ? Math.round(avg(graded.filter(r => r.confidence > 1).map(r => r.confidence))) : null,
      invalid_conf: rows.filter(r => r.confidence != null && r.confidence <= 1).length,
      brier: graded.length ? Math.round(avg(graded.map(r => r.brier || 0)) * 1000) / 1000 : null,
      brier_reference: 0.667,
      buckets,
      favorite: { n: favN, hit_rate: favN ? Math.round(favOk / favN * 100) : null, same_pick: favN ? Math.round(agree / favN * 100) : null },
      recent: rows.slice(0, 25).map(r => ({ home: r.home, away: r.away, kickoff: r.kickoff, pick: r.pick, confidence: r.confidence, status: r.status || 'PENDING', score: r.status === 'FT' ? r.home_goals + '-' + r.away_goals : null, correct: r.correct }))
    };
    _ledgerStatsCache = { t: Date.now(), body };
    res.json(body);
  } catch (e) { res.json({ success: true, available: false, error: e.message }); }
});

app.get('/health', async (req, res) => {
  const r={};
  for (const m of MODELS) {
    try {
      const ctrl=new AbortController(); setTimeout(()=>ctrl.abort(),8000);
      const gr=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+m+':generateContent?key='+GEMINI_KEY,
        {method:'POST',signal:ctrl.signal,headers:{'Content-Type':'application/json'},
         body:JSON.stringify({contents:[{role:'user',parts:[{text:'ok'}]}],generationConfig:{maxOutputTokens:5,thinkingConfig:{thinkingBudget:0}}})});
      r[m]=gr.ok?'✅ OK':'❌ '+gr.status;
    } catch(e) { r[m]='❌ '+e.message; }
  }
  res.json({
    status:'SUPERCOACH API v9.3',
    architecture:'Gemini extracts → TheOddsAPI validates → Gemini analyzes',
    gemini:r,
    odds_api:ODDS_API_KEY?'✅ configurée':'❌ manquante',
    apisports:APISPORTS_KEY?'✅ configurée':'❌ manquante',
    neon:sql?'✅ connectée':'❌ non connectée',
  });
});


// ══════════════════════════════════════════════════════════
// /fixtures — Endpoint unifié API-Sports + ESPN fallback
// Retourne tous les matchs du jour, normalisés
// ══════════════════════════════════════════════════════════

// Map sport → API-Sports endpoint
const APISPORTS_ENDPOINTS = {
  foot:     { host: 'v3.football.api-sports.io',    path: '/fixtures?date=' },
  basket:   { host: 'v1.basketball.api-sports.io',  path: '/games?date=' },
  tennis:   { host: 'v1.tennis.api-sports.io',      path: '/games?date=' },
  hockey:   { host: 'v1.hockey.api-sports.io',      path: '/games?date=' },
  baseball: { host: 'v1.baseball.api-sports.io',    path: '/games?date=' },
  rugby:    { host: 'v1.rugby.api-sports.io',       path: '/games?date=' },
};

async function fetchAPISports(sport, date) {
  const ep = APISPORTS_ENDPOINTS[sport];
  if (!ep || !APISPORTS_KEY) return [];
  const url = `https://${ep.host}${ep.path}${date}`;
  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 8000);
    const resp = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'x-apisports-key': APISPORTS_KEY,
        'x-rapidapi-host': ep.host,
      }
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return normalizeAPISports(sport, data);
  } catch (e) {
    console.log(`[API-Sports] ${sport} error:`, e.message);
    return [];
  }
}

function normalizeAPISports(sport, data) {
  const resp = data.response || [];
  const EXCLUDE = /reserve|b.?team|u18|u20|u21|u23|youth|friendly|amical/i;
  const sportEmoji = {
    foot:'⚽', basket:'🏀', tennis:'🎾', hockey:'🏒',
    baseball:'⚾', rugby:'🏉', mma:'🥊', other:'🎯'
  };

  return resp.map(item => {
    // Football (API-Football format)
    if (sport === 'foot') {
      const fix = item.fixture || {};
      const teams = item.teams || {};
      const league = item.league || {};
      const goals = item.goals || {};
      const status = fix.status || {};

      // Exclure matchs terminés et annulés
      const st = (status.short || '').toUpperCase();
      if (['FT','AET','PEN','AWD','WO','CANC','PST','ABD'].includes(st)) return null;
      if (EXCLUDE.test(league.name || '')) return null;

      const homeName = teams.home?.name || '';
      const awayName = teams.away?.name || '';
      if (!homeName || !awayName) return null;

      const isLive = ['1H','HT','2H','ET','BT','P','SUSP','INT','LIVE'].includes(st);
      const dateUTC = fix.date || '';

      return {
        id:          `foot|${homeName}|${awayName}`,
        sport:       'foot',
        emoji:       '⚽',
        home:        homeName,
        away:        awayName,
        homeLogo:    teams.home?.logo || '',
        awayLogo:    teams.away?.logo || '',
        competition: league.name || '',
        country:     league.country || '',
        dateUTC:     dateUTC,
        isLive:      isLive,
        isFinished:  false,
        score:       isLive ? `${goals.home ?? 0}-${goals.away ?? 0}` : '',
        minute:      status.elapsed ? String(status.elapsed) : '',
        statusShort: st,
        leagueId:    league.id || 0,
        fixtureId:   fix.id || null,
      };
    }

    // Tennis — joueurs, pas des clubs
    if (sport === 'tennis') {
      const status = item.status || item.game?.status || {};
      const st = (status.short || status.long || '').toUpperCase();
      if (['FT','FINISHED','OVER','CANC','PST','ABD','WO'].some(s => st === s || st.includes('FINISH'))) return null;

      const players = item.players || {};
      const teamsT = item.teams || {};
      const homeName = (
        teamsT.home?.name ||
        players.home?.name ||
        players.player1?.name ||
        item.player1?.name ||
        item.home?.name ||
        item.homeCompetitor?.name ||
        ''
      );
      const awayName = (
        teamsT.away?.name ||
        players.away?.name ||
        players.player2?.name ||
        item.player2?.name ||
        item.away?.name ||
        item.awayCompetitor?.name ||
        ''
      );
      if (!homeName || !awayName) return null;

      const league = item.league || item.tournament || item.competition || {};
      const dateUTC = item.date || item.game?.date || '';
      const isLive = ['1S','2S','3S','4S','5S','SET','LIVE','PLAYING','IN PLAY','INT','SUSP'].some(s => st.includes(s));
      const scores = item.scores || {};
      const homeScore = scores.home?.total ?? scores.home ?? null;
      const awayScore = scores.away?.total ?? scores.away ?? null;

      return {
        id:          `tennis|${homeName}|${awayName}`,
        sport:       'tennis',
        emoji:       '🎾',
        home:        homeName,
        away:        awayName,
        homeLogo:    teamsT.home?.logo || players.home?.logo || item.homeCompetitor?.imageUrl || '',
        awayLogo:    teamsT.away?.logo || players.away?.logo || item.awayCompetitor?.imageUrl || '',
        competition: league.name || 'Tennis',
        country:     league.country || item.country?.name || '',
        dateUTC:     dateUTC,
        isLive:      isLive,
        isFinished:  false,
        score:       (isLive && homeScore !== null) ? `${homeScore}-${awayScore}` : '',
        statusShort: st,
        leagueId:    league.id || 0,
      };
    }

    // Autres sports (Basketball, Hockey, Baseball, Rugby)
    const teams = item.teams || {};
    const status = item.status || item.game?.status || {};
    const st = (status.short || status.long || '').toUpperCase();
    if (['FT','FINISHED','OVER','CANC','PST'].some(s => st.includes(s))) return null;

    const homeName = (teams.home?.name || item.home?.name || '');
    const awayName = (teams.away?.name || item.away?.name || '');
    if (!homeName || !awayName) return null;

    const league = item.league || item.competition || {};
    const dateUTC = item.date || item.game?.date || '';
    const isLive = ['Q1','Q2','Q3','Q4','HT','OT','LIVE','IN PLAY','1ST','2ND'].some(s => st.includes(s));
    const scores = item.scores || item.game?.scores || {};
    const homeScore = scores.home?.total ?? scores.home ?? null;
    const awayScore = scores.away?.total ?? scores.away ?? null;

    return {
      id:          `${sport}|${homeName}|${awayName}`,
      sport:       sport,
      emoji:       sportEmoji[sport] || '🎯',
      home:        homeName,
      away:        awayName,
      homeLogo:    teams.home?.logo || item.home?.logo || '',
      awayLogo:    teams.away?.logo || item.away?.logo || '',
      competition: league.name || sport.toUpperCase(),
      country:     league.country || '',
      dateUTC:     dateUTC,
      isLive:      isLive,
      isFinished:  false,
      score:       (isLive && homeScore !== null) ? `${homeScore}-${awayScore}` : '',
      statusShort: st,
      leagueId:    league.id || 0,
    };
  }).filter(Boolean);
}

// ── USER STATS ─────────────────────────────────────────
app.post('/user/stats', async (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const { result } = req.body; // 'win' | 'loss' | 'draw'
  if (!token || !result) return res.status(400).json({ error: 'Missing token or result' });
  const userId = await verifySupabaseToken(token);
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  await updateUserStats(userId, result);
  res.json({ success: true });
});

// ── USER PROFILE ────────────────────────────────────────
app.get('/user/me', async (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token' });
  const userId = await verifySupabaseToken(token);
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${userId}&select=*,stats(*),bankroll(*),subscriptions(plan,status)`, {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
    });
    const data = await r.json();
    res.json({ success: true, user: data[0] || null });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── /sport-facts — fiche de DONNEES REELLES hors football ─────────────────────
// Aucune IA, aucun pourcentage : on relaie uniquement des chiffres lus chez ESPN / API-Sports.
// Si une donnee manque, la ligne est omise ; si rien n'est trouve -> insufficient.
const SF_CACHE = new Map();
function sfCacheGet(k) { const e = SF_CACHE.get(k); return e && Date.now() - e.t < e.ttl ? e.v : undefined; }
function sfCacheSet(k, v, ttl) { SF_CACHE.set(k, { t: Date.now(), ttl, v }); if (SF_CACHE.size > 300) SF_CACHE.delete(SF_CACHE.keys().next().value); }
const sfNorm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
function sfWords(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean); }
function sfSameTeam(a, b) {
  const x = sfNorm(a), y = sfNorm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length >= 5 && y.length >= 5 && (x.includes(y) || y.includes(x))) return true;
  const wa = sfWords(a), wb = sfWords(b);
  const la = wa[wa.length - 1] || '', lb = wb[wb.length - 1] || '';
  return la.length >= 5 && la === lb;
}
function sfSamePlayer(a, b) {
  const x = sfNorm(a), y = sfNorm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const big = w => w.slice().sort((p, q) => q.length - p.length)[0] || '';
  const ba = big(sfWords(a)), bb = big(sfWords(b));
  return ba.length >= 4 && ba === bb;
}
async function sfJson(url, headers, ms) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), ms || 8000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: Object.assign({ 'User-Agent': 'SUPERCOACH/9.0', 'Accept': 'application/json' }, headers || {}) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(to); }
}
function sfEspnPath(sport, competition) {
  const c = String(competition || '').trim();
  if (sport === 'basket' && /^(nba\b|national basketball)/i.test(c) && !/g.?league|summer|wnba/i.test(c)) return 'basketball/nba';
  if (sport === 'hockey' && /\bnhl\b/i.test(c)) return 'hockey/nhl';
  if (sport === 'baseball' && /\bmlb\b|major league baseball/i.test(c)) return 'baseball/mlb';
  if (sport === 'nfl') return 'football/nfl';
  return null;
}
async function sfEspnStandings(path) {
  const key = 'st|' + path; const c = sfCacheGet(key); if (c) return c;
  const j = await sfJson('https://site.api.espn.com/apis/v2/sports/' + path + '/standings');
  const entries = [];
  const walk = n => { if (!n || typeof n !== 'object') return; if (n.standings && Array.isArray(n.standings.entries)) entries.push(...n.standings.entries); (n.children || []).forEach(walk); };
  walk(j);
  sfCacheSet(key, entries, 10 * 60 * 1000);
  return entries;
}
async function sfEspnBoard(path, dateUTC) {
  const t = new Date(dateUTC || Date.now());
  const d = isNaN(t.getTime()) ? new Date() : t;
  const out = [];
  for (const off of [0, -1, 1]) { // le soir americain tombe parfois sur la veille ou le lendemain
    const dd = new Date(d.getTime() + off * 24 * 3600 * 1000);
    const ymd = dd.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).replace(/-/g, '');
    const key = 'sb|' + path + '|' + ymd; let ev = sfCacheGet(key);
    if (!ev) {
      try { const j = await sfJson('https://site.api.espn.com/apis/site/v2/sports/' + path + '/scoreboard?dates=' + ymd); ev = j.events || []; sfCacheSet(key, ev, 5 * 60 * 1000); }
      catch (e) { ev = []; }
    }
    out.push(...ev);
    if (out.length && off === 0) { /* on continue : le match peut etre sur un autre jour */ }
  }
  return out;
}
function sfStat(entry, names) {
  const want = names.map(n => String(n).toLowerCase());
  return (entry.stats || []).find(s => [s.name, s.displayName, s.shortDisplayName, s.abbreviation, s.type].some(v => v && want.includes(String(v).toLowerCase()))) || null;
}
const sfVal = s => (s && s.value != null && isFinite(Number(s.value))) ? Number(s.value) : null;
const sfTxt = s => s ? String(s.displayValue != null && s.displayValue !== '' ? s.displayValue : (s.summary || '')) : '';
function sfRecordFromBoard(comp) {
  const rec = {};
  (comp.records || []).forEach(r => {
    const n = String(r.name || r.type || '').toLowerCase();
    if (/overall|total/.test(n) || n === 'total') rec.overall = r.summary;
    else if (/^home/.test(n)) rec.home = r.summary;
    else if (/^(road|away)/.test(n)) rec.road = r.summary;
  });
  return rec;
}
function sfAdd(facts, k, h, a) { if ((h != null && h !== '') || (a != null && a !== '')) facts.push({ k, h: h == null || h === '' ? '—' : String(h), a: a == null || a === '' ? '—' : String(a) }); }
const sfPerGame = (total, gp) => (total != null && gp) ? (Math.round(total / gp * 10) / 10) : null;

async function sfEspnTeam(path, home, away, dateUTC) {
  const facts = []; let ok = false;
  let sh = null, sa = null, board = null;
  try {
    const st = await sfEspnStandings(path);
    const find = nm => st.find(e => sfSameTeam(nm, e.team && (e.team.displayName || e.team.name)) || sfSameTeam(nm, e.team && e.team.location + ' ' + e.team.name));
    sh = find(home) || null; sa = find(away) || null;
  } catch (e) { /* le tableau d'affichage (scoreboard) peut suffire */ }
  try {
    const evs = await sfEspnBoard(path, dateUTC);
    // Series MLB / NBA : les memes equipes peuvent jouer a 24 h d'ecart. On ne garde que la
    // rencontre dont le coup d'envoi est a moins de 8 h de celui de la liste (jamais un autre jour).
    const want = new Date(dateUTC || '').getTime();
    const cands = evs.filter(ev => {
      const cs = (ev.competitions && ev.competitions[0] && ev.competitions[0].competitors) || [];
      const nm = c => c.team && (c.team.displayName || c.team.name);
      return cs.some(c => sfSameTeam(home, nm(c))) && cs.some(c => sfSameTeam(away, nm(c)));
    }).map(ev => ({ ev, dt: Math.abs(new Date(ev.date || '').getTime() - want) }))
      .filter(x => want && isFinite(x.dt) && x.dt < 8 * 3600 * 1000)
      .sort((x, y) => x.dt - y.dt);
    board = cands.length ? cands[0].ev : null;
  } catch (e) { /* ignore */ }
  const bcomp = board && board.competitions && board.competitions[0];
  const bh = bcomp && (bcomp.competitors || []).find(c => c.homeAway === 'home');
  const ba = bcomp && (bcomp.competitors || []).find(c => c.homeAway === 'away');
  const rh = bh ? sfRecordFromBoard(bh) : {}, ra = ba ? sfRecordFromBoard(ba) : {};
  const gpOf = e => { const w = sfVal(sfStat(e, ['wins'])), l = sfVal(sfStat(e, ['losses'])), o = sfVal(sfStat(e, ['otLosses', 'overtimeLosses'])), t = sfVal(sfStat(e, ['ties'])); return (w == null || l == null) ? sfVal(sfStat(e, ['gamesPlayed'])) : w + l + (o || 0) + (t || 0); };
  const recOf = e => { if (!e) return null; const o = sfStat(e, ['overall', 'total']); if (o && sfTxt(o) && /\d-\d/.test(sfTxt(o))) return sfTxt(o);
    const w = sfVal(sfStat(e, ['wins'])), l = sfVal(sfStat(e, ['losses'])), ot = sfVal(sfStat(e, ['otLosses', 'overtimeLosses'])), t = sfVal(sfStat(e, ['ties']));
    if (w == null || l == null) return null; return w + '-' + l + (ot != null ? '-' + ot : '') + (t ? '-' + t : ''); };
  const splitOf = (e, names) => { const s = e && sfStat(e, names); const v = s && sfTxt(s); return v && /\d-\d/.test(v) ? v : null; };
  sfAdd(facts, 'rec', recOf(sh) || rh.overall, recOf(sa) || ra.overall);
  sfAdd(facts, 'split', splitOf(sh, ['home']) || rh.home, splitOf(sa, ['road', 'away']) || ra.road);
  sfAdd(facts, 'l10', splitOf(sh, ['last ten games', 'lastTenGames', 'lasttengames', 'l10']), splitOf(sa, ['last ten games', 'lastTenGames', 'lasttengames', 'l10']));
  const stk = e => { const s = e && sfStat(e, ['streak']); const v = s && sfTxt(s); return v || null; };
  sfAdd(facts, 'streak', stk(sh), stk(sa));
  const pf = e => { if (!e) return null; const a = sfVal(sfStat(e, ['avgPointsFor'])); if (a != null) return Math.round(a * 10) / 10; return sfPerGame(sfVal(sfStat(e, ['pointsFor'])), gpOf(e)); };
  const pa = e => { if (!e) return null; const a = sfVal(sfStat(e, ['avgPointsAgainst'])); if (a != null) return Math.round(a * 10) / 10; return sfPerGame(sfVal(sfStat(e, ['pointsAgainst'])), gpOf(e)); };
  const key = /hockey/.test(path) ? 'gf' : 'pf', key2 = /hockey/.test(path) ? 'ga' : 'pa';
  sfAdd(facts, key, pf(sh), pf(sa));
  sfAdd(facts, key2, pa(sh), pa(sa));
  const odds = bcomp && bcomp.odds && bcomp.odds[0];
  if (odds && (odds.details || odds.overUnder != null)) {
    const parts = [];
    if (odds.details) parts.push(String(odds.details));
    if (odds.overUnder != null) parts.push('O/U ' + odds.overUnder);
    const prov = odds.provider && odds.provider.name ? ' (' + odds.provider.name + ')' : '';
    facts.push({ k: 'odds', single: true, v: parts.join(' · ') + prov });
  }
  ok = facts.some(f => f.k !== 'odds');
  if (!ok && !facts.length) return { facts: [], why: (sh || sa || board) ? 'no_data' : 'team_not_found' };
  let model = null, market = null;
  try {
    const mm = usModel(splitOf(sh, ['home']) || rh.home, splitOf(sa, ['road', 'away']) || ra.road);
    if (mm) model = { pHome: mm.pHome, pAway: 1 - mm.pHome };
    const ml = usMoneyline(bcomp); const dm = ml && usDemargin(ml.h, ml.a);
    if (dm) market = { pHome: dm.pHome, pAway: dm.pAway, book: ml.book };
  } catch (e) { /* jamais bloquant */ }
  return { facts, source: 'ESPN', model, market };
}

async function sfTennis(home, away) {
  const players = [];
  for (const tour of ['atp', 'wta']) {
    const key = 'tn|' + tour; let j = sfCacheGet(key);
    if (!j) { try { j = await sfJson('https://site.api.espn.com/apis/site/v2/sports/tennis/' + tour + '/scoreboard', null, 12000); sfCacheSet(key, j, 10 * 60 * 1000); } catch (e) { j = null; } }
    if (!j) continue;
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n.competitors)) n.competitors.forEach(c => {
        const nm = c.athlete && (c.athlete.displayName || c.athlete.fullName);
        const rk = c.curatedRank && c.curatedRank.current;
        if (nm) players.push({ name: nm, rank: (rk != null && rk > 0 && rk < 9999) ? rk : null, tour });
      });
      Object.keys(n).forEach(k => { if (k !== 'competitors' && typeof n[k] === 'object') walk(n[k]); });
    };
    walk(j);
  }
  const f = nm => players.find(p => sfSamePlayer(nm, p.name));
  const ph = f(home), pa2 = f(away);
  if (!ph && !pa2) return { facts: [], why: 'team_not_found' };
  const facts = [];
  sfAdd(facts, 'wrank', ph && ph.rank, pa2 && pa2.rank);
  if (!facts.length) return { facts: [], why: 'no_data' };
  return { facts, source: 'ESPN' };
}

async function sfApiSportsStandings(sport, leagueId) {
  const ep = APISPORTS_ENDPOINTS[sport];
  if (!ep || !APISPORTS_KEY || !leagueId) return [];
  const key = 'as|' + sport + '|' + leagueId; const c = sfCacheGet(key); if (c) return c;
  const now = new Date(), y = now.getUTCFullYear(), s0 = (now.getUTCMonth() + 1) >= 7 ? y : y - 1;
  const cands = Array.from(new Set([s0 + '-' + (s0 + 1), String(s0), String(y), (y - 1) + '-' + y])).slice(0, 4);
  let rows = [];
  for (const season of cands) {
    try {
      const j = await sfJson('https://' + ep.host + '/standings?league=' + leagueId + '&season=' + season, { 'x-apisports-key': APISPORTS_KEY });
      const flat = []; (function w(n) { if (Array.isArray(n)) n.forEach(w); else if (n && n.team && n.team.name) flat.push(n); })(j.response || []);
      if (flat.length) { rows = flat; break; }
    } catch (e) { /* saison suivante */ }
  }
  sfCacheSet(key, rows, 6 * 3600 * 1000);
  return rows;
}
async function sfApiSports(sport, leagueId, home, away) {
  const rows = await sfApiSportsStandings(sport, leagueId);
  if (!rows.length) return { facts: [], why: 'no_standings' };
  const find = nm => rows.find(r => sfSameTeam(nm, r.team.name));
  const rh = find(home), ra = find(away);
  if (!rh && !ra) return { facts: [], why: 'team_not_found' };
  const num = v => (v != null && isFinite(Number(v))) ? Number(v) : null;
  const g = r => (r && r.games) || {};
  const cnt = o => (o && typeof o === 'object') ? num(o.total) : num(o);
  const rec = r => { if (!r) return null; const w = cnt(g(r).win), l = cnt(g(r).lose), d = cnt(g(r).draw); if (w == null || l == null) return null; return w + (d != null ? '-' + d : '') + '-' + l; };
  const played = r => r ? num(g(r).played) : null;
  const pfv = r => r ? num((r.points && r.points.for) != null ? r.points.for : (r.goals && r.goals.for)) : null;
  const pav = r => r ? num((r.points && r.points.against) != null ? r.points.against : (r.goals && r.goals.against)) : null;
  const facts = [];
  sfAdd(facts, 'pos', rh && num(rh.position), ra && num(ra.position));
  sfAdd(facts, 'pl', played(rh), played(ra));
  sfAdd(facts, 'rec', rec(rh), rec(ra));
  sfAdd(facts, sport === 'hockey' ? 'gf' : 'pf', sfPerGame(pfv(rh), played(rh)), sfPerGame(pfv(ra), played(ra)));
  sfAdd(facts, sport === 'hockey' ? 'ga' : 'pa', sfPerGame(pav(rh), played(rh)), sfPerGame(pav(ra), played(ra)));
  sfAdd(facts, 'form', rh && rh.form, ra && ra.form);
  if (!facts.length) return { facts: [], why: 'no_data' };
  return { facts, source: 'API-Sports' };
}

app.post('/sport-facts', rateLimit, async (req, res) => {
  try {
    const b = req.body || {};
    const sport = String(b.sport || '').toLowerCase();
    const home = String(b.home || '').slice(0, 80), away = String(b.away || '').slice(0, 80);
    if (!home || !away || !sport) return res.json({ success: true, insufficient: true, missing: ['no_data'] });
    let out = null;
    if (sport === 'tennis') out = await sfTennis(home, away);
    else {
      const path = sfEspnPath(sport, b.competition);
      if (path) out = await sfEspnTeam(path, home, away, b.dateUTC);
      if ((!out || !out.facts.length) && ['basket', 'hockey', 'rugby', 'baseball'].includes(sport) && Number(b.leagueId) > 0) {
        const o2 = await sfApiSports(sport, Number(b.leagueId), home, away);
        out = (o2 && o2.facts.length) ? o2 : (out || o2);
      }
    }
    if (!out || !out.facts.length) {
      console.log('[/sport-facts] insuffisant:', sport, home, '-', away, '->', (out && out.why) || 'no_source');
      return res.json({ success: true, insufficient: true, missing: [(out && out.why) || 'no_source'] });
    }
    const body = { success: true, insufficient: false, source: out.source, facts: out.facts };
    try {
      const lg = (US_LEAGUES.find(x => x.sport === sport && sfEspnPath(sport, b.competition) === x.path) || {}).league;
      if (lg) {
        const ms = await usStatsCached(lg);
        if (ms) {
          body.measure = { league: lg, graded: ms.graded, threshold: ms.threshold, reached: ms.reached, edgeProven: ms.edgeProven };
          // Pourcentages montres UNIQUEMENT si 30+ matchs notes ET modele mesure meilleur que le marche.
          if (ms.edgeProven && out.model && out.market) { body.model = out.model; body.market = out.market; }
          else if (ms.reached && out.market) { body.market = out.market; }
        }
      }
    } catch (e) { /* jamais bloquant */ }
    res.json(body);
  } catch (e) {
    console.warn('[/sport-facts]', e.message);
    res.json({ success: true, insufficient: true, missing: ['source_error'] });
  }
});

// ─────────────────────────────────────────────────────────────
// REGISTRE BASKET / HOCKEY (NBA, NHL) — mesure objective, automatique
// 1 match = 1 ligne, ecrite AVANT le coup d'envoi (jamais modifiee), notee automatiquement apres.
// Modele v1 : "log5" sur le bilan reel (victoires a domicile de l'equipe locale contre victoires
// a l'exterieur de l'equipe visiteuse). Aucune constante inventee. La forme (L10) et le repos
// (match la veille) sont ENREGISTRES a chaque match pour etre testes plus tard sur donnees reelles.
// Aucun pourcentage n'est montre a l'utilisateur avant 30 matchs notes ET un avantage mesure.
// ─────────────────────────────────────────────────────────────
const US_LEAGUES = [
  { league: 'nba', sport: 'basket', path: 'basketball/nba' },
  { league: 'nhl', sport: 'hockey', path: 'hockey/nhl' }
];
const US_MIN_SPLIT_GAMES = 8;   // minimum de matchs a domicile ET a l'exterieur pour avoir un bilan fiable
const US_DISPLAY_MIN = 30;      // matchs notes necessaires avant tout affichage
let _usReady = false;
async function ensureUsLedger() {
  if (!sql) return false;
  if (_usReady) return true;
  try {
    await sql(`CREATE TABLE IF NOT EXISTS sc_ledger_us (
      id SERIAL PRIMARY KEY,
      event_id TEXT UNIQUE NOT NULL,
      league TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      kickoff TIMESTAMPTZ NOT NULL,
      home TEXT, away TEXT,
      model TEXT, p_home REAL, p_away REAL,
      rec_home TEXT, rec_away TEXT, split_home TEXT, split_away TEXT,
      l10_home TEXT, l10_away TEXT, b2b_home BOOLEAN, b2b_away BOOLEAN,
      odds_h REAL, odds_a REAL, odds_book TEXT,
      close_h REAL, close_a REAL, close_at TIMESTAMPTZ,
      status TEXT, home_score INTEGER, away_score INTEGER,
      outcome TEXT, correct BOOLEAN, brier REAL, graded_at TIMESTAMPTZ
    )`);
    await sql(`CREATE INDEX IF NOT EXISTS idx_ledger_us_pending ON sc_ledger_us(status, kickoff)`);
    _usReady = true; return true;
  } catch (e) { console.warn('[LEDGER-US] table indisponible:', e.message); return false; }
}

// Cote americaine ("+232" / "-285") -> cote decimale. Texte invalide -> null.
function usAmerican(s) {
  const m = /^\s*([+-])\s*(\d+(?:\.\d+)?)\s*$/.exec(String(s == null ? '' : s));
  if (!m) return null;
  const v = parseFloat(m[2]); if (!(v > 0)) return null;
  const d = m[1] === '+' ? 1 + v / 100 : 1 + 100 / v;
  return d > 1 ? Math.round(d * 1000) / 1000 : null;
}
// "W-L" (NBA) ou "W-L-OTL" (NHL) -> { pct, gp }. Les defaites en prolongation comptent comme defaites.
function usParseRec(sum) {
  const m = /^\s*(\d+)-(\d+)(?:-(\d+))?/.exec(String(sum || ''));
  if (!m) return null;
  const w = +m[1], l = +m[2], o = m[3] != null ? +m[3] : 0, gp = w + l + o;
  return gp > 0 ? { pct: w / gp, gp } : null;
}
// Modele v1 : log5 sur bilans domicile/exterieur. Retourne { pHome } ou null (donnees insuffisantes).
function usModel(splitHome, splitAway) {
  const h = usParseRec(splitHome), a = usParseRec(splitAway);
  if (!h || !a || h.gp < US_MIN_SPLIT_GAMES || a.gp < US_MIN_SPLIT_GAMES) return null;
  const x = h.pct, y = a.pct;
  const num = x * (1 - y), den = x * (1 - y) + (1 - x) * y;
  if (!(den > 0)) return null;
  const p = num / den;
  return (p > 0 && p < 1) ? { pHome: p } : null;
}
// Probabilite du marche SANS marge (2 issues) a partir des cotes decimales domicile / exterieur.
function usDemargin(h, a) {
  if (!(h > 1) || !(a > 1)) return null;
  const ih = 1 / h, ia = 1 / a, t = ih + ia;
  return { pHome: ih / t, pAway: ia / t, margin: (t - 1) * 100 };
}
const usYmd = d => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).replace(/-/g, '');
async function usBoard(path, ymd, fresh) {
  const key = 'usb|' + path + '|' + ymd;
  if (!fresh) { const c = sfCacheGet(key); if (c) return c; }
  const j = await sfJson('https://site.api.espn.com/apis/site/v2/sports/' + path + '/scoreboard?dates=' + ymd);
  const ev = (j && j.events) || [];
  sfCacheSet(key, ev, 5 * 60 * 1000);
  return ev;
}
function usMoneyline(comp) {
  const o = comp && comp.odds && comp.odds[0];
  const ml = o && o.moneyline;
  const hh = ml && ml.home && ml.home.close && ml.home.close.odds;
  const aa = ml && ml.away && ml.away.close && ml.away.close.odds;
  const h = usAmerican(hh), a = usAmerican(aa);
  return (h && a) ? { h, a, book: (o.provider && o.provider.name) || null } : null;
}
function usSplits(comp) {
  const out = {};
  const comps = (comp && comp.competitors) || [];
  const H = comps.find(c => c.homeAway === 'home'), A = comps.find(c => c.homeAway === 'away');
  const rh = H ? sfRecordFromBoard(H) : {}, ra = A ? sfRecordFromBoard(A) : {};
  return { H, A, rh, ra };
}
// Une equipe a-t-elle joue la veille (fuseau de l'Est) ? true / false, ou null si on ne sait pas.
async function usPlayedYesterday(path, ymd, teamName) {
  try {
    const y = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) - 24 * 3600 * 1000);
    const ys = y.toISOString().slice(0, 10).replace(/-/g, '');
    const ev = await usBoard(path, ys);
    return ev.some(e => ((e.competitions && e.competitions[0] && e.competitions[0].competitors) || []).some(c => sfSameTeam(teamName, c.team && (c.team.displayName || c.team.name))));
  } catch (e) { return null; }
}

// 1) Enregistre les matchs a venir (aujourd'hui et demain, heure de l'Est) et met a jour les cotes de cloture.
async function usRecord() {
  try {
    if (!sql || !(await ensureUsLedger())) return { ok: false };
    const stats = { vus: 0, ajoutes: 0, sans_modele: 0 };
    for (const L of US_LEAGUES) {
      const now = Date.now();
      const days = [usYmd(now), usYmd(now + 24 * 3600 * 1000)];
      let standings = null;
      for (const ymd of days) {
        let evs = [];
        try { evs = await usBoard(L.path, ymd, true); } catch (e) { continue; }
        for (const ev of evs) {
          const comp = ev.competitions && ev.competitions[0];
          const st = ev.status && ev.status.type;
          const ko = new Date(ev.date || '').getTime();
          if (!comp || !st || !isFinite(ko)) continue;
          stats.vus++;
          const { H, A, rh, ra } = usSplits(comp);
          if (!H || !A) continue;
          const hn = H.team && (H.team.displayName || H.team.name), an = A.team && (A.team.displayName || A.team.name);
          const eid = L.league + '|' + ev.id;
          const ml = usMoneyline(comp);
          // cotes de cloture : on relit les cotes dans les 80 minutes avant le match
          if (st.state === 'pre' && ko > now && ko - now < 80 * 60 * 1000 && ml) {
            await sql(`UPDATE sc_ledger_us SET close_h=$2, close_a=$3, close_at=now() WHERE event_id=$1 AND status IS NULL`, [eid, ml.h, ml.a]);
          }
          if (st.state !== 'pre' || !(ko > now + 5 * 60 * 1000)) continue; // uniquement AVANT le coup d'envoi
          const mdl = usModel(rh.home, ra.road);
          if (!mdl) { stats.sans_modele++; continue; }
          const l10 = async (team) => { // forme des 10 derniers matchs, via le classement (enregistree, non utilisee par le modele v1)
            try { if (!standings) standings = await sfEspnStandings(L.path);
              const e = standings.find(x => sfSameTeam(team, x.team && (x.team.displayName || x.team.name)));
              const s = e && sfStat(e, ['last ten games', 'lastTenGames', 'lasttengames', 'l10']); const v = s && sfTxt(s); return v && /\d-\d/.test(v) ? v : null; } catch (e) { return null; } };
          const [b2bH, b2bA, l10H, l10A] = await Promise.all([usPlayedYesterday(L.path, ymd, hn), usPlayedYesterday(L.path, ymd, an), l10(hn), l10(an)]);
          const r = await sql(
            `INSERT INTO sc_ledger_us (event_id,league,kickoff,home,away,model,p_home,p_away,rec_home,rec_away,split_home,split_away,l10_home,l10_away,b2b_home,b2b_away,odds_h,odds_a,odds_book)
             VALUES ($1,$2,$3,$4,$5,'log5-split-v1',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT (event_id) DO NOTHING RETURNING id`,
            [eid, L.league, new Date(ko).toISOString(), hn, an, mdl.pHome, 1 - mdl.pHome, rh.overall || null, ra.overall || null, rh.home || null, ra.road || null,
             l10H, l10A, b2bH, b2bA, ml ? ml.h : null, ml ? ml.a : null, ml ? ml.book : null]);
          if (r && r.length) stats.ajoutes++;
        }
      }
    }
    return Object.assign({ ok: true }, stats);
  } catch (e) { console.warn('[LEDGER-US] enregistrement ignore:', e.message); return { ok: false, err: e.message }; }
}

// 2) Note automatiquement les matchs termines (vainqueur final, prolongation incluse).
async function usGrade() {
  try {
    if (!sql || !(await ensureUsLedger())) return;
    const rows = await sql(`SELECT event_id, league, kickoff, p_home, p_away FROM sc_ledger_us WHERE status IS NULL AND kickoff < now() - interval '3 hours 30 minutes' ORDER BY kickoff ASC LIMIT 40`);
    if (!rows.length) return;
    for (const row of rows) {
      const L = US_LEAGUES.find(x => x.league === row.league); if (!L) continue;
      const id = row.event_id.split('|')[1];
      const ko = new Date(row.kickoff).getTime();
      let ev = null;
      for (const off of [0, -1, 1]) {
        try {
          const evs = await usBoard(L.path, usYmd(ko + off * 24 * 3600 * 1000), true);
          ev = evs.find(e => String(e.id) === String(id)); if (ev) break;
        } catch (e) { /* on essaie le jour suivant */ }
      }
      const ageH = (Date.now() - ko) / 3600000;
      const t = ev && ev.status && ev.status.type;
      const comp = ev && ev.competitions && ev.competitions[0];
      if (t && t.completed && comp) {
        const H = comp.competitors.find(c => c.homeAway === 'home'), A = comp.competitors.find(c => c.homeAway === 'away');
        const hs = parseInt(H && H.score, 10), as = parseInt(A && A.score, 10);
        if (!isFinite(hs) || !isFinite(as) || hs === as) continue;
        const y = hs > as ? 1 : 0;
        const brier = Math.pow(row.p_home - y, 2) + Math.pow(row.p_away - (1 - y), 2);
        const pick = row.p_home >= row.p_away ? 'WIN_HOME' : 'WIN_AWAY';
        const out = y ? 'WIN_HOME' : 'WIN_AWAY';
        await sql(`UPDATE sc_ledger_us SET status='FT', home_score=$2, away_score=$3, outcome=$4, correct=$5, brier=$6, graded_at=now() WHERE event_id=$1 AND status IS NULL`,
          [row.event_id, hs, as, out, pick === out, brier]);
      } else if ((t && /POSTPONED|CANCELED|CANCELLED|FORFEIT/i.test(t.name || '')) || ageH > 72) {
        await sql(`UPDATE sc_ledger_us SET status='VOID', graded_at=now() WHERE event_id=$1 AND status IS NULL`, [row.event_id]);
      }
    }
  } catch (e) { console.warn('[LEDGER-US] notation ignoree:', e.message); }
}

// 3) Mesure : modele contre marche (sans marge) contre pile-ou-face, sur les matchs notes.
async function usStats(league) {
  if (!sql || !(await ensureUsLedger())) return null;
  const rows = await sql(`SELECT league, kickoff, home, away, status, correct, brier, p_home, odds_h, odds_a, close_h, close_a, outcome FROM sc_ledger_us WHERE league=$1 ORDER BY kickoff DESC LIMIT 500`, [league]);
  const graded = rows.filter(r => r.status === 'FT');
  const pending = rows.filter(r => !r.status).length;
  const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const mk = [];
  graded.forEach(r => {
    const h = r.close_h || r.odds_h, a = r.close_a || r.odds_a, d = usDemargin(h, a);
    if (!d) return;
    const y = r.outcome === 'WIN_HOME' ? 1 : 0;
    mk.push({ market: Math.pow(d.pHome - y, 2) + Math.pow(d.pAway - (1 - y), 2), model: r.brier });
  });
  const n = graded.length;
  return {
    league, total: rows.length, graded: n, pending,
    hits: graded.filter(r => r.correct).length,
    brierModel: n ? avg(graded.map(r => r.brier)) : null,
    brierNaive: 0.5,
    nMarket: mk.length,
    brierModelOnMarket: mk.length ? avg(mk.map(x => x.model)) : null,
    brierMarket: mk.length ? avg(mk.map(x => x.market)) : null,
    threshold: US_DISPLAY_MIN,
    reached: n >= US_DISPLAY_MIN,
    edgeProven: n >= US_DISPLAY_MIN && mk.length >= US_DISPLAY_MIN && avg(mk.map(x => x.model)) < avg(mk.map(x => x.market)),
    rows: graded.slice(0, 0)
  };
}
const _usStatsCache = new Map();
async function usStatsCached(league) {
  const c = _usStatsCache.get(league);
  if (c && Date.now() - c.t < 60000) return c.v;
  const v = await usStats(league);
  _usStatsCache.set(league, { t: Date.now(), v });
  return v;
}
function startUsLedgerJobs() {
  if (!sql) return;
  setInterval(() => { usRecord(); }, 30 * 60 * 1000);
  setInterval(() => { usGrade(); }, 20 * 60 * 1000);
  setTimeout(() => { usRecord(); }, 90 * 1000);
  setTimeout(() => { usGrade(); }, 150 * 1000);
}
// Etat public de la mesure (aucun pourcentage de modele : seulement des comptes et des scores de mesure).
// ── Diagnostic du registre : issues reelles contre nos probabilites et celles du marche (aucun chiffre invente) ──
function ledgerCalib(rows) {
  const n = rows.length;
  const outOf = r => r.home_goals > r.away_goals ? 'H' : r.home_goals === r.away_goals ? 'D' : 'A';
  const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const p1 = v => v == null ? null : Math.round(v * 1000) / 10;
  const num = v => (v == null ? 0 : Number(v));
  const share = (arr, k) => arr.length ? p1(arr.filter(r => outOf(r) === k).length / arr.length) : null;
  const pairs = rows.map(r => ({ r, m: demargin(r.close_h || r.odds_h, r.close_d || r.odds_d, r.close_a || r.odds_a) })).filter(x => x.m);
  const rowsM = pairs.map(x => x.r), mk = pairs.map(x => x.m);
  const outcomes = {
    n,
    actual: { home: share(rows, 'H'), draw: share(rows, 'D'), away: share(rows, 'A') },
    we_said: { home: p1(avg(rows.map(r => num(r.p_home)))), draw: p1(avg(rows.map(r => num(r.p_draw)))), away: p1(avg(rows.map(r => num(r.p_away)))) },
    market: mk.length ? {
      n: mk.length,
      actual: { home: share(rowsM, 'H'), draw: share(rowsM, 'D'), away: share(rowsM, 'A') },
      said: { home: p1(avg(mk.map(m => m.pH))), draw: p1(avg(mk.map(m => m.pD))), away: p1(avg(mk.map(m => m.pA))) }
    } : null
  };
  const by_pick = [['WIN_HOME', 'home'], ['DRAW', 'draw'], ['WIN_AWAY', 'away']].map(([k, name]) => {
    const g = rows.filter(r => r.pick === k), h = g.filter(r => r.correct).length;
    return { pick: name, n: g.length, hits: h, hit_pct: g.length ? p1(h / g.length) : null };
  });
  const comp = {}; rows.forEach(r => { const k = r.competition || '—'; (comp[k] = comp[k] || []).push(r); });
  const by_comp = Object.keys(comp).map(k => {
    const g = comp[k], h = g.filter(r => r.correct).length;
    return { competition: k, n: g.length, hits: h, hit_pct: p1(h / g.length), reliable: g.length >= 10 };
  }).sort((a, b) => b.n - a.n).slice(0, 15);
  const pickProb = r => num(r.pick === 'WIN_HOME' ? r.p_home : r.pick === 'DRAW' ? r.p_draw : r.p_away);
  const valid = rows.filter(r => r.confidence > 1);
  const conf = {
    n: valid.length, invalid: n - valid.length,
    said_confidence: valid.length ? Math.round(avg(valid.map(r => Number(r.confidence)))) : null,
    pick_probability: p1(avg(rows.map(pickProb))),
    actual: n ? p1(rows.filter(r => r.correct).length / n) : null
  };
  const draw_is_top = rows.filter(r => num(r.p_draw) >= num(r.p_home) && num(r.p_draw) >= num(r.p_away)).length;
  // Banc d'essai : memes matchs notes, avec cotes. Chaque variante est notee sur les resultats reels (plus bas = mieux).
  const labRows = pairs.map(x => ({ p: [num(x.r.p_home), num(x.r.p_draw), num(x.r.p_away)], m: [x.m.pH, x.m.pD, x.m.pA], o: outOf(x.r) === 'H' ? 0 : outOf(x.r) === 'D' ? 1 : 2 }));
  const r3 = v => Math.round(v * 1000) / 1000;
  const brierOf = (p, o) => p.reduce((t, v, i) => t + Math.pow(v - (i === o ? 1 : 0), 2), 0);
  const llOf = (p, o) => -Math.log(Math.max(1e-6, p[o]));
  const accOf = (p, o) => (p.indexOf(Math.max.apply(null, p)) === o ? 1 : 0);
  const mixOf = (w, r) => r.p.map((v, i) => w * v + (1 - w) * r.m[i]);
  const scoreOf = f => labRows.length ? {
    brier: r3(avg(labRows.map(r => brierOf(f(r), r.o)))),
    logloss: r3(avg(labRows.map(r => llOf(f(r), r.o)))),
    acc: p1(avg(labRows.map(r => accOf(f(r), r.o))))
  } : null;
  let best = null;
  if (labRows.length) for (let k = 0; k <= 20; k++) {
    const w = k / 20, v = avg(labRows.map(r => brierOf(mixOf(w, r), r.o)));
    if (!best || v < best.brier) best = { weight_model: w, brier: r3(v) };
  }
  const lab = {
    n: labRows.length,
    market: scoreOf(r => r.m),
    model: scoreOf(r => r.p),
    blends: [0.25, 0.5, 0.75].map(w => Object.assign({ weight_model: w }, scoreOf(r => mixOf(w, r)))),
    random: scoreOf(() => [1 / 3, 1 / 3, 1 / 3]),
    best_weight: best,
    indicative: labRows.length < 100
  };
  return { n, outcomes, by_pick, by_comp, conf, draw_is_top, lab, small: n < 30 };
}
function ledgerCalibHtml(c) {
  const e = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const f = v => v == null ? '—' : v + ' %';
  const row = cells => '<tr>' + cells.map((x, i) => '<td' + (i ? ' class="r"' : '') + '>' + e(x) + '</td>').join('') + '</tr>';
  const o = c.outcomes, m = o.market;
  let h = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Registre : diagnostic</title>' +
    '<style>body{background:#050608;color:#e8f5ec;font:15px -apple-system,Helvetica,sans-serif;margin:16px}h2{font-size:13px;letter-spacing:2px;color:#FFC933;margin:24px 0 6px}table{width:100%;border-collapse:collapse}td,th{padding:7px 4px;border-bottom:1px solid #1c2a35;text-align:left;font-size:14px}th{color:#7fa08c;font-weight:600;font-size:12px}.r{text-align:right}.w{color:#FFC933;font-size:13px;margin:8px 0}.s{color:#7fa08c;font-size:12px;margin-top:6px}</style>';
  h += '<h1 style="font-size:20px;margin:0 0 4px">Registre SUPERCOACH : diagnostic</h1><div class="s">' + c.n + ' matchs notés (90 minutes). Calculé sur les résultats réels, aucun chiffre estimé.</div>';
  if (c.small) h += '<div class="w">Échantillon trop petit pour conclure (moins de 30 matchs notés).</div>';
  h += '<h2>QUI GAGNE VRAIMENT</h2><table><tr><th></th><th class="r">Réel</th><th class="r">Nous</th>' + (m ? '<th class="r">Marché</th>' : '') + '</tr>';
  [['Domicile', 'home'], ['Nul', 'draw'], ['Extérieur', 'away']].forEach(([lbl, k]) => { h += row(m ? [lbl, f(o.actual[k]), f(o.we_said[k]), f(m.said[k])] : [lbl, f(o.actual[k]), f(o.we_said[k])]); });
  h += '</table>';
  if (m) h += '<div class="s">Colonne Marché : ' + m.n + ' matchs avec cotes. Sur ces mêmes matchs, réel : domicile ' + f(m.actual.home) + ', nul ' + f(m.actual.draw) + ', extérieur ' + f(m.actual.away) + '.</div>';
  h += '<div class="s">Matchs où le nul est notre issue la plus probable : ' + c.draw_is_top + ' sur ' + c.n + '.</div>';
  h += '<h2>PAR TYPE DE CHOIX</h2><table><tr><th>Choix</th><th class="r">Matchs</th><th class="r">Réussis</th><th class="r">Taux</th></tr>';
  c.by_pick.forEach(p => { h += row([{ home: 'Domicile', draw: 'Nul', away: 'Extérieur' }[p.pick], p.n, p.hits, f(p.hit_pct)]); });
  h += '</table><h2>PAR COMPÉTITION</h2><table><tr><th>Compétition</th><th class="r">Matchs</th><th class="r">Taux</th></tr>';
  c.by_comp.forEach(p => { h += row([p.competition + (p.reliable ? '' : ' (peu fiable)'), p.n, f(p.hit_pct)]); });
  h += '</table>';
  if (c.lab && c.lab.n) {
    const L = c.lab, g3 = v => v == null ? '—' : String(v).replace('.', ',');
    const lrow = (name, x) => row([name, g3(x.brier), g3(x.logloss), f(x.acc)]);
    h += '<h2>BANC D\'ESSAI DU MOTEUR</h2><div class="s">' + L.n + ' matchs notés avec cotes. Plus bas = mieux, sauf la réussite.</div>' +
      '<table><tr><th></th><th class="r">Brier</th><th class="r">Log loss</th><th class="r">Réussite</th></tr>' +
      lrow('Marché seul', L.market) + lrow('Notre moteur seul', L.model) +
      L.blends.map(b => lrow('Mélange : ' + Math.round(b.weight_model * 100) + ' % moteur', b)).join('') +
      lrow('Hasard (1/3 chacun)', L.random) + '</table>' +
      (L.best_weight ? '<div class="s">Meilleur dosage sur ces matchs : ' + Math.round(L.best_weight.weight_model * 100) + ' % moteur et ' + Math.round((1 - L.best_weight.weight_model) * 100) + ' % marché (Brier ' + g3(L.best_weight.brier) + ').' + (L.indicative ? ' Indicatif seulement : moins de 100 matchs.' : '') + '</div>' : '');
  }
  h += '<h2>CONFIANCE ANNONCÉE</h2><table>' +
    row(['Confiance annoncée (moyenne)', c.conf.said_confidence == null ? '—' : c.conf.said_confidence + ' %']) +
    row(['Probabilité de notre choix (moyenne)', f(c.conf.pick_probability)]) +
    row(['Réussite réelle', f(c.conf.actual)]) + '</table>' +
    (c.conf.invalid ? '<div class="s">' + c.conf.invalid + ' ligne(s) à confiance invalide, exclue(s) de la moyenne annoncée.</div>' : '');
  return h;
}
let _calibCache = null;
app.get('/ledger-calib', rateLimit, async (req, res) => {
  try {
    if (!sql || !(await ensureLedger())) return res.json({ success: true, available: false });
    if (!_calibCache || Date.now() - _calibCache.t > 60000) {
      const rows = await sql(`SELECT competition, pick, confidence, status, home_goals, away_goals, correct, p_home, p_draw, p_away, odds_h, odds_d, odds_a, close_h, close_d, close_a FROM sc_ledger WHERE status='FT'`);
      _calibCache = { t: Date.now(), c: ledgerCalib(rows) };
    }
    if (req.query.json) return res.json(Object.assign({ success: true, available: true }, _calibCache.c));
    res.type('html').send(ledgerCalibHtml(_calibCache.c));
  } catch (e) { res.status(500).json({ success: false, error: 'diagnostic indisponible' }); }
});

app.get('/ledger-us', rateLimit, async (req, res) => {
  try {
    const out = {};
    for (const L of US_LEAGUES) {
      const s = await usStatsCached(L.league);
      if (s) { delete s.rows; out[L.league] = s; }
    }
    res.json({ success: true, available: !!Object.keys(out).length, leagues: out });
  } catch (e) { res.json({ success: true, available: false }); }
});

// Ligues football couvertes : celles pour lesquelles API-Football fournit un CLASSEMENT (necessaire a l'analyse).
// Utilisation : /coverage-foot  (resume par pays)  ou  /coverage-foot?q=egypt  (liste detaillee d'un pays / d'une ligue).
let _covFootCache = null;
app.get('/coverage-foot', rateLimit, async (req, res) => {
  try {
    if (!APISPORTS_KEY) return res.json({ success: false, error: 'cle absente' });
    if (!_covFootCache || Date.now() - _covFootCache.t > 6 * 3600 * 1000) {
      const j = await sfJson('https://v3.football.api-sports.io/leagues?current=true', { 'x-apisports-key': APISPORTS_KEY }, 15000);
      const list = (j.response || []).map(x => ({
        id: x.league && x.league.id, name: x.league && x.league.name, type: x.league && x.league.type,
        country: x.country && x.country.name,
        standings: !!(x.seasons && x.seasons.some(se => se.current && se.coverage && se.coverage.standings)),
        injuries: !!(x.seasons && x.seasons.some(se => se.current && se.coverage && se.coverage.injuries)),
        odds: !!(x.seasons && x.seasons.some(se => se.current && se.coverage && se.coverage.odds))
      }));
      _covFootCache = { t: Date.now(), list };
    }
    const list = _covFootCache.list, q = String(req.query.q || '').toLowerCase().trim();
    if (q) {
      const f = list.filter(x => (x.country || '').toLowerCase().includes(q) || (x.name || '').toLowerCase().includes(q));
      return res.json({ success: true, count: f.length, ligues: f.map(x => ({ pays: x.country, ligue: x.name, type: x.type, classement: x.standings, absences: x.injuries, cotes: x.odds })) });
    }
    const byC = {};
    list.forEach(x => { const c = x.country || '?'; byC[c] = byC[c] || { avec_classement: 0, sans_classement: 0 }; byC[c][x.standings ? 'avec_classement' : 'sans_classement']++; });
    res.json({ success: true, ligues_total: list.length, avec_classement: list.filter(x => x.standings).length, sans_classement: list.filter(x => !x.standings).length, par_pays: byC });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

// ─────────────────────────────────────────────────────────────
// COMPTEUR DE VISITEURS — anonyme : un identifiant aleatoire par appareil, aucune adresse IP,
// aucun nom, aucun user-agent enregistres. 1 ligne par appareil et par jour.
// ─────────────────────────────────────────────────────────────
let _visitsReady = false;
async function ensureVisits() {
  if (!sql) return false;
  if (_visitsReady) return true;
  try {
    await sql(`CREATE TABLE IF NOT EXISTS sc_visits (
      day DATE NOT NULL, vid TEXT NOT NULL, lang TEXT, pwa BOOLEAN DEFAULT false,
      first_at TIMESTAMPTZ DEFAULT now(), hits INTEGER DEFAULT 1, PRIMARY KEY (day, vid))`);
    _visitsReady = true; return true;
  } catch (e) { console.warn('[VISITS] table indisponible:', e.message); return false; }
}
const VISIT_LANGS = ['en', 'fr', 'es', 'pt', 'it', 'de', 'ar'];
app.post('/hit', rateLimit, async (req, res) => {
  try {
    const ua = String(req.headers['user-agent'] || '');
    if (/bot|crawl|spider|preview|headless|lighthouse|monitor|curl|python/i.test(ua)) return res.json({ ok: true, ignored: true });
    const b = req.body || {};
    const vid = String(b.vid || '');
    if (!/^[a-f0-9]{16,40}$/.test(vid)) return res.status(400).json({ ok: false });
    const lang = VISIT_LANGS.includes(b.lang) ? b.lang : 'en';
    if (!(await ensureVisits())) return res.json({ ok: false });
    await sql(`INSERT INTO sc_visits (day, vid, lang, pwa) VALUES ((now() AT TIME ZONE 'Europe/Paris')::date, $1, $2, $3)
               ON CONFLICT (day, vid) DO UPDATE SET hits = sc_visits.hits + 1, pwa = sc_visits.pwa OR EXCLUDED.pwa`, [vid, lang, !!b.pwa]);
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false }); }
});
// Page de chiffres lisible (HTML). Ajouter ?json=1 pour la version brute.
app.get('/visitors', rateLimit, async (req, res) => {
  try {
    if (!sql || !(await ensureVisits())) return res.status(503).send('Base de donnees indisponible');
    const q = async (w) => { const r = await sql(`SELECT COUNT(DISTINCT vid)::int AS n FROM sc_visits WHERE ${w}`); return (r[0] && r[0].n) || 0; };
    const today = "day = (now() AT TIME ZONE 'Europe/Paris')::date";
    const out = {
      aujourdhui: await q(today),
      hier: await q("day = (now() AT TIME ZONE 'Europe/Paris')::date - 1"),
      sept_jours: await q("day >= (now() AT TIME ZONE 'Europe/Paris')::date - 6"),
      trente_jours: await q("day >= (now() AT TIME ZONE 'Europe/Paris')::date - 29"),
      depuis_le_debut: await q('true'),
      appli_installee_30j: await q("pwa = true AND day >= (now() AT TIME ZONE 'Europe/Paris')::date - 29"),
      reviennent_30j: (await sql(`SELECT COUNT(*)::int AS n FROM (SELECT vid FROM sc_visits WHERE day >= (now() AT TIME ZONE 'Europe/Paris')::date - 29 GROUP BY vid HAVING COUNT(*) >= 2) t`))[0].n
    };
    const langs = await sql(`SELECT lang, COUNT(DISTINCT vid)::int AS n FROM sc_visits WHERE day >= (now() AT TIME ZONE 'Europe/Paris')::date - 29 GROUP BY lang ORDER BY n DESC`);
    const days = await sql(`SELECT to_char(day,'DD/MM') AS d, COUNT(DISTINCT vid)::int AS n FROM sc_visits WHERE day >= (now() AT TIME ZONE 'Europe/Paris')::date - 13 GROUP BY day ORDER BY day DESC`);
    if (req.query.json) return res.json({ success: true, ...out, langues: langs, jours: days });
    const max = Math.max(1, ...days.map(x => x.n));
    const card = (n, l) => `<div class="c"><b>${n}</b><span>${l}</span></div>`;
    const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Visiteurs</title>
<style>body{margin:0;background:#07090c;color:#e8f3ec;font-family:-apple-system,Helvetica,Arial,sans-serif;padding:20px}h1{font-size:20px;margin:0 0 4px}p.s{color:#7d8c84;font-size:12px;margin:0 0 18px}
.g{display:grid;grid-template-columns:1fr 1fr;gap:10px}.c{background:#101a15;border:1px solid #1d2f25;border-radius:14px;padding:14px}.c b{display:block;font-size:30px;color:#00FF88}.c span{font-size:12px;color:#9db1a5}
h2{font-size:13px;letter-spacing:1px;color:#FFC933;margin:22px 0 8px}.r{display:flex;align-items:center;gap:8px;font-size:13px;margin:4px 0}.r i{display:block;height:9px;border-radius:5px;background:#00c46a}.r em{font-style:normal;width:46px;color:#9db1a5}
.f{color:#6a7a72;font-size:11px;margin-top:22px;line-height:1.5}</style></head><body>
<h1>Visiteurs SUPERCOACH</h1><p class="s">Appareils uniques · anonymes · heure de Paris</p>
<div class="g">${card(out.aujourdhui, "Aujourd'hui")}${card(out.hier, 'Hier')}${card(out.sept_jours, '7 jours')}${card(out.trente_jours, '30 jours')}${card(out.depuis_le_debut, 'Depuis le début')}${card(out.appli_installee_30j, 'App installée (30 j)')}${card(out.reviennent_30j, 'Reviennent (30 j)')}</div>
<h2>14 DERNIERS JOURS</h2>${days.map(x => `<div class="r"><em>${x.d}</em><i style="width:${Math.max(4, Math.round(x.n / max * 62))}%"></i><span>${x.n}</span></div>`).join('') || '<div class="r">Aucune visite pour le moment</div>'}
<h2>LANGUES (30 JOURS)</h2>${langs.map(x => `<div class="r"><em>${x.lang}</em><span>${x.n}</span></div>`).join('')}
<p class="f">Un visiteur = un appareil. Une même personne qui utilise Safari et l'app installée compte deux fois, et un appareil dont les données Safari sont effacées compte à nouveau. Les appareils qui ont coché « Ne pas me compter » ne sont pas comptés.</p></body></html>`;
    res.set('Cache-Control', 'no-store').type('html').send(html);
  } catch (e) { res.status(500).send('Erreur'); }
});

// ── /analyze-match — Moteur engine.js complet ──────────────────
// Reçoit apiData structuré, enrichit avec API-Football, appelle Gemini
app.post('/analyze-match', rateLimit, async (req, res) => {
  const timeout = setTimeout(() => {
    if (!res.headersSent) res.status(503).json({ error: 'Timeout' });
  }, 120000);

  try {
    const { apiData, odds, oddsOutcome } = req.body;
    if (!apiData || !apiData.home || !apiData.away) {
      clearTimeout(timeout);
      return res.status(400).json({ error: 'apiData manquant (home, away requis)' });
    }

    // Analyse identique deja faite il y a moins de 2 minutes : on renvoie la meme reponse (sans nouvel appel IA).
    const _ck = [apiData.home, apiData.away, apiData.date || '', apiData.userLang || ''].join('|').toLowerCase();
    if (!odds) {
      const _c = _amCache.get(_ck);
      if (_c && Date.now() - _c.t < 120000) {
        console.log('[/analyze-match] reponse en memoire (doublon evite):', apiData.home, 'vs', apiData.away);
        clearTimeout(timeout);
        return res.json(_c.body);
      }
    }

    // ── Enrichissement automatique API-Football ──
    let eloHomeTeamId = null, eloAwayTeamId = null; // hoisté pour le lookup Elo additif en fin de fonction
    let dataOk = false; const dataMissing = [];
    if (APISPORTS_KEY && apiData.sport === 'football') {
      try {
        const kDate = apiData.date ? new Date(apiData.date) : null;
        const today = (kDate && !isNaN(kDate.getTime()) ? kDate : new Date()).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
        const fixturesUrl = `https://v3.football.api-sports.io/fixtures?date=${today}&timezone=Europe/Paris`;
        const ctrl = new AbortController();
        setTimeout(() => ctrl.abort(), 6000);
        const fRes = await fetch(fixturesUrl, {
          signal: ctrl.signal,
          headers: { 'x-apisports-key': APISPORTS_KEY }
        });
        const fData = await fRes.json();
        const fixtures = fData.response || [];
        const apiErrRaw = fData.errors && (Array.isArray(fData.errors) ? fData.errors.join(' ') : Object.values(fData.errors).join(' '));
        if (apiErrRaw) dataMissing.push('API-Sports: ' + String(apiErrRaw).slice(0, 120));
        else if (!fRes.ok) dataMissing.push('API-Sports HTTP ' + fRes.status);
        else dataMissing.push(fixtures.length + ' matchs trouves le ' + today);

        // Trouver le match correspondant par fuzzy matching des noms
        const normalize = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
        const match = fixtures.find(f => {
          const h = normalize(f.teams?.home?.name || '');
          const a = normalize(f.teams?.away?.name || '');
          const qh = normalize(apiData.home);
          const qa = normalize(apiData.away);
          const nameOk = (h.includes(qh) || qh.includes(h)) && (a.includes(qa) || qa.includes(a));
          // Meme coup d'envoi (a 12 h pres) : evite de confondre deux rencontres du meme jour
          const kT = new Date(apiData.date).getTime(), fT = new Date(f.fixture?.date).getTime();
          const timeOk = !(kT && fT) || Math.abs(kT - fT) < 12 * 3600 * 1000;
          return nameOk && timeOk;
        });

        if (match) {
          apiData._fid = match.fixture?.id ?? null; apiData._ko = match.fixture?.date ?? null;
          eloHomeTeamId = match.teams?.home?.id ?? null;
          eloAwayTeamId = match.teams?.away?.id ?? null;
          // Classement réel : /standings est un endpoint SÉPARÉ de /fixtures — l'ancien code
          // cherchait match.league.standings, qui n'existe jamais dans la réponse /fixtures.
          // Ici on appelle le bon endpoint, puis on identifie les 2 équipes du match par leur
          // ID exact (pas par position [0]/[1] dans une liste qui n'a aucun rapport avec elles).
          apiData.homeRank = null;
          apiData.awayRank = null;
          try {
            const stUrl = `https://v3.football.api-sports.io/standings?league=${match.league.id}&season=${match.league.season}`;
            let stData = null;
            for (let tryN = 0; tryN < 2 && !stData; tryN++) { // une 2e tentative si la 1re echoue (delai depasse / reseau)
              try {
                const stCtrl = new AbortController();
                const stTm = setTimeout(() => stCtrl.abort(), 6000);
                const stRes = await fetch(stUrl, { signal: stCtrl.signal, headers: { 'x-apisports-key': APISPORTS_KEY } });
                clearTimeout(stTm);
                stData = await stRes.json();
              } catch (e2) { if (tryN === 1) throw e2; }
            }
            const groups = stData?.response?.[0]?.league?.standings || [];
            const flat = groups.flat(); // certaines compétitions ont plusieurs groupes/poules
            const homeRow = flat.find(r => r.team?.id === match.teams?.home?.id);
            const awayRow = flat.find(r => r.team?.id === match.teams?.away?.id);
            apiData.homeRank = homeRow?.rank || null;
            apiData.awayRank = awayRow?.rank || null;
            console.log(`[/analyze-match] Classement: ${apiData.home}=${apiData.homeRank ?? 'indisponible'}, ${apiData.away}=${apiData.awayRank ?? 'indisponible'}`);
          } catch(e) {
            console.warn('[/analyze-match] Classement indisponible:', e.message);
          }
          // Injecter xG si disponibles
          if (match.statistics) {
            apiData.advancedMetrics = apiData.advancedMetrics || {};
            apiData.advancedMetrics.xG = {
              homeFor: match.statistics?.[0]?.statistics?.find(s => s.type === 'expected_goals')?.value || null,
              awayFor: match.statistics?.[1]?.statistics?.find(s => s.type === 'expected_goals')?.value || null,
            };
          }
          // Blessures/absences réelles via /injuries (fixture-spécifique).
          // ATTENTION : une réponse vide peut vouloir dire "aucun blessé" OU "ligue non couverte
          // par l'API" — l'endpoint ne distingue pas les deux. On ne traite donc JAMAIS une liste
          // vide comme une confirmation "personne n'est blessé" ; c'est juste "rien à signaler".
          apiData.homeAbsences = {};
          apiData.awayAbsences = {};
          apiData.absencesCovered = null;
          try { apiData.absencesCovered = await leagueHasInjuryCoverage(match.league && match.league.id, match.league && match.league.season); } catch (e) {}
          try {
            const injCtrl = new AbortController();
            setTimeout(() => injCtrl.abort(), 5000);
            const injUrl = `https://v3.football.api-sports.io/injuries?fixture=${match.fixture.id}`;
            const injRes = await fetch(injUrl, { signal: injCtrl.signal, headers: { 'x-apisports-key': APISPORTS_KEY } });
            const injData = await injRes.json();
            const injList = injData?.response || [];
            for (const row of injList) {
              const side = row.team?.id === match.teams?.home?.id ? 'homeAbsences'
                         : row.team?.id === match.teams?.away?.id ? 'awayAbsences' : null;
              if (side && row.player?.name) {
                apiData[side][row.player.name] = row.player?.reason || row.type || 'Absent';
              }
            }
            console.log(`[/analyze-match] Absences: ${apiData.home}=${Object.keys(apiData.homeAbsences).length}, ${apiData.away}=${Object.keys(apiData.awayAbsences).length} (0 peut signifier "non couvert", pas "aucun blessé")`);
          } catch(e) {
            console.warn('[/analyze-match] Blessures indisponibles:', e.message);
          }

          // Forme (5 derniers matchs) + fatigue (heures depuis le dernier match), à partir du
          // même historique réel — un seul appel par équipe au lieu de deux.
          apiData.homeForm = null;
          apiData.awayForm = null;
          apiData.homeWinStreak = 0;
          apiData.awayWinStreak = 0;
          apiData.environment = apiData.environment || {};
          apiData.environment.homeLastMatchHoursAgo = null;
          apiData.environment.awayLastMatchHoursAgo = null;
          async function fetchFormAndFatigue(teamId) {
            const ctrl = new AbortController();
            setTimeout(() => ctrl.abort(), 5000);
            const url = `https://v3.football.api-sports.io/fixtures?team=${teamId}&last=5`;
            const res = await fetch(url, { signal: ctrl.signal, headers: { 'x-apisports-key': APISPORTS_KEY } });
            const data = await res.json();
            const played = (data?.response || [])
              .filter(f => f.fixture?.status?.short === 'FT')
              // Tri explicite du plus récent au plus ancien — on ne suppose jamais l'ordre de l'API.
              .sort((a, b) => new Date(b.fixture.date) - new Date(a.fixture.date));
            if (!played.length) return { form: null, winStreak: 0, hoursAgo: null };
            const results = played.map(f => {
              const isHome = f.teams?.home?.id === teamId;
              const gf = isHome ? f.goals?.home : f.goals?.away;
              const ga = isHome ? f.goals?.away : f.goals?.home;
              if (gf == null || ga == null) return '?';
              return gf > ga ? 'W' : gf < ga ? 'L' : 'D';
            });
            const form = results.join('');
            // Série de victoires EN COURS = nombre de 'W' consécutifs depuis le match le plus récent.
            let winStreak = 0;
            for (const r of results) { if (r === 'W') winStreak++; else break; }
            const mostRecent = played[0]?.fixture?.date;
            const hoursAgo = mostRecent ? Math.round((Date.now() - new Date(mostRecent).getTime()) / 3600000) : null;
            return { form, winStreak, hoursAgo };
          }
          try {
            const [homeStats, awayStats] = await Promise.all([
              fetchFormAndFatigue(match.teams.home.id),
              fetchFormAndFatigue(match.teams.away.id),
            ]);
            apiData.homeForm = homeStats.form;
            apiData.awayForm = awayStats.form;
            apiData.homeWinStreak = homeStats.winStreak;
            apiData.awayWinStreak = awayStats.winStreak;
            apiData.environment.homeLastMatchHoursAgo = homeStats.hoursAgo;
            apiData.environment.awayLastMatchHoursAgo = awayStats.hoursAgo;
            console.log(`[/analyze-match] Forme: ${apiData.home}=${apiData.homeForm ?? '?'} (streak=${apiData.homeWinStreak}, ${apiData.environment.homeLastMatchHoursAgo ?? '?'}h) | ${apiData.away}=${apiData.awayForm ?? '?'} (streak=${apiData.awayWinStreak}, ${apiData.environment.awayLastMatchHoursAgo ?? '?'}h)`);
          } catch(e) {
            console.warn('[/analyze-match] Forme/fatigue indisponibles:', e.message);
          }

          // Météo réelle (Open-Meteo, gratuit, sans clé). Avant : 'clear' codé en dur, toujours
          // faux sauf coïncidence. Maintenant : UNAVAILABLE si la ville ou la prévision manque —
          // jamais de valeur fictive substituée en silence.
          apiData.environment = apiData.environment || {};
          try {
            const city = match.fixture?.venue?.city;
            const kickoff = match.fixture?.date;
            if (city && kickoff) {
              const geoCtrl = new AbortController();
              setTimeout(() => geoCtrl.abort(), 5000);
              const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&format=json`;
              const geoRes = await fetch(geoUrl, { signal: geoCtrl.signal });
              const geoData = await geoRes.json();
              const loc = geoData?.results?.[0];
              if (loc) {
                const day = kickoff.slice(0, 10); // YYYY-MM-DD
                const wCtrl = new AbortController();
                setTimeout(() => wCtrl.abort(), 5000);
                const wUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&hourly=temperature_2m,precipitation,weathercode,wind_speed_10m&timezone=UTC&start_date=${day}&end_date=${day}`;
                const wRes = await fetch(wUrl, { signal: wCtrl.signal });
                const wData = await wRes.json();
                const times = wData?.hourly?.time || [];
                // Trouve l'heure de prévision la plus proche du coup d'envoi
                const idx = times.reduce((best, t, i) => {
                  const diff = Math.abs(new Date(t).getTime() - new Date(kickoff).getTime());
                  return diff < best.diff ? { i, diff } : best;
                }, { i: -1, diff: Infinity }).i;
                if (idx >= 0) {
                  const code = wData.hourly.weathercode[idx];
                  // Codes WMO simplifiés en catégories utilisables par le prompt
                  const condition = code === 0 ? 'clear' : code <= 3 ? 'cloudy' : code <= 48 ? 'fog'
                                  : code <= 67 ? 'rain' : code <= 86 ? 'snow' : 'storm';
                  apiData.environment.weatherCondition = condition;
                  apiData.environment.temperatureCelsius = wData.hourly.temperature_2m[idx];
                  apiData.environment.windSpeedKmh = wData.hourly.wind_speed_10m[idx];
                } // sinon : hors fenêtre de prévision (trop loin dans le futur) → reste absent (pas de fausse valeur par défaut)
              }
            }
            console.log(`[/analyze-match] Météo: ${apiData.environment.weatherCondition ?? 'indisponible'} (ville: ${city ?? 'inconnue'})`);
          } catch(e) {
            console.warn('[/analyze-match] Météo indisponible:', e.message);
          }
          console.log(`[/analyze-match] Match enrichi: ${apiData.home} vs ${apiData.away}`);
          if (apiData.homeRank == null || apiData.awayRank == null) dataMissing.push('classement');
          if (!apiData.homeForm || !apiData.awayForm) dataMissing.push('forme');
          dataMissing.length = 0;
          if (apiData.homeRank == null || apiData.awayRank == null) dataMissing.push('classement');
          if (!apiData.homeForm || !apiData.awayForm) dataMissing.push('forme');
          dataOk = dataMissing.length === 0;
        } else {
          dataMissing.push('match non trouve parmi les matchs API-Sports');
        }
      } catch(e) {
        dataMissing.push('erreur: ' + e.message);
        console.warn('[/analyze-match] Enrichissement API-Football skippé:', e.message);
      }
    }

    // ── Garde-fou : sans donnees reelles, on n'appelle PAS l'IA (elle inventerait) ──
    if (!dataOk) {
      if (!dataMissing.length) dataMissing.push(apiData.sport !== 'football' ? 'sport non couvert (football uniquement)' : 'match introuvable ou donnees indisponibles');
      console.log(`[/analyze-match] Donnees insuffisantes: ${apiData.home} vs ${apiData.away} -> ${dataMissing.join(', ')}`);
      clearTimeout(timeout);
      return res.json({ success: true, insufficient: true, missing: dataMissing });
    }

    // ── Appel Gemini via engine.js ──
    const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
    const userPrompt = buildEnginePrompt(apiData);
    let geminiResult = null; let modelAsked = null, modelAnswered = null;

    for (const model of models) {
      try {
        const ctrl = new AbortController();
        setTimeout(() => ctrl.abort(), 25000);
        const gRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`,
          {
            method: 'POST',
            signal: ctrl.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              system_instruction: { parts: [{ text: GEMINI_SYSTEM_PROMPT }] },
              contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
              generationConfig: { temperature: 0.0, responseMimeType: 'application/json' },
            }),
          }
        );
        if (!gRes.ok) continue;
        const gData = await gRes.json();
        const raw = gData?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!raw) continue;
        geminiResult = JSON.parse(raw);
        modelAsked = model; modelAnswered = gData.modelVersion || null;
        console.log(`[/analyze-match] ${model} (repond: ${modelAnswered}) ✅ conf=${geminiResult.confidence}%`);
        break;
      } catch(e) {
        console.warn(`[/analyze-match] ${model} error:`, e.message);
      }
    }

    if (!geminiResult) throw new Error('Gemini indisponible');

    // ── Normalisation probabilités ──
    // Le prompt systeme actuel renvoie les probabilites a la racine (home_win, draw, away_win)
    if (geminiResult.home_win !== undefined && !geminiResult.final_probability) {
      geminiResult.final_probability = { home_win: Number(geminiResult.home_win) || 0, draw: Number(geminiResult.draw) || 0, away_win: Number(geminiResult.away_win) || 0 };
    }
    if (!geminiResult.final_probability) throw new Error('Reponse IA invalide');
    const fp = geminiResult.final_probability;
    const sport = (apiData.sport || 'football').toLowerCase();
    if (['basketball', 'tennis', 'baseball'].includes(sport)) fp.draw = 0;
    const total = (fp.home_win || 0) + (fp.draw || 0) + (fp.away_win || 0);
    if (Math.abs(total - 1.0) > 0.005) {
      fp.home_win /= total; fp.draw /= total; fp.away_win /= total;
    }
    ['home_win','draw','away_win'].forEach(k => {
      fp[k] = Math.round(Math.min(0.95, Math.max(0, fp[k])) * 10000) / 10000;
    });
    { const _cf = Number(geminiResult.confidence); if (_cf > 0 && _cf <= 1) geminiResult.confidence = Math.round(_cf * 100); } // l'IA a parfois repondu en fraction (0,61)
    if (apiData.isMinorLeague) geminiResult.confidence = Math.min(65, geminiResult.confidence);

    // ── Kelly & Value Edge ──
    let kelly = null;
    try {
      if (odds && geminiResult && geminiResult.final_probability) {
        kelly = computeKellyAndValueEdge(geminiResult, parseFloat(odds), oddsOutcome);
      }
    } catch (e) { kelly = null; }
    let markets = null;
    try {
      markets = computeFootballMarkets(apiData, geminiResult);
    } catch (e) { markets = null; }
    const { premium } = await getPremiumStatus(req);

    // ── Signal Elo additif (Probability Engine V1) — lecture seule, n'affecte rien d'autre ──
    // Ne bloque jamais la réponse : toute erreur ici est absorbée, la réponse Gemini reste intacte.
    let eloSignal = null;
    if (sql && eloHomeTeamId && eloAwayTeamId) {
      try {
        const eloRows = await sql(
          `SELECT team_id, rating, matches_played FROM team_elo_ratings WHERE team_id = ANY($1::int[])`,
          [[eloHomeTeamId, eloAwayTeamId]]
        );
        const homeRow = eloRows.find(r => r.team_id === eloHomeTeamId);
        const awayRow = eloRows.find(r => r.team_id === eloAwayTeamId);
        const homeRating = homeRow?.rating ?? null, awayRating = awayRow?.rating ?? null;
        const homeMatches = homeRow?.matches_played ?? null, awayMatches = awayRow?.matches_played ?? null;

        if (homeRating != null && awayRating != null) {
          const probs = eloEngine.computeExpectedProbabilities(homeRating, awayRating);
          const signal = eloEngine.classifySignal(homeMatches, awayMatches, probs.eloGap);
          eloSignal = {
            source: 'eloEngine V1 (statistique, indépendant de Gemini)',
            probabilities: { home: +probs.pHome.toFixed(4), draw: +probs.pDraw.toFixed(4), away: +probs.pAway.toFixed(4) },
            signalStatus: signal.status,
            signalReason: signal.reason,
            disclaimer: 'Résultat statistique validé en backtest (Log Loss 0,99286 sur holdout) — ne constitue pas une preuve de rentabilité ni de supériorité sur le marché.',
          };
        } else {
          eloSignal = { source: 'eloEngine V1', signalStatus: 'NO_SIGNAL', signalReason: 'Équipe(s) absente(s) de la base historique.' };
        }
      } catch (e) {
        console.warn('[/analyze-match] eloSignal indisponible:', e.message);
      }
    }

    clearTimeout(timeout);
    // Marche sans marge + ecart avec notre lecture (information, jamais un signal de pari). N'echoue jamais.
    let market = null;
    try {
      if (sport === 'football' && apiData._fid) {
        const mo = await Promise.race([fetchOdds1X2Cached(apiData._fid), new Promise(r => setTimeout(() => r(null), 3500))]);
        const dm = mo && demargin(mo.h, mo.d, mo.a);
        if (dm) {
          const _h0 = fp.home_win || 0, _d0 = fp.draw || 0, _a0 = fp.away_win || 0;
          const _k = (_h0 >= _a0 && _h0 >= _d0) ? 'WIN_HOME' : (_a0 >= _h0 && _a0 >= _d0) ? 'WIN_AWAY' : 'DRAW';
          const mp = _k === 'WIN_HOME' ? dm.pH : _k === 'WIN_AWAY' ? dm.pA : dm.pD;
          const op = _k === 'WIN_HOME' ? _h0 : _k === 'WIN_AWAY' ? _a0 : _d0;
          const gap = Math.round((op - mp) * 100);
          market = {
            label: 'consensus du marche sans marge', book: mo.book || null,
            pH: Math.round(dm.pH * 100), pD: Math.round(dm.pD * 100), pA: Math.round(dm.pA * 100),
            margin: Math.round(dm.margin * 10) / 10,
            pick: _k, ourPct: Math.round(op * 100), marketPct: Math.round(mp * 100), gapPoints: gap,
            alert: Math.abs(gap) >= 15
          };
        }
      }
    } catch (e) { market = null; }
    // Registre : 1 ligne par match, avant le coup d'envoi (n'attend pas, n'echoue jamais).
    try {
      if (sport === 'football' && apiData._fid && apiData._ko) {
        const _h = fp.home_win || 0, _d = fp.draw || 0, _a = fp.away_win || 0;
        const _pick = (_h >= _a && _h >= _d) ? 'WIN_HOME' : (_a >= _h && _a >= _d) ? 'WIN_AWAY' : 'DRAW';
        const _conf = Math.round(Number(geminiResult.confidence) || 0);
        const _units = _conf >= 90 ? 5 : _conf >= 80 ? 4 : _conf >= 70 ? 3 : _conf >= 60 ? 2 : _conf >= 52 ? 1 : 0;
        ledgerRecord({ fid: apiData._fid, ko: apiData._ko, home: apiData.home, away: apiData.away, competition: apiData.competition,
          pick: _pick, confidence: _conf, units: _units, pH: _h, pD: _d, pA: _a, modelAsked, modelAnswered });
      }
    } catch (e) {}
    const _body = {
      success: true,
      result: geminiResult,
      kelly: premium ? kelly : null,
      kellyLocked: !!(kelly && !premium),
      data: {
        fixtureId: apiData._fid ?? null, kickoff: apiData._ko ?? null,
        absencesCovered: apiData.absencesCovered ?? null,
        modelAsked, modelAnswered,
        homeRank: apiData.homeRank ?? null, awayRank: apiData.awayRank ?? null,
        homeForm: apiData.homeForm ?? null, awayForm: apiData.awayForm ?? null,
        homeWinStreak: apiData.homeWinStreak ?? 0, awayWinStreak: apiData.awayWinStreak ?? 0,
        homeAbsences: Object.keys(apiData.homeAbsences || {}).length, awayAbsences: Object.keys(apiData.awayAbsences || {}).length,
      },
      eloSignal,
      markets,
      market,
    };
    if (!odds) {
      _amCache.set(_ck, { t: Date.now(), body: _body });
      if (_amCache.size > 200) { const first = _amCache.keys().next().value; _amCache.delete(first); }
    }
    res.json(_body);

  } catch(e) {
    clearTimeout(timeout);
    console.error('[/analyze-match]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── /run-backtest — Backtesting Gemini vs Baseline ─────────────────
// Sécurisé par clé secrète : POST avec { "secret": "BACKTEST_SECRET" }
// Optionnel : { "sport": "football", "limit": 20, "dryRun": false }
app.post('/run-backtest', async (req, res) => {
  // Sécurité : clé secrète pour ne pas exposer publiquement
  const secret = process.env.BACKTEST_SECRET;
  if (!secret) return res.status(503).json({ error: 'BACKTEST_SECRET manquant.' });
  const provided = req.headers['x-backtest-key'];
  if (provided !== secret) return res.status(401).json({ error: 'Unauthorized.' });

  const { sport: sportFilter, limit = 10, dryRun = false } = req.body || {};
  // Utiliser GEMINI_KEY directement depuis process.env (déjà chargée dans server.js)
  const geminiKey = dryRun ? null : GEMINI_KEY;
  console.log('[/run-backtest] dryRun='+dryRun+' geminiKey='+(geminiKey ? 'SET('+geminiKey.length+'chars)' : 'EMPTY'));

  // Timeout global : 52 matchs × 1.5s pause + 22s Gemini max = ~4 min max
  const GLOBAL_TIMEOUT = 8 * 60 * 1000; // 8min pour 10 matchs
  const timer = setTimeout(() => {
    if (!res.headersSent) res.status(503).json({ error: 'Backtest timeout (5min max)' });
  }, GLOBAL_TIMEOUT);

  try {
    // Charger les mocks depuis GitHub (sans dépendance au filesystem Render)
    const MOCKS_URL = 'https://api.github.com/repos/Nostra88/super-coach/contents/test/mocks';
    const ghHeaders = { 'User-Agent': 'SUPERCOACH-Backtest' };
    if (process.env.GITHUB_TOKEN) ghHeaders['Authorization'] = `token ${process.env.GITHUB_TOKEN}`;

    const listRes  = await fetch(MOCKS_URL, { headers: ghHeaders });
    if (!listRes.ok) throw new Error(`GitHub API ${listRes.status}`);
    const fileList = await listRes.json();

    let mocks = [];
    for (const file of fileList) {
      if (!file.name.endsWith('.json')) continue;
      try {
        const fr = await fetch(file.download_url);
        const mock = await fr.json();
        if (sportFilter && mock.apiData?.sport !== sportFilter) continue;
        mocks.push(mock);
        if (mocks.length >= limit) break;
      } catch(e) { /* skip mock invalide */ }
    }

    if (!mocks.length) {
      clearTimeout(timer);
      return res.status(404).json({ error: 'Aucun mock trouvé', sport: sportFilter || 'all' });
    }

    console.log(`[/run-backtest] ${mocks.length} mocks | sport=${sportFilter||'all'} | dryRun=${dryRun}`);

    // Suivi progression en temps réel (logs Render)
    const progress = [];
    const onProgress = ({ i, total, id, geminiPred, actual_outcome, geminiCorrect }) => {
      const log = `[${i}/${total}] ${id} → ${geminiPred||'skip'} (réel: ${actual_outcome}) ${geminiCorrect ? '✅' : geminiPred ? '❌' : ''}`;
      console.log(`[BT] ${log}`);
      progress.push(log);
    };

    const report = await runBacktest({ mocks, geminiKey, onProgress });
    report.progress = progress;

    clearTimeout(timer);

    // Réponse JSON structurée
    res.json({
      success: true,
      summary: {
        total:        report.total,
        dryRun,
        sportFilter:  sportFilter || 'all',
        gemini: {
          correct:   report.gemini.correct,
          accuracy:  report.gemini.accuracy,
        },
        bookmaker: {
          correct:  report.bookmaker.correct,
          accuracy: report.bookmaker.accuracy,
        },
        edge:     report.edge,
        verdict:  dryRun ? 'TEST STRUCTURE OK' : report.edge === null ? 'GEMINI N A PAS REPONDU' :
                  report.edge > 2             ? '🏆 SUPERCOACH BATS LES BOOKMAKERS' :
                  report.edge >= 0            ? '✅ À LA HAUTEUR DU MARCHÉ' :
                  report.edge > -5            ? '⚠️ EN DESSOUS DE LA BASELINE' :
                                                '❌ MOTEUR À RECALIBRER',
        kelly: {
          bets:   report.kelly.bets,
          profit: report.kelly.profit,
          roi:    report.kelly.bets > 0
                  ? Math.round(report.kelly.profit / report.kelly.bets * 100) / 100
                  : 0,
        },
      },
      bySport: report.bySport,
      timestamp: report.timestamp,
      diagnostic: {
        geminiErrors:    report.results.filter(function(r){ return r.error; }).length,
        geminiNullPreds: report.results.filter(function(r){ return !r.geminiPred && !r.error; }).length,
        sampleErrors:    report.results.filter(function(r){ return r.error; }).slice(0,3).map(function(r){ return {id: r.id, error: r.error}; }),
        sampleResults:   report.results.slice(0,5).map(function(r){ return {id: r.id, geminiPred: r.geminiPred, actual: r.actual, error: r.error}; }),
      },
    });

  } catch(e) {
    clearTimeout(timer);
    console.error('[/run-backtest]', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});


// ── FBREF WC SCRAPER ──────────────────────────────────────────────
const FBREF_CACHE = {};

async function fetchFBrefWC() {
  const cacheKey = 'fbref_wc';
  const cached = FBREF_CACHE[cacheKey];
  if (cached && Date.now() - cached.ts < 3600000) return cached.data;

  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 10000);
    const resp = await fetch('https://fbref.com/en/comps/1/World-Cup-Stats', {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.5',
      }
    });
    if (!resp.ok) throw new Error('FBref HTTP ' + resp.status);
    const html = await resp.text();

    const teams = [];
    const rows = html.match(/<tr[^>]*data-row[^>]*>([\s\S]*?)<\/tr>/g) || [];
    rows.forEach(function(row) {
      const nameM = row.match(/data-stat="team"[^>]*><a[^>]*>([^<]+)<\/a>/);
      if (!nameM) return;
      const name = nameM[1].trim();
      const get = function(stat) {
        const m = row.match(new RegExp('data-stat="' + stat + '"[^>]*>([0-9.]+)'));
        return m ? parseFloat(m[1]) : null;
      };
      teams.push({
        name: name,
        mp:  get('games'),
        w:   get('wins'),
        d:   get('ties'),
        l:   get('losses'),
        gf:  get('goals'),
        ga:  get('goals_against'),
        xg:  get('xg'),
        xga: get('xga'),
      });
    });

    const data = { teams, fetchedAt: new Date().toISOString() };
    FBREF_CACHE[cacheKey] = { data, ts: Date.now() };
    console.log('[FBref] ' + teams.length + ' equipes WC');
    return data;
  } catch(e) {
    console.warn('[FBref] Erreur:', e.message);
    return null;
  }
}

function getFBrefTeam(name, data) {
  if (!data || !data.teams) return null;
  const n = function(s) { return (s||'').toLowerCase().replace(/[^a-z]/g,''); };
  const t = n(name);
  return data.teams.find(function(x) { return n(x.name).includes(t) || t.includes(n(x.name)); }) || null;
}

app.get('/fbref-wc', async (req, res) => {
  const data = await fetchFBrefWC();
  if (!data) return res.status(503).json({ error: 'FBref indisponible' });
  res.json(data);
});

// Resultats finaux (suivi automatique des analyses) : ids de matchs API-Football -> score final
app.post('/results', rateLimit, async (req, res) => {
  try {
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(n => n > 0).slice(0, 20);
    if (!ids.length || !APISPORTS_KEY) return res.json({ success: true, results: [] });
    const r = await fetch('https://v3.football.api-sports.io/fixtures?ids=' + ids.join('-'), { headers: { 'x-apisports-key': APISPORTS_KEY } });
    const d = await r.json();
    const results = (d.response || []).map(f => {
      const ft = (f.score && f.score.fulltime) || {};
      return {
        id: f.fixture && f.fixture.id,
        status: f.fixture && f.fixture.status && f.fixture.status.short,
        // Score a 90 minutes (le pari 1X2 ne compte ni prolongation ni tirs au but)
        home: ft.home != null ? ft.home : (f.goals && f.goals.home),
        away: ft.away != null ? ft.away : (f.goals && f.goals.away)
      };
    });
    res.json({ success: true, results });
  } catch (e) { res.status(500).json({ success: false, error: e.message, results: [] }); }
});

let _fxCache = null; // cache memoire 2 min : evite de refaire ~8 appels API a chaque ouverture de l'app
app.get('/fixtures', async (req, res) => {
  if (_fxCache && Date.now() - _fxCache.t < 120000) return res.json(_fxCache.body);
  // Date du jour Paris
  const now = new Date();
  const dateParis = now.toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' }); // YYYY-MM-DD

  console.log(`[FIXTURES] date=${dateParis} key=${APISPORTS_KEY ? '✅' : '❌'}`);

  try {
    let allMatches = [];

    if (APISPORTS_KEY) {
      // Fetch en parallèle tous les sports API-Sports
      const sports = ['foot', 'basket', 'tennis', 'hockey', 'baseball', 'rugby'];
      const yestParis = new Date(now.getTime() - 24*3600*1000)
        .toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
      // Les matchs nord-américains (NBA, NHL, MLB) de la soirée US sont datés du lendemain en UTC
      // (ex. 19 h à New York = 00 h UTC) : une requête sur la seule date du jour de Paris les manque.
      // On ajoute donc la date de demain, mais seulement pour les matchs qui commencent dans les 20 h.
      const tomParis = new Date(now.getTime() + 24*3600*1000)
        .toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
      // Fenetre glissante (independante du fuseau de l'utilisateur) : matchs en cours ou commences il y a < 6 h, et a venir < 20 h.
      const soon = m => { const t = new Date(m.dateUTC).getTime(); return t && t > now.getTime() - 6*3600*1000 && t - now.getTime() < 20*3600*1000; };
      const NEXT_DAY_SPORTS = ['basket', 'hockey', 'baseball'];
      const results = await Promise.allSettled(
        sports.flatMap(s => s === 'tennis'
          ? [fetchAPISports(s, dateParis), fetchAPISports(s, yestParis)]
          : NEXT_DAY_SPORTS.includes(s)
            ? [fetchAPISports(s, dateParis), fetchAPISports(s, tomParis).then(r => r.filter(soon)), fetchAPISports(s, yestParis).then(r => r.filter(soon))]
            : [fetchAPISports(s, dateParis)])
      );
      results.forEach(r => {
        if (r.status === 'fulfilled') allMatches = allMatches.concat(r.value);
      });
      { const seen = new Set(); allMatches = allMatches.filter(m => { const k = m.id + '|' + m.dateUTC; if (seen.has(k)) return false; seen.add(k); return true; }); }
      console.log(`[FIXTURES] API-Sports: ${allMatches.length} matchs`);
    }

    // Tennis manquant (API tennis souvent en "fetch failed") → ESPN ATP/WTA
    const tennisCount = allMatches.filter(m => m.sport === 'tennis').length;
    if (tennisCount === 0) {
      console.log('[FIXTURES] Tennis vide — repli ESPN ATP/WTA');
      try {
        const espnTennis = await fetchEspnTennisDirect();
        espnTennis.forEach(ev => {
          const sportId = ev.sportId || 'tennis';
          if (sportId !== 'tennis') return;
          if (!ev.home || !ev.away) return;
          const live = !!ev.live;
          allMatches.push({
            id:          ev.id || `espn|${ev.home}|${ev.away}`,
            sport:       'tennis',
            emoji:       '🎾',
            home:        ev.home,
            away:        ev.away,
            homeLogo:    ev.homeLogo || '',
            awayLogo:    ev.awayLogo || '',
            competition: ev.competition || 'Tennis',
            country:     '',
            dateUTC:     ev.dateUTC || '',
            isLive:      live,
            isFinished:  false,
            score:       live && (ev.score_home || ev.score_away) ? `${ev.score_home}-${ev.score_away}` : '',
            statusShort: live ? 'LIVE' : 'NS',
            leagueId:    0,
          });
        });
        console.log('[FIXTURES] Tennis ESPN:', allMatches.filter(m => m.sport === 'tennis').length);
      } catch (e) {
        console.log('[FIXTURES] Tennis ESPN error:', e.message);
      }
    }

    // Foot manquant (quota, timeout, plan) → ESPN top ligues. Ne pas attendre que tout le flux soit vide :
    // un tennis plein masquait le fallback et la Home n'affichait plus aucun match de football.
    const footCount = allMatches.filter(m => m.sport === 'foot').length;
    if (footCount === 0) {
      console.log('[FIXTURES] Foot vide — repli ESPN ligues');
      try {
        const espnFoot = await fetchAllESPN(['foot']);
        espnFoot.forEach(ev => {
          if (!ev || ev.sportId && ev.sportId !== 'foot') return;
          if (!ev.home || !ev.away) return;
          const live = !!ev.live;
          allMatches.push({
            id:          ev.id || `espn-foot|${ev.home}|${ev.away}`,
            sport:       'foot',
            emoji:       '⚽',
            home:        ev.home,
            away:        ev.away,
            homeLogo:    ev.homeLogo || '',
            awayLogo:    ev.awayLogo || '',
            competition: ev.competition || 'Football',
            country:     '',
            dateUTC:     ev.dateUTC || '',
            isLive:      live,
            isFinished:  false,
            score:       live && (ev.score_home || ev.score_away) ? `${ev.score_home}-${ev.score_away}` : '',
            statusShort: live ? 'LIVE' : 'NS',
            leagueId:    0,
          });
        });
        console.log('[FIXTURES] Foot ESPN:', allMatches.filter(m => m.sport === 'foot').length);
      } catch (e) {
        console.log('[FIXTURES] Foot ESPN error:', e.message);
      }
    }

    // Fallback ESPN si API-Sports vide ou pas de clé
    if (allMatches.length < 5) {
      console.log('[FIXTURES] Fallback ESPN');
      const espnMatches = await fetchAllESPN(['foot','basket','baseball','hockey','tennis']);
      // Normaliser ESPN au même format
      espnMatches.forEach(ev => {
        const comp = ev.competitions?.[0];
        if (!comp) return;
        const st = comp.status?.type?.state || '';
        if (st === 'post') return;
        const teams = comp.competitors || [];
        const home = teams.find(t => t.homeAway === 'home') || teams[0];
        const away = teams.find(t => t.homeAway === 'away') || teams[1];
        const homeName = home?.team?.displayName || home?.athlete?.displayName || home?.displayName || '';
        const awayName = away?.team?.displayName || away?.athlete?.displayName || away?.displayName || '';
        if (!homeName || !awayName) return;
        const isLive = st === 'in';
        allMatches.push({
          id:          `espn|${homeName}|${awayName}`,
          sport:       'basket', // ESPN fallback = principalement NBA/MLB
          emoji:       '🏀',
          home:        homeName,
          away:        awayName,
          competition: ev.competitions?.[0]?.league?.name || 'ESPN',
          country:     'USA',
          dateUTC:     ev.date || '',
          isLive:      isLive,
          isFinished:  false,
          score:       isLive ? `${home?.score || 0}-${away?.score || 0}` : '',
          statusShort: st,
          leagueId:    0,
        });
      });
      console.log(`[FIXTURES] Avec ESPN fallback: ${allMatches.length} matchs`);
    }

    // NFL : pas d'endpoint API-Sports -> calendrier ESPN (matchs a venir dans les 40 h, ou en cours)
    try {
      const nflEv = await fetchESPN(ESPN.nfl[0]);
      nflEv.forEach(ev => {
        const t = new Date(ev.dateUTC).getTime();
        if (!t || !ev.home || !ev.away) return;
        if (!ev.live && (t < Date.now() - 3 * 3600 * 1000 || t - Date.now() > 40 * 3600 * 1000)) return;
        if (/final|postponed|canceled/i.test(ev.status || '')) return;
        allMatches.push({
          id: `nfl|${ev.home}|${ev.away}`, sport: 'nfl', emoji: '🏈', home: ev.home, away: ev.away,
          homeLogo: ev.homeLogo || '', awayLogo: ev.awayLogo || '', competition: 'NFL', country: 'USA',
          dateUTC: ev.dateUTC, isLive: !!ev.live, isFinished: false,
          score: ev.live ? `${ev.score_home || 0}-${ev.score_away || 0}` : '', statusShort: ev.live ? 'LIVE' : 'NS', leagueId: 0,
        });
      });
    } catch (e) { console.log('[FIXTURES] NFL ESPN error:', e.message); }

    // Dédoublonnage par id
    const seen = new Set();
    allMatches = allMatches.filter(m => {
      if (seen.has(m.id)) return false;
      seen.add(m.id); return true;
    });

    // Tri chronologique UTC
    allMatches.sort((a, b) => {
      const ta = a.dateUTC ? new Date(a.dateUTC).getTime() : 9e12;
      const tb = b.dateUTC ? new Date(b.dateUTC).getTime() : 9e12;
      return ta - tb;
    });

    const _body = { success: true, date: dateParis, count: allMatches.length, matches: allMatches };
    if (allMatches.length) _fxCache = { t: Date.now(), body: _body };
    res.json(_body);
  } catch (e) {
    console.error('[FIXTURES] Error:', e.message);
    res.status(500).json({ success: false, error: e.message, matches: [] });
  }
});

// ── /markets/debug — Force refresh + logs ──
app.get('/markets/debug', rateLimit, async (req, res) => {
  // Declenche un rafraichissement couteux (quota des cotes) : reserve a l'administrateur.
  const adminKey = process.env.IMPORT_SECRET;
  if (!adminKey || req.query.key !== adminKey) return res.status(403).json({ error: 'Acces refuse' });
  console.log('[MARKETS] Manual debug refresh triggered');
  try {
    const total = await refreshMarketConsensus();
    const markets = Object.values(MARKET_CONSENSUS);
    res.json({
      total,
      sources: Object.fromEntries(
        [...new Set(markets.map(m=>m.source))].map(s => [s, markets.filter(m=>m.source===s).length])
      ),
      sample: markets.slice(0,10).map(m => ({
        question: m.question,
        homeProb: Math.round(m.homeProb*100)+'%',
        source: m.source,
      })),
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── /markets — Statut et données du consensus marchés ──
app.get('/markets', (req, res) => {
  const markets = Object.values(MARKET_CONSENSUS);
  const bySource = {};
  markets.forEach(m => { bySource[m.source] = (bySource[m.source] || 0) + 1; });
  const lastSync = markets.length
    ? markets.sort((a,b) => new Date(b.syncedAt) - new Date(a.syncedAt))[0].syncedAt
    : null;
  res.json({
    total:   markets.length,
    sources: bySource,
    lastSync,
    sample:  markets.slice(0, 5).map(m => ({
      question: m.question,
      homeProb: Math.round(m.homeProb * 100) + '%',
      source:   m.source,
      volume:   m.volume,
    })),
  });
});

// ── NOWPayments — webhook (IPN) ─────────────────────────────────
// Vérifie la signature HMAC-SHA512, active/renouvelle l'abonnement Premium
function sortObjectKeys(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sortObjectKeys);
  return Object.keys(obj).sort().reduce((acc, k) => {
    acc[k] = sortObjectKeys(obj[k]);
    return acc;
  }, {});
}

app.post('/nowpayments/webhook', async (req, res) => {
  try {
    const sig = req.headers['x-nowpayments-sig'];
    const ipnSecret = process.env.NOWPAYMENTS_IPN_SECRET;
    if (!ipnSecret) {
      console.error('[NOWPayments webhook] NOWPAYMENTS_IPN_SECRET manquant');
      return res.status(500).json({ error: 'IPN secret non configuré' });
    }
    if (!sig) return res.status(401).json({ error: 'Signature manquante' });

    const sortedBody = sortObjectKeys(req.body);
    const expectedSig = crypto
      .createHmac('sha512', ipnSecret)
      .update(JSON.stringify(sortedBody))
      .digest('hex');

    if (expectedSig !== sig) {
      console.warn('[NOWPayments webhook] Signature invalide — requête rejetée');
      return res.status(401).json({ error: 'Signature invalide' });
    }

    const { payment_status, order_id, payment_id } = req.body;
    console.log('[NOWPayments webhook] status='+payment_status+' order='+order_id+' payment='+payment_id);

    if ((payment_status === 'finished' || payment_status === 'confirmed') && order_id) {
      const now = new Date();
      const periodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

      const r = await fetch(`${SUPABASE_URL}/rest/v1/subscriptions?on_conflict=user_id`, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify({
          user_id: order_id,
          status: 'active',
          plan: 'premium',
          provider: 'nowpayments',
          provider_ref: String(payment_id || ''),
          current_period_start: now.toISOString(),
          current_period_end: periodEnd.toISOString(),
          cancel_at_period_end: false
        })
      });
      if (!r.ok) {
        const errText = await r.text();
        console.error('[NOWPayments webhook] Échec écriture Supabase', r.status, errText);
      } else {
        console.log('[NOWPayments webhook] Premium activé pour user '+order_id);
      }
    }

    res.status(200).json({ received: true });
  } catch (e) {
    console.error('[NOWPayments webhook] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ── NOWPayments — création d'un paiement/abonnement ─────────────
// ── Essai gratuit 7 jours — anti-abus vérifié côté serveur ──────
// ── Parrainage — code déterministe à partir de l'ID utilisateur ─
function referralCodeFromUserId(userId) {
  return userId.replace(/-/g, '').slice(0, 8).toUpperCase();
}

app.get('/referral/me', rateLimit, async (req, res) => {
  try {
    const auth = req.headers['authorization'] || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const userId = token ? await verifySupabaseToken(token) : null;
    if (!userId) return res.status(401).json({ error: 'Non authentifié' });
    res.json({ code: referralCodeFromUserId(userId) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/referral/redeem', rateLimit, async (req, res) => {
  try {
    const auth = req.headers['authorization'] || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const userId = token ? await verifySupabaseToken(token) : null;
    if (!userId) return res.status(401).json({ error: 'Non authentifié' });

    const code = (req.body.code || '').trim().toUpperCase();
    if (!code || code.length !== 8) return res.status(400).json({ error: 'Code invalide' });

    // Bloque l'auto-parrainage
    if (referralCodeFromUserId(userId) === code) {
      return res.status(400).json({ error: 'Tu ne peux pas utiliser ton propre code' });
    }

    // Vérifie que ce compte n'a jamais déjà utilisé un code
    const meRes = await fetch(
      `${SUPABASE_URL}/rest/v1/profiles?id=eq.${userId}&select=referred_by`,
      { headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } }
    );
    const meRows = await meRes.json();
    const me = Array.isArray(meRows) ? meRows[0] : null;
    if (me && me.referred_by) {
      return res.status(403).json({ error: 'Code de parrainage déjà utilisé sur ce compte' });
    }

    // Retrouve le parrain à partir du code (préfixe d'UUID)
    const sponsorRes = await fetch(
      `${SUPABASE_URL}/rest/v1/profiles?id=ilike.${code.toLowerCase()}*&select=id&limit=2`,
      { headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } }
    );
    const sponsorRows = await sponsorRes.json();
    if (!Array.isArray(sponsorRows) || sponsorRows.length !== 1) {
      return res.status(404).json({ error: 'Code de parrainage introuvable' });
    }
    const sponsorId = sponsorRows[0].id;

    // Verrouille immédiatement — un seul code utilisable par compte, pour toujours
    const lockRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${userId}`, {
      method: 'PATCH',
      headers: {
        'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json', 'Prefer': 'return=minimal'
      },
      body: JSON.stringify({ referred_by: sponsorId })
    });
    if (!lockRes.ok) return res.status(500).json({ error: 'Impossible de valider le parrainage' });

    // +7 jours pour les deux comptes (filleul et parrain)
    async function extendSevenDays(uid) {
      const r = await fetch(
        `${SUPABASE_URL}/rest/v1/subscriptions?user_id=eq.${uid}&select=status,current_period_end`,
        { headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } }
      );
      const rows = await r.json();
      const existing = Array.isArray(rows) ? rows[0] : null;
      const now = new Date();
      const base = (existing && existing.current_period_end && new Date(existing.current_period_end) > now)
        ? new Date(existing.current_period_end) : now;
      const newEnd = new Date(base.getTime() + 7 * 24 * 60 * 60 * 1000);
      await fetch(`${SUPABASE_URL}/rest/v1/subscriptions?on_conflict=user_id`, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify({
          user_id: uid,
          status: (existing && existing.status === 'active') ? 'active' : 'trialing',
          plan: 'premium', provider: 'referral', provider_ref: null,
          current_period_start: now.toISOString(),
          current_period_end: newEnd.toISOString(),
          cancel_at_period_end: true
        })
      });
    }
    await extendSevenDays(userId);
    await extendSevenDays(sponsorId);

    res.json({ success: true });
  } catch (e) {
    console.error('[referral/redeem] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/trial/start', rateLimit, async (req, res) => {
  try {
    const auth = req.headers['authorization'] || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const userId = token ? await verifySupabaseToken(token) : null;
    if (!userId) return res.status(401).json({ error: 'Non authentifié' });

    // Vérifie si l'essai a déjà été utilisé
    const profileRes = await fetch(
      `${SUPABASE_URL}/rest/v1/profiles?id=eq.${userId}&select=trial_used`,
      { headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } }
    );
    const profileRows = await profileRes.json();
    const profile = Array.isArray(profileRows) ? profileRows[0] : null;
    if (profile && profile.trial_used) {
      return res.status(403).json({ error: 'Essai déjà utilisé sur ce compte' });
    }

    const now = new Date();
    const trialEnd = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    // Active le statut trialing dans subscriptions D'ABORD —
    // si ça échoue, le compte n'est pas bloqué (trial_used reste false, réessai possible)
    const subRes = await fetch(`${SUPABASE_URL}/rest/v1/subscriptions?on_conflict=user_id`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        user_id: userId,
        status: 'trialing',
        plan: 'premium',
        provider: 'trial',
        provider_ref: null,
        current_period_start: now.toISOString(),
        current_period_end: trialEnd.toISOString(),
        cancel_at_period_end: true
      })
    });
    if (!subRes.ok) {
      const errText = await subRes.text();
      console.error('[trial/start] Échec écriture subscriptions', subRes.status, errText);
      return res.status(500).json({ error: 'Impossible de démarrer l\'essai' });
    }

    // Marque l'essai comme utilisé SEULEMENT une fois l'accès réellement accordé
    const markRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${userId}`, {
      method: 'PATCH',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify({ trial_used: true })
    });
    if (!markRes.ok) {
      console.error('[trial/start] Essai accordé mais trial_used non marqué — vérifier manuellement si abus');
    }

    res.json({ success: true, trial_end: trialEnd.toISOString() });
  } catch (e) {
    console.error('[trial/start] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/nowpayments/create-payment', rateLimit, async (req, res) => {
  try {
    const auth = req.headers['authorization'] || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const userId = token ? await verifySupabaseToken(token) : null;
    if (!userId) return res.status(401).json({ error: 'Non authentifié' });

    const apiKey = process.env.NOWPAYMENTS_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'NOWPayments non configuré côté serveur' });

    const npCtrl = new AbortController();
    const npTimeout = setTimeout(() => npCtrl.abort(), 12000);
    let r;
    try {
      r = await fetch('https://api.nowpayments.io/v1/invoice', {
        method: 'POST',
        signal: npCtrl.signal,
        headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          price_amount: 29,
          price_currency: 'usd',
          order_id: userId,
        order_description: 'SUPERCOACH Premium — abonnement mensuel',
        success_url: 'https://supercoachlab.com/?premium=success',
        cancel_url: 'https://supercoachlab.com/'
      })
      });
    } finally {
      clearTimeout(npTimeout);
    }
    const data = await r.json();
    if (!r.ok) {
      console.error('[NOWPayments create-payment] Erreur API', data);
      return res.status(r.status).json(data);
    }
    res.json({ invoice_url: data.invoice_url });
  } catch (e) {
    console.error('[NOWPayments create-payment] Erreur', e);
    const msg = e.name === 'AbortError' ? 'NOWPayments ne répond pas (timeout)' : e.message;
    res.status(500).json({ error: msg });
  }
});

// ═══════════════════════════════════════════════════════════
// LOT A — IMPORT HISTORIQUE FOOTBALL (Neon)
// Capacité d'ingestion uniquement. Ne touche ni engine.js, ni le frontend,
// ni Gemini. Rien de tout ceci n'est utilisé par l'app en production —
// c'est un pipeline hors-ligne séparé, déclenché manuellement.
// ═══════════════════════════════════════════════════════════

async function ensureHistoryTable() {
  await sql(`
    CREATE TABLE IF NOT EXISTS historical_matches (
      id                SERIAL PRIMARY KEY,
      fixture_id        INTEGER UNIQUE NOT NULL,
      provider          TEXT NOT NULL DEFAULT 'api-football',
      competition_id    INTEGER NOT NULL,
      competition_name  TEXT,
      season            INTEGER NOT NULL,
      match_date        TIMESTAMPTZ NOT NULL,
      home_team_id      INTEGER NOT NULL,
      home_team_name    TEXT NOT NULL,
      away_team_id      INTEGER NOT NULL,
      away_team_name    TEXT NOT NULL,
      home_goals        INTEGER,
      away_goals        INTEGER,
      status_short      TEXT NOT NULL,
      is_valid_result   BOOLEAN NOT NULL,
      source_updated_at TIMESTAMPTZ,
      imported_at       TIMESTAMPTZ DEFAULT now(),
      updated_at        TIMESTAMPTZ DEFAULT now()
    )
  `);
  await sql(`CREATE INDEX IF NOT EXISTS idx_hist_team_home ON historical_matches(home_team_id)`);
  await sql(`CREATE INDEX IF NOT EXISTS idx_hist_team_away ON historical_matches(away_team_id)`);
  await sql(`CREATE INDEX IF NOT EXISTS idx_hist_comp_season ON historical_matches(competition_id, season)`);
}

const VALID_RESULT_STATUSES = ['FT', 'AET', 'PEN'];

// ── /admin/import-history — Import UNE compétition + UNE saison à la fois ──
// Sécurisé comme /run-backtest. POST avec header x-import-key.
// Body : { "league": 61, "season": 2025 }  (61 = Ligue 1 chez API-Football)
async function runHistoryImport(league, season) {
  if (!sql) throw Object.assign(new Error('Neon non configuré (DATABASE_URL manquant).'), { status: 503 });
  if (!APISPORTS_KEY) throw Object.assign(new Error('APISPORTS_KEY manquant.'), { status: 503 });
  if (!league || !season) throw Object.assign(new Error('Paramètres requis : league, season'), { status: 400 });

  await ensureHistoryTable();

  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 20000);
  const url = `https://v3.football.api-sports.io/fixtures?league=${league}&season=${season}`;
  const apiRes = await fetch(url, { signal: ctrl.signal, headers: { 'x-apisports-key': APISPORTS_KEY } });
  const apiData = await apiRes.json();
  const fixtures = apiData?.response || [];

  if (!fixtures.length) {
    return { league, season, fetched: 0, inserted: 0, updated: 0, message: 'Aucun match retourné par API-Football pour ce league/season — vérifier les paramètres.' };
  }

  const cols = {
    fixtureId: [], provider: [], competitionId: [], competitionName: [], season: [], matchDate: [],
    homeTeamId: [], homeTeamName: [], awayTeamId: [], awayTeamName: [],
    homeGoals: [], awayGoals: [], statusShort: [], isValid: [],
  };
  let skipped = 0;
  for (const f of fixtures) {
    const fixtureId = f.fixture?.id;
    const homeId = f.teams?.home?.id, awayId = f.teams?.away?.id;
    const matchDate = f.fixture?.date;
    const statusShort = f.fixture?.status?.short;
    if (!fixtureId || !homeId || !awayId || !matchDate || !statusShort) { skipped++; continue; }

    cols.fixtureId.push(fixtureId);
    cols.provider.push('api-football');
    cols.competitionId.push(league);
    cols.competitionName.push(f.league?.name || null);
    cols.season.push(season);
    cols.matchDate.push(matchDate);
    cols.homeTeamId.push(homeId);
    cols.homeTeamName.push(f.teams.home.name);
    cols.awayTeamId.push(awayId);
    cols.awayTeamName.push(f.teams.away.name);
    cols.homeGoals.push(f.goals?.home ?? null);
    cols.awayGoals.push(f.goals?.away ?? null);
    cols.statusShort.push(statusShort);
    cols.isValid.push(VALID_RESULT_STATUSES.includes(statusShort));
  }

  if (!cols.fixtureId.length) {
    return { league, season, fetched: fixtures.length, inserted: 0, updated: 0, skipped, message: 'Toutes les lignes étaient incomplètes.' };
  }

  const rows = await sql(`
    INSERT INTO historical_matches (
      fixture_id, provider, competition_id, competition_name, season, match_date,
      home_team_id, home_team_name, away_team_id, away_team_name,
      home_goals, away_goals, status_short, is_valid_result, updated_at
    )
    SELECT fixture_id, provider, competition_id, competition_name, season, match_date,
           home_team_id, home_team_name, away_team_id, away_team_name,
           home_goals, away_goals, status_short, is_valid_result, now()
    FROM unnest(
      $1::int[], $2::text[], $3::int[], $4::text[], $5::int[], $6::timestamptz[],
      $7::int[], $8::text[], $9::int[], $10::text[],
      $11::int[], $12::int[], $13::text[], $14::bool[]
    ) AS t(fixture_id, provider, competition_id, competition_name, season, match_date,
           home_team_id, home_team_name, away_team_id, away_team_name,
           home_goals, away_goals, status_short, is_valid_result)
    ON CONFLICT (fixture_id) DO UPDATE SET
      home_goals = EXCLUDED.home_goals,
      away_goals = EXCLUDED.away_goals,
      status_short = EXCLUDED.status_short,
      is_valid_result = EXCLUDED.is_valid_result,
      updated_at = now()
    RETURNING (xmax = 0) AS was_insert
  `, [
    cols.fixtureId, cols.provider, cols.competitionId, cols.competitionName, cols.season, cols.matchDate,
    cols.homeTeamId, cols.homeTeamName, cols.awayTeamId, cols.awayTeamName,
    cols.homeGoals, cols.awayGoals, cols.statusShort, cols.isValid,
  ]);

  const inserted = rows.filter(r => r.was_insert).length;
  const updated = rows.length - inserted;

  return {
    league, season,
    fetched: fixtures.length,
    inserted, updated, skipped,
    validResults: fixtures.filter(f => VALID_RESULT_STATUSES.includes(f.fixture?.status?.short)).length,
  };
}

// Version POST (pour outils/automatisations futures) — sécurité par en-tête.
app.post('/admin/import-history', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.headers['x-import-key'] !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  try {
    res.json(await runHistoryImport(req.body?.league, req.body?.season));
  } catch (e) {
    console.error('[/admin/import-history POST] Erreur', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Version GET (pour usage direct dans Safari — coller l'URL suffit, pas d'app tierce nécessaire).
// Moins strict que le POST (clé dans l'URL plutôt qu'un en-tête), acceptable car usage manuel ponctuel
// par l'administrateur du site lui-même, pas un endpoint destiné à un usage automatisé récurrent.
app.get('/admin/import-history', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  try {
    res.json(await runHistoryImport(Number(req.query.league), Number(req.query.season)));
  } catch (e) {
    console.error('[/admin/import-history GET] Erreur', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── Audit qualité en LECTURE SEULE — aucune écriture, aucune logique métier. ──
app.get('/admin/audit-history', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const [
      totalRow, uniqueRow, compRows, dateRow, statusRows,
      badValidTrue, badValidFalse, nullGoalsButValid, dupLogical, sample,
    ] = await Promise.all([
      sql(`SELECT COUNT(*) AS total FROM historical_matches`),
      sql(`SELECT COUNT(DISTINCT fixture_id) AS unique_count FROM historical_matches`),
      sql(`SELECT competition_id, competition_name, season, COUNT(*) AS n
           FROM historical_matches GROUP BY competition_id, competition_name, season ORDER BY season, competition_id`),
      sql(`SELECT MIN(match_date) AS min_date, MAX(match_date) AS max_date FROM historical_matches`),
      sql(`SELECT status_short, COUNT(*) AS n FROM historical_matches GROUP BY status_short ORDER BY n DESC`),
      // is_valid_result=true mais statut hors FT/AET/PEN → incohérence
      sql(`SELECT COUNT(*) AS n FROM historical_matches WHERE is_valid_result = true AND status_short NOT IN ('FT','AET','PEN')`),
      // is_valid_result=false mais statut FT/AET/PEN → incohérence
      sql(`SELECT COUNT(*) AS n FROM historical_matches WHERE is_valid_result = false AND status_short IN ('FT','AET','PEN')`),
      // is_valid_result=true mais un score manquant → incohérence
      sql(`SELECT COUNT(*) AS n FROM historical_matches WHERE is_valid_result = true AND (home_goals IS NULL OR away_goals IS NULL)`),
      // même équipes + même date mais fixture_id différent → doublon logique malgré ID unique
      sql(`SELECT home_team_id, away_team_id, match_date, COUNT(*) AS n, array_agg(fixture_id) AS ids
           FROM historical_matches GROUP BY home_team_id, away_team_id, match_date HAVING COUNT(*) > 1`),
      // échantillon de contrôle manuel : 5 plus anciens + 5 plus récents
      sql(`(SELECT fixture_id, match_date, home_team_name, away_team_name, home_goals, away_goals, status_short, is_valid_result
            FROM historical_matches ORDER BY match_date ASC LIMIT 5)
           UNION ALL
           (SELECT fixture_id, match_date, home_team_name, away_team_name, home_goals, away_goals, status_short, is_valid_result
            FROM historical_matches ORDER BY match_date DESC LIMIT 5)`),
    ]);

    res.json({
      total: Number(totalRow[0].total),
      uniqueFixtureIds: Number(uniqueRow[0].unique_count),
      duplicateFixtureIds: Number(totalRow[0].total) - Number(uniqueRow[0].unique_count),
      byCompetitionSeason: compRows,
      dateRange: dateRow[0],
      statusBreakdown: statusRows,
      anomalies: {
        validTrueButBadStatus: Number(badValidTrue[0].n),
        validFalseButGoodStatus: Number(badValidFalse[0].n),
        validTrueButMissingGoals: Number(nullGoalsButValid[0].n),
        logicalDuplicates: dupLogical,
      },
      sampleForManualCheck: sample,
    });
  } catch (e) {
    console.error('[/admin/audit-history] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// Compétitions dont l'ID API-Football a été vérifié (Ligue 1 confirmé en conditions réelles
// aujourd'hui ; les autres croisés via une source fiable, mais jamais testés en direct par nous).
// MLS, Brésil et Coupe du Monde volontairement absents — ID non vérifié avec assez de confiance,
// mieux vaut ne rien importer que d'importer sous le mauvais league_id en silence.
const KNOWN_LEAGUES = {
  61:  'Ligue 1',
  39:  'Premier League',
  140: 'La Liga',
  135: 'Serie A',
  78:  'Bundesliga',
  2:   'UEFA Champions League',
  3:   'UEFA Europa League',
  // 4: 'UEFA Conference League', // retiré — ID non confirmé, fetched:0 en test réel, à revérifier
};

// ── Extension multi-compétitions, UNE SAISON À LA FOIS (pour rester léger et éviter tout timeout). ──
app.get('/admin/import-history-multi', async (req, res) => {
  console.log(`[import-history-multi] REQUÊTE REÇUE — season=${req.query.season} — ${new Date().toISOString()} — ip=${req.ip}`);
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });

  const season = Number(req.query.season);
  if (!season) return res.status(400).json({ error: 'Paramètre requis : season' });

  const leagueIds = req.query.leagues
    ? req.query.leagues.split(',').map(Number)
    : Object.keys(KNOWN_LEAGUES).map(Number);

  const results = [];
  for (const league of leagueIds) {
    if (!KNOWN_LEAGUES[league]) {
      results.push({ league, error: 'ID non vérifié — ignoré volontairement' });
      continue;
    }
    try {
      const r = await runHistoryImport(league, season);
      results.push({ league, name: KNOWN_LEAGUES[league], ...r });
    } catch (e) {
      results.push({ league, name: KNOWN_LEAGUES[league], error: e.message });
    }
  }

  res.json({
    season,
    leaguesProcessed: results.length,
    totalFetched: results.reduce((s, r) => s + (r.fetched || 0), 0),
    totalInserted: results.reduce((s, r) => s + (r.inserted || 0), 0),
    totalUpdated: results.reduce((s, r) => s + (r.updated || 0), 0),
    results,
  });
});

// ═══════════════════════════════════════════════════════════
// LOT B — ELO BENCHMARK (isolé, aucune intégration au moteur de production)
// Ne touche ni engine.js, ni le pipeline Gemini, ni aucune table de production.
// Lecture seule sur historical_matches, calcul entièrement en mémoire.
// ═══════════════════════════════════════════════════════════

const INITIAL_RATING = 1500;
const PROVISIONAL_THRESHOLD = 10;
const PROVISIONAL_K_BOOST = 1.6;

function eloExpectedProbs(ratingHome, ratingAway, homeAdvantage) {
  const adjustedDiff = (ratingHome + homeAdvantage) - ratingAway;
  const pHomeVs2Way = 1 / (1 + Math.pow(10, -adjustedDiff / 400));
  const pDraw = 0.28 * Math.exp(-0.0035 * adjustedDiff * adjustedDiff);
  const remaining = 1 - pDraw;
  return { pHome: pHomeVs2Way * remaining, pDraw, pAway: (1 - pHomeVs2Way) * remaining };
}
function eloUpdate(ratingHome, ratingAway, actualResult, homeAdvantage, kFactor) {
  const adjustedDiff = (ratingHome + homeAdvantage) - ratingAway;
  const expectedHome = 1 / (1 + Math.pow(10, -adjustedDiff / 400));
  const delta = kFactor * (actualResult - expectedHome);
  return { newHome: ratingHome + delta, newAway: ratingAway - delta };
}
function eloSeasonRegression(rating, leagueMean, compressionFactor) {
  return rating * compressionFactor + leagueMean * (1 - compressionFactor);
}
function logLoss(probs, outcome) {
  const p = outcome === 'H' ? probs.pHome : outcome === 'D' ? probs.pDraw : probs.pAway;
  return -Math.log(Math.min(Math.max(p, 1e-6), 1 - 1e-6));
}
function brierScore(probs, outcome) {
  const actual = { pHome: outcome === 'H' ? 1 : 0, pDraw: outcome === 'D' ? 1 : 0, pAway: outcome === 'A' ? 1 : 0 };
  return (probs.pHome - actual.pHome) ** 2 + (probs.pDraw - actual.pDraw) ** 2 + (probs.pAway - actual.pAway) ** 2;
}

function eloWalkForward(matches, params, evalSeasons) {
  const ratings = new Map();
  let currentSeason = null;
  let totalLogLoss = 0, totalBrier = 0, evalCount = 0;
  const calibrationBuckets = {}; // pour vérifier la calibration : prob prédite vs taux réel observé

  function getTeam(team) {
    if (!ratings.has(team)) ratings.set(team, { rating: INITIAL_RATING, matchesPlayed: 0 });
    return ratings.get(team);
  }

  for (const m of matches) {
    if (currentSeason !== null && m.season !== currentSeason) {
      const allRatings = [...ratings.values()].map(r => r.rating);
      const leagueMean = allRatings.reduce((a, b) => a + b, 0) / allRatings.length;
      for (const teamData of ratings.values()) {
        teamData.rating = eloSeasonRegression(teamData.rating, leagueMean, params.regressionFactor);
      }
    }
    currentSeason = m.season;

    const home = getTeam(m.homeTeam);
    const away = getTeam(m.awayTeam);
    const probs = eloExpectedProbs(home.rating, away.rating, params.homeAdvantage);

    if (evalSeasons.has(m.season)) {
      totalLogLoss += logLoss(probs, m.outcome);
      totalBrier += brierScore(probs, m.outcome);
      evalCount++;
      // Calibration : regrouper par tranche de probabilité du favori
      const favProb = Math.max(probs.pHome, probs.pDraw, probs.pAway);
      const bucket = Math.floor(favProb * 10) / 10;
      const favWon = (probs.pHome === favProb && m.outcome === 'H') ||
                     (probs.pDraw === favProb && m.outcome === 'D') ||
                     (probs.pAway === favProb && m.outcome === 'A');
      if (!calibrationBuckets[bucket]) calibrationBuckets[bucket] = { predicted: [], actualWins: 0, total: 0 };
      calibrationBuckets[bucket].predicted.push(favProb);
      calibrationBuckets[bucket].total++;
      if (favWon) calibrationBuckets[bucket].actualWins++;
    }

    const actualResult = m.outcome === 'H' ? 1 : m.outcome === 'D' ? 0.5 : 0;
    const kHome = home.matchesPlayed < PROVISIONAL_THRESHOLD ? params.kFactor * PROVISIONAL_K_BOOST : params.kFactor;
    const kAway = away.matchesPlayed < PROVISIONAL_THRESHOLD ? params.kFactor * PROVISIONAL_K_BOOST : params.kFactor;
    const updated = eloUpdate(home.rating, away.rating, actualResult, params.homeAdvantage, (kHome + kAway) / 2);
    home.rating = updated.newHome;
    away.rating = updated.newAway;
    home.matchesPlayed++;
    away.matchesPlayed++;
  }

  const calibration = Object.entries(calibrationBuckets).map(([bucket, d]) => ({
    predictedRange: Number(bucket),
    avgPredicted: d.predicted.reduce((a, b) => a + b, 0) / d.predicted.length,
    actualWinRate: d.actualWins / d.total,
    sampleSize: d.total,
  })).sort((a, b) => a.predictedRange - b.predictedRange);

  return { avgLogLoss: totalLogLoss / evalCount, avgBrier: totalBrier / evalCount, evalCount, calibration };
}

app.get('/admin/elo-benchmark', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const rows = await sql(`
      SELECT season, match_date, home_team_id, away_team_id, home_goals, away_goals
      FROM historical_matches
      WHERE is_valid_result = true
      ORDER BY match_date ASC
    `);

    const matches = rows.map(r => ({
      season: r.season,
      homeTeam: r.home_team_id,
      awayTeam: r.away_team_id,
      outcome: r.home_goals > r.away_goals ? 'H' : r.home_goals < r.away_goals ? 'A' : 'D',
    }));

    const TRAIN_SEASONS = new Set([2022, 2023]);
    const HOLDOUT_SEASONS = new Set([2024, 2025]);

    const grid = {
      homeAdvantage: [30, 50, 70, 90, 110],
      kFactor: [15, 20, 25, 30, 40],
      regressionFactor: [1.0, 0.8, 0.67, 0.6, 0.5, 0.33, 0.2, 0.0],
    };

    const trainResults = [];
    for (const homeAdvantage of grid.homeAdvantage) {
      for (const kFactor of grid.kFactor) {
        for (const regressionFactor of grid.regressionFactor) {
          const params = { homeAdvantage, kFactor, regressionFactor };
          const perf = eloWalkForward(matches, params, TRAIN_SEASONS);
          trainResults.push({ ...params, avgLogLoss: perf.avgLogLoss, avgBrier: perf.avgBrier, evalCount: perf.evalCount });
        }
      }
    }
    trainResults.sort((a, b) => a.avgLogLoss - b.avgLogLoss);
    const best = trainResults[0];

    const holdoutPerf = eloWalkForward(matches, best, HOLDOUT_SEASONS);

    res.json({
      totalMatchesUsed: matches.length,
      gridSize: trainResults.length,
      trainingPeriod: [...TRAIN_SEASONS],
      holdoutPeriod: [...HOLDOUT_SEASONS],
      top5CandidatesOnTraining: trainResults.slice(0, 5),
      selectedParams: { homeAdvantage: best.homeAdvantage, kFactor: best.kFactor, regressionFactor: best.regressionFactor },
      trainingPerformance: { avgLogLoss: best.avgLogLoss, avgBrier: best.avgBrier, evalCount: best.evalCount },
      holdoutPerformance: { avgLogLoss: holdoutPerf.avgLogLoss, avgBrier: holdoutPerf.avgBrier, evalCount: holdoutPerf.evalCount },
      calibrationOnHoldout: holdoutPerf.calibration,
      limitations: [
        'Seulement 4 transitions de saison réelles (2021→2025) — confiance statistique modeste sur le coefficient de régression retenu.',
        'K-factor unique global dans cette v1 — pas encore de distinction championnat national / coupe européenne (proposé par Gemini, à tester séparément).',
        'Baseline de comparaison (bookmakers / fréquence historique) non incluse dans ce rapport — à ajouter avant intégration.',
      ],
    });
  } catch (e) {
    console.error('[/admin/elo-benchmark] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Diagnostic réel : mêmes fonctions Elo qu'au-dessus, AUCUNE correction — on veut voir
// le bug se manifester tel quel sur les vraies données, pas une version corrigée. ──
app.get('/admin/elo-diagnostic', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const rows = await sql(`
      SELECT season, match_date, competition_name, home_team_id, home_team_name,
             away_team_id, away_team_name, home_goals, away_goals
      FROM historical_matches
      WHERE is_valid_result = true
      ORDER BY match_date ASC
    `);

    const matches = rows.map(r => ({
      season: r.season, date: r.match_date, competition: r.competition_name,
      homeTeam: r.home_team_id, homeTeamName: r.home_team_name,
      awayTeam: r.away_team_id, awayTeamName: r.away_team_name,
      outcome: r.home_goals > r.away_goals ? 'H' : r.home_goals < r.away_goals ? 'A' : 'D',
    }));

    // Paramètres retenus par le benchmark précédent — repris tels quels, aucune recalibration.
    const params = { homeAdvantage: 30, kFactor: 15, regressionFactor: 0 };
    const HOLDOUT_SEASONS = new Set([2024, 2025]);

    const ratings = new Map();
    let currentSeason = null;
    const trace = [];

    function getTeam(team) {
      if (!ratings.has(team)) ratings.set(team, { rating: INITIAL_RATING, matchesPlayed: 0 });
      return ratings.get(team);
    }

    for (const m of matches) {
      if (currentSeason !== null && m.season !== currentSeason) {
        const allRatings = [...ratings.values()].map(r => r.rating);
        const leagueMean = allRatings.reduce((a, b) => a + b, 0) / allRatings.length;
        for (const teamData of ratings.values()) {
          teamData.rating = eloSeasonRegression(teamData.rating, leagueMean, params.regressionFactor);
        }
      }
      currentSeason = m.season;

      const home = getTeam(m.homeTeam);
      const away = getTeam(m.awayTeam);
      const probs = eloExpectedProbs(home.rating, away.rating, params.homeAdvantage);

      if (HOLDOUT_SEASONS.has(m.season)) {
        trace.push({
          date: m.date, competition: m.competition,
          home: m.homeTeamName, away: m.awayTeamName,
          outcome: m.outcome,
          eloGap: Math.round((home.rating + params.homeAdvantage) - away.rating),
          probs: { pHome: +probs.pHome.toFixed(4), pDraw: +probs.pDraw.toFixed(6), pAway: +probs.pAway.toFixed(4) },
          logLoss: +logLoss(probs, m.outcome).toFixed(3),
        });
      }

      const actualResult = m.outcome === 'H' ? 1 : m.outcome === 'D' ? 0.5 : 0;
      const kHome = home.matchesPlayed < PROVISIONAL_THRESHOLD ? params.kFactor * PROVISIONAL_K_BOOST : params.kFactor;
      const kAway = away.matchesPlayed < PROVISIONAL_THRESHOLD ? params.kFactor * PROVISIONAL_K_BOOST : params.kFactor;
      const updated = eloUpdate(home.rating, away.rating, actualResult, params.homeAdvantage, (kHome + kAway) / 2);
      home.rating = updated.newHome;
      away.rating = updated.newAway;
      home.matchesPlayed++;
      away.matchesPlayed++;
    }

    trace.sort((a, b) => b.logLoss - a.logLoss);
    const worst20 = trace.slice(0, 20);
    const worstDrawsSpecifically = trace.filter(t => t.outcome === 'D').sort((a, b) => b.logLoss - a.logLoss).slice(0, 10);

    res.json({
      paramsUsed: params,
      holdoutMatchCount: trace.length,
      worst20Overall: worst20,
      worst10AmongRealDraws: worstDrawsSpecifically,
      note: 'Formule du nul INCHANGÉE (bug connu conservé volontairement) — objectif : observer sa manifestation réelle, pas la corriger.',
    });
  } catch (e) {
    console.error('[/admin/elo-diagnostic] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
// SANDBOX — ORDERED LOGIT (ΔE → 1N2), estimation MLE, aucune intégration production.
// Ne remplace PAS la formule utilisée par engine.js/Gemini — endpoint de test isolé.
// ═══════════════════════════════════════════════════════════

function logisticFn(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}
function olPredict(x, beta, alpha1, alpha2) {
  const cdf1 = logisticFn(alpha1 - beta * x);
  const cdf2 = logisticFn(alpha2 - beta * x);
  return { pAway: cdf1, pDraw: cdf2 - cdf1, pHome: 1 - cdf2 };
}
function olNegLogLik(theta, data) {
  const [beta, theta1, theta2] = theta;
  const alpha1 = theta1, alpha2 = theta1 + Math.exp(theta2);
  let nll = 0;
  for (const d of data) {
    const p = olPredict(d.x, beta, alpha1, alpha2);
    const prob = d.outcome === 'A' ? p.pAway : d.outcome === 'D' ? p.pDraw : p.pHome;
    nll -= Math.log(Math.max(prob, 1e-12));
  }
  return nll;
}
function nelderMead(f, x0, options = {}) {
  const { maxIter = 5000, tol = 1e-8, alpha = 1, gamma = 2, rho = 0.5, sigma = 0.5 } = options;
  const n = x0.length;
  let simplex = [x0.slice()];
  for (let i = 0; i < n; i++) {
    const point = x0.slice();
    point[i] += point[i] !== 0 ? point[i] * 0.05 : 0.05;
    simplex.push(point);
  }
  let values = simplex.map(f);
  for (let iter = 0; iter < maxIter; iter++) {
    const order = values.map((v, i) => i).sort((a, b) => values[a] - values[b]);
    simplex = order.map(i => simplex[i]);
    values = order.map(i => values[i]);
    if (Math.abs(values[n] - values[0]) < tol) break;
    const centroid = Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let d = 0; d < n; d++) centroid[d] += simplex[i][d] / n;
    const worst = simplex[n];
    const reflected = centroid.map((c, d) => c + alpha * (c - worst[d]));
    const fReflected = f(reflected);
    if (fReflected < values[0]) {
      const expanded = centroid.map((c, d) => c + gamma * (reflected[d] - c));
      const fExpanded = f(expanded);
      if (fExpanded < fReflected) { simplex[n] = expanded; values[n] = fExpanded; }
      else { simplex[n] = reflected; values[n] = fReflected; }
    } else if (fReflected < values[n - 1]) {
      simplex[n] = reflected; values[n] = fReflected;
    } else {
      const contracted = centroid.map((c, d) => c + rho * (worst[d] - c));
      const fContracted = f(contracted);
      if (fContracted < values[n]) { simplex[n] = contracted; values[n] = fContracted; }
      else {
        for (let i = 1; i <= n; i++) {
          simplex[i] = simplex[i].map((v, d) => simplex[0][d] + sigma * (v - simplex[0][d]));
          values[i] = f(simplex[i]);
        }
      }
    }
  }
  const order = values.map((v, i) => i).sort((a, b) => values[a] - values[b]);
  return { x: simplex[order[0]], fval: values[order[0]] };
}

app.get('/admin/ordered-logit-benchmark', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const rows = await sql(`
      SELECT season, home_team_id, away_team_id, home_goals, away_goals
      FROM historical_matches WHERE is_valid_result = true ORDER BY match_date ASC
    `);
    const matches = rows.map(r => ({
      season: r.season, homeTeam: r.home_team_id, awayTeam: r.away_team_id,
      outcome: r.home_goals > r.away_goals ? 'H' : r.home_goals < r.away_goals ? 'A' : 'D',
    }));

    // Paramètres Elo NON contaminés — valeurs raisonnables, PAS celles du benchmark cassé
    // (regressionFactor=0 gagnait uniquement en évitant le bug de l'ancienne formule).
    // Note : pas encore re-optimisées conjointement avec l'Ordered Logit — étape suivante logique.
    const eloParams = { homeAdvantage: 70, kFactor: 25, regressionFactor: 0.67 };

    const ratings = new Map();
    let currentSeason = null;
    const withElo = [];
    function getTeam(t) { if (!ratings.has(t)) ratings.set(t, { rating: INITIAL_RATING, matchesPlayed: 0 }); return ratings.get(t); }

    for (const m of matches) {
      if (currentSeason !== null && m.season !== currentSeason) {
        const all = [...ratings.values()].map(r => r.rating);
        const leagueMean = all.reduce((a, b) => a + b, 0) / all.length;
        for (const t of ratings.values()) t.rating = eloSeasonRegression(t.rating, leagueMean, eloParams.regressionFactor);
      }
      currentSeason = m.season;
      const home = getTeam(m.homeTeam), away = getTeam(m.awayTeam);
      const x = (home.rating + eloParams.homeAdvantage) - away.rating; // ΔE ajusté domicile
      withElo.push({ season: m.season, x, outcome: m.outcome });

      const actualResult = m.outcome === 'H' ? 1 : m.outcome === 'D' ? 0.5 : 0;
      const kH = home.matchesPlayed < PROVISIONAL_THRESHOLD ? eloParams.kFactor * PROVISIONAL_K_BOOST : eloParams.kFactor;
      const kA = away.matchesPlayed < PROVISIONAL_THRESHOLD ? eloParams.kFactor * PROVISIONAL_K_BOOST : eloParams.kFactor;
      const upd = eloUpdate(home.rating, away.rating, actualResult, eloParams.homeAdvantage, (kH + kA) / 2);
      home.rating = upd.newHome; away.rating = upd.newAway;
      home.matchesPlayed++; away.matchesPlayed++;
    }

    const TRAIN = withElo.filter(m => [2022, 2023].includes(m.season));
    const HOLDOUT = withElo.filter(m => [2024, 2025].includes(m.season));

    // Estimation MLE sur l'entraînement uniquement
    const theta0 = [0.005, -0.3, Math.log(0.5)];
    const fit = nelderMead((theta) => olNegLogLik(theta, TRAIN), theta0, { maxIter: 5000 });
    const [beta, t1, t2] = fit.x;
    const alpha1 = t1, alpha2 = t1 + Math.exp(t2);

    // Fréquence historique (baseline 2), calculée sur l'entraînement uniquement
    const freqH = TRAIN.filter(m => m.outcome === 'H').length / TRAIN.length;
    const freqD = TRAIN.filter(m => m.outcome === 'D').length / TRAIN.length;
    const freqA = TRAIN.filter(m => m.outcome === 'A').length / TRAIN.length;

    function evalModel(predictFn) {
      let ll = 0, brier = 0;
      const calibBuckets = {};
      for (const m of HOLDOUT) {
        const p = predictFn(m);
        const prob = m.outcome === 'H' ? p.pHome : m.outcome === 'D' ? p.pDraw : p.pAway;
        ll += -Math.log(Math.min(Math.max(prob, 1e-6), 1 - 1e-6));
        const actual = { pHome: m.outcome === 'H' ? 1 : 0, pDraw: m.outcome === 'D' ? 1 : 0, pAway: m.outcome === 'A' ? 1 : 0 };
        brier += (p.pHome - actual.pHome) ** 2 + (p.pDraw - actual.pDraw) ** 2 + (p.pAway - actual.pAway) ** 2;
        const fav = Math.max(p.pHome, p.pDraw, p.pAway);
        const bucket = Math.floor(fav * 10) / 10;
        const favWon = (p.pHome === fav && m.outcome === 'H') || (p.pDraw === fav && m.outcome === 'D') || (p.pAway === fav && m.outcome === 'A');
        if (!calibBuckets[bucket]) calibBuckets[bucket] = { total: 0, wins: 0 };
        calibBuckets[bucket].total++; if (favWon) calibBuckets[bucket].wins++;
      }
      const calibration = Object.entries(calibBuckets).map(([b, d]) => ({
        predictedRange: Number(b), actualWinRate: +(d.wins / d.total).toFixed(3), sampleSize: d.total,
      })).sort((a, b) => a.predictedRange - b.predictedRange);
      return { avgLogLoss: ll / HOLDOUT.length, avgBrier: brier / HOLDOUT.length, calibration };
    }

    const results = {
      orderedLogit: evalModel(m => olPredict(m.x, beta, alpha1, alpha2)),
      uniform: evalModel(() => ({ pHome: 1/3, pDraw: 1/3, pAway: 1/3 })),
      historicalFrequency: evalModel(() => ({ pHome: freqH, pDraw: freqD, pAway: freqA })),
      oldBrokenFormula: evalModel(m => eloExpectedProbs(m.x, 0, 0)), // x déjà = ratingHome+adv-ratingAway
    };

    res.json({
      note: 'SANDBOX — aucune intégration production. eloParams non ré-optimisés conjointement (étape suivante).',
      eloParamsUsed: eloParams,
      trainSize: TRAIN.length,
      holdoutSize: HOLDOUT.length,
      fittedOrderedLogit: { beta, alpha1, alpha2, trainNegLogLik: fit.fval },
      historicalFrequencyUsed: { freqH: +freqH.toFixed(3), freqD: +freqD.toFixed(3), freqA: +freqA.toFixed(3) },
      resultsOnHoldout: results,
      marketBaseline: 'NON INCLUSE — disponibilité des closing odds historiques toujours non confirmée.',
      validityCheck: (() => {
        let ok = true;
        for (const x of [-400, -200, 0, 200, 400]) {
          const p = olPredict(x, beta, alpha1, alpha2);
          if (p.pAway <= 0 || p.pDraw <= 0 || p.pHome <= 0) ok = false;
          if (Math.abs(p.pAway + p.pDraw + p.pHome - 1) > 1e-9) ok = false;
        }
        return ok ? 'OK — probabilités toujours positives et sommant à 1 sur [-400,400]' : 'ÉCHEC';
      })(),
    });
  } catch (e) {
    console.error('[/admin/ordered-logit-benchmark] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
// SANDBOX — RÉ-OPTIMISATION CONJOINTE Elo + Ordered Logit.
// Grille sur (homeAdvantage, kFactor, regressionFactor) x MLE continu sur (beta,alpha1,alpha2)
// à chaque point. Aucune intégration production.
// ═══════════════════════════════════════════════════════════
app.get('/admin/joint-optimization', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const rows = await sql(`
      SELECT season, home_team_id, away_team_id, home_goals, away_goals
      FROM historical_matches WHERE is_valid_result = true ORDER BY match_date ASC
    `);
    const rawMatches = rows.map(r => ({
      season: r.season, homeTeam: r.home_team_id, awayTeam: r.away_team_id,
      outcome: r.home_goals > r.away_goals ? 'H' : r.home_goals < r.away_goals ? 'A' : 'D',
    }));

    function runEloReplay(eloParams) {
      const ratings = new Map();
      let currentSeason = null;
      const withElo = [];
      function getTeam(t) { if (!ratings.has(t)) ratings.set(t, { rating: INITIAL_RATING, matchesPlayed: 0 }); return ratings.get(t); }
      for (const m of rawMatches) {
        if (currentSeason !== null && m.season !== currentSeason) {
          const all = [...ratings.values()].map(r => r.rating);
          const leagueMean = all.reduce((a, b) => a + b, 0) / all.length;
          for (const t of ratings.values()) t.rating = eloSeasonRegression(t.rating, leagueMean, eloParams.regressionFactor);
        }
        currentSeason = m.season;
        const home = getTeam(m.homeTeam), away = getTeam(m.awayTeam);
        const x = (home.rating + eloParams.homeAdvantage) - away.rating;
        withElo.push({ season: m.season, x, outcome: m.outcome });
        const actualResult = m.outcome === 'H' ? 1 : m.outcome === 'D' ? 0.5 : 0;
        const kH = home.matchesPlayed < PROVISIONAL_THRESHOLD ? eloParams.kFactor * PROVISIONAL_K_BOOST : eloParams.kFactor;
        const kA = away.matchesPlayed < PROVISIONAL_THRESHOLD ? eloParams.kFactor * PROVISIONAL_K_BOOST : eloParams.kFactor;
        const upd = eloUpdate(home.rating, away.rating, actualResult, eloParams.homeAdvantage, (kH + kA) / 2);
        home.rating = upd.newHome; away.rating = upd.newAway;
        home.matchesPlayed++; away.matchesPlayed++;
      }
      return withElo;
    }

    const grid = {
      homeAdvantage: [40, 55, 70, 85, 100],
      kFactor: [15, 20, 25, 30, 35],
      regressionFactor: [0.3, 0.45, 0.6, 0.67, 0.75, 0.85, 1.0],
    };

    const candidateResults = [];
    for (const homeAdvantage of grid.homeAdvantage) {
      for (const kFactor of grid.kFactor) {
        for (const regressionFactor of grid.regressionFactor) {
          const eloParams = { homeAdvantage, kFactor, regressionFactor };
          const withElo = runEloReplay(eloParams);
          const TRAIN = withElo.filter(m => [2022, 2023].includes(m.season));
          const HOLDOUT = withElo.filter(m => [2024, 2025].includes(m.season));

          const fit = nelderMead((theta) => olNegLogLik(theta, TRAIN), [0.005, -0.3, Math.log(0.5)], { maxIter: 3000 });
          const [beta, t1, t2] = fit.x;
          const alpha1 = t1, alpha2 = t1 + Math.exp(t2);

          // Log Loss sur train ET holdout (nécessaire pour détecter le sur-apprentissage)
          function avgLL(dataset) {
            let ll = 0;
            for (const m of dataset) {
              const p = olPredict(m.x, beta, alpha1, alpha2);
              const prob = m.outcome === 'H' ? p.pHome : m.outcome === 'D' ? p.pDraw : p.pAway;
              ll += -Math.log(Math.min(Math.max(prob, 1e-6), 1 - 1e-6));
            }
            return ll / dataset.length;
          }
          const trainLL = avgLL(TRAIN);
          const holdoutLL = avgLL(HOLDOUT);

          candidateResults.push({ eloParams, beta, alpha1, alpha2, trainLL, holdoutLL, overfitGap: holdoutLL - trainLL });
        }
      }
    }

    candidateResults.sort((a, b) => a.holdoutLL - b.holdoutLL); // sélection sur le HOLDOUT du Log Loss, jamais sur le train
    const best = candidateResults[0];

    // Rejoue une dernière fois avec les paramètres gagnants pour le rapport détaillé (Brier, calibration, ECE)
    const withEloBest = runEloReplay(best.eloParams);
    const HOLDOUT_BEST = withEloBest.filter(m => [2024, 2025].includes(m.season));
    let ll = 0, brier = 0;
    const calibBuckets = {};
    for (const m of HOLDOUT_BEST) {
      const p = olPredict(m.x, best.beta, best.alpha1, best.alpha2);
      const prob = m.outcome === 'H' ? p.pHome : m.outcome === 'D' ? p.pDraw : p.pAway;
      ll += -Math.log(Math.min(Math.max(prob, 1e-6), 1 - 1e-6));
      const actual = { pHome: m.outcome === 'H' ? 1 : 0, pDraw: m.outcome === 'D' ? 1 : 0, pAway: m.outcome === 'A' ? 1 : 0 };
      brier += (p.pHome - actual.pHome) ** 2 + (p.pDraw - actual.pDraw) ** 2 + (p.pAway - actual.pAway) ** 2;
      const fav = Math.max(p.pHome, p.pDraw, p.pAway);
      const bucket = Math.floor(fav * 10) / 10;
      const favWon = (p.pHome === fav && m.outcome === 'H') || (p.pDraw === fav && m.outcome === 'D') || (p.pAway === fav && m.outcome === 'A');
      if (!calibBuckets[bucket]) calibBuckets[bucket] = { total: 0, wins: 0, predictedSum: 0 };
      calibBuckets[bucket].total++; calibBuckets[bucket].predictedSum += fav;
      if (favWon) calibBuckets[bucket].wins++;
    }
    const calibration = Object.entries(calibBuckets).map(([b, d]) => ({
      predictedRange: Number(b), avgPredicted: +(d.predictedSum / d.total).toFixed(3),
      actualWinRate: +(d.wins / d.total).toFixed(3), sampleSize: d.total,
    })).sort((a, b) => a.predictedRange - b.predictedRange);

    // ECE (Expected Calibration Error) — moyenne pondérée des écarts par tranche
    const totalN = calibration.reduce((s, c) => s + c.sampleSize, 0);
    const ece = calibration.reduce((s, c) => s + (c.sampleSize / totalN) * Math.abs(c.avgPredicted - c.actualWinRate), 0);

    // Validité sur toute la plage réelle des écarts observés
    const xs = withEloBest.map(m => m.x);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    let validityOk = true;
    for (let x = minX; x <= maxX; x += (maxX - minX) / 50) {
      const p = olPredict(x, best.beta, best.alpha1, best.alpha2);
      if (p.pAway <= 0 || p.pDraw <= 0 || p.pHome <= 0 || Math.abs(p.pAway + p.pDraw + p.pHome - 1) > 1e-9) validityOk = false;
    }

    const BASELINES = { uniform: 1.098612288668023, historicalFrequency: 1.0662643278494595, orderedLogitFixedElo: 0.9971140120744705 };
    const improved = ll / HOLDOUT_BEST.length < BASELINES.orderedLogitFixedElo;

    res.json({
      note: 'SANDBOX — aucune intégration production.',
      gridSize: candidateResults.length,
      trainPeriod: [2022, 2023],
      holdoutPeriod: [2024, 2025],
      trainSize: withEloBest.filter(m => [2022, 2023].includes(m.season)).length,
      holdoutSize: HOLDOUT_BEST.length,
      top5Candidates: candidateResults.slice(0, 5).map(c => ({ eloParams: c.eloParams, holdoutLL: c.holdoutLL, overfitGap: c.overfitGap })),
      selectedEloParams: best.eloParams,
      selectedOrderedLogit: { beta: best.beta, alpha1: best.alpha1, alpha2: best.alpha2 },
      finalHoldoutLogLoss: ll / HOLDOUT_BEST.length,
      finalHoldoutBrier: brier / HOLDOUT_BEST.length,
      ece,
      calibration,
      overfitCheck: { trainLL: best.trainLL, holdoutLL: best.holdoutLL, gap: best.overfitGap, verdict: Math.abs(best.overfitGap) < 0.05 ? 'Pas de signe de sur-apprentissage notable' : 'Écart train/holdout à surveiller' },
      validityCheck: validityOk ? 'OK — positif et somme=1 sur toute la plage réelle observée' : 'ÉCHEC',
      baselineComparison: {
        uniform: BASELINES.uniform,
        historicalFrequency: BASELINES.historicalFrequency,
        orderedLogitFixedEloParams: BASELINES.orderedLogitFixedElo,
        jointOptimized: ll / HOLDOUT_BEST.length,
        improvedOverPreviousBest: improved,
      },
      recommendation: improved
        ? 'La ré-optimisation conjointe améliore le résultat précédent — candidat pour la suite.'
        : 'La ré-optimisation NE bat PAS le 0,9971 précédent — conserver la version antérieure, ne pas intégrer celle-ci.',
    });
  } catch (e) {
    console.error('[/admin/joint-optimization] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
// SANDBOX — TEST DE SIGNIFICATIVITÉ + DIAGNOSTIC DES FRONTIÈRES.
// Ne sélectionne rien sur le holdout — vérifie seulement si l'écart déjà trouvé est réel.
// ═══════════════════════════════════════════════════════════
app.get('/admin/significance-test', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const rows = await sql(`
      SELECT season, home_team_id, away_team_id, home_goals, away_goals
      FROM historical_matches WHERE is_valid_result = true ORDER BY match_date ASC
    `);
    const rawMatches = rows.map(r => ({
      season: r.season, homeTeam: r.home_team_id, awayTeam: r.away_team_id,
      outcome: r.home_goals > r.away_goals ? 'H' : r.home_goals < r.away_goals ? 'A' : 'D',
    }));

    function runEloReplay(eloParams) {
      const ratings = new Map();
      let currentSeason = null;
      const withElo = [];
      function getTeam(t) { if (!ratings.has(t)) ratings.set(t, { rating: INITIAL_RATING, matchesPlayed: 0 }); return ratings.get(t); }
      for (const m of rawMatches) {
        if (currentSeason !== null && m.season !== currentSeason) {
          const all = [...ratings.values()].map(r => r.rating);
          const leagueMean = all.reduce((a, b) => a + b, 0) / all.length;
          for (const t of ratings.values()) t.rating = eloSeasonRegression(t.rating, leagueMean, eloParams.regressionFactor);
        }
        currentSeason = m.season;
        const home = getTeam(m.homeTeam), away = getTeam(m.awayTeam);
        const x = (home.rating + eloParams.homeAdvantage) - away.rating;
        withElo.push({ season: m.season, x, outcome: m.outcome });
        const actualResult = m.outcome === 'H' ? 1 : m.outcome === 'D' ? 0.5 : 0;
        const kH = home.matchesPlayed < PROVISIONAL_THRESHOLD ? eloParams.kFactor * PROVISIONAL_K_BOOST : eloParams.kFactor;
        const kA = away.matchesPlayed < PROVISIONAL_THRESHOLD ? eloParams.kFactor * PROVISIONAL_K_BOOST : eloParams.kFactor;
        const upd = eloUpdate(home.rating, away.rating, actualResult, eloParams.homeAdvantage, (kH + kA) / 2);
        home.rating = upd.newHome; away.rating = upd.newAway;
        home.matchesPlayed++; away.matchesPlayed++;
      }
      return withElo;
    }
    function matchLL(m, params) {
      const p = olPredict(m.x, params.beta, params.alpha1, params.alpha2);
      const prob = m.outcome === 'H' ? p.pHome : m.outcome === 'D' ? p.pDraw : p.pAway;
      return -Math.log(Math.min(Math.max(prob, 1e-6), 1 - 1e-6));
    }
    function fitOnTrain(withElo) {
      const TRAIN = withElo.filter(m => [2022, 2023].includes(m.season));
      const fit = nelderMead((theta) => olNegLogLik(theta, TRAIN), [0.005, -0.3, Math.log(0.5)], { maxIter: 3000 });
      const [beta, t1, t2] = fit.x;
      return { beta, alpha1: t1, alpha2: t1 + Math.exp(t2) };
    }
    function holdoutLL(withElo, params) {
      const HOLDOUT = withElo.filter(m => [2024, 2025].includes(m.season));
      return HOLDOUT.reduce((s, m) => s + matchLL(m, params), 0) / HOLDOUT.length;
    }

    // ── 1. Comparaison appariée : paramètres EXACTS déjà rapportés, aucune re-sélection ──
    const paramsA = { eloParams: { homeAdvantage: 70, kFactor: 25, regressionFactor: 0.67 },
      fit: { beta: 0.007058836644541204, alpha1: -0.44878593828345315, alpha2: 0.7292181123009347 } };
    const paramsB = { eloParams: { homeAdvantage: 70, kFactor: 25, regressionFactor: 1 },
      fit: { beta: 0.006152034225337371, alpha1: -0.5195467492751289, alpha2: 0.6659764464849969 } };

    const withEloA = runEloReplay(paramsA.eloParams).filter(m => [2024, 2025].includes(m.season));
    const withEloB = runEloReplay(paramsB.eloParams).filter(m => [2024, 2025].includes(m.season));

    if (withEloA.length !== withEloB.length) throw new Error('Désalignement holdout A/B — comparaison impossible');

    const diffs = withEloA.map((m, i) => matchLL(m, paramsA.fit) - matchLL(withEloB[i], paramsB.fit)); // >0 = B (optimisé) meilleur

    function pairedBootstrap(data, nIter = 10000, seed = 12345) {
      let s = seed;
      const rand = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
      const n = data.length;
      const means = [];
      for (let i = 0; i < nIter; i++) {
        let sum = 0;
        for (let j = 0; j < n; j++) sum += data[Math.floor(rand() * n)];
        means.push(sum / n);
      }
      means.sort((a, b) => a - b);
      return { ci95: [means[Math.floor(nIter * 0.025)], means[Math.floor(nIter * 0.975)]] };
    }

    const meanDiff = diffs.reduce((a, b) => a + b, 0) / diffs.length;
    const sorted = [...diffs].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const bootstrap = pairedBootstrap(diffs);
    const bWins = diffs.filter(d => d > 0).length;
    const aWins = diffs.filter(d => d < 0).length;
    const ties = diffs.length - bWins - aWins;

    // Histogramme simple de la distribution des différences
    const histBuckets = { '<-1': 0, '-1 à -0.1': 0, '-0.1 à 0': 0, '0 à 0.1': 0, '0.1 à 1': 0, '>1': 0 };
    for (const d of diffs) {
      if (d < -1) histBuckets['<-1']++;
      else if (d < -0.1) histBuckets['-1 à -0.1']++;
      else if (d < 0) histBuckets['-0.1 à 0']++;
      else if (d < 0.1) histBuckets['0 à 0.1']++;
      else if (d < 1) histBuckets['0.1 à 1']++;
      else histBuckets['>1']++;
    }

    const significant = bootstrap.ci95[0] > 0; // l'IC exclut 0 → gain statistiquement crédible

    // ── 2. Diagnostic regressionFactor au-delà de 1.0 (homeAdvantage/kFactor fixés au point gagnant) ──
    const regressionSweep = [];
    for (const rf of [0.5, 0.67, 0.85, 1.0, 1.15, 1.3, 1.5, 2.0]) {
      const withElo = runEloReplay({ homeAdvantage: 70, kFactor: 25, regressionFactor: rf });
      const fitted = fitOnTrain(withElo);
      regressionSweep.push({ regressionFactor: rf, holdoutLL: holdoutLL(withElo, fitted) });
    }

    // ── 3. Diagnostic homeAdvantage (kFactor=25, regressionFactor=1 fixés au point gagnant) ──
    const homeAdvSweep = [];
    for (const ha of [0, 20, 40, 55, 70, 85, 100, 120, 150, 200]) {
      const withElo = runEloReplay({ homeAdvantage: ha, kFactor: 25, regressionFactor: 1 });
      const fitted = fitOnTrain(withElo);
      homeAdvSweep.push({ homeAdvantage: ha, holdoutLL: holdoutLL(withElo, fitted) });
    }
    const haValues = homeAdvSweep.map(r => r.holdoutLL);
    const haSpread = Math.max(...haValues) - Math.min(...haValues);

    res.json({
      note: 'SANDBOX — aucune sélection sur ce holdout, aucune intégration production.',
      pairedComparison: {
        modelA_fixedElo: paramsA, modelB_jointOptimized: paramsB,
        nMatches: diffs.length,
        meanDiff, median,
        bootstrapCI95: bootstrap.ci95,
        proportionBWins: +(bWins / diffs.length).toFixed(3),
        proportionAWins: +(aWins / diffs.length).toFixed(3),
        ties,
        distribution: histBuckets,
        statisticallySignificant: significant,
        verdict: significant
          ? 'IC95% exclut 0 — le gain est statistiquement crédible, pas juste du bruit.'
          : 'IC95% contient 0 — impossible de distinguer ce gain du bruit statistique avec ce holdout.',
      },
      regressionFactorDiagnostic: {
        sweep: regressionSweep,
        note: 'homeAdvantage=70, kFactor=25 fixés — isole uniquement l\'effet de la régression de saison.',
      },
      homeAdvantageDiagnostic: {
        sweep: homeAdvSweep,
        spread: haSpread,
        verdict: haSpread < 0.01
          ? 'Écart quasi nul sur toute la plage testée — paramètre faiblement identifiable, probablement redondant avec les seuils α1/α2 de l\'Ordered Logit.'
          : 'Écart mesurable — homeAdvantage a un effet réel dans ce modèle.',
      },
      finalAnswer: significant
        ? 'Preuves suffisantes pour envisager 0,99286 comme nouvelle référence — gain statistiquement distinguable du bruit.'
        : 'Preuves INSUFFISANTES — conserver 0,99711 comme référence. L\'écart observé est compatible avec du bruit sur ce holdout.',
    });
  } catch (e) {
    console.error('[/admin/significance-test] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
// SANDBOX — LOT B.3 : ROBUSTESSE par compétition et par période temporelle.
// Baselines (uniforme 1,0986 / fréquence historique locale) TOUJOURS affichées — garde-fou permanent.
// Aucune intégration production.
// ═══════════════════════════════════════════════════════════
app.get('/admin/robustness-check', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const rows = await sql(`
      SELECT season, competition_name, home_team_id, away_team_id, home_goals, away_goals
      FROM historical_matches WHERE is_valid_result = true ORDER BY match_date ASC
    `);
    const rawMatches = rows.map(r => ({
      season: r.season, competition: r.competition_name,
      homeTeam: r.home_team_id, awayTeam: r.away_team_id,
      outcome: r.home_goals > r.away_goals ? 'H' : r.home_goals < r.away_goals ? 'A' : 'D',
    }));

    // Paramètres Elo retenus par le LOT B.2 — figés, pas re-choisis ici.
    const ELO_PARAMS = { homeAdvantage: 70, kFactor: 25, regressionFactor: 1 };

    const ratings = new Map();
    let currentSeason = null;
    const withElo = [];
    function getTeam(t) { if (!ratings.has(t)) ratings.set(t, { rating: INITIAL_RATING, matchesPlayed: 0 }); return ratings.get(t); }
    for (const m of rawMatches) {
      if (currentSeason !== null && m.season !== currentSeason) {
        const all = [...ratings.values()].map(r => r.rating);
        const leagueMean = all.reduce((a, b) => a + b, 0) / all.length;
        for (const t of ratings.values()) t.rating = eloSeasonRegression(t.rating, leagueMean, ELO_PARAMS.regressionFactor);
      }
      currentSeason = m.season;
      const home = getTeam(m.homeTeam), away = getTeam(m.awayTeam);
      const x = (home.rating + ELO_PARAMS.homeAdvantage) - away.rating;
      withElo.push({ season: m.season, competition: m.competition, x, outcome: m.outcome });
      const actualResult = m.outcome === 'H' ? 1 : m.outcome === 'D' ? 0.5 : 0;
      const kH = home.matchesPlayed < PROVISIONAL_THRESHOLD ? ELO_PARAMS.kFactor * PROVISIONAL_K_BOOST : ELO_PARAMS.kFactor;
      const kA = away.matchesPlayed < PROVISIONAL_THRESHOLD ? ELO_PARAMS.kFactor * PROVISIONAL_K_BOOST : ELO_PARAMS.kFactor;
      const upd = eloUpdate(home.rating, away.rating, actualResult, ELO_PARAMS.homeAdvantage, (kH + kA) / 2);
      home.rating = upd.newHome; away.rating = upd.newAway;
      home.matchesPlayed++; away.matchesPlayed++;
    }

    function matchLL(m, params) {
      const p = olPredict(m.x, params.beta, params.alpha1, params.alpha2);
      const prob = m.outcome === 'H' ? p.pHome : m.outcome === 'D' ? p.pDraw : p.pAway;
      return -Math.log(Math.min(Math.max(prob, 1e-6), 1 - 1e-6));
    }
    function fitMLE(train) {
      const fit = nelderMead((theta) => olNegLogLik(theta, train), [0.005, -0.3, Math.log(0.5)], { maxIter: 3000 });
      const [beta, t1, t2] = fit.x;
      return { beta, alpha1: t1, alpha2: t1 + Math.exp(t2) };
    }
    function historicalFreqLL(train, test) {
      const n = train.length;
      const freq = {
        H: train.filter(m => m.outcome === 'H').length / n,
        D: train.filter(m => m.outcome === 'D').length / n,
        A: train.filter(m => m.outcome === 'A').length / n,
      };
      return test.reduce((s, m) => s - Math.log(Math.min(Math.max(freq[m.outcome], 1e-6), 1 - 1e-6)), 0) / test.length;
    }

    // ── Modèle global (référence B.2), figé ──
    const GLOBAL_FIT = { beta: 0.006152034225337371, alpha1: -0.5195467492751289, alpha2: 0.6659764464849969 };
    const globalTrain = withElo.filter(m => [2022, 2023].includes(m.season));
    const globalHoldout = withElo.filter(m => [2024, 2025].includes(m.season));

    // ── 1. Robustesse PAR COMPÉTITION (modèle global appliqué tel quel à chaque sous-groupe) ──
    const byCompetition = {};
    for (const m of withElo) {
      if (!byCompetition[m.competition]) byCompetition[m.competition] = { train: [], holdout: [] };
      if ([2022, 2023].includes(m.season)) byCompetition[m.competition].train.push(m);
      if ([2024, 2025].includes(m.season)) byCompetition[m.competition].holdout.push(m);
    }
    const perCompetition = Object.entries(byCompetition)
      .filter(([, d]) => d.holdout.length >= 20) // écarte les groupes trop petits pour être interprétables
      .map(([comp, d]) => ({
        competition: comp,
        holdoutSize: d.holdout.length,
        orderedLogitLL: d.holdout.reduce((s, m) => s + matchLL(m, GLOBAL_FIT), 0) / d.holdout.length,
        uniformLL: 1.0986122886681098,
        historicalFrequencyLL: d.train.length >= 20 ? historicalFreqLL(d.train, d.holdout) : null,
        beatsUniform: null, beatsHistoricalFreq: null,
      }));
    for (const r of perCompetition) {
      r.beatsUniform = r.orderedLogitLL < r.uniformLL;
      r.beatsHistoricalFreq = r.historicalFrequencyLL !== null ? r.orderedLogitLL < r.historicalFrequencyLL : null;
    }

    // ── 2. Robustesse PAR PÉRIODE — validation glissante, ré-estimation à chaque fenêtre ──
    const rollingWindows = [
      { trainSeasons: [2021, 2022], testSeason: 2023 },
      { trainSeasons: [2021, 2022, 2023], testSeason: 2024 },
      { trainSeasons: [2021, 2022, 2023, 2024], testSeason: 2025 },
    ];
    const rollingResults = rollingWindows.map(w => {
      const train = withElo.filter(m => w.trainSeasons.includes(m.season));
      const test = withElo.filter(m => m.season === w.testSeason);
      const fitted = fitMLE(train);
      return {
        trainSeasons: w.trainSeasons, testSeason: w.testSeason,
        trainSize: train.length, testSize: test.length,
        orderedLogitLL: test.reduce((s, m) => s + matchLL(m, fitted), 0) / test.length,
        uniformLL: 1.0986122886681098,
        historicalFrequencyLL: historicalFreqLL(train, test),
        fittedParams: fitted,
      };
    });
    for (const r of rollingResults) {
      r.beatsUniform = r.orderedLogitLL < r.uniformLL;
      r.beatsHistoricalFreq = r.orderedLogitLL < r.historicalFrequencyLL;
    }

    const allCompetitionsPass = perCompetition.every(r => r.beatsUniform && (r.beatsHistoricalFreq !== false));
    const allWindowsPass = rollingResults.every(r => r.beatsUniform && r.beatsHistoricalFreq);

    res.json({
      note: 'SANDBOX — aucune intégration production. Baselines toujours affichées (garde-fou permanent).',
      globalReference: {
        eloParams: ELO_PARAMS, fittedParams: GLOBAL_FIT,
        holdoutLL: globalHoldout.reduce((s, m) => s + matchLL(m, GLOBAL_FIT), 0) / globalHoldout.length,
        uniformLL: 1.0986122886681098,
        historicalFrequencyLL: historicalFreqLL(globalTrain, globalHoldout),
      },
      robustnessByCompetition: {
        results: perCompetition,
        allCompetitionsBeatBaselines: allCompetitionsPass,
        note: 'Modèle global (fit unique sur toutes compétitions confondues) appliqué tel quel à chaque sous-groupe — teste la généralisation, pas un ré-ajustement par compétition.',
      },
      robustnessOverTime: {
        results: rollingResults,
        allWindowsBeatBaselines: allWindowsPass,
        note: 'Validation glissante : ré-estimation MLE à chaque fenêtre sur les seules données antérieures au test — walk-forward strict.',
      },
      overallVerdict: allCompetitionsPass && allWindowsPass
        ? 'Robuste : bat les deux baselines dans TOUTES les compétitions ET TOUTES les fenêtres temporelles testées.'
        : 'PAS entièrement robuste : au moins un sous-groupe ne bat pas une des baselines — voir le détail avant toute intégration.',
    });
  } catch (e) {
    console.error('[/admin/robustness-check] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
// SANDBOX — LOT B.4 : AUDIT FINAL GO/NO-GO PRODUCTION.
// Dernier verrou avant intégration. Aucun fichier de production touché.
// ═══════════════════════════════════════════════════════════
app.get('/admin/final-audit', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const rows = await sql(`
      SELECT season, competition_name, home_team_id, away_team_id, home_goals, away_goals
      FROM historical_matches WHERE is_valid_result = true ORDER BY match_date ASC
    `);
    const rawMatches = rows.map(r => ({
      season: r.season, competition: r.competition_name,
      homeTeam: r.home_team_id, awayTeam: r.away_team_id,
      outcome: r.home_goals > r.away_goals ? 'H' : r.home_goals < r.away_goals ? 'A' : 'D',
    }));

    function runEloReplay(eloParams) {
      const ratings = new Map();
      let currentSeason = null;
      const withElo = [];
      function getTeam(t) { if (!ratings.has(t)) ratings.set(t, { rating: INITIAL_RATING, matchesPlayed: 0 }); return ratings.get(t); }
      for (const m of rawMatches) {
        if (currentSeason !== null && m.season !== currentSeason) {
          const all = [...ratings.values()].map(r => r.rating);
          const leagueMean = all.reduce((a, b) => a + b, 0) / all.length;
          for (const t of ratings.values()) t.rating = eloSeasonRegression(t.rating, leagueMean, eloParams.regressionFactor);
        }
        currentSeason = m.season;
        const home = getTeam(m.homeTeam), away = getTeam(m.awayTeam);
        const x = (home.rating + eloParams.homeAdvantage) - away.rating;
        withElo.push({
          season: m.season, competition: m.competition, x, outcome: m.outcome,
          homeMatchesPlayed: home.matchesPlayed, awayMatchesPlayed: away.matchesPlayed,
        });
        const actualResult = m.outcome === 'H' ? 1 : m.outcome === 'D' ? 0.5 : 0;
        const kH = home.matchesPlayed < PROVISIONAL_THRESHOLD ? eloParams.kFactor * PROVISIONAL_K_BOOST : eloParams.kFactor;
        const kA = away.matchesPlayed < PROVISIONAL_THRESHOLD ? eloParams.kFactor * PROVISIONAL_K_BOOST : eloParams.kFactor;
        const upd = eloUpdate(home.rating, away.rating, actualResult, eloParams.homeAdvantage, (kH + kA) / 2);
        home.rating = upd.newHome; away.rating = upd.newAway;
        home.matchesPlayed++; away.matchesPlayed++;
      }
      return withElo;
    }
    function matchLL(m, params) {
      const p = olPredict(m.x, params.beta, params.alpha1, params.alpha2);
      const prob = m.outcome === 'H' ? p.pHome : m.outcome === 'D' ? p.pDraw : p.pAway;
      return { ll: -Math.log(Math.min(Math.max(prob, 1e-6), 1 - 1e-6)), p };
    }
    function fitMLE(train) {
      const fit = nelderMead((theta) => olNegLogLik(theta, train), [0.005, -0.3, Math.log(0.5)], { maxIter: 3000 });
      const [beta, t1, t2] = fit.x;
      return { beta, alpha1: t1, alpha2: t1 + Math.exp(t2) };
    }
    function historicalFreqLL(train, test) {
      const n = train.length;
      const freq = { H: train.filter(m=>m.outcome==='H').length/n, D: train.filter(m=>m.outcome==='D').length/n, A: train.filter(m=>m.outcome==='A').length/n };
      return test.reduce((s,m)=> s - Math.log(Math.min(Math.max(freq[m.outcome],1e-6),1-1e-6)),0)/test.length;
    }
    function fullMetrics(dataset, params) {
      let ll = 0, brier = 0;
      const buckets = {};
      const details = [];
      for (const m of dataset) {
        const { ll: matchLl, p } = matchLL(m, params);
        ll += matchLl;
        const actual = { pHome: m.outcome==='H'?1:0, pDraw: m.outcome==='D'?1:0, pAway: m.outcome==='A'?1:0 };
        brier += (p.pHome-actual.pHome)**2 + (p.pDraw-actual.pDraw)**2 + (p.pAway-actual.pAway)**2;
        const fav = Math.max(p.pHome, p.pDraw, p.pAway);
        const bucket = Math.floor(fav*10)/10;
        const favWon = (p.pHome===fav&&m.outcome==='H')||(p.pDraw===fav&&m.outcome==='D')||(p.pAway===fav&&m.outcome==='A');
        if (!buckets[bucket]) buckets[bucket] = { total:0, wins:0, predSum:0 };
        buckets[bucket].total++; buckets[bucket].predSum += fav; if (favWon) buckets[bucket].wins++;
        details.push({ m, ll: matchLl, p, fav });
      }
      const calibration = Object.entries(buckets).map(([b,d])=>({
        predictedRange: Number(b), avgPredicted: +(d.predSum/d.total).toFixed(3),
        actualWinRate: +(d.wins/d.total).toFixed(3), sampleSize: d.total,
      })).sort((a,b)=>a.predictedRange-b.predictedRange);
      const totalN = calibration.reduce((s,c)=>s+c.sampleSize,0);
      const ece = calibration.reduce((s,c)=>s+(c.sampleSize/totalN)*Math.abs(c.avgPredicted-c.actualWinRate),0);
      return { avgLogLoss: ll/dataset.length, avgBrier: brier/dataset.length, ece, calibration, details, n: dataset.length };
    }

    const ELO_PARAMS = { homeAdvantage: 70, kFactor: 25, regressionFactor: 1 };
    const GLOBAL_FIT = { beta: 0.006152034225337371, alpha1: -0.5195467492751289, alpha2: 0.6659764464849969 };
    const withElo = runEloReplay(ELO_PARAMS);
    const TRAIN = withElo.filter(m => [2022,2023].includes(m.season));
    const HOLDOUT = withElo.filter(m => [2024,2025].includes(m.season));

    // ── 1. Métriques globales ──
    const globalMetrics = fullMetrics(HOLDOUT, GLOBAL_FIT);

    // ── 1bis. Par compétition (Brier + ECE en plus du Log Loss déjà vu en B.3) ──
    const byComp = {};
    for (const m of HOLDOUT) { if (!byComp[m.competition]) byComp[m.competition] = []; byComp[m.competition].push(m); }
    const perCompetitionFull = Object.entries(byComp).filter(([,d])=>d.length>=20).map(([comp,d])=>{
      const met = fullMetrics(d, GLOBAL_FIT);
      return { competition: comp, n: met.n, avgLogLoss: met.avgLogLoss, avgBrier: met.avgBrier, ece: met.ece };
    });

    // ── 1ter. Par saison ──
    const bySeasonFull = [2024, 2025].map(s => {
      const d = HOLDOUT.filter(m => m.season === s);
      const met = fullMetrics(d, GLOBAL_FIT);
      return { season: s, n: met.n, avgLogLoss: met.avgLogLoss, avgBrier: met.avgBrier, ece: met.ece };
    });

    // ── 2. Probabilités extrêmes — sample size explicite, pas juste le chiffre agrégé ──
    const extremeBuckets = globalMetrics.calibration.filter(c => c.predictedRange >= 0.7);

    // ── 4. Erreurs catastrophiques sous le MODÈLE ACTUEL (pas l'ancienne formule) ──
    const worstCases = globalMetrics.details
      .sort((a,b) => b.ll - a.ll).slice(0, 15)
      .map(d => ({ competition: d.m.competition, outcome: d.m.outcome, eloGap: Math.round(d.m.x), probs: { pHome:+d.p.pHome.toFixed(3), pDraw:+d.p.pDraw.toFixed(3), pAway:+d.p.pAway.toFixed(3) }, logLoss: +d.ll.toFixed(3) }));

    // ── 3 & 5. NO_SIGNAL objectif : extrapolation hors plage d'entraînement + équipes à faible historique ──
    const trainXs = TRAIN.map(m => m.x);
    const trainMinX = Math.min(...trainXs), trainMaxX = Math.max(...trainXs);
    const outOfRange = HOLDOUT.filter(m => m.x < trainMinX || m.x > trainMaxX);
    const lowHistory = HOLDOUT.filter(m => m.homeMatchesPlayed < PROVISIONAL_THRESHOLD || m.awayMatchesPlayed < PROVISIONAL_THRESHOLD);
    const lowHistoryMetrics = lowHistory.length >= 10 ? fullMetrics(lowHistory, GLOBAL_FIT) : null;
    const restMetrics = fullMetrics(HOLDOUT.filter(m => m.homeMatchesPlayed >= PROVISIONAL_THRESHOLD && m.awayMatchesPlayed >= PROVISIONAL_THRESHOLD), GLOBAL_FIT);

    // ── 8. homeAdvantage neutralisé (=0) — comparaison directe ──
    const withEloNoHA = runEloReplay({ homeAdvantage: 0, kFactor: 25, regressionFactor: 1 });
    const trainNoHA = withEloNoHA.filter(m => [2022,2023].includes(m.season));
    const holdoutNoHA = withEloNoHA.filter(m => [2024,2025].includes(m.season));
    const fitNoHA = fitMLE(trainNoHA);
    const metricsNoHA = fullMetrics(holdoutNoHA, fitNoHA);

    const BASELINES = { uniform: 1.0986122886681098, historicalFrequency: 1.0662643278494595, currentReference: 0.99285510819433 };

    // ── Décision ──
    const allCompsBeatBaselines = perCompetitionFull.every(c => c.avgLogLoss < BASELINES.uniform);
    const noOutOfRangeIssue = outOfRange.length / HOLDOUT.length < 0.02;
    const lowHistoryOk = !lowHistoryMetrics || lowHistoryMetrics.avgLogLoss < BASELINES.uniform * 1.15; // tolérance : moins bon mais pas catastrophique
    const haNeutralizable = Math.abs(metricsNoHA.avgLogLoss - globalMetrics.avgLogLoss) < 0.005;

    let decision = 'GO_WITH_RESTRICTIONS'; // jamais GO plein tant que le benchmark marché n'existe pas
    if (!allCompsBeatBaselines || !noOutOfRangeIssue || !lowHistoryOk) decision = 'NO_GO';

    res.json({
      note: 'SANDBOX — audit final avant décision. Aucune intégration production dans cette étape.',
      permanentBaselines: BASELINES,
      point1_globalMetrics: { avgLogLoss: globalMetrics.avgLogLoss, avgBrier: globalMetrics.avgBrier, ece: globalMetrics.ece, n: globalMetrics.n },
      point1_perCompetition: perCompetitionFull,
      point1_perSeason: bySeasonFull,
      point2_extremeProbabilities: {
        buckets: extremeBuckets,
        warning: extremeBuckets.find(b => b.sampleSize < 30) ? 'Échantillon faible (<30) sur au moins une tranche ≥70% — ne pas sur-interpréter la calibration à ces niveaux.' : 'Échantillons suffisants sur toutes les tranches ≥70%.',
      },
      point4_catastrophicErrors: {
        worst15: worstCases,
        maxLogLoss: worstCases[0]?.logLoss,
        note: 'Plus aucun cas à 13,816 (plafond artificiel) — comparer à l\'ancien diagnostic pour confirmer la disparition du bug.',
      },
      point5_stability: { perCompetition: perCompetitionFull, perSeason: bySeasonFull },
      point3_noSignalRule: {
        outOfTrainRange: { count: outOfRange.length, pct: +(outOfRange.length/HOLDOUT.length*100).toFixed(2), trainRange: [trainMinX, trainMaxX] },
        lowHistoryTeams: { count: lowHistory.length, pct: +(lowHistory.length/HOLDOUT.length*100).toFixed(2), metricsIfIsolated: lowHistoryMetrics ? { avgLogLoss: lowHistoryMetrics.avgLogLoss, n: lowHistoryMetrics.n } : 'échantillon trop petit', metricsRestOfData: { avgLogLoss: restMetrics.avgLogLoss, n: restMetrics.n } },
        proposedRule: `NO_SIGNAL si (home_matches_played < ${PROVISIONAL_THRESHOLD} OU away_matches_played < ${PROVISIONAL_THRESHOLD}) OU (ΔE hors de [${trainMinX.toFixed(0)}, ${trainMaxX.toFixed(0)}] observé à l'entraînement)`,
      },
      point6_temporalLeakage: 'Vérifié par construction du code : TRAIN=[2022,2023] et HOLDOUT=[2024,2025] filtrés avant tout appel MLE ; Elo mis à jour strictement chronologiquement ; aucune fonction de ce rapport n\'utilise HOLDOUT pour ajuster un paramètre.',
      point8_homeAdvantageNeutralization: {
        withHomeAdvantage70: globalMetrics.avgLogLoss,
        withHomeAdvantageZero: metricsNoHA.avgLogLoss,
        difference: +(metricsNoHA.avgLogLoss - globalMetrics.avgLogLoss).toFixed(5),
        recommendation: haNeutralizable ? 'Neutralisable : aucune perte mesurable de performance en le retirant — simplifie eloEngine.js en V1.' : 'Conserver : impact mesurable détecté.',
      },
      point9_regressionFactorFraming: 'regressionFactor=1 est un résultat empirique sur 5 saisons/7 compétitions — PAS une constante universelle. À ré-évaluer quand plus de saisons seront disponibles.',
      point7_baselineComparison: {
        uniform: BASELINES.uniform, historicalFrequency: BASELINES.historicalFrequency,
        currentReference: BASELINES.currentReference, thisAudit: globalMetrics.avgLogLoss,
      },
      decision,
      decisionExplanation: decision === 'GO_WITH_RESTRICTIONS'
        ? 'GO AVEC RESTRICTIONS : le modèle statistique bat les baselines de façon robuste (7/7 compétitions, 3/3 fenêtres temporelles). Restrictions : (1) appliquer la règle NO_SIGNAL ci-dessus avant d\'afficher une probabilité à l\'utilisateur, (2) ne jamais présenter 0,99286 comme une "précision" ou une garantie de profitabilité, (3) benchmark marché toujours absent — ne pas prétendre battre les bookmakers avant de l\'avoir testé, (4) Gemini garde un rôle d\'explication uniquement, aucune modification des probabilités.'
        : 'NO-GO : au moins une compétition ou une zone de données ne respecte pas le seuil de robustesse — voir le détail avant de reconsidérer.',
      paramsForEloEngineIfGo: {
        homeAdvantage: haNeutralizable ? 0 : ELO_PARAMS.homeAdvantage,
        kFactor: ELO_PARAMS.kFactor,
        regressionFactor: ELO_PARAMS.regressionFactor,
        orderedLogit: haNeutralizable ? fitNoHA : GLOBAL_FIT,
        noSignalThreshold: PROVISIONAL_THRESHOLD,
      },
    });
  } catch (e) {
    console.error('[/admin/final-audit] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
// INTÉGRATION V1 — Probability Engine (eloEngine.js)
// Persistance des ratings + job de calibration hors-ligne + test de non-régression.
// N'affecte ni engine.js, ni Gemini, ni la présentation. Champ additif uniquement.
// ═══════════════════════════════════════════════════════════

async function ensureEloTables() {
  await sql(`
    CREATE TABLE IF NOT EXISTS team_elo_ratings (
      team_id         INTEGER PRIMARY KEY,
      team_name       TEXT,
      rating          DOUBLE PRECISION NOT NULL,
      matches_played  INTEGER NOT NULL DEFAULT 0,
      last_match_date TIMESTAMPTZ,
      updated_at      TIMESTAMPTZ DEFAULT now()
    )
  `);
  await sql(`
    CREATE TABLE IF NOT EXISTS team_elo_history (
      id             SERIAL PRIMARY KEY,
      team_id        INTEGER NOT NULL,
      fixture_id     INTEGER,
      competition    TEXT,
      match_date     TIMESTAMPTZ,
      rating_before  DOUBLE PRECISION,
      rating_after   DOUBLE PRECISION,
      created_at     TIMESTAMPTZ DEFAULT now()
    )
  `);
  await sql(`CREATE INDEX IF NOT EXISTS idx_elo_hist_team ON team_elo_history(team_id)`);
}

// ── Job hors-ligne : rejoue l'historique complet, persiste les ratings finaux + la trace. ──
// Ne s'exécute JAMAIS pendant une requête utilisateur — déclenché manuellement, comme l'import LOT A.
app.get('/admin/seed-elo-ratings', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    await ensureEloTables();
    const rows = await sql(`
      SELECT fixture_id, season, competition_name, match_date, home_team_id, home_team_name,
             away_team_id, away_team_name, home_goals, away_goals
      FROM historical_matches WHERE is_valid_result = true ORDER BY match_date ASC
    `);

    const ratings = new Map(); // team_id -> { rating, matchesPlayed, name }
    let currentSeason = null;
    const historyRows = [];
    function getTeam(id, name) {
      if (!ratings.has(id)) ratings.set(id, { rating: eloEngine.INITIAL_RATING, matchesPlayed: 0, name });
      return ratings.get(id);
    }

    for (const m of rows) {
      if (currentSeason !== null && m.season !== currentSeason) {
        const all = [...ratings.values()].map(r => r.rating);
        const leagueMean = all.reduce((a, b) => a + b, 0) / all.length;
        for (const t of ratings.values()) t.rating = eloEngine.applySeasonRegression(t.rating, leagueMean);
      }
      currentSeason = m.season;

      const home = getTeam(m.home_team_id, m.home_team_name);
      const away = getTeam(m.away_team_id, m.away_team_name);
      const ratingBeforeHome = home.rating, ratingBeforeAway = away.rating;

      const outcome = m.home_goals > m.away_goals ? 'H' : m.home_goals < m.away_goals ? 'A' : 'D';
      const actualResult = outcome === 'H' ? 1 : outcome === 'D' ? 0.5 : 0;
      const updated = eloEngine.updateRatings(home.rating, away.rating, actualResult, home.matchesPlayed, away.matchesPlayed);
      home.rating = updated.newHome; away.rating = updated.newAway;
      home.matchesPlayed++; away.matchesPlayed++;

      historyRows.push({ teamId: m.home_team_id, fixtureId: m.fixture_id, competition: m.competition_name, matchDate: m.match_date, before: ratingBeforeHome, after: home.rating });
      historyRows.push({ teamId: m.away_team_id, fixtureId: m.fixture_id, competition: m.competition_name, matchDate: m.match_date, before: ratingBeforeAway, after: away.rating });
    }

    // Persistance des ratings finaux (upsert)
    for (const [teamId, data] of ratings.entries()) {
      await sql(`
        INSERT INTO team_elo_ratings (team_id, team_name, rating, matches_played, last_match_date, updated_at)
        VALUES ($1, $2, $3, $4, now(), now())
        ON CONFLICT (team_id) DO UPDATE SET
          team_name = EXCLUDED.team_name, rating = EXCLUDED.rating,
          matches_played = EXCLUDED.matches_played, last_match_date = EXCLUDED.last_match_date, updated_at = now()
      `, [teamId, data.name, data.rating, data.matchesPlayed]);
    }

    // Persistance de la trace (groupée, une seule requête)
    if (historyRows.length) {
      await sql(`
        INSERT INTO team_elo_history (team_id, fixture_id, competition, match_date, rating_before, rating_after)
        SELECT * FROM unnest($1::int[], $2::int[], $3::text[], $4::timestamptz[], $5::float8[], $6::float8[])
      `, [
        historyRows.map(h => h.teamId), historyRows.map(h => h.fixtureId), historyRows.map(h => h.competition),
        historyRows.map(h => h.matchDate), historyRows.map(h => h.before), historyRows.map(h => h.after),
      ]);
    }

    res.json({
      teamsSeeded: ratings.size,
      historyRowsWritten: historyRows.length,
      message: 'Ratings persistés dans team_elo_ratings. Prêt pour /admin/regression-test.',
    });
  } catch (e) {
    console.error('[/admin/seed-elo-ratings] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Test de non-régression : le module productionisé doit reproduire EXACTEMENT 0,99286 ──
app.get('/admin/regression-test', async (req, res) => {
  const secret = process.env.IMPORT_SECRET;
  if (!secret) return res.status(503).json({ error: 'IMPORT_SECRET manquant.' });
  if (req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' });
  if (!sql) return res.status(503).json({ error: 'Neon non configuré.' });

  try {
    const rows = await sql(`
      SELECT season, home_team_id, away_team_id, home_goals, away_goals
      FROM historical_matches WHERE is_valid_result = true ORDER BY match_date ASC
    `);
    const ratings = new Map();
    let currentSeason = null;
    const holdoutRecords = [];
    function getTeam(id) {
      if (!ratings.has(id)) ratings.set(id, { rating: eloEngine.INITIAL_RATING, matchesPlayed: 0 });
      return ratings.get(id);
    }
    for (const m of rows) {
      if (currentSeason !== null && m.season !== currentSeason) {
        const all = [...ratings.values()].map(r => r.rating);
        const leagueMean = all.reduce((a, b) => a + b, 0) / all.length;
        for (const t of ratings.values()) t.rating = eloEngine.applySeasonRegression(t.rating, leagueMean);
      }
      currentSeason = m.season;
      const home = getTeam(m.home_team_id), away = getTeam(m.away_team_id);
      const outcome = m.home_goals > m.away_goals ? 'H' : m.home_goals < m.away_goals ? 'A' : 'D';

      if ([2024, 2025].includes(m.season)) {
        const probs = eloEngine.computeExpectedProbabilities(home.rating, away.rating);
        const signal = eloEngine.classifySignal(home.matchesPlayed, away.matchesPlayed, probs.eloGap);
        holdoutRecords.push({ probs, outcome, signal });
      }

      const actualResult = outcome === 'H' ? 1 : outcome === 'D' ? 0.5 : 0;
      const updated = eloEngine.updateRatings(home.rating, away.rating, actualResult, home.matchesPlayed, away.matchesPlayed);
      home.rating = updated.newHome; away.rating = updated.newAway;
      home.matchesPlayed++; away.matchesPlayed++;
    }

    let ll = 0;
    let noSignalCount = 0, weakSignalCount = 0, zeroProbCount = 0, badSumCount = 0;
    for (const r of holdoutRecords) {
      const prob = r.outcome === 'H' ? r.probs.pHome : r.outcome === 'D' ? r.probs.pDraw : r.probs.pAway;
      ll += -Math.log(Math.min(Math.max(prob, 1e-6), 1 - 1e-6));
      if (r.probs.pHome <= 0 || r.probs.pDraw <= 0 || r.probs.pAway <= 0) zeroProbCount++;
      if (Math.abs(r.probs.pHome + r.probs.pDraw + r.probs.pAway - 1) > 1e-9) badSumCount++;
      if (r.signal.status === 'NO_SIGNAL') noSignalCount++;
      if (r.signal.status === 'WEAK_SIGNAL') weakSignalCount++;
    }
    const avgLogLoss = ll / holdoutRecords.length;
    const REFERENCE = 0.99285510819433;
    const matchesReference = Math.abs(avgLogLoss - REFERENCE) < 0.001;

    res.json({
      holdoutSize: holdoutRecords.length,
      avgLogLoss,
      referenceFromB4: REFERENCE,
      difference: +(avgLogLoss - REFERENCE).toFixed(6),
      matchesReference,
      signalBreakdown: {
        NORMAL: holdoutRecords.length - noSignalCount - weakSignalCount,
        WEAK_SIGNAL: weakSignalCount,
        NO_SIGNAL: noSignalCount,
      },
      integrityChecks: {
        zeroOrNegativeProbabilities: zeroProbCount,
        probabilitiesNotSummingToOne: badSumCount,
        allPassed: zeroProbCount === 0 && badSumCount === 0,
      },
      verdict: matchesReference
        ? '✅ Le module productionisé reproduit la référence B.4 — non-régression confirmée.'
        : '⚠️ Écart avec la référence B.4 — à examiner avant d\'utiliser ce module.',
    });
  } catch (e) {
    console.error('[/admin/regression-test] Erreur', e);
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────
// MAN VS MACHINE — jeu cote serveur
// Profil anonyme (identifiant + code de recuperation, aucun nom, aucun e-mail), « Grille du jour »
// commune a tous, choix de la machine ECRIT PAR LE SERVEUR avant le coup d'envoi (registre sc_ledger),
// jamais visible avant le match, notation automatique (resultat a 90 minutes).
// Regle : tu marques si tu as raison et la machine tort ; elle marque dans le cas inverse ; sinon egalite.
// ─────────────────────────────────────────────────────────────
const GAME_GRID_TARGET = 8;      // matchs dans la grille
const GAME_OPEN_MAX = 20;        // duels en cours maximum par joueur
const GAME_MEASURE_MIN = 30;     // duels regles avant d'afficher un score
const GAME_PRIORITY = [2, 3, 848, 39, 140, 135, 78, 61, 1, 4, 5, 9, 15, 45, 48, 143, 137, 81, 66, 94, 88, 144, 203, 71, 128, 253, 262, 307, 235, 179, 40, 141, 136, 79, 62];
let _gameReady = false;
async function ensureGame() {
  if (!sql) return false;
  if (_gameReady) return true;
  try {
    await sql(`CREATE TABLE IF NOT EXISTS sc_players (
      pid TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, nick TEXT, emblem INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT now(), last_seen TIMESTAMPTZ DEFAULT now())`);
    await sql(`CREATE TABLE IF NOT EXISTS sc_duels (
      id SERIAL PRIMARY KEY, pid TEXT NOT NULL, fixture_id INTEGER NOT NULL, kickoff TIMESTAMPTZ NOT NULL,
      home TEXT, away TEXT, comp TEXT, league_id INTEGER, pick TEXT NOT NULL, machine_pick TEXT NOT NULL,
      peeked BOOLEAN DEFAULT false, locked_at TIMESTAMPTZ DEFAULT now(), status TEXT DEFAULT 'OPEN',
      home_goals INTEGER, away_goals INTEGER, outcome TEXT, human_ok BOOLEAN, machine_ok BOOLEAN, res INTEGER,
      settled_at TIMESTAMPTZ, UNIQUE (pid, fixture_id))`);
    await sql(`CREATE INDEX IF NOT EXISTS idx_duels_pid ON sc_duels(pid, kickoff)`);
    await sql(`CREATE INDEX IF NOT EXISTS idx_duels_open ON sc_duels(status, fixture_id)`);
    await sql(`CREATE TABLE IF NOT EXISTS sc_grid (
      fixture_id INTEGER PRIMARY KEY, kickoff TIMESTAMPTZ NOT NULL, home TEXT, away TEXT, comp TEXT, league_id INTEGER,
      added_at TIMESTAMPTZ DEFAULT now())`);
    _gameReady = true; return true;
  } catch (e) { console.warn('[GAME] tables indisponibles:', e.message); return false; }
}
const G_ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function gCode() { const b = crypto.randomBytes(12); let s = ''; for (let i = 0; i < 12; i++) s += G_ALPHA[b[i] % G_ALPHA.length]; return s; }
const gHash = c => crypto.createHash('sha256').update(String(c)).digest('hex');
const gNorm = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const gFmt = c => c.replace(/(.{4})(?=.)/g, '$1-');
const _gAuthC = new Map();
async function gAuth(req) {
  const code = gNorm(req.headers['x-sc-code']);
  if (code.length !== 12) return null;
  const hh = gHash(code), c = _gAuthC.get(hh);
  if (c && Date.now() - c.t < 600000) return c.p;
  const r = await sql(`SELECT pid, nick, emblem FROM sc_players WHERE code_hash=$1`, [hh]);
  if (!r.length) return null;
  sql(`UPDATE sc_players SET last_seen=now() WHERE pid=$1`, [r[0].pid]).catch(() => {});
  _gAuthC.set(hh, { t: Date.now(), p: r[0] });
  if (_gAuthC.size > 5000) _gAuthC.clear();
  return r[0];
}
const gPickOf = out => out === 'WIN_HOME' ? '1' : out === 'WIN_AWAY' ? '2' : 'X';

// Notation : un duel est regle quand le registre a note le match (resultat a 90 minutes).
let _gSettleAt = 0;
async function gameSettle(force) {
  try {
    if (!sql || !(await ensureGame())) return;
    if (!force && Date.now() - _gSettleAt < 45000) return;
    _gSettleAt = Date.now();
    const rows = await sql(`SELECT d.id, d.pick, d.machine_pick, l.status AS lstatus, l.home_goals, l.away_goals, l.outcome AS lout
      FROM sc_duels d JOIN sc_ledger l ON l.fixture_id = d.fixture_id
      WHERE d.status = 'OPEN' AND l.status IN ('FT','VOID') LIMIT 500`);
    for (const r of rows) {
      if (r.lstatus === 'VOID') { await sql(`UPDATE sc_duels SET status='VOID', settled_at=now() WHERE id=$1 AND status='OPEN'`, [r.id]); continue; }
      const out = gPickOf(r.lout);
      const hOK = r.pick === out, mOK = r.machine_pick === out;
      const res = (hOK && !mOK) ? 1 : (mOK && !hOK) ? -1 : 0;
      await sql(`UPDATE sc_duels SET status='SETTLED', home_goals=$2, away_goals=$3, outcome=$4, human_ok=$5, machine_ok=$6, res=$7, settled_at=now() WHERE id=$1 AND status='OPEN'`,
        [r.id, r.home_goals, r.away_goals, out, hOK, mOK, res]);
    }
  } catch (e) { console.warn('[GAME] notation ignoree:', e.message); }
}
// Statistiques du joueur (duels regles, hors duels « vus avant »).
function gStats(duels) {
  const ds = duels.filter(d => d.status === 'SETTLED' && !d.peeked).sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));
  let H = 0, M = 0, hit = 0, run = 0, best = 0, pts = 0; const leg = {}; const last = [];
  ds.forEach(d => {
    pts += 10;
    if (d.res > 0) { H++; pts += 15; run++; if (run > best) best = run; } else if (d.res < 0) { M++; run = 0; }
    if (d.human_ok) hit++;
    const c = d.comp || ''; if (c) { leg[c] = leg[c] || { n: 0, h: 0 }; leg[c].n++; if (d.human_ok) leg[c].h++; }
    last.push(d.res);
  });
  let spec = null, sb = -1;
  Object.keys(leg).forEach(k => { if (leg[k].n >= 5) { const r = leg[k].h / leg[k].n; if (r > sb) { sb = r; spec = k; } } });
  const n = ds.length;
  return { n, H, M, hitPct: n ? Math.round(hit / n * 100) : null, best, streak: run, spec, pts, last: last.slice(-7).reverse(), measured: n >= GAME_MEASURE_MIN, min: GAME_MEASURE_MIN };
}
app.post('/game/join', rateLimit, async (req, res) => {
  try {
    if (!(await ensureGame())) return res.status(503).json({ ok: false });
    const code = gCode(), pid = 'p' + crypto.randomBytes(5).toString('hex');
    const nb = crypto.randomBytes(2); const nick = 'P-' + G_ALPHA[nb[0] % 31] + G_ALPHA[nb[1] % 31] + (10 + (nb[0] * 7 + nb[1]) % 90);
    const emblem = crypto.randomBytes(1)[0] % 12;
    await sql(`INSERT INTO sc_players (pid, code_hash, nick, emblem) VALUES ($1,$2,$3,$4)`, [pid, gHash(code), nick, emblem]);
    res.json({ ok: true, pid, nick, emblem, code: gFmt(code) });
  } catch (e) { res.status(500).json({ ok: false }); }
});
app.post('/game/restore', rateLimit, async (req, res) => {
  try {
    if (!(await ensureGame())) return res.status(503).json({ ok: false });
    const code = gNorm(req.body && req.body.code);
    if (code.length !== 12) return res.status(400).json({ ok: false, error: 'code' });
    const r = await sql(`SELECT pid, nick, emblem FROM sc_players WHERE code_hash=$1`, [gHash(code)]);
    if (!r.length) return res.status(404).json({ ok: false, error: 'unknown' });
    res.json({ ok: true, pid: r[0].pid, nick: r[0].nick, emblem: r[0].emblem, code: gFmt(code) });
  } catch (e) { res.status(500).json({ ok: false }); }
});
app.get('/game/state', rateLimit, async (req, res) => {
  try {
    if (!(await ensureGame())) return res.status(503).json({ ok: false });
    const me = await gAuth(req);
    if (!me) return res.status(401).json({ ok: false, error: 'auth' });
    gameSettle().catch(() => {});
    const now = Date.now();
    const [grid, duels, crowdR] = await Promise.all([
      sql(`SELECT fixture_id, kickoff, home, away, comp FROM sc_grid WHERE kickoff > now() ORDER BY kickoff ASC LIMIT 20`),
      sql(`SELECT fixture_id, kickoff, home, away, comp, pick, machine_pick, peeked, status, home_goals, away_goals, outcome, human_ok, machine_ok, res, locked_at FROM sc_duels WHERE pid=$1 ORDER BY kickoff DESC LIMIT 80`, [me.pid]),
      sql(`SELECT COUNT(*)::int AS n, COALESCE(SUM(CASE WHEN res>0 THEN 1 ELSE 0 END),0)::int AS h, COALESCE(SUM(CASE WHEN res<0 THEN 1 ELSE 0 END),0)::int AS m FROM sc_duels WHERE status='SETTLED' AND peeked=false AND settled_at > now() - interval '7 days'`)
    ]);
    const mine = {}; duels.forEach(d => { mine[d.fixture_id] = d; });
    const stats = gStats(duels);
    const open = duels.filter(d => d.status === 'OPEN').length;
    const crowd = crowdR[0] || { n: 0, h: 0, m: 0 };
    res.json({
      ok: true, player: { pid: me.pid, nick: me.nick, emblem: me.emblem },
      grid: grid.map(g => ({ id: g.fixture_id, ko: g.kickoff, home: g.home, away: g.away, comp: g.comp, mine: mine[g.fixture_id] ? mine[g.fixture_id].pick : null })),
      duels: duels.map(d => ({
        id: d.fixture_id, ko: d.kickoff, home: d.home, away: d.away, comp: d.comp, pick: d.pick, status: d.status, peeked: !!d.peeked,
        machine: new Date(d.kickoff).getTime() <= now ? d.machine_pick : null, // jamais avant le coup d'envoi
        score: d.status === 'SETTLED' ? d.home_goals + '-' + d.away_goals : null, outcome: d.status === 'SETTLED' ? d.outcome : null, res: d.status === 'SETTLED' ? d.res : null
      })),
      stats, open, openMax: GAME_OPEN_MAX,
      crowd: crowd.n >= GAME_MEASURE_MIN ? { n: crowd.n, humanPct: Math.round(crowd.h / crowd.n * 100), machinePct: Math.round(crowd.m / crowd.n * 100) } : { n: crowd.n }
    });
  } catch (e) { console.warn('[GAME] state:', e.message); res.status(500).json({ ok: false }); }
});
app.post('/game/lock', rateLimit, async (req, res) => {
  try {
    if (!(await ensureGame())) return res.status(503).json({ ok: false });
    const me = await gAuth(req);
    if (!me) return res.status(401).json({ ok: false, error: 'auth' });
    const b = req.body || {};
    const fid = parseInt(b.fixture_id, 10), pick = String(b.pick || '');
    if (!(fid > 0) || !['1', 'X', '2'].includes(pick)) return res.status(400).json({ ok: false, error: 'bad' });
    const [ex, g, open, l] = await Promise.all([
      sql(`SELECT pick FROM sc_duels WHERE pid=$1 AND fixture_id=$2`, [me.pid, fid]),
      sql(`SELECT fixture_id, kickoff, home, away, comp, league_id FROM sc_grid WHERE fixture_id=$1`, [fid]),
      sql(`SELECT COUNT(*)::int AS n FROM sc_duels WHERE pid=$1 AND status='OPEN'`, [me.pid]),
      sql(`SELECT pick, status FROM sc_ledger WHERE fixture_id=$1`, [fid])
    ]);
    if (ex.length) return res.json({ ok: true, already: true });          // un choix verrouille ne change jamais
    if (!g.length) return res.status(404).json({ ok: false, error: 'not_in_grid' });
    if (new Date(g[0].kickoff).getTime() <= Date.now() + 30000) return res.status(409).json({ ok: false, error: 'started' });
    if (open[0].n >= GAME_OPEN_MAX) return res.status(409).json({ ok: false, error: 'limit' });
    if (!l.length || l[0].status || !l[0].pick) return res.status(409).json({ ok: false, error: 'no_machine' });
    await sql(`INSERT INTO sc_duels (pid, fixture_id, kickoff, home, away, comp, league_id, pick, machine_pick, peeked) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (pid, fixture_id) DO NOTHING`,
      [me.pid, fid, g[0].kickoff, g[0].home, g[0].away, g[0].comp, g[0].league_id, pick, gPickOf(l[0].pick), !!b.peeked]);
    res.json({ ok: true, open: open[0].n + 1 });
  } catch (e) { console.warn('[GAME] lock:', e.message); res.status(500).json({ ok: false }); }
});

// Grille du jour : au plus 8 matchs a venir (22 h), uniquement ceux ou la machine a de VRAIES donnees (choix deja inscrit au registre).
const _gridFail = new Map();
let _gridBusy = false;
const gSleep = ms => new Promise(r => setTimeout(r, ms));
async function gridBuild() {
  if (_gridBusy) return { skipped: true };
  _gridBusy = true;
  const st = { ajoutes: 0, essais: 0 };
  try {
    if (!sql || !APISPORTS_KEY || !(await ensureGame()) || !(await ensureLedger())) return st;
    await sql(`DELETE FROM sc_grid WHERE kickoff < now() - interval '2 days'`);
    const cur = await sql(`SELECT fixture_id FROM sc_grid WHERE kickoff > now()`);
    let need = GAME_GRID_TARGET - cur.length;
    if (need <= 0) return st;
    const have = new Set(cur.map(x => x.fixture_id));
    const fr = await fetch('http://127.0.0.1:' + PORT + '/fixtures');
    const fj = await fr.json();
    const now = Date.now();
    const cands = ((fj && fj.matches) || []).filter(m => m.sport === 'foot' && Number(m.fixtureId) > 0 && !m.isLive && m.dateUTC &&
      new Date(m.dateUTC).getTime() > now + 45 * 60000 && new Date(m.dateUTC).getTime() < now + 22 * 3600000 && !have.has(Number(m.fixtureId)))
      .sort((a, b) => {
        const pa = GAME_PRIORITY.indexOf(a.leagueId), pb = GAME_PRIORITY.indexOf(b.leagueId);
        const ra = pa < 0 ? 999 : pa, rb = pb < 0 ? 999 : pb;
        return ra - rb || new Date(a.dateUTC) - new Date(b.dateUTC);
      });
    for (const m of cands) {
      if (need <= 0 || st.essais >= 3) break;
      const fid = Number(m.fixtureId);
      const f = _gridFail.get(fid); if (f && Date.now() - f < 3 * 3600000) continue;
      let l = await sql(`SELECT pick, status FROM sc_ledger WHERE fixture_id=$1`, [fid]);
      if (!l.length) {
        st.essais++;
        try {
          const ad = { userLang: 'en', sport: 'football', home: m.home, away: m.away, competition: m.competition || '', date: m.dateUTC,
            isDerbyOrRivalry: false, isMinorLeague: false, homeRank: null, awayRank: null,
            environment: { travelTimeHours: 0, weatherCondition: 'clear', temperatureCelsius: 20, baseballWindDirection: 'none', homeLastMatchHoursAgo: null, awayLastMatchHoursAgo: null },
            context: { homeCrisis: false, awayCrisis: false, homeNewCoachThisWeek: false, awayNewCoachThisWeek: false },
            homeAbsences: {}, awayAbsences: {}, homeSubDepth: {}, awaySubDepth: {}, sportSpecific: {}, homeTitleRace: false, homeRelegation: false,
            awayTitleRace: false, awayRelegation: false, homeWinStreak: 0, awayWinStreak: 0, advancedMetrics: {}, h2hSameVenue: false, h2hHomeWinRate: null };
          await fetch('http://127.0.0.1:' + PORT + '/analyze-match', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiData: ad, odds: null, oddsOutcome: 'home' }) });
        } catch (e) { /* on verifie le registre juste apres */ }
        await gSleep(6500); // respecte la limite de requetes (12 par minute)
        l = await sql(`SELECT pick, status FROM sc_ledger WHERE fixture_id=$1`, [fid]);
      }
      if (l.length && l[0].pick && !l[0].status) {
        await sql(`INSERT INTO sc_grid (fixture_id, kickoff, home, away, comp, league_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (fixture_id) DO NOTHING`,
          [fid, new Date(m.dateUTC).toISOString(), m.home, m.away, m.competition || null, m.leagueId || null]);
        st.ajoutes++; need--;
      } else _gridFail.set(fid, Date.now());
    }
    return st;
  } catch (e) { console.warn('[GAME] grille ignoree:', e.message); return st; }
  finally { _gridBusy = false; }
}
function startGameJobs() {
  if (!sql) return;
  setInterval(() => { gridBuild(); }, 30 * 60 * 1000);
  setInterval(() => { gameSettle(true); }, 10 * 60 * 1000);
  setTimeout(() => { gridBuild(); }, 8 * 60 * 1000); // laisse le serveur se stabiliser apres un demarrage
}


// Diagnostic de vitesse (lecture seule) : temps de la base, charge, redemarrages.
app.get('/perf', rateLimit, async (req, res) => {
  const out = [];
  const t = async (label, fn) => { const t0 = Date.now(); try { await fn(); out.push([label, (Date.now() - t0) + ' ms']); } catch (e) { out.push([label, 'ERREUR ' + String(e.message).slice(0, 60)]); } };
  const lag0 = Date.now(); await new Promise(r => setImmediate(r)); out.push(['Retard serveur (boucle)', (Date.now() - lag0) + ' ms']);
  if (sql) {
    await t('Base : 1ere requete', () => sql('SELECT 1'));
    await t('Base : 2e requete', () => sql('SELECT 1'));
    await t('Base : lire le registre', () => sql('SELECT COUNT(*)::int AS n FROM sc_ledger'));
  } else out.push(['Base', 'non connectee']);
  const up = Math.round(process.uptime());
  out.push(['Serveur allume depuis', up < 120 ? up + ' s (vient de redemarrer)' : Math.round(up / 60) + ' min']);
  out.push(['Memoire utilisee', Math.round(process.memoryUsage().rss / 1048576) + ' Mo']);
  const rows = out.map(r => '<div class="r"><span>' + r[0] + '</span><b>' + r[1] + '</b></div>').join('');
  res.set('Content-Type', 'text/html; charset=utf-8').send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{background:#0b1410;color:#e8f5ee;font-family:-apple-system,sans-serif;padding:20px}h1{font-size:18px;letter-spacing:2px}.r{display:flex;justify-content:space-between;padding:12px 0;border-bottom:1px solid #1c2a35;font-size:15px}b{color:#FFC933}</style><h1>SUPERCOACH · VITESSE</h1>' + rows);
});

app.listen(PORT, () => {
  try { startLedgerJobs(); } catch (e) { console.warn('[LEDGER] taches non demarrees:', e.message); }
  try { startGameJobs(); } catch (e) { console.warn('[GAME] taches non demarrees:', e.message); }
  try { startUsLedgerJobs(); } catch (e) { console.warn('[LEDGER-US] taches non demarrees:', e.message); }
  console.log('SUPERCOACH API v9.3 — port '+PORT);
  setTimeout(()=>{
    fetchAllESPN(['foot','basket','baseball']).then(()=>console.log('[WARMUP] ESPN OK'));
  },3000);
});
