"use client";

import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { Position } from "@/lib/database.types";
import { getDictionary, type Lang } from "@/lib/i18n";
import { Auswahl, Suchfeld } from "@/components/feld";

export interface StatsRow {
  id: number;
  name: string;
  position: Position;
  price: number;
  club: string;
  totalPoints: number;
  latestPoints: number | null;
  goals: number;
  assists: number;
  /** Summe der Bonuspunkte (Top 3 je Partie) über die Saison. */
  bonus: number;
  /** In wie viel Prozent der gespeicherten Teams der Spieler steckt. */
  owned: number;
  /** Zu-null-Spiele; null bei MID/FWD (Wertung gilt dort nicht). */
  cleanSheets: number | null;
  /** Schnitt der API-Bewertung; null, wenn nie bewertet. */
  rating: number | null;
  /** Einsatzminuten der Saison. */
  minutes: number;
  /** Schnitt der Fantasy-Punkte über die letzten vier Spieltage. */
  form: number | null;
  /** Saisonpunkte je Mio. Marktwert. */
  valuePerMillion: number | null;
  /** Preisbewegung seit Saisonstart, in Mio. */
  priceDelta: number;
}

const POSITIONS: Position[] = ["GK", "DEF", "MID", "FWD"];

type SortKey =
  | "totalPoints"
  | "latestPoints"
  | "price"
  | "name"
  | "rating"
  | "goals"
  | "assists"
  | "cleanSheets"
  | "bonus"
  | "owned"
  | "form"
  | "minutes"
  | "valuePerMillion";

/**
 * Preisgrenzen für den Budgetfilter.
 *
 * FPL filtert die Liste nach Höchstpreis, weil die eigentliche Frage beim
 * Transfer selten "wer ist der Beste" lautet, sondern "wer ist der Beste, den
 * ich mir noch leisten kann".
 */
const PREIS_GRENZEN = [4.5, 5, 5.5, 6, 6.5, 7, 8, 9, 10, 12];

/**
 * Auf dem Handy die Spalte, nach der gerade sortiert wird.
 *
 * Dort sind nur Name, GW und Gesamtpunkte sichtbar. Wer nach Toren sortierte,
 * sah rechts weiterhin Punkte — die Tore selbst steckten irgendwo in der
 * Kleingedruckt-Zeile, die Sortierung wirkte willkürlich. Jetzt ersetzt die
 * sortierte Grösse auf dem Handy die GW-Spalte, wie es FPL macht.
 */
const OHNE_EIGENE_SPALTE: SortKey[] = ["totalPoints", "latestPoints", "name"];

function sortWert(r: StatsRow, key: SortKey): string {
  switch (key) {
    case "price": return r.price.toFixed(1);
    case "form": return r.form === null ? "—" : r.form.toFixed(1);
    case "valuePerMillion": return r.valuePerMillion === null ? "—" : r.valuePerMillion.toFixed(1);
    case "minutes": return String(r.minutes);
    case "rating": return r.rating === null ? "—" : r.rating.toFixed(1);
    case "goals": return String(r.goals);
    case "assists": return String(r.assists);
    case "cleanSheets": return r.cleanSheets === null ? "—" : String(r.cleanSheets);
    case "bonus": return String(r.bonus);
    case "owned": return `${r.owned}%`;
    default: return "";
  }
}

function sortLabel(key: SortKey, t: ReturnType<typeof getDictionary>["stats"]): string {
  const labels: Partial<Record<SortKey, string>> = {
    price: t.price, form: t.form, valuePerMillion: t.value, minutes: t.minutes,
    rating: t.rating, goals: t.goals, assists: t.assists, cleanSheets: t.cleanSheets,
    bonus: t.bonus, owned: t.owned,
  };
  return labels[key] ?? "";
}

/** Zeilen je Nachladeschritt. */
const SCHRITT = 50;

/** Spalten der Handy-Tabelle, in dieser Reihenfolge — die wichtigsten zuerst. */
const MOBIL_SPALTEN: SortKey[] = [
  "totalPoints", "latestPoints", "price", "form", "valuePerMillion", "minutes",
  "rating", "goals", "assists", "cleanSheets", "bonus", "owned",
];

