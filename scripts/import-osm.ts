// Import des entreprises et commerces de la zone couverte (CITY dans src/config.ts) depuis OpenStreetMap (licence ODbL).
// Usage : npm run db:import            (utilise le cache data/osm-<ville>.json s'il existe)
//         npm run db:import -- --refresh   (retélécharge depuis l'API Overpass)
//         npm run db:maj                   mise à jour (tâche cron mensuelle) : retéléchargement, nouvelles entreprises
//                                          ajoutées, fiches des établissements disparus d'OSM dépubliées
//         npm run db:maj -- --dry-run      montre ce qui serait ajouté et dépublié, sans rien modifier
//
// Fiches jamais modifiées ni dépubliées par l'import : formules Pro et Premium (en cours), fiches revendiquées par
// un propriétaire. Une fiche dépubliée parce qu'elle avait disparu d'OSM est republiée si elle y réapparaît.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { db, get, all, run, tx } from '../src/lib/db.ts';
import { createFiche, updateFiche, setStatus, invalidateStats, CERTIFIED_SQL, type FicheInput } from '../src/lib/fiches.ts';
import { notifyAdmins } from '../src/lib/mail.ts';
import { osmRefreshReport } from '../src/lib/emails.ts';
import { syncSirene, type SireneSyncResult } from '../src/lib/sireneSync.ts';
import { parseOsmHours } from '../src/lib/hours.ts';
import { NETWORKS, normalizeSocial, type Socials } from '../src/lib/social.ts';
import { categoryExists, categoryName } from '../src/lib/taxonomy.ts';
import { phoneValid, emailValid, cleanCity } from '../src/lib/text.ts';
import { communeAt } from '../src/lib/geo.ts';
import { CITY } from '../src/config.ts';

const CENTER = CITY.center;
const RADIUS_M = CITY.radiusM;
if (!CENTER.lat && !CENTER.lng) {
  console.error('Renseignez CITY.center (latitude et longitude de la ville) dans src/config.ts avant l\'import.');
  process.exit(1);
}
const CACHE = `./data/osm-${CITY.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`;
const sync = process.argv.includes('--sync');
const dryRun = process.argv.includes('--dry-run');
const refresh = sync || process.argv.includes('--refresh');
/** Motif enregistré sur les fiches dépubliées par la mise à jour (pour les republier si elles réapparaissent). */
const GONE_REASON = 'Établissement disparu d\'OpenStreetMap (mise à jour automatique)';
/** Motif des fiches dépubliées parce que le répertoire SIRENE déclare l'établissement fermé. */
const CLOSED_REASON = 'Établissement fermé au répertoire SIRENE (mise à jour automatique)';
/** Motif des doublons retirés (même établissement qu'une autre fiche). */
const DUP_REASON = 'Doublon d\'une fiche existante (mise à jour automatique)';
/** Garde-fou : si OSM renvoie nettement moins d'établissements que d'habitude (réponse partielle), rien n'est dépublié. */
const MIN_RATIO = 0.8;

type El = { type: string; id: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags: Record<string, string> };

// ---------- 1. Téléchargement ----------

async function fetchOsm(): Promise<El[]> {
  if (existsSync(CACHE) && !refresh) return JSON.parse(readFileSync(CACHE, 'utf8')).elements;
  const a = `(around:${RADIUS_M},${CENTER.lat},${CENTER.lng})`;
  const query = `[out:json][timeout:180];(
    nwr${a}["name"]["shop"];
    nwr${a}["name"]["craft"];
    nwr${a}["name"]["office"];
    nwr${a}["name"]["amenity"~"^(restaurant|cafe|bar|pub|fast_food|ice_cream|pharmacy|dentist|doctors|clinic|veterinary|bank|driving_school|cinema|theatre|nightclub|arts_centre|library|childcare|kindergarten|coworking_space)$"];
    nwr${a}["name"]["healthcare"];
    nwr${a}["name"]["tourism"~"^(hotel|guest_house|hostel|camp_site|museum|gallery|apartment)$"];
    nwr${a}["name"]["leisure"~"^(fitness_centre|sports_centre|escape_game|bowling_alley|dance|amusement_arcade|water_park)$"];
  );out center tags;`;
  // Les serveurs Overpass publics sont souvent saturés (429, 504) : plusieurs serveurs, plusieurs tentatives.
  const servers = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (const url of servers) {
      console.log(`Téléchargement Overpass (${new URL(url).host}, essai ${attempt})…`);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'annuaire/0.2 (import)' },
          body: new URLSearchParams({ data: query }),
          signal: AbortSignal.timeout(200_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data.elements) || !data.elements.length) throw new Error('réponse vide');
        mkdirSync('./data', { recursive: true });
        writeFileSync(CACHE, JSON.stringify(data));
        return data.elements;
      } catch (e) {
        lastError = `${new URL(url).host} : ${(e as Error).message}`;
        console.warn(`  échec (${lastError})`);
      }
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 15_000 * attempt));
  }
  throw new Error(`Overpass indisponible après plusieurs essais (${lastError}). Réessayez plus tard, ou copiez ${CACHE} depuis une autre installation.`);
}

