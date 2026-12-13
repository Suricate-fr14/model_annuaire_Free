// Rattachement des fiches au répertoire SIRENE, sans la mise à jour OpenStreetMap (premier passage, ou à la demande).
// Usage : npm run db:siret               SIRET ajouté aux fiches qui n'en ont pas (correspondance sûre), données rafraîchies
//         npm run db:siret -- --dry-run  montre les fiches qui recevraient un SIRET, sans rien modifier
// La mise à jour mensuelle (npm run db:maj) fait ce rattachement automatiquement.
import { db } from '../src/lib/db.ts';
import { syncSirene } from '../src/lib/sireneSync.ts';

const dryRun = process.argv.includes('--dry-run');
db();
const r = await syncSirene({ dryRun, log: (m) => console.log(m) });
console.log(`${dryRun ? 'Simulation : ' : ''}${r.attached.length} SIRET ajoutés, ${r.replaced.length} SIRET fermés remplacés par l'établissement actif, ${r.refreshed} fiches vérifiées, ${r.closed.length} établissements fermés au répertoire, ${r.failed} requêtes en échec.`);
if (dryRun && r.attached.length) console.log(`\nSIRET à ajouter :\n  ${r.attached.map((f) => `${f.name} (${f.city}) #${f.id}`).join('\n  ')}`);
if (r.replaced.length) console.log(`\nSIRET remplacés :\n  ${r.replaced.map((f) => `${f.name} (${f.city}) #${f.id}`).join('\n  ')}`);
if (r.successors.length) console.log(`\nChangements d'enseigne probables (à vérifier) :\n  ${r.successors.map((f) => `${f.name} (${f.city}) #${f.id} → ${f.now}`).join('\n  ')}`);
if (r.closed.length) console.log(`\nFermés au répertoire (dépubliés seulement s'ils disparaissent aussi d'OSM ; sinon à vérifier) :\n  ${r.closed.map((f) => `${f.name} (${f.city}) #${f.id}`).join('\n  ')}`);
