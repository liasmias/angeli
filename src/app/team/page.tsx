import { createClient } from "@/lib/supabase/server";
import { getTransferBudget } from "@/lib/transfers";
import { alleZeilen } from "@/lib/supabase/paginate";
import { getGameweekPoints, getRank, getRankAt } from "@/lib/gameweek-summary";
import { shortenPlayerName } from "@/lib/player-name";
import { getDisplayNames } from "@/lib/player-display";
import GameweekNav from "./GameweekNav";
import PastGameweek, { type PastPlayer } from "./PastGameweek";
import AbbruchNotiz from "./AbbruchNotiz";
import TeamBuilder, { type PlayerOption, type SquadPick } from "./TeamBuilder";
import { getLang } from "@/lib/lang";
import { getDictionary } from "@/lib/i18n";
import Umfrage from "./Umfrage";
import { hatAbgestimmt } from "@/lib/umfrage";
import { loadPlayerDetails } from "@/lib/player-detail";
import { getOwnershipPercent } from "@/lib/ownership";

export default async function TeamPage({
  searchParams,
}: {
  searchParams: Promise<{ gw?: string }>;
}) {
  // Anzeigenamen früh anstossen — läuft parallel zu den übrigen Abfragen.
  const namenLaden = getDisplayNames();
  const { gw } = await searchParams;
  const supabase = await createClient();
  const lang = await getLang();
  const t = getDictionary(lang);
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    // proxy.ts already guards this route; this is just a defensive fallback.
    return <main className="p-6">Bitte einloggen.</main>;
  }

  // Alles, was nur vom Nutzer abhängt, in einer Welle — auch der Rang.
  const [{ data: settings }, { data: squad }, { data: profile }, { data: allGameweeks }, rangInfo] =
    await Promise.all([
      supabase.from("league_settings").select("*").eq("id", 1).single(),
      supabase.from("squads").select("id, free_transfers_remaining, realised_gains").eq("user_id", user.id).single(),
      supabase.from("profiles").select("username").eq("id", user.id).single(),
      supabase.from("gameweeks").select("id, number, deadline, is_locked").order("number"),
      getRank(supabase, user.id),
    ]);

  if (!settings || !squad) {
    return <main className="p-6">Konnte Team-Daten nicht laden. Ist das Schema aufgesetzt?</main>;
  }

  const gameweeks = allGameweeks ?? [];
  const jetzt = Date.now();
  const istOffen = (g: (typeof gameweeks)[number]) =>
    !g.is_locked && new Date(g.deadline).getTime() > jetzt;

  const offenerSpieltag = gameweeks.find(istOffen) ?? null;

  // Läuft gerade eine Runde? Deadline vorbei, aber noch nicht alle Partien
  // beendet — dann ist DAS die Ansicht, die alle sehen wollen (Live-Punkte),
  // nicht die Planung der Folgerunde.
  const BEENDET = new Set(["FT", "AET", "PEN"]);
  const letzteVergangene = [...gameweeks]
    .reverse()
    .find((g) => new Date(g.deadline).getTime() <= jetzt);
  // Läuft parallel zur Aufstellungs-Historie — beide hängen nur von der
  // ersten Abfragewelle ab.
  const [{ data: fx }, { data: snapshotGws }] = await Promise.all([
    letzteVergangene
      ? supabase.from("fixtures").select("status").eq("gameweek_id", letzteVergangene.id)
      : Promise.resolve({ data: null }),
    supabase.from("gameweek_squads").select("gameweek_id").eq("squad_id", squad.id),
  ]);
  let laufenderSpieltag: (typeof gameweeks)[number] | null = null;
  if (letzteVergangene && (fx ?? []).length > 0 && (fx ?? []).some((f) => !BEENDET.has(f.status ?? ""))) {
    laufenderSpieltag = letzteVergangene;
  }

  // Angezeigt wird: der per ?gw= gewählte Spieltag, sonst die laufende Runde,
  // sonst der offene.
  const gewuenschteNummer = gw ? Number(gw) : null;
  const angezeigt =
    (gewuenschteNummer !== null
      ? gameweeks.find((g) => g.number === gewuenschteNummer)
      : undefined) ??
    laufenderSpieltag ??
    offenerSpieltag ??
    // Kein offener Spieltag mehr (Saisonende): den letzten zeigen.
    gameweeks[gameweeks.length - 1] ??
    null;

  if (!angezeigt) {
    return (
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6">
        <h1 className="mb-4 text-2xl font-bold tracking-tight text-brand-deep">{t.team.title}</h1>
        <p className="rounded-lg bg-status-warnung-flaeche px-4 py-2 text-sm font-semibold text-status-warnung">
          Noch keine Spieltage angelegt — ein Admin muss sie zuerst erfassen.
        </p>
      </main>
    );
  }

  const bearbeitbar = istOffen(angezeigt);

  // Nur Spieltage anbieten, die auch etwas zu zeigen haben: vergangene mit
  // gespeicherter Aufstellung, plus der aktuell offene.
  const mitAufstellung = new Set((snapshotGws ?? []).map((r) => r.gameweek_id));
  const navigierbar = gameweeks.filter(
    (g) =>
      mitAufstellung.has(g.id) ||
      (offenerSpieltag && g.id === offenerSpieltag.id) ||
      (laufenderSpieltag && g.id === laufenderSpieltag.id)
  );
  const idx = navigierbar.findIndex((g) => g.id === angezeigt.id);
  const prevGameweek = idx > 0 ? navigierbar[idx - 1].number : null;
  const nextGameweek = idx >= 0 && idx < navigierbar.length - 1 ? navigierbar[idx + 1].number : null;

  // Die Spieltagspunkte laufen in der Abfragewelle des jeweiligen Zweigs mit.
  const punkteAbfrage = getGameweekPoints(supabase, squad.id, angezeigt.id);

  // Rangliste zum ANGEZEIGTEN Spieltag. Beim Zurückblättern zählt der Stand
  // von damals — sonst stünde der heutige Rang über einer alten Aufstellung.
  // Für die offene und die laufende Runde ist das ohnehin der aktuelle Stand,
  // dafür genügt die bereits geladene Rangliste.
  const zeigtAktuellen =
    (offenerSpieltag !== null && angezeigt.id === offenerSpieltag.id) ||
    (laufenderSpieltag !== null && angezeigt.id === laufenderSpieltag.id);
  const rang = zeigtAktuellen
    ? rangInfo
    : await getRankAt(supabase, user.id, angezeigt.number);

  // Umfrage nur, solange noch nicht abgestimmt. Fehlt die Tabelle
  // (Migration 0029 noch nicht eingespielt), bleibt sie unsichtbar.
  const umfrage = (await hatAbgestimmt(user.id)) === false ? <Umfrage lang={lang} /> : null;

  const nav = (punkte: number | null) => (
    <GameweekNav
      lang={lang}
      username={profile?.username ?? t.team.title}
      gameweekNumber={angezeigt.number}
      isPast={!bearbeitbar}
      isLive={laufenderSpieltag?.id === angezeigt.id}
      deadline={angezeigt.deadline}
      points={punkte}
      totalPoints={rang.totalPoints}
      rank={rang.rank}
      participants={rang.participants}
      prevGameweek={prevGameweek}
      nextGameweek={nextGameweek}
    />
  );

  // ---------- Vergangener Spieltag: nur ansehen ----------
  if (!bearbeitbar) {
    const [punkte, { data: snapshot }, { data: chips }] = await Promise.all([
      punkteAbfrage,
      supabase
        .from("gameweek_squads")
        .select(
          "player_id, is_starting, is_captain, is_vice_captain, points_earned, bench_order, auto_subbed, players(first_name, last_name, position, clubs(short_name, name))"
        )
        .eq("squad_id", squad.id)
        .eq("gameweek_id", angezeigt.id),
      supabase
        .from("chip_usages")
        .select("chip")
        .eq("squad_id", squad.id)
        .eq("gameweek_id", angezeigt.id),
    ]);

    const details = await loadPlayerDetails(
      supabase,
      angezeigt.id,
      (snapshot ?? []).map((r) => r.player_id)
    );

    const namen = await namenLaden;
    const pastPlayers: PastPlayer[] = (snapshot ?? []).map((r) => {
      const p = Array.isArray(r.players) ? r.players[0] : r.players;
      const club = p ? (Array.isArray(p.clubs) ? p.clubs[0] : p.clubs) : null;
      return {
        playerId: r.player_id,
        name: namen.get(r.player_id) ?? (p ? shortenPlayerName(p.first_name, p.last_name) : "?"),
        club: club?.short_name ?? club?.name ?? "—",
        position: p?.position ?? "MID",
        isStarting: r.is_starting,
        isCaptain: r.is_captain,
        isViceCaptain: r.is_vice_captain,
        pointsEarned: r.points_earned,
        benchOrder: r.bench_order,
        autoSubbed: r.auto_subbed,
        detail: details[r.player_id],
      };
    });

    return (
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6">
        <h1 className="mb-4 text-2xl font-bold tracking-tight text-brand-deep">{t.team.title}</h1>
        <AbbruchNotiz supabase={supabase} lang={lang} />
        {nav(punkte)}
        {pastPlayers.length === 0 ? (
          <p className="rounded-lg bg-brand-deep/5 px-4 py-6 text-center text-sm text-brand-deep/70">
            {t.team.noLineup(angezeigt.number)}
          </p>
        ) : (
          <PastGameweek
            lang={lang}
            gameweekNumber={angezeigt.number}
            players={pastPlayers}
            benchBoost={(chips ?? []).some((c) => c.chip === "bench_boost")}
            wildcard={(chips ?? []).some((c) => c.chip === "wildcard")}
          />
        )}
      </main>
    );
  }

  // ---------- Offener Spieltag: bearbeiten ----------
  // Budget hängt nur von bereits geladenen Daten ab — läuft mit in der Welle.
  const [punkte, budget, ownership, { data: players }, { data: pointRows }, { data: statRows }, { data: squadPlayers }, { data: chipRows }, { data: gwFixtures }] =
    await Promise.all([
      punkteAbfrage,
      getTransferBudget(supabase, squad.id, angezeigt, settings),
      getOwnershipPercent(),
      supabase
        .from("players")
        .select("id, first_name, last_name, position, price, is_active, flag, flag_note, manual_stats, club_id, clubs(name, short_name)")
        .eq("is_active", true)
        .order("position")
        .order("price", { ascending: false }),
      // Beide Tabellen wachsen ueber das Zeilenlimit von PostgREST hinaus —
      // deshalb seitenweise, sonst fielen Saisonwerte stumm auf null.
      alleZeilen<{ player_id: number; gameweek_id: number; points: number }>((von, bis) =>
        supabase.from("fantasy_points").select("player_id, gameweek_id, points").range(von, bis)
      ).then((data) => ({ data })),
      alleZeilen<{
        player_id: number; goals: number | null; assists: number | null;
        minutes: number | null; goals_conceded: number | null;
        yellow_cards: number | null; red_cards: number | null;
      }>((von, bis) =>
        supabase
          .from("player_stats")
          .select("player_id, goals, assists, minutes, goals_conceded, yellow_cards, red_cards")
          .range(von, bis)
      ).then((data) => ({ data })),
      supabase
        .from("squad_players")
        .select("player_id, is_starting, is_captain, is_vice_captain, purchase_price, bench_order")
        .eq("squad_id", squad.id)
        // Nach Bankplatz sortieren — der Baukasten leitet die Einwechsel-
        // Reihenfolge aus der Array-Position ab. Ohne diese Sortierung
        // liefert Postgres die Zeilen in beliebiger Reihenfolge, und die
        // gespeicherte Reihenfolge ginge beim nächsten Speichern verloren.
        .order("bench_order"),
      supabase.from("chip_usages").select("chip, gameweek_id, gameweeks(number)").eq("squad_id", squad.id),
      supabase
        .from("fixtures")
        .select(
          "kickoff, home_club_id, away_club_id, home:clubs!fixtures_home_club_id_fkey(short_name), away:clubs!fixtures_away_club_id_fkey(short_name)"
        )
        .eq("gameweek_id", angezeigt.id)
        .order("kickoff"),
    ]);

  const totalPointsByPlayer = new Map<number, number>();
  for (const row of pointRows ?? []) {
    totalPointsByPlayer.set(row.player_id, (totalPointsByPlayer.get(row.player_id) ?? 0) + row.points);
  }

  // Form: Punkte der letzten fünf abgeschlossenen Runden je Spieler.
  const FORM_RUNDEN = 5;
  const formRunden = gameweeks.filter((g) => g.number < angezeigt.number).slice(-FORM_RUNDEN);
  const formRundeIds = new Set(formRunden.map((g) => g.id));
  const formByPlayer = new Map<number, Map<number, number>>();
  for (const row of pointRows ?? []) {
    if (!formRundeIds.has(row.gameweek_id)) continue;
    const runden = formByPlayer.get(row.player_id) ?? new Map<number, number>();
    runden.set(row.gameweek_id, (runden.get(row.gameweek_id) ?? 0) + row.points);
    formByPlayer.set(row.player_id, runden);
  }

  // Rang innerhalb der Position, nach Saisonpunkten.
  const punkteJePosition = new Map<string, number[]>();
  for (const p of players ?? []) {
    const liste = punkteJePosition.get(p.position) ?? [];
    liste.push(totalPointsByPlayer.get(p.id) ?? 0);
    punkteJePosition.set(p.position, liste);
  }
  for (const liste of punkteJePosition.values()) liste.sort((a, b) => b - a);

  // Saisonsummen für die Sortierung im Spielermarkt.
  const toreByPlayer = new Map<number, number>();
  const assistsByPlayer = new Map<number, number>();
  const zuNullByPlayer = new Map<number, number>();
  const minutenByPlayer = new Map<number, number>();
  const einsaetzeByPlayer = new Map<number, number>();
  const gelbByPlayer = new Map<number, number>();
  const rotByPlayer = new Map<number, number>();
  for (const row of statRows ?? []) {
    toreByPlayer.set(row.player_id, (toreByPlayer.get(row.player_id) ?? 0) + (row.goals ?? 0));
    assistsByPlayer.set(row.player_id, (assistsByPlayer.get(row.player_id) ?? 0) + (row.assists ?? 0));
    minutenByPlayer.set(row.player_id, (minutenByPlayer.get(row.player_id) ?? 0) + (row.minutes ?? 0));
    // Einsatz = mindestens eine Minute auf dem Platz.
    if ((row.minutes ?? 0) > 0) {
      einsaetzeByPlayer.set(row.player_id, (einsaetzeByPlayer.get(row.player_id) ?? 0) + 1);
    }
    gelbByPlayer.set(row.player_id, (gelbByPlayer.get(row.player_id) ?? 0) + (row.yellow_cards ?? 0));
    rotByPlayer.set(row.player_id, (rotByPlayer.get(row.player_id) ?? 0) + (row.red_cards ?? 0));
    // Zu-null wie im Regelwerk: ab 60 Minuten ohne Gegentor.
    if ((row.minutes ?? 0) >= 60 && (row.goals_conceded ?? 0) === 0) {
      zuNullByPlayer.set(row.player_id, (zuNullByPlayer.get(row.player_id) ?? 0) + 1);
    }
  }

  // Partien des angezeigten Spieltags je Verein — (H)eim oder (A)uswärts.
  //
  // Bewusst eine Liste statt eines einzelnen Werts: In einer Double
  // Gameweek hat ein Verein zwei Partien, und die zweite überschrieb bisher
  // die erste. Spieltag 8 ist die erste solche Runde — dort spielen Thun,
  // Servette, Lugano, St. Gallen, GC und Sion zweimal, weil die am 23.08.
  // verschobenen Partien am 15./16.09. nachgeholt werden.
  const partienByClub = new Map<number, string[]>();
  const merke = (clubId: number | null, eintrag: string) => {
    if (!clubId) return;
    partienByClub.set(clubId, [...(partienByClub.get(clubId) ?? []), eintrag]);
  };
  for (const f of gwFixtures ?? []) {
    const home = Array.isArray(f.home) ? f.home[0] : f.home;
    const away = Array.isArray(f.away) ? f.away[0] : f.away;
    if (away?.short_name) merke(f.home_club_id, `${away.short_name} (H)`);
    if (home?.short_name) merke(f.away_club_id, `${home.short_name} (A)`);
  }

  // ---------- Terminvorschau fuer die Spielerkarte ----------
  //
  // Beim Transfer zaehlt nicht nur, wie ein Spieler bisher gepunktet hat,
  // sondern gegen wen er als Naechstes antritt. Fuenf Runden sind genug, um
  // eine Serie zu erkennen, und kurz genug, dass Verschiebungen sie nicht
  // laufend entwerten.
  const VORSCHAU_RUNDEN = 5;
  const { data: vorschauGws } = await supabase
    .from("gameweeks")
    .select("id, number")
    .eq("season", settings.season)
    .gte("number", angezeigt.number)
    .order("number")
    .limit(VORSCHAU_RUNDEN);
  const vorschauNummer = new Map((vorschauGws ?? []).map((g) => [g.id, g.number]));
  const { data: vorschauFixtures } = await supabase
    .from("fixtures")
    .select(
      "gameweek_id, home_club_id, away_club_id, home:clubs!fixtures_home_club_id_fkey(short_name), away:clubs!fixtures_away_club_id_fkey(short_name)"
    )
    .in("gameweek_id", [...vorschauNummer.keys()])
    .order("kickoff");

  const vorschauByClub = new Map<number, { gw: number; opponent: string; home: boolean }[]>();
  const merkeVorschau = (
    clubId: number | null,
    eintrag: { gw: number; opponent: string; home: boolean }
  ) => {
    if (!clubId) return;
    vorschauByClub.set(clubId, [...(vorschauByClub.get(clubId) ?? []), eintrag]);
  };
  for (const f of vorschauFixtures ?? []) {
    // gameweek_id ist nullable — verschobene Partien haengen bewusst an
    // keiner Runde, bis ein neuer Termin feststeht.
    const nummer = f.gameweek_id === null ? undefined : vorschauNummer.get(f.gameweek_id);
    if (nummer === undefined) continue;
    const home = Array.isArray(f.home) ? f.home[0] : f.home;
    const away = Array.isArray(f.away) ? f.away[0] : f.away;
    if (away?.short_name) merkeVorschau(f.home_club_id, { gw: nummer, opponent: away.short_name, home: true });
    if (home?.short_name) merkeVorschau(f.away_club_id, { gw: nummer, opponent: home.short_name, home: false });
  }
  // Nach Runde sortieren: Die Reihenfolge kam bisher von der Anstosszeit, und
  // eine spaet angesetzte Partie waere sonst vor einer frueheren Runde gelandet.
  for (const liste of vorschauByClub.values()) liste.sort((a, b) => a.gw - b.gw);

  const chipState = (["wildcard", "bench_boost"] as const).map((chip) => {
    const row = (chipRows ?? []).find((c) => c.chip === chip);
    const gwRow = row ? (Array.isArray(row.gameweeks) ? row.gameweeks[0] : row.gameweeks) : null;
    return {
      chip,
      activeNow: !!row && row.gameweek_id === angezeigt.id,
      usedInGameweek: row && row.gameweek_id !== angezeigt.id ? (gwRow?.number ?? null) : null,
    };
  });

  const namen = await namenLaden;
  const playerOptions: PlayerOption[] = (players ?? []).map((p) => {
    const club = Array.isArray(p.clubs) ? p.clubs[0] : p.clubs;
    const partien = p.club_id ? (partienByClub.get(p.club_id) ?? []) : [];
    return {
      id: p.id,
      name: namen.get(p.id) ?? shortenPlayerName(p.first_name, p.last_name),
      position: p.position,
      price: Number(p.price),
      club: club?.short_name ?? club?.name ?? "—",
      points: totalPointsByPlayer.get(p.id) ?? 0,
      goals: toreByPlayer.get(p.id) ?? 0,
      assists: assistsByPlayer.get(p.id) ?? 0,
      owned: ownership.get(p.id) ?? 0,
      flag: p.flag,
      flagNote: p.flag_note,
      manualStats: p.manual_stats,
      cleanSheets:
        p.position === "GK" || p.position === "DEF" ? (zuNullByPlayer.get(p.id) ?? 0) : null,
      // Bei zwei Partien beide vollständig, durch einen Punkt getrennt. Die
      // Trikotkarte setzt die Schrift dafür kleiner: "SIO (A)·LUG (H)" misst
      // bei 8 px 55 px, die schmalste Karte bietet 59 px.
      nextOpponent: partien.length === 0 ? null : partien.join("·"),
      nextFixtures: partien,
      upcoming: p.club_id ? (vorschauByClub.get(p.club_id) ?? []) : [],
      minutes: minutenByPlayer.get(p.id) ?? 0,
      appearances: einsaetzeByPlayer.get(p.id) ?? 0,
      yellowCards: gelbByPlayer.get(p.id) ?? 0,
      redCards: rotByPlayer.get(p.id) ?? 0,
      form: formRunden.map((g) => ({
        gw: g.number,
        points: formByPlayer.get(p.id)?.get(g.id) ?? null,
      })),
      positionRank:
        (punkteJePosition.get(p.position) ?? []).indexOf(totalPointsByPlayer.get(p.id) ?? 0) + 1,
      positionCount: punkteJePosition.get(p.position)?.length ?? 0,
    };
  });

  const initialSquad: SquadPick[] = (squadPlayers ?? []).map((sp) => ({
    playerId: sp.player_id,
    isStarting: sp.is_starting,
    isCaptain: sp.is_captain,
    isViceCaptain: sp.is_vice_captain,
    purchasePrice: Number(sp.purchase_price),
  }));

  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6">
      <h1 className="mb-4 text-2xl font-bold tracking-tight text-brand-deep">{t.team.title}</h1>
      <AbbruchNotiz supabase={supabase} lang={lang} />
      {umfrage}
      {nav(punkte)}
      <TeamBuilder
        lang={lang}
        players={playerOptions}
        initialSquad={initialSquad}
        realisedGains={Number(squad.realised_gains ?? 0)}
        settings={{
          budgetCap: Number(settings.budget_cap),
          squadSize: settings.squad_size,
          startingSize: settings.starting_size,
          gkSlots: settings.gk_slots,
          defSlots: settings.def_slots,
          midSlots: settings.mid_slots,
          fwdSlots: settings.fwd_slots,
        }}
        gameweekOpen
        gameweekNumber={angezeigt.number}
        deadline={angezeigt.deadline}
        freeTransfers={budget.freeAvailable}
        transfersUsed={budget.usedThisGameweek}
        unlimitedTransfers={budget.unlimited}
        extraTransferCost={settings.extra_transfer_cost}
        chips={chipState}
        entwurfSchluessel={`angeli-kader-entwurf-${squad.id}-${angezeigt.id}`}
      />
    </main>
  );
}
