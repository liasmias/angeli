# Spielabbruch: So wird gewertet

Vorlage für abgebrochene Partien, die später **ab der Abbruchminute fortgesetzt** werden.
Entscheid vom 29.12.2026, erster Fall: Basel–Zürich.

## Regel

1. **Ursprünglicher Spieltag:** Die Partie zählt nicht. Alle Spieler beider Clubs gelten als
   nicht eingesetzt; Bank und Vize-Captain rücken normal nach.
2. **Tore und Assists vor dem Abbruch** bleiben am ursprünglichen Spieltag. Der Spieler gilt
   dafür als eingesetzt, bekommt aber keine Antrittspunkte.
3. **Das Bessere zählt:** Hätte die automatische Einwechslung (inkl. Vize-Captain) einem Team
   mehr Punkte gebracht, wird der Spieler ausgewechselt. Bei Gleichstand bleibt er.
4. **Fortsetzung:** Die ganze Partie zählt an dem Spieltag, an dem sie gespielt wird, mit der
   dann gültigen Aufstellung. Tore und Assists aus Punkt 2 zählen nicht nochmals.

FPL hatte diesen Fall unseres Wissens nie. Bournemouth–Luton (2023) wurde komplett
wiederholt; die Punkte aus dem Abbruch wurden dort gestrichen.

## Warum man eingreifen muss

API-Football meldet den Status `ABD`. Der Sync zählt das als offene Partie und schliesst die
Runde nie ab: keine Einwechslungen, keine Captain-Wechsel, keine Preisänderungen.

## Ablauf beim Abbruch (Reihenfolge einhalten)

1. Backup von `gameweek_squads`, `player_stats` und `price_changes` der Runde.
2. Je Spieler mit Tor oder Assist: `player_stats.minutes` dieser Partie auf die gespielten
   Minuten setzen (sonst wechselt der Sync ihn aus) und in `player_stats_overrides` für
   dieselbe Partie `minutes = 0` eintragen (sonst gäbe es Antrittspunkte). Danach
   `recomputePlayerPoints`.
3. Für jedes Team mit diesem Spieler in der Startelf beide Varianten mit `computeAutoSubs`
   rechnen, einmal mit und einmal ohne Minuten, Captain-Verdopplung eingerechnet. Die bessere
   in `gameweek_squads` schreiben (`is_starting`, `auto_subbed`, `is_captain`,
   `is_vice_captain`). Teams mit `auto_subbed` fasst der Sync nicht mehr an.
4. **Erst zuletzt** die Partie lösen: `fixtures.gameweek_id = null`, `manual_schedule = true`,
   `status = 'PST'`. Der nächste Sync bucht dann alle übrigen Teams und die Preise.

Muss erledigt sein, bevor die nächste Runde sperrt. Danach fasst der Sync die alte nicht mehr an.

## Ablauf bei der Fortsetzung

1. Sobald der Termin steht: `fixtures.gameweek_id` und `kickoff` setzen,
   `manual_schedule = true` lassen. Achtung: `gameweek_id` ist die interne ID, nicht die
   Spieltagsnummer (Spieltag 18 hat ID 19).
2. Nach Abpfiff prüfen, ob die API die Tore und Assists vor dem Abbruch mitliefert. Falls ja:
   Override für diese Partie im neuen Spieltag mit `goals` bzw. `assists` **ohne** die
   bereits gezählten, dann `recomputePlayerPoints`.
3. Prüfen, ob Saisontore und Minuten in den Statistiken doppelt erscheinen (Zeile vom
   ursprünglichen Spieltag und neue Zeile).

## Protokoll

### Basel–Zürich, Spieltag 18 (19.12.2026)

- Fixture 109, API 1555449. Abbruch in der 14. Minute beim Stand von 1:0.
- Celar (ID 23): Tor in der 2. Minute, 4 Punkte. In 20 Startaufstellungen, davon 2-mal Captain.
- Michelin: Assist, 3 Punkte. In keinem Kader.
- Umgesetzt am 29.12.2026. Nur bei LordLode brachte die Einwechslung mehr (51 statt 49).
- Sync danach: 43 Einwechslungen und 2 Captain-Wechsel bei den übrigen Teams,
  16 Preisänderungen.
- Backup nur lokal: `.backups/2026-12-29-gw18-vor-spielabbruch.json`.
- Notiz für Mitglieder: `src/app/team/AbbruchNotiz.tsx`, verschwindet nach Abpfiff der
  Fortsetzung. Danach Datei löschen.
- **Offen:** Termin der Fortsetzung eintragen, dann Celars Tor und Michelins Assist abziehen.
