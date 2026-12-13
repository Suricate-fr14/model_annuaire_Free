// Textes éditoriaux des catégories les plus recherchées (page 1, sans filtre de ville), rédigés d'après les guides
// d'optimisation de contenu SignalRank (expressions et sujets attendus par Google sur la requête visée).
// Format : « ## » intertitre, « ### » sous-intertitre, « - » élément de liste, ligne vide = nouveau paragraphe.
// Aucun tarif chiffré ni avis inventé : des repères généraux pour choisir et préparer sa demande.

export interface CategoryEditorial {
  /** H1 de la page, formulé comme la recherche visée (sinon : nom de la catégorie). */
  h1?: string;
  text: string;
}

// À remplir pour la ville de l'annuaire (exemple dans le dépôt Annuaire_caen).
export const CATEGORY_EDITORIAL: Record<string, CategoryEditorial> = {};
