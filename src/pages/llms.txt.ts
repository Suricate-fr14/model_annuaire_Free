import type { APIRoute } from 'astro';
import { SITE, ENV, CITY } from '../config';
import { universeCounts, stats } from '../lib/fiches';
import { universeUrl } from '../lib/taxonomy';

// llms.txt : présentation du site pour les assistants IA (format llmstxt.org), générée depuis les données réelles.
export const GET: APIRoute = () => {
  const s = stats();
  const lines = [
    `# ${SITE.fullName}`,
    '',
    `> ${SITE.tagline}. ${s.total} établissements publiés, avec adresse, horaires d'ouverture, coordonnées et itinéraire.`,
    '',
    `Annuaire local ${CITY.of} : chaque fiche est vérifiée par l'équipe avant publication. Les professionnels peuvent créer ou revendiquer gratuitement leur fiche.`,
    '',
    '## Univers',
    '',
    ...universeCounts().filter((u) => u.count > 0).map((u) => `- [${u.name}](${ENV.siteUrl}${universeUrl(u)}) : ${u.description}`),
    '',
    '## Villes',
    '',
    ...s.cities.slice(0, 30).map((c) => `- [${c.city}](${ENV.siteUrl}/ville/${c.city_slug}) : ${c.n} établissements`),
    '',
    '## Pages utiles',
    '',
    `- [Tarifs des formules Pro et Premium](${ENV.siteUrl}/tarifs)`,
    `- [Créer ma fiche](${ENV.siteUrl}/creer-ma-fiche)`,
    `- [Sources et données](${ENV.siteUrl}/sources-et-donnees)`,
    '',
  ];
  return new Response(lines.join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
};