function mobilKopf(key: SortKey, t: ReturnType<typeof getDictionary>["stats"]): string {
  const kopf: Partial<Record<SortKey, string>> = {
    totalPoints: t.points, price: t.price, form: t.form, valuePerMillion: t.value,
    minutes: t.minutes, rating: t.rating, goals: t.goals, assists: t.assists,
    cleanSheets: t.cleanSheets, bonus: t.bonus, owned: t.owned,
  };
  return kopf[key] ?? "";
}

function mobilWert(r: StatsRow, key: SortKey): string {
  switch (key) {
    case "latestPoints": return r.latestPoints === null ? "—" : String(r.latestPoints);
    case "price": return r.price.toFixed(1) + (r.priceDelta > 0 ? " ▲" : r.priceDelta < 0 ? " ▼" : "");
    case "form": return r.form === null ? "—" : r.form.toFixed(1);
    case "valuePerMillion": return r.valuePerMillion === null ? "—" : r.valuePerMillion.toFixed(1);
    case "minutes": return String(r.minutes);
    case "rating": return r.rating === null ? "—" : r.rating.toFixed(1);
    case "goals": return String(r.goals);
    case "assists": return String(r.assists);
    case "cleanSheets": return r.cleanSheets === null ? "—" : String(r.cleanSheets);
    case "bonus": return String(r.bonus);
    case "owned": return `${r.owned} %`;
    default: return "";
  }
}

/**
 * Eine Tabellenzeile. memo: Ändert sich nur der Filter, bleiben die übrigen
 * Zeilen unangetastet, statt dass React jede einzelne neu vergleicht.
 */
const StatsZeile = memo(function StatsZeile({
  r,
  nummer,
  t,
  mitGw,
  sortiertNach,
}: {
  r: StatsRow;
  nummer: number;
  t: ReturnType<typeof getDictionary>["stats"];
  mitGw: boolean;
  /** Sortierte Grösse mit eigener Handy-Spalte, sonst null. */
  sortiertNach: SortKey | null;
}) {
  return (
              <tr className="hover:bg-brand-deep/5">
                <td className="px-2 py-2 tabular-nums text-brand-deep/65 sm:px-3">{nummer}</td>
                <td className="px-2 py-2 sm:px-3">
                  <span className="flex items-center gap-2 font-semibold text-brand-deep">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={`/jerseys/${r.club}.webp`}
                      alt=""
                      width={22}
                      height={22}
                      loading="lazy"
                      decoding="async"
                      className="shrink-0 select-none"
                    />
                    <span className="min-w-0">
                      <span className="block truncate">{r.name}</span>
                      {/* Nur auf dem Handy: die ausgeblendeten Spalten kompakt. */}
                      {/* Nur das Nötigste, eine Zeile. Vorher drei Zeilen mit
                          Emoji-Kürzeln (⚽ 🅰 ⭐ 👥 🛡) — 84 px je Spieler, sieben pro
                          Bildschirm. Jeder weitere Wert ist über die Sortierung
                          erreichbar und erscheint dann als eigene Spalte. */}
                      <span className="block truncate text-xs font-medium text-brand-deep/65 sm:hidden">
                        {r.club} · {r.position} · {r.price.toFixed(1)}
                        {r.priceDelta !== 0 && (r.priceDelta > 0 ? " ▲" : " ▼")}
                        {r.form !== null && ` · ${t.form} ${r.form.toFixed(1)}`}
                      </span>
                    </span>
                  </span>
                </td>
                <td className="hidden px-3 py-2 text-brand-deep/70 sm:table-cell">{r.club}</td>
                <td className="hidden px-3 py-2 text-brand-deep/70 sm:table-cell">{r.position}</td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/80 sm:table-cell">
                  {r.price.toFixed(1)}
                  {r.priceDelta !== 0 && (
                    <span
                      className={`ml-1 text-xs font-bold ${
                        r.priceDelta > 0 ? "text-brand-grass-text" : "text-brand-magenta"
                      }`}
                      title={t.priceDeltaTitle(r.priceDelta)}
                    >
                      {r.priceDelta > 0 ? "▲" : "▼"}
                    </span>
                  )}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums font-semibold text-brand-deep/70 sm:table-cell">
                  {r.form === null ? "—" : r.form.toFixed(1)}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/70 sm:table-cell">
                  {r.valuePerMillion === null ? "—" : r.valuePerMillion.toFixed(1)}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/70 sm:table-cell">
                  {r.minutes}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/70 sm:table-cell">
                  {r.rating === null ? "—" : r.rating.toFixed(1)}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/70 sm:table-cell">
                  {r.goals}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/70 sm:table-cell">
                  {r.assists}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/70 sm:table-cell">
                  {r.cleanSheets ?? "—"}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/70 sm:table-cell">
                  {r.bonus}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums text-brand-deep/70 sm:table-cell">
                  {r.owned} %
                </td>
                {sortiertNach && (
                  <td className="px-2 py-2 text-right font-bold tabular-nums text-brand-deep sm:hidden">
                    {sortWert(r, sortiertNach)}
                  </td>
                )}
                {mitGw && (
                  <td
                    className={`px-2 py-2 text-right tabular-nums text-brand-deep/80 sm:table-cell sm:px-3 ${
                      sortiertNach ? "hidden" : ""
                    }`}
                  >
                    {r.latestPoints ?? "—"}
                  </td>
                )}
                <td className="px-2 py-2 text-right sm:px-3">
                  <span className="rounded-full bg-brand-accent/20 px-2.5 py-0.5 font-bold tabular-nums text-brand-deep">
                    {r.totalPoints}
                  </span>
                </td>
              </tr>
  );
});

