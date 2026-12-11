/*
 * POST /api/dossiers/:id/edit : modification d'un dossier déjà envoyé, par le candidat lui-même.
 * Le candidat prouve qu'il est le titulaire du dossier avec l'identifiant qui lui a été remis à l'envoi
 * (10 caractères tirés au hasard, conservé seulement sous forme d'empreinte).
 *
 * 1. { code, fields, keep: [{ field, index }], files: [{ field, name, size }] }
 *    keep : pièces déjà envoyées à conserver ; files : nouvelles pièces. Rien n'est encore changé :
 *    la modification est mise de côté (pendingEdit) et la réponse a la même forme qu'à la création
 *    (jeton d'envoi, et adresses signées avec R2), plus `added` : le rang attribué à chaque nouvelle pièce.
 * 2. Les nouvelles pièces sont envoyées comme à la création (R2 en direct, sinon par morceaux).
 * 3. { code, finish: true } + en-tête X-Upload-Token : vérifie que les nouvelles pièces sont arrivées,
 *    applique la modification, supprime les pièces retirées et prévient le candidat par e-mail.
 *
 * Les nouvelles pièces reçoivent des rangs jamais utilisés pour ce dossier : tant que l'étape 3 n'a pas eu lieu,
 * le dossier et ses pièces restent exactement ceux d'avant. Une modification abandonnée est effacée par le
 * nettoyage quotidien (api/cron/cleanup.js).
 * Date limite : EDIT_DEADLINE si elle est posée, sinon DEADLINE (la même que pour les nouvelles candidatures).
 */
import { logEvent } from "../../../lib/auth.js";
import { sendEditNotice } from "../../../lib/email.js";
import { blockedResponse, strike } from "../../../lib/guard.js";
import { validateFields } from "../../../lib/validate.js";
import { indexPerson, resolveCurrent } from "../../../lib/doublons.js";
import {
  CHUNK_BYTES, ID_RE, MAX_FILES_PER_FIELD, MIME, USE_R2, checkFile, checkFileCounts, codeHash, deletePaths, editPath, fail, filePath, json,
  missingParts, newToken, normalizeCode, orphanPaths, readJSON, recordPath, safeEqual, segments, signedUrl, tokenHash, writeJSON,
} from "../../../lib/common.js";
import "../../../maquettes/shared/ecoles-fermees.js";

const EDIT_TTL = 3 * 3600 * 1000; // temps laissé pour envoyer les nouvelles pièces (les adresses signées valent 2 heures)
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => a.field === b.field && a.index === b.index;

export default {
  async fetch(req) {
    if (req.method !== "POST") return fail("Méthode non autorisée.", 405);
    // Fermeture générale (maquettes/shared/ecoles-fermees.js) : plus de modification des dossiers envoyés.
    if (globalThis.ZTF_CANDIDATURES_CLOSES) {
      return json({ error: "Les candidatures sont closes : les dossiers ne peuvent plus être modifiés.", error_en: "Applications are closed: submitted applications can no longer be edited." }, 403);
    }
    const blocked = await blockedResponse(req); if (blocked) return blocked;
    const id = segments(req)[2];
    let body;
    try { body = await req.json(); } catch { return fail("Requête illisible."); }

    // Même réponse, après la même attente, que le numéro de dossier ou l'identifiant soit faux : rien à deviner.
    // Chaque échec compte comme un identifiant inconnu « Déjà inscrit ? » pour le blocage des IP frauduleuses (lib/guard.js).
    // Un ancien dossier relié (doublon) mène au dossier de référence ; l'identifiant d'un ancien dossier y est accepté.
    const found = ID_RE.test(id || "") ? await readJSON(recordPath(id)) : null;
    const d = found && (await resolveCurrent(found));
    const code = normalizeCode(body.code);
    const okCode = d && code.length === 10 && [d.lookupHash, ...(d.aliasHashes || [])].filter(Boolean).some((h) => safeEqual(codeHash(code), h));
    if (!d || d.status !== "soumis" || !d.lookupHash || !okCode) {
      await wait(700);
      return (await strike(req, "lookup", (key, reason) => logEvent(null, "adresse IP bloquée", key, reason)))
        || fail("Identifiant ou numéro de dossier incorrect.", 404);
    }
    return body.finish ? finish(req, d) : start(body, d);
  },
};

