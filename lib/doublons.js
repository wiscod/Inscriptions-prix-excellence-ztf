/*
 * Doublons : plusieurs dossiers envoyés par la même personne.
 *
 * Même personne = même nom et prénom (sans accents, ni casse, ni ordre des mots) ET au moins un de :
 * même téléphone, même e-mail, même date de naissance. Le nom seul ne suffit pas (homonymes), le téléphone
 * seul non plus (frères et sœurs qui donnent le numéro d'un parent).
 *
 * Le dossier envoyé le plus récemment devient le dossier de référence ; les autres sont reliés à lui, rien n'est effacé :
 *   ancien dossier     supersededBy: <numéro de référence>, supersededAt   (caché par défaut dans l'administration)
 *   dossier de référence  replaces: [anciens numéros], aliasHashes: [empreintes des anciens identifiants]
 * L'ancien identifiant du candidat continue donc de marcher : « Déjà inscrit ? » et la modification mènent au dossier de référence.
 *
 * Index personnes/<empreinte>.json { ids } : retrouve les dossiers d'une même personne sans relire toutes les fiches
 * (une empreinte par couple nom + téléphone, nom + e-mail, nom + date de naissance).
 */
import { listAll, readJSON, recordPath, tokenHash, writeJSON } from "./common.js";

const MAX_CHAIN = 20;
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
export function nameKey(f) {
  const words = norm(`${f.last_name || ""} ${f.first_name || ""}`).split(/[^a-z0-9]+/).filter(Boolean);
  return words.sort().join(" ");
}
export function phoneKey(f) {
  let d = String(f.phone || "").replace(/\D/g, "");
  const code = String(f.phone_code || "").replace(/\D/g, "");
  if (code && d.startsWith(code) && d.length > 9) d = d.slice(code.length); // indicatif retapé dans le numéro
  return d.length >= 6 ? `${code}-${d}` : "";
}
/** Empreintes de la personne : une par moyen de la reconnaître (vide si le nom manque). */
export function personKeys(d) {
  const f = d.fields || {}, n = nameKey(f);
  if (!n) return [];
  const email = norm(f.email).trim(), birth = String(f.birth_date || "").trim(), phone = phoneKey(f);
  return [phone && `tel:${phone}`, email && `mail:${email}`, birth && `naiss:${birth}`].filter(Boolean)
    .map((k) => tokenHash(`ztf-personne:${n}|${k}`));
}
export const samePerson = (a, b) => {
  const ka = new Set(personKeys(a));
  return personKeys(b).some((k) => ka.has(k));
};
const personPath = (hash) => `personnes/${hash}.json`;
const when = (d) => Date.parse(d.submittedAt || d.createdAt || 0) || 0;
const uniq = (a) => [...new Set(a.filter(Boolean))];

/** Ajoute le dossier à l'index des personnes ; renvoie les autres numéros déjà notés pour la même personne. */
export async function indexPerson(d) {
  const others = new Set();
  for (const k of personKeys(d)) {
    const p = personPath(k), cur = (await readJSON(p)) || { ids: [] };
    cur.ids.forEach((id) => id !== d.id && others.add(id));
    if (!cur.ids.includes(d.id)) { cur.ids.push(d.id); await writeJSON(p, cur); }
  }
  return [...others];
}

/** Suit les liens supersededBy jusqu'au dossier de référence (ou renvoie le dossier lui-même). */
export async function resolveCurrent(d) {
  const seen = new Set([d.id]);
  for (let i = 0; i < MAX_CHAIN && d.supersededBy && !seen.has(d.supersededBy); i++) {
    const next = await readJSON(recordPath(d.supersededBy));
    if (!next) break;
    seen.add(next.id); d = next;
  }
  return d;
}

/**
 * Relie des dossiers à `ref` (le dossier de référence). `olds` : fiches déjà lues. Un ancien dossier qui était lui-même
 * une référence lui transmet ses propres anciens dossiers et identifiants. Écrit les fiches modifiées.
 */
export async function linkTo(ref, olds, by = "") {
  const now = new Date().toISOString();
  olds = olds.filter((o) => o && o.id !== ref.id);
  if (!olds.length) return [];
  const moved = [];
  for (const o of olds) {
    for (const id of o.replaces || []) {
      if (id === ref.id || olds.some((x) => x.id === id)) continue;
      const x = await readJSON(recordPath(id));
      if (x) { x.supersededBy = ref.id; await writeJSON(recordPath(id), x); moved.push(id); }
    }
    ref.replaces = uniq([...(ref.replaces || []), o.id, ...(o.replaces || [])]);
    ref.aliasHashes = uniq([...(ref.aliasHashes || []), o.lookupHash, ...(o.aliasHashes || [])]);
    delete o.replaces; delete o.aliasHashes;
    o.supersededBy = ref.id; o.supersededAt = now;
    if (by) o.supersededByUser = by;
    await writeJSON(recordPath(o.id), o);
  }
  ref.replaces = ref.replaces.filter((id) => id !== ref.id);
  delete ref.supersededBy; delete ref.supersededAt; delete ref.supersededByUser;
  await writeJSON(recordPath(ref.id), ref);
  return [...olds.map((o) => o.id), ...moved];
}

