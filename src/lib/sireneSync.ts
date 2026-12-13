// Rattachement des fiches au répertoire SIRENE (tâche mensuelle, appelée par la mise à jour des entreprises) :
// - fiche sans SIRET, quel que soit son statut ou sa formule : SIRET ajouté si la correspondance est sûre (lib/sirene) ;
// - fiche avec SIRET : informations SIRENE rafraîchies (au plus une fois tous les 25 jours).
// Seuls le SIRET et les données SIRENE sont écrits : les autres champs de la fiche ne sont jamais modifiés.
import { all, run } from './db.ts';
import { lookupSiret, matchFiche, nearbySuccessor, type Sirene } from './sirene.ts';

export interface SireneSyncResult {
  attached: { id: number; name: string; city: string }[];
  refreshed: number;
  /** Établissements déclarés fermés au répertoire (sans établissement actif retrouvé au même endroit). */
  closed: { id: number; name: string; city: string }[];
  /** SIRET fermé remplacé par celui de l'établissement actif retrouvé au même endroit (reprise, nouvelle société). */
  replaced: { id: number; name: string; city: string }[];
  /** SIRET fermé et autre établissement actif de la même branche à la même adresse : changement d'enseigne probable. */
  successors: { id: number; name: string; city: string; now: string }[];
  /** Requêtes en échec (API indisponible) : ces fiches seront reprises au prochain passage. */
  failed: number;
}

export const saveSirene = (id: number, s: Sirene | null) =>
  run("UPDATE fiches SET sirene = ?, sirene_at = datetime('now') WHERE id = ?", s ? JSON.stringify(s) : '', id);

export async function syncSirene(opts: { dryRun?: boolean; log?: (m: string) => void } = {}): Promise<SireneSyncResult> {
  const log = opts.log ?? (() => {});
  const res: SireneSyncResult = { attached: [], refreshed: 0, closed: [], replaced: [], successors: [], failed: 0 };
  type Row = { id: number; name: string; city: string; postcode: string; street: string; lat: number | null; lng: number | null; siret: string; owned: number };
  const cols = 'id, name, city, postcode, street, lat, lng, siret, (owner_id IS NOT NULL) AS owned';
  const missing = all<Row>(`SELECT ${cols} FROM fiches WHERE siret = '' AND (sirene_at = '' OR sirene_at < datetime('now', '-25 days'))`);
  const known = all<Row>(`SELECT ${cols} FROM fiches WHERE siret <> '' AND (sirene_at = '' OR sirene_at < datetime('now', '-25 days'))`);
  log(`SIRENE : ${missing.length} fiches sans SIRET à rattacher, ${known.length} à vérifier`);
  let n = 0;
  let failedInARow = 0;
  const step = () => { if (++n % 250 === 0) log(`  SIRENE : ${n}/${missing.length + known.length}`); };
  for (const f of missing) {
    step();
    try {
      let s = await matchFiche(f);
      // Pas d'établissement actif : un établissement fermé du même nom au même endroit ? La fiche reçoit son SIRET
      // (elle sera « à vérifier ») et le repreneur éventuel est recherché à la même adresse.
      if (!s) {
        const gone = await matchFiche(f, { closed: true });
        if (gone) {
          s = gone;
          res.closed.push(f);
          const next = await nearbySuccessor(gone).catch(() => null);
          if (next) res.successors.push({ ...f, now: next.label });
        }
      }
      // Établissement rattaché encore actif : repreneur récent au même endroit (fermeture pas encore enregistrée) ?
      else if (s.active && !f.owned) {
        const next = await nearbySuccessor(s).catch(() => null);
        if (next) res.successors.push({ ...f, now: next.label });
      }
      failedInARow = 0;
      if (opts.dryRun) { if (s) res.attached.push(f); continue; }
      if (s) {
        run('UPDATE fiches SET siret = ? WHERE id = ? AND siret = \'\'', s.siret, f.id);
        res.attached.push(f);
      }
      // Aucune correspondance sûre : la date est notée pour ne pas réinterroger l'API avant le mois suivant.
      saveSirene(f.id, s);
    } catch {
      res.failed++;
      if (++failedInARow >= 20) { log('SIRENE : API indisponible, rattachement interrompu (reprise au prochain passage).'); return res; }
    }
  }
  for (const f of known) {
    step();
    try {
      let s = await lookupSiret(f.siret);
      failedInARow = 0;
      res.refreshed++;
      // Établissement encore actif : un repreneur récent de même activité au même endroit ? (fermeture pas encore
      // enregistrée par l'INSEE). Seulement pour une fiche non gérée par un pro.
      if (s?.active && !f.owned) {
        const next = await nearbySuccessor(s).catch(() => null);
        if (next) res.successors.push({ ...f, now: next.label });
      }
      if (s && !s.active) {
        // SIRET fermé : le commerce a souvent continué sous un autre SIRET (reprise, changement de société). On cherche
        // l'établissement actif au même endroit ; une fiche gérée par un pro garde le SIRET qu'il a saisi.
        const now = f.owned ? null : await matchFiche(f);
        if (now && now.siret !== f.siret) {
          res.replaced.push(f);
          if (!opts.dryRun) run('UPDATE fiches SET siret = ? WHERE id = ?', now.siret, f.id);
          s = now;
        } else {
          res.closed.push(f);
          // Changement d'enseigne probable (même adresse, même branche d'activité) : signalé, jamais appliqué.
          const next = await nearbySuccessor(s).catch(() => null);
          if (next) res.successors.push({ ...f, now: next.label });
        }
      }
      if (!opts.dryRun) saveSirene(f.id, s);
    } catch {
      res.failed++;
      if (++failedInARow >= 20) { log('SIRENE : API indisponible, vérification interrompue (reprise au prochain passage).'); return res; }
    }
  }
  return res;
}