// ---------- 2. Catégorisation ----------

const BY_TAG: Record<string, Record<string, string>> = {
  amenity: {
    restaurant: 'restaurants', fast_food: 'fast-food', cafe: 'bars-cafes', bar: 'bars-cafes', pub: 'bars-cafes', ice_cream: 'glaciers',
    pharmacy: 'pharmacies', dentist: 'dentistes', doctors: 'medecins', clinic: 'cliniques', veterinary: 'veterinaires', bank: 'banques',
    driving_school: 'auto-ecoles', cinema: 'lieux-culturels', theatre: 'lieux-culturels', arts_centre: 'lieux-culturels', library: 'lieux-culturels',
    nightclub: 'discotheques', childcare: 'creches', kindergarten: 'creches', coworking_space: 'coworking',
  },
  healthcare: {
    physiotherapist: 'kinesitherapeutes', psychotherapist: 'psychologues', psychologist: 'psychologues', nurse: 'infirmiers',
    laboratory: 'laboratoires-analyses', dentist: 'dentistes', doctor: 'medecins', pharmacy: 'pharmacies', clinic: 'cliniques',
    hospital: 'cliniques', optometrist: 'opticiens', audiologist: 'opticiens', osteopath: 'osteopathes', dietitian: 'dieteticiens',
    podiatrist: 'medecins', speech_therapist: 'medecins', occupational_therapist: 'medecins', midwife: 'medecins', centre: 'cliniques',
  },
  tourism: { hotel: 'hotels', hostel: 'hotels', guest_house: 'gites', apartment: 'locations-saisonnieres', camp_site: 'campings', museum: 'lieux-culturels', gallery: 'galeries' },
  leisure: {
    fitness_centre: 'salles-de-sport', sports_centre: 'clubs-sportifs', escape_game: 'escape-games', bowling_alley: 'karting-bowling',
    dance: 'danse', amusement_arcade: 'parcs-loisirs', water_park: 'parcs-loisirs',
  },
  shop: {
    bakery: 'boulangeries', pastry: 'boulangeries', butcher: 'boucheries', deli: 'epiceries-fines', cheese: 'primeurs', greengrocer: 'primeurs',
    chocolate: 'chocolatiers', confectionery: 'chocolatiers', wine: 'cavistes', alcohol: 'cavistes', beverages: 'cavistes', coffee: 'epiceries-fines', tea: 'epiceries-fines',
    supermarket: 'supermarches', convenience: 'supermarches', 'convenience;gas': 'supermarches', organic: 'supermarches', frozen_food: 'supermarches', farm: 'producteurs',
    clothes: 'mode', shoes: 'mode', bag: 'mode', boutique: 'mode', fashion_accessories: 'mode', tailor: 'mode', leather: 'mode',
    jewelry: 'bijouteries', watches: 'bijouteries', florist: 'fleuristes', books: 'librairies', stationery: 'librairies',
    electronics: 'high-tech', mobile_phone: 'high-tech', computer: 'high-tech', hifi: 'high-tech', appliance: 'high-tech', video_games: 'jeux-video',
    toys: 'jouets', baby_goods: 'jouets', pet: 'animaleries', pet_grooming: 'toiletteurs', sports: 'sport-boutiques', outdoor: 'sport-boutiques', bicycle: 'velos',
    newsagent: 'tabac-presse', tobacco: 'tabac-presse', 'e-cigarette': 'tabac-presse', gift: 'cadeaux', cosmetics: 'cosmetiques', perfumery: 'cosmetiques',
    variety_store: 'bazars', second_hand: 'depot-vente', charity: 'depot-vente', shoe_repair: 'cordonniers', key_cutter: 'cordonniers', locksmith: 'serruriers',
    hairdresser: 'coiffeurs', beauty: 'instituts', tattoo: 'tatoueurs', massage: 'spas', hairdresser_supply: 'coiffeurs',
    optician: 'opticiens', hearing_aids: 'opticiens', medical_supply: 'pharmacies',
    car: 'concessionnaires', motorcycle: 'concessionnaires', car_repair: 'garages', car_parts: 'garages', tyres: 'garages',
    doityourself: 'bricolage', hardware: 'bricolage', paint: 'bricolage', garden_centre: 'jardineries', furniture: 'decoration', interior_decoration: 'decoration',
    kitchen: 'cuisinistes', bathroom_furnishing: 'cuisinistes', bed: 'decoration', curtain: 'decoration', houseware: 'decoration', lighting: 'decoration', flooring: 'carreleurs',
    laundry: 'pressing', dry_cleaning: 'pressing', funeral_directors: 'pompes-funebres', travel_agency: 'agences-de-voyages',
    music: 'instruments', musical_instrument: 'instruments', photo: 'photographes', copyshop: 'imprimeries', printing: 'imprimeries', art: 'galeries', frame: 'galeries',
    estate_agent: 'agences-immobilieres', insurance: 'assurances',
  },
  craft: {
    plumber: 'plombiers', electrician: 'electriciens', carpenter: 'menuisiers', joiner: 'menuisiers', cabinet_maker: 'menuisiers', roofer: 'couvreurs',
    painter: 'peintres', locksmith: 'serruriers', tiler: 'carreleurs', hvac: 'chauffagistes', heating_engineer: 'chauffagistes', builder: 'macons', mason: 'macons',
    photographer: 'photographes', caterer: 'traiteurs', brewery: 'producteurs', winery: 'producteurs', gardener: 'paysagistes', shoemaker: 'cordonniers',
    key_cutter: 'cordonniers', tailor: 'mode', dressmaker: 'mode', electronics_repair: 'depannage-informatique', cleaning: 'nettoyage', jeweller: 'bijouteries',
    printer: 'imprimeries', confectionery: 'chocolatiers', window_construction: 'menuisiers', glaziery: 'menuisiers', upholsterer: 'decoration',
  },
  office: {
    lawyer: 'avocats', notary: 'notaires', accountant: 'experts-comptables', estate_agent: 'agences-immobilieres', insurance: 'assurances',
    architect: 'architectes', travel_agent: 'agences-de-voyages', employment_agency: 'interim', it: 'agences-web', company: 'societes',
    consulting: 'conseil-strategie', financial: 'banques', financial_advisor: 'patrimoine', tax_advisor: 'experts-comptables', advertising_agency: 'agences-communication',
    graphic_design: 'illustrateurs', bailiff: 'commissaires-justice', association: 'associations', ngo: 'ong', educational_institution: 'organismes-formation',
    university: 'ecoles', research: 'laboratoires', telecommunication: 'high-tech', energy_supplier: 'energies', translator: 'traduction', coworking: 'coworking',
    surveyor: 'bureaux-etudes', engineer: 'bureaux-etudes', moving_company: 'demenageurs', property_management: 'gestion-locative', security: 'securite',
  },
};

