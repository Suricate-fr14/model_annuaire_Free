// Répertoire SIRENE (INSEE) via l'API publique Recherche d'entreprises (https://recherche-entreprises.api.gouv.fr, sans
// clé, 7 requêtes/s) : vérification d'un SIRET saisi, rattachement d'une fiche à son établissement, informations
// publiques affichées sur la fiche (activité, création, effectif, labels).
// Établissements « non diffusibles » (opposition à la diffusion) : jamais rattachés ni affichés.
import { NAF_LABELS } from '../data/naf.ts';

const API = 'https://recherche-entreprises.api.gouv.fr/search';

/** Données SIRENE gardées sur la fiche (colonne fiches.sirene, JSON). */
export interface Sirene {
  siret: string;
  active: boolean;
  /** Dénomination de l'entreprise (vide pour un entrepreneur individuel : c'est le nom d'une personne) et enseignes. */
  name: string;
  signs: string[];
  address: string;
  postcode: string;
  lat: number | null;
  lng: number | null;
  /** Code NAF de l'établissement (ex. 47.22Z). */
  naf: string;
  /** Création de l'établissement et de l'entreprise (AAAA-MM-JJ). */
  created: string;
  companyCreated: string;
  /** Tranche d'effectif INSEE de l'établissement (ex. 03). */
  staff: string;
  headOffice: boolean;
  labels: string[];
}

// ---------- API ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let last = 0;
async function search(params: Record<string, string>): Promise<any[]> {
  const url = `${API}?${new URLSearchParams({ per_page: '10', ...params })}`;
  for (let attempt = 1; ; attempt++) {
    const wait = 160 - (Date.now() - last);
    if (wait > 0) await sleep(wait);
    last = Date.now();
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (r.ok) return ((await r.json()) as any).results ?? [];
      if (r.status !== 429 && r.status < 500) throw new Error(`SIRENE : HTTP ${r.status}`);
    } catch (e) {
      if (attempt >= 5) throw e;
    }
    await sleep(Math.min(20_000, 1000 * 2 ** attempt));
  }
}

const LABELS: [string, string][] = [
  ['est_rge', 'RGE (Reconnu garant de l’environnement)'], ['est_qualiopi', 'Qualiopi (organisme de formation certifié)'],
  ['est_bio', 'Agriculture biologique'], ['est_ess', 'Économie sociale et solidaire'], ['est_patrimoine_vivant', 'Entreprise du patrimoine vivant'],
  ['est_societe_mission', 'Société à mission'], ['est_siae', 'Structure d’insertion par l’activité économique'],
];

function toSirene(company: any, e: any): Sirene {
  const num = (v: unknown) => (v == null || v === '' ? null : Number(v));
  return {
    siret: e.siret,
    active: e.etat_administratif === 'A',
    // Entrepreneur individuel : la dénomination est le nom d'une personne, elle n'est pas conservée.
    name: company.complements?.est_entrepreneur_individuel || String(company.nature_juridique ?? '').startsWith('1') ? '' : company.nom_complet ?? '',
    signs: [...(e.liste_enseignes ?? []), e.nom_commercial].filter(Boolean),
    address: e.adresse ?? '',
    postcode: e.code_postal ?? '',
    lat: num(e.latitude), lng: num(e.longitude),
    naf: e.activite_principale ?? '',
    created: e.date_creation ?? '',
    companyCreated: company.date_creation ?? '',
    staff: e.tranche_effectif_salarie ?? '',
    headOffice: Boolean(e.est_siege),
    labels: LABELS.filter(([k]) => company.complements?.[k]).map(([, l]) => l),
  };
}

