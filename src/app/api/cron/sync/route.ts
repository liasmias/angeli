import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getFixturesByRound, getFixturesByIds, getFixturePlayerStats } from "@/lib/football-api/client";
import { recomputePlayerPoints } from "@/lib/gameweek-scoring";
import { computeAutoSubs } from "@/lib/auto-subs";
import {
  PREIS_AB_SPIELTAG,
  PREIS_ANSTIEG,
  PREIS_MINIMUM,
  PREIS_MIN_MINUTEN,
  PREIS_PUNKTE_FUER_ANSTIEG,
  PREIS_PUNKTE_GEGEN_SENKUNG,
  PREIS_RATING_SCHWELLE,
  PREIS_SENKUNG,
  PREIS_SENKUNG_SCHWELLE,
} from "@/lib/pricing";
import type { Position } from "@/lib/database.types";

// Status-Codes von API-Football.
//
// Live-Spiele werden bewusst mitgenommen, damit die Punkte schon während der
// Partie mitlaufen. Da der Cron alle 15 Minuten erneut über denselben
// Spieltag läuft, werden Zwischenstände später automatisch durch die
// Endergebnisse überschrieben.
const LIVE_STATUSES = new Set(["1H", "HT", "2H", "ET", "BT", "P", "LIVE", "INT"]);
const FINISHED_STATUSES = new Set(["FT", "AET", "PEN"]);
const HAT_DATEN = new Set([...LIVE_STATUSES, ...FINISHED_STATUSES]);

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  // Ohne gesetztes Secret sperren statt öffnen: Sonst wäre "Bearer undefined"
  // ein gültiger Schlüssel für einen Endpunkt mit Service-Role-Rechten.
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET fehlt" }, { status: 503 });
  }
  const erhalten = Buffer.from(request.headers.get("authorization") ?? "");
  const erwartet = Buffer.from(`Bearer ${secret}`);
  if (erhalten.length !== erwartet.length || !timingSafeEqual(erhalten, erwartet)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const leagueId = process.env.API_FOOTBALL_LEAGUE_ID;
  if (!leagueId) {
    return NextResponse.json({ error: "API_FOOTBALL_LEAGUE_ID fehlt." }, { status: 500 });
  }

  const supabase = createAdminClient();

  const { data: settings } = await supabase
    .from("league_settings")
    .select("season, last_sync_at")
    .eq("id", 1)
    .single();
  if (!settings) {
    return NextResponse.json({ error: "league_settings nicht konfiguriert." }, { status: 500 });
  }

  // Spieltage mit abgelaufener Deadline automatisch sperren — ohne das bliebe
  // die Sperre vom manuellen Admin-Klick abhängig und der Sync würde den
  // laufenden Spieltag nie als "gesperrt" erkennen.
  const { data: newlyLocked } = await supabase
    .from("gameweeks")
    .update({ is_locked: true })
    .eq("season", settings.season)
    .eq("is_locked", false)
    .lt("deadline", new Date().toISOString())
    .select("number");

  // Only the gameweek whose deadline has already passed (is_locked) can have
  // live/final stats — pick the most recent one so a single cron tick doesn't
  // re-fetch every finished round of the season.
  const { data: gameweek } = await supabase
    .from("gameweeks")
    .select("id, number")
    .eq("season", settings.season)
    .eq("is_locked", true)
    .order("number", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!gameweek) {
    return NextResponse.json({ message: "Kein gesperrter Spieltag zum Synchronisieren." });
  }

  // ---------------------------------------------------------------------
  // Leerlauf-Bremse
  //
  // Der Cron tickt alle 5 Minuten, gespielt wird aber nur an rund zwei
  // Tagen pro Woche. Ohne diese Prüfung würde jeder Tick den zuletzt
  // gesperrten Spieltag komplett durcharbeiten — auch tagelang nach dem
  // Schlusspfiff. Das kostet Rechenzeit bei Vercel und Kontingent bei
  // API-Football, ohne je ein anderes Ergebnis zu liefern.
  //
  // Voll gerechnet wird nur, wenn es etwas zu holen gibt:
  //   * eine Partie läuft, steht kurz bevor oder endete gerade
  //   * der Spieltag wurde in diesem Lauf frisch gesperrt (Schnappschüsse!)
  //   * der Spielplan fehlt noch komplett
  //   * der letzte volle Lauf ist zu lange her (Spielplan-Auffrischung)
  // Sonst steigen wir hier aus — ein paar Datenbank-Abfragen statt eines
  // vollen Durchlaufs.
  const VORLAUF_MS = 15 * 60 * 1000; // vor dem Anpfiff schon mitlaufen
  const NACHLAUF_MS = 3.5 * 60 * 60 * 1000; // Spiel + Nachspielzeit + Bonus
  const NACHZUEGLER_MS = 8 * 60 * 60 * 1000; // Schlussstand fehlt noch
  const AUFFRISCHUNG_MS = 6 * 60 * 60 * 1000; // Spielplan-Kontrolle
  // Nach dieser Frist gilt die Statistik einer Partie als endgültig.
  //
  // API-Football bessert Werte noch wochenlang nach: Am 08.10. wurde eine
  // Parade von Gertmonas aus der Partie vom 19.09. gestrichen, und zwei
  // Kadern verschwand rückwirkend ein Punkt. Für Mitglieder ist das
  // ununterscheidbar von einem Fehler, egal welche Zahl stimmt. Ab hier
  // ändert nur noch eine Admin-Korrektur etwas.
  const EINFRIEREN_MS = 72 * 60 * 60 * 1000;
  /** Erste Runde, in der Gegentore nach Einsatzzeit zaehlen (Entscheid 12.12.2026). */
  const GEGENTORE_EINSATZZEIT_AB = 18;

  const { data: bekannteFixtures } = await supabase
    .from("fixtures")
    .select("kickoff, status")
    .eq("gameweek_id", gameweek.id);

  const jetzt = Date.now();
  const partieAktiv = (bekannteFixtures ?? []).some((f) => {
    // Ohne Anstosszeit lieber rechnen als etwas verpassen.
    if (!f.kickoff) return true;
    const anpfiff = new Date(f.kickoff).getTime();
    if (anpfiff > jetzt) return anpfiff - jetzt <= VORLAUF_MS;
    const seitAnpfiff = jetzt - anpfiff;
    if (seitAnpfiff <= NACHLAUF_MS) return true;
    // Längst angepfiffen, aber noch kein Schlussstand — Daten nachziehen.
    // Zeitlich begrenzt, sonst hielte eine abgesagte Partie den Sync ewig wach.
    return seitAnpfiff <= NACHZUEGLER_MS && !FINISHED_STATUSES.has(f.status ?? "");
  });

  const letzterSync = settings.last_sync_at ? new Date(settings.last_sync_at).getTime() : 0;
  const planFaellig = jetzt - letzterSync >= AUFFRISCHUNG_MS;
  const spielplanFehlt = (bekannteFixtures ?? []).length === 0;
  const geradeGesperrt = (newlyLocked ?? []).length > 0;

  if (!partieAktiv && !planFaellig && !spielplanFehlt && !geradeGesperrt) {
    return NextResponse.json({
      gameweek: gameweek.number,
      skipped: true,
      message: "Leerlauf — keine Partie aktiv, Spielplan aktuell.",
    });
  }

  // Fehlende Aufstellungs-Schnappschüsse nachziehen: Der Schnappschuss entsteht
  // sonst nur beim Klick auf "Team speichern" — wer eine Runde lang nichts
  // ändert, hätte gar keine Aufstellung und ginge leer aus. Stattdessen läuft
  // die zuletzt gespielte Aufstellung automatisch weiter.
  //
  // Nur für Kader, die an einer FRÜHEREN Runde bereits teilgenommen haben.
  // Sonst bekäme jemand, der erst jetzt einsteigt, rückwirkend Aufstellungen
  // für längst gespielte Runden — und damit Punkte, die ihm nicht zustehen.
  // Kopiert wird aus der letzten echten Aufstellung, nicht aus squad_players:
  // der aktuelle Kader kann inzwischen für eine spätere Runde umgebaut sein.
  let squadsRolledOver = 0;
  const { data: alleGws } = await supabase
    .from("gameweeks")
    .select("id, number")
    .eq("season", settings.season);
  const frueher = (alleGws ?? []).filter((g) => g.number < gameweek.number);
  const nummerById = new Map(frueher.map((g) => [g.id, g.number]));

  if (frueher.length > 0) {
    const { data: alleSquads } = await supabase.from("squads").select("id");
    for (const s of alleSquads ?? []) {
      const { count } = await supabase
        .from("gameweek_squads")
        .select("*", { count: "exact", head: true })
        .eq("squad_id", s.id)
        .eq("gameweek_id", gameweek.id);
      if (count) continue;

      const { data: vorherige } = await supabase
        .from("gameweek_squads")
        .select("gameweek_id, player_id, is_starting, is_captain, is_vice_captain, bench_order")
        .eq("squad_id", s.id)
        .in(
          "gameweek_id",
          frueher.map((g) => g.id)
        );
      // Noch nie mitgespielt → nichts nachtragen, sonst gäbe es Punkte
      // für Runden, in denen dieser Kader gar nicht dabei war.
      if (!vorherige || vorherige.length === 0) continue;

      const letzteNummer = Math.max(
        ...vorherige.map((r) => nummerById.get(r.gameweek_id) ?? 0)
      );
      const quelle = vorherige.filter(
        (r) => nummerById.get(r.gameweek_id) === letzteNummer
      );
      await supabase.from("gameweek_squads").insert(
        quelle.map((r) => ({
          squad_id: s.id,
          gameweek_id: gameweek.id,
          player_id: r.player_id,
          is_starting: r.is_starting,
          is_captain: r.is_captain,
          is_vice_captain: r.is_vice_captain,
          bench_order: r.bench_order,
          points_earned: null,
        }))
      );
      squadsRolledOver++;
    }
  }

  const { data: clubs } = await supabase.from("clubs").select("id, api_football_team_id");
  const clubIdByApiId = new Map((clubs ?? []).filter((c) => c.api_football_team_id !== null).map((c) => [c.api_football_team_id as number, c.id]));

  const { data: players } = await supabase
    .from("players")
    .select("id, api_football_player_id, first_name, last_name, club_id, is_active");
  const playerIdByApiId = new Map((players ?? []).filter((p) => p.api_football_player_id !== null).map((p) => [p.api_football_player_id as number, p.id]));

  // Rückfall über den Namen, wenn die API-ID nicht trägt.
  //
  // API-Football liefert einzelne Spieler mal mit echter ID, mal mit ID 0:
  // Silas Huber stand in Runde 8, 10 und 11 mit 0 in der Statistik, in Runde 9
  // mit seiner richtigen. Jedes Mal fehlten seine Punkte, bis ein Mitglied es
  // meldete. Zugeordnet wird nur, wenn im selben Club genau EIN aktiver
  // Spieler denselben Nachnamen trägt — bei zwei Kandidaten bleibt es offen
  // und erscheint in der Statusnotiz, statt einen falschen zu treffen.
  const normal = (t: string) =>
    t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const nachname = (voll: string) => {
    const teile = normal(voll).replace(/^[a-z]\.\s*/, "").split(/\s+/);
    return teile[teile.length - 1] ?? "";
  };
  const perNamen = new Map<string, number[]>();
  for (const p of players ?? []) {
    if (!p.is_active || !p.club_id) continue;
    const schluessel = `${p.club_id}:${nachname([p.first_name, p.last_name].filter(Boolean).join(" "))}`;
    perNamen.set(schluessel, [...(perNamen.get(schluessel) ?? []), p.id]);
  }
  const spielerFinden = (apiId: number, name: string, teamApiId: number) => {
    if (apiId) return playerIdByApiId.get(apiId);
    // Nur bei ID 0: Eine unbekannte echte ID ist meist ein anderer Spieler,
    // etwa ein Junior mit gleichem Nachnamen im selben Club.
    const clubId = clubIdByApiId.get(teamApiId);
    if (!clubId || !name) return undefined;
    const treffer = perNamen.get(`${clubId}:${nachname(name)}`) ?? [];
    return treffer.length === 1 ? treffer[0] : undefined;
  };

  // Von Hand terminierte Partien: Ihre Runde bei API-Football stimmt nicht
  // mehr mit unserer überein. Wir schneiden sie aus der Rundenliste heraus und
  // holen stattdessen die, die bei uns in dieser Runde liegen, über ihre ID.
  const { data: manuelleRows } = await supabase
    .from("fixtures")
    .select("api_football_fixture_id, gameweek_id")
    .eq("manual_schedule", true);
  const manuelleRunde = new Map(
    (manuelleRows ?? [])
      .filter((m) => m.api_football_fixture_id !== null)
      .map((m) => [m.api_football_fixture_id as number, m.gameweek_id])
  );

  const ausRunde = (
    await getFixturesByRound(leagueId, settings.season, `Regular Season - ${gameweek.number}`)
  ).filter((f) => {
    const zugewiesen = manuelleRunde.get(f.fixture.id);
    // Nicht von Hand terminiert → die API entscheidet.
    return zugewiesen === undefined || zugewiesen === gameweek.id;
  });
  const nachzutragen = [...manuelleRunde]
    .filter(([id, gwId]) => gwId === gameweek.id && !ausRunde.some((f) => f.fixture.id === id))
    .map(([id]) => id);
  const fixtures = [...ausRunde, ...(await getFixturesByIds(nachzutragen))];

  const touchedPlayerIds = new Set<number>();
  let fixturesSynced = 0;
  let statsSynced = 0;
  let liveSpiele = 0;
  let beendeteSpiele = 0;
  let offeneSpiele = 0;

  // Spieler mit Einsatz, die keiner Zeile im Spiel zuzuordnen waren.
  const nichtZugeordnet: string[] = [];
  // Eingefrorene Partien, für die Statusnotiz.
  const eingefroren: string[] = [];
  // Spieler, die die Datenquelle in einer Partie unter derselben Kennung führt.
  const doppelteKennung: string[] = [];

  // Partien, zu denen schon Statistik vorliegt. Die Frist greift nur für
  // diese: Käme eine Partie wegen einer Störung erst nach drei Tagen an,
  // würde sie sonst nie erfasst.
  const { data: schonErfasst } = await supabase
    .from("player_stats")
    .select("fixture_id")
    .eq("gameweek_id", gameweek.id);
  const mitDaten = new Set((schonErfasst ?? []).map((z) => z.fixture_id));

  for (const fixture of fixtures) {
    const homeClubId = clubIdByApiId.get(fixture.teams.home.id);
    const awayClubId = clubIdByApiId.get(fixture.teams.away.id);

    // Runde und Anstosszeit bleiben bei von Hand terminierten Partien, wie
    // sie sind — die API kennt dort nur den überholten Termin.
    const gemeinsam = {
      home_club_id: homeClubId ?? null,
      away_club_id: awayClubId ?? null,
      status: fixture.fixture.status.short,
      home_goals: fixture.goals.home,
      away_goals: fixture.goals.away,
    };
    if (manuelleRunde.has(fixture.fixture.id)) {
      // Der Datensatz existiert zwingend — die Markierung stammt aus ihm.
      await supabase
        .from("fixtures")
        .update(gemeinsam)
        .eq("api_football_fixture_id", fixture.fixture.id);
    } else {
      await supabase.from("fixtures").upsert(
        {
          api_football_fixture_id: fixture.fixture.id,
          gameweek_id: gameweek.id,
          kickoff: fixture.fixture.date,
          manual_schedule: false,
          ...gemeinsam,
        },
        { onConflict: "api_football_fixture_id" }
      );
    }
    fixturesSynced++;

    const status = fixture.fixture.status.short;
    if (LIVE_STATUSES.has(status)) liveSpiele++;
    else if (FINISHED_STATUSES.has(status)) beendeteSpiele++;
    else offeneSpiele++;

    if (!HAT_DATEN.has(status)) continue;

    const { data: fixtureRow } = await supabase
      .from("fixtures")
      .select("id")
      .eq("api_football_fixture_id", fixture.fixture.id)
      .single();

    // Gegentore pro Team aus dem Resultat — die API liefert `goals.conceded`
    // nur für Torhüter zuverlässig, bei Feldspielern kommt null.
    const concededByTeam = new Map<number, number>([
      [fixture.teams.home.id, fixture.goals.away ?? 0],
      [fixture.teams.away.id, fixture.goals.home ?? 0],
    ]);

    // Endgültige Partie nicht mehr anfassen — siehe EINFRIEREN_MS.
    const anpfiff = fixture.fixture.date ? new Date(fixture.fixture.date).getTime() : null;
    if (
      anpfiff !== null &&
      jetzt - anpfiff > EINFRIEREN_MS &&
      fixtureRow?.id !== undefined &&
      mitDaten.has(fixtureRow.id)
    ) {
      eingefroren.push(`${fixture.teams.home.name}–${fixture.teams.away.name}`);
      continue;
    }

    const playerStats = await getFixturePlayerStats(fixture.fixture.id, concededByTeam);

    // Dieselbe Kennung zweimal in einer Partie: API-Football führt dann zwei
    // Spieler unter einer ID. Am 24.10. traf das beide Luzerner Freimanns
    // (Nr. 13 und Nr. 46, beide 511608) — der zweite Eintrag überschrieb den
    // ersten, und Bung Hua bekam die gelbe Karte und das Eigentor von Bung
    // Meng. Welcher Eintrag zu wem gehört, lässt sich aus den Daten nicht
    // sicher ableiten; deshalb werden solche Einträge nicht geschrieben,
    // sondern gemeldet und von Hand erfasst. Eine bereits erfasste Zeile
    // bleibt dadurch auch bei jedem weiteren Lauf stehen. ID 0 ist davon
    // ausgenommen — sie steht für viele verschiedene Spieler und wird über
    // den Namen zugeordnet.
    const kennungenInPartie = new Map<number, number>();
    for (const e of playerStats) {
      if (e.apiFootballPlayerId) {
        kennungenInPartie.set(e.apiFootballPlayerId, (kennungenInPartie.get(e.apiFootballPlayerId) ?? 0) + 1);
      }
    }

    const mitEchterKennung = new Set(
      playerStats
        .filter((e) => e.apiFootballPlayerId)
        .map((e) => playerIdByApiId.get(e.apiFootballPlayerId))
        .filter((id): id is number => id !== undefined),
    );

    for (const entry of playerStats) {
      if ((kennungenInPartie.get(entry.apiFootballPlayerId) ?? 0) > 1) {
        const heim = fixture.teams.home.name;
        const gast = fixture.teams.away.name;
        const meldung = `${entry.name} (API ${entry.apiFootballPlayerId}) in ${heim}–${gast}`;
        if (!doppelteKennung.includes(meldung)) doppelteKennung.push(meldung);
        continue;
      }
      const playerId = spielerFinden(entry.apiFootballPlayerId, entry.name, entry.teamApiId);
      // Ein Eintrag mit ID 0 darf keinen Spieler treffen, der in derselben
      // Partie schon mit echter ID steht: In Runde 19 lieferte die API neben
      // S. Krasniqi (90 Min., 3 Assists) einen «Noah Krasniqi» mit ID 0 und
      // 0 Minuten — der Namens-Rückfall überschrieb damit die echten Werte.
      if (playerId && !entry.apiFootballPlayerId && mitEchterKennung.has(playerId)) continue;
      if (!playerId) {
        // Gespielt, aber nicht zuzuordnen — das ist der Fall, der sonst
        // unbemerkt bleibt. Silas Huber stand in Runde 8 und 9 mit ID 0 in der
        // API und bekam zwei Runden lang keine Punkte, bis ein Mitglied es
        // meldete. Wer ohne Einsatz fehlt, ist dagegen belanglos.
        if (entry.stats.minutes > 0) {
          nichtZugeordnet.push(`${entry.name} (API ${entry.apiFootballPlayerId})`);
        }
        continue;
      }

      const teamConceded = concededByTeam.get(entry.teamApiId) ?? 0;
      await supabase.from("player_stats").upsert(
        {
          player_id: playerId,
          gameweek_id: gameweek.id,
          fixture_id: fixtureRow?.id ?? null,
          ...entry.stats,
          // Ab Runde GEGENTORE_EINSATZZEIT_AB zaehlen nur Tore, die fielen,
          // waehrend der Spieler auf dem Platz stand. Fruehere Runden bleiben
          // bei den Team-Gegentoren — so wurden sie gewertet, und ein
          // erneuter Sync soll daran nichts aendern.
          goals_conceded:
            entry.stats.minutes <= 0
              ? 0
              : gameweek.number >= GEGENTORE_EINSATZZEIT_AB && entry.concededOnPitch !== null
                ? entry.concededOnPitch
                : teamConceded,
          rating: entry.rating,
          // Explizit setzen: Der Standardwert `now()` greift nur beim Einfügen.
          // Ohne das blieb der Zeitstempel beim allerersten Import stehen und
          // liess frische Daten alt aussehen.
          synced_at: new Date().toISOString(),
        },
        // Die Partie gehört zum Schlüssel: In einer Double Gameweek hat ein
        // Spieler zwei Zeilen. Ohne fixture_id überschrieb die zweite Partie
        // die erste samt Toren und Minuten.
        { onConflict: "player_id,gameweek_id,fixture_id" }
      );
      touchedPlayerIds.add(playerId);
      statsSynced++;
    }
  }

  for (const playerId of touchedPlayerIds) {
    await recomputePlayerPoints(supabase, playerId, gameweek.id);
  }

  // Automatische Einwechslungen — erst wenn ALLE Partien der Runde beendet
  // sind, sonst würde ein Spieler getauscht, dessen Partie noch aussteht.
  let autoSubs = 0;
  let captainSwaps = 0;
  if (offeneSpiele === 0 && liveSpiele === 0 && beendeteSpiele > 0) {
    const { data: aufstellungen } = await supabase
      .from("gameweek_squads")
      .select("squad_id, player_id, is_starting, is_captain, is_vice_captain, bench_order, auto_subbed, players(position)")
      .eq("gameweek_id", gameweek.id);

    // Minuten der ganzen Runde je Spieler — in einer Double Gameweek über
    // beide Partien summiert. Für die Auto-Einwechslung zählt, ob jemand
    // überhaupt gespielt hat; wer in einer von zwei Partien auflief, ist
    // nicht auszuwechseln.
    const { data: minutenRows } = await supabase
      .from("player_stats")
      .select("player_id, minutes")
      .eq("gameweek_id", gameweek.id);
    const minutenByPlayer = new Map<number, number>();
    for (const m of minutenRows ?? []) {
      minutenByPlayer.set(m.player_id, (minutenByPlayer.get(m.player_id) ?? 0) + (m.minutes ?? 0));
    }

    type AufstellungsZeile = NonNullable<typeof aufstellungen>[number];
    const proKader = new Map<number, AufstellungsZeile[]>();
    for (const r of aufstellungen ?? []) {
      const liste = proKader.get(r.squad_id) ?? [];
      liste.push(r);
      proKader.set(r.squad_id, liste);
    }

    for (const [squadId, zeilen] of proKader) {
      // Schon getauscht — nicht erneut anfassen.
      if (zeilen.some((z) => z.auto_subbed)) continue;

      // Binde weitergeben, BEVOR getauscht wird: Spielt der Captain keine
      // Minute, übernimmt der Vize — sofern er selbst gespielt hat. Danach
      // greift die doppelte Wertung überall von selbst, weil sie an
      // `is_captain` hängt.
      const captain = zeilen.find((z) => z.is_captain);
      const vize = zeilen.find((z) => z.is_vice_captain);
      if (
        captain &&
        vize &&
        (minutenByPlayer.get(captain.player_id) ?? 0) === 0 &&
        (minutenByPlayer.get(vize.player_id) ?? 0) > 0
      ) {
        await supabase
          .from("gameweek_squads")
          .update({ is_captain: false })
          .eq("squad_id", squadId)
          .eq("gameweek_id", gameweek.id)
          .eq("player_id", captain.player_id);
        await supabase
          .from("gameweek_squads")
          .update({ is_captain: true, is_vice_captain: false })
          .eq("squad_id", squadId)
          .eq("gameweek_id", gameweek.id)
          .eq("player_id", vize.player_id);
        captainSwaps++;
      }

      const subs = computeAutoSubs(
        zeilen.map((z) => {
          const pl = Array.isArray(z.players) ? z.players[0] : z.players;
          return {
            playerId: z.player_id,
            position: (pl?.position ?? "MID") as Position,
            isStarting: z.is_starting,
            benchOrder: z.bench_order,
            minutes: minutenByPlayer.get(z.player_id) ?? 0,
          };
        })
      );
      if (subs.length === 0) continue;

      for (const s of subs) {
        await supabase
          .from("gameweek_squads")
          .update({ is_starting: false, auto_subbed: true })
          .eq("squad_id", squadId)
          .eq("gameweek_id", gameweek.id)
          .eq("player_id", s.outPlayerId);
        await supabase
          .from("gameweek_squads")
          .update({ is_starting: true, auto_subbed: true })
          .eq("squad_id", squadId)
          .eq("gameweek_id", gameweek.id)
          .eq("player_id", s.inPlayerId);
      }
      autoSubs += subs.length;
    }
  }

  // Preisbewegung nach Rundenende — das Rating ist erst dann final.
  //
  // Bewertet wird das Paar aus den beiden letzten Runden, in denen der
  // Spieler wirklich gespielt hat (PREIS_MIN_MINUTEN). Runden darunter sind
  // neutral: Sie zählen weder als stark noch als schwach und unterbrechen
  // keine Serie. Vorher zählte jeder Kurzeinsatz voll mit, und ein Spieler
  // verlor an Wert für dreizehn Minuten auf dem Platz.
  //
  // Zusätzlich muss die Ausbeute das Rating stützen: Ein Anstieg braucht
  // Punkte, eine Senkung bleibt aus, wenn der Spieler trotzdem geliefert hat.
  //
  // price_changes hält je Spieler und Runde höchstens einen Eintrag — der
  // Schritt ist dadurch beliebig wiederholbar, ohne doppelt zu buchen.
  let priceRises = 0;
  // Zurückgenommene Buchungen — getrennt gezählt, damit im Sync-Protokoll zu
  // sehen ist, ob eine Runde nachträglich revidiert wurde.
  let priceReverts = 0;
  if (offeneSpiele === 0 && liveSpiele === 0 && beendeteSpiele > 0 && gameweek.number > PREIS_AB_SPIELTAG) {
    // Alle Runden ab PREIS_AB_SPIELTAG bis einschliesslich dieser. Spieltag 1
    // bleibt aussen vor: Er lag vor dem Beitritt der Mitglieder und steckt
    // bereits in den Startpreisen.
    const beruecksichtigt = (alleGws ?? []).filter(
      (g) => g.number >= PREIS_AB_SPIELTAG && g.number <= gameweek.number
    );
    const nummerVonGw = new Map(beruecksichtigt.map((g) => [g.id, g.number]));
    const ids = beruecksichtigt.map((g) => g.id);

    // Seitenweise: player_stats und fantasy_points wachsen über das
    // Zeilenlimit von PostgREST hinaus.
    const holeAlle = async <T,>(
      seite: (von: number, bis: number) => PromiseLike<{ data: T[] | null }>
    ): Promise<T[]> => {
      const alle: T[] = [];
      for (let von = 0; ; von += 1000) {
        const { data } = await seite(von, von + 999);
        if (!data?.length) break;
        alle.push(...data);
        if (data.length < 1000) break;
      }
      return alle;
    };

    const werte = await holeAlle<{
      player_id: number;
      gameweek_id: number;
      minutes: number;
      rating: number | null;
    }>((von, bis) =>
      supabase
        .from("player_stats")
        .select("player_id, gameweek_id, minutes, rating")
        .in("gameweek_id", ids)
        .range(von, bis)
    );
    const punkte = await holeAlle<{ player_id: number; gameweek_id: number; points: number }>(
      (von, bis) =>
        supabase
          .from("fantasy_points")
          .select("player_id, gameweek_id, points")
          .in("gameweek_id", ids)
          .range(von, bis)
    );
    const punkteVon = new Map(punkte.map((p) => [`${p.player_id}:${p.gameweek_id}`, p.points]));

    // Erst je Spieler und RUNDE zusammenfassen — seit der Double Gameweek kann
    // eine Runde zwei Statistikzeilen haben. Eine Runde zählt als ein Eintrag
    // im Bewertungspaar: Minuten summiert, Bewertung gemittelt. Sonst könnte
    // ein einziger Spieltag das ganze Paar füllen und die Form einer Woche
    // allein über den Preis entscheiden.
    const proRunde = new Map<string, { minuten: number; summe: number; anzahl: number }>();
    for (const w of werte) {
      const nummer = nummerVonGw.get(w.gameweek_id);
      if (nummer === undefined) continue;
      const schluessel = `${w.player_id}:${w.gameweek_id}`;
      const e = proRunde.get(schluessel) ?? { minuten: 0, summe: 0, anzahl: 0 };
      e.minuten += w.minutes ?? 0;
      if (w.rating !== null) {
        e.summe += Number(w.rating);
        e.anzahl += 1;
      }
      proRunde.set(schluessel, e);
    }

    // Je Spieler die Runden mit echtem Einsatz, nach Spieltagsnummer sortiert.
    const runden = new Map<number, { nummer: number; rating: number; punkte: number }[]>();
    for (const [schluessel, e] of proRunde) {
      if (e.anzahl === 0 || e.minuten < PREIS_MIN_MINUTEN) continue;
      const [playerId, gameweekId] = schluessel.split(":").map(Number);
      const nummer = nummerVonGw.get(gameweekId);
      if (nummer === undefined) continue;
      const liste = runden.get(playerId) ?? [];
      liste.push({
        nummer,
        rating: e.summe / e.anzahl,
        // fantasy_points hält bereits die Rundensumme über beide Partien.
        punkte: punkteVon.get(schluessel) ?? 0,
      });
      runden.set(playerId, liste);
    }

    const bewegungen: { playerId: number; delta: number }[] = [];
    for (const [playerId, liste] of runden) {
      liste.sort((a, b) => a.nummer - b.nummer);
      const paar = liste.slice(-2);
      // Nur wenn die aktuelle Runde die jüngere Hälfte des Paars ist —
      // sonst hätte ein Spieler ohne Einsatz weiter Bewegung bekommen.
      if (paar.length < 2 || paar[1].nummer !== gameweek.number) continue;
      const [a, b] = paar;
      const summe = a.punkte + b.punkte;
      if (
        a.rating >= PREIS_RATING_SCHWELLE &&
        b.rating >= PREIS_RATING_SCHWELLE &&
        summe >= PREIS_PUNKTE_FUER_ANSTIEG
      ) {
        bewegungen.push({ playerId, delta: PREIS_ANSTIEG });
      } else if (
        a.rating < PREIS_SENKUNG_SCHWELLE &&
        b.rating < PREIS_SENKUNG_SCHWELLE &&
        summe < PREIS_PUNKTE_GEGEN_SENKUNG
      ) {
        bewegungen.push({ playerId, delta: -PREIS_SENKUNG });
      }
    }

    // ---------- Abgleich statt einmaliger Buchung ----------
    //
    // Die Preisbewegung wurde bisher gebucht, sobald die letzte Partie
    // abgepfiffen war, und danach nie wieder angefasst. API-Football
    // revidiert Bewertungen aber noch Stunden nach Schlusspfiff: Am 07.09.
    // sind um 12:12 neun Ratings aus Runde 7 nach oben korrigiert worden,
    // und neun Preisänderungen standen damit ohne Grundlage da — Racioppi
    // war mit Rating 6.3 gesenkt worden, das später auf 8.0 stieg.
    //
    // Deshalb wird bei jedem Lauf der ganze Spieltag gegengeprüft: Was die
    // Regel nach heutigen Daten ergibt, wird gebucht; was gebucht ist, die
    // Regel aber nicht mehr hergibt, wird zurückgenommen. Weil der Block
    // nur für den zuletzt gesperrten Spieltag läuft, endet die Nachprüfung
    // von selbst, sobald die nächste Runde sperrt.
    const sollDelta = new Map(bewegungen.map((b) => [b.playerId, b.delta]));
    const { data: gebucht } = await supabase
      .from("price_changes")
      .select("player_id, delta")
      .eq("gameweek_id", gameweek.id);

    const preisVon = async (playerId: number) => {
      const { data } = await supabase.from("players").select("price").eq("id", playerId).single();
      return data ? Number(data.price) : null;
    };

    // Zurücknehmen, was nicht mehr passt. Verglichen wird die Richtung, nicht
    // der Betrag: Am Preisminimum wird eine Senkung gekappt gebucht (−0.2
    // statt −0.3), und das ist weiterhin dieselbe Bewegung.
    for (const g of gebucht ?? []) {
      const soll = sollDelta.get(g.player_id);
      if (soll !== undefined && Math.sign(soll) === Math.sign(Number(g.delta))) continue;
      const alt = await preisVon(g.player_id);
      if (alt === null) continue;
      const { error: deleteError } = await supabase
        .from("price_changes")
        .delete()
        .eq("player_id", g.player_id)
        .eq("gameweek_id", gameweek.id);
      if (deleteError) continue;
      await supabase
        .from("players")
        .update({ price: Math.round((alt - Number(g.delta)) * 10) / 10 })
        .eq("id", g.player_id);
      priceReverts++;
    }

    // Je Spieler und Runde genau eine Preisbewegung; das Vorzeichen von
    // delta unterscheidet Anstieg und Senkung.
    const bereitsGebucht = new Set(
      (gebucht ?? [])
        .filter((g) => {
          const soll = sollDelta.get(g.player_id);
          return soll !== undefined && Math.sign(soll) === Math.sign(Number(g.delta));
        })
        .map((g) => g.player_id)
    );
    for (const b of bewegungen) {
      if (bereitsGebucht.has(b.playerId)) continue;
      const alt = await preisVon(b.playerId);
      if (alt === null) continue;
      const neu = Math.max(PREIS_MINIMUM, Math.round((alt + b.delta) * 10) / 10);
      if (neu === alt) continue; // schon am Minimum — keine Bewegung buchen
      // Insert schlägt fehl, wenn für diese Runde schon gebucht wurde
      // (unique) oder die Migration noch fehlt — beides: überspringen.
      const { error: insertError } = await supabase
        .from("price_changes")
        .insert({ player_id: b.playerId, gameweek_id: gameweek.id, delta: neu - alt });
      if (insertError) continue;
      await supabase.from("players").update({ price: neu }).eq("id", b.playerId);
      priceRises++;
    }
  }

  // Deadlines pflegen: immer 1 Stunde vor dem ersten Anpfiff der Runde.
  // Für die nächste offene Runde kommen die Anspielzeiten frisch von der API —
  // Spielverschiebungen korrigieren die Deadline damit von selbst. Spätere
  // Runden rechnen mit den bereits importierten Zeiten und werden präzisiert,
  // sobald sie an der Reihe sind.
  let deadlinesAdjusted = 0;
  const { data: naechsteOffene } = await supabase
    .from("gameweeks")
    .select("id, number")
    .eq("season", settings.season)
    .eq("is_locked", false)
    .order("number", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (naechsteOffene) {
    const kommende = await getFixturesByRound(
      leagueId,
      settings.season,
      `Regular Season - ${naechsteOffene.number}`
    );
    for (const fixture of kommende) {
      // Von Hand terminierte Partien nicht in ihre alte Runde zurückziehen.
      if (manuelleRunde.has(fixture.fixture.id)) continue;
      await supabase.from("fixtures").upsert(
        {
          api_football_fixture_id: fixture.fixture.id,
          gameweek_id: naechsteOffene.id,
          home_club_id: clubIdByApiId.get(fixture.teams.home.id) ?? null,
          away_club_id: clubIdByApiId.get(fixture.teams.away.id) ?? null,
          kickoff: fixture.fixture.date,
          status: fixture.fixture.status.short,
          home_goals: fixture.goals.home,
          away_goals: fixture.goals.away,
          manual_schedule: false,
        },
        { onConflict: "api_football_fixture_id" }
      );
    }
  }
  const { data: offeneRunden } = await supabase
    .from("gameweeks")
    .select("id, deadline")
    .eq("season", settings.season)
    .eq("is_locked", false);
  for (const runde of offeneRunden ?? []) {
    const { data: ersterAnpfiff } = await supabase
      .from("fixtures")
      .select("kickoff")
      .eq("gameweek_id", runde.id)
      .order("kickoff", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (!ersterAnpfiff?.kickoff) continue;
    const soll = new Date(new Date(ersterAnpfiff.kickoff).getTime() - 3600_000).toISOString();
    if (new Date(runde.deadline).toISOString() !== soll) {
      await supabase.from("gameweeks").update({ deadline: soll }).eq("id", runde.id);
      deadlinesAdjusted++;
    }
  }

  // Beendete Partien, für die der Datenlieferant keine Spielerstatistik
  // hergibt. Das kommt vor: Bei Zürich–YB am 01.09. fehlte die Aufstellung,
  // und ohne sie baut API-Football keine Spielerwerte — die Partie stand
  // stundenlang auf null, ohne dass es jemandem aufgefallen wäre. Der Sync
  // holt die Daten zwar von selbst nach, sobald sie erscheinen; sichtbar war
  // die Lücke bis jetzt aber nur, wenn man von Hand nachsah.
  const ohneDaten: string[] = [];
  {
    const { data: beendete } = await supabase
      .from("fixtures")
      .select("id, home:clubs!fixtures_home_club_id_fkey(short_name), away:clubs!fixtures_away_club_id_fkey(short_name)")
      .eq("gameweek_id", gameweek.id)
      .in("status", [...FINISHED_STATUSES]);
    for (const f of beendete ?? []) {
      const { count } = await supabase
        .from("player_stats")
        .select("*", { count: "exact", head: true })
        .eq("fixture_id", f.id);
      if (count) continue;
      const heim = Array.isArray(f.home) ? f.home[0] : f.home;
      const aus = Array.isArray(f.away) ? f.away[0] : f.away;
      ohneDaten.push(`${heim?.short_name ?? "?"}–${aus?.short_name ?? "?"}`);
    }
  }

  // Heartbeat für die Admin-Statusanzeige — nur nach einem vollständigen
  // Lauf, damit ein stehengebliebener Zeitstempel echte Ausfälle verrät.
  // Tolerant gegenüber fehlender Spalte (Migration 0011 noch nicht gelaufen).
  await supabase
    .from("league_settings")
    .update({
      last_sync_at: new Date().toISOString(),
      last_sync_note:
        `GW ${gameweek.number}: ${statsSynced} Statistiken, ${liveSpiele} live, ${beendeteSpiele} beendet` +
        (ohneDaten.length ? ` — ohne Spielerdaten: ${ohneDaten.join(", ")}` : "") +
        (nichtZugeordnet.length
          ? ` — nicht zugeordnet: ${[...new Set(nichtZugeordnet)].join(", ")}`
          : "") +
        (eingefroren.length ? ` — eingefroren: ${eingefroren.length}` : "") +
        (doppelteKennung.length ? ` — DOPPELTE KENNUNG, von Hand erfassen: ${doppelteKennung.join("; ")}` : ""),
    })
    .eq("id", 1)
    .then(({ error }) => {
      if (error) console.warn("Heartbeat nicht geschrieben:", error.message);
    });

  return NextResponse.json({
    gameweek: gameweek.number,
    lockedByDeadline: (newlyLocked ?? []).map((g) => g.number),
    squadsRolledOver,
    fixturesSynced,
    spiele: { live: liveSpiele, beendet: beendeteSpiele, offen: offeneSpiele },
    statsSynced,
    playersRecomputed: touchedPlayerIds.size,
    autoSubs,
    ohneSpielerdaten: ohneDaten,
    nichtZugeordnet: [...new Set(nichtZugeordnet)],
    eingefroren,
    doppelteKennung,
    captainSwaps,
    priceRises,
    priceReverts,
    deadlinesAdjusted,
  });
}
