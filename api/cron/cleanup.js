/*
 * Tâche planifiée (vercel.json), chaque jour à 03 h 17 UTC, soit 04 h 17 à Yaoundé (UTC+1) :
 * supprime les dossiers dont l'envoi est resté inachevé plus de 48 heures, avec leurs morceaux de fichiers,
 * et annule les modifications de dossier commencées depuis plus de 24 heures sans être terminées
 * (le dossier reste tel qu'il était ; les nouvelles pièces déjà reçues sont effacées).
 * Vercel appelle cette adresse avec l'en-tête Authorization: Bearer $CRON_SECRET.
 */
import { deletePaths, editPath, fail, json, listAll, orphanPaths, readJSON, recordPath, safeEqual, writeJSON } from "../../lib/common.js";

export default {
  async fetch(req) {
    const secret = process.env.CRON_SECRET;
    const given = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!secret || !given || !safeEqual(given, secret)) return fail("Accès refusé.", 401);

    const limit = Date.now() - 48 * 3600 * 1000;
    const pending = await listAll("en-cours/");
    let removed = 0;
    for (const p of pending) {
      if (new Date(p.uploadedAt).getTime() > limit) continue;
      const id = p.pathname.slice("en-cours/".length);
      const chunks = (await listAll(`fichiers/${id}/`)).map((b) => b.pathname);
      await deletePaths([...chunks, recordPath(id), p.pathname]);
      removed++;
    }

    const editLimit = Date.now() - 24 * 3600 * 1000;
    let editsCancelled = 0;
    for (const p of await listAll("modifs-en-cours/")) {
      if (new Date(p.uploadedAt).getTime() > editLimit) continue;
      const id = p.pathname.slice("modifs-en-cours/".length);
      const d = await readJSON(recordPath(id));
      if (d && d.pendingEdit && new Date(d.pendingEdit.createdAt).getTime() <= editLimit) {
        delete d.pendingEdit;
        await writeJSON(recordPath(id), d);
        editsCancelled++;
      }
      // Une modification relancée entre-temps garde son index ; on ne touche alors à rien.
      if (d && d.pendingEdit) continue;
      await deletePaths([...(d ? await orphanPaths(id, d.files) : []), editPath(id)]);
    }
    console.log(`Dossiers inachevés supprimés : ${removed} ; modifications abandonnées annulées : ${editsCancelled}`);
    return json({ removed, editsCancelled });
  },
};
