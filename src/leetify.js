/**
 * ===========================================================================
 *  LEETIFY – die öffentliche CS2-API
 * ===========================================================================
 *
 * Leetify wertet CS2-Matches aus (Rating, Aim, Utility …) und bietet dafür
 * eine öffentliche API: https://api-public-docs.cs-prod.leetify.com/
 *
 * Das Modul ist der einzige Ort, der mit Leetify spricht. Drei Regeln aus den
 * Entwickler-Richtlinien von Leetify gelten hier:
 *
 *   1. **Höchstens 8 Stunden zwischenspeichern.** Antworten liegen nur im
 *      Speicher (Standard 10 Minuten, LEETIFY_CACHE_MIN, gedeckelt auf 8 h)
 *      und landen nie in der Datenbank.
 *   2. **Quelle nennen.** Jede Ansicht trägt „Data Provided by Leetify" und
 *      einen Link „View on Leetify" (siehe csUi.js).
 *   3. **Metriken nicht umrechnen.** Wir zeigen die Werte so, wie Leetify sie
 *      zeigt – nur das Match-Rating wird wie auf leetify.com als ±x,xx
 *      dargestellt.
 *
 * Ein API-Schlüssel ist optional (LEETIFY_API_KEY, zu holen unter
 * https://leetify.com/app/developer) und hebt vor allem die Ratenbegrenzung.
 * Daten gibt es nur für Spieler, die bei Leetify angemeldet sind.
 */

const BASE_URL = process.env.LEETIFY_BASE_URL || 'https://api-public.cs-prod.leetify.com';
const API_KEY = process.env.LEETIFY_API_KEY || '';

const MAX_CACHE_MS = 8 * 60 * 60 * 1000;
const CACHE_MS = Math.min(
  MAX_CACHE_MS,
  Math.max(0, Number(process.env.LEETIFY_CACHE_MIN || '10')) * 60 * 1000,
);

/** Fehler mit einem Grund, den die Ansicht in Worte fassen kann. */
class LeetifyError extends Error {
  constructor(reason, message, status = 0) {
    super(message);
    this.reason = reason;   // 'not_found' | 'rate_limited' | 'unavailable'
    this.status = status;
  }
}

const cache = new Map();

/** Späte Bindung (§8), damit Tests einen eigenen fetch einsetzen können. */
let fetchImpl = (...args) => fetch(...args);
function setFetch(fn) { fetchImpl = fn; cache.clear(); }

async function request(path, query = {}, now = Date.now()) {
  const url = new URL(path, BASE_URL);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  const key = url.toString();

  const hit = cache.get(key);
  if (hit && hit.until > now) return hit.data;
  // Abgelaufenes wird gelöscht, nicht bloß überschrieben (Richtlinie 1).
  for (const [k, v] of cache) if (v.until <= now) cache.delete(k);

  const headers = { Accept: 'application/json' };
  if (API_KEY) headers._leetify_key = API_KEY;

  let res;
  try {
    res = await fetchImpl(key, { headers, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new LeetifyError('unavailable', `Leetify nicht erreichbar: ${err.message}`);
  }
  if (res.status === 404) throw new LeetifyError('not_found', 'Nicht bei Leetify gefunden', 404);
  if (res.status === 429) throw new LeetifyError('rate_limited', 'Leetify bremst gerade', 429);
  if (!res.ok) throw new LeetifyError('unavailable', `Leetify antwortet ${res.status}`, res.status);

  const data = await res.json();
  if (CACHE_MS > 0) cache.set(key, { data, until: now + CACHE_MS });
  return data;
}

/** Profil mit Ratings, Rängen und den letzten Matches. */
function getProfile(steamId) {
  return request('/v3/profile', { steam64_id: steamId });
}

/** Alle Spieler eines Matches mit ihren Werten. */
function getMatch(gameId) {
  return request(`/v2/matches/${encodeURIComponent(gameId)}`);
}

/**
 * Liest eine Steam64-ID aus dem, was Spieler so einfügen: die nackte ID, ein
 * Steam-Profil-Link oder ein Leetify-Profil-Link.
 *
 * Kurz-URLs (steamcommunity.com/id/name) lassen sich ohne Steam-API-Schlüssel
 * nicht auflösen – dafür gibt es `{ vanity: true }`, damit die Ansicht
 * erklären kann, wo man die lange ID findet.
 */
function parseSteamId(input) {
  const text = String(input ?? '').trim();
  const id = text.match(/(?:^|\/|=)(7656119\d{10})(?:\/|$|\?|&)/) || text.match(/^(7656119\d{10})$/);
  if (id) return { steamId: id[1] };
  if (/steamcommunity\.com\/id\//i.test(text)) return { vanity: true };
  return {};
}

/** Link auf ein Match bei Leetify. */
const matchUrl = (gameId) => `https://leetify.com/app/match-details/${gameId}`;
/** Link auf ein Profil bei Leetify. */
const profileUrl = (steamId) => `https://leetify.com/app/profile/${steamId}`;

module.exports = {
  BASE_URL, CACHE_MS, MAX_CACHE_MS, LeetifyError,
  request, getProfile, getMatch, parseSteamId, matchUrl, profileUrl, setFetch,
  hasKey: () => Boolean(API_KEY),
};