function categorize(t: Record<string, string>): string | null {
  if (t.healthcare === 'alternative') {
    const sp = t['healthcare:speciality'] ?? '';
    if (/osteopath/.test(sp)) return 'osteopathes';
    if (/naturopath|sophro|homeopath/.test(sp)) return 'naturopathes';
  }
  for (const key of ['amenity', 'healthcare', 'tourism', 'leisure', 'craft', 'office', 'shop']) {
    const v = t[key];
    const cat = v ? BY_TAG[key]?.[v] : undefined;
    if (cat && categoryExists(cat)) return cat;
  }
  return null;
}

// ---------- 3. Détails ----------

const CUISINES: Record<string, string> = {
  italian: 'italienne', pizza: 'pizzas', french: 'française', regional: 'régionale', japanese: 'japonaise', sushi: 'sushis', chinese: 'chinoise',
  indian: 'indienne', burger: 'burgers', kebab: 'kebab', asian: 'asiatique', thai: 'thaïlandaise', vietnamese: 'vietnamienne', crepe: 'crêpes et galettes',
  lebanese: 'libanaise', mexican: 'mexicaine', seafood: 'fruits de mer', sandwich: 'sandwichs', moroccan: 'marocaine', turkish: 'turque',
  korean: 'coréenne', greek: 'grecque', spanish: 'espagnole', portuguese: 'portugaise', african: 'africaine', american: 'américaine',
  steak_house: 'grillades', coffee_shop: 'coffee shop', bagel: 'bagels', tapas: 'tapas', vegetarian: 'végétarienne', vegan: 'vegan',
  ice_cream: 'glaces', chicken: 'poulet', salad: 'salades', brunch: 'brunch', tea: 'salon de thé', cake: 'pâtisseries', bubble_tea: 'bubble tea',
};

const yes = (v?: string) => v === 'yes' || v === 'only' || v === 'designated';

function features(t: Record<string, string>) {
  const f: string[] = [];
  if (t.wheelchair === 'yes') f.push('accessible');
  if (yes(t.takeaway)) f.push('emporter');
  if (yes(t.delivery)) f.push('livraison');
  if (yes(t.outdoor_seating)) f.push('terrasse');
  if (t.internet_access && t.internet_access !== 'no') f.push('wifi');
  if (yes(t['diet:vegetarian'])) f.push('vegetarien');
  if (yes(t['diet:vegan'])) f.push('vegan');
  if (yes(t['payment:credit_cards']) || yes(t['payment:cards']) || yes(t['payment:debit_cards'])) f.push('cb');
  if (yes(t['payment:contactless'])) f.push('sans-contact');
  if (yes(t['payment:cheque'])) f.push('cheques');
  if (yes(t.air_conditioning)) f.push('clim');
  if (t.reservation === 'yes' || t.reservation === 'required' || t.reservation === 'recommended') f.push('reservation');
  if (t.dog === 'yes') f.push('animaux');
  return f;
}