async function start(body, d) {
  const deadline = process.env.EDIT_DEADLINE || process.env.DEADLINE;
  if (deadline && Date.now() > new Date(deadline).getTime()) return fail("La date limite de modification des dossiers est dépassée.", 403);

  const { fields, errors } = validateFields(body.fields || {});

  const keep = Array.isArray(body.keep) ? body.keep : [];
  const kept = d.files.filter((f) => keep.some((k) => String(k.field) === f.field && Number(k.index) === f.index));

  // Rangs neufs : au-delà de tous ceux déjà attribués à ce dossier (y compris par une modification abandonnée).
  let next = Math.max(d.nextIndex || 0, MAX_FILES_PER_FIELD, ...d.files.map((f) => f.index + 1));
  const added = [];
  for (const raw of (Array.isArray(body.files) ? body.files : []).slice(0, 3 * MAX_FILES_PER_FIELD)) {
    const f = checkFile({ ...raw, index: next }, errors, Infinity);
    if (f) { added.push(f); next++; }
  }
  const files = [...kept, ...added];
  checkFileCounts(files, errors);
  if (errors.length) return json({ error: "Dossier incomplet ou invalide.", details: errors }, 422);

  const token = newToken(), now = new Date().toISOString();
  const changed = Object.keys(fields).filter((k) => JSON.stringify(fields[k]) !== JSON.stringify(d.fields[k]));
  d.nextIndex = next;
  d.pendingEdit = { tokenHash: tokenHash(token), createdAt: now, fields, files, changed };
  await writeJSON(recordPath(d.id), d);
  await writeJSON(editPath(d.id), { createdAt: now });

  const ids = added.map((f) => ({ field: f.field, index: f.index }));
  if (USE_R2) {
    const uploads = await Promise.all(added.map(async (f) => ({
      field: f.field, index: f.index, contentType: MIME[f.ext], url: await signedUrl(filePath(d.id, f.field, f.index), "PUT", 7200),
    })));
    return json({ id: d.id, token, added: ids, uploads }, 201);
  }
  return json({ id: d.id, token, added: ids, chunkSize: CHUNK_BYTES }, 201);
}

async function finish(req, d) {
  const p = d.pendingEdit;
  if (!p) return fail("Aucune modification en cours pour ce dossier.", 409);
  if (tokenHash(req.headers.get("x-upload-token") || "") !== p.tokenHash) return fail("Jeton d'envoi invalide.", 403);
  if (Date.now() - new Date(p.createdAt).getTime() > EDIT_TTL) return fail("La modification a expiré : recommencez.", 410);

  const added = p.files.filter((f) => !d.files.some((g) => same(f, g)));
  const missing = await missingParts(d.id, added);
  if (missing.length) return json({ error: "Des fichiers ne sont pas arrivés en entier.", missing }, 409);

  const removed = d.files.filter((f) => !p.files.some((g) => same(f, g)));
  const previousEmail = d.fields.email;
  d.fields = p.fields;
  d.files = p.files;
  d.updatedAt = new Date().toISOString();
  delete d.pendingEdit;
  const entry = { at: d.updatedAt, changed: p.changed, added: added.map((f) => f.name), removed: removed.map((f) => f.name) };
  entry.email = await sendEditNotice(d, previousEmail);
  d.edits = [...(d.edits || []).slice(-49), entry];
  await writeJSON(recordPath(d.id), d);
  try { await indexPerson(d); } catch (e) { console.error("Index des personnes :", e); }

  // Pièces retirées, et restes d'éventuelles modifications abandonnées.
  await deletePaths([...(await orphanPaths(d.id, d.files)), editPath(d.id)]);
  return json({ id: d.id, updatedAt: d.updatedAt });
}