/** Défait le lien d'un ancien dossier : il redevient un dossier à part entière (et son identifiant ne mène plus qu'à lui). */
export async function unlink(old) {
  const refId = old.supersededBy;
  delete old.supersededBy; delete old.supersededAt; delete old.supersededByUser;
  old.notDuplicateOf = uniq([...(old.notDuplicateOf || []), refId]);
  await writeJSON(recordPath(old.id), old);
  const ref = refId && (await readJSON(recordPath(refId)));
  if (ref) {
    ref.replaces = (ref.replaces || []).filter((id) => id !== old.id);
    ref.aliasHashes = (ref.aliasHashes || []).filter((h) => h !== old.lookupHash);
    ref.notDuplicateOf = uniq([...(ref.notDuplicateOf || []), old.id]);
    if (!ref.replaces.length) { delete ref.replaces; delete ref.aliasHashes; }
    await writeJSON(recordPath(ref.id), ref);
  }
  return ref;
}

/** Choisit la référence d'un groupe : le dossier envoyé le plus récemment (à défaut, le plus récent tout court). */
export function pickReference(group) {
  const sent = group.filter((d) => d.status === "soumis");
  return (sent.length ? sent : group).slice().sort((a, b) => when(b) - when(a))[0];
}

/**
 * Après l'envoi d'un dossier : le relie aux dossiers précédents de la même personne (le nouveau devient la référence).
 * Un lien défait à la main (notDuplicateOf) n'est pas refait.
 */
export async function linkOnSubmit(d) {
  const ids = await indexPerson(d);
  const others = [];
  for (const id of ids) {
    const o = await readJSON(recordPath(id));
    if (!o || o.status !== "soumis" || !samePerson(d, o)) continue;
    if ((d.notDuplicateOf || []).includes(o.id) || (o.notDuplicateOf || []).includes(d.id)) continue;
    const cur = await resolveCurrent(o);
    if (cur.id === d.id) continue;
    if (!others.some((x) => x.id === cur.id)) others.push(cur);
  }
  return linkTo(d, others);
}

/**
 * Recherche dans tous les dossiers envoyés les groupes de doublons pas encore reliés.
 * Remplit aussi l'index des personnes pour les dossiers envoyés avant son existence.
 */
export async function scan() {
  const paths = (await listAll("candidatures/")).map((b) => b.pathname);
  const all = [];
  for (let i = 0; i < paths.length; i += 25) all.push(...(await Promise.all(paths.slice(i, i + 25).map((p) => readJSON(p)))).filter(Boolean));
  const sent = all.filter((d) => d.status === "soumis");
  // Union-find sur les empreintes communes.
  const parent = new Map(sent.map((d) => [d.id, d.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const byKey = new Map();
  const index = new Map();
  for (const d of sent) for (const k of personKeys(d)) {
    (index.get(k) || index.set(k, []).get(k)).push(d.id);
    if (byKey.has(k)) parent.set(find(d.id), find(byKey.get(k))); else byKey.set(k, d.id);
  }
  // Les dossiers déjà reliés sont dans le même groupe que leur référence.
  for (const d of sent) if (d.supersededBy && parent.has(d.supersededBy)) parent.set(find(d.id), find(d.supersededBy));
  const groups = new Map();
  for (const d of sent) { const r = find(d.id); (groups.get(r) || groups.set(r, []).get(r)).push(d); }
  const out = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const ref = pickReference(g.filter((d) => !d.supersededBy).length ? g.filter((d) => !d.supersededBy) : g);
    const pending = g.filter((d) => d.id !== ref.id && d.supersededBy !== ref.id && !(d.notDuplicateOf || []).includes(ref.id) && !(ref.notDuplicateOf || []).includes(d.id));
    if (!pending.length) continue;
    const brief = (d) => ({ id: d.id, submittedAt: d.submittedAt, createdAt: d.createdAt, fields: { last_name: d.fields.last_name, first_name: d.fields.first_name,
      phone_code: d.fields.phone_code, phone: d.fields.phone, email: d.fields.email, birth_date: d.fields.birth_date, institution_name: d.fields.institution_name,
      level: d.fields.level }, files: d.files.length, linked: d.supersededBy === ref.id });
    out.push({ reference: brief(ref), others: g.filter((d) => d.id !== ref.id).sort((a, b) => when(b) - when(a)).map(brief), pending: pending.map((d) => d.id) });
  }
  // Index : écrit seulement ce qui manque.
  await Promise.all([...index].map(async ([k, ids]) => {
    const cur = (await readJSON(personPath(k))) || { ids: [] };
    const next = uniq([...cur.ids, ...ids]);
    if (next.length !== cur.ids.length) await writeJSON(personPath(k), { ids: next });
  }));
  out.sort((a, b) => when(b.reference) - when(a.reference));
  return { groups: out, scanned: sent.length };
}