const first = (v?: string) => (v ?? '').split(';')[0].trim();

function socials(t: Record<string, string>): Socials {
  const out: Socials = {};
  const pick: Record<string, string[]> = {
    facebook: ['contact:facebook', 'facebook'], instagram: ['contact:instagram', 'instagram'], linkedin: ['contact:linkedin', 'linkedin'],
    x: ['contact:twitter', 'twitter', 'contact:x'], youtube: ['contact:youtube', 'youtube'], tiktok: ['contact:tiktok', 'tiktok'],
    pinterest: ['contact:pinterest'], whatsapp: ['contact:whatsapp'],
  };
  for (const net of NETWORKS) {
    const raw = (pick[net.key] ?? []).map((k) => first(t[k])).find(Boolean);
    if (!raw) continue;
    // Les tags OSM contiennent parfois un simple identifiant sans @.
    const value = /^[\w.-]+$/.test(raw) && net.fromHandle ? `@${raw}` : raw;
    const { url } = normalizeSocial(net, value);
    if (url) out[net.key] = url;
  }
  return out;
}

function shortDesc(t: Record<string, string>, category: string, city: string) {
  const cuisines = (t.cuisine ?? '').split(';').map((c) => CUISINES[c.trim()]).filter(Boolean);
  const where = city ? ` à ${city}` : '';
  if (cuisines.length && /restaurants|fast-food|bars-cafes/.test(category)) {
    const base = category === 'fast-food' ? 'Restauration rapide' : category === 'bars-cafes' ? 'Bar et café' : 'Restaurant';
    return `${base}${where} · cuisine ${cuisines.slice(0, 3).join(', ')}`;
  }
  return `${categoryName(category)}${where}`;
}

function description(t: Record<string, string>, name: string, category: string, street: string, city: string) {
  const lines: string[] = [];
  const cat = categoryName(category).toLowerCase();
  lines.push(`${name} est référencé dans la catégorie « ${cat} »${street ? `, au ${street}` : ''}${city ? ` à ${city}` : ''}.`);
  if (t.description) lines.push(t.description);
  if (t.brand && t.brand !== name) lines.push(`Enseigne : ${t.brand}.`);
  if (t.operator && t.operator !== name && t.operator !== t.brand) lines.push(`Exploitant : ${t.operator}.`);
  if (t.stars) lines.push(`Classement : ${t.stars} étoile${Number(t.stars) > 1 ? 's' : ''}.`);
  if (t.rooms) lines.push(`${t.rooms} chambres.`);
  if (t['healthcare:speciality'] && t.healthcare) lines.push(`Spécialité : ${t['healthcare:speciality'].replace(/_/g, ' ')}.`);
  return lines.join('\n\n');
}

// ---------- 4. Géocodage inverse des adresses manquantes (Géoplateforme IGN, par lots CSV) ----------

