/*
 * POST /api/dossiers : enregistre la fiche (sans les fichiers) et renvoie le numéro de dossier
 * et un jeton d'envoi. Avec Cloudflare R2, la réponse contient aussi une adresse signée par fichier :
 * le navigateur y envoie le fichier directement. Sinon, les fichiers arrivent par morceaux.
 * Ensuite, /finalize vérifie que tout est arrivé et valide le dossier.
 * Corps : { fields: {...}, files: [{ field, index, name, size }] }
 */
import { validateFields } from "../../lib/validate.js";
import {
  CHUNK_BYTES, MIME, USE_R2, checkFile, checkFileCounts, fail, filePath, json, newId, newToken, pendingPath, recordPath, signedUrl, tokenHash,
  writeJSON,
} from "../../lib/common.js";
import { blockedResponse, strike } from "../../lib/guard.js";
import { logEvent } from "../../lib/auth.js";
import "../../maquettes/shared/ecoles-fermees.js";

const ECOLES_FERMEES = new Set(globalThis.ZTF_ECOLES_FERMEES || []);

export default {
  async fetch(req) {
    if (req.method !== "POST") return fail("Méthode non autorisée.", 405);

    // Fermeture générale des candidatures (maquettes/shared/ecoles-fermees.js).
    if (globalThis.ZTF_CANDIDATURES_CLOSES) {
      return json({ error: "Les candidatures au Prix d'Excellence ZTF sont closes.", error_en: "Applications for the ZTF Excellence Award are closed." }, 403);
    }

    const deadline = process.env.DEADLINE;
    if (deadline && Date.now() > new Date(deadline).getTime()) return fail("La date limite de candidature est dépassée.", 403);

    // Adresses reconnues comme frauduleuses : avertissement et refus (voir lib/guard.js).
    const blocked = (await blockedResponse(req)) || (await strike(req, "dossier", (key, reason) => logEvent(null, "adresse IP bloquée", key, reason)));
    if (blocked) return blocked;

    let body;
    try { body = await req.json(); } catch { return fail("Requête illisible."); }

    const { fields, errors } = validateFields(body.fields || {});

    // Écoles dont les candidatures sont fermées (maquettes/shared/ecoles-fermees.js).
    // Même schéma bilingue que le blocage IP (error + error_en) : le navigateur choisit selon la langue du formulaire.
    if (fields.school_id && ECOLES_FERMEES.has(fields.school_id)) {
      return json({
        error: "Les candidatures pour cette école sont clôturées.",
        error_en: "Applications for this school are closed.",
      }, 403);
    }

    const files = [];
    for (const raw of Array.isArray(body.files) ? body.files : []) {
      const f = checkFile(raw, errors);
      if (!f) continue;
      if (files.some((g) => g.field === f.field && g.index === f.index)) { errors.push(`${f.field}: fichier en double`); continue; }
      files.push(f);
    }
    checkFileCounts(files, errors);
    if (errors.length) return json({ error: "Dossier incomplet ou invalide.", details: errors }, 422);

    const id = newId(), token = newToken();
    const dossier = { id, status: "en_cours", createdAt: new Date().toISOString(), uploadTokenHash: tokenHash(token), fields, files };
    await writeJSON(recordPath(id), dossier);
    await writeJSON(pendingPath(id), { createdAt: dossier.createdAt });
    if (USE_R2) {
      // Adresses valables 2 heures (connexions lentes) ; /finalize vérifie ensuite la présence et la taille exacte de chaque fichier.
      const uploads = await Promise.all(files.map(async (f) => ({
        field: f.field, index: f.index, contentType: MIME[f.ext], url: await signedUrl(filePath(id, f.field, f.index), "PUT", 7200),
      })));
      return json({ id, token, uploads }, 201);
    }
    return json({ id, token, chunkSize: CHUNK_BYTES }, 201);
  },
};
