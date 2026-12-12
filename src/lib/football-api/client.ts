import "server-only";
import type { StatFields } from "@/lib/database.types";

const BASE_URL = process.env.API_FOOTBALL_BASE_URL ?? "https://v3.football.api-sports.io";

async function apiFootballFetch<T>(path: string, params: Record<string, string>): Promise<T> {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const res = await fetch(url, {
    headers: { "x-apisports-key": process.env.API_FOOTBALL_KEY! },
    // Bewusst ungecached: Der Sync existiert ausschliesslich, um frische
    // Daten zu holen. Mit Next.js' Data Cache lieferte er veraltete
    // Spielstände aus — beendete Partien blieben auf "nicht gestartet"
    // stehen, weil eine ältere Antwort wiederverwendet wurde.
    cache: "no-store",
  });

  if (!res.ok) {
    throw new Error(`API-Football request failed (${res.status}): ${path}`);
  }

  const json = await res.json();
  if (json.errors && Object.keys(json.errors).length > 0) {
    throw new Error(`API-Football error: ${JSON.stringify(json.errors)}`);
  }
  return json.response as T;
}

export interface ApiFixture {
  fixture: { id: number; date: string; status: { short: string } };
  league: { round: string };
  teams: {
    home: { id: number; name: string };
    away: { id: number; name: string };
  };
  goals: { home: number | null; away: number | null };
}

/** Round strings look like "Regular Season - 5". */
export async function getFixturesByRound(
  leagueId: string,
  season: string,
  round: string
): Promise<ApiFixture[]> {
  return apiFootballFetch<ApiFixture[]>("/fixtures", {
    league: leagueId,
    season,
    round,
  });
}

/**
 * Partien gezielt über ihre IDs.
 *
 * Nötig für von Hand terminierte Nachtragsspiele: Sie stehen bei
 * API-Football weiter in ihrer ursprünglichen Runde, bei uns aber in der
 * Runde, in der sie tatsächlich gespielt werden. Über die Runde findet der
 * Sync sie dort nicht mehr.
 */
export async function getFixturesByIds(ids: number[]): Promise<ApiFixture[]> {
  if (ids.length === 0) return [];
  // Die API nimmt bis zu 20 IDs pro Aufruf, getrennt durch Bindestriche.
  const paeckchen: number[][] = [];
  for (let i = 0; i < ids.length; i += 20) paeckchen.push(ids.slice(i, i + 20));
  const antworten = await Promise.all(
    paeckchen.map((p) => apiFootballFetch<ApiFixture[]>("/fixtures", { ids: p.join("-") }))
  );
  return antworten.flat();
}

interface ApiPlayerFixtureStats {
  player: { id: number; name: string };
  statistics: Array<{
    games: { minutes: number | null; rating: string | null };
    goals: {
      total: number | null;
      conceded: number | null;
      assists: number | null;
      saves: number | null;
    };
    penalty: {
      scored: number | null;
      missed: number | null;
      saved: number | null;
      // API-Football spells this field with one "m" — not a typo on our side.
      commited: number | null;
    };
    cards: { yellow: number | null; red: number | null };
  }>;
}

interface ApiFixturePlayersResponse {
  team: { id: number };
  players: ApiPlayerFixtureStats[];
}

interface ApiFixtureEvent {
  time: { elapsed: number | null; extra: number | null };
  team: { id: number };
  type: string;
  detail: string;
  player: { id: number | null; name: string | null };
  /** Bei Wechseln steht hier der eingewechselte Spieler. */
  assist: { id: number | null; name: string | null };
}

/**
 * Zeitpunkt eines Ereignisses zum Sortieren: 45+2 liegt nach 45, aber vor 46.
 * Wechsel in der Pause fuehrt die API als 45 ohne Nachspielzeit — sie liegen
 * nach allen Toren der ersten Halbzeit, auch nach 45+3.
 */
function minuteOf(e: ApiFixtureEvent): number {
  const minute = e.time.elapsed ?? 0;
  if (e.type === "subst" && minute === 45 && !e.time.extra) return 45.99;
  return minute + (e.time.extra ?? 0) / 100;
}

/**
 * Eigentore je Spieler aus der Ereignisliste.
 *
 * Der Statistik-Endpunkt kennt kein Eigentor-Feld — K. Sow traf am 20.09.
 * gegen Lugano ins eigene Tor, und in seiner Zeile stand davon nichts. Die
 * Ereignisliste führt es als Tor mit detail "Own Goal".
 */
function ownGoalsByPlayer(events: ApiFixtureEvent[]): Map<number, number> {
  const eigentore = new Map<number, number>();
  for (const e of events) {
    if (e.type !== "Goal" || e.detail !== "Own Goal" || !e.player.id) continue;
    eigentore.set(e.player.id, (eigentore.get(e.player.id) ?? 0) + 1);
  }
  return eigentore;
}

