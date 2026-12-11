const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

/*
 * Wohin die Datenbank schreibt.
 *
 * Standard ist `data/` neben dem Projekt – die echte Spieldatenbank. Über
 * `DATA_DIR` lässt sich das umlenken, und genau das brauchen Tests und
 * Messläufe: Sie legten bisher ihre Welten in derselben Datei ab wie der
 * laufende Bot. Bei 2.253 Welten, von denen zwei echt sind, ist die Datei auf
 * 60 MB gewachsen – und weil SQLite jede Schreiboperation auf die Platte
 * zwingt, wurde ein Messlauf dadurch von Sekunden auf Minuten gebremst
 * (gemessen: 11 Minuten Laufzeit, davon 30 Sekunden Rechnen).
 */
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'shop.db'));

// WAL macht gleichzeitige Lese-/Schreibzugriffe robuster.
db.exec('PRAGMA journal_mode = WAL');

/*
 * Wie oft auf die Platte gewartet wird.
 *
 * `FULL` (der Standard) erzwingt bei JEDEM Schreibvorgang ein fsync. Im
 * Zusammenspiel mit WAL ist `NORMAL` der übliche und sichere Kompromiss: Ein
 * Absturz des Prozesses kostet nichts, nur ein Stromausfall im falschen
 * Moment könnte die letzte Transaktion kosten.
 *
 * Für Wegwerf-Datenbanken (Tests, Messläufe – erkennbar an `DATA_DIR`) fällt
 * die Wartezeit ganz weg. Der Unterschied ist nicht kosmetisch: Ein Messlauf
 * brauchte damit 6 Sekunden statt 11 Minuten, bei 30 Sekunden Rechenzeit –
 * der Rest war reines Warten auf die Platte.
 */
db.exec(`PRAGMA synchronous = ${process.env.DATA_DIR ? 'OFF' : 'NORMAL'}`);
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    name        TEXT    NOT NULL,
    price       INTEGER NOT NULL,
    description TEXT    NOT NULL DEFAULT '',
    emoji       TEXT    NOT NULL DEFAULT '',
    stock       INTEGER,                       -- NULL = unbegrenzter Vorrat
    created_by  TEXT    NOT NULL,
    created_at  INTEGER NOT NULL
  );

  -- Verhindert zwei Artikel mit gleichem Namen auf demselben Server.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_guild_name
    ON items (guild_id, lower(name));

  CREATE TABLE IF NOT EXISTS inventory (
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    item_id  INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    quantity INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, item_id)
  );

  -- Gebrauchtmarkt: von Spielern eingestellte Autos.
  -- Das Auto liegt währenddessen NICHT in der Garage des Verkäufers,
  -- damit es nicht doppelt verkauft werden kann.
  CREATE TABLE IF NOT EXISTS listings (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    seller_id  TEXT    NOT NULL,
    price      INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_listings_guild ON listings (guild_id, price);
`);

// Migration: Spalten nachrüsten, ohne bestehende Daten zu verlieren.
const existing = new Set(db.prepare('PRAGMA table_info(items)').all().map((c) => c.name));
for (const [column, definition] of [
  ['brand', "TEXT NOT NULL DEFAULT ''"],        // z.B. "Ferrari"
  ['image_url', "TEXT NOT NULL DEFAULT ''"],    // Foto für die Anzeige
  ['attribution', "TEXT NOT NULL DEFAULT ''"],  // Lizenz + Urheber des Fotos
  // Trennt die Shops: 'car', 'gear' oder 'property'.
  ['kind', "TEXT NOT NULL DEFAULT 'car'"],
  // Nur bei Immobilien: Stellplätze und Tagesmiete (0 = nicht mietbar).
  ['garage', 'INTEGER NOT NULL DEFAULT 0'],
  ['rent', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  if (!existing.has(column)) db.exec(`ALTER TABLE items ADD COLUMN ${column} ${definition}`);
}

// Mietverhältnisse: ein Spieler mietet höchstens eine Immobilie gleichzeitig.
db.exec(`
  CREATE TABLE IF NOT EXISTS rentals (
    guild_id     TEXT    NOT NULL,
    user_id      TEXT    NOT NULL,
    item_id      INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    started_at   INTEGER NOT NULL,
    paid_through INTEGER NOT NULL,   -- bis zu diesem Zeitpunkt ist die Miete bezahlt
    paid_total   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  );

  -- Von Spielern angebotene Mietobjekte. Ob eines belegt ist, steht in
  -- rentals – so bleibt das Angebot nach einer Kündigung bestehen.
  CREATE TABLE IF NOT EXISTS rent_offers (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    landlord_id TEXT    NOT NULL,
    price       INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    UNIQUE (guild_id, landlord_id, item_id)
  );

  -- Wer zu viele Autos für seine Stellplätze hat, bekommt eine Frist.
  -- Läuft sie ab, werden Fahrzeuge zwangsverkauft.
  CREATE TABLE IF NOT EXISTS capacity_grace (
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    since    INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);

// Zustand nachrüsten: 0–100. Gilt pro Besitzeintrag – bei Autos ist die
// Menge deshalb immer 1, damit jeder Wagen seinen eigenen Zustand hat.
const inventoryColumns = new Set(
  db.prepare('PRAGMA table_info(inventory)').all().map((c) => c.name));
if (!inventoryColumns.has('condition')) {
  db.exec('ALTER TABLE inventory ADD COLUMN condition INTEGER NOT NULL DEFAULT 100');
}

// Inserate müssen den Zustand mitführen: das Auto liegt in Treuhand und ist
// währenddessen nicht mehr im Inventar hinterlegt.
const listingColumns = new Set(
  db.prepare('PRAGMA table_info(listings)').all().map((c) => c.name));
if (!listingColumns.has('condition')) {
  db.exec('ALTER TABLE listings ADD COLUMN condition INTEGER NOT NULL DEFAULT 100');
}

// Anzeigen privater Anbieter ("NPCs"). Sie gehören niemandem, laufen ab und
// werden bei Bedarf nachgefüllt – deshalb eine eigene Tabelle statt listings.
db.exec(`
  CREATE TABLE IF NOT EXISTS npc_listings (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    kind       TEXT    NOT NULL,          -- 'car' | 'property'
    mode       TEXT    NOT NULL,          -- 'sale' | 'rent'
    seller     TEXT    NOT NULL,
    note       TEXT    NOT NULL DEFAULT '',
    price      INTEGER NOT NULL,
    condition  INTEGER NOT NULL DEFAULT 100,
    deal       TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_npc_guild ON npc_listings (guild_id, kind, expires_at);

  -- Wann zuletzt geprüft wurde, ob neue Anzeigen eingegangen sind.
  -- Ohne das würde der Markt bei jedem Öffnen sofort wieder aufgefüllt.
  CREATE TABLE IF NOT EXISTS npc_spawn (
    guild_id   TEXT    NOT NULL,
    kind       TEXT    NOT NULL,
    last_spawn INTEGER NOT NULL,
    PRIMARY KEY (guild_id, kind)
  );
`);

// Postfach: Kaufangebote, Verkaufsmeldungen und Rechnungen.
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    type       TEXT    NOT NULL,          -- 'offer' | 'sold' | 'bill' | 'info'
    title      TEXT    NOT NULL,
    body       TEXT    NOT NULL DEFAULT '',
    sender     TEXT    NOT NULL DEFAULT '',
    amount     INTEGER NOT NULL DEFAULT 0,
    item_id    INTEGER,                   -- Bezug auf einen Artikel, optional
    listing_id INTEGER,                   -- bei Kaufangeboten
    created_at INTEGER NOT NULL,
    expires_at INTEGER,                   -- Angebote verfallen
    read_at    INTEGER,
    resolved   TEXT                       -- 'accepted' | 'declined' | 'paid' | 'expired'
  );
  CREATE INDEX IF NOT EXISTS idx_messages_user
    ON messages (guild_id, user_id, resolved, created_at);
`);

// Wann zuletzt geprüft wurde, ob sich für ein Inserat jemand interessiert.
const listingCols2 = new Set(
  db.prepare('PRAGMA table_info(listings)').all().map((c) => c.name));
if (!listingCols2.has('checked_at')) {
  db.exec('ALTER TABLE listings ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0');
}

// Laufende Blackjack-Runden. Der Zustand (Schuh, Hände) ist zu groß für eine
// Button-ID, deshalb hier abgelegt. Höchstens eine aktive Runde pro Spieler.
db.exec(`
  CREATE TABLE IF NOT EXISTS casino_games (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    bet        INTEGER NOT NULL,
    shoe       TEXT    NOT NULL,
    player     TEXT    NOT NULL,
    dealer     TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);

// Wann zuletzt geprüft wurde, was auf der Straße steht.
db.exec(`
  CREATE TABLE IF NOT EXISTS street_watch (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    last_check INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);

// Spielerstatistik: Erfahrung (XP) sowie kumulierte Ein- und Ausgaben.
// XP entsteht bei jeder echten Geldbuchung (siehe src/level.js), Ein-/Ausgaben
// füttern das Leaderboard. Wer je Geld bewegt hat, hat hier eine Zeile –
// diese Tabelle ist damit zugleich die Teilnehmerliste der Rangliste.
// tagline ist der frei setzbare Angeber-Spruch fürs Profil.
db.exec(`
  CREATE TABLE IF NOT EXISTS player_stats (
    guild_id      TEXT    NOT NULL,
    user_id       TEXT    NOT NULL,
    xp            INTEGER NOT NULL DEFAULT 0,
    income_total  INTEGER NOT NULL DEFAULT 0,
    expense_total INTEGER NOT NULL DEFAULT 0,
    tagline       TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (guild_id, user_id)
  );
`);

/*
 * Von Hand gelöschte Katalog-Artikel.
 *
 * Der Abgleich beim Start trägt alles nach, was im Katalog steht und im Shop
 * fehlt (siehe seed.js). Ohne diese Liste käme ein Artikel, den ein Admin
 * bewusst entfernt hat, beim nächsten Neustart zurück. Gemerkt wird nur der
 * Name – Preise und Beschreibungen sind egal, es geht um „will ich nicht".
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_removed (
    guild_id TEXT    NOT NULL,
    kind     TEXT    NOT NULL,
    name_key TEXT    NOT NULL,
    at       INTEGER NOT NULL,
    PRIMARY KEY (guild_id, kind, name_key)
  );
`);

/*
 * Wer zuletzt auf dem Treppchen stand (Plätze 1–3 der Reichsten).
 *
 * Gebraucht für die Glückwunsch-Meldung: Ohne diesen Merker wüsste niemand,
 * ob sich etwas geändert hat – und der Bot würde bei jedem Blick in die
 * Rangliste dieselbe Meldung erneut absetzen.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS podium (
    guild_id TEXT    NOT NULL,
    rank     INTEGER NOT NULL,
    user_id  TEXT    NOT NULL,
    worth    INTEGER NOT NULL DEFAULT 0,
    at       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, rank)
  );
`);


/*
 * CS2-Auswertungen über Leetify (src/cs.js).
 *
 * Gemerkt wird NUR, wer welche Steam-ID verknüpft hat und welches Match zuletzt
 * gemeldet wurde – keine Statistiken. Leetifys API-Regeln verbieten, ihre Daten
 * länger als 8 Stunden vorzuhalten; die Match-ID ist bloß ein Merker gegen
 * doppelte Meldungen.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS cs_links (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    steam_id   TEXT    NOT NULL,
    last_match TEXT,
    linked_at  INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);

/*
 * Erfolge.
 *
 * Zwei Tabellen, obwohl es um dieselbe Sache geht – und genau darin liegt der
 * Trick. `achievements` hält fest, wer was hat. `achievement_firsts` hat den
 * Erfolg im PRIMÄRSCHLÜSSEL und kann deshalb je Welt nur EINE Zeile
 * aufnehmen: Damit entscheidet die Datenbank, wer der Erste war, und nicht
 * eine Prüfung im Code, die zwei gleichzeitige Spieler beide bestehen würden.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS achievements (
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    ach_id   TEXT    NOT NULL,
    at       INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, ach_id)
  );

  CREATE TABLE IF NOT EXISTS achievement_firsts (
    guild_id TEXT    NOT NULL,
    ach_id   TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    at       INTEGER NOT NULL,
    PRIMARY KEY (guild_id, ach_id)
  );
`);

/*
 * Wie oft jemand welche Aktivität gemacht hat.
 *
 * Daraus entsteht der automatische Titel im Profil ("Ganove", "Angler" …).
 * Gezählt wird die HÄUFIGKEIT, nicht der Verdienst: Was eine Aktivität
 * einbringt, ist quer über die Spielarten nicht vergleichbar – ein
 * Aktienverkauf bucht den ganzen Erlös, eine Schicht nur den Lohn. Die Zahl
 * der Male dagegen ist überall dasselbe.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS player_activity (
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    kind     TEXT    NOT NULL,
    count    INTEGER NOT NULL DEFAULT 0,
    last_at  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id, kind)
  );
`);

// Storage-Wars-Auktion (serverweit): eine Runde besteht aus mehreren Losen,
// die nacheinander live gehen. Zustand liegt komplett in der DB, damit die
// Auktion auch nach einem Neustart weiterläuft und faul abgerechnet werden kann.
db.exec(`
  CREATE TABLE IF NOT EXISTS storage_rounds (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    started_at INTEGER NOT NULL,
    ends_at    INTEGER NOT NULL,
    size       INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rounds_guild ON storage_rounds (guild_id, ends_at);

  -- Ein Los = eine Garage. seq bestimmt die Reihenfolge; opens_at/ends_at
  -- staffeln, welche Garage gerade live ist. contents ist der versteckte
  -- Inhalt als JSON, value der Gesamtwert V (fürs Reveal & den No-Faucet-Test).
  CREATE TABLE IF NOT EXISTS storage_lots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    round_id    INTEGER NOT NULL,
    seq         INTEGER NOT NULL,
    tier        TEXT    NOT NULL,
    seller      TEXT    NOT NULL DEFAULT '',
    hint        TEXT    NOT NULL DEFAULT '',
    peek        TEXT    NOT NULL DEFAULT '',
    start_price INTEGER NOT NULL,
    top_bid     INTEGER NOT NULL DEFAULT 0,
    top_bidder  TEXT,
    contents    TEXT    NOT NULL,
    value       INTEGER NOT NULL,
    status      TEXT    NOT NULL DEFAULT 'open',   -- open|closing|sold|unsold|void
    opens_at    INTEGER NOT NULL,
    ends_at     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_lots_guild ON storage_lots (guild_id, status, ends_at);

  -- Ersteigerte Fundstücke. Bleiben in der Sammlung, bis sie beim Hehler
  -- verkauft werden – behalten (sammeln) ist der Standard.
  CREATE TABLE IF NOT EXISTS storage_loot (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    name     TEXT    NOT NULL,
    value    INTEGER NOT NULL,
    lot_id   INTEGER,
    found_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_loot_user ON storage_loot (guild_id, user_id, found_at);

  -- Ersteigerte, aber NOCH VERSCHLOSSENE Garagen. Der Inhalt bleibt versteckt,
  -- bis der Spieler die Garage aktiv öffnet (dann wird contents aufgelöst).
  CREATE TABLE IF NOT EXISTS storage_garages (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    label    TEXT    NOT NULL,
    price    INTEGER NOT NULL,
    contents TEXT    NOT NULL,
    value    INTEGER NOT NULL,
    won_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_garages_user ON storage_garages (guild_id, user_id, won_at);
`);

// Fluxer-Menüs: Welche Reaktion einer Nachricht löst welche Aktion aus.
// Fluxer kennt keine Buttons, also merken wir uns die Zuordnung hier – dadurch
// funktionieren offene Menüs auch nach einem Neustart weiter (wie die
// zustandslosen Button-IDs im Discord-Original, ARCHITEKTUR §6).
db.exec(`
  CREATE TABLE IF NOT EXISTS fluxer_views (
    message_id TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    channel_id TEXT NOT NULL DEFAULT '',
    mapping    TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

// Börse: Kurse, Depots und Schlagzeilen.
//
// Die Kurse gehören der WELT, nicht dem Spieler – alle sehen dieselben. Sie
// werden faul fortgeschrieben (siehe wallstreet.js): Beim Öffnen der Börse
// werden die seit dem letzten Mal vergangenen Stunden nachsimuliert.
db.exec(`
  CREATE TABLE IF NOT EXISTS market_prices (
    guild_id  TEXT    NOT NULL,
    symbol    TEXT    NOT NULL,
    price     INTEGER NOT NULL,
    tick      INTEGER NOT NULL,        -- bis hierhin simuliert
    listed_at INTEGER NOT NULL,
    demand_day    TEXT    NOT NULL DEFAULT '',
    demand_today  INTEGER NOT NULL DEFAULT 0,
    demand_ema    REAL    NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, symbol)
  );
`);

/*
 * Nachbeben eines Kurssturzes oder einer Übertreibung (siehe wallstreet.js).
 *
 *   recover_to    Kurs, zu dem es zurückgehen soll (0 = kein Ereignis offen)
 *   recover_until bis zu welchem Takt der Zug wirkt
 *
 * Nur in diesem Fenster ist der Kurs vorhersagbar – der Rest der Zeit bleibt
 * er ein Zufallslauf. Genau das begrenzt, wie viel sich daraus holen lässt.
 *
 * Nachfrage der Spielerfirmen (Firmen Stück 3c, siehe wallstreet.js):
 *
 *   demand_day    Kalendertag (JJJJ-MM-TT), zu dem `demand_today` gehört
 *   demand_today  heute gekaufte Einheiten (nur Lieferanten-Aktien)
 *   demand_ema    geglätteter Tagesdurchschnitt bis zum Vortag (7 Tage)
 *
 * Ältere Datenbanken bekommen die Spalten hier nachgerüstet.
 */
const priceColumns = new Set(
  db.prepare('PRAGMA table_info(market_prices)').all().map((c) => c.name));
for (const [column, definition] of [
  ['recover_to', 'REAL NOT NULL DEFAULT 0'],
  ['recover_until', 'INTEGER NOT NULL DEFAULT 0'],
  ['demand_day', "TEXT NOT NULL DEFAULT ''"],
  ['demand_today', 'INTEGER NOT NULL DEFAULT 0'],
  ['demand_ema', 'REAL NOT NULL DEFAULT 0'],
]) {
  if (!priceColumns.has(column)) {
    db.exec(`ALTER TABLE market_prices ADD COLUMN ${column} ${definition}`);
  }
}

// Zustand des Gesamtmarktes: eine Welt, eine Uhr, eine Stimmung.
// `vol` ist die aktuelle Nervosität (1 = normal) und wandert langsam – daher
// gibt es ruhige Wochen und hektische Tage, statt immer gleich viel Zappeln.
db.exec(`
  CREATE TABLE IF NOT EXISTS market_state (
    guild_id TEXT    PRIMARY KEY,
    vol      REAL    NOT NULL,
    tick     INTEGER NOT NULL
  );
`);

// Kursverlauf für die Anzeige (Sparkline, Tagesveränderung). Alte Ticks
// werden gekappt – niemand braucht den Kurs von vorletzter Woche.
db.exec(`
  CREATE TABLE IF NOT EXISTS market_history (
    guild_id TEXT    NOT NULL,
    symbol   TEXT    NOT NULL,
    tick     INTEGER NOT NULL,
    price    INTEGER NOT NULL,
    PRIMARY KEY (guild_id, symbol, tick)
  );
`);

// Depot: wie viele Stücke jemand hält und was er dafür bezahlt hat.
// `invested` ist die Summe der Kaufpreise OHNE Gebühr – daraus wird der
// Einstandskurs und damit Gewinn/Verlust berechnet.
db.exec(`
  CREATE TABLE IF NOT EXISTS market_holdings (
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    symbol   TEXT    NOT NULL,
    shares   INTEGER NOT NULL,
    invested INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, symbol)
  );
`);

// Schlagzeilen. Sie entstehen NACH einer Bewegung und erklären sie nur –
// eine Vorhersage wäre ein garantierter Gewinn (ARCHITEKTUR §3).
db.exec(`
  CREATE TABLE IF NOT EXISTS market_news (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT    NOT NULL,
    symbol   TEXT    NOT NULL,
    tick     INTEGER NOT NULL,
    headline TEXT    NOT NULL,
    change   REAL    NOT NULL,
    at       INTEGER NOT NULL
  );
`);

// Webhooks der Kanal-Brücke: Damit eine gespiegelte Nachricht drüben mit
// NAME UND AVATAR des Absenders erscheint, wird sie über einen Webhook
// gesendet. Dessen Token gibt es nur EINMAL – beim Anlegen. Fluxer gibt ihn
// beim späteren Abrufen nicht mehr heraus ("fetched webhooks cannot execute"),
// also muss er hier liegen, sonst bräuchte jeder Neustart einen neuen Webhook.
db.exec(`
  CREATE TABLE IF NOT EXISTS relay_webhooks (
    platform   TEXT NOT NULL,          -- 'discord' | 'fluxer'
    channel_id TEXT NOT NULL,
    webhook_id TEXT NOT NULL,
    token      TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (platform, channel_id)
  );
`);

// Paare gespiegelter Nachrichten: Wer auf Discord auf eine Nachricht
// antwortet, meint drüben deren Gegenstück. Ohne dieses Gedächtnis kann die
// Brücke keine Antwort zuordnen. Zwei Wochen reichen – länger antwortet
// niemand; aufgeräumt wird beim Einfügen (§4, kein Scheduler).
db.exec(`
  CREATE TABLE IF NOT EXISTS relay_messages (
    discord_id TEXT PRIMARY KEY,       -- Nachricht auf Discord (Original oder Spiegel)
    fluxer_id  TEXT NOT NULL,          -- ihr Gegenstück auf Fluxer
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_messages_fluxer ON relay_messages (fluxer_id);
  CREATE INDEX IF NOT EXISTS idx_relay_messages_created ON relay_messages (created_at);
`);