/** Contrôle de format d'un SIRET (14 chiffres, clé de Luhn ; exception de La Poste). */
export function siretValid(s: string) {
  if (!/^\d{14}$/.test(s)) return false;
  if (s.startsWith('356000000')) return [...s].reduce((a, c) => a + Number(c), 0) % 5 === 0;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = Number(s[13 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Établissement d'un SIRET (null : inconnu ou non diffusible). Lève une erreur si l'API est injoignable. */
export async function lookupSiret(siret: string): Promise<Sirene | null> {
  for (const c of await search({ q: siret })) {
    const e = (c.matching_etablissements ?? []).find((x: any) => x.siret === siret) ?? (c.siege?.siret === siret ? c.siege : null);
    if (e && e.statut_diffusion_etablissement !== 'P') return toSirene(c, e);
  }
  return null;
}

// ---------- Rattachement d'une fiche ----------

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const dist = (a: { lat: number | null; lng: number | null }, lat: number, lng: number) =>
  a.lat == null || a.lng == null ? Infinity : Math.hypot((a.lat - lat) * 111_000, (a.lng - lng) * 111_000 * Math.cos((lat * Math.PI) / 180));

/**
 * Établissement SIRENE d'une fiche, seulement si la correspondance est sûre : établissement actif et diffusible, nom
 * de la fiche identique à l'enseigne, au nom commercial ou à la dénomination, et même lieu (moins de 300 m, ou même
 * code postal et même numéro de rue). Plusieurs établissements possibles : aucun (cas douteux, laissé sans SIRET).
 */
export async function matchFiche(f: { name: string; postcode: string; street: string; lat: number | null; lng: number | null }): Promise<Sirene | null> {
  const key = norm(f.name);
  if (key.length < 3) return null;
  const params: Record<string, string> = { q: f.name, etat_administratif: 'A' };
  if (/^\d{5}$/.test(f.postcode)) params.code_postal = f.postcode;
  const number = (f.street.match(/^\s*(\d+)/) ?? [])[1] ?? '';
  const found = new Map<string, Sirene>();
  for (const c of await search(params)) {
    const names = [c.nom_complet, c.nom_raison_sociale, c.sigle].filter(Boolean).map(norm);
    for (const e of c.matching_etablissements ?? []) {
      if (e.etat_administratif !== 'A' || e.statut_diffusion_etablissement === 'P') continue;
      const all = [...names, ...(e.liste_enseignes ?? []).map(norm), e.nom_commercial ? norm(e.nom_commercial) : ''].filter(Boolean);
      if (!all.includes(key)) continue;
      const s = toSirene(c, e);
      const close = f.lat != null && f.lng != null ? dist(s, f.lat, f.lng) < 300 : false;
      const sameAddress = Boolean(number) && s.postcode === f.postcode && new RegExp(`^${number}\\b`).test(s.address);
      if (close || sameAddress) found.set(s.siret, s);
    }
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

// ---------- Affichage ----------

const STAFF: Record<string, string> = {
  '00': 'Aucun salarié', '01': '1 ou 2 salariés', '02': '3 à 5 salariés', '03': '6 à 9 salariés', '11': '10 à 19 salariés',
  '12': '20 à 49 salariés', '21': '50 à 99 salariés', '22': '100 à 199 salariés', '31': '200 à 249 salariés',
  '32': '250 à 499 salariés', '41': '500 à 999 salariés', '42': '1 000 à 1 999 salariés', '51': '2 000 à 4 999 salariés',
  '52': '5 000 à 9 999 salariés', '53': '10 000 salariés et plus',
};
const STAFF_RANGE: Record<string, [number, number?]> = {
  '00': [0, 0], '01': [1, 2], '02': [3, 5], '03': [6, 9], '11': [10, 19], '12': [20, 49], '21': [50, 99], '22': [100, 199],
  '31': [200, 249], '32': [250, 499], '41': [500, 999], '42': [1000, 1999], '51': [2000, 4999], '52': [5000, 9999], '53': [10000],
};

export const nafLabel = (code: string) => NAF_LABELS[code] ?? '';
export const staffLabel = (code: string) => STAFF[code] ?? '';
export const staffRange = (code: string) => STAFF_RANGE[code];
export const formatSiret = (s: string) => s.replace(/(\d{3})(\d{3})(\d{3})(\d{5})/, '$1 $2 $3 $4');

/** Lignes « L'entreprise » de la fiche : [libellé, valeur]. */
export function sireneFacts(s: Sirene): [string, string][] {
  const year = (d: string) => d.slice(0, 4);
  const rows: [string, string][] = [];
  if (nafLabel(s.naf)) rows.push(['Activité déclarée', nafLabel(s.naf)]);
  if (s.created) rows.push(['Établissement ouvert en', year(s.created)]);
  if (s.companyCreated && year(s.companyCreated) !== year(s.created)) rows.push(['Entreprise créée en', year(s.companyCreated)]);
  if (staffLabel(s.staff)) rows.push(['Effectif', staffLabel(s.staff)]);
  rows.push(['Établissement', s.headOffice ? 'Siège social' : 'Établissement secondaire']);
  if (s.labels.length) rows.push(['Labels', s.labels.join(', ')]);
  return rows;
}