export default function StatsTable({
  rows,
  latestGameweekNumber,
  lang,
}: {
  rows: StatsRow[];
  latestGameweekNumber: number | null;
  lang: Lang;
}) {
  const t = getDictionary(lang).stats;
  const [filterPos, setFilterPos] = useState<Position | "ALL">("ALL");
  const [filterClub, setFilterClub] = useState<string>("ALL");
  const [maxPreis, setMaxPreis] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  // Das Eingabefeld folgt jedem Tastendruck sofort, die Tabelle darf einen
  // Moment hinterher sein — so blockiert das Filtern nie das Tippen.
  const suche = useDeferredValue(search);
  const [sortKey, setSortKey] = useState<SortKey>("totalPoints");
  const [sortDesc, setSortDesc] = useState(true);

  const clubs = useMemo(() => [...new Set(rows.map((r) => r.club))].sort(), [rows]);

  const visible = useMemo(() => {
    const filtered = rows.filter(
      (r) =>
        (filterPos === "ALL" || r.position === filterPos) &&
        (filterClub === "ALL" || r.club === filterClub) &&
        (maxPreis === null || r.price <= maxPreis) &&
        (suche === "" || r.name.toLowerCase().includes(suche.toLowerCase()))
    );
    const dir = sortDesc ? -1 : 1;
    return [...filtered].sort((a, b) => {
      if (sortKey === "name") return dir * a.name.localeCompare(b.name);
      const av = (a[sortKey] ?? -Infinity) as number;
      const bv = (b[sortKey] ?? -Infinity) as number;
      return dir * (av - bv);
    });
  }, [rows, filterPos, filterClub, maxPreis, suche, sortKey, sortDesc]);

  // ---------- Schrittweises Rendern ----------
  //
  // Alle 382 Zeilen auf einmal ergaben über 9000 DOM-Knoten. Jeder Klick auf
  // einen Spaltenkopf musste sie alle neu ordnen und neu zeichnen — gemessen
  // rund 130 ms auf einem schnellen Rechner, auf einem Handy ein Mehrfaches.
  // Gerendert werden jetzt die ersten SCHRITT Zeilen; weitere folgen, sobald
  // man in ihre Nähe scrollt. Sortieren und Filtern bleiben über alle Spieler,
  // es wird nur weniger gezeichnet.
  const [anzahl, setAnzahl] = useState(SCHRITT);
  // Bei neuer Sortierung oder neuem Filter wieder oben anfangen — direkt im
  // Render statt in einem Effekt, damit kein Zwischenbild entsteht.
  const ansichtSchluessel = `${filterPos}|${filterClub}|${maxPreis}|${suche}|${sortKey}|${sortDesc}`;
  const [letzteAnsicht, setLetzteAnsicht] = useState(ansichtSchluessel);
  if (letzteAnsicht !== ansichtSchluessel) {
    setLetzteAnsicht(ansichtSchluessel);
    setAnzahl(SCHRITT);
  }
  const gerendert = visible.slice(0, anzahl);
  const eigeneSpalte = !OHNE_EIGENE_SPALTE.includes(sortKey);

  const fuehler = useRef<HTMLTableRowElement | null>(null);
  const fuehlerMobil = useRef<HTMLTableRowElement | null>(null);
  useEffect(() => {
    const sensoren = [fuehler.current, fuehlerMobil.current].filter(
      (e): e is HTMLTableRowElement => e !== null
    );
    if (sensoren.length === 0) return;
    const beobachter = new IntersectionObserver(
      (eintraege) => {
        if (eintraege.some((e) => e.isIntersecting)) setAnzahl((n) => n + SCHRITT);
      },
      // Früh nachladen, damit beim normalen Scrollen nie ein Ende sichtbar wird.
      { rootMargin: "800px 0px" }
    );
    for (const el of sensoren) beobachter.observe(el);
    return () => beobachter.disconnect();
  }, [gerendert.length, visible.length]);

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortDesc((d) => !d);
    else {
      setSortKey(key);
      setSortDesc(key !== "name");
    }
  }

  function sortIndicator(key: SortKey) {
    if (sortKey !== key) return "";
    return sortDesc ? " ↓" : " ↑";
  }

  return (
    <div className="overflow-hidden chamfer bg-white shadow-sm">
      <div className="flex flex-col gap-2 border-b border-brand-deep/10 p-3 sm:flex-row sm:items-center">
        <div className="flex gap-1.5">
          {(["ALL", ...POSITIONS] as const).map((pos) => (
            <button
              key={pos}
              type="button"
              onClick={() => setFilterPos(pos)}
              // Auf dem Handy 36 px hoch — vorher 24, unter dem iOS-Minimum von 28.
              className={`pressable-subtle h-11 min-w-11 fase-knopf px-3.5 text-xs font-bold sm:h-auto sm:px-3 sm:py-1 ${
                filterPos === pos
                  ? "bg-brand-deep text-brand-accent"
                  : "bg-brand-deep/5 text-brand-deep/70 hover:bg-brand-deep/10"
              }`}
            >
              {pos === "ALL" ? t.all : pos}
            </button>
          ))}
        </div>
        {/* Auf dem Handy zwei Zeilen: Suche über die volle Breite, darunter die
            drei Auswahlfelder gleich breit. Vorher stand alles in einer Zeile,
            die 431 px brauchte bei 334 px Platz — das Suchfeld schrumpfte auf
            26 px, und die Sortierung wurde rechts abgeschnitten. */}
        <div className="flex flex-1 flex-col gap-2 sm:flex-row">
          <Suchfeld
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t.search}
            className="sm:flex-1"
          />
          <div className="grid grid-cols-3 gap-2 sm:flex">
          <Auswahl
            value={filterClub}
            onChange={(e) => setFilterClub(e.target.value)}
          >
            <option value="ALL">{t.club}</option>
            {clubs.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Auswahl>
          <Auswahl
            value={maxPreis ?? "ALL"}
            onChange={(e) => setMaxPreis(e.target.value === "ALL" ? null : Number(e.target.value))}
            aria-label={t.maxPrice}
          >
            {/* Kurzform als Platzhalter: "Höchstpreis" passte auf dem Handy nicht
                in das Drittel der Zeile. Für Screenreader bleibt aria-label. */}
            <option value="ALL">{t.maxPriceShort}</option>
            {PREIS_GRENZEN.map((g) => (
              <option key={g} value={g}>
                ≤ {g.toFixed(1)}
              </option>
            ))}
          </Auswahl>
          {/* Auf dem Handy sind Preis- und Rating-Spalten ausgeblendet, ihre
              klickbaren Köpfe damit unerreichbar — dieses Feld übernimmt dort
              die Sortierung. Ab sm reichen die Spaltenköpfe. */}
          <Auswahl
          huelle="sm:hidden"
            value={sortKey}
            onChange={(e) => {
              const key = e.target.value as SortKey;
              setSortKey(key);
              setSortDesc(key !== "name");
            }}
            aria-label={t.sortBy}
          >
            <option value="totalPoints">{t.sortPoints}</option>
            <option value="latestPoints">{t.sortLatest}</option>
            <option value="form">{t.sortForm}</option>
            <option value="valuePerMillion">{t.sortValue}</option>
            <option value="minutes">{t.sortMinutes}</option>
            <option value="price">{t.sortPrice}</option>
            <option value="rating">{t.sortRating}</option>
            <option value="goals">{t.sortGoals}</option>
            <option value="assists">{t.sortAssists}</option>
            <option value="cleanSheets">{t.sortCleanSheets}</option>
            <option value="bonus">{t.sortBonus}</option>
            <option value="owned">{t.sortOwned}</option>
            <option value="name">{t.sortName}</option>
          </Auswahl>
          </div>
        </div>
      </div>

      {/*
        Auf dem Handy passen acht Spalten nicht nebeneinander — die Punkte,
        also die wichtigste Zahl, lagen ausserhalb des Bildschirms. Club,
        Position, Preis und Rating wandern dort unter den Namen; ab `sm`
        erscheint wieder die volle Tabelle.
      */}
      {/* Handy: alle Spalten, seitlich wischbar. Die Spielerspalte bleibt
          links stehen; nur die Tabelle scrollt seitlich, nicht die Seite. */}
      <p className="border-b border-brand-deep/10 px-3 py-2 text-xs text-brand-deep/65 sm:hidden">
        {t.mobileHint(
          sortKey === "name"
            ? t.player
            : sortKey === "latestPoints"
              ? t.gwCol(latestGameweekNumber ?? 0)
              : mobilKopf(sortKey, t)
        )}
      </p>
      <div className="overflow-x-auto overscroll-x-contain sm:hidden">
        <table className="border-collapse text-sm">
          <thead>
            <tr className="border-b border-brand-deep/10 text-xs font-bold uppercase tracking-wide text-brand-deep/65">
              <th className="sticky left-0 z-10 min-w-[10.5rem] border-r border-brand-deep/10 bg-white px-2 py-2 text-left">
                <button type="button" onClick={() => toggleSort("name")} className="tap-ziel uppercase">
                  {t.player}{sortIndicator("name")}
                </button>
              </th>
              {MOBIL_SPALTEN.map((k) =>
                k === "latestPoints" && latestGameweekNumber === null ? null : (
                  <th key={k} className="whitespace-nowrap px-2.5 py-2 text-right">
                    <button type="button" onClick={() => toggleSort(k)} className="tap-ziel uppercase">
                      {k === "latestPoints" ? t.gwCol(latestGameweekNumber ?? 0) : mobilKopf(k, t)}
                      {sortIndicator(k)}
                    </button>
                  </th>
                )
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-brand-deep/5">
            {gerendert.map((r, i) => (
              <tr key={r.id}>
                <td className="sticky left-0 z-10 border-r border-brand-deep/10 bg-white px-2 py-1.5">
                  <span className="flex items-center gap-2">
                    <span className="w-5 shrink-0 text-right text-xs tabular-nums text-brand-deep/65">{i + 1}</span>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={`/jerseys/${r.club}.webp`}
                      alt=""
                      width={36}
                      height={36}
                      loading="lazy"
                      decoding="async"
                      className="shrink-0 select-none"
                    />
                    <span className="min-w-0">
                      <span className="block max-w-[7.5rem] truncate font-semibold text-brand-deep">{r.name}</span>
                      <span className="block text-xs text-brand-deep/65">
                        {r.club} · {r.position}
                      </span>
                    </span>
                  </span>
                </td>
                {MOBIL_SPALTEN.map((k) =>
                  k === "latestPoints" && latestGameweekNumber === null ? null : (
                    <td
                      key={k}
                      className={`whitespace-nowrap px-2.5 py-1.5 text-right tabular-nums ${
                        k === "totalPoints" ? "" : k === sortKey ? "font-bold text-brand-deep" : "text-brand-deep/80"
                      }`}
                    >
                      {k === "totalPoints" ? (
                        <span className="rounded-full bg-brand-accent/20 px-2.5 py-0.5 font-bold text-brand-deep">
                          {r.totalPoints}
                        </span>
                      ) : (
                        mobilWert(r, k)
                      )}
                    </td>
                  )
                )}
              </tr>
            ))}
            {gerendert.length < visible.length && (
              <tr ref={fuehlerMobil} aria-hidden>
                <td colSpan={MOBIL_SPALTEN.length + 1} className="h-10" />
              </tr>
            )}
            {visible.length === 0 && (
              <tr>
                <td colSpan={MOBIL_SPALTEN.length + 1} className="px-3 py-8 text-left text-brand-deep/65">
                  {t.noneFound}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full border-collapse text-sm sm:min-w-[36rem]">
          <thead>
            <tr className="border-b border-brand-deep/10 text-left text-xs font-bold uppercase tracking-wide text-brand-deep/65">
              <th className="px-2 py-2 sm:px-3">#</th>
              <th className="px-2 py-2 sm:px-3">
                <button type="button" onClick={() => toggleSort("name")} className="tap-ziel uppercase">
                  {t.player}{sortIndicator("name")}
                </button>
              </th>
              <th className="hidden px-3 py-2 sm:table-cell">{t.club}</th>
              <th className="hidden px-3 py-2 sm:table-cell">{t.pos}</th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("price")} className="tap-ziel uppercase">
                  {t.price}{sortIndicator("price")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("form")} className="tap-ziel uppercase" title={t.formTitle}>
                  {t.form}{sortIndicator("form")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("valuePerMillion")} className="tap-ziel uppercase" title={t.valueTitle}>
                  {t.value}{sortIndicator("valuePerMillion")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("minutes")} className="tap-ziel uppercase" title={t.minutesTitle}>
                  {t.minutes}{sortIndicator("minutes")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("rating")} className="tap-ziel uppercase" title={t.ratingTitle}>
                  {t.rating}{sortIndicator("rating")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("goals")} className="tap-ziel uppercase">
                  {t.goals}{sortIndicator("goals")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("assists")} className="tap-ziel uppercase">
                  {t.assists}{sortIndicator("assists")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("cleanSheets")} className="tap-ziel uppercase">
                  {t.cleanSheets}{sortIndicator("cleanSheets")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("bonus")} className="tap-ziel uppercase">
                  {t.bonus}{sortIndicator("bonus")}
                </button>
              </th>
              <th className="hidden px-3 py-2 text-right sm:table-cell">
                <button type="button" onClick={() => toggleSort("owned")} className="tap-ziel uppercase" title={t.ownedTitle}>
                  {t.owned}{sortIndicator("owned")}
                </button>
              </th>
              {eigeneSpalte && (
                <th className="px-2 py-2 text-right text-brand-deep sm:hidden">
                  {sortLabel(sortKey, t)}
                  {sortIndicator(sortKey)}
                </th>
              )}
              {latestGameweekNumber !== null && (
                <th className={`px-2 py-2 text-right sm:table-cell sm:px-3 ${eigeneSpalte ? "hidden" : ""}`}>
                  <button
                    type="button"
                    onClick={() => toggleSort("latestPoints")}
                    className="tap-ziel uppercase"
                  >
                    {t.gwCol(latestGameweekNumber)}
                    {sortIndicator("latestPoints")}
                  </button>
                </th>
              )}
              <th className="px-2 py-2 text-right sm:px-3">
                <button type="button" onClick={() => toggleSort("totalPoints")} className="tap-ziel uppercase">
                  {t.points}{sortIndicator("totalPoints")}
                </button>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-brand-deep/5">
            {gerendert.map((r, i) => (
              <StatsZeile
                key={r.id}
                r={r}
                nummer={i + 1}
                t={t}
                mitGw={latestGameweekNumber !== null}
                sortiertNach={eigeneSpalte ? sortKey : null}
              />
            ))}
            {gerendert.length < visible.length && (
              <tr ref={fuehler} aria-hidden>
                <td colSpan={17} className="h-10" />
              </tr>
            )}
            {visible.length === 0 && (
              <tr>
                <td colSpan={17} className="px-3 py-8 text-center text-brand-deep/65">
                  {t.noneFound}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