async function reverseGeocode(points: { key: string; lat: number; lng: number }[]) {
  const out = new Map<string, { street: string; postcode: string; city: string }>();
  for (let i = 0; i < points.length; i += 1000) {
    const batch = points.slice(i, i + 1000);
    const csv = 'key,lat,lon\n' + batch.map((p) => `${p.key},${p.lat},${p.lng}`).join('\n');
    const fd = new FormData();
    fd.append('data', new Blob([csv], { type: 'text/csv' }), 'points.csv');
    fd.append('columns', 'lat');
    fd.append('columns', 'lon');
    const res = await fetch('https://data.geopf.fr/geocodage/reverse/csv', { method: 'POST', body: fd });
    if (!res.ok) { console.warn(`Géocodage inverse : HTTP ${res.status}, lot ignoré`); continue; }
    const rows = parseCsv(await res.text());
    const head = rows.shift()!;
    const col = (n: string) => head.indexOf(n);
    for (const r of rows) {
      if (r[col('result_status')] !== 'ok') continue;
      const type = r[col('result_type')];
      out.set(r[col('key')], {
        street: type === 'housenumber' || type === 'street' ? r[col('result_name')] : '',
        postcode: r[col('result_postcode')],
        city: r[col('result_city')],
      });
    }
    console.log(`  géocodage inverse : ${Math.min(i + 1000, points.length)}/${points.length}`);
  }
  return out;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ---------- 5. Import ----------

const started = Date.now();
const countPublished = () => get<{ n: number }>("SELECT COUNT(*) AS n FROM fiches WHERE status = 'published'")?.n ?? 0;
db();
const before = countPublished();
let elements: El[];
try {
  elements = await fetchOsm();
} catch (e) {
  // Mise à jour impossible (serveurs OpenStreetMap indisponibles) : les administrateurs sont prévenus, rien n'est modifié.
  if (sync && !dryRun) {
    await notifyAdmins('Mise à jour des entreprises interrompue', `La mise à jour mensuelle depuis OpenStreetMap n'a pas pu télécharger les données :\n\n${String((e as Error)?.message ?? e).slice(0, 500)}\n\nAucune fiche n'a été modifiée. Relancer plus tard : npm run -s db:maj (journal : data/osm-maj.log).`).catch(() => {});
  }
  throw e;
}
console.log(`${elements.length} objets OSM`);

type Candidate = { ref: string; el: El; category: string; lat: number; lng: number };
const candidates: Candidate[] = [];
const seen = new Set<string>();
for (const el of elements) {
  const t = el.tags ?? {};
  const category = categorize(t);
  const lat = el.lat ?? el.center?.lat;
  const lng = el.lon ?? el.center?.lon;
  if (!category || lat == null || lng == null || !t.name) continue;
  if (t.disused || t['disused:shop'] || t.abandoned) continue;
  // Fiches « détaillées » uniquement : au moins des horaires ou un moyen de contact.
  const detailed = t.opening_hours || t.phone || t['contact:phone'] || t.email || t['contact:email'] || t['contact:facebook'] || t['contact:instagram'];
  if (!detailed) continue;
  const dedupe = `${t.name.toLowerCase()}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
  if (seen.has(dedupe)) continue;
  seen.add(dedupe);
  candidates.push({ ref: `${el.type}/${el.id}`, el, category, lat, lng });
}
console.log(`${candidates.length} établissements retenus`);

// Géocodage inverse de tous les établissements : la commune officielle (BAN) prime sur le champ libre addr:city d'OSM.
const geo = await reverseGeocode(candidates.map((c) => ({ key: c.ref.replace('/', '_'), lat: c.lat, lng: c.lng })));

// Points trop loin d'une adresse : commune qui contient le point.
for (const c of candidates) {
  const key = c.ref.replace('/', '_');
  if (geo.get(key)?.city) continue;
  const m = await communeAt(c.lat, c.lng);
  if (m) geo.set(key, { street: geo.get(key)?.street ?? '', postcode: m.postcode, city: m.city });
}

// Fiches que l'import ne touche jamais : Pro ou Premium en cours, ou revendiquées par un propriétaire.
const protectedRow = (r: { owner_id: number | null; certified: number }) => Boolean(r.owner_id) || Boolean(r.certified);
const existingOf = (ref: string) => get<{ id: number; owner_id: number | null; certified: number; status: string; reject_reason: string }>(
  `SELECT id, owner_id, ${CERTIFIED_SQL} AS certified, status, reject_reason FROM fiches WHERE source = 'osm' AND source_ref = ?`, ref);
// Rapprochement par nom et position : un commerce redessiné dans OSM change d'identifiant (nœud → bâtiment), et une
// fiche créée à la main ou revendiquée peut déjà exister sous un autre identifiant. Même nom (sans accents ni
// ponctuation) à moins de 250 m, ou même nom et même téléphone dans un rayon de 3 km = même établissement.
const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const dist = (a: { lat: number | null; lng: number | null }, lat: number, lng: number) =>
  a.lat == null || a.lng == null ? Infinity : Math.hypot((a.lat - lat) * 111_000, (a.lng - lng) * 111_000 * Math.cos((lat * Math.PI) / 180));
const digits = (p: string) => (p ?? '').replace(/\D/g, '').slice(-9);
type Row = { id: number; name: string; city: string; phone: string; siret: string; lat: number | null; lng: number | null; source: string; source_ref: string; owner_id: number | null; certified: number; status: string; reject_reason: string };
const rows = all<Row>(`SELECT id, name, city, phone, siret, lat, lng, source, source_ref, owner_id, ${CERTIFIED_SQL} AS certified, status, reject_reason FROM fiches`);
const byName = new Map<string, Row[]>();
for (const r of rows) { const k = norm(r.name); if (k) byName.set(k, [...(byName.get(k) ?? []), r]); }
const twinOf = (name: string, lat: number, lng: number, phone = '', exceptId = 0) => (byName.get(norm(name)) ?? []).filter((r) => {
  if (r.id === exceptId) return false;
  const d = dist(r, lat, lng);
  return d < 250 || (d < 3000 && digits(phone).length === 9 && digits(phone) === digits(r.phone));
});
// Établissements encore présents dans OSM (quels que soient leurs horaires ou contacts), hors « disused » / « abandoned ».
const alive = new Set(elements.filter((e) => e.tags?.name && !e.tags.disused && !e.tags['disused:shop'] && !e.tags.abandoned).map((e) => `${e.type}/${e.id}`));
let created = 0, updated = 0, skipped = 0, republished = 0, rematched = 0, duplicatesSkipped = 0;
const createdNames: string[] = [];
const republishedNames: string[] = [];
let guard = false;

tx(() => {
  for (const c of candidates) {
    const t = c.el.tags;
    const g = geo.get(c.ref.replace('/', '_'));
    const street = t['addr:street'] ? [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ') : g?.street ?? '';
    const city = g?.city || cleanCity(t['addr:city'] ?? '');
    const postcode = g?.postcode || (/^\d{5}$/.test(t['addr:postcode'] ?? '') ? t['addr:postcode'] : '');
    const phone = first(t.phone || t['contact:phone'] || t['contact:mobile']);
    const email = first(t.email || t['contact:email']);
    const hoursRaw = t.opening_hours ?? '';
    const hours = parseOsmHours(hoursRaw);

    const data: FicheInput = {
      name: t.name.trim(),
      kind: 'organization',
      category: c.category,
      short_desc: shortDesc(t, c.category, city),
      description: description(t, t.name.trim(), c.category, street, city),
      street, postcode, city,
      lat: c.lat, lng: c.lng,
      phone: phoneValid(phone) ? phone : '',
      email: emailValid(email) ? email : '',
      website: '', // le site internet est réservé à l'abonnement Pro
      siret: t['ref:FR:SIRET'] ?? '',
      hours,
      hours_note: hoursRaw && !hours ? `Horaires : ${hoursRaw}` : /PH/.test(hoursRaw) ? 'Horaires susceptibles de varier les jours fériés.' : '',
      socials: socials(t),
      features: features(t),
      logo: '',
      photos: [],
    };

    let existing = existingOf(c.ref);
    if (!existing) {
      // Pas d'identifiant connu : établissement déjà présent sous un autre identifiant ou créé à la main ?
      const twins = twinOf(data.name, c.lat, c.lng, data.phone);
      // Même SIRET qu'une fiche existante (étiquette ref:FR:SIRET d'OSM) : même établissement.
      if (data.siret) for (const r of rows) if (r.siret === data.siret && !twins.includes(r)) twins.push(r);
      if (twins.some((r) => r.source !== 'osm' || protectedRow(r))) { duplicatesSkipped++; continue; }
      const osmTwin = twins.find((r) => r.source === 'osm' && !alive.has(r.source_ref));
      if (osmTwin) {
        // Même fiche, nouvel identifiant OSM : on la reprend (pas de doublon, et elle n'est pas dépubliée).
        if (!dryRun) run('UPDATE fiches SET source_ref = ? WHERE id = ?', c.ref, osmTwin.id);
        osmTwin.source_ref = c.ref;
        rematched++;
        existing = { id: osmTwin.id, owner_id: osmTwin.owner_id, certified: osmTwin.certified, status: osmTwin.status, reject_reason: osmTwin.reject_reason };
      }
    }
    if (existing) {
      // Fiche revendiquée ou Pro / Premium : elle appartient à son propriétaire, on n'écrase plus ses données.
      if (protectedRow(existing)) { skipped++; continue; }
      if (dryRun) { updated++; continue; }
      // SIRET déjà connu (vérifié au répertoire SIRENE, saisi par l'admin) : gardé ; celui d'OSM ne sert qu'à défaut.
      data.siret = get<{ siret: string }>('SELECT siret FROM fiches WHERE id = ?', existing.id)?.siret || data.siret;
      updateFiche(existing.id, data);
      updated++;
      // Disparue lors d'une mise à jour précédente, de nouveau dans OSM : republiée.
      if (existing.status === 'unpublished' && existing.reject_reason === GONE_REASON) { setStatus(existing.id, 'published'); republished++; republishedNames.push(`${data.name} (${data.city || '?'})`); }
    } else {
      created++;
      createdNames.push(`${data.name} (${data.city || '?'})`);
      if (dryRun) continue;
      const { id } = createFiche(data, { ownerId: null, status: 'published', source: 'osm', sourceRef: c.ref });
      setStatus(id, 'published');
    }
  }
});

// ---------- 6. Établissements disparus (mise à jour --sync) ----------

let removed: { id: number; name: string; city: string }[] = [];
let dupRemoved: { id: number; name: string; city: string }[] = [];
let sir: SireneSyncResult = { attached: [], refreshed: 0, closed: [], failed: 0 };
const sireneClosed: { id: number; name: string; city: string }[] = [];
const flagged: { id: number; name: string; city: string }[] = [];
if (sync) {
  // Répertoire SIRENE : SIRET ajouté aux fiches qui n'en ont pas (quelle que soit leur formule), données rafraîchies.
  sir = await syncSirene({ dryRun, log: (m) => console.log(m) });
  // Fiches dont le SIRET est connu. SIRENE active : gardée même absente d'OSM. SIRENE fermé : dépubliée seulement si
  // l'établissement a aussi disparu d'OSM (les deux sources concordent) ; sinon listée « à vérifier ».
  const aliveRefs = new Set([...candidates.map((c) => c.ref), ...alive]);
  type S = { id: number; name: string; city: string; source: string; source_ref: string; status: string; reject_reason: string; owner_id: number | null; certified: number; active: number | null };
  const withSiret = all<S>(`SELECT id, name, city, source, source_ref, status, reject_reason, owner_id, ${CERTIFIED_SQL} AS certified, CASE WHEN json_valid(sirene) THEN json_extract(sirene, '$.active') END AS active FROM fiches WHERE siret <> '' AND sirene <> ''`);
  const sireneActive = new Set(withSiret.filter((r) => r.active === 1).map((r) => r.id));
  for (const r of withSiret) {
    if (r.active === 0 && r.status === 'published') {
      if (!protectedRow(r) && r.source === 'osm' && !aliveRefs.has(r.source_ref)) sireneClosed.push(r);
      else flagged.push(r);
    } else if (r.active === 1 && r.status === 'unpublished' && (r.reject_reason === GONE_REASON || r.reject_reason === CLOSED_REASON)) {
      republished++; republishedNames.push(`${r.name} (${r.city})`);
      if (!dryRun) setStatus(r.id, 'published');
    }
  }
  if (!dryRun) tx(() => { for (const r of sireneClosed) setStatus(r.id, 'unpublished', CLOSED_REASON); });
  const closedIds = new Set(sireneClosed.map((r) => r.id));
  // Toujours présentes dans OSM (même sans horaires ni contact) : pas des disparitions.
  const kept = new Set([...candidates.map((c) => c.ref), ...alive]);
  // Réparation : fiches dépubliées à tort par une mise à jour précédente alors qu'elles sont toujours dans OSM.
  for (const r of rows.filter((x) => x.status === 'unpublished' && x.reject_reason === GONE_REASON && kept.has(x.source_ref))) {
    republished++; republishedNames.push(`${r.name} (${r.city})`);
    if (!dryRun) setStatus(r.id, 'published');
  }
  // Réparation : établissement recréé sous un nouvel identifiant OSM alors que son ancienne fiche avait été dépubliée
  // comme « disparue ». L'ancienne fiche (adresse web d'origine, historique) reprend le nouvel identifiant et est
  // republiée ; la fiche recréée est dépubliée comme doublon.
  for (const r of all<Row>(`SELECT id, name, city, phone, siret, lat, lng, source, source_ref, owner_id, ${CERTIFIED_SQL} AS certified, status, reject_reason FROM fiches WHERE source = 'osm' AND status = 'published'`)) {
    if (protectedRow(r) || r.lat == null || r.lng == null) continue;
    const old = twinOf(r.name, r.lat, r.lng, r.phone, r.id).find((t) => t.source === 'osm' && t.status === 'unpublished' && t.reject_reason === GONE_REASON && t.id < r.id);
    if (!old) continue;
    republished++; republishedNames.push(`${old.name} (${old.city})`);
    dupRemoved.push(r);
    old.status = 'published';
    if (!dryRun) tx(() => {
      run("UPDATE fiches SET source_ref = '' WHERE id = ?", r.id);
      run('UPDATE fiches SET source_ref = ? WHERE id = ?', r.source_ref, old.id);
      setStatus(old.id, 'published');
      setStatus(r.id, 'unpublished', DUP_REASON);
    });
  }
  const swapped = new Set(dupRemoved.map((r) => r.id));
  // Doublons créés par l'import face à une fiche manuelle, revendiquée ou Pro / Premium (même nom à moins de 250 m, ou
  // même téléphone) : dépubliés, la fiche d'origine est gardée. Deux établissements OSM présents ne sont jamais fusionnés
  // (magasins distincts d'une même enseigne).
  for (const r of all<Row>(`SELECT id, name, city, phone, siret, lat, lng, source, source_ref, owner_id, ${CERTIFIED_SQL} AS certified, status, reject_reason FROM fiches WHERE source = 'osm' AND status = 'published'`)) {
    if (protectedRow(r) || r.lat == null || r.lng == null || swapped.has(r.id)) continue;
    const keeper = twinOf(r.name, r.lat, r.lng, r.phone, r.id).find((t) => t.status === 'published' && (t.source !== 'osm' || protectedRow(t)));
    if (keeper) dupRemoved.push(r);
  }
  if (!dryRun) tx(() => { for (const r of dupRemoved) if (!swapped.has(r.id)) setStatus(r.id, 'unpublished', DUP_REASON); });
  const published = all<{ id: number; name: string; city: string; source_ref: string; owner_id: number | null; certified: number }>(
    `SELECT id, name, city, source_ref, owner_id, ${CERTIFIED_SQL} AS certified FROM fiches WHERE source = 'osm' AND status = 'published'`);
  const dupIds = new Set(dupRemoved.map((r) => r.id));
  // Absente d'OSM mais ouverte au répertoire SIRENE : gardée en ligne.
  const gone = published.filter((r) => !kept.has(r.source_ref) && !protectedRow(r) && !dupIds.has(r.id) && !closedIds.has(r.id) && !sireneActive.has(r.id));
  // Pro, Premium ou revendiquées absentes d'OSM : laissées en ligne, comptées comme protégées.
  skipped += published.filter((r) => !kept.has(r.source_ref) && protectedRow(r)).length;
  if (published.length && candidates.length < published.length * MIN_RATIO) {
    guard = true;
    console.warn(`Réponse OSM incomplète (${candidates.length} établissements pour ${published.length} fiches publiées) : aucune fiche dépubliée.`);
  } else {
    removed = gone;
    if (!dryRun) tx(() => { for (const r of gone) setStatus(r.id, 'unpublished', GONE_REASON); });
  }
  invalidateStats();
}

const total = get<{ n: number }>("SELECT COUNT(*) AS n FROM fiches WHERE source = 'osm'")!.n;
const summary = `${created} créées, ${updated} mises à jour (dont ${rematched} au nouvel identifiant OSM), ${republished} republiées, ${removed.length} dépubliées (disparues d'OSM), ${sireneClosed.length} dépubliées (fermées au répertoire SIRENE), ${flagged.length} fermées au répertoire à vérifier, ${sir.attached.length} SIRET ajoutés, ${dupRemoved.length} doublons dépubliés, ${duplicatesSkipped} déjà présentes non recréées, ${skipped} protégées (revendiquées, Pro ou Premium) · ${total} fiches OSM en base.`;
console.log(`${dryRun ? 'Simulation (rien n\'est modifié) : ' : 'Terminé : '}${summary}`);
if (dryRun) {
  if (createdNames.length) console.log(`\nÀ ajouter :\n  ${createdNames.join('\n  ')}`);
  if (republishedNames.length) console.log(`\nÀ republier :\n  ${republishedNames.join('\n  ')}`);
  if (sir.attached.length) console.log(`\nSIRET à ajouter :\n  ${sir.attached.map((r) => `${r.name} (${r.city}) #${r.id}`).join('\n  ')}`);
  if (sireneClosed.length) console.log(`\nFermées au répertoire SIRENE, à dépublier :\n  ${sireneClosed.map((r) => `${r.name} (${r.city}) #${r.id}`).join('\n  ')}`);
  if (sir.successors.length) console.log(`\nChangements d'enseigne probables (à vérifier) :\n  ${sir.successors.map((r) => `${r.name} (${r.city}) #${r.id} → ${r.now}`).join('\n  ')}`);
  if (flagged.length) console.log(`\nFermées au répertoire SIRENE mais gardées en ligne (à vérifier) :\n  ${flagged.map((r) => `${r.name} (${r.city}) #${r.id}`).join('\n  ')}`);
  if (dupRemoved.length) console.log(`\nDoublons à dépublier :\n  ${dupRemoved.map((r) => `${r.name} (${r.city}) #${r.id}`).join('\n  ')}`);
  if (removed.length) console.log(`\nÀ dépublier :\n  ${removed.map((r) => `${r.name} (${r.city}) #${r.id}`).join('\n  ')}`);
} else {
  run('INSERT INTO audit (user_id, action, target) VALUES (NULL, ?, ?)', sync ? 'import-osm-maj' : 'import-osm', `${created}+${updated}-${removed.length}`);
  // Compte rendu aux administrateurs après chaque mise à jour mensuelle (même sans changement).
  if (sync) {
    const m = osmRefreshReport({
      created, updated, removed: removed.length, duplicates: dupRemoved.length, republished,
      sireneAttached: sir.attached.length, sireneClosed: sireneClosed.length, sireneFailed: sir.failed,
      sireneClosedList: sireneClosed.slice(0, 100).map((r) => `${r.name} (${r.city})`),
      flagged: flagged.map((r) => ({ id: r.id, name: r.name, city: r.city })),
      successors: sir.successors.map((r) => ({ id: r.id, name: r.name, city: r.city, now: r.now })), protectedCount: skipped, published: countPublished(), before,
      minutes: Math.round((Date.now() - started) / 60000), guard,
      createdList: createdNames.slice(0, 100), removedList: removed.slice(0, 100).map((r) => `${r.name} (${r.city})`), duplicatesList: dupRemoved.slice(0, 100).map((r) => `${r.name} (${r.city})`), republishedList: republishedNames.slice(0, 100),
    });
    await notifyAdmins(m.subject, m.content).catch((e) => console.warn(`Email non envoyé : ${(e as Error).message}`));
  }
}
