import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import type { Lang } from "@/lib/i18n";

/** Basel–Zürich vom 19.12.2026, nach 14 Minuten beim Stand von 1:0 abgebrochen. */
const ABGEBROCHENE_PARTIE = 109;

/**
 * Erklärt, wie die abgebrochene Partie gewertet wird. Verschwindet von selbst,
 * sobald die Fortsetzung abgepfiffen ist. Ablauf: docs/spielabbruch.md.
 */
export default async function AbbruchNotiz({
  supabase,
  lang,
}: {
  supabase: SupabaseClient<Database>;
  lang: Lang;
}) {
  const { data } = await supabase
    .from("fixtures")
    .select("status")
    .eq("id", ABGEBROCHENE_PARTIE)
    .maybeSingle();
  if (!data || ["FT", "AET", "PEN"].includes(data.status ?? "")) return null;

  const en = lang === "en";
  const punkte = en
    ? [
        "Gameweek 18: the match does not count. Basel and Zürich players are treated as not having played, so your bench and vice-captain step in where possible.",
        "Exception Celar: his goal (4 points) stays in gameweek 18. If the automatic substitution would have earned your team more, the substitute counts instead.",
        "Continuation: the match resumes from the 14th minute. All its points count in the gameweek in which it is played, with the team you field then. The date is still open.",
        "Celar's goal and Michelin's assist from the first 14 minutes will not count a second time.",
      ]
    : [
        "Spieltag 18: Die Partie zählt nicht. Spieler von Basel und Zürich gelten als nicht eingesetzt, Bank und Vize-Captain rücken nach, soweit möglich.",
        "Ausnahme Celar: Sein Tor (4 Punkte) bleibt an Spieltag 18. Hätte die automatische Einwechslung deinem Team mehr gebracht, zählt stattdessen der Ersatzspieler.",
        "Fortsetzung: Es geht ab der 14. Minute weiter. Die Punkte zählen an dem Spieltag, an dem gespielt wird, mit deiner dann gültigen Aufstellung. Der Termin ist noch offen.",
        "Celars Tor und Michelins Assist aus den ersten 14 Minuten zählen dann nicht nochmals.",
      ];

  return (
    <details className="group mb-4 chamfer bg-white px-5 py-3 text-sm text-brand-deep shadow-sm">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 font-bold marker:content-none">
        {en
          ? "Basel–Zürich abandoned: how it is scored"
          : "Basel–Zürich abgebrochen: So wird gewertet"}
        <span aria-hidden className="text-brand-magenta transition-transform group-open:rotate-180">
          ▾
        </span>
      </summary>
      <ul className="list-disc space-y-2 pb-2 pl-5 pt-1 leading-relaxed text-brand-deep/80">
        {punkte.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </details>
  );
}