/**
 * Gegentore, die fielen, waehrend der Spieler auf dem Platz stand.
 *
 * Bisher bekam jeder Spieler mit Einsatz die Gegentore seines Teams. Stanić
 * wurde am 06.12. in der 70. ausgewechselt, GC traf in der 76. — er verlor
 * damit sein Zu-null. Hier zaehlen nur Tore zwischen Ein- und Auswechslung
 * (oder Platzverweis). Ein Tor in derselben Minute wie ein Wechsel zaehlt
 * fuer den Ausgewechselten, nicht fuer den Eingewechselten.
 *
 * Liefert null, wenn die Ereignisse nicht zum Endstand passen — dann bleibt
 * es bei den Team-Gegentoren.
 */
function concededOnPitch(
  events: ApiFixtureEvent[],
  concededByTeam: Map<number, number>
): ((apiPlayerId: number, teamApiId: number) => number) | null {
  const tore: { minute: number; gegen: number }[] = [];
  const teams = [...concededByTeam.keys()];
  for (const e of events) {
    if (e.type !== "Goal" || e.detail === "Missed Penalty") continue;
    // Eigentor: Die API fuehrt es beim Team des Schuetzen — dieses Team kassiert.
    const gegen = e.detail === "Own Goal" ? e.team.id : teams.find((t) => t !== e.team.id);
    if (gegen === undefined) return null;
    tore.push({ minute: minuteOf(e), gegen });
  }
  for (const t of teams) {
    if (tore.filter((x) => x.gegen === t).length !== concededByTeam.get(t)) return null;
  }

  const rein = new Map<number, number>();
  const raus = new Map<number, number>();
  for (const e of events) {
    if (e.type === "subst") {
      if (e.player.id) raus.set(e.player.id, minuteOf(e));
      if (e.assist.id) rein.set(e.assist.id, minuteOf(e));
    } else if (e.type === "Card" && e.detail !== "Yellow Card" && e.player.id) {
      raus.set(e.player.id, minuteOf(e));
    }
  }

  return (apiId, team) => {
    const von = rein.get(apiId) ?? -1;
    const bis = raus.get(apiId) ?? Infinity;
    return tore.filter((x) => x.gegen === team && x.minute > von && x.minute <= bis).length;
  };
}

export async function getFixturePlayerStats(
  fixtureId: number,
  concededByTeam: Map<number, number>
): Promise<Array<{
  apiFootballPlayerId: number;
  /** Anzeigename der API — für die Meldung, wenn die ID fehlt. */
  name: string;
  teamApiId: number;
  rating: number | null;
  stats: StatFields;
  /** Gegentore waehrend der eigenen Einsatzzeit; null = nicht bestimmbar. */
  concededOnPitch: number | null;
}>> {
  const [teams, events] = await Promise.all([
    apiFootballFetch<ApiFixturePlayersResponse[]>("/fixtures/players", { fixture: String(fixtureId) }),
    // Ein Fehlschlag darf den Sync nicht stoppen: Dann keine Eigentore und
    // Team-Gegentore, wie frueher.
    apiFootballFetch<ApiFixtureEvent[]>("/fixtures/events", { fixture: String(fixtureId) }).catch(
      () => null
    ),
  ]);
  const eigentore = events ? ownGoalsByPlayer(events) : new Map<number, number>();
  const aufDemPlatz = events ? concededOnPitch(events, concededByTeam) : null;

  return teams.flatMap((team) =>
    team.players.map((entry) => {
      const s = entry.statistics[0];
      return {
        apiFootballPlayerId: entry.player.id,
        name: entry.player.name,
        teamApiId: team.team.id,
        // Bewertung der API, rein informativ — zaehlt nicht fuer die Punkte.
        rating: s?.games.rating ? Number(s.games.rating) : null,
        concededOnPitch:
          aufDemPlatz && entry.player.id ? aufDemPlatz(entry.player.id, team.team.id) : null,
        stats: {
          minutes: s?.games.minutes ?? 0,
          goals: s?.goals.total ?? 0,
          assists: s?.goals.assists ?? 0,
          goals_conceded: s?.goals.conceded ?? 0,
          saves: s?.goals.saves ?? 0,
          penalties_saved: s?.penalty.saved ?? 0,
          penalties_conceded: s?.penalty.commited ?? 0,
          yellow_cards: s?.cards.yellow ?? 0,
          red_cards: s?.cards.red ?? 0,
          // Nicht im Statistik-Endpunkt — kommt aus der Ereignisliste.
          own_goals: eigentore.get(entry.player.id) ?? 0,
        },
      };
    })
  );
}