// Firmen (Stück 1): Die Kasse ist LOKALER Zustand – Umsatz rein, Löhne raus,
// der Inhaber entnimmt per Buchung. Sie darf ins Minus laufen (Löhne sind
// Verbindlichkeiten); 14 Tage Minus sind die Insolvenz. Siehe company.js.
db.exec(`
  CREATE TABLE IF NOT EXISTS companies (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id       TEXT    NOT NULL,
    owner_id       TEXT    NOT NULL,
    branch         TEXT    NOT NULL,
    name           TEXT    NOT NULL,
    kasse          INTEGER NOT NULL DEFAULT 0,
    auslastung     REAL    NOT NULL DEFAULT 0.3,
    founded_at     INTEGER NOT NULL,
    paid_through   INTEGER NOT NULL,
    negative_since INTEGER NOT NULL DEFAULT 0,
    werbung_until  INTEGER NOT NULL DEFAULT 0,
    pitch_day      TEXT    NOT NULL DEFAULT '',
    pitch_today    INTEGER NOT NULL DEFAULT 0,
    status         TEXT    NOT NULL DEFAULT 'open',
    closed_at      INTEGER NOT NULL DEFAULT 0,
    stufe          INTEGER NOT NULL DEFAULT 0,
    closed_why     TEXT    NOT NULL DEFAULT '',
    news               TEXT    NOT NULL DEFAULT '[]',
    closed_until       INTEGER NOT NULL DEFAULT 0,
    umsatz_boost       REAL    NOT NULL DEFAULT 1,
    umsatz_boost_until INTEGER NOT NULL DEFAULT 0,
    wage_factor        REAL    NOT NULL DEFAULT 1,
    wage_factor_until  INTEGER NOT NULL DEFAULT 0,
    stock              INTEGER NOT NULL DEFAULT 0,   -- Lager: Einheiten (Stück 3a)
    stock_cost         INTEGER NOT NULL DEFAULT 0,   -- … und was sie gekostet haben
    stock_seeded       INTEGER NOT NULL DEFAULT 0,   -- 1 = Lager einmal befüllt (Erstausstattung / Nachrüstung)
    trade_day          TEXT    NOT NULL DEFAULT '',  -- Handel (Stück 3b): Tag der Tageszählung …
    trade_today        INTEGER NOT NULL DEFAULT 0,   -- … gelieferte Einheiten an diesem Tag
    trade_units        INTEGER NOT NULL DEFAULT 0,   -- gelieferte Einheiten gesamt
    trade_profit       INTEGER NOT NULL DEFAULT 0,   -- verdiente Spanne gesamt
    last_payout        INTEGER NOT NULL DEFAULT 0,   -- Anteile (Stück 3c): letzte Ausschüttung je 1000 Anteile
    profit_ema         REAL    NOT NULL DEFAULT 0,   -- Firmenwert (Stück 4): gleitender Tagesgewinn (7 Tage)
    -- … und was seit dem letzten abgerechneten Tag in ECHTZEIT aus der Kasse
    -- ging oder hineinkam (Werbung, Prämie, Vorfall-Kasse). Wird im nächsten
    -- abgerechneten Tag in profit_ema verrechnet und dann auf 0 gesetzt.
    profit_pending     INTEGER NOT NULL DEFAULT 0
  );
  -- Stück 4: mehrere offene Firmen je Spieler. Der frühere eindeutige Index
  -- (eine offene Firma je Inhaber) fällt deshalb weg; gesucht wird weiter
  -- nach (Server, Inhaber, Status).
  DROP INDEX IF EXISTS idx_companies_owner_open;
  CREATE INDEX IF NOT EXISTS idx_companies_owner
    ON companies (guild_id, owner_id, status);
  -- Auf welche Firma sich eine Aktion ohne ausdrückliche ID bezieht: die
  -- zuletzt gewählte oder gegründete. Reiner Komfort – fehlt die Zeile oder
  -- zeigt sie auf eine geschlossene Firma, gilt die älteste offene.
  CREATE TABLE IF NOT EXISTS company_active (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    company_id INTEGER NOT NULL,
    at         INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);
// `companies` ist auf diesem Branch schon vorher live gelaufen – lokale
// Datenbanken haben die Tabelle also unter Umständen noch ohne `closed_why`.
// Wie überall sonst hier: Spalte nachrüsten statt eine Migration zu bauen.
if (!db.prepare('PRAGMA table_info(companies)').all().some((c) => c.name === 'closed_why')) {
  db.exec("ALTER TABLE companies ADD COLUMN closed_why TEXT NOT NULL DEFAULT ''");
}
// Ausbau (Stück 2a): die Stufe hängt an der Firma, die Extras in eigener Tabelle.
if (!db.prepare('PRAGMA table_info(companies)').all().some((c) => c.name === 'stufe')) {
  db.exec('ALTER TABLE companies ADD COLUMN stufe INTEGER NOT NULL DEFAULT 0');
}
// Ereignisse (Stück 2b) und Waren (Stück 3a): Chronik, Schließung, Faktoren und Lager hängen an der Firma.
{
  const have = new Set(db.prepare('PRAGMA table_info(companies)').all().map((c) => c.name));
  for (const [column, definition] of [
    ['news', "TEXT NOT NULL DEFAULT '[]'"],
    ['closed_until', 'INTEGER NOT NULL DEFAULT 0'],
    ['umsatz_boost', 'REAL NOT NULL DEFAULT 1'],
    ['umsatz_boost_until', 'INTEGER NOT NULL DEFAULT 0'],
    ['wage_factor', 'REAL NOT NULL DEFAULT 1'],
    ['wage_factor_until', 'INTEGER NOT NULL DEFAULT 0'],
    // Waren (Stück 3a): Lagerbestand und Einstandswert.
    ['stock', 'INTEGER NOT NULL DEFAULT 0'],
    ['stock_cost', 'INTEGER NOT NULL DEFAULT 0'],
    // 0 = Firma aus der Zeit vor der Erstausstattung: `settle` füllt das Lager einmal ohne
    // Einstand auf und setzt 1; neue Gründungen kommen mit 1 und vollem Lager zur Welt.
    ['stock_seeded', 'INTEGER NOT NULL DEFAULT 0'],
    // Handel (Stück 3b): Tageszählung und Lebenswerte des Spediteurs.
    ['trade_day', "TEXT NOT NULL DEFAULT ''"],
    ['trade_today', 'INTEGER NOT NULL DEFAULT 0'],
    ['trade_units', 'INTEGER NOT NULL DEFAULT 0'],
    ['trade_profit', 'INTEGER NOT NULL DEFAULT 0'],
    // Anteile (Stück 3c): letzte Ausschüttung (Entnahme/Auszahlung) je 1000 Anteile.
    ['last_payout', 'INTEGER NOT NULL DEFAULT 0'],
    // Firmenwert (Stück 4): gleitender Tagesgewinn aus dem Betrieb (EMA über 7
    // Tage, wie die Nachfrage). 0 heißt „noch nichts gemessen" – dann ist die
    // Firma ihre Substanz wert, nicht mehr.
    ['profit_ema', 'REAL NOT NULL DEFAULT 0'],
    // Aufgelaufene Betriebsausgaben aus der Echtzeit (Werbung, Prämie,
    // Vorfall-Kasse), bis der nächste abgerechnete Tag sie in `profit_ema`
    // verrechnet – sonst zählte der Ertragswert nur den Umsatz, den sie kaufen.
    ['profit_pending', 'INTEGER NOT NULL DEFAULT 0'],
  ]) {
    if (!have.has(column)) db.exec(`ALTER TABLE companies ADD COLUMN ${column} ${definition}`);
  }
}
// Handel (Stück 3b): Angebote eines Spediteurs – je Branche ein Anteil am
// NPC-Preis und ein Schalter. Fehlt die Zeile, bietet er die Ware nicht an.
db.exec(`
  CREATE TABLE IF NOT EXISTS company_offers (
    company_id INTEGER NOT NULL,
    branch     TEXT    NOT NULL,
    share      INTEGER NOT NULL CHECK (share BETWEEN 90 AND 100),
    active     INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (company_id, branch)
  );
  -- Der CHECK gilt nur für neu angelegte Tabellen (CREATE TABLE IF NOT EXISTS
  -- ändert eine bestehende dev-Tabelle nicht) – die Anwendung prüft die Spanne
  -- ohnehin in setOffer.
`);
// Firmenanteile (Stück 3c): Halter je Firma (der Inhaber hat keine Zeile – ihm
// gehört, was nicht gehalten wird) und offene Verkaufsangebote. `pending` ist
// die noch nicht abgeholte Ausschüttung, `received` die Summe der abgeholten;
// `cost` der Einstand der gehaltenen Anteile.
db.exec(`
  CREATE TABLE IF NOT EXISTS company_shares (
    company_id INTEGER NOT NULL,
    user_id    TEXT    NOT NULL,
    shares     INTEGER NOT NULL DEFAULT 0,
    cost       INTEGER NOT NULL DEFAULT 0,
    pending    INTEGER NOT NULL DEFAULT 0,
    received   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (company_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS company_share_offers (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    company_id INTEGER NOT NULL,
    seller_id  TEXT    NOT NULL,
    shares     INTEGER NOT NULL,
    price      INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_company_share_offers_guild ON company_share_offers (guild_id, company_id);
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS company_extras (
    company_id INTEGER NOT NULL,
    extra_id   TEXT    NOT NULL,
    bought_at  INTEGER NOT NULL,
    PRIMARY KEY (company_id, extra_id)
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS company_staff (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id  INTEGER NOT NULL,
    kind        TEXT    NOT NULL,
    user_id     TEXT    NOT NULL DEFAULT '',
    name        TEXT    NOT NULL,
    rank        INTEGER NOT NULL DEFAULT 0,
    hired_at    INTEGER NOT NULL,
    shifts      INTEGER NOT NULL DEFAULT 0,
    unpaid_days INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_company_staff_company ON company_staff (company_id);
`);

// Kontoverknüpfung (duo-Branch): Ein Spieler soll auf Discord UND Fluxer
// denselben Fortschritt haben. Dafür wird jede Plattform-Identität auf EIN
// kanonisches Konto abgebildet – siehe src/identity.js.
db.exec(`
  CREATE TABLE IF NOT EXISTS account_links (
    platform   TEXT NOT NULL,          -- 'discord' | 'fluxer'
    user_id    TEXT NOT NULL,          -- ID auf dieser Plattform
    account_id TEXT NOT NULL,          -- kanonisches Konto (= Discord-ID)
    linked_at  INTEGER NOT NULL,
    PRIMARY KEY (platform, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_links_account ON account_links (account_id);

  -- Anzeigenamen je Konto. Auf Fluxer lassen sich Discord-Erwähnungen nicht
  -- darstellen, deshalb wird dort stattdessen der Name gezeigt.
  CREATE TABLE IF NOT EXISTS account_names (
    account_id TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

// ------------------------------------------------------------- STAATSKASSE
// Ein serverweiter Topf, der bei JEDER Geldbuchung mitverdient: 19 % auf
// Ausgaben (Mehrwertsteuer), 40 % auf Einnahmen (Einkommensteuer).
//
// Wichtig: Diese Anteile werden dem Spieler NICHT abgezogen – sie werden aus
// dem Betrag nur berechnet und hier zusätzlich abgelegt. Deshalb ist das kein
// Gelddrucker im Sinne von ARCHITEKTUR §3: aus der Kasse fließt nichts an
// Spieler zurück, sie ist eine reine Senke/Statistik (siehe src/treasury.js).
db.exec(`
  CREATE TABLE IF NOT EXISTS treasury (
    guild_id    TEXT    PRIMARY KEY,
    balance     INTEGER NOT NULL DEFAULT 0,   -- Stand der Kasse
    vat_total   INTEGER NOT NULL DEFAULT 0,   -- davon aus Ausgaben (19 %)
    tax_total   INTEGER NOT NULL DEFAULT 0,   -- davon aus Einnahmen (40 %)
    spend_base  INTEGER NOT NULL DEFAULT 0,   -- Bemessungsgrundlage Ausgaben
    income_base INTEGER NOT NULL DEFAULT 0,   -- Bemessungsgrundlage Einnahmen
    bookings    INTEGER NOT NULL DEFAULT 0,
    started_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  -- Aufteilung auf die Wohnsitzländer der Spieler. Der Welttopf oben bleibt
  -- die Gesamtsumme; hier steht, welcher Staat davon was abbekommen hat.
  -- Buchungen aus der Zeit vor der Aufteilung sind keinem Land zugeordnet –
  -- die Summe der Länder ist deshalb kleiner als der Welttopf.
  CREATE TABLE IF NOT EXISTS treasury_countries (
    guild_id    TEXT    NOT NULL,
    country     TEXT    NOT NULL,          -- '' = Spieler ohne Heimat
    balance     INTEGER NOT NULL DEFAULT 0,
    vat_total   INTEGER NOT NULL DEFAULT 0,
    tax_total   INTEGER NOT NULL DEFAULT 0,
    spend_base  INTEGER NOT NULL DEFAULT 0,
    income_base INTEGER NOT NULL DEFAULT 0,
    bookings    INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, country)
  );

  -- Woher das Geld kommt (Käufe, Arbeit, Börse …). Getrennt nach Art, damit
  -- sich Mehrwert- und Einkommensteuer je Bereich vergleichen lassen.
  CREATE TABLE IF NOT EXISTS treasury_sources (
    guild_id TEXT    NOT NULL,
    source   TEXT    NOT NULL,
    kind     TEXT    NOT NULL,               -- 'vat' | 'tax'
    amount   INTEGER NOT NULL DEFAULT 0,
    base     INTEGER NOT NULL DEFAULT 0,
    bookings INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, source, kind)
  );

  -- Wer wie viel beigetragen hat. Reine Statistik – auch hier zahlt niemand
  -- wirklich etwas, es ist der auf ihn entfallende Anteil.
  CREATE TABLE IF NOT EXISTS treasury_payers (
    guild_id   TEXT    NOT NULL,
    account_id TEXT    NOT NULL,
    amount     INTEGER NOT NULL DEFAULT 0,
    vat        INTEGER NOT NULL DEFAULT 0,
    tax        INTEGER NOT NULL DEFAULT 0,
    bookings   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, account_id)
  );

  -- Die letzten Zuflüsse für die Anzeige. Wird gekappt (siehe LOG_KEEP).
  CREATE TABLE IF NOT EXISTS treasury_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    account_id TEXT    NOT NULL,
    kind       TEXT    NOT NULL,
    base       INTEGER NOT NULL,
    amount     INTEGER NOT NULL,
    source     TEXT    NOT NULL DEFAULT '',
    reason     TEXT    NOT NULL DEFAULT '',
    at         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_treasury_log ON treasury_log (guild_id, id);
`);

// ------------------------------------------------------------- CREATOR
// Vier Plattformen (Twitch, YouTube, Instagram, Twitter) mit je eigenem
// Publikum – eine Zeile je Spieler UND Plattform. Der Zustand ist dauerhaft:
// Reichweite wächst über viele Aktionen und schrumpft, wenn man sie liegen
// lässt (siehe src/creator.js).
//
// `hype`  Form der letzten Aktionen (Momentum)
// `stock` unbezahlte Katalog-Reichweite – YouTube-Videos werden noch tagelang
//         geklickt und über `stock_paid_through` faul abgerechnet (§4).
// `touched_at` letzte Berührung – Aktion ODER Übertrag von einer anderen
//         Plattform. Daran hängt der Verfall: Ohne diesen Zeitstempel würde
//         eine liegengelassene Plattform nie schrumpfen, weil der Verfall
//         erst bei der nächsten Aktion gerechnet wird – Reichweite ließe sich
//         auf einem Kanal parken, den man nie wieder anfasst.
db.exec(`
  CREATE TABLE IF NOT EXISTS creator_channels (
    guild_id           TEXT    NOT NULL,
    user_id            TEXT    NOT NULL,
    platform           TEXT    NOT NULL,
    followers          INTEGER NOT NULL DEFAULT 0,
    subs               INTEGER NOT NULL DEFAULT 0,
    hype               REAL    NOT NULL DEFAULT 1,
    actions            INTEGER NOT NULL DEFAULT 0,
    views_total        INTEGER NOT NULL DEFAULT 0,
    earned_total       INTEGER NOT NULL DEFAULT 0,
    peak_audience      INTEGER NOT NULL DEFAULT 0,
    peak_followers     INTEGER NOT NULL DEFAULT 0,
    last_action_at     INTEGER NOT NULL DEFAULT 0,
    touched_at         INTEGER NOT NULL DEFAULT 0,
    locked_until       INTEGER NOT NULL DEFAULT 0,
    stock              REAL    NOT NULL DEFAULT 0,
    stock_paid_through INTEGER NOT NULL DEFAULT 0,
    last_title         TEXT    NOT NULL DEFAULT '',
    created_at         INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, platform)
  );
  CREATE INDEX IF NOT EXISTS idx_creator_reach
    ON creator_channels (guild_id, platform, followers);
`);

// Spalten nachrüsten, ohne bestehende Kanäle zu verlieren.
const creatorColumns = new Set(
  db.prepare('PRAGMA table_info(creator_channels)').all().map((c) => c.name));
for (const [column, definition] of [
  ['touched_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_title', "TEXT NOT NULL DEFAULT ''"],
  ['locked_until', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  if (!creatorColumns.has(column)) {
    db.exec(`ALTER TABLE creator_channels ADD COLUMN ${column} ${definition}`);
  }
}

// Was sich ein Creator mit sich selbst teilt, nicht mit der Plattform:
// das Tagesbudget an Zeit, der Promo-Schub aus dem letzten Tweet und die
// Community-Bindung (senkt den Schwund überall).
db.exec(`
  CREATE TABLE IF NOT EXISTS creator_state (
    guild_id     TEXT    NOT NULL,
    user_id      TEXT    NOT NULL,
    day          TEXT    NOT NULL DEFAULT '',
    time_used    INTEGER NOT NULL DEFAULT 0,
    boost        REAL    NOT NULL DEFAULT 0,
    boost_until  INTEGER NOT NULL DEFAULT 0,
    community    REAL    NOT NULL DEFAULT 0,
    community_at INTEGER NOT NULL DEFAULT 0,
    fatigue      REAL    NOT NULL DEFAULT 0,
    fatigue_at   INTEGER NOT NULL DEFAULT 0,
    merch_at     INTEGER NOT NULL DEFAULT 0,
    language     TEXT    NOT NULL DEFAULT '',
    language_at  INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);

// Spalten nachrüsten (Erschöpfung und Merch kamen später dazu).
const creatorStateColumns = new Set(
  db.prepare('PRAGMA table_info(creator_state)').all().map((c) => c.name));
for (const [column, definition] of [
  ['fatigue', 'REAL NOT NULL DEFAULT 0'],
  ['fatigue_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['merch_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['language', "TEXT NOT NULL DEFAULT ''"],
  ['language_at', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  if (!creatorStateColumns.has(column)) {
    db.exec(`ALTER TABLE creator_state ADD COLUMN ${column} ${definition}`);
  }
}

// Vorfälle mit Entscheidung: Ein Ereignis liegt offen, bis der Spieler wählt
// oder die Frist abläuft. Zustand gehört in die Datenbank, damit eine offene
// Entscheidung einen Neustart überlebt – sonst wäre Wegklicken die beste
// Strategie.
db.exec(`
  CREATE TABLE IF NOT EXISTS creator_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    kind       TEXT    NOT NULL,            -- ID aus data/decisions.js
    platform   TEXT    NOT NULL DEFAULT '', -- leer = netzwerkweit
    status     TEXT    NOT NULL,            -- open | done | expired
    choice     TEXT    NOT NULL DEFAULT '',
    outcome    TEXT    NOT NULL DEFAULT '',
    effect     TEXT    NOT NULL DEFAULT '', -- angewandte Wirkung als JSON
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER,
    ref_id     INTEGER NOT NULL DEFAULT 0  -- woran der Vorfall hängt (Stück 4: die Firma)
  );
  CREATE INDEX IF NOT EXISTS idx_creator_events
    ON creator_events (guild_id, user_id, status);

  -- Wann zuletzt um einen Vorfall gewürfelt wurde, je Bereich. Die Firma
  -- braucht keine Zeile: sie zählt ihre Tage in company.settle selbst.
  CREATE TABLE IF NOT EXISTS decision_uhr (
    guild_id  TEXT    NOT NULL,
    user_id   TEXT    NOT NULL,
    domain    TEXT    NOT NULL,          -- music | creator
    last_roll INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id, domain)
  );
`);
// Stück 4: Ein Firmen-Vorfall gehört zu EINER Firma – seit es mehrere je
// Spieler gibt, reicht die User-ID nicht mehr. Spalte nachrüsten statt
// Migration (wie überall hier).
if (!db.prepare('PRAGMA table_info(creator_events)').all().some((c) => c.name === 'ref_id')) {
  db.exec('ALTER TABLE creator_events ADD COLUMN ref_id INTEGER NOT NULL DEFAULT 0');
}

// Sponsorenverträge: Eine Marke zahlt für eine vereinbarte Zahl von Beiträgen
// innerhalb einer Frist. Wer liefert, kassiert; wer die Frist reißt, zahlt
// Vertragsstrafe. Angebote verfallen von selbst.
db.exec(`
  CREATE TABLE IF NOT EXISTS creator_deals (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    brand       TEXT    NOT NULL,
    emoji       TEXT    NOT NULL DEFAULT '',
    platform    TEXT    NOT NULL,
    format      TEXT    NOT NULL DEFAULT '',   -- leer = jedes Format zählt
    quota       INTEGER NOT NULL,
    done        INTEGER NOT NULL DEFAULT 0,
    payout      INTEGER NOT NULL,
    penalty     INTEGER NOT NULL DEFAULT 0,
    status      TEXT    NOT NULL,              -- offer|active|done|failed|expired
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    accepted_at INTEGER,
    deadline    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_creator_deals
    ON creator_deals (guild_id, user_id, status);
`);

// Die erste Fassung kannte nur Twitch (Tabelle `channels`, ein Eintrag je
// Spieler). Sie wird nicht gelöscht, sondern beiseitegelegt – falls doch
// irgendwo Daten darin liegen, sind sie nicht weg.
const legacyChannels = db.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'channels'").get();
if (legacyChannels) {
  const cols = new Set(db.prepare('PRAGMA table_info(channels)').all().map((c) => c.name));
  if (!cols.has('platform')) db.exec('ALTER TABLE channels RENAME TO channels_v1');
}

// ---------------------------------------------------------------- MUSIK
// Künstler: Der Zustand ist dauerhaft wie beim Creator, rechnet aber in
// **monatlichen Hörern** statt Followern. `buzz` ist der Vorrat an Abrufen
// aus frischen Veröffentlichungen (klingt schnell ab), `songs` sind
// aufgenommene, noch unveröffentlichte Titel.
db.exec(`
  CREATE TABLE IF NOT EXISTS artists (
    guild_id       TEXT    NOT NULL,
    user_id        TEXT    NOT NULL,
    genre          TEXT    NOT NULL DEFAULT '',
    persona        TEXT    NOT NULL DEFAULT '',   -- face | anon
    listeners      INTEGER NOT NULL DEFAULT 0,
    buzz           REAL    NOT NULL DEFAULT 0,
    songs          INTEGER NOT NULL DEFAULT 0,
    releases       INTEGER NOT NULL DEFAULT 0,
    shows          INTEGER NOT NULL DEFAULT 0,
    streams_total  INTEGER NOT NULL DEFAULT 0,
    earned_total   INTEGER NOT NULL DEFAULT 0,
    peak_listeners INTEGER NOT NULL DEFAULT 0,
    best_chart     INTEGER NOT NULL DEFAULT 0,    -- beste Platzierung (0 = nie)
    hype           REAL    NOT NULL DEFAULT 1,
    last_action_at INTEGER NOT NULL DEFAULT 0,
    -- Je Aktion ein eigener Zeitstempel: Sonst blockierte die kurze Pause
    -- des Studios die lange Pause zwischen zwei Veröffentlichungen.
    last_record_at  INTEGER NOT NULL DEFAULT 0,
    last_release_at INTEGER NOT NULL DEFAULT 0,
    last_show_at    INTEGER NOT NULL DEFAULT 0,
    touched_at     INTEGER NOT NULL DEFAULT 0,
    paid_through   INTEGER NOT NULL DEFAULT 0,
    started_at     INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_artists_reach ON artists (guild_id, listeners);

  -- Plattenverträge. Bisher gibt es nur den Idol-Vertrag (Japan, Südkorea).
  CREATE TABLE IF NOT EXISTS artist_contracts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    kind       TEXT    NOT NULL,
    agency     TEXT    NOT NULL DEFAULT '',
    country    TEXT    NOT NULL DEFAULT '',
    status     TEXT    NOT NULL,              -- offer | active | done | broken | expired
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    signed_at  INTEGER,
    ends_at    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_artist_contracts
    ON artist_contracts (guild_id, user_id, status);
`);

// Eigene Zeitstempel je Aktionsart nachrüsten.
const artistColumns = new Set(
  db.prepare('PRAGMA table_info(artists)').all().map((c) => c.name));
for (const column of ['last_record_at', 'last_release_at', 'last_show_at']) {
  if (!artistColumns.has(column)) {
    db.exec(`ALTER TABLE artists ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
  }
}

// -------------------------------------------------------------- KONTAKTE
// Der Draht zu anderen Künstlern (src/contacts.js). Eine Zeile je Spieler und
// Kontakt, erst ab dem ersten Versuch. `last_move` ist der Zeitpunkt der
// letzten Drahtbewegung – daraus rechnet contacts.js das Abklingen faul aus,
// ohne dafür zu schreiben (§4). `ignored_at` trägt die längere Sperre.
db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    contact_id TEXT    NOT NULL,
    draht      INTEGER NOT NULL DEFAULT 0,
    tries      INTEGER NOT NULL DEFAULT 0,
    yes        INTEGER NOT NULL DEFAULT 0,
    last_try   INTEGER NOT NULL DEFAULT 0,
    last_move  INTEGER NOT NULL DEFAULT 0,
    ignored_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id, contact_id)
  );

  -- Was eine Zusage bringt: EIN Schub je Art, der von der nächsten passenden
  -- Aktion verbraucht (gelesen, angewandt, gelöscht) wird. Kein Stapeln –
  -- deshalb steckt die Art im Primärschlüssel.
  CREATE TABLE IF NOT EXISTS contact_boosts (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    kind       TEXT    NOT NULL,          -- release | creator | show
    factor     REAL    NOT NULL DEFAULT 1,
    extra      REAL    NOT NULL DEFAULT 0,
    until      INTEGER NOT NULL,
    contact_id TEXT    NOT NULL,
    request_id TEXT    NOT NULL,
    PRIMARY KEY (guild_id, user_id, kind)
  );

  -- Ein Beef ist ein Zustand mit eigener Uhr: die Hitze steigt mit jedem
  -- Schlag und kühlt ohne Nachschub ab. Bei 0 wird abgerechnet.
  CREATE TABLE IF NOT EXISTS beefs (
    guild_id    TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    contact_id  TEXT    NOT NULL,
    hitze       REAL    NOT NULL DEFAULT 0,
    runden_ich  INTEGER NOT NULL DEFAULT 0,
    runden_er   INTEGER NOT NULL DEFAULT 0,
    last_hit    INTEGER NOT NULL DEFAULT 0,
    last_cool   INTEGER NOT NULL DEFAULT 0,
    konter_at   INTEGER NOT NULL DEFAULT 0,
    angefangen  INTEGER NOT NULL DEFAULT 0,
    status      TEXT    NOT NULL DEFAULT 'offen',
    bonus_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id, contact_id)
  );

  -- Eine Gegenanfrage: Ein Kontakt meldet sich von sich aus. Höchstens zwei
  -- offene je Konto, jede mit Frist – wer sie verstreichen lässt, zahlt mehr
  -- Draht als wer absagt.
  CREATE TABLE IF NOT EXISTS angebote (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    art        TEXT    NOT NULL,
    contact_id TEXT    NOT NULL,
    erstellt   INTEGER NOT NULL,
    frist      INTEGER NOT NULL,
    status     TEXT    NOT NULL DEFAULT 'offen'   -- offen | an | ab | verfallen
  );
  CREATE INDEX IF NOT EXISTS idx_angebote ON angebote (guild_id, user_id, status);

  -- Ein großes Format ist ein Stundenkonto, das man an Tagen seiner Wahl
  -- füllt – kein Sonderweg um §17 herum.
  CREATE TABLE IF NOT EXISTS projekte (
    guild_id      TEXT    NOT NULL,
    user_id       TEXT    NOT NULL,
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    art           TEXT    NOT NULL,
    contact_id    TEXT    NOT NULL,
    stunden_soll  REAL    NOT NULL,
    stunden_ist   REAL    NOT NULL DEFAULT 0,
    frist         INTEGER NOT NULL,
    status        TEXT    NOT NULL DEFAULT 'offen'  -- offen | fertig | verfallen
  );
  CREATE INDEX IF NOT EXISTS idx_projekte ON projekte (guild_id, user_id, status);

  -- Die Uhr des Zustellwegs: wann zuletzt gewürfelt wurde und wie oft
  -- hintereinander nicht angenommen.
  CREATE TABLE IF NOT EXISTS angebot_uhr (
    guild_id        TEXT    NOT NULL,
    user_id         TEXT    NOT NULL,
    last_roll       INTEGER NOT NULL DEFAULT 0,
    abgelehnt_folge INTEGER NOT NULL DEFAULT 0,
    pause_bis       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  );

  -- 6a: Was zwischen euch war. Eine gekappte Erzählung, KEINE Rechengrundlage:
  -- d_respekt/d_vertrauen stehen nur hier, damit die Ansicht "+18 Vertrauen"
  -- schreiben kann. Die Achsen auf contacts sind die einzige Wahrheit –
  -- deshalb darf diese Liste gekappt werden, ohne dass eine Zahl driftet.
  CREATE TABLE IF NOT EXISTS contact_memory (
    guild_id    TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    contact_id  TEXT    NOT NULL,
    at          INTEGER NOT NULL,
    art         TEXT    NOT NULL,
    detail      TEXT    NOT NULL DEFAULT '',
    d_respekt   INTEGER NOT NULL DEFAULT 0,
    d_vertrauen INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_contact_memory
    ON contact_memory (guild_id, user_id, contact_id, id DESC);
`);

// 6a: Respekt und Vertrauen sind die Wahrheit, `draht` nur noch ihr Mittelwert.
// Die Wanderung setzt beide auf den heutigen Draht – (d+d)/2 = d ohne Rundung,
// am Wanderungstag ist also jeder Draht unverändert. Sie hängt an den gerade
// angelegten Spalten und läuft darum genau einmal.
// Nicht atomar: ADD COLUMN und UPDATE sind zwei Anweisungen. Bricht der Prozess
// genau dazwischen ab, ist `respekt` beim nächsten Start schon da, die Wanderung
// entfällt, und alle Achsen bleiben dauerhaft auf 0. Das Fenster ist winzig und
// folgt dem Muster des Projekts (Spalten nachziehen, dann füllen) – bewusst
// hingenommen, kein Code dafür.
{
  const have = new Set(db.prepare('PRAGMA table_info(contacts)').all().map((c) => c.name));
  const spalten = {
    respekt: 'INTEGER NOT NULL DEFAULT 0',
    vertrauen: 'INTEGER NOT NULL DEFAULT 0',
    boden: 'INTEGER NOT NULL DEFAULT 0',
  };
  const fehlten = Object.keys(spalten).filter((c) => !have.has(c));
  for (const c of fehlten) db.exec(`ALTER TABLE contacts ADD COLUMN ${c} ${spalten[c]}`);
  if (fehlten.includes('respekt')) {
    db.exec('UPDATE contacts SET respekt = draht, vertrauen = draht');
  }
}

// --------------------------------------------------------------- HEISTS
// Ein Ding ist ein Projekt mit Crew: Der Plan gehört dem Anführer, die
// Vorbereitungen erledigt jeder, der dabei ist, und am Ende entscheidet ein
// Wurf. Zustand gehört in die Datenbank – eine halbfertige Planung überlebt
// jeden Neustart (siehe src/heist.js).
db.exec(`
  CREATE TABLE IF NOT EXISTS heists (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    leader_id   TEXT    NOT NULL,
    location    TEXT    NOT NULL,
    status      TEXT    NOT NULL,          -- planning | done | busted | cancelled
    outcome     TEXT    NOT NULL DEFAULT '',
    loot        INTEGER NOT NULL DEFAULT 0,
    chance      REAL    NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    executed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_heists_open ON heists (guild_id, status);

  -- Die Entscheidungen während des Dings: wer wann was gewählt hat.
  CREATE TABLE IF NOT EXISTS heist_calls (
    heist_id INTEGER NOT NULL,
    stage    INTEGER NOT NULL,
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    scene    TEXT    NOT NULL,
    option   TEXT    NOT NULL,
    odds     REAL    NOT NULL DEFAULT 0,
    loot     REAL    NOT NULL DEFAULT 0,
    at       INTEGER NOT NULL,
    PRIMARY KEY (heist_id, stage)
  );

  CREATE TABLE IF NOT EXISTS heist_crew (
    heist_id  INTEGER NOT NULL,
    guild_id  TEXT    NOT NULL,
    user_id   TEXT    NOT NULL,
    joined_at INTEGER NOT NULL,
    share     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (heist_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_heist_crew_user ON heist_crew (guild_id, user_id);

  CREATE TABLE IF NOT EXISTS heist_preps (
    heist_id INTEGER NOT NULL,
    prep     TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    done_at  INTEGER NOT NULL,
    PRIMARY KEY (heist_id, prep)
  );

  -- Fahndung und Knast hängen am Spieler, nicht am Ding.
  CREATE TABLE IF NOT EXISTS criminals (
    guild_id     TEXT    NOT NULL,
    user_id      TEXT    NOT NULL,
    heat         REAL    NOT NULL DEFAULT 0,
    heat_at      INTEGER NOT NULL DEFAULT 0,
    jailed_until INTEGER NOT NULL DEFAULT 0,
    heists       INTEGER NOT NULL DEFAULT 0,
    busted       INTEGER NOT NULL DEFAULT 0,
    loot_total   INTEGER NOT NULL DEFAULT 0,
    last_heist_at INTEGER NOT NULL DEFAULT 0,
    last_prep_at  INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);

/*
 * Wann der nächste Coup frühestens möglich ist.
 *
 * Früher hing die Sperre an EINER Zahl für alle sieben Ziele – auf drei Tage
 * gesetzt hätte sie auch den Spätkauf mit 3.000 Beute drei Tage gesperrt und
 * damit den Einstieg abgewürgt. Jetzt bringt jedes Ziel seine eigene Sperre
 * mit (`cooldownH` in data/heists.js). Weil die Fahndungsakte nicht weiß,
 * WELCHES Ding zuletzt lief, steht hier direkt der Zeitpunkt.
 *
 * Bestandszeilen stehen auf 0; heist.js fällt für sie auf die alte Rechnung
 * `last_heist_at + 12 h` zurück, damit durch das Update niemand eine laufende
 * Sperre verliert.
 */
const criminalCols = new Set(
  db.prepare('PRAGMA table_info(criminals)').all().map((c) => c.name));
if (!criminalCols.has('cooldown_until')) {
  db.exec('ALTER TABLE criminals ADD COLUMN cooldown_until INTEGER NOT NULL DEFAULT 0');
}

// ---------------------------------------------------------------- WALLET
// Eigene Wirtschaft (Fluxer-Branch): Auf Fluxer gibt es kein UnbelievaBoat,
// deshalb liegt das Geld hier. Struktur bewusst wie bei UnbelievaBoat –
// Bargeld und Bank getrennt –, damit src/unb.js ein reiner Austausch bleibt
// und die gesamte Spiellogik unverändert weiterläuft.
db.exec(`
  CREATE TABLE IF NOT EXISTS wallets (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    cash       INTEGER NOT NULL DEFAULT 0,
    bank       INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );

  -- Ersetzt das UnbelievaBoat-Transaktionslog: jede Buchung mit Grund.
  CREATE TABLE IF NOT EXISTS wallet_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    amount     INTEGER NOT NULL,
    reason     TEXT    NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wallet_log ON wallet_log (guild_id, user_id, created_at);

  -- Cooldowns für wiederkehrende Einkommensbefehle (!daily …).
  CREATE TABLE IF NOT EXISTS income_claims (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    kind       TEXT    NOT NULL,
    claimed_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, kind)
  );
`);

// Heimat: In welchem Land der Spieler lebt und wie oft er schon umgezogen
// ist. Beides hängt am Spieler, nicht am Kanal – der Umzug betrifft ja auch
// Wohnung und Stellplätze (siehe src/home.js).
const homeColumns = new Set(
  db.prepare('PRAGMA table_info(player_stats)').all().map((c) => c.name));
for (const [column, definition] of [
  ['home_country', "TEXT NOT NULL DEFAULT ''"],
  ['moves', 'INTEGER NOT NULL DEFAULT 0'],
  ['home_at', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  if (!homeColumns.has(column)) {
    db.exec(`ALTER TABLE player_stats ADD COLUMN ${column} ${definition}`);
  }
}

// In welchem Land ein Besitz steht. Immobilien im Ausland bleiben dein
// Eigentum und behalten ihren Wert – Wohnen und Parken kann man darin aber
// nicht mehr, wenn man weggezogen ist. Leer = "war schon immer da", zählt
// deshalb als Inland (Bestandsdaten).
const inventoryCountry = new Set(
  db.prepare('PRAGMA table_info(inventory)').all().map((c) => c.name));
if (!inventoryCountry.has('country')) {
  db.exec("ALTER TABLE inventory ADD COLUMN country TEXT NOT NULL DEFAULT ''");
}

// Zuletzt gesehene Patchnotes-Version nachrüsten ('' = noch nie welche gesehen).
const statsColumns = new Set(
  db.prepare('PRAGMA table_info(player_stats)').all().map((c) => c.name));
if (!statsColumns.has('seen_version')) {
  db.exec("ALTER TABLE player_stats ADD COLUMN seen_version TEXT NOT NULL DEFAULT ''");
}

/*
 * Der laufende Durchlauf eines Dings (siehe heist.js).
 *
 *   stage     welche Szene gerade dran ist (0 = läuft nicht)
 *   stages    wie viele es insgesamt sind
 *   turn_id   wer entscheiden muss
 *   turn_at   seit wann – danach darf die Crew einspringen
 *   scenes    die ausgewürfelten Szenen dieses Durchlaufs (kommagetrennt)
 *   odds_mod  aufsummierter Aufschlag auf die Erfolgschance
 *   loot_mod  aufsummierter Aufschlag auf die Beute
 */
const heistColumns = new Set(
  db.prepare('PRAGMA table_info(heists)').all().map((c) => c.name));
for (const [column, definition] of [
  ['stage', 'INTEGER NOT NULL DEFAULT 0'],
  ['stages', 'INTEGER NOT NULL DEFAULT 0'],
  ['turn_id', "TEXT NOT NULL DEFAULT ''"],
  ['turn_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['scenes', "TEXT NOT NULL DEFAULT ''"],
  ['odds_mod', 'REAL NOT NULL DEFAULT 0'],
  ['loot_mod', 'REAL NOT NULL DEFAULT 0'],
  ['heat_mod', 'REAL NOT NULL DEFAULT 0'],
]) {
  if (!heistColumns.has(column)) {
    db.exec(`ALTER TABLE heists ADD COLUMN ${column} ${definition}`);
  }
}

/*
 * Auktionshaus: Schätzung des Auktionators und die bereits gewährte
 * Verlängerung (Anti-Snipe, siehe storage.js).
 */
const lotColumns = new Set(
  db.prepare('PRAGMA table_info(storage_lots)').all().map((c) => c.name));
for (const [column, definition] of [
  ['estimate', 'INTEGER NOT NULL DEFAULT 0'],
  ['extended', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  if (!lotColumns.has(column)) {
    db.exec(`ALTER TABLE storage_lots ADD COLUMN ${column} ${definition}`);
  }
}

// Selbst gewählter Titel: '' = automatisch (häufigste Aktivität),
// 'none' = keiner, sonst die Kennung der Aktivität (siehe activity.js).
if (!statsColumns.has('title')) {
  db.exec("ALTER TABLE player_stats ADD COLUMN title TEXT NOT NULL DEFAULT ''");
}

// Seltenheit & Zustand an Fundstücken nachrüsten (für Anzeige/Flex).
const lootColumns = new Set(
  db.prepare('PRAGMA table_info(storage_loot)').all().map((c) => c.name));
for (const [column, definition] of [
  ['rarity', "TEXT NOT NULL DEFAULT ''"],
  ['condition', "TEXT NOT NULL DEFAULT ''"],
]) {
  if (!lootColumns.has(column)) db.exec(`ALTER TABLE storage_loot ADD COLUMN ${column} ${definition}`);
}

// Vermieter nachrüsten ('' = Markt/NPC).
const rentalColumns = new Set(
  db.prepare('PRAGMA table_info(rentals)').all().map((c) => c.name));
if (!rentalColumns.has('landlord_id')) {
  db.exec("ALTER TABLE rentals ADD COLUMN landlord_id TEXT NOT NULL DEFAULT ''");
}
// Der vereinbarte Tagespreis. Bei Spieler-Vermietung weicht er vom
// Katalogwert ab – ohne diese Spalte würde die falsche Miete abgebucht.
if (!rentalColumns.has('price')) {
  db.exec('ALTER TABLE rentals ADD COLUMN price INTEGER NOT NULL DEFAULT 0');
}
// Anzeigename bei NPC-Mietern (leer = Spieler-Mieter).
if (!rentalColumns.has('tenant_name')) {
  db.exec("ALTER TABLE rentals ADD COLUMN tenant_name TEXT NOT NULL DEFAULT ''");
}

// Prüfzeitpunkt für Mietangebote: wann zuletzt geschaut wurde, ob ein
// NPC-Mieter ein- oder auszieht. Ohne das würde jedes Öffnen neu würfeln.
const offerColumns = new Set(
  db.prepare('PRAGMA table_info(rent_offers)').all().map((c) => c.name));
if (!offerColumns.has('checked_at')) {
  db.exec('ALTER TABLE rent_offers ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0');
}

// Anstellungen: wer arbeitet gerade wo.
db.exec(`
  CREATE TABLE IF NOT EXISTS employment (
    guild_id     TEXT    NOT NULL,
    user_id      TEXT    NOT NULL,
    job_id       TEXT    NOT NULL,
    hired_at     INTEGER NOT NULL,
    last_work_at INTEGER NOT NULL DEFAULT 0,
    shifts       INTEGER NOT NULL DEFAULT 0,
    earned       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  );
`);

// Tageszähler nachrüsten (Schichtbegrenzung pro Tag).
const employmentColumns = new Set(
  db.prepare('PRAGMA table_info(employment)').all().map((c) => c.name));
for (const [column, definition] of [
  ['work_day', "TEXT NOT NULL DEFAULT ''"],        // z.B. "2026-07-20"
  ['shifts_today', 'INTEGER NOT NULL DEFAULT 0'],
  // Beförderungen werden gewürfelt, nicht erreicht – der Rang muss also
  // gespeichert werden. `rank_at` merkt sich die Schichtzahl beim letzten
  // Aufstieg; daraus ergibt sich die wachsende Chance (siehe ranks.js).
  ['rank', 'INTEGER NOT NULL DEFAULT 0'],
  ['rank_at', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  if (!employmentColumns.has(column)) {
    db.exec(`ALTER TABLE employment ADD COLUMN ${column} ${definition}`);
  }
}

// 5 pro Seite: so passen die Kauf-Buttons in genau eine Discord-Zeile.
const PAGE_SIZE = 5;

/*
 * Woran ein Vorfall hängt, als SQL-Bedingung.
 *
 * Die Sperre „höchstens einer gleichzeitig" galt bisher über alle Bereiche:
 * Wer ein Creator-Drama hatte, bekam kein Musik-Drama obendrauf. Seit der
 * Tageswurf dazukommt, ist das zu scharf – drei Bereiche würden sich
 * gegenseitig aushungern. Jeder Bereich bekommt deshalb seine eigene Sperre.
 *
 * Abgeleitet wird der Bereich aus der VORHANDENEN Spalte `platform` – kein
 * Schema-Update: 'music' und 'company' tragen ihren Namen dort, alles andere
 * ist Creator (eine Plattform-ID oder leer = netzwerkweit).
 */
const EVENT_DOMAIN_SQL = {
  music: "platform = 'music'",
  company: "platform = 'company'",
  creator: "platform NOT IN ('music', 'company')",
};

/** Gibt es diesen Bereich? (`null` und Unsinn sind keiner) */
const istBereich = (domain) => Object.hasOwn(EVENT_DOMAIN_SQL, String(domain));

const stmt = {
  listItems: db.prepare(
    `SELECT * FROM items WHERE guild_id = ? AND kind = ?
     ORDER BY price ASC, name ASC LIMIT ? OFFSET ?`),
  countItems: db.prepare('SELECT COUNT(*) AS n FROM items WHERE guild_id = ? AND kind = ?'),
  listItemsByBrand: db.prepare(
    `SELECT * FROM items WHERE guild_id = ? AND kind = ? AND brand = ?
     ORDER BY price ASC, name ASC LIMIT ? OFFSET ?`),
  countItemsByBrand: db.prepare(
    'SELECT COUNT(*) AS n FROM items WHERE guild_id = ? AND kind = ? AND brand = ?'),
  listBrands: db.prepare(
    `SELECT brand, COUNT(*) AS n, MIN(price) AS min_price, MAX(price) AS max_price
     FROM items WHERE guild_id = ? AND kind = 'car' AND brand <> ''
     GROUP BY brand ORDER BY brand ASC`),
  allItemsOfKind: db.prepare('SELECT * FROM items WHERE guild_id = ? AND kind = ?'),

  // --- Besitz nach Name (für Job-Voraussetzungen) ---
  ownsNamed: db.prepare(
    `SELECT inv.quantity, i.name FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND lower(i.name) = lower(?)
       AND inv.quantity > 0`),
  bestCarValue: db.prepare(
    `SELECT COALESCE(MAX(i.price), 0) AS best
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND i.kind = 'car' AND inv.quantity > 0`),

  // --- Immobilien & Garage ---
  // Eigene Immobilien zählen nur, solange sie nicht vermietet sind –
  // wer sein Haus vermietet, gibt die Garage mit ab.
  ownedGarage: db.prepare(
    `SELECT COALESCE(SUM(i.garage * inv.quantity), 0) AS slots
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND i.kind = 'property' AND inv.quantity > 0
       AND (inv.country = ? OR inv.country = '')
       AND NOT EXISTS (
         SELECT 1 FROM rentals r
         WHERE r.guild_id = inv.guild_id AND r.item_id = inv.item_id
           AND r.landlord_id = inv.user_id
       )`),
  carsOwned: db.prepare(
    `SELECT COALESCE(SUM(inv.quantity), 0) AS n
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND i.kind = 'car' AND inv.quantity > 0`),
  // Besitz einer bestimmten Art – für die Ausrüstungsübersicht.
  ownedOfKind: db.prepare(
    `SELECT i.*, inv.quantity, inv.condition
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.quantity > 0 AND i.kind = ?
     ORDER BY i.brand ASC, i.name ASC`),
  listOwnedProperties: db.prepare(
    `SELECT i.*, inv.quantity, inv.condition, inv.country
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND i.kind = 'property' AND inv.quantity > 0
     ORDER BY i.price DESC`),

  // --- Miete ---
  // r.price (vereinbarte Miete) und i.price (Kaufpreis) heißen gleich –
  // ohne Aliase würde eines das andere überschreiben.
  getRental: db.prepare(
    `SELECT r.guild_id, r.user_id, r.item_id, r.started_at, r.paid_through,
            r.paid_total, r.landlord_id, r.price AS agreed_rent,
            i.name, i.emoji, i.garage, i.rent AS catalog_rent,
            i.price AS purchase_price, i.image_url, i.brand, i.description
     FROM rentals r JOIN items i ON i.id = r.item_id
     WHERE r.guild_id = ? AND r.user_id = ?`),
  startRental: db.prepare(
    `INSERT INTO rentals (guild_id, user_id, item_id, started_at, paid_through, paid_total)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       item_id = excluded.item_id, started_at = excluded.started_at,
       paid_through = excluded.paid_through, paid_total = excluded.paid_total`),
  endRental: db.prepare('DELETE FROM rentals WHERE guild_id = ? AND user_id = ?'),
  setLandlord: db.prepare(
    'UPDATE rentals SET landlord_id = ?, price = ? WHERE guild_id = ? AND user_id = ?'),
  extendRental: db.prepare(
    `UPDATE rentals SET paid_through = ?, paid_total = paid_total + ?
     WHERE guild_id = ? AND user_id = ?`),
  countRentersOf: db.prepare(
    'SELECT COUNT(*) AS n FROM rentals WHERE guild_id = ? AND item_id = ?'),

  // --- Vermietung durch Spieler ---
  createOffer: db.prepare(
    `INSERT INTO rent_offers (guild_id, item_id, landlord_id, price, created_at)
     VALUES (?, ?, ?, ?, ?) RETURNING *`),
  deleteOffer: db.prepare(
    'DELETE FROM rent_offers WHERE guild_id = ? AND id = ? AND landlord_id = ?'),
  getOffer: db.prepare(
    `SELECT o.id AS offer_id, o.price AS offer_price, o.landlord_id, i.*
     FROM rent_offers o JOIN items i ON i.id = o.item_id
     WHERE o.guild_id = ? AND o.id = ?`),
  listOffers: db.prepare(
    `SELECT o.id AS offer_id, o.price AS offer_price, o.landlord_id, i.*,
            EXISTS (SELECT 1 FROM rentals r
                    WHERE r.guild_id = o.guild_id AND r.item_id = o.item_id
                      AND r.landlord_id = o.landlord_id) AS taken
     FROM rent_offers o JOIN items i ON i.id = o.item_id
     WHERE o.guild_id = ? ORDER BY o.price ASC LIMIT ? OFFSET ?`),
  countOffers: db.prepare('SELECT COUNT(*) AS n FROM rent_offers WHERE guild_id = ?'),
  listOffersOf: db.prepare(
    `SELECT o.id AS offer_id, o.price AS offer_price, o.checked_at, o.created_at, i.*,
            EXISTS (SELECT 1 FROM rentals r
                    WHERE r.guild_id = o.guild_id AND r.item_id = o.item_id
                      AND r.landlord_id = o.landlord_id) AS taken
     FROM rent_offers o JOIN items i ON i.id = o.item_id
     WHERE o.guild_id = ? AND o.landlord_id = ?`),
  offerTaken: db.prepare(
    `SELECT COUNT(*) AS n FROM rentals
     WHERE guild_id = ? AND item_id = ? AND landlord_id = ?`),
  tenantsOf: db.prepare(
    `SELECT * FROM rentals WHERE guild_id = ? AND landlord_id = ?`),
  // Mieter eines bestimmten Objekts (höchstens einer je Angebot).
  tenantOfOffer: db.prepare(
    `SELECT * FROM rentals WHERE guild_id = ? AND item_id = ? AND landlord_id = ?`),
  setTenantName: db.prepare(
    'UPDATE rentals SET tenant_name = ? WHERE guild_id = ? AND user_id = ?'),
  touchOffer: db.prepare(
    'UPDATE rent_offers SET checked_at = ? WHERE guild_id = ? AND id = ?'),

  // --- NPC-Anzeigen ---
  insertNpc: db.prepare(
    `INSERT INTO npc_listings
       (guild_id, item_id, kind, mode, seller, note, price, condition, deal, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  listNpc: db.prepare(
    `SELECT n.id AS npc_id, n.mode, n.seller, n.note, n.price AS npc_price,
            n.condition AS npc_condition, n.deal, n.expires_at, i.*
     FROM npc_listings n JOIN items i ON i.id = n.item_id
     WHERE n.guild_id = ? AND n.kind = ? AND n.expires_at > ?
     ORDER BY n.price ASC`),
  getNpc: db.prepare(
    `SELECT n.id AS npc_id, n.mode, n.seller, n.note, n.price AS npc_price,
            n.condition AS npc_condition, n.deal, n.expires_at, i.*
     FROM npc_listings n JOIN items i ON i.id = n.item_id
     WHERE n.guild_id = ? AND n.id = ?`),
  deleteNpc: db.prepare('DELETE FROM npc_listings WHERE guild_id = ? AND id = ?'),
  purgeExpiredNpc: db.prepare('DELETE FROM npc_listings WHERE guild_id = ? AND expires_at <= ?'),
  countNpc: db.prepare(
    `SELECT COUNT(*) AS n FROM npc_listings
     WHERE guild_id = ? AND kind = ? AND expires_at > ?`),
  npcItemIds: db.prepare(
    `SELECT item_id FROM npc_listings WHERE guild_id = ? AND kind = ? AND expires_at > ?`),
  getNpcSpawn: db.prepare('SELECT * FROM npc_spawn WHERE guild_id = ? AND kind = ?'),
  setNpcSpawn: db.prepare(
    `INSERT INTO npc_spawn (guild_id, kind, last_spawn) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, kind) DO UPDATE SET last_spawn = excluded.last_spawn`),
  clearNpcSpawn: db.prepare('DELETE FROM npc_spawn WHERE guild_id = ? AND kind = ?'),

  // --- Postfach ---
  insertMessage: db.prepare(
    `INSERT INTO messages
       (guild_id, user_id, type, title, body, sender, amount, item_id, listing_id,
        created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  listMessages: db.prepare(
    `SELECT * FROM messages
     WHERE guild_id = ? AND user_id = ? AND resolved IS NULL
     ORDER BY created_at DESC LIMIT ? OFFSET ?`),
  countMessages: db.prepare(
    `SELECT COUNT(*) AS n FROM messages
     WHERE guild_id = ? AND user_id = ? AND resolved IS NULL`),
  countUnread: db.prepare(
    `SELECT COUNT(*) AS n FROM messages
     WHERE guild_id = ? AND user_id = ? AND resolved IS NULL AND read_at IS NULL`),
  getMessage: db.prepare('SELECT * FROM messages WHERE guild_id = ? AND id = ?'),
  resolveMessage: db.prepare(
    'UPDATE messages SET resolved = ? WHERE guild_id = ? AND id = ? AND resolved IS NULL'),
  markRead: db.prepare(
    `UPDATE messages SET read_at = ?
     WHERE guild_id = ? AND user_id = ? AND read_at IS NULL AND resolved IS NULL`),
  expireMessages: db.prepare(
    `UPDATE messages SET resolved = 'expired'
     WHERE guild_id = ? AND resolved IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`),
  // Eine Nachricht wegräumen. Rechnungen sind ausgenommen: sie sind Schulden,
  // die sich nicht per Klick wegwischen lassen dürfen (der Filter steckt
  // bewusst im SQL, damit ihn kein Aufrufer vergessen kann).
  deleteMessage: db.prepare(
    `UPDATE messages SET resolved = 'deleted'
     WHERE guild_id = ? AND user_id = ? AND id = ? AND resolved IS NULL AND type <> 'bill'`),
  clearMessages: db.prepare(
    `UPDATE messages SET resolved = 'deleted'
     WHERE guild_id = ? AND user_id = ? AND resolved IS NULL AND type <> 'bill'`),
  countDeletable: db.prepare(
    `SELECT COUNT(*) AS n FROM messages
     WHERE guild_id = ? AND user_id = ? AND resolved IS NULL AND type <> 'bill'`),

  // Offene Angebote zu einem Inserat – beim Verkauf hinfällig.
  cancelOffersFor: db.prepare(
    `UPDATE messages SET resolved = 'expired'
     WHERE guild_id = ? AND listing_id = ? AND type = 'offer' AND resolved IS NULL`),

  // --- Interessenten für eigene Inserate ---
  ownListings: db.prepare(
    `SELECT l.id AS listing_id, l.price AS listing_price, l.seller_id, l.created_at,
            l.checked_at, l.condition AS listing_condition, i.*
     FROM listings l JOIN items i ON i.id = l.item_id
     WHERE l.guild_id = ? AND l.seller_id = ?`),
  touchListing: db.prepare(
    'UPDATE listings SET checked_at = ? WHERE guild_id = ? AND id = ?'),

  // --- Blackjack-Runde ---
  getGame: db.prepare('SELECT * FROM casino_games WHERE guild_id = ? AND user_id = ?'),
  setGame: db.prepare(
    `INSERT INTO casino_games (guild_id, user_id, bet, shoe, player, dealer, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       bet = excluded.bet, shoe = excluded.shoe,
       player = excluded.player, dealer = excluded.dealer,
       created_at = excluded.created_at`),
  updateGame: db.prepare(
    `UPDATE casino_games SET shoe = ?, player = ?, dealer = ?
     WHERE guild_id = ? AND user_id = ?`),
  clearGame: db.prepare('DELETE FROM casino_games WHERE guild_id = ? AND user_id = ?'),

  // --- Gnadenfrist bei Überkapazität ---
  getGrace: db.prepare('SELECT * FROM capacity_grace WHERE guild_id = ? AND user_id = ?'),
  startGrace: db.prepare(
    `INSERT INTO capacity_grace (guild_id, user_id, since) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO NOTHING`),
  clearGrace: db.prepare('DELETE FROM capacity_grace WHERE guild_id = ? AND user_id = ?'),

  // Zufällige Autos eines Spielers – für den Zwangsverkauf.
  randomCars: db.prepare(
    `SELECT i.id, i.name, i.price, inv.quantity, inv.condition
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND i.kind = 'car' AND inv.quantity > 0
     ORDER BY RANDOM()`),

  // --- Zustand ---
  setCondition: db.prepare(
    `UPDATE inventory SET condition = ?
     WHERE guild_id = ? AND user_id = ? AND item_id = ?`),
  /**
   * Autos, die draußen stehen: die teuersten kommen zuerst in die Garage,
   * der Rest parkt auf der Straße. Wer eine Garage hat, stellt schließlich
   * nicht den Bugatti raus und den Corsa rein.
   */
  carsByValue: db.prepare(
    `SELECT i.id, i.name, i.price, inv.condition
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND i.kind = 'car' AND inv.quantity > 0
     ORDER BY i.price DESC, i.id ASC`),

  getStreetWatch: db.prepare('SELECT * FROM street_watch WHERE guild_id = ? AND user_id = ?'),
  clearStreetWatch: db.prepare('DELETE FROM street_watch WHERE guild_id = ? AND user_id = ?'),
  setStreetWatch: db.prepare(
    `INSERT INTO street_watch (guild_id, user_id, last_check) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET last_check = excluded.last_check`),

  // --- Anstellung ---
  getEmployment: db.prepare('SELECT * FROM employment WHERE guild_id = ? AND user_id = ?'),
  setEmployment: db.prepare(
    `INSERT INTO employment (guild_id, user_id, job_id, hired_at, last_work_at)
     VALUES (?, ?, ?, ?, 0)
     ON CONFLICT (guild_id, user_id)
     DO UPDATE SET job_id = excluded.job_id, hired_at = excluded.hired_at,
                   last_work_at = 0, shifts = 0, earned = 0, rank = 0, rank_at = 0`),
  clearEmployment: db.prepare('DELETE FROM employment WHERE guild_id = ? AND user_id = ?'),
  promote: db.prepare(
    `UPDATE employment SET rank = ?, rank_at = ? WHERE guild_id = ? AND user_id = ?`),
  recordShift: db.prepare(
    `UPDATE employment
     SET last_work_at = ?, shifts = shifts + 1, earned = earned + ?,
         work_day = ?,
         shifts_today = CASE WHEN work_day = ? THEN shifts_today + 1 ELSE 1 END
     WHERE guild_id = ? AND user_id = ?`),
  // Verschleiß: ein Stück eines benannten Artikels aus dem Inventar nehmen.
  consumeNamed: db.prepare(
    `UPDATE inventory SET quantity = quantity - 1
     WHERE guild_id = ? AND user_id = ? AND quantity > 0 AND item_id = (
       SELECT id FROM items WHERE guild_id = ? AND lower(name) = lower(?)
     )`),
  getItem: db.prepare('SELECT * FROM items WHERE guild_id = ? AND id = ?'),
  createItem: db.prepare(
    `INSERT INTO items (guild_id, name, price, description, emoji, stock, created_by, created_at,
                        brand, image_url, attribution, kind, garage, rent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  deleteItem: db.prepare('DELETE FROM items WHERE guild_id = ? AND id = ?'),
  // Bild aktualisieren, ohne den Artikel (und damit Inventare) anzufassen.
  updateItemImage: db.prepare(
    `UPDATE items SET image_url = ?, attribution = ?
     WHERE guild_id = ? AND lower(name) = lower(?)`),
  takeStock: db.prepare('UPDATE items SET stock = stock - ? WHERE id = ? AND stock >= ?'),
  giveStock: db.prepare('UPDATE items SET stock = stock + ? WHERE id = ?'),
  addToInventory: db.prepare(
    `INSERT INTO inventory (guild_id, user_id, item_id, quantity) VALUES (?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, item_id)
     DO UPDATE SET quantity = quantity + excluded.quantity`),
  removeFromInventory: db.prepare(
    'UPDATE inventory SET quantity = quantity - ? WHERE guild_id = ? AND user_id = ? AND item_id = ?'),
  pruneInventory: db.prepare('DELETE FROM inventory WHERE quantity <= 0'),
  listInventory: db.prepare(
    `SELECT i.*, inv.quantity, inv.condition
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.quantity > 0 AND i.kind = 'car'
     ORDER BY i.price DESC, i.name ASC LIMIT ? OFFSET ?`),
  countInventory: db.prepare(
    `SELECT COUNT(*) AS n FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.quantity > 0 AND i.kind = 'car'`),
  // Werkstatt: nur Autos unter Neuzustand, die schlimmsten zuerst –
  // dort ist der Handlungsbedarf am größten.
  listDamaged: db.prepare(
    `SELECT i.*, inv.quantity, inv.condition
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.quantity > 0
       AND i.kind = 'car' AND inv.condition < 100
     ORDER BY inv.condition ASC, i.price DESC LIMIT ? OFFSET ?`),
  countDamaged: db.prepare(
    `SELECT COUNT(*) AS n FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.quantity > 0
       AND i.kind = 'car' AND inv.condition < 100`),
  getOwned: db.prepare(
    `SELECT i.*, inv.quantity, inv.condition
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.item_id = ? AND inv.quantity > 0`),
  getMostValuable: db.prepare(
    `SELECT i.*, inv.quantity, inv.condition
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.quantity > 0 AND i.kind = 'car'
     ORDER BY i.price DESC LIMIT 1`),
  // Der Zustand drückt den Wert: 0.30 Restwert plus 0.70 nach Zustand.
  // Muss zur Formel in src/condition.js passen.
  totalGarageValue: db.prepare(
    `SELECT COALESCE(SUM(
       ROUND(i.price * (0.30 + 0.70 * (inv.condition / 100.0))) * inv.quantity
     ), 0) AS value
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.quantity > 0 AND i.kind = 'car'`),

  // --- Gebrauchtmarkt ---
  listListings: db.prepare(
    `SELECT l.id AS listing_id, l.price AS listing_price, l.seller_id, l.created_at,
            l.condition AS listing_condition, i.*
     FROM listings l JOIN items i ON i.id = l.item_id
     WHERE l.guild_id = ? AND i.kind = ?
     ORDER BY l.price ASC, l.id ASC LIMIT ? OFFSET ?`),
  countListings: db.prepare(
    `SELECT COUNT(*) AS n FROM listings l JOIN items i ON i.id = l.item_id
     WHERE l.guild_id = ? AND i.kind = ?`),
  allListingsOfKind: db.prepare(
    `SELECT l.id AS listing_id, l.price AS listing_price, l.seller_id, l.created_at,
            l.condition AS listing_condition, i.*
     FROM listings l JOIN items i ON i.id = l.item_id
     WHERE l.guild_id = ? AND i.kind = ? ORDER BY l.price ASC`),
  hasTenant: db.prepare('SELECT COUNT(*) AS n FROM rentals WHERE guild_id = ? AND item_id = ?'),
  getListing: db.prepare(
    `SELECT l.id AS listing_id, l.price AS listing_price, l.seller_id, l.created_at,
            l.condition AS listing_condition, i.*
     FROM listings l JOIN items i ON i.id = l.item_id
     WHERE l.guild_id = ? AND l.id = ?`),
  insertListing: db.prepare(
    `INSERT INTO listings (guild_id, item_id, seller_id, price, created_at, condition)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING *`),
  deleteListing: db.prepare('DELETE FROM listings WHERE guild_id = ? AND id = ?'),
  countUserListings: db.prepare(
    'SELECT COUNT(*) AS n FROM listings WHERE guild_id = ? AND seller_id = ?'),

  // --- Spielerstatistik (XP, Ein-/Ausgaben, Spruch) ---
  addStats: db.prepare(
    `INSERT INTO player_stats (guild_id, user_id, xp, income_total, expense_total)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       xp            = xp + excluded.xp,
       income_total  = income_total + excluded.income_total,
       expense_total = expense_total + excluded.expense_total`),
  getStats: db.prepare('SELECT * FROM player_stats WHERE guild_id = ? AND user_id = ?'),
  listStats: db.prepare('SELECT * FROM player_stats WHERE guild_id = ?'),
  setTagline: db.prepare(
    `INSERT INTO player_stats (guild_id, user_id, tagline) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET tagline = excluded.tagline`),
  setSeenVersion: db.prepare(
    `INSERT INTO player_stats (guild_id, user_id, seen_version) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET seen_version = excluded.seen_version`),
  setTitle: db.prepare(
    `INSERT INTO player_stats (guild_id, user_id, title) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET title = excluded.title`),

  // --- Aktivitätszählung (automatischer Titel) ---
  bumpActivity: db.prepare(
    `INSERT INTO player_activity (guild_id, user_id, kind, count, last_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT (guild_id, user_id, kind) DO UPDATE SET
       count = count + 1, last_at = excluded.last_at`),
  activityOf: db.prepare(
    `SELECT kind, count, last_at FROM player_activity
     WHERE guild_id = ? AND user_id = ? AND count > 0
     ORDER BY count DESC, last_at DESC`),
  // --- Von Hand gelöschte Katalog-Artikel ---
  rememberRemoved: db.prepare(
    `INSERT INTO catalog_removed (guild_id, kind, name_key, at) VALUES (?, ?, ?, ?)
     ON CONFLICT (guild_id, kind, name_key) DO NOTHING`),
  removedNames: db.prepare(
    'SELECT name_key FROM catalog_removed WHERE guild_id = ? AND kind = ?'),
  forgetRemoved: db.prepare(
    'DELETE FROM catalog_removed WHERE guild_id = ? AND kind = ? AND name_key = ?'),

  // --- CS2 / Leetify ---
  csLinkOf: db.prepare(
    'SELECT user_id, steam_id, last_match, linked_at FROM cs_links WHERE guild_id = ? AND user_id = ?'),
  csLinks: db.prepare(
    'SELECT user_id, steam_id, last_match, linked_at FROM cs_links WHERE guild_id = ? ORDER BY linked_at'),
  setCsLink: db.prepare(
    `INSERT INTO cs_links (guild_id, user_id, steam_id, last_match, linked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       steam_id = excluded.steam_id, last_match = excluded.last_match, linked_at = excluded.linked_at`),
  setCsLastMatch: db.prepare(
    'UPDATE cs_links SET last_match = ? WHERE guild_id = ? AND user_id = ?'),
  clearCsLink: db.prepare('DELETE FROM cs_links WHERE guild_id = ? AND user_id = ?'),

  // --- Treppchen (Glückwunsch-Meldung) ---
  podiumOf: db.prepare(
    'SELECT rank, user_id, worth, at FROM podium WHERE guild_id = ? ORDER BY rank'),
  setPodium: db.prepare(
    `INSERT INTO podium (guild_id, rank, user_id, worth, at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, rank) DO UPDATE SET
       user_id = excluded.user_id, worth = excluded.worth, at = excluded.at`),
  clearPodium: db.prepare('DELETE FROM podium WHERE guild_id = ?'),

  setActivity: db.prepare(
    `INSERT INTO player_activity (guild_id, user_id, kind, count, last_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, kind) DO UPDATE SET
       count = excluded.count, last_at = excluded.last_at`),
  // Nur lesen, nichts anlegen – für den einmaligen Nachtrag (activity.js).
  peekCriminal: db.prepare('SELECT * FROM criminals WHERE guild_id = ? AND user_id = ?'),
  // Kaufwert aller eigenen Immobilien – fürs Profil/Networth, analog garageValue.
  totalPropertyValue: db.prepare(
    `SELECT COALESCE(SUM(i.price * inv.quantity), 0) AS value
     FROM inventory inv JOIN items i ON i.id = inv.item_id
     WHERE inv.guild_id = ? AND inv.user_id = ? AND inv.quantity > 0 AND i.kind = 'property'`),

  // --- Storage-Wars: Runden ---
  activeRound: db.prepare(
    `SELECT * FROM storage_rounds WHERE guild_id = ? AND ends_at > ?
     ORDER BY ends_at DESC LIMIT 1`),
  latestRound: db.prepare(
    'SELECT * FROM storage_rounds WHERE guild_id = ? ORDER BY ends_at DESC LIMIT 1'),
  insertRound: db.prepare(
    `INSERT INTO storage_rounds (guild_id, started_at, ends_at, size)
     VALUES (?, ?, ?, ?) RETURNING *`),

  // --- Storage-Wars: Lose ---
  insertLot: db.prepare(
    `INSERT INTO storage_lots
       (guild_id, round_id, seq, tier, seller, hint, peek, start_price, contents,
        value, estimate, opens_at, ends_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`),

  // --- Anti-Snipe: ein spätes Gebot verlängert das Los … ---
  repriceLot: db.prepare(
    `UPDATE storage_lots SET start_price = ?, estimate = ?
     WHERE guild_id = ? AND id = ? AND status = 'open' AND top_bid = 0`),
  extendLot: db.prepare(
    `UPDATE storage_lots SET ends_at = ends_at + ?, extended = extended + ?
     WHERE guild_id = ? AND id = ? AND status = 'open'`),
  // … und schiebt alles Nachfolgende dieser Runde mit.
  shiftLotsAfter: db.prepare(
    `UPDATE storage_lots SET opens_at = opens_at + ?, ends_at = ends_at + ?
     WHERE guild_id = ? AND round_id = ? AND seq > ? AND status = 'open'`),
  extendRound: db.prepare(
    'UPDATE storage_rounds SET ends_at = ends_at + ? WHERE guild_id = ? AND id = ?'),
  listRoundLots: db.prepare(
    'SELECT * FROM storage_lots WHERE guild_id = ? AND round_id = ? ORDER BY seq ASC'),
  getLot: db.prepare('SELECT * FROM storage_lots WHERE guild_id = ? AND id = ?'),
  // Gebot nur annehmen, wenn das Los LIVE ist und das Gebot höher liegt (atomar).
  placeBid: db.prepare(
    `UPDATE storage_lots SET top_bid = ?, top_bidder = ?
     WHERE id = ? AND guild_id = ? AND status = 'open'
       AND opens_at <= ? AND ends_at > ? AND top_bid < ?`),
  // Fälliges Los für die Abrechnung reservieren (verhindert Doppelabrechnung).
  claimLot: db.prepare(
    "UPDATE storage_lots SET status = 'closing' WHERE id = ? AND guild_id = ? AND status = 'open'"),
  finishLot: db.prepare(
    'UPDATE storage_lots SET status = ? WHERE id = ? AND guild_id = ?'),
  dueLots: db.prepare(
    `SELECT * FROM storage_lots WHERE guild_id = ? AND status = 'open' AND ends_at <= ?
     ORDER BY seq ASC`),
  purgeOldLots: db.prepare(
    `DELETE FROM storage_lots
     WHERE guild_id = ? AND status IN ('sold','unsold','void') AND ends_at < ?`),

  // --- Storage-Wars: Fundstücke (Sammlung) ---
  addLoot: db.prepare(
    `INSERT INTO storage_loot (guild_id, user_id, name, value, rarity, condition, lot_id, found_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  listLoot: db.prepare(
    `SELECT * FROM storage_loot WHERE guild_id = ? AND user_id = ?
     ORDER BY value DESC, found_at DESC`),
  lootSummary: db.prepare(
    `SELECT COALESCE(SUM(value), 0) AS value, COUNT(*) AS n
     FROM storage_loot WHERE guild_id = ? AND user_id = ?`),
  getLoot: db.prepare('SELECT * FROM storage_loot WHERE guild_id = ? AND id = ?'),
  removeLoot: db.prepare('DELETE FROM storage_loot WHERE guild_id = ? AND user_id = ? AND id = ?'),
  clearLoot: db.prepare('DELETE FROM storage_loot WHERE guild_id = ? AND user_id = ?'),

  // --- Erfolge ---
  awardAchievement: db.prepare(
    'INSERT OR IGNORE INTO achievements (guild_id, user_id, ach_id, at) VALUES (?, ?, ?, ?)'),
  achievementsOf: db.prepare(
    'SELECT ach_id, at FROM achievements WHERE guild_id = ? AND user_id = ? ORDER BY at DESC'),
  claimFirst: db.prepare(
    'INSERT OR IGNORE INTO achievement_firsts (guild_id, ach_id, user_id, at) VALUES (?, ?, ?, ?)'),
  allFirsts: db.prepare(
    'SELECT ach_id, user_id, at FROM achievement_firsts WHERE guild_id = ? ORDER BY at ASC'),

  // --- Fluxer-Menüzuordnung ---
  saveFluxerView: db.prepare(
    `INSERT INTO fluxer_views (message_id, user_id, channel_id, mapping, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (message_id) DO UPDATE SET
       user_id = excluded.user_id, channel_id = excluded.channel_id,
       mapping = excluded.mapping, updated_at = excluded.updated_at`),
  getFluxerView: db.prepare('SELECT * FROM fluxer_views WHERE message_id = ?'),
  purgeFluxerViews: db.prepare('DELETE FROM fluxer_views WHERE updated_at < ?'),

  // --- Börse ---
  getMarketState: db.prepare('SELECT * FROM market_state WHERE guild_id = ?'),
  setMarketState: db.prepare(
    `INSERT INTO market_state (guild_id, vol, tick) VALUES (?, ?, ?)
     ON CONFLICT (guild_id) DO UPDATE SET vol = excluded.vol, tick = excluded.tick`),
  clearMarketState: db.prepare('DELETE FROM market_state WHERE guild_id = ?'),
  getPrice: db.prepare('SELECT * FROM market_prices WHERE guild_id = ? AND symbol = ?'),
  allPrices: db.prepare('SELECT * FROM market_prices WHERE guild_id = ?'),
  setPrice: db.prepare(
    `INSERT INTO market_prices (guild_id, symbol, price, tick, listed_at, recover_to, recover_until)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, symbol) DO UPDATE SET
       price = excluded.price, tick = excluded.tick,
       recover_to = excluded.recover_to, recover_until = excluded.recover_until`),
  relist: db.prepare(
    `UPDATE market_prices SET price = ?, tick = ?, listed_at = ?
     WHERE guild_id = ? AND symbol = ?`),
  setDemand: db.prepare(
    `UPDATE market_prices SET demand_day = ?, demand_today = ?, demand_ema = ?
     WHERE guild_id = ? AND symbol = ?`),
  addHistory: db.prepare(
    `INSERT INTO market_history (guild_id, symbol, tick, price) VALUES (?, ?, ?, ?)
     ON CONFLICT (guild_id, symbol, tick) DO UPDATE SET price = excluded.price`),
  history: db.prepare(
    `SELECT tick, price FROM market_history
     WHERE guild_id = ? AND symbol = ? AND tick >= ? ORDER BY tick ASC`),
  purgeHistory: db.prepare(
    'DELETE FROM market_history WHERE guild_id = ? AND symbol = ? AND tick < ?'),
  clearHistoryOf: db.prepare('DELETE FROM market_history WHERE guild_id = ? AND symbol = ?'),

  getHolding: db.prepare(
    'SELECT * FROM market_holdings WHERE guild_id = ? AND user_id = ? AND symbol = ?'),
  holdingsOf: db.prepare(
    'SELECT * FROM market_holdings WHERE guild_id = ? AND user_id = ? AND shares > 0'),
  holdersOf: db.prepare(
    'SELECT * FROM market_holdings WHERE guild_id = ? AND symbol = ? AND shares > 0'),
  setHolding: db.prepare(
    `INSERT INTO market_holdings (guild_id, user_id, symbol, shares, invested)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, symbol) DO UPDATE SET
       shares = excluded.shares, invested = excluded.invested`),
  dropHolding: db.prepare(
    'DELETE FROM market_holdings WHERE guild_id = ? AND user_id = ? AND symbol = ?'),
  pruneHoldings: db.prepare('DELETE FROM market_holdings WHERE shares <= 0'),

  addNews: db.prepare(
    `INSERT INTO market_news (guild_id, symbol, tick, headline, change, at)
     VALUES (?, ?, ?, ?, ?, ?)`),
  listNews: db.prepare(
    'SELECT * FROM market_news WHERE guild_id = ? ORDER BY tick DESC, id DESC LIMIT ?'),
  purgeNews: db.prepare('DELETE FROM market_news WHERE guild_id = ? AND tick < ?'),
  clearMarket: db.prepare('DELETE FROM market_prices WHERE guild_id = ?'),
  clearMarketHoldings: db.prepare('DELETE FROM market_holdings WHERE guild_id = ?'),
  clearMarketNews: db.prepare('DELETE FROM market_news WHERE guild_id = ?'),
  clearMarketHistory: db.prepare('DELETE FROM market_history WHERE guild_id = ?'),

  // --- Brücken-Webhooks ---
  setRelayWebhook: db.prepare(
    `INSERT INTO relay_webhooks (platform, channel_id, webhook_id, token, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (platform, channel_id) DO UPDATE SET
       webhook_id = excluded.webhook_id, token = excluded.token,
       created_at = excluded.created_at`),
  getRelayWebhook: db.prepare(
    'SELECT * FROM relay_webhooks WHERE platform = ? AND channel_id = ?'),
  deleteRelayWebhook: db.prepare(
    'DELETE FROM relay_webhooks WHERE platform = ? AND channel_id = ?'),
  allRelayWebhooks: db.prepare('SELECT * FROM relay_webhooks'),

  // --- Paare gespiegelter Nachrichten ---
  setRelayPair: db.prepare(
    `INSERT OR REPLACE INTO relay_messages (discord_id, fluxer_id, created_at) VALUES (?, ?, ?)`),
  pruneRelayPairs: db.prepare('DELETE FROM relay_messages WHERE created_at < ?'),
  relayPairByDiscord: db.prepare('SELECT * FROM relay_messages WHERE discord_id = ?'),
  relayPairByFluxer: db.prepare('SELECT * FROM relay_messages WHERE fluxer_id = ?'),
  clearRelayPairs: db.prepare('DELETE FROM relay_messages'),

  // --- Firmen ---
  insertCompany: db.prepare(
    `INSERT INTO companies (guild_id, owner_id, branch, name, founded_at, paid_through,
       stock, stock_cost, stock_seeded)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) RETURNING *`),
  getCompany: db.prepare('SELECT * FROM companies WHERE id = ?'),
  openCompaniesOf: db.prepare(
    `SELECT * FROM companies WHERE guild_id = ? AND owner_id = ? AND status = 'open'
     ORDER BY founded_at, id`),
  getActiveCompany: db.prepare(
    'SELECT * FROM company_active WHERE guild_id = ? AND user_id = ?'),
  setActiveCompany: db.prepare(
    `INSERT INTO company_active (guild_id, user_id, company_id, at) VALUES (?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET company_id = excluded.company_id, at = excluded.at`),
  clearActiveCompany: db.prepare(
    'DELETE FROM company_active WHERE guild_id = ? AND user_id = ?'),
  openCompanies: db.prepare(
    `SELECT * FROM companies WHERE guild_id = ? AND status = 'open' ORDER BY founded_at`),
  saveCompany: db.prepare(
    `UPDATE companies SET name = ?, kasse = ?, auslastung = ?, paid_through = ?,
       negative_since = ?, werbung_until = ?, pitch_day = ?, pitch_today = ?,
       status = ?, closed_at = ?, closed_why = ?,
       news = ?, closed_until = ?, umsatz_boost = ?, umsatz_boost_until = ?,
       wage_factor = ?, wage_factor_until = ?, stock = ?, stock_cost = ?, stock_seeded = ?,
       trade_day = ?, trade_today = ?, trade_units = ?, trade_profit = ?, last_payout = ?,
       profit_ema = ?, profit_pending = ?
     WHERE id = ?`),
  // Die zuletzt geschlossene Firma eines Spielers – für den Insolvenz-Hinweis
  // in der Gründungsansicht (buildFirmaFoundView).
  lastClosedCompany: db.prepare(
    `SELECT * FROM companies WHERE guild_id = ? AND owner_id = ? AND status = 'closed'
     ORDER BY closed_at DESC LIMIT 1`),
  deleteCompany: db.prepare('DELETE FROM companies WHERE id = ?'),
  clearCompanies: db.prepare('DELETE FROM companies WHERE guild_id = ?'),
  clearActiveCompaniesOfGuild: db.prepare('DELETE FROM company_active WHERE guild_id = ?'),
  insertStaff: db.prepare(
    `INSERT INTO company_staff (company_id, kind, user_id, name, hired_at)
     VALUES (?, ?, ?, ?, ?) RETURNING *`),
  companyStaff: db.prepare('SELECT * FROM company_staff WHERE company_id = ? ORDER BY id'),
  staffById: db.prepare('SELECT * FROM company_staff WHERE id = ?'),
  staffByUser: db.prepare(
    `SELECT * FROM company_staff WHERE company_id = ? AND kind = 'player' AND user_id = ?`),
  saveStaff: db.prepare(
    'UPDATE company_staff SET rank = ?, shifts = ?, unpaid_days = ? WHERE id = ?'),
  deleteStaff: db.prepare('DELETE FROM company_staff WHERE id = ?'),
  deleteStaffOfCompany: db.prepare('DELETE FROM company_staff WHERE company_id = ?'),
  clearEmploymentByJob: db.prepare('DELETE FROM employment WHERE guild_id = ? AND job_id = ?'),
  setCompanyStufe: db.prepare('UPDATE companies SET stufe = ? WHERE id = ?'),
  // Doppelklick-Schutz: schreibt nur, wenn die Stufe noch dem erwarteten Wert
  // entspricht – sonst hat ein gleichzeitiger zweiter Kauf schon gewonnen.
  setCompanyStufeIf: db.prepare('UPDATE companies SET stufe = ? WHERE id = ? AND stufe = ?'),
  companyExtras: db.prepare('SELECT extra_id FROM company_extras WHERE company_id = ? ORDER BY bought_at, extra_id'),
  addCompanyExtra: db.prepare('INSERT INTO company_extras (company_id, extra_id, bought_at) VALUES (?, ?, ?)'),
  deleteCompanyExtra: db.prepare('DELETE FROM company_extras WHERE company_id = ? AND extra_id = ?'),
  deleteExtrasOfCompany: db.prepare('DELETE FROM company_extras WHERE company_id = ?'),
  upsertOffer: db.prepare(
    `INSERT INTO company_offers (company_id, branch, share, active, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(company_id, branch) DO UPDATE SET
       share = excluded.share, active = excluded.active, updated_at = excluded.updated_at`),
  offersOfCompany: db.prepare('SELECT * FROM company_offers WHERE company_id = ?'),
  // Aktive Angebote offener Spediteure für eine Branche – die Firmenzeile kommt mit,
  // damit der Aufrufer Schließung und Kapazität ohne zweite Abfrage prüfen kann.
  activeOffersFor: db.prepare(
    `SELECT o.company_id, o.share, o.active, o.updated_at, c.*
       FROM company_offers o JOIN companies c ON c.id = o.company_id
      WHERE c.guild_id = ? AND o.branch = ? AND o.active = 1 AND c.status = 'open'`),
  deleteOffersOfCompany: db.prepare('DELETE FROM company_offers WHERE company_id = ?'),
  // Anteile (Stück 3c)
  getCompanyShare: db.prepare('SELECT * FROM company_shares WHERE company_id = ? AND user_id = ?'),
  companyShareHolders: db.prepare('SELECT * FROM company_shares WHERE company_id = ? ORDER BY user_id'),
  setCompanyShare: db.prepare(
    `INSERT INTO company_shares (company_id, user_id, shares, cost, pending, received) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(company_id, user_id) DO UPDATE SET
       shares = excluded.shares, cost = excluded.cost, pending = excluded.pending, received = excluded.received`),
  insertShareOffer: db.prepare(
    `INSERT INTO company_share_offers (guild_id, company_id, seller_id, shares, price, created_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING *`),
  getShareOffer: db.prepare('SELECT * FROM company_share_offers WHERE id = ?'),
  updateShareOffer: db.prepare('UPDATE company_share_offers SET shares = ? WHERE id = ?'),
  deleteShareOffer: db.prepare('DELETE FROM company_share_offers WHERE id = ?'),
  shareOffersOfGuild: db.prepare('SELECT * FROM company_share_offers WHERE guild_id = ? ORDER BY price, id'),
  shareOffersOfCompany: db.prepare('SELECT * FROM company_share_offers WHERE guild_id = ? AND company_id = ? ORDER BY price, id'),
  deleteShareOffersOfCompany: db.prepare('DELETE FROM company_share_offers WHERE company_id = ?'),
  deleteSharesOfCompany: db.prepare('DELETE FROM company_shares WHERE company_id = ?'),
  // Ausstehende Ausschüttungen eines Spielers auf einem Server – auch aus geschlossenen
  // Firmen (die Schließungs-Auszahlung wird erst danach abgeholt).
  pendingOf: db.prepare(
    `SELECT s.company_id, s.user_id, s.shares, s.cost, s.pending, s.received, c.name, c.status
       FROM company_shares s JOIN companies c ON c.id = s.company_id
      WHERE c.guild_id = ? AND s.user_id = ? AND s.pending > 0
      ORDER BY s.company_id`),
  clearPending: db.prepare(
    `UPDATE company_shares SET received = received + pending, pending = 0
      WHERE user_id = ? AND pending > 0
        AND company_id IN (SELECT id FROM companies WHERE guild_id = ?)`),
  // Alle Beteiligungen eines Spielers auf einem Server (für „Meine Anteile"): auch
  // Zeilen mit 0 Anteilen, solange noch eine Ausschüttung aussteht.
  companySharesOf: db.prepare(
    `SELECT s.company_id, s.user_id, s.shares, s.cost, s.pending, s.received,
            c.name, c.branch, c.status, c.stufe
       FROM company_shares s JOIN companies c ON c.id = s.company_id
      WHERE c.guild_id = ? AND s.user_id = ? AND (s.shares > 0 OR s.pending > 0)
      ORDER BY s.company_id`),

  // --- Kontoverknüpfung ---
  getLink: db.prepare('SELECT * FROM account_links WHERE platform = ? AND user_id = ?'),
  setLink: db.prepare(
    `INSERT INTO account_links (platform, user_id, account_id, linked_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (platform, user_id) DO UPDATE SET
       account_id = excluded.account_id, linked_at = excluded.linked_at`),
  deleteLink: db.prepare('DELETE FROM account_links WHERE platform = ? AND user_id = ?'),
  linksOf: db.prepare('SELECT * FROM account_links WHERE account_id = ?'),
  setAccountName: db.prepare(
    `INSERT INTO account_names (account_id, name, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`),
  getAccountName: db.prepare('SELECT name FROM account_names WHERE account_id = ?'),
  allAccountNames: db.prepare('SELECT account_id, name FROM account_names'),

  // --- Wallet (eigene Wirtschaft) ---
  getWallet: db.prepare('SELECT * FROM wallets WHERE guild_id = ? AND user_id = ?'),
  // Nur nachsehen, nichts anlegen – für Ziele, die es vielleicht gar nicht gibt.
  peekWallet: db.prepare(
    'SELECT 1 FROM wallets WHERE guild_id = ? AND user_id = ? LIMIT 1'),
  createWallet: db.prepare(
    `INSERT INTO wallets (guild_id, user_id, cash, bank, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO NOTHING`),
  // Eine einzige Anweisung = atomar. Zwischen ihr und dem nächsten await kann
  // kein zweiter Klick dazwischenfunken (ARCHITEKTUR §7).
  addCash: db.prepare(
    'UPDATE wallets SET cash = cash + ? WHERE guild_id = ? AND user_id = ?'),
  // Bank -> Bar in EINER Anweisung: die Summe kann dabei nicht verloren gehen.
  moveToCash: db.prepare(
    'UPDATE wallets SET cash = cash + ?, bank = bank - ? WHERE guild_id = ? AND user_id = ?'),
  logWallet: db.prepare(
    `INSERT INTO wallet_log (guild_id, user_id, amount, reason, created_at)
     VALUES (?, ?, ?, ?, ?)`),
  walletLog: db.prepare(
    `SELECT * FROM wallet_log WHERE guild_id = ? AND user_id = ?
     ORDER BY created_at DESC LIMIT ?`),
  walletTop: db.prepare(
    `SELECT user_id, cash, bank, cash + bank AS total FROM wallets
     WHERE guild_id = ? ORDER BY total DESC LIMIT ?`),

  /*
   * Jeder, der irgendetwas BESITZT – auch ohne einen Cent auf dem Konto.
   * Gebraucht fürs Vermögens-Ranking: Wer 50.000 in Fundstücken liegen hat,
   * gehört dort hin, selbst wenn sein Geldbeutel leer ist.
   *
   * Seit Stück 4 zählen auch Firmen: ein Inhaber mit einer ausgebauten Firma
   * und ein reiner Anteilshalter haben oft weder Auto noch Sammlung – ohne die
   * beiden letzten Zweige stünden ausgerechnet die Reichsten nicht in der
   * Liste. Anteilszeilen zählen auch mit 0 Anteilen, solange noch eine
   * Ausschüttung aussteht (die ist Geld, das ihnen gehört) – Anteile an einer
   * geschlossenen Firma dagegen nicht mehr: sie sind wertlos und hielten den
   * Halter sonst für immer in der Kandidatenliste der Rangliste, wo jeder
   * Name ein `getBalance` gegen `MAX_LOOKUPS` kostet.
   */
  assetOwners: db.prepare(
    `SELECT inv.user_id AS user_id FROM inventory inv JOIN items i ON i.id = inv.item_id
      WHERE inv.guild_id = ? AND inv.quantity > 0 AND i.kind IN ('car', 'property')
     UNION
     SELECT user_id FROM market_holdings WHERE guild_id = ? AND shares > 0
     UNION
     SELECT user_id FROM storage_loot WHERE guild_id = ?
     UNION
     SELECT owner_id FROM companies WHERE guild_id = ? AND status = 'open'
     UNION
     SELECT cs.user_id FROM company_shares cs JOIN companies c ON c.id = cs.company_id
      WHERE c.guild_id = ? AND (cs.pending > 0 OR (cs.shares > 0 AND c.status = 'open'))`),

  // --- Einkommens-Cooldowns (!daily …) ---
  getClaim: db.prepare(
    'SELECT * FROM income_claims WHERE guild_id = ? AND user_id = ? AND kind = ?'),
  setClaim: db.prepare(
    `INSERT INTO income_claims (guild_id, user_id, kind, claimed_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, kind) DO UPDATE SET claimed_at = excluded.claimed_at`),
  clearClaim: db.prepare(
    'DELETE FROM income_claims WHERE guild_id = ? AND user_id = ? AND kind = ?'),

  deleteRounds: db.prepare('DELETE FROM storage_rounds WHERE guild_id = ?'),
  deleteLots: db.prepare('DELETE FROM storage_lots WHERE guild_id = ?'),
  deleteLoot: db.prepare('DELETE FROM storage_loot WHERE guild_id = ?'),

  // --- Storage-Wars: verschlossene Garagen ---
  addGarage: db.prepare(
    `INSERT INTO storage_garages (guild_id, user_id, label, price, contents, value, won_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  listGarages: db.prepare(
    'SELECT * FROM storage_garages WHERE guild_id = ? AND user_id = ? ORDER BY won_at ASC'),
  getGarage: db.prepare('SELECT * FROM storage_garages WHERE guild_id = ? AND id = ?'),
  removeGarage: db.prepare(
    'DELETE FROM storage_garages WHERE guild_id = ? AND user_id = ? AND id = ?'),
  countGarages: db.prepare(
    'SELECT COUNT(*) AS n FROM storage_garages WHERE guild_id = ? AND user_id = ?'),
  deleteGarages: db.prepare('DELETE FROM storage_garages WHERE guild_id = ?'),

  // --- Heists ---
  insertHeist: db.prepare(
    `INSERT INTO heists (guild_id, leader_id, location, status, created_at)
     VALUES (?, ?, ?, 'planning', ?) RETURNING *`),
  getHeist: db.prepare('SELECT * FROM heists WHERE guild_id = ? AND id = ?'),
  openHeists: db.prepare(
    `SELECT * FROM heists WHERE guild_id = ? AND status = 'planning'
     ORDER BY created_at ASC LIMIT ?`),
  // Abgeschlossen wird aus der Planung heraus (Abbruch) oder am Ende des
  // Durchlaufs. Beides genau einmal – die Bedingung ist der Doppelklickschutz.
  finishHeist: db.prepare(
    `UPDATE heists SET status = ?, outcome = ?, loot = ?, chance = ?, executed_at = ?,
       turn_id = '', stage = 0
     WHERE guild_id = ? AND id = ? AND status IN ('planning', 'running')`),
  heistHistory: db.prepare(
    `SELECT h.* FROM heists h JOIN heist_crew c ON c.heist_id = h.id
     WHERE h.guild_id = ? AND c.user_id = ? AND h.status NOT IN ('planning', 'running')
     ORDER BY h.id DESC LIMIT ?`),

  addCrew: db.prepare(
    `INSERT INTO heist_crew (heist_id, guild_id, user_id, joined_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (heist_id, user_id) DO NOTHING`),
  removeCrew: db.prepare('DELETE FROM heist_crew WHERE heist_id = ? AND user_id = ?'),
  crewOf: db.prepare('SELECT * FROM heist_crew WHERE heist_id = ? ORDER BY joined_at ASC'),
  // Auch während des Durchlaufs ('running'): Wer mitten im Ding steckt, darf
  // weder ein zweites planen noch aussteigen – und muss seine Szene finden.
  crewMembership: db.prepare(
    `SELECT c.*, h.status FROM heist_crew c JOIN heists h ON h.id = c.heist_id
     WHERE c.guild_id = ? AND c.user_id = ? AND h.status IN ('planning', 'running')
     LIMIT 1`),
  setShare: db.prepare(
    'UPDATE heist_crew SET share = ? WHERE heist_id = ? AND user_id = ?'),

  // --- Der laufende Durchlauf ---
  startRun: db.prepare(
    `UPDATE heists SET status = 'running', stage = ?, stages = ?, turn_id = ?,
       turn_at = ?, scenes = ?, odds_mod = 0, loot_mod = 0, heat_mod = 0
     WHERE guild_id = ? AND id = ? AND status = 'planning'`),
  advanceRun: db.prepare(
    `UPDATE heists SET stage = ?, turn_id = ?, turn_at = ?,
       odds_mod = ?, loot_mod = ?, heat_mod = ?
     WHERE guild_id = ? AND id = ? AND status = 'running' AND stage = ?`),
  addCall: db.prepare(
    `INSERT INTO heist_calls (heist_id, stage, guild_id, user_id, scene, option, odds, loot, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (heist_id, stage) DO NOTHING`),
  callsOf: db.prepare(
    'SELECT * FROM heist_calls WHERE heist_id = ? ORDER BY stage'),

  addPrep: db.prepare(
    `INSERT INTO heist_preps (heist_id, prep, user_id, done_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (heist_id, prep) DO NOTHING`),
  prepsOf: db.prepare('SELECT * FROM heist_preps WHERE heist_id = ?'),

  getCriminal: db.prepare('SELECT * FROM criminals WHERE guild_id = ? AND user_id = ?'),
  createCriminal: db.prepare(
    `INSERT INTO criminals (guild_id, user_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO NOTHING`),
  saveCriminal: db.prepare(
    `UPDATE criminals SET heat = ?, heat_at = ?, jailed_until = ?, heists = ?,
       busted = ?, loot_total = ?, last_heist_at = ?, last_prep_at = ?,
       cooldown_until = ?
     WHERE guild_id = ? AND user_id = ?`),
  topCriminals: db.prepare(
    `SELECT * FROM criminals WHERE guild_id = ? AND loot_total > 0
     ORDER BY loot_total DESC LIMIT ?`),
  clearCrime: db.prepare('DELETE FROM criminals WHERE guild_id = ? AND user_id = ?'),
  clearCrewOf: db.prepare('DELETE FROM heist_crew WHERE guild_id = ? AND user_id = ?'),

  // --- Musik ---
  getArtist: db.prepare('SELECT * FROM artists WHERE guild_id = ? AND user_id = ?'),
  createArtist: db.prepare(
    `INSERT INTO artists (guild_id, user_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO NOTHING`),
  // Eine Aktion = EINE Anweisung (§7).
  saveArtist: db.prepare(
    `UPDATE artists SET
       genre = ?, persona = ?, listeners = ?, buzz = ?, songs = ?, releases = ?,
       shows = ?, streams_total = ?, earned_total = ?, peak_listeners = ?,
       best_chart = ?, hype = ?, last_action_at = ?, last_record_at = ?,
       last_release_at = ?, last_show_at = ?, touched_at = ?,
       paid_through = ?, started_at = ?
     WHERE guild_id = ? AND user_id = ?`),
  topArtists: db.prepare(
    `SELECT * FROM artists WHERE guild_id = ? AND listeners > 0
     ORDER BY listeners DESC LIMIT ?`),
  clearArtist: db.prepare('DELETE FROM artists WHERE guild_id = ? AND user_id = ?'),

  insertContract: db.prepare(
    `INSERT INTO artist_contracts (guild_id, user_id, kind, agency, country, status,
                                   created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 'offer', ?, ?) RETURNING *`),
  getContract: db.prepare('SELECT * FROM artist_contracts WHERE guild_id = ? AND id = ?'),
  openContract: db.prepare(
    `SELECT * FROM artist_contracts WHERE guild_id = ? AND user_id = ? AND status = 'offer'
       AND expires_at > ? ORDER BY id DESC LIMIT 1`),
  activeContract: db.prepare(
    `SELECT * FROM artist_contracts WHERE guild_id = ? AND user_id = ? AND status = 'active'
     ORDER BY id DESC LIMIT 1`),
  setContractStatus: db.prepare(
    `UPDATE artist_contracts SET status = ?, signed_at = ?, ends_at = ?
     WHERE guild_id = ? AND id = ?`),
  contractHistory: db.prepare(
    `SELECT * FROM artist_contracts WHERE guild_id = ? AND user_id = ?
       AND status IN ('done', 'broken')
     ORDER BY id DESC LIMIT ?`),
  clearContracts: db.prepare('DELETE FROM artist_contracts WHERE guild_id = ? AND user_id = ?'),

  // --- Kontakte ---
  getContact: db.prepare(
    'SELECT * FROM contacts WHERE guild_id = ? AND user_id = ? AND contact_id = ?'),
  contactsOf: db.prepare('SELECT * FROM contacts WHERE guild_id = ? AND user_id = ?'),
  // Eine Anfrage = EINE Anweisung (§7). `draht` ist abgeleitet und wird
  // ausschließlich hier geschrieben – eine Quelle, kein zweites Buch.
  saveContact: db.prepare(
    `INSERT INTO contacts (guild_id, user_id, contact_id, draht, respekt, vertrauen,
                           boden, tries, yes, last_try, last_move, ignored_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, contact_id) DO UPDATE SET
       draht = excluded.draht, respekt = excluded.respekt,
       vertrauen = excluded.vertrauen, boden = excluded.boden,
       tries = excluded.tries, yes = excluded.yes,
       last_try = excluded.last_try, last_move = excluded.last_move,
       ignored_at = excluded.ignored_at`),

  memoryOf: db.prepare(
    `SELECT * FROM contact_memory
      WHERE guild_id = ? AND user_id = ? AND contact_id = ?
      ORDER BY id DESC LIMIT ?`),
  memoryCount: db.prepare(
    `SELECT COUNT(*) AS n FROM contact_memory
      WHERE guild_id = ? AND user_id = ? AND contact_id = ?`),
  insertMemory: db.prepare(
    `INSERT INTO contact_memory (guild_id, user_id, contact_id, at, art, detail,
                                 d_respekt, d_vertrauen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  // Gekappt wird nach `id DESC` – AUTOINCREMENT, also Einfügereihenfolge.
  pruneMemory: db.prepare(
    `DELETE FROM contact_memory
      WHERE guild_id = ? AND user_id = ? AND contact_id = ?
        AND id NOT IN (SELECT id FROM contact_memory
                        WHERE guild_id = ? AND user_id = ? AND contact_id = ?
                        ORDER BY id DESC LIMIT ?)`),
  clearMemoryOf: db.prepare(
    'DELETE FROM contact_memory WHERE guild_id = ? AND user_id = ?'),
  clearContactsOf: db.prepare('DELETE FROM contacts WHERE guild_id = ? AND user_id = ?'),

  // --- Beefs ---
  beefsOf: db.prepare('SELECT * FROM beefs WHERE guild_id = ? AND user_id = ?'),
  beefRow: db.prepare(
    'SELECT * FROM beefs WHERE guild_id = ? AND user_id = ? AND contact_id = ?'),
  // Ein Beef = EINE Anweisung (§7).
  saveBeef: db.prepare(
    `INSERT INTO beefs (guild_id, user_id, contact_id, hitze, runden_ich, runden_er,
                        last_hit, last_cool, konter_at, angefangen, status, bonus_until)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, contact_id) DO UPDATE SET
       hitze = excluded.hitze, runden_ich = excluded.runden_ich,
       runden_er = excluded.runden_er, last_hit = excluded.last_hit,
       last_cool = excluded.last_cool, konter_at = excluded.konter_at,
       angefangen = excluded.angefangen, status = excluded.status,
       bonus_until = excluded.bonus_until`),
  clearBeefsOf: db.prepare('DELETE FROM beefs WHERE guild_id = ? AND user_id = ?'),

  // --- Gegenanfragen, Projekte, Zustelluhr (5c) ---
  angeboteOf: db.prepare(
    'SELECT * FROM angebote WHERE guild_id = ? AND user_id = ? ORDER BY id'),
  angebotRow: db.prepare('SELECT * FROM angebote WHERE guild_id = ? AND id = ?'),
  insertAngebot: db.prepare(
    `INSERT INTO angebote (guild_id, user_id, art, contact_id, erstellt, frist, status)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  saveAngebot: db.prepare('UPDATE angebote SET status = ? WHERE guild_id = ? AND id = ?'),
  clearAngeboteOf: db.prepare('DELETE FROM angebote WHERE guild_id = ? AND user_id = ?'),

  projekteOf: db.prepare(
    'SELECT * FROM projekte WHERE guild_id = ? AND user_id = ? ORDER BY id'),
  projektRow: db.prepare('SELECT * FROM projekte WHERE guild_id = ? AND id = ?'),
  insertProjekt: db.prepare(
    `INSERT INTO projekte (guild_id, user_id, art, contact_id, stunden_soll,
                           stunden_ist, frist, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  saveProjekt: db.prepare(
    `UPDATE projekte SET stunden_ist = ?, frist = ?, status = ?
     WHERE guild_id = ? AND id = ?`),
  clearProjekteOf: db.prepare('DELETE FROM projekte WHERE guild_id = ? AND user_id = ?'),

  angebotUhr: db.prepare('SELECT * FROM angebot_uhr WHERE guild_id = ? AND user_id = ?'),
  // Die Uhr = EINE Anweisung (§7).
  saveAngebotUhr: db.prepare(
    `INSERT INTO angebot_uhr (guild_id, user_id, last_roll, abgelehnt_folge, pause_bis)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       last_roll = excluded.last_roll, abgelehnt_folge = excluded.abgelehnt_folge,
       pause_bis = excluded.pause_bis`),
  clearAngebotUhr: db.prepare('DELETE FROM angebot_uhr WHERE guild_id = ? AND user_id = ?'),

  boostRow: db.prepare(
    'SELECT * FROM contact_boosts WHERE guild_id = ? AND user_id = ? AND kind = ?'),
  getBoost: db.prepare(
    `SELECT * FROM contact_boosts
     WHERE guild_id = ? AND user_id = ? AND kind = ? AND until > ?`),
  setBoost: db.prepare(
    `INSERT INTO contact_boosts (guild_id, user_id, kind, factor, extra, until,
                                 contact_id, request_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, kind) DO UPDATE SET
       factor = excluded.factor, extra = excluded.extra, until = excluded.until,
       contact_id = excluded.contact_id, request_id = excluded.request_id`),
  deleteBoost: db.prepare(
    'DELETE FROM contact_boosts WHERE guild_id = ? AND user_id = ? AND kind = ?'),
  clearBoosts: db.prepare('DELETE FROM contact_boosts WHERE guild_id = ? AND user_id = ?'),

  // --- Creator-Netzwerk ---
  getCreator: db.prepare(
    'SELECT * FROM creator_channels WHERE guild_id = ? AND user_id = ? AND platform = ?'),
  allCreator: db.prepare(
    'SELECT * FROM creator_channels WHERE guild_id = ? AND user_id = ?'),
  createCreator: db.prepare(
    `INSERT INTO creator_channels (guild_id, user_id, platform, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, platform) DO NOTHING`),
  // Eine Aktion = EINE Anweisung. Zwischen ihr und dem nächsten await kann kein
  // zweiter Klick dazwischenfunken (§7) – der findet den Cooldown vor.
  saveCreator: db.prepare(
    `UPDATE creator_channels SET
       followers = ?, subs = ?, hype = ?, actions = ?, views_total = ?,
       earned_total = ?, peak_audience = ?, peak_followers = ?,
       last_action_at = ?, touched_at = ?, stock = ?, stock_paid_through = ?,
       last_title = ?, locked_until = ?
     WHERE guild_id = ? AND user_id = ? AND platform = ?`),
  // Übertrag auf eine andere Plattform: erst den aufgelaufenen Verfall
  // anwenden (Faktor), dann den Zuwachs – in EINER Anweisung.
  addCreatorFollowers: db.prepare(
    `UPDATE creator_channels
       SET followers = MAX(0, CAST(followers * ? AS INTEGER) + ?), touched_at = ?
     WHERE guild_id = ? AND user_id = ? AND platform = ?`),
  topCreator: db.prepare(
    `SELECT * FROM creator_channels WHERE guild_id = ? AND platform = ? AND followers > 0
     ORDER BY followers DESC LIMIT ?`),
  topCreatorTotal: db.prepare(
    `SELECT user_id, SUM(followers) AS followers, SUM(earned_total) AS earned
     FROM creator_channels WHERE guild_id = ?
     GROUP BY user_id HAVING followers > 0 ORDER BY followers DESC LIMIT ?`),
  clearCreator: db.prepare('DELETE FROM creator_channels WHERE guild_id = ? AND user_id = ?'),

  // --- Vorfälle mit Entscheidung ---
  insertEvent: db.prepare(
    `INSERT INTO creator_events (guild_id, user_id, kind, platform, status, created_at, expires_at, ref_id)
     VALUES (?, ?, ?, ?, 'open', ?, ?, ?) RETURNING *`),
  getEvent: db.prepare('SELECT * FROM creator_events WHERE guild_id = ? AND id = ?'),
  openEvent: db.prepare(
    `SELECT * FROM creator_events WHERE guild_id = ? AND user_id = ? AND status = 'open'
     ORDER BY id DESC LIMIT 1`),
  overdueEvents: db.prepare(
    `SELECT * FROM creator_events WHERE guild_id = ? AND user_id = ? AND status = 'open'
       AND expires_at <= ?`),
  resolveEvent: db.prepare(
    `UPDATE creator_events SET status = ?, choice = ?, outcome = ?, effect = ?, decided_at = ?
     WHERE guild_id = ? AND id = ? AND status = 'open'`),
  eventHistory: db.prepare(
    `SELECT * FROM creator_events WHERE guild_id = ? AND user_id = ? AND status <> 'open'
     ORDER BY id DESC LIMIT ?`),
  lastEvent: db.prepare(
    `SELECT MAX(created_at) AS at FROM creator_events WHERE guild_id = ? AND user_id = ?`),
  clearEvents: db.prepare('DELETE FROM creator_events WHERE guild_id = ? AND user_id = ?'),
  // Dieselben zwei Sperrabfragen, auf einen Bereich eingeschränkt.
  openEventIn: Object.fromEntries(Object.entries(EVENT_DOMAIN_SQL).map(([domain, where]) =>
    [domain, db.prepare(
      `SELECT * FROM creator_events WHERE guild_id = ? AND user_id = ? AND status = 'open'
         AND ${where} ORDER BY id DESC LIMIT 1`)])),
  lastEventIn: Object.fromEntries(Object.entries(EVENT_DOMAIN_SQL).map(([domain, where]) =>
    [domain, db.prepare(
      `SELECT MAX(created_at) AS at FROM creator_events WHERE guild_id = ? AND user_id = ?
         AND ${where}`)])),

  decisionUhr: db.prepare(
    'SELECT * FROM decision_uhr WHERE guild_id = ? AND user_id = ? AND domain = ?'),
  // Die Uhr = EINE Anweisung (§7).
  saveDecisionUhr: db.prepare(
    `INSERT INTO decision_uhr (guild_id, user_id, domain, last_roll)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id, domain) DO UPDATE SET last_roll = excluded.last_roll`),
  lockCreator: db.prepare(
    `UPDATE creator_channels SET locked_until = ?
     WHERE guild_id = ? AND user_id = ? AND platform = ?`),

  // --- Sponsorenverträge ---
  insertDeal: db.prepare(
    `INSERT INTO creator_deals
       (guild_id, user_id, brand, emoji, platform, format, quota, payout, penalty,
        status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  getDeal: db.prepare('SELECT * FROM creator_deals WHERE guild_id = ? AND id = ?'),
  listDeals: db.prepare(
    `SELECT * FROM creator_deals WHERE guild_id = ? AND user_id = ? AND status = ?
     ORDER BY id DESC`),
  activeDeal: db.prepare(
    `SELECT * FROM creator_deals WHERE guild_id = ? AND user_id = ? AND status = 'active'
     ORDER BY id DESC LIMIT 1`),
  countOffers: db.prepare(
    `SELECT COUNT(*) AS n FROM creator_deals
     WHERE guild_id = ? AND user_id = ? AND status = 'offer' AND expires_at > ?`),
  acceptDeal: db.prepare(
    `UPDATE creator_deals SET status = 'active', accepted_at = ?, deadline = ?
     WHERE guild_id = ? AND id = ? AND status = 'offer'`),
  setDealStatus: db.prepare(
    'UPDATE creator_deals SET status = ? WHERE guild_id = ? AND id = ?'),
  advanceDeal: db.prepare(
    'UPDATE creator_deals SET done = done + 1 WHERE guild_id = ? AND id = ?'),
  expireOffers: db.prepare(
    `UPDATE creator_deals SET status = 'expired'
     WHERE guild_id = ? AND user_id = ? AND status = 'offer' AND expires_at <= ?`),
  dealHistory: db.prepare(
    `SELECT * FROM creator_deals WHERE guild_id = ? AND user_id = ?
       AND status IN ('done', 'failed')
     ORDER BY id DESC LIMIT ?`),
  clearDeals: db.prepare('DELETE FROM creator_deals WHERE guild_id = ? AND user_id = ?'),

  getCreatorState: db.prepare(
    'SELECT * FROM creator_state WHERE guild_id = ? AND user_id = ?'),
  createCreatorState: db.prepare(
    `INSERT INTO creator_state (guild_id, user_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO NOTHING`),
  saveCreatorState: db.prepare(
    `UPDATE creator_state SET day = ?, time_used = ?, boost = ?, boost_until = ?,
       community = ?, community_at = ?, fatigue = ?, fatigue_at = ?, merch_at = ?,
       language = ?, language_at = ?
     WHERE guild_id = ? AND user_id = ?`),
  clearCreatorState: db.prepare('DELETE FROM creator_state WHERE guild_id = ? AND user_id = ?'),

  // --- Staatskasse ---
  getTreasury: db.prepare('SELECT * FROM treasury WHERE guild_id = ?'),
  // Eine Anweisung je Zufluss: anlegen oder aufaddieren.
  addTreasury: db.prepare(
    `INSERT INTO treasury (guild_id, balance, vat_total, tax_total,
                           spend_base, income_base, bookings, started_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (guild_id) DO UPDATE SET
       balance     = balance     + excluded.balance,
       vat_total   = vat_total   + excluded.vat_total,
       tax_total   = tax_total   + excluded.tax_total,
       spend_base  = spend_base  + excluded.spend_base,
       income_base = income_base + excluded.income_base,
       bookings    = bookings    + 1,
       updated_at  = excluded.updated_at`),
  addTreasuryCountry: db.prepare(
    `INSERT INTO treasury_countries (guild_id, country, balance, vat_total, tax_total,
                                     spend_base, income_base, bookings, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT (guild_id, country) DO UPDATE SET
       balance     = balance     + excluded.balance,
       vat_total   = vat_total   + excluded.vat_total,
       tax_total   = tax_total   + excluded.tax_total,
       spend_base  = spend_base  + excluded.spend_base,
       income_base = income_base + excluded.income_base,
       bookings    = bookings    + 1,
       updated_at  = excluded.updated_at`),
  treasuryCountries: db.prepare(
    'SELECT * FROM treasury_countries WHERE guild_id = ? ORDER BY balance DESC'),
  treasuryCountry: db.prepare(
    'SELECT * FROM treasury_countries WHERE guild_id = ? AND country = ?'),
  clearTreasuryCountries: db.prepare('DELETE FROM treasury_countries WHERE guild_id = ?'),
  countryPopulation: db.prepare(
    `SELECT home_country AS country, COUNT(*) AS n FROM player_stats
     WHERE guild_id = ? AND home_country <> '' GROUP BY home_country`),

  addTreasurySource: db.prepare(
    `INSERT INTO treasury_sources (guild_id, source, kind, amount, base, bookings)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT (guild_id, source, kind) DO UPDATE SET
       amount   = amount   + excluded.amount,
       base     = base     + excluded.base,
       bookings = bookings + 1`),
  topTreasurySources: db.prepare(
    `SELECT source,
            SUM(amount)   AS amount,
            SUM(base)     AS base,
            SUM(bookings) AS bookings,
            SUM(CASE WHEN kind = 'vat' THEN amount ELSE 0 END) AS vat,
            SUM(CASE WHEN kind = 'tax' THEN amount ELSE 0 END) AS tax
     FROM treasury_sources WHERE guild_id = ?
     GROUP BY source ORDER BY amount DESC LIMIT ?`),
  addTreasuryPayer: db.prepare(
    `INSERT INTO treasury_payers (guild_id, account_id, amount, vat, tax, bookings)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT (guild_id, account_id) DO UPDATE SET
       amount   = amount   + excluded.amount,
       vat      = vat      + excluded.vat,
       tax      = tax      + excluded.tax,
       bookings = bookings + 1`),
  topTreasuryPayers: db.prepare(
    'SELECT * FROM treasury_payers WHERE guild_id = ? ORDER BY amount DESC LIMIT ?'),
  treasuryPayer: db.prepare(
    'SELECT * FROM treasury_payers WHERE guild_id = ? AND account_id = ?'),
  logTreasury: db.prepare(
    `INSERT INTO treasury_log (guild_id, account_id, kind, base, amount, source, reason, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  treasuryLog: db.prepare(
    'SELECT * FROM treasury_log WHERE guild_id = ? ORDER BY id DESC LIMIT ?'),
  // Alles außer den letzten N Zeilen wegwerfen – das Log ist reine Anzeige.
  trimTreasuryLog: db.prepare(
    `DELETE FROM treasury_log WHERE guild_id = ? AND id NOT IN
       (SELECT id FROM treasury_log WHERE guild_id = ? ORDER BY id DESC LIMIT ?)`),
  clearTreasury: db.prepare('DELETE FROM treasury WHERE guild_id = ?'),
  clearTreasurySources: db.prepare('DELETE FROM treasury_sources WHERE guild_id = ?'),
  clearTreasuryPayers: db.prepare('DELETE FROM treasury_payers WHERE guild_id = ?'),
  clearTreasuryLog: db.prepare('DELETE FROM treasury_log WHERE guild_id = ?'),
};

/** Führt fn in einer Transaktion aus; bei einem Fehler wird alles zurückgerollt. */
function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * @param {string|null} brand Auf eine Marke einschränken, null = alle.
 * @param {'car'|'gear'} kind Autos oder Ausrüstung.
 */
function listItems(guildId, page = 1, brand = null, kind = 'car') {
  const offset = (page - 1) * PAGE_SIZE;
  const total = brand
    ? stmt.countItemsByBrand.get(guildId, kind, brand).n
    : stmt.countItems.get(guildId, kind).n;
  const items = brand
    ? stmt.listItemsByBrand.all(guildId, kind, brand, PAGE_SIZE, offset)
    : stmt.listItems.all(guildId, kind, PAGE_SIZE, offset);
  return { items, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)), page, brand, kind };
}

/** Besitzt der Spieler einen Artikel mit diesem Namen? */
function ownsNamed(guildId, userId, name) {
  return stmt.ownsNamed.get(guildId, userId, name) ?? null;
}

/** Wert des teuersten Autos des Spielers (0 = keins). */
function bestCarValue(guildId, userId) {
  return stmt.bestCarValue.get(guildId, userId).best;
}

/** Alle Artikel einer Art – für Seed-Abgleiche. */
function allItemsOfKind(guildId, kind) {
  return stmt.allItemsOfKind.all(guildId, kind);
}

// -------------------------------------------------------- Immobilien & Miete

/** Stellplätze aus gekauften Immobilien. */
/**
 * Stellplätze aus eigenen Immobilien – nur die im angegebenen Land.
 *
 * Wer umzieht, kann seine Wohnung im alten Land nicht mitnehmen: Sie bleibt
 * sein Eigentum und behält ihren Wert, aber wohnen und parken lässt sich dort
 * nicht mehr. Bestandsdaten ohne Land zählen als Inland.
 */
function ownedGarageSlots(guildId, userId, country = '') {
  return stmt.ownedGarage.get(guildId, userId, country).slots;
}

/** Wie viele Autos der Spieler besitzt. */
function carsOwned(guildId, userId) {
  return stmt.carsOwned.get(guildId, userId).n;
}

/** Alle gekauften Immobilien eines Spielers. */
function listOwnedProperties(guildId, userId) {
  return stmt.listOwnedProperties.all(guildId, userId);
}

/** Alles, was ein Spieler von einer Art besitzt. */
function ownedOfKind(guildId, userId, kind) {
  return stmt.ownedOfKind.all(guildId, userId, kind);
}

/** Das laufende Mietverhältnis, oder null. */
function getRental(guildId, userId) {
  return stmt.getRental.get(guildId, userId) ?? null;
}

/**
 * @param {number} dailyPrice Der vereinbarte Tagespreis. Bei Spieler-
 *   Vermietung weicht er vom Katalogwert des Objekts ab.
 */
function startRental(guildId, userId, itemId, paidThrough, paidNow, landlordId = '', dailyPrice = 0) {
  stmt.startRental.run(guildId, userId, itemId, Date.now(), paidThrough, paidNow);
  stmt.setLandlord.run(landlordId, dailyPrice, guildId, userId);
  return getRental(guildId, userId);
}

// ------------------------------------------------- Vermietung durch Spieler

function createOffer(guildId, landlordId, itemId, price) {
  return stmt.createOffer.get(guildId, itemId, landlordId, price, Date.now());
}

function deleteOffer(guildId, landlordId, offerId) {
  return stmt.deleteOffer.run(guildId, offerId, landlordId).changes > 0;
}

function getOffer(guildId, offerId) {
  return stmt.getOffer.get(guildId, offerId) ?? null;
}

function listOffers(guildId, page = 1) {
  const total = stmt.countOffers.get(guildId).n;
  const items = stmt.listOffers.all(guildId, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { items, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)), page };
}

function listOffersOf(guildId, landlordId) {
  return stmt.listOffersOf.all(guildId, landlordId);
}

/** Ist dieses Angebot gerade belegt? */
function offerTaken(guildId, itemId, landlordId) {
  return stmt.offerTaken.get(guildId, itemId, landlordId).n > 0;
}

/** Alle Mietverhältnisse, bei denen dieser Spieler Vermieter ist. */
function tenantsOf(guildId, landlordId) {
  return stmt.tenantsOf.all(guildId, landlordId);
}

/** Der Mieter eines konkreten Objekts, oder null. */
function tenantOfOffer(guildId, itemId, landlordId) {
  return stmt.tenantOfOffer.get(guildId, itemId, landlordId) ?? null;
}

function setTenantName(guildId, userId, name) {
  stmt.setTenantName.run(name, guildId, userId);
}

function touchOffer(guildId, offerId, when = Date.now()) {
  stmt.touchOffer.run(when, guildId, offerId);
}

// --------------------------------------------------------- NPC-Anzeigen

function insertNpcListing(entry) {
  return stmt.insertNpc.get(
    entry.guildId, entry.itemId, entry.kind, entry.mode, entry.seller,
    entry.note ?? '', entry.price, entry.condition ?? 100, entry.deal,
    Date.now(), entry.expiresAt);
}

/** Aktive Anzeigen einer Art. */
function listNpcListings(guildId, kind, now = Date.now()) {
  return stmt.listNpc.all(guildId, kind, now);
}

function getNpcListing(guildId, id) {
  return stmt.getNpc.get(guildId, id) ?? null;
}

function deleteNpcListing(guildId, id) {
  return stmt.deleteNpc.run(guildId, id).changes > 0;
}

/** Räumt abgelaufene Anzeigen weg. */
function purgeExpiredNpc(guildId, now = Date.now()) {
  return stmt.purgeExpiredNpc.run(guildId, now).changes;
}

function countNpcListings(guildId, kind, now = Date.now()) {
  return stmt.countNpc.get(guildId, kind, now).n;
}

/** Welche Artikel schon in einer aktiven Anzeige stecken (keine Dubletten). */
function npcItemIds(guildId, kind, now = Date.now()) {
  return new Set(stmt.npcItemIds.all(guildId, kind, now).map((r) => r.item_id));
}

/** Zeitpunkt der letzten Ankunftsprüfung, oder null. */
function getNpcSpawn(guildId, kind) {
  return stmt.getNpcSpawn.get(guildId, kind) ?? null;
}

function setNpcSpawn(guildId, kind, when) {
  stmt.setNpcSpawn.run(guildId, kind, when);
}

/** Setzt den Ankunftszähler zurück – der Markt startet wieder bei null. */
function clearNpcSpawn(guildId, kind) {
  return stmt.clearNpcSpawn.run(guildId, kind).changes > 0;
}

// -------------------------------------------------------------- Postfach

function createMessage(m) {
  return stmt.insertMessage.get(
    m.guildId, m.userId, m.type, m.title, m.body ?? '', m.sender ?? '',
    m.amount ?? 0, m.itemId ?? null, m.listingId ?? null,
    Date.now(), m.expiresAt ?? null);
}

function listMessages(guildId, userId, page = 1) {
  const total = stmt.countMessages.get(guildId, userId).n;
  const items = stmt.listMessages.all(guildId, userId, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { items, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)), page };
}

function countUnread(guildId, userId) {
  return stmt.countUnread.get(guildId, userId).n;
}

function getMessage(guildId, id) {
  return stmt.getMessage.get(guildId, id) ?? null;
}

/** Schließt eine Nachricht ab ('accepted' | 'declined' | 'paid' | 'expired'). */
function resolveMessage(guildId, id, how) {
  return stmt.resolveMessage.run(how, guildId, id).changes > 0;
}

function markMessagesRead(guildId, userId) {
  return stmt.markRead.run(Date.now(), guildId, userId).changes;
}

/** Lässt abgelaufene Angebote verfallen. */
function expireMessages(guildId, now = Date.now()) {
  return stmt.expireMessages.run(guildId, now).changes;
}

/** Zieht alle offenen Angebote zu einem Inserat zurück. */
function cancelOffersFor(guildId, listingId) {
  return stmt.cancelOffersFor.run(guildId, listingId).changes;
}

/**
 * Räumt eine Nachricht weg. Rechnungen bleiben bestehen – Schulden lassen sich
 * nicht wegklicken.
 * @returns {boolean} true, wenn wirklich etwas entfernt wurde.
 */
function deleteMessage(guildId, userId, id) {
  return stmt.deleteMessage.run(guildId, userId, id).changes > 0;
}

/** Leert das Postfach (außer Rechnungen). @returns Anzahl entfernter Nachrichten. */
function clearMessages(guildId, userId) {
  return stmt.clearMessages.run(guildId, userId).changes;
}

/** Wie viele Nachrichten sich überhaupt löschen lassen (ohne Rechnungen). */
function countDeletable(guildId, userId) {
  return stmt.countDeletable.get(guildId, userId).n;
}

/** Alle eigenen Inserate mit Prüfzeitpunkt. */
function ownListings(guildId, sellerId) {
  return stmt.ownListings.all(guildId, sellerId);
}

function touchListing(guildId, listingId, when = Date.now()) {
  stmt.touchListing.run(when, guildId, listingId);
}

// -------------------------------------------------------------- Blackjack

/** Laufende Blackjack-Runde eines Spielers, mit geparsten Karten. */
function getGame(guildId, userId) {
  const row = stmt.getGame.get(guildId, userId);
  if (!row) return null;
  return {
    ...row,
    shoe: JSON.parse(row.shoe),
    player: JSON.parse(row.player),
    dealer: JSON.parse(row.dealer),
  };
}

function setGame(guildId, userId, bet, state) {
  stmt.setGame.run(guildId, userId, bet,
    JSON.stringify(state.shoe), JSON.stringify(state.player),
    JSON.stringify(state.dealer), Date.now());
}

function updateGame(guildId, userId, state) {
  stmt.updateGame.run(
    JSON.stringify(state.shoe), JSON.stringify(state.player),
    JSON.stringify(state.dealer), guildId, userId);
}

function clearGame(guildId, userId) {
  return stmt.clearGame.run(guildId, userId).changes > 0;
}

// ------------------------------------------------------------ Gnadenfrist

function getGrace(guildId, userId) {
  return stmt.getGrace.get(guildId, userId) ?? null;
}

function startGrace(guildId, userId, since = Date.now()) {
  stmt.startGrace.run(guildId, userId, since);
  return getGrace(guildId, userId);
}

function clearGrace(guildId, userId) {
  return stmt.clearGrace.run(guildId, userId).changes > 0;
}

/** Autos eines Spielers in zufälliger Reihenfolge. */
function randomCars(guildId, userId) {
  return stmt.randomCars.all(guildId, userId);
}

// ---------------------------------------------------------------- Zustand

/** Setzt den Zustand eines Fahrzeugs (0–100). */
function setCondition(guildId, userId, itemId, value) {
  return stmt.setCondition.run(
    Math.min(100, Math.max(0, Math.round(value))), guildId, userId, itemId).changes > 0;
}

/** Autos eines Spielers, teuerste zuerst. */
function carsByValue(guildId, userId) {
  return stmt.carsByValue.all(guildId, userId);
}

function getStreetWatch(guildId, userId) {
  return stmt.getStreetWatch.get(guildId, userId) ?? null;
}

function setStreetWatch(guildId, userId, when = Date.now()) {
  stmt.setStreetWatch.run(guildId, userId, when);
}

/**
 * Vergisst den Prüfzeitpunkt – der nächste Aufruf gilt wieder als "erstes Mal"
 * und holt nichts rückwirkend nach. Gedacht für Tests und Resets.
 */
function clearStreetWatch(guildId, userId) {
  return stmt.clearStreetWatch.run(guildId, userId).changes > 0;
}

/** Nimmt ein Auto aus dem Inventar (Zwangsverkauf). */
function removeCar(guildId, userId, itemId) {
  return transaction(() => {
    stmt.removeFromInventory.run(1, guildId, userId, itemId);
    stmt.pruneInventory.run();
    return true;
  });
}

function endRental(guildId, userId) {
  return stmt.endRental.run(guildId, userId).changes > 0;
}

function extendRental(guildId, userId, paidThrough, amount) {
  stmt.extendRental.run(paidThrough, amount, guildId, userId);
}

/** Wie viele Spieler dieses Objekt gerade mieten (zählt gegen den Bestand). */
function countRentersOf(guildId, itemId) {
  return stmt.countRentersOf.get(guildId, itemId).n;
}

// ------------------------------------------------------------- Anstellung

function getEmployment(guildId, userId) {
  return stmt.getEmployment.get(guildId, userId) ?? null;
}

function setEmployment(guildId, userId, jobId) {
  stmt.setEmployment.run(guildId, userId, jobId, Date.now());
  return getEmployment(guildId, userId);
}

/** Setzt Rang und die Schichtzahl, bei der er erreicht wurde. */
function promote(guildId, userId, rank, atShifts) {
  stmt.promote.run(Math.max(0, Math.round(rank)), Math.max(0, Math.round(atShifts)),
    guildId, userId);
}

function clearEmployment(guildId, userId) {
  return stmt.clearEmployment.run(guildId, userId).changes > 0;
}

/** @param {string} day Tagesstempel, z.B. "2026-07-20" – setzt den Tageszähler zurück. */
function recordShift(guildId, userId, amount, day, at = Date.now()) {
  stmt.recordShift.run(at, amount, day, day, guildId, userId);
}

/** Wie viele Schichten heute schon gearbeitet wurden. */
function shiftsToday(guildId, userId, day) {
  const e = stmt.getEmployment.get(guildId, userId);
  if (!e || e.work_day !== day) return 0;
  return e.shifts_today;
}

/**
 * Nimmt ein Stück eines Artikels aus dem Inventar (Verschleiß).
 * @returns {boolean} true, wenn tatsächlich etwas entfernt wurde.
 */
function consumeNamed(guildId, userId, name) {
  const changed = stmt.consumeNamed.run(guildId, userId, guildId, name).changes > 0;
  if (changed) stmt.pruneInventory.run();
  return changed;
}

/** Alle Marken mit Anzahl und Preisspanne – für die Marken-Auswahl. */
function listBrands(guildId) {
  return stmt.listBrands.all(guildId);
}

function getItem(guildId, itemId) {
  return stmt.getItem.get(guildId, itemId) ?? null;
}

function createItem({
  guildId, name, price, description = '', emoji = '', stock = null, createdBy,
  brand = '', imageUrl = '', attribution = '', kind = 'car', garage = 0, rent = 0,
}) {
  return stmt.createItem.get(
    guildId, name, price, description, emoji, stock, createdBy, Date.now(),
    brand, imageUrl, attribution, kind, garage, rent);
}

function deleteItem(guildId, itemId) {
  return stmt.deleteItem.run(guildId, itemId).changes > 0;
}

/**
 * Tauscht nur das Foto eines Artikels aus – Preis, Bestand und alle
 * Inventare bleiben unberührt. Gedacht für den Bildabgleich nach einer
 * Änderung an den *-images.json.
 */
function updateItemImage(guildId, name, imageUrl, attribution) {
  return stmt.updateItemImage.run(imageUrl, attribution, guildId, name).changes > 0;
}

function listInventory(guildId, userId, page = 1) {
  const total = stmt.countInventory.get(guildId, userId).n;
  const items = stmt.listInventory.all(guildId, userId, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { items, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)), page };
}

/**
 * Reserviert einen Kauf lokal: zieht den Lagerbestand ab und legt den Artikel
 * ins Inventar – beides in einer Transaktion. Wird VOR der Geldbuchung
 * aufgerufen, damit ein Fehlschlag lokal (und damit zuverlässig) rückgängig
 * gemacht werden kann.
 */
/** Beschädigte Autos eines Spielers (Zustand < 100), schlimmste zuerst. */
function listDamaged(guildId, userId, page = 1) {
  const total = stmt.countDamaged.get(guildId, userId).n;
  const items = stmt.listDamaged.all(guildId, userId, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { items, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)), page };
}

function stampCountry(guildId, userId, itemId, country) {
  db.prepare(
    `UPDATE inventory SET country = ?
     WHERE guild_id = ? AND user_id = ? AND item_id = ? AND country = ''`
  ).run(String(country ?? ''), guildId, String(userId), itemId);
}

function reservePurchase(guildId, userId, itemId, quantity) {
  return transaction(() => {
    const item = stmt.getItem.get(guildId, itemId);
    if (!item) return { ok: false, reason: 'not_found' };

    // stock === null bedeutet unbegrenzt.
    if (item.stock !== null) {
      const res = stmt.takeStock.run(quantity, itemId, quantity);
      if (res.changes === 0) return { ok: false, reason: 'out_of_stock', item };
    }

    stmt.addToInventory.run(guildId, userId, itemId, quantity);
    return { ok: true, item };
  });
}

/** Macht reservePurchase rückgängig (z.B. wenn die Geldbuchung fehlschlägt). */
function releasePurchase(guildId, userId, itemId, quantity, hadStock) {
  transaction(() => {
    stmt.removeFromInventory.run(quantity, guildId, userId, itemId);
    stmt.pruneInventory.run();
    if (hadStock) stmt.giveStock.run(quantity, itemId);
  });
}

/** Ein Artikel aus dem Besitz eines Users – null, wenn er ihn nicht hat. */
function getOwned(guildId, userId, itemId) {
  return stmt.getOwned.get(guildId, userId, itemId) ?? null;
}

/** Der teuerste Artikel im Besitz eines Users (für /showcase ohne Angabe). */
function getMostValuable(guildId, userId) {
  return stmt.getMostValuable.get(guildId, userId) ?? null;
}

/** Gesamtwert aller Artikel eines Users. */
function garageValue(guildId, userId) {
  return stmt.totalGarageValue.get(guildId, userId).value;
}

/** Kaufwert aller eigenen Immobilien eines Users. */
function propertyValue(guildId, userId) {
  return stmt.totalPropertyValue.get(guildId, userId).value;
}

// ------------------------------------------------------- Spielerstatistik

/**
 * Schreibt Erfahrung sowie Ein-/Ausgaben eines Users fort (alles additiv).
 * @param {{xp?: number, income?: number, expense?: number}} delta
 */
function addStats(guildId, userId, { xp = 0, income = 0, expense = 0 } = {}) {
  stmt.addStats.run(guildId, userId, Math.round(xp), Math.round(income), Math.round(expense));
}

/** Statistik eines Users – nie null, fehlende Zeilen zählen als 0. */
function getStats(guildId, userId) {
  return stmt.getStats.get(guildId, userId)
    ?? {
      guild_id: guildId, user_id: userId, xp: 0, income_total: 0, expense_total: 0,
      tagline: '', seen_version: '', home_country: '', moves: 0, home_at: 0,
    };
}

/** Merkt sich, welche Patchnotes-Version dieser Spieler schon gesehen hat. */
function setSeenVersion(guildId, userId, version) {
  stmt.setSeenVersion.run(guildId, userId, version);
}

/** Alle Spieler mit Statistik auf diesem Server – die Leaderboard-Teilnehmer. */
function listStats(guildId) {
  return stmt.listStats.all(guildId);
}

/** Setzt den Angeber-Spruch fürs Profil. */
function setTagline(guildId, userId, text) {
  stmt.setTagline.run(guildId, userId, text);
}

/** Setzt den Titel-Wunsch ('' = automatisch, 'none' = keiner). */
function setTitle(guildId, userId, kind) {
  stmt.setTitle.run(guildId, userId, String(kind ?? ''));
}

/** Zählt eine gemachte Aktivität mit (siehe activity.js). */
function bumpActivity(guildId, userId, kind, at = Date.now()) {
  stmt.bumpActivity.run(guildId, String(userId), String(kind), at);
}

/** Alle Aktivitäten eines Spielers, häufigste zuerst. */
function activityOf(guildId, userId) {
  return stmt.activityOf.all(guildId, String(userId));
}

/**
 * Merkt sich, dass dieser Artikel bewusst gelöscht wurde – dann trägt der
 * Abgleich ihn nicht wieder nach.
 */
function rememberRemoved(guildId, kind, name, at = Date.now()) {
  stmt.rememberRemoved.run(guildId, String(kind), String(name).toLowerCase(), at);
}

/** Die Namen (klein geschrieben), die für diese Art nicht nachgetragen werden. */
function removedNames(guildId, kind) {
  return new Set(stmt.removedNames.all(guildId, String(kind)).map((r) => r.name_key));
}

/** Nimmt einen Artikel von der Sperrliste – er darf wieder nachgetragen werden. */
function forgetRemoved(guildId, kind, name) {
  return stmt.forgetRemoved.run(guildId, String(kind), String(name).toLowerCase()).changes > 0;
}

/** Die verknüpfte Steam-ID eines Spielers (oder null). */
function csLinkOf(guildId, userId) {
  return stmt.csLinkOf.get(guildId, String(userId)) ?? null;
}

/** Alle verknüpften Spieler einer Welt. */
function csLinks(guildId) {
  return stmt.csLinks.all(guildId);
}

/** Verknüpft (oder ersetzt) die Steam-ID; der Merker fürs letzte Match beginnt neu. */
function setCsLink(guildId, userId, steamId, lastMatch = null, at = Date.now()) {
  stmt.setCsLink.run(guildId, String(userId), String(steamId), lastMatch, at);
}

/** Merkt das zuletzt gemeldete Match. */
function setCsLastMatch(guildId, userId, matchId) {
  stmt.setCsLastMatch.run(matchId == null ? null : String(matchId), guildId, String(userId));
}

/** Löst die Verknüpfung. */
function clearCsLink(guildId, userId) {
  return stmt.clearCsLink.run(guildId, String(userId)).changes > 0;
}

/** Die zuletzt gemerkten Plätze 1–3 der Reichsten. */
function podiumOf(guildId) {
  return stmt.podiumOf.all(guildId);
}

/** Schreibt einen Platz fort. */
function setPodium(guildId, rank, userId, worth, at = Date.now()) {
  stmt.setPodium.run(guildId, Math.round(rank), String(userId), Math.round(worth), at);
}

/** Vergisst das Treppchen (Reset/Tests). */
function clearPodium(guildId) {
  return stmt.clearPodium.run(guildId).changes;
}

/** Setzt einen Zählerstand absolut (statt ihn zu erhöhen). */
function setActivity(guildId, userId, kind, count, at = Date.now()) {
  stmt.setActivity.run(guildId, String(userId), String(kind), Math.round(count), at);
}

/** Die Verbrecherakte – ohne sie anzulegen (null, wenn es keine gibt). */
function peekCriminal(guildId, userId) {
  return stmt.peekCriminal.get(guildId, String(userId)) ?? null;
}

// ---------------------------------------------------------------- Heimat

/** Setzt das Wohnsitzland und zählt Umzüge mit. */
function setHome(guildId, userId, country, { move = false, at = Date.now() } = {}) {
  db.prepare(
    `INSERT INTO player_stats (guild_id, user_id, home_country, moves, home_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       home_country = excluded.home_country,
       moves = moves + ?,
       home_at = excluded.home_at`
  ).run(guildId, String(userId), String(country), move ? 1 : 0, at, move ? 1 : 0);
}

// ----------------------------------------------------------- Storage-Wars

/** Die aktuell laufende Auktionsrunde, oder null. */
function activeRound(guildId, now = Date.now()) {
  return stmt.activeRound.get(guildId, now) ?? null;
}

/** Die jüngste Runde (egal ob beendet) – für die Pausen-Berechnung. */
function latestRound(guildId) {
  return stmt.latestRound.get(guildId) ?? null;
}

function insertRound(guildId, startedAt, endsAt, size) {
  return stmt.insertRound.get(guildId, startedAt, endsAt, size);
}

/** Setzt Startpreis und Schätzung neu – nur solange niemand geboten hat. */
function repriceLot(guildId, id, startPrice, estimate) {
  return stmt.repriceLot.run(
    Math.round(startPrice), Math.round(estimate), guildId, Number(id)).changes > 0;
}

/**
 * Verlängert ein laufendes Los und schiebt die Runde mit.
 *
 * Ohne das Nachschieben würden zwei Lose gleichzeitig live sein – die Ansicht
 * zeigt aber immer nur eines, und das zweite wäre unbietbar.
 *
 * @returns {boolean} ob verlängert wurde
 */
function extendLot(guildId, lot, deltaMs) {
  const delta = Math.round(deltaMs);
  if (delta <= 0) return false;
  return transaction(() => {
    if (stmt.extendLot.run(delta, delta, guildId, Number(lot.id)).changes === 0) return false;
    stmt.shiftLotsAfter.run(delta, delta, guildId, Number(lot.round_id), Number(lot.seq));
    stmt.extendRound.run(delta, guildId, Number(lot.round_id));
    return true;
  });
}

/** @param lot {guildId,roundId,seq,tier,seller,hint,peek,startPrice,contents,value,estimate,opensAt,endsAt} */
function insertLot(lot) {
  return parseLot(stmt.insertLot.get(
    lot.guildId, lot.roundId, lot.seq, lot.tier, lot.seller ?? '', lot.hint ?? '',
    lot.peek ?? '', lot.startPrice, JSON.stringify(lot.contents), lot.value,
    Math.round(lot.estimate ?? 0),
    lot.opensAt, lot.endsAt));
}

/** contents ist als JSON abgelegt – hier geparst zurückgeben. */
function parseLot(row) {
  return { ...row, contents: JSON.parse(row.contents) };
}

function listRoundLots(guildId, roundId) {
  return stmt.listRoundLots.all(guildId, roundId).map(parseLot);
}

function getLot(guildId, lotId) {
  const row = stmt.getLot.get(guildId, lotId);
  return row ? parseLot(row) : null;
}

/** Gebot setzen – nur wenn Los live und Gebot höher (atomar). true = angenommen. */
function placeBid(guildId, lotId, amount, bidderId, now = Date.now()) {
  return stmt.placeBid.run(amount, bidderId, lotId, guildId, now, now, amount).changes > 0;
}

/** Fälliges Los für die Abrechnung reservieren; true nur beim ersten Beanspruchen. */
function claimLot(guildId, lotId) {
  return stmt.claimLot.run(lotId, guildId).changes > 0;
}

// ------------------------------------------------------------------ ERFOLGE

/** Vergibt einen Erfolg. `true` nur beim ersten Mal – ein zweiter Aufruf ändert nichts. */
function awardAchievement(guildId, userId, achId, at = Date.now()) {
  return stmt.awardAchievement.run(guildId, userId, achId, at).changes > 0;
}

/** Alle Erfolge eines Kontos, neueste zuerst. */
function achievementsOf(guildId, userId) {
  return stmt.achievementsOf.all(guildId, userId);
}

/**
 * Beansprucht einen serverweiten Erfolg. `true` nur für den Ersten.
 *
 * Die Einmaligkeit kommt aus dem Primärschlüssel, nicht aus einer Prüfung:
 * Zwei Spieler, die in derselben Millisekunde fertig werden, bestünden ein
 * "gibt es den schon?" beide. `INSERT OR IGNORE` kann nur einer gewinnen.
 */
function claimFirst(guildId, achId, userId, at = Date.now()) {
  return stmt.claimFirst.run(guildId, achId, userId, at).changes > 0;
}

/** Die Ehrentafel: wer welchen serverweiten Erfolg hält. */
function allFirsts(guildId) {
  return stmt.allFirsts.all(guildId);
}

function finishLot(guildId, lotId, status) {
  return stmt.finishLot.run(status, lotId, guildId).changes > 0;
}

/** Alle abgelaufenen, noch offenen Lose – in Sequenzreihenfolge. */
function dueLots(guildId, now = Date.now()) {
  return stmt.dueLots.all(guildId, now).map(parseLot);
}

function purgeOldLots(guildId, before) {
  return stmt.purgeOldLots.run(guildId, before).changes;
}

function addLoot(guildId, userId, name, value, rarity = '', condition = '', lotId = null) {
  return stmt.addLoot.get(guildId, userId, name, value, rarity, condition, lotId, Date.now());
}

function listLoot(guildId, userId) {
  return stmt.listLoot.all(guildId, userId);
}

/** Anzahl und Gesamt-Schätzwert der Sammlung. */
function lootSummary(guildId, userId) {
  return stmt.lootSummary.get(guildId, userId);
}

function getLoot(guildId, lootId) {
  return stmt.getLoot.get(guildId, lootId) ?? null;
}

function removeLoot(guildId, userId, lootId) {
  return stmt.removeLoot.run(guildId, userId, lootId).changes > 0;
}

function clearLoot(guildId, userId) {
  return stmt.clearLoot.run(guildId, userId).changes;
}

/** Räumt alle Auktions-Daten eines Servers weg (Reset/Tests). */
function clearStorage(guildId) {
  return transaction(() => {
    stmt.deleteLots.run(guildId);
    stmt.deleteRounds.run(guildId);
    stmt.deleteLoot.run(guildId);
    stmt.deleteGarages.run(guildId);
    return true;
  });
}

// --- Verschlossene Garagen (contents als JSON) ---

function addGarage(guildId, userId, label, price, contents, value) {
  return parseGarage(
    stmt.addGarage.get(guildId, userId, label, price, JSON.stringify(contents), value, Date.now()));
}

function parseGarage(row) {
  return { ...row, contents: JSON.parse(row.contents) };
}

function listGarages(guildId, userId) {
  return stmt.listGarages.all(guildId, userId).map(parseGarage);
}

function getGarage(guildId, garageId) {
  const row = stmt.getGarage.get(guildId, garageId);
  return row ? parseGarage(row) : null;
}

function removeGarage(guildId, userId, garageId) {
  return stmt.removeGarage.run(guildId, userId, garageId).changes > 0;
}

function countGarages(guildId, userId) {
  return stmt.countGarages.get(guildId, userId).n;
}

/**
 * Übereignet ein gefundenes Auto, OHNE den Katalog-Bestand anzufassen –
 * ein Fund ist kein Kauf. Erwartet, dass der Spieler das Modell noch nicht hat.
 */
function grantCar(guildId, userId, itemId, condition = 100) {
  return transaction(() => {
    stmt.addToInventory.run(guildId, userId, itemId, 1);
    stmt.setCondition.run(
      Math.min(100, Math.max(0, Math.round(condition))), guildId, userId, itemId);
    return true;
  });
}

// ---------------------------------------------------------------- Gebrauchtmarkt

const MAX_LISTINGS_PER_USER = 10;

/** @param {'car'|'property'} kind Welche Art von Inseraten. */
function listListings(guildId, page = 1, kind = 'car') {
  const total = stmt.countListings.get(guildId, kind).n;
  const items = stmt.listListings.all(guildId, kind, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { items, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)), page, kind };
}

/** Alle Inserate einer Art – für den zusammengeführten Immobilienmarkt. */
function allListingsOfKind(guildId, kind) {
  return stmt.allListingsOfKind.all(guildId, kind);
}

function getListing(guildId, listingId) {
  return stmt.getListing.get(guildId, listingId) ?? null;
}

/**
 * Stellt ein Auto aus der Garage in den Gebrauchtmarkt.
 * Das Auto verlässt dabei die Garage (Treuhand), damit es nicht
 * gleichzeitig verkauft und behalten werden kann.
 */
function createListing(guildId, sellerId, itemId, price) {
  return transaction(() => {
    const owned = stmt.getOwned.get(guildId, sellerId, itemId);
    if (!owned) return { ok: false, reason: 'not_owned' };

    // Autos und Immobilien lassen sich weiterverkaufen, Ausrüstung nicht –
    // ein gebrauchter Führerschein ergibt keinen Sinn.
    if (owned.kind !== 'car' && owned.kind !== 'property') {
      return { ok: false, reason: 'wrong_kind', item: owned };
    }

    // Eine bewohnte Immobilie lässt sich nicht verkaufen – sonst stünde der
    // Mieter plötzlich bei einem fremden Eigentümer.
    if (owned.kind === 'property' && stmt.hasTenant.get(guildId, itemId).n > 0) {
      return { ok: false, reason: 'has_tenant', item: owned };
    }

    if (stmt.countUserListings.get(guildId, sellerId).n >= MAX_LISTINGS_PER_USER) {
      return { ok: false, reason: 'too_many_listings', max: MAX_LISTINGS_PER_USER };
    }

    stmt.removeFromInventory.run(1, guildId, sellerId, itemId);
    stmt.pruneInventory.run();
    // Zustand mit ins Inserat nehmen – im Inventar ist er gleich weg.
    const listing = stmt.insertListing.get(
      guildId, itemId, sellerId, price, Date.now(), owned.condition ?? 100);
    return { ok: true, listing, item: owned };
  });
}

/** Nimmt ein Inserat zurück – das Auto wandert zurück in die Garage. */
function cancelListing(guildId, sellerId, listingId) {
  return transaction(() => {
    const listing = stmt.getListing.get(guildId, listingId);
    if (!listing) return { ok: false, reason: 'not_found' };
    if (listing.seller_id !== sellerId) return { ok: false, reason: 'not_seller' };

    stmt.deleteListing.run(guildId, listingId);
    stmt.addToInventory.run(guildId, sellerId, listing.id, 1);
    // Zustand aus dem Inserat zurückschreiben.
    stmt.setCondition.run(listing.listing_condition ?? 100, guildId, sellerId, listing.id);
    return { ok: true, listing };
  });
}

/**
 * Übereignet ein inseriertes Auto an den Käufer und entfernt das Inserat.
 * Wird VOR der Geldbuchung aufgerufen, damit ein Fehlschlag lokal
 * zurückgerollt werden kann.
 */
function takeListing(guildId, buyerId, listingId) {
  return transaction(() => {
    const listing = stmt.getListing.get(guildId, listingId);
    if (!listing) return { ok: false, reason: 'not_found' };

    stmt.deleteListing.run(guildId, listingId);
    stmt.addToInventory.run(guildId, buyerId, listing.id, 1);
    // Der Käufer übernimmt den Wagen im inserierten Zustand.
    stmt.setCondition.run(listing.listing_condition ?? 100, guildId, buyerId, listing.id);
    return { ok: true, listing };
  });
}

/** Macht takeListing rückgängig (Auto zurück, Inserat wieder da). */
function restoreListing(guildId, buyerId, listing) {
  transaction(() => {
    stmt.removeFromInventory.run(1, guildId, buyerId, listing.id);
    stmt.pruneInventory.run();
    stmt.insertListing.get(
      guildId, listing.id, listing.seller_id, listing.listing_price, listing.created_at,
      listing.listing_condition ?? 100);
  });
}

// ------------------------------------------------------ Fluxer-Menüs

/** Merkt sich, welche Reaktion dieser Nachricht welche Aktion auslöst. */
function saveFluxerView(messageId, userId, mapping, channelId = '') {
  stmt.saveFluxerView.run(
    String(messageId), String(userId), String(channelId),
    JSON.stringify(mapping), Date.now());
}

/** Die gemerkte Zuordnung einer Nachricht, oder null. */
function getFluxerView(messageId) {
  const row = stmt.getFluxerView.get(String(messageId));
  if (!row) return null;
  return { ...row, mapping: JSON.parse(row.mapping) };
}

/** Räumt alte Menüs weg (Standard: älter als 7 Tage). */
function purgeFluxerViews(before = Date.now() - 7 * 24 * 60 * 60 * 1000) {
  return stmt.purgeFluxerViews.run(before).changes;
}

// ------------------------------------------------- Konten zusammenführen

/**
 * Führt den Spielstand eines Kontos in ein anderes über.
 *
 * Nötig, wenn ein Fluxer-Spieler erst losspielt und sich später mit seinem
 * Discord-Konto verknüpft: Sein bisheriger Fortschritt darf nicht verfallen.
 *
 * Läuft komplett in EINER Transaktion – entweder alles wandert, oder nichts.
 *
 * Zwei Arten von Tabellen:
 *  - **umhängen**: mehrere Zeilen je Spieler möglich (Inserate, Fundstücke …)
 *    -> einfach die Besitzerspalte umschreiben.
 *  - **eine Zeile je Spieler** (Anstellung, Mietvertrag, Frist …)
 *    -> nur übernehmen, wenn das Zielkonto dort noch nichts hat.
 *
 * Geld ist bewusst NICHT dabei: Das erledigt der Aufrufer über die
 * Geldschnittstelle, weil es je nach Konto bei UnbelievaBoat liegen kann.
 *
 * @returns {{moved: object}} was jeweils übernommen wurde
 */
function mergeAccounts(guildId, fromId, toId) {
  if (String(fromId) === String(toId)) return { moved: {} };

  return transaction(() => {
    const moved = {};
    const reassign = (sql, label) => {
      const res = db.prepare(sql).run(String(toId), guildId, String(fromId));
      if (res.changes) moved[label] = res.changes;
    };

    // --- Besitz: Mengen zusammenzählen, damit nichts überschrieben wird ---
    const items = db.prepare(
      'SELECT item_id, quantity, condition FROM inventory WHERE guild_id = ? AND user_id = ?'
    ).all(guildId, String(fromId));
    for (const row of items) {
      const target = db.prepare(
        'SELECT quantity FROM inventory WHERE guild_id = ? AND user_id = ? AND item_id = ?'
      ).get(guildId, String(toId), row.item_id);
      if (target) {
        db.prepare(
          `UPDATE inventory SET quantity = quantity + ?
           WHERE guild_id = ? AND user_id = ? AND item_id = ?`
        ).run(row.quantity, guildId, String(toId), row.item_id);
      } else {
        db.prepare(
          `INSERT INTO inventory (guild_id, user_id, item_id, quantity, condition)
           VALUES (?, ?, ?, ?, ?)`
        ).run(guildId, String(toId), row.item_id, row.quantity, row.condition ?? 100);
      }
    }
    if (items.length) {
      db.prepare('DELETE FROM inventory WHERE guild_id = ? AND user_id = ?')
        .run(guildId, String(fromId));
      moved.inventory = items.length;
    }

    // --- Erfahrung und Statistik addieren ---
    const stats = db.prepare(
      'SELECT * FROM player_stats WHERE guild_id = ? AND user_id = ?'
    ).get(guildId, String(fromId));
    if (stats) {
      db.prepare(
        `INSERT INTO player_stats
           (guild_id, user_id, xp, income_total, expense_total, tagline, seen_version)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET
           xp = xp + excluded.xp,
           income_total = income_total + excluded.income_total,
           expense_total = expense_total + excluded.expense_total,
           tagline = CASE WHEN tagline = '' THEN excluded.tagline ELSE tagline END`
      ).run(guildId, String(toId), stats.xp, stats.income_total, stats.expense_total,
        stats.tagline, stats.seen_version);
      db.prepare('DELETE FROM player_stats WHERE guild_id = ? AND user_id = ?')
        .run(guildId, String(fromId));
      moved.stats = stats.xp;
    }

    // --- Mehrfach-Zeilen: einfach umhängen ---
    reassign('UPDATE listings SET seller_id = ? WHERE guild_id = ? AND seller_id = ?', 'listings');
    reassign('UPDATE rent_offers SET landlord_id = ? WHERE guild_id = ? AND landlord_id = ?', 'rentOffers');
    reassign('UPDATE rentals SET landlord_id = ? WHERE guild_id = ? AND landlord_id = ?', 'tenants');
    reassign('UPDATE messages SET user_id = ? WHERE guild_id = ? AND user_id = ?', 'messages');
    reassign('UPDATE storage_loot SET user_id = ? WHERE guild_id = ? AND user_id = ?', 'loot');
    reassign('UPDATE storage_garages SET user_id = ? WHERE guild_id = ? AND user_id = ?', 'garages');
    reassign('UPDATE storage_lots SET top_bidder = ? WHERE guild_id = ? AND top_bidder = ?', 'bids');
    reassign('UPDATE wallet_log SET user_id = ? WHERE guild_id = ? AND user_id = ?', 'walletLog');
    reassign('UPDATE treasury_log SET account_id = ? WHERE guild_id = ? AND account_id = ?',
      'treasuryLog');

    // --- Beitrag zur Staatskasse addieren (der Topf selbst bleibt unberührt) ---
    const paid = db.prepare(
      'SELECT * FROM treasury_payers WHERE guild_id = ? AND account_id = ?'
    ).get(guildId, String(fromId));
    if (paid) {
      db.prepare(
        `INSERT INTO treasury_payers (guild_id, account_id, amount, vat, tax, bookings)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (guild_id, account_id) DO UPDATE SET
           amount   = amount   + excluded.amount,
           vat      = vat      + excluded.vat,
           tax      = tax      + excluded.tax,
           bookings = bookings + excluded.bookings`
      ).run(guildId, String(toId), paid.amount, paid.vat, paid.tax, paid.bookings);
      db.prepare('DELETE FROM treasury_payers WHERE guild_id = ? AND account_id = ?')
        .run(guildId, String(fromId));
      moved.treasury = paid.amount;
    }

    // --- Eine Zeile je Spieler: nur übernehmen, wenn das Ziel noch leer ist ---
    for (const [table, label] of [
      ['employment', 'employment'], ['rentals', 'rental'], ['capacity_grace', 'grace'],
      ['street_watch', 'streetWatch'], ['casino_games', 'casinoGame'],
    ]) {
      const has = db.prepare(
        `SELECT 1 FROM ${table} WHERE guild_id = ? AND user_id = ?`
      ).get(guildId, String(toId));
      if (has) {
        db.prepare(`DELETE FROM ${table} WHERE guild_id = ? AND user_id = ?`)
          .run(guildId, String(fromId));
      } else {
        const res = db.prepare(
          `UPDATE ${table} SET user_id = ? WHERE guild_id = ? AND user_id = ?`
        ).run(String(toId), guildId, String(fromId));
        if (res.changes) moved[label] = res.changes;
      }
    }

    // Cooldowns (je Art eine Zeile): den späteren behalten, damit das
    // Zusammenführen kein zusätzliches !daily verschenkt.
    for (const claim of db.prepare(
      'SELECT * FROM income_claims WHERE guild_id = ? AND user_id = ?'
    ).all(guildId, String(fromId))) {
      db.prepare(
        `INSERT INTO income_claims (guild_id, user_id, kind, claimed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (guild_id, user_id, kind) DO UPDATE SET
           claimed_at = MAX(claimed_at, excluded.claimed_at)`
      ).run(guildId, String(toId), claim.kind, claim.claimed_at);
    }
    db.prepare('DELETE FROM income_claims WHERE guild_id = ? AND user_id = ?')
      .run(guildId, String(fromId));

    return { moved };
  });
}

// ------------------------------------------------------ Kontoverknüpfung

/** Die Verknüpfung einer Plattform-Identität, oder null. */
// ---------------------------------------------------------------- Heists

/** Legt eine Planung an. */
function insertHeist({ guildId, leaderId, location, createdAt }) {
  return stmt.insertHeist.get(guildId, String(leaderId), location, createdAt);
}

function getHeist(guildId, id) {
  return stmt.getHeist.get(guildId, Number(id)) ?? null;
}

/** Alle offenen Planungen dieser Welt – dort kann man mitmachen. */
function openHeists(guildId, limit = 10) {
  return stmt.openHeists.all(guildId, limit);
}

/** Schließt ein Ding ab. false, wenn es nicht mehr in Planung war (§7). */
function finishHeist(guildId, id, { status, outcome, loot, chance, at }) {
  return stmt.finishHeist.run(
    status, outcome, loot, chance, at, guildId, Number(id)).changes > 0;
}

function heistHistory(guildId, userId, limit = 5) {
  return stmt.heistHistory.all(guildId, String(userId), limit);
}

function addCrew(heistId, guildId, userId, at) {
  stmt.addCrew.run(Number(heistId), guildId, String(userId), at);
}

function removeCrew(heistId, userId) {
  stmt.removeCrew.run(Number(heistId), String(userId));
}

function crewOf(heistId) {
  return stmt.crewOf.all(Number(heistId));
}

/** Ist dieser Spieler gerade an einer Planung beteiligt? */
function crewMembership(guildId, userId) {
  return stmt.crewMembership.get(guildId, String(userId)) ?? null;
}

function setShare(heistId, userId, share) {
  stmt.setShare.run(Math.round(share), Number(heistId), String(userId));
}

/**
 * Startet den Durchlauf. false, wenn das Ding nicht mehr in Planung war –
 * damit zwei Klicks nicht zwei Durchläufe starten (§7).
 */
function startRun(guildId, id, { stage, stages, turnId, turnAt, scenes }) {
  return stmt.startRun.run(
    Math.round(stage), Math.round(stages), String(turnId), turnAt,
    Array.isArray(scenes) ? scenes.join(',') : String(scenes ?? ''),
    guildId, Number(id)).changes > 0;
}

/**
 * Rückt eine Szene weiter. `fromStage` ist die Szene, die gerade entschieden
 * wurde: Nur wer sie noch vorfindet, darf weiterrücken (§7).
 */
function advanceRun(guildId, id, fromStage, { stage, turnId, turnAt, odds, loot, heat }) {
  return stmt.advanceRun.run(
    Math.round(stage), String(turnId), turnAt, odds, loot, heat,
    guildId, Number(id), Math.round(fromStage)).changes > 0;
}

/** Hält eine Entscheidung fest. false, wenn diese Szene schon entschieden war. */
function addCall({ heistId, stage, guildId, userId, scene, option, odds, loot, at }) {
  return stmt.addCall.run(
    Number(heistId), Math.round(stage), guildId, String(userId),
    scene, option, odds, loot, at).changes > 0;
}

/** Alle Entscheidungen eines Dings, in der Reihenfolge der Szenen. */
function callsOf(heistId) {
  return stmt.callsOf.all(Number(heistId));
}

function addPrep(heistId, prep, userId, at) {
  return stmt.addPrep.run(Number(heistId), prep, String(userId), at).changes > 0;
}

function prepsOf(heistId) {
  return stmt.prepsOf.all(Number(heistId));
}

/** Fahndungsakte eines Spielers – legt sie beim ersten Zugriff an. */
function getCriminal(guildId, userId, now = Date.now()) {
  stmt.createCriminal.run(guildId, String(userId), now);
  return stmt.getCriminal.get(guildId, String(userId));
}

function saveCriminal(guildId, userId, c) {
  stmt.saveCriminal.run(
    c.heat, c.heat_at, c.jailed_until, c.heists, c.busted, c.loot_total,
    c.last_heist_at ?? 0, c.last_prep_at ?? 0, c.cooldown_until ?? 0,
    guildId, String(userId));
}

/** Die erfolgreichsten Diebe der Welt. */
function topCriminals(guildId, limit = 10) {
  return stmt.topCriminals.all(guildId, limit);
}

/** Räumt Fahndung und Crew-Zugehörigkeit ab (Tests, Admin). */
function clearCrime(guildId, userId) {
  stmt.clearCrime.run(guildId, String(userId));
  stmt.clearCrewOf.run(guildId, String(userId));
}

// ----------------------------------------------------------------- Musik

/** Der Künstler eines Spielers – legt ihn beim ersten Zugriff an. */
function getArtist(guildId, userId, now = Date.now()) {
  stmt.createArtist.run(guildId, String(userId), now);
  return stmt.getArtist.get(guildId, String(userId));
}

/** Gibt es diesen Künstler schon? (ohne ihn anzulegen) */
function hasArtist(guildId, userId) {
  return Boolean(stmt.getArtist.get(guildId, String(userId)));
}

/** Schreibt den Künstler in EINER Anweisung fort. */
function saveArtist(guildId, userId, a) {
  stmt.saveArtist.run(
    a.genre ?? '', a.persona ?? '', Math.max(0, Math.round(a.listeners)), a.buzz,
    Math.max(0, a.songs), a.releases, a.shows, a.streams_total, a.earned_total,
    a.peak_listeners, a.best_chart, a.hype, a.last_action_at,
    a.last_record_at ?? 0, a.last_release_at ?? 0, a.last_show_at ?? 0, a.touched_at,
    a.paid_through, a.started_at ?? 0,
    guildId, String(userId));
}

/** Die größten Künstler dieser Welt. */
function topArtists(guildId, limit = 10) {
  return stmt.topArtists.all(guildId, limit);
}

function insertContract(d) {
  return stmt.insertContract.get(
    d.guildId, String(d.userId), d.kind, d.agency ?? '', d.country ?? '',
    d.createdAt, d.expiresAt);
}

function getContract(guildId, id) {
  return stmt.getContract.get(guildId, Number(id)) ?? null;
}

function openContract(guildId, userId, now = Date.now()) {
  return stmt.openContract.get(guildId, String(userId), now) ?? null;
}

function activeContract(guildId, userId) {
  return stmt.activeContract.get(guildId, String(userId)) ?? null;
}

function setContractStatus(guildId, id, status, { signedAt = null, endsAt = null } = {}) {
  stmt.setContractStatus.run(status, signedAt, endsAt, guildId, Number(id));
}

function contractHistory(guildId, userId, limit = 5) {
  return stmt.contractHistory.all(guildId, String(userId), limit);
}

/** Löscht Künstler und Verträge (Tests, Admin). */
function clearArtist(guildId, userId) {
  stmt.clearArtist.run(guildId, String(userId));
  stmt.clearContracts.run(guildId, String(userId));
}

// -------------------------------------------------------------- Kontakte

/** Der Draht zu EINEM Kontakt – null, solange man ihn nie angeschrieben hat. */
function getContact(guildId, userId, contactId) {
  return stmt.getContact.get(guildId, String(userId), String(contactId)) ?? null;
}

/** Alle Drähte eines Spielers (Liste und Türöffner). */
function contactsOf(guildId, userId) {
  return stmt.contactsOf.all(guildId, String(userId));
}

/**
 * Schreibt die Achsen in EINER Anweisung fort – legt die Zeile bei Bedarf an.
 * Der Draht wird hier und nur hier abgeleitet.
 */
function saveContact(guildId, userId, contactId, c) {
  const respekt = Math.round(c.respekt ?? 0);
  const vertrauen = Math.round(c.vertrauen ?? 0);
  stmt.saveContact.run(
    guildId, String(userId), String(contactId),
    Math.round((respekt + vertrauen) / 2),
    respekt, vertrauen, Math.round(c.boden ?? 0),
    c.tries ?? 0, c.yes ?? 0,
    c.last_try ?? 0, c.last_move ?? 0, c.ignored_at ?? 0);
}

/** Ein Gedächtniseintrag, danach auf `max` gekappt. */
function addMemory(guildId, userId, contactId, m, max) {
  const uid = String(userId);
  const cid = String(contactId);
  stmt.insertMemory.run(guildId, uid, cid, m.at, String(m.art),
    String(m.detail ?? ''),
    Math.round(m.dRespekt ?? 0), Math.round(m.dVertrauen ?? 0));
  stmt.pruneMemory.run(guildId, uid, cid, guildId, uid, cid, max);
}

/** Die neuesten Gedächtniszeilen zu einem Kontakt – neueste zuerst. */
function memoryOf(guildId, userId, contactId, limit) {
  return stmt.memoryOf.all(guildId, String(userId), String(contactId), limit);
}

/** Wie viele Zeilen überhaupt gespeichert sind (für „… und N weitere"). */
function memoryCount(guildId, userId, contactId) {
  return stmt.memoryCount.get(guildId, String(userId), String(contactId))?.n ?? 0;
}

/** Alle Beefs eines Spielers – offene wie abgerechnete. */
function beefsOf(guildId, userId) {
  return stmt.beefsOf.all(guildId, String(userId));
}

/** Der Beef mit EINEM Kontakt – null, solange es keinen gab. */
function beefRow(guildId, userId, contactId) {
  return stmt.beefRow.get(guildId, String(userId), String(contactId)) ?? null;
}

/** Ein Beef = EINE Anweisung (§7). */
function saveBeef(guildId, userId, contactId, b) {
  stmt.saveBeef.run(guildId, String(userId), String(contactId),
    b.hitze ?? 0, b.runden_ich ?? 0, b.runden_er ?? 0,
    b.last_hit ?? 0, b.last_cool ?? 0, b.konter_at ?? 0,
    b.angefangen ?? 0, b.status ?? 'offen', b.bonus_until ?? 0);
}

// ------------------------------------------- Gegenanfragen und Projekte (5c)

/** Alle Gegenanfragen eines Spielers – offene wie erledigte, aufsteigend. */
function angeboteOf(guildId, userId) {
  return stmt.angeboteOf.all(guildId, String(userId));
}

/** EINE Gegenanfrage über ihre Id – null, wenn es sie nicht (mehr) gibt. */
function angebotRow(guildId, id) {
  return stmt.angebotRow.get(guildId, Number(id)) ?? null;
}

/** Legt eine Gegenanfrage an und gibt die Zeile MIT `id` zurück. */
function insertAngebot(d) {
  return stmt.insertAngebot.get(
    d.guildId, String(d.userId), String(d.art), String(d.contactId),
    d.erstellt, d.frist, d.status ?? 'offen');
}

/** Schreibt den Status fort und gibt die neue Zeile zurück. */
function saveAngebot(guildId, id, a = {}) {
  const row = angebotRow(guildId, id);
  if (!row) return null;
  stmt.saveAngebot.run(a.status ?? row.status, guildId, Number(id));
  return angebotRow(guildId, id);
}

/** Alle großen Formate eines Spielers – offene wie erledigte. */
function projekteOf(guildId, userId) {
  return stmt.projekteOf.all(guildId, String(userId));
}

/** EIN Projekt über seine Id. */
function projektRow(guildId, id) {
  return stmt.projektRow.get(guildId, Number(id)) ?? null;
}

/** Legt ein Projekt an und gibt die Zeile MIT `id` zurück (Felder in camelCase). */
function insertProjekt(d) {
  return stmt.insertProjekt.get(
    d.guildId, String(d.userId), String(d.art), String(d.contactId),
    d.stundenSoll, d.stundenIst ?? 0, d.frist, d.status ?? 'offen');
}

/** Schreibt ein Projekt fort (Felder in camelCase) und gibt die neue Zeile zurück. */
function saveProjekt(guildId, id, p = {}) {
  const row = projektRow(guildId, id);
  if (!row) return null;
  stmt.saveProjekt.run(
    p.stundenIst ?? row.stunden_ist, p.frist ?? row.frist, p.status ?? row.status,
    guildId, Number(id));
  return projektRow(guildId, id);
}

/**
 * Die Uhr des Zustellwegs – immer eine Zeile, auch wenn noch keine
 * geschrieben wurde. Lesen darf nichts anlegen (§4).
 */
function angebotUhr(guildId, userId) {
  return stmt.angebotUhr.get(guildId, String(userId))
    ?? { guild_id: guildId, user_id: String(userId), last_roll: 0, abgelehnt_folge: 0, pause_bis: 0 };
}

/** Die Uhr = EINE Anweisung (§7). */
function saveAngebotUhr(guildId, userId, u = {}) {
  stmt.saveAngebotUhr.run(guildId, String(userId),
    u.last_roll ?? 0, u.abgelehnt_folge ?? 0, u.pause_bis ?? 0);
}

/** Löscht Gegenanfragen, Projekte und Uhr eines Spielers (Tests, Admin). */
function clearAngebote(guildId, userId) {
  stmt.clearAngeboteOf.run(guildId, String(userId));
  stmt.clearProjekteOf.run(guildId, String(userId));
  stmt.clearAngebotUhr.run(guildId, String(userId));
}

/** Der Schub dieser Art, sofern er noch gilt – abgelaufene zählen nicht. */
function getBoost(guildId, userId, kind, now = Date.now()) {
  return stmt.getBoost.get(guildId, String(userId), String(kind), now) ?? null;
}

/**
 * Setzt einen Schub. Je Art gibt es genau eine Zeile – Schübe stapeln nicht.
 *
 * Es gewinnt der STÄRKERE, nicht der jüngere. Verglichen wird erst `factor`,
 * bei Gleichstand `extra`. Das passt zu allen Arten, denn INNERHALB einer Art
 * misst immer dieselbe Kennzahl die Stärke: bei `release`/`creator` der
 * Faktor (`extra` ist dort nur der kleine Hype-Zuschlag), bei `show` allein
 * `extra` (die mitgebrachten Hörer – der Faktor ist dort stets 1). So kann
 * ein `extra`-Schub nie einen stärkeren `factor`-Schub verdrängen.
 *
 * Ein abgelaufener alter Schub (`until <= now`) zählt nicht und wird immer
 * ersetzt. Bei gleicher Stärke bleibt der alte stehen; der neue verlängert
 * dann höchstens noch das Fenster (`until = max`).
 *
 * Zurück kommt `{ row, neu }`: `neu` sagt, ob der NEUE Schub geschrieben
 * wurde – nur dann steht in `row` der Kontakt dieser Anfrage.
 */
function setBoost(guildId, userId, b, now = Date.now()) {
  const factor = b.factor ?? 1;
  const extra = b.extra ?? 0;
  const alt = stmt.boostRow.get(guildId, String(userId), String(b.kind));
  const gilt = Boolean(alt) && alt.until > now;
  const staerker = !gilt || factor > alt.factor
    || (factor === alt.factor && extra > alt.extra);

  if (staerker) {
    stmt.setBoost.run(
      guildId, String(userId), String(b.kind), factor, extra, b.until,
      String(b.contactId ?? ''), String(b.requestId ?? ''));
    return { row: stmt.boostRow.get(guildId, String(userId), String(b.kind)), neu: true };
  }
  // Gleich stark: der alte bleibt, sein Fenster reicht aber so weit wie nötig.
  if (factor === alt.factor && extra === alt.extra && b.until > alt.until) {
    stmt.setBoost.run(
      guildId, String(userId), String(b.kind), alt.factor, alt.extra, b.until,
      alt.contact_id, alt.request_id);
  }
  return { row: stmt.boostRow.get(guildId, String(userId), String(b.kind)), neu: false };
}

/** Verbraucht einen Schub (oder räumt ihn ab). */
function deleteBoost(guildId, userId, kind) {
  stmt.deleteBoost.run(guildId, String(userId), String(kind));
}

/** Löscht Drähte, Schübe, Beefs und das Gedächtnis eines Spielers (Tests, Admin). */
function clearContacts(guildId, userId) {
  stmt.clearContactsOf.run(guildId, String(userId));
  stmt.clearBoosts.run(guildId, String(userId));
  stmt.clearBeefsOf.run(guildId, String(userId));
  stmt.clearMemoryOf.run(guildId, String(userId));
}

// ------------------------------------------------------- Creator-Netzwerk

/** Eine Plattform eines Spielers – legt sie beim ersten Zugriff an. */
function getCreator(guildId, userId, platform, now = Date.now()) {
  stmt.createCreator.run(guildId, String(userId), platform, now);
  return stmt.getCreator.get(guildId, String(userId), platform);
}

/** Alle Plattformen eines Spielers, die schon existieren. */
function allCreator(guildId, userId) {
  return stmt.allCreator.all(guildId, String(userId));
}

/** Schreibt eine Plattform in EINER Anweisung fort. */
function saveCreator(guildId, userId, platform, c) {
  stmt.saveCreator.run(
    Math.max(0, Math.round(c.followers)), Math.max(0, Math.round(c.subs)), c.hype,
    c.actions, c.views_total, c.earned_total, c.peak_audience, c.peak_followers,
    c.last_action_at, c.touched_at, c.stock, c.stock_paid_through,
    String(c.last_title ?? '').slice(0, 120), c.locked_until ?? 0,
    guildId, String(userId), platform);
}

/**
 * Übertrag auf eine andere Plattform: `keep` ist der Anteil, der den Verfall
 * seit der letzten Berührung überlebt hat (1 = kein Verfall).
 */
function addCreatorFollowers(guildId, userId, platform, delta, keep = 1, now = Date.now()) {
  stmt.createCreator.run(guildId, String(userId), platform, now);
  stmt.addCreatorFollowers.run(
    keep, Math.round(delta), now, guildId, String(userId), platform);
}

/** Der geteilte Zustand (Tagesbudget, Promo-Schub, Community). */
function getCreatorState(guildId, userId, now = Date.now()) {
  stmt.createCreatorState.run(guildId, String(userId), now);
  return stmt.getCreatorState.get(guildId, String(userId));
}

function saveCreatorState(guildId, userId, s) {
  stmt.saveCreatorState.run(
    s.day, s.time_used, s.boost, s.boost_until, s.community, s.community_at,
    s.fatigue ?? 0, s.fatigue_at ?? 0, s.merch_at ?? 0,
    s.language ?? '', s.language_at ?? 0,
    guildId, String(userId));
}

/** Reichweiten-Rangliste einer Plattform. */
function topCreator(guildId, platform, limit = 10) {
  return stmt.topCreator.all(guildId, platform, limit);
}

/** Rangliste über alle Plattformen zusammen. */
function topCreatorTotal(guildId, limit = 10) {
  return stmt.topCreatorTotal.all(guildId, limit);
}

// ------------------------------------------------- Vorfälle (Entscheidungen)

/** Legt einen offenen Vorfall an. */
function insertEvent({ guildId, userId, kind, platform = '', createdAt, expiresAt, refId = 0 }) {
  return stmt.insertEvent.get(guildId, String(userId), kind, platform, createdAt, expiresAt,
    Number(refId) || 0);
}

function getEvent(guildId, id) {
  return stmt.getEvent.get(guildId, Number(id)) ?? null;
}

/**
 * Der offene Vorfall eines Spielers, oder null.
 *
 * Ohne `domain` zählt jeder Bereich – so, wie es war. Mit `domain` nur dieser
 * eine: Musik, Creator und Firma sperren sich seit dem Tageswurf nicht mehr
 * gegenseitig (siehe EVENT_DOMAIN_SQL).
 *
 * Ein unbekannter Bereich fällt auf „alle" zurück, nicht auf „keiner": Ein
 * Tippfehler im Aufruf soll die Sperre verschärfen, nicht aufheben.
 */
function openEvent(guildId, userId, domain = null) {
  const q = istBereich(domain) ? stmt.openEventIn[domain] : stmt.openEvent;
  return q.get(guildId, String(userId)) ?? null;
}

/** Offene Vorfälle, deren Frist abgelaufen ist. */
function overdueEvents(guildId, userId, now = Date.now()) {
  return stmt.overdueEvents.all(guildId, String(userId), now);
}

/** Schließt einen Vorfall ab. false, wenn er nicht mehr offen war. */
function resolveEvent(guildId, id, { status, choice = '', outcome = '', effect = '', at }) {
  return stmt.resolveEvent.run(
    status, choice, outcome, effect, at, guildId, Number(id)).changes > 0;
}

/** Die letzten erledigten Vorfälle. */
function eventHistory(guildId, userId, limit = 5) {
  return stmt.eventHistory.all(guildId, String(userId), limit);
}

/**
 * Wann zuletzt ein Vorfall auftrat (0 = noch nie). Ohne `domain` über alle
 * Bereiche, mit `domain` nur in diesem – und ein unbekannter Bereich fällt
 * auch hier auf „alle" zurück, wie bei `openEvent`.
 */
function lastEventAt(guildId, userId, domain = null) {
  const q = istBereich(domain) ? stmt.lastEventIn[domain] : stmt.lastEvent;
  return q.get(guildId, String(userId))?.at ?? 0;
}

/**
 * Die Uhr des Tageswurfs – immer eine Zeile, auch wenn noch keine geschrieben
 * wurde. Lesen darf nichts anlegen (§4), genau wie bei `angebotUhr`.
 */
function decisionUhr(guildId, userId, domain) {
  return stmt.decisionUhr.get(guildId, String(userId), String(domain))
    ?? { guild_id: guildId, user_id: String(userId), domain: String(domain), last_roll: 0 };
}

/** Die Uhr = EINE Anweisung (§7). */
function saveDecisionUhr(guildId, userId, domain, lastRoll = 0) {
  stmt.saveDecisionUhr.run(guildId, String(userId), String(domain), Number(lastRoll) || 0);
}

/**
 * Löscht alle Vorfälle eines Spielers – domänenübergreifend (Tests). Die Uhr
 * aus `decision_uhr` bleibt stehen: Wer danach einen „ersten" Wurf erwartet,
 * sieht die Tage seit der alten Uhr – ein frischer Spielername oder
 * `saveDecisionUhr(g, u, domain, 0)` setzt sie zurück.
 */
function clearEvents(guildId, userId) {
  stmt.clearEvents.run(guildId, String(userId));
}

/** Sperrt eine Plattform bis zu einem Zeitpunkt. */
function lockCreator(guildId, userId, platform, until) {
  stmt.lockCreator.run(until, guildId, String(userId), platform);
}

// ------------------------------------------------------ Sponsorenverträge

/** Legt ein Vertragsangebot an und gibt es zurück. */
function insertDeal(d) {
  return stmt.insertDeal.get(
    d.guildId, String(d.userId), d.brand, d.emoji ?? '', d.platform, d.format ?? '',
    d.quota, d.payout, d.penalty ?? 0, 'offer', d.createdAt, d.expiresAt);
}

function getDeal(guildId, id) {
  return stmt.getDeal.get(guildId, Number(id)) ?? null;
}

/** Alle Verträge eines Spielers in einem Zustand. */
function listDeals(guildId, userId, status = 'offer') {
  return stmt.listDeals.all(guildId, String(userId), status);
}

/** Der laufende Vertrag, oder null. */
function activeDeal(guildId, userId) {
  return stmt.activeDeal.get(guildId, String(userId)) ?? null;
}

/** Wie viele Angebote gerade offen sind. */
function countOffers(guildId, userId, now = Date.now()) {
  return stmt.countOffers.get(guildId, String(userId), now).n;
}

/** Nimmt ein Angebot an. Gibt false zurück, wenn es kein Angebot mehr ist. */
function acceptDeal(guildId, id, acceptedAt, deadline) {
  return stmt.acceptDeal.run(acceptedAt, deadline, guildId, Number(id)).changes > 0;
}

function setDealStatus(guildId, id, status) {
  stmt.setDealStatus.run(status, guildId, Number(id));
}

/** Zählt einen gelieferten Beitrag auf den laufenden Vertrag. */
function advanceDeal(guildId, id) {
  stmt.advanceDeal.run(guildId, Number(id));
}

/** Lässt abgelaufene Angebote verfallen. */
function expireOffers(guildId, userId, now = Date.now()) {
  return stmt.expireOffers.run(guildId, String(userId), now).changes;
}

/** Die letzten abgeschlossenen Verträge (für den Ruf). */
function dealHistory(guildId, userId, limit = 10) {
  return stmt.dealHistory.all(guildId, String(userId), limit);
}

/** Löscht das ganze Netzwerk eines Spielers (Tests, Admin). */
function clearCreator(guildId, userId) {
  stmt.clearCreator.run(guildId, String(userId));
  stmt.clearCreatorState.run(guildId, String(userId));
  stmt.clearDeals.run(guildId, String(userId));
  clearEvents(guildId, userId);
}

// -------------------------------------------------------- Staatskasse

/** Wie viele Log-Zeilen je Welt aufgehoben werden. */
const TREASURY_LOG_KEEP = 200;

/** Stand der Staatskasse – nie null, eine leere Kasse zählt als 0. */
function getTreasury(guildId) {
  return stmt.getTreasury.get(guildId) ?? {
    guild_id: guildId, balance: 0, vat_total: 0, tax_total: 0,
    spend_base: 0, income_base: 0, bookings: 0, started_at: 0, updated_at: 0,
  };
}

/**
 * Bucht einen Zufluss in die Staatskasse. Vier synchrone Anweisungen, kein
 * `await` dazwischen – der Stand kann dabei nicht auseinanderlaufen (§7).
 */
function bookTreasury({
  guildId, accountId, kind, base, amount, source = '', reason = '', country = '',
  at = Date.now(),
}) {
  const vat = kind === 'vat' ? amount : 0;
  const tax = kind === 'tax' ? amount : 0;
  const spend = kind === 'vat' ? base : 0;
  const income = kind === 'tax' ? base : 0;

  stmt.addTreasury.run(guildId, amount, vat, tax, spend, income, at, at);
  // Derselbe Betrag noch einmal auf das Land des Spielers – der Welttopf
  // bleibt die Summe, die Länderzeilen sind die Aufteilung.
  stmt.addTreasuryCountry.run(guildId, String(country ?? ''), amount, vat, tax,
    spend, income, at);
  stmt.addTreasurySource.run(guildId, source, kind, amount, base);
  stmt.addTreasuryPayer.run(guildId, String(accountId), amount, vat, tax);
  stmt.logTreasury.run(guildId, String(accountId), kind, base, amount, source, reason, at);

  const row = stmt.getTreasury.get(guildId);
  // Nur gelegentlich aufräumen – das Kappen kostet mehr als das Einfügen.
  if (row && row.bookings % 50 === 0) {
    stmt.trimTreasuryLog.run(guildId, guildId, TREASURY_LOG_KEEP);
  }
  return row;
}

/** Die Staatskassen aller Länder, absteigend nach Stand. */
function treasuryCountries(guildId) {
  return stmt.treasuryCountries.all(guildId);
}

/** Die Kasse eines einzelnen Landes – nie null. */
function treasuryCountry(guildId, country) {
  return stmt.treasuryCountry.get(guildId, String(country ?? '')) ?? {
    guild_id: guildId, country: String(country ?? ''), balance: 0, vat_total: 0,
    tax_total: 0, spend_base: 0, income_base: 0, bookings: 0, updated_at: 0,
  };
}

/** Wie viele Spieler in welchem Land leben. */
function countryPopulation(guildId) {
  return stmt.countryPopulation.all(guildId);
}

/** Die ergiebigsten Bereiche (Käufe, Arbeit, Börse …). */
function topTreasurySources(guildId, limit = 5) {
  return stmt.topTreasurySources.all(guildId, limit);
}

/** Wer am meisten beigetragen hat. */
function topTreasuryPayers(guildId, limit = 5) {
  return stmt.topTreasuryPayers.all(guildId, limit);
}

/** Der Beitrag eines einzelnen Kontos – nie null. */
function treasuryPayer(guildId, accountId) {
  return stmt.treasuryPayer.get(guildId, String(accountId)) ?? {
    guild_id: guildId, account_id: String(accountId),
    amount: 0, vat: 0, tax: 0, bookings: 0,
  };
}

/** Die letzten Zuflüsse. */
function treasuryLog(guildId, limit = 5) {
  return stmt.treasuryLog.all(guildId, limit);
}

/** Setzt die Kasse einer Welt zurück (Tests, Admin). */
function clearTreasury(guildId) {
  stmt.clearTreasury.run(guildId);
  stmt.clearTreasuryCountries.run(guildId);
  stmt.clearTreasurySources.run(guildId);
  stmt.clearTreasuryPayers.run(guildId);
  stmt.clearTreasuryLog.run(guildId);
}

// -------------------------------------------------------------- Börse

/** Uhr und Stimmung des Marktes (oder null beim allerersten Mal). */
function getMarketState(guildId) {
  return stmt.getMarketState.get(guildId) ?? null;
}

function setMarketState(guildId, vol, tick) {
  stmt.setMarketState.run(guildId, vol, tick);
}

/** Kurszeile eines Wertes (oder null, wenn er noch nie notiert wurde). */
function getPrice(guildId, symbol) {
  return stmt.getPrice.get(guildId, symbol) ?? null;
}

/** Alle notierten Werte dieser Welt. */
function allPrices(guildId) {
  return stmt.allPrices.all(guildId);
}

/** Schreibt Kurs und Stand der Simulation fort. */
function setPrice(guildId, symbol, price, tick, listedAt = Date.now(), recover = null) {
  stmt.setPrice.run(
    guildId, symbol, Math.max(1, Math.round(price)), tick, listedAt,
    Math.max(0, recover?.to ?? 0), Math.max(0, recover?.until ?? 0));
}

/** Nachfrage-Stand eines Wertes (Tag, heutige Einheiten, EMA) – Zeile muss existieren. */
function setDemand(guildId, symbol, day, today, ema) {
  stmt.setDemand.run(day, Math.max(0, Math.round(today)), Math.max(0, ema), guildId, symbol);
}

/** Neuemission nach einer Insolvenz: Kurs und Startzeitpunkt zurücksetzen. */
function relistAsset(guildId, symbol, price, tick, when = Date.now()) {
  stmt.relist.run(Math.max(1, Math.round(price)), tick, when, guildId, symbol);
  stmt.clearHistoryOf.run(guildId, symbol);
}

function addHistory(guildId, symbol, tick, price) {
  stmt.addHistory.run(guildId, symbol, tick, Math.max(1, Math.round(price)));
}

/** Kursverlauf ab einem Tick (aufsteigend). */
function history(guildId, symbol, sinceTick = 0) {
  return stmt.history.all(guildId, symbol, sinceTick);
}

function purgeHistory(guildId, symbol, beforeTick) {
  stmt.purgeHistory.run(guildId, symbol, beforeTick);
}

/** Depotposition eines Spielers. */
function getHolding(guildId, userId, symbol) {
  return stmt.getHolding.get(guildId, userId, symbol) ?? null;
}

/** Alle Positionen eines Spielers. */
function holdingsOf(guildId, userId) {
  return stmt.holdingsOf.all(guildId, userId);
}

/** Alle Halter eines Wertes – gebraucht bei der Insolvenz-Auszahlung. */
function holdersOf(guildId, symbol) {
  return stmt.holdersOf.all(guildId, symbol);
}

/** Schreibt eine Position (0 Stücke = Position löschen). */
function setHolding(guildId, userId, symbol, shares, invested) {
  if (shares <= 0) {
    stmt.dropHolding.run(guildId, userId, symbol);
    return;
  }
  stmt.setHolding.run(guildId, userId, symbol, Math.round(shares), Math.round(invested));
}

function addNews(guildId, symbol, tick, headline, change, when = Date.now()) {
  stmt.addNews.run(guildId, symbol, tick, headline, change, when);
}

function listNews(guildId, limit = 5) {
  return stmt.listNews.all(guildId, limit);
}

function purgeNews(guildId, beforeTick) {
  stmt.purgeNews.run(guildId, beforeTick);
}

/** Räumt die ganze Börse dieser Welt ab – für Tests und Resets. */
function clearMarket(guildId) {
  return transaction(() => {
    stmt.clearMarket.run(guildId);
    stmt.clearMarketHoldings.run(guildId);
    stmt.clearMarketNews.run(guildId);
    stmt.clearMarketHistory.run(guildId);
    stmt.clearMarketState.run(guildId);
    return true;
  });
}

// ------------------------------------------------------ Brücken-Webhooks

/** Merkt sich Webhook-ID und Token eines Brücken-Kanals. */
function setRelayWebhook(platform, channelId, webhookId, token, when = Date.now()) {
  stmt.setRelayWebhook.run(platform, channelId, webhookId, token, when);
}

function getRelayWebhook(platform, channelId) {
  return stmt.getRelayWebhook.get(platform, channelId) ?? null;
}

/** Vergisst einen Webhook – etwa wenn er drüben gelöscht wurde. */
function deleteRelayWebhook(platform, channelId) {
  return stmt.deleteRelayWebhook.run(platform, channelId).changes > 0;
}

/** Alle gemerkten Webhooks – beim Start gebraucht, um eigene zu erkennen. */
function allRelayWebhooks() {
  return stmt.allRelayWebhooks.all();
}

// ------------------------------------------ Paare gespiegelter Nachrichten

/** So lange kann man auf eine gespiegelte Nachricht antworten. */
const RELAY_PAIR_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** Merkt sich ein Paar und räumt dabei alles auf, was älter als die Frist ist. */
function setRelayPair(discordId, fluxerId, now = Date.now()) {
  stmt.pruneRelayPairs.run(now - RELAY_PAIR_TTL_MS);
  stmt.setRelayPair.run(String(discordId), String(fluxerId), now);
}

/** Das Gegenstück einer Nachricht – `platform` sagt, welche Seite bekannt ist. */
function relayPairFor(platform, messageId) {
  const s = platform === 'discord' ? stmt.relayPairByDiscord : stmt.relayPairByFluxer;
  return s.get(String(messageId)) ?? null;
}

function clearRelayPairs() {
  stmt.clearRelayPairs.run();
}

// ------------------------------------------------------------------ Firmen

/**
 * Legt eine Firma an – mit Erstausstattung (`stock`/`stockCost`, Stück 3a): Das Lager
 * kommt bei der Gründung mit, deshalb ist `stock_seeded` von Anfang an 1.
 */
function insertCompany({ guildId, ownerId, branch, name, now = Date.now(), stock = 0, stockCost = 0 }) {
  return stmt.insertCompany.get(guildId, String(ownerId), branch, name, now, now, stock, stockCost);
}
function getCompany(id) { return stmt.getCompany.get(Number(id)) ?? null; }

/** Alle offenen Firmen eines Spielers – älteste zuerst (Stück 4). */
function openCompaniesOf(guildId, ownerId) {
  return stmt.openCompaniesOf.all(guildId, String(ownerId));
}

/** Die gemerkte Firma eines Spielers, oder null. */
function getActiveCompany(guildId, userId) {
  return stmt.getActiveCompany.get(guildId, String(userId)) ?? null;
}

/** Merkt sich, welche Firma zuletzt gewählt oder gegründet wurde. */
function setActiveCompany(guildId, userId, companyId, at = Date.now()) {
  stmt.setActiveCompany.run(guildId, String(userId), Number(companyId), at);
}

/** Vergisst die gemerkte Firma (z. B. weil sie geschlossen wurde). */
function clearActiveCompany(guildId, userId) {
  stmt.clearActiveCompany.run(guildId, String(userId));
}
function openCompanies(guildId) { return stmt.openCompanies.all(guildId); }
/** Schreibt die Firma in EINER Anweisung fort. */
function saveCompany(c) {
  stmt.saveCompany.run(
    c.name, Math.round(c.kasse), c.auslastung, c.paid_through, c.negative_since ?? 0,
    c.werbung_until ?? 0, c.pitch_day ?? '', c.pitch_today ?? 0, c.status ?? 'open',
    c.closed_at ?? 0, c.closed_why ?? '',
    typeof c.news === 'string' ? c.news : JSON.stringify(c.news ?? []),
    c.closed_until ?? 0, c.umsatz_boost ?? 1, c.umsatz_boost_until ?? 0,
    c.wage_factor ?? 1, c.wage_factor_until ?? 0,
    c.stock ?? 0, c.stock_cost ?? 0, c.stock_seeded ? 1 : 0,
    c.trade_day ?? '', c.trade_today ?? 0, c.trade_units ?? 0, c.trade_profit ?? 0,
    Math.round(c.last_payout ?? 0),
    // Der gleitende Gewinn ist bewusst KEINE ganze Zahl: gerundet wäre die EMA
    // bei kleinen Firmen sofort tot (0,4 → 0).
    Number(c.profit_ema ?? 0) || 0,
    // Die Echtzeit-Ausgaben sind dagegen ganze Beträge (Kassenbuchungen).
    Math.round(Number(c.profit_pending ?? 0) || 0),
    Number(c.id));
}
/** Die zuletzt geschlossene Firma eines Spielers, oder null. */
function lastClosedCompany(guildId, ownerId) {
  return stmt.lastClosedCompany.get(guildId, String(ownerId)) ?? null;
}
function deleteCompany(id) { stmt.deleteCompany.run(Number(id)); }
function clearCompanies(guildId) {
  for (const c of stmt.openCompanies.all(guildId)) {
    stmt.deleteStaffOfCompany.run(c.id);
    stmt.deleteExtrasOfCompany.run(c.id);
    stmt.deleteOffersOfCompany.run(c.id);
    stmt.deleteShareOffersOfCompany.run(c.id);
    stmt.deleteSharesOfCompany.run(c.id);
  }
  stmt.clearCompanies.run(guildId);
  stmt.clearActiveCompaniesOfGuild.run(guildId);   // gemerkte aktive Firma wäre sonst verwaist
}
function insertStaff({ companyId, kind, userId = '', name = '', now = Date.now() }) {
  return stmt.insertStaff.get(Number(companyId), kind, String(userId), name, now);
}
function companyStaff(companyId) { return stmt.companyStaff.all(Number(companyId)); }
function staffById(id) { return stmt.staffById.get(Number(id)) ?? null; }
function staffByUser(companyId, userId) {
  return stmt.staffByUser.get(Number(companyId), String(userId)) ?? null;
}
function saveStaff(s) {
  stmt.saveStaff.run(Math.round(s.rank), Math.round(s.shifts), Math.round(s.unpaid_days), Number(s.id));
}
function deleteStaff(id) { stmt.deleteStaff.run(Number(id)); }
function deleteStaffOfCompany(companyId) { stmt.deleteStaffOfCompany.run(Number(companyId)); }
/** Alle Anstellungen bei einem Job lösen (Firma geschlossen). */
function clearEmploymentByJob(guildId, jobId) { stmt.clearEmploymentByJob.run(guildId, jobId); }

/**
 * Setzt die Ausbaustufe. Mit `expected` bedingt (nur wenn die Stufe in der DB
 * noch dem erwarteten Wert entspricht) – so gewinnt bei zwei gleichzeitigen
 * Käufen nur einer, statt dass beide unbedingt schreiben und beide zahlen.
 * Ohne `expected` bleibt es die alte, unbedingte Schreibweise (z.B. Rollback
 * eines Neustarts, Migration).
 */
function setCompanyStufe(id, stufe, expected) {
  if (expected === undefined) {
    stmt.setCompanyStufe.run(Math.round(stufe), Number(id));
    return true;
  }
  return stmt.setCompanyStufeIf.run(Math.round(stufe), Number(id), Math.round(expected)).changes > 0;
}
function companyExtras(companyId) { return stmt.companyExtras.all(Number(companyId)).map((r) => r.extra_id); }
function addCompanyExtra(companyId, extraId, now = Date.now()) {
  stmt.addCompanyExtra.run(Number(companyId), String(extraId), now);
}
function deleteCompanyExtra(companyId, extraId) { stmt.deleteCompanyExtra.run(Number(companyId), String(extraId)); }
function deleteExtrasOfCompany(companyId) { stmt.deleteExtrasOfCompany.run(Number(companyId)); }
/** Angebot eines Spediteurs setzen (Stück 3b): Anteil und Schalter je Branche. */
function upsertOffer(companyId, branch, share, active, now = Date.now()) {
  stmt.upsertOffer.run(Number(companyId), String(branch), Math.round(share), active ? 1 : 0, now);
}
function offersOfCompany(companyId) { return stmt.offersOfCompany.all(Number(companyId)); }
/** Aktive Angebote offener Spediteure für eine Branche, samt Firmenzeile (`id` = Spediteur). */
function activeOffersFor(guildId, branch) { return stmt.activeOffersFor.all(guildId, String(branch)); }
function deleteOffersOfCompany(companyId) { stmt.deleteOffersOfCompany.run(Number(companyId)); }

// --- Firmenanteile (Stück 3c) --- (`getShare`/`setShare` heißen die Heist-Anteile, `holdersOf` die Börse)
/** Halter-Zeile eines Spielers bei einer Firma, oder null (der Inhaber hat keine). */
function getCompanyShare(companyId, userId) {
  return stmt.getCompanyShare.get(Number(companyId), String(userId)) ?? null;
}
/** Alle Halter-Zeilen einer Firma – auch mit 0 Anteilen (ausstehende Ausschüttung nach Verkauf). */
function companyShareHolders(companyId) { return stmt.companyShareHolders.all(Number(companyId)); }
/** Schreibt die Halter-Zeile in EINER Anweisung (Upsert). */
function setCompanyShare(companyId, userId, { shares = 0, cost = 0, pending = 0, received = 0 } = {}) {
  stmt.setCompanyShare.run(Number(companyId), String(userId),
    Math.round(shares), Math.round(cost), Math.round(pending), Math.round(received));
}
function insertShareOffer({ guildId, companyId, sellerId, shares, price, now = Date.now() }) {
  return stmt.insertShareOffer.get(guildId, Number(companyId), String(sellerId), Math.round(shares), Math.round(price), now);
}
function getShareOffer(id) { return stmt.getShareOffer.get(Number(id)) ?? null; }
function updateShareOffer(id, shares) { stmt.updateShareOffer.run(Math.round(shares), Number(id)); }
function deleteShareOffer(id) { stmt.deleteShareOffer.run(Number(id)); }
/** Offene Angebote eines Servers, wahlweise nur einer Firma – billigstes zuerst. */
function shareOffersOf(guildId, companyId = null) {
  return companyId == null
    ? stmt.shareOffersOfGuild.all(guildId)
    : stmt.shareOffersOfCompany.all(guildId, Number(companyId));
}
function deleteShareOffersOfCompany(companyId) { stmt.deleteShareOffersOfCompany.run(Number(companyId)); }
/** Zeilen mit ausstehender Ausschüttung eines Spielers auf einem Server (mit Firmenname). */
function pendingOf(guildId, userId) { return stmt.pendingOf.all(guildId, String(userId)); }
/** Beteiligungen eines Spielers auf einem Server, mit Firmenkopf (Name, Branche, Status). */
function companySharesOf(guildId, userId) { return stmt.companySharesOf.all(guildId, String(userId)); }
/** Verschiebt alle ausstehenden Ausschüttungen des Spielers auf dem Server nach `received`. */
function clearPending(guildId, userId) { return stmt.clearPending.run(String(userId), guildId).changes; }

function getLink(platform, userId) {
  return stmt.getLink.get(platform, String(userId)) ?? null;
}

function setLink(platform, userId, accountId) {
  stmt.setLink.run(platform, String(userId), String(accountId), Date.now());
}

function deleteLink(platform, userId) {
  return stmt.deleteLink.run(platform, String(userId)).changes > 0;
}

/** Alle Plattform-Identitäten eines Kontos. */
function linksOf(accountId) {
  return stmt.linksOf.all(String(accountId));
}

/** Merkt sich den Anzeigenamen – für Plattformen, die fremde Erwähnungen nicht auflösen. */
function setAccountName(accountId, name) {
  stmt.setAccountName.run(String(accountId), String(name), Date.now());
}

function getAccountName(accountId) {
  return stmt.getAccountName.get(String(accountId))?.name ?? null;
}

/**
 * Alle gemerkten Anzeigenamen. Die Tabelle hat eine Zeile je Konto und ist
 * damit winzig – der Abgleich (Groß-/Kleinschreibung, Sonderzeichen) passiert
 * bewusst in JavaScript, weil SQLite kein Unicode-Casefolding kann.
 */
function allAccountNames() {
  return stmt.allAccountNames.all();
}

// ------------------------------------------------------------------- Wallet

/** Geldbeutel eines Spielers; legt ihn beim ersten Zugriff mit Startguthaben an. */
function getWallet(guildId, userId, startCash = 0) {
  let row = stmt.getWallet.get(guildId, userId);
  if (!row) {
    stmt.createWallet.run(guildId, userId, startCash, 0, Date.now());
    row = stmt.getWallet.get(guildId, userId);
    if (startCash) logWallet(guildId, userId, startCash, 'Startguthaben');
  }
  return row;
}

/** Existiert schon ein Geldbeutel? (ohne einen anzulegen) */
function hasWallet(guildId, userId) {
  return !!stmt.getWallet.get(guildId, userId);
}

/** Verändert das Bargeld – eine Anweisung, also atomar. */
function addCash(guildId, userId, amount) {
  return stmt.addCash.run(Math.round(amount), guildId, userId).changes > 0;
}

/** Schiebt Geld von der Bank aufs Bargeld (negativ = zurück auf die Bank). */
function moveToCash(guildId, userId, amount) {
  const value = Math.round(amount);
  return stmt.moveToCash.run(value, value, guildId, userId).changes > 0;
}

function logWallet(guildId, userId, amount, reason = '') {
  stmt.logWallet.run(guildId, userId, Math.round(amount), reason, Date.now());
}

function walletLog(guildId, userId, limit = 20) {
  return stmt.walletLog.all(guildId, userId, limit);
}

/** Reichste Spieler (nur flüssiges Vermögen) – für die Rangliste. */
/** Gibt es diesen Geldbeutel schon? Legt ihn NICHT an. */
function hasWallet(guildId, userId) {
  return Boolean(stmt.peekWallet.get(guildId, String(userId)));
}

function walletTop(guildId, limit = 50) {
  return stmt.walletTop.all(guildId, limit);
}

/** IDs aller Spieler mit Autos, Immobilien, Wertpapieren oder Fundstücken. */
function assetOwners(guildId) {
  return stmt.assetOwners.all(guildId, guildId, guildId, guildId, guildId)
    .map((r) => String(r.user_id));
}

// --------------------------------------------------- Einkommens-Cooldowns

/** Zeitpunkt der letzten Auszahlung dieser Art, oder null. */
function getClaim(guildId, userId, kind) {
  return stmt.getClaim.get(guildId, userId, kind) ?? null;
}

function setClaim(guildId, userId, kind, when = Date.now()) {
  stmt.setClaim.run(guildId, userId, kind, when);
}

function clearClaim(guildId, userId, kind) {
  return stmt.clearClaim.run(guildId, userId, kind).changes > 0;
}

module.exports = {
  listItems, listBrands, getItem, createItem, deleteItem, updateItemImage, allItemsOfKind,
  listInventory, listDamaged, reservePurchase, releasePurchase,
  getOwned, getMostValuable, garageValue, propertyValue, ownsNamed, bestCarValue,
  addStats, getStats, listStats, setTagline, setSeenVersion, setHome, stampCountry,
  getWallet, hasWallet, addCash, moveToCash, logWallet, walletLog, walletTop,
  getLink, setLink, deleteLink, linksOf,
  insertHeist, getHeist, openHeists, finishHeist, heistHistory,
  addCrew, removeCrew, crewOf, crewMembership, setShare, addPrep, prepsOf,
  startRun, advanceRun, addCall, callsOf,
  getCriminal, saveCriminal, topCriminals, clearCrime,
  getArtist, hasArtist, saveArtist, topArtists, clearArtist,
  insertContract, getContract, openContract, activeContract, setContractStatus,
  contractHistory,
  getContact, contactsOf, saveContact, addMemory, memoryOf, memoryCount,
  getBoost, setBoost, deleteBoost, clearContacts,
  beefsOf, beefRow, saveBeef,
  angeboteOf, angebotRow, insertAngebot, saveAngebot,
  projekteOf, projektRow, insertProjekt, saveProjekt,
  angebotUhr, saveAngebotUhr, clearAngebote,
  getCreator, allCreator, saveCreator, addCreatorFollowers,
  getCreatorState, saveCreatorState, topCreator, topCreatorTotal, clearCreator,
  insertEvent, getEvent, openEvent, overdueEvents, resolveEvent, eventHistory,
  lastEventAt, clearEvents, lockCreator,
  decisionUhr, saveDecisionUhr,
  insertDeal, getDeal, listDeals, activeDeal, countOffers, acceptDeal,
  setDealStatus, advanceDeal, expireOffers, dealHistory,
  getTreasury, bookTreasury, topTreasurySources, topTreasuryPayers, treasuryPayer,
  treasuryCountries, treasuryCountry, countryPopulation,
  treasuryLog, clearTreasury, TREASURY_LOG_KEEP,
  getMarketState, setMarketState,
  getPrice, allPrices, setPrice, setDemand, relistAsset, addHistory, history, purgeHistory,
  getHolding, holdingsOf, holdersOf, setHolding,
  addNews, listNews, purgeNews, clearMarket,
  setRelayWebhook, getRelayWebhook, deleteRelayWebhook, allRelayWebhooks,
  RELAY_PAIR_TTL_MS, setRelayPair, relayPairFor, clearRelayPairs,
  insertCompany, getCompany, openCompanies, saveCompany, lastClosedCompany,
  openCompaniesOf, getActiveCompany, setActiveCompany, clearActiveCompany,
  deleteCompany, clearCompanies, insertStaff, companyStaff, staffById, staffByUser, saveStaff,
  deleteStaff, deleteStaffOfCompany, clearEmploymentByJob,
  setCompanyStufe, companyExtras, addCompanyExtra, deleteCompanyExtra, deleteExtrasOfCompany,
  upsertOffer, offersOfCompany, activeOffersFor, deleteOffersOfCompany,
  getCompanyShare, companyShareHolders, setCompanyShare, insertShareOffer, getShareOffer, updateShareOffer, deleteShareOffer,
  shareOffersOf, deleteShareOffersOfCompany, pendingOf, clearPending, companySharesOf,
  setAccountName, getAccountName, allAccountNames, mergeAccounts,
  saveFluxerView, getFluxerView, purgeFluxerViews,
  getClaim, setClaim, clearClaim, assetOwners, hasWallet,
  setTitle, bumpActivity, activityOf, setActivity, peekCriminal,
  podiumOf, setPodium, clearPodium,
  csLinkOf, csLinks, setCsLink, setCsLastMatch, clearCsLink,
  rememberRemoved, removedNames, forgetRemoved,
  deleteMessage, clearMessages, countDeletable,
  transaction,
  activeRound, latestRound, insertRound, insertLot, listRoundLots, getLot, placeBid, claimLot,
  extendLot, repriceLot,
  finishLot, dueLots, purgeOldLots,
  addLoot, listLoot, lootSummary, getLoot, removeLoot, clearLoot, clearStorage, grantCar,
  addGarage, listGarages, getGarage, removeGarage, countGarages,
  listListings, allListingsOfKind, getListing, createListing, cancelListing,
  takeListing, restoreListing,
  getEmployment, setEmployment, clearEmployment, promote, recordShift, shiftsToday, consumeNamed,
  ownedGarageSlots, carsOwned, listOwnedProperties, ownedOfKind,
  getRental, startRental, endRental, extendRental, countRentersOf,
  createOffer, deleteOffer, getOffer, listOffers, listOffersOf, offerTaken, tenantsOf,
  tenantOfOffer, setTenantName, touchOffer,
  getGrace, startGrace, clearGrace, randomCars, removeCar,
  insertNpcListing, listNpcListings, getNpcListing, deleteNpcListing,
  purgeExpiredNpc, countNpcListings, npcItemIds, getNpcSpawn, setNpcSpawn, clearNpcSpawn,
  createMessage, listMessages, countUnread, getMessage, resolveMessage,
  markMessagesRead, expireMessages, cancelOffersFor, ownListings, touchListing,
  getGame, setGame, updateGame, clearGame,
  setCondition, carsByValue, getStreetWatch, setStreetWatch, clearStreetWatch,
  awardAchievement, achievementsOf, claimFirst, allFirsts,
  PAGE_SIZE, MAX_LISTINGS_PER_USER,
};
