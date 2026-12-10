/*
 * Administration : une seule fonction pour toutes les adresses /api/admin/… (vercel.json les y redirige
 * avec ?route=…), afin de rester sous la limite de fonctions de l'offre gratuite de Vercel.
 *
 *   POST   login                     ouverture de session { username, password }
 *   GET    me                        compte connecté
 *   POST   password                  changer son mot de passe { current, next }
 *   GET    dossiers?offset&limit     liste des dossiers (lecteur : colonnes de la liste seulement)  (lecteur)
 *   GET    dossiers/:id              un dossier complet                       (gestionnaire)
 *   DELETE dossiers/:id              suppression définitive                   (gestionnaire)
 *   GET    files/:id/:field/:index   une pièce jointe                         (gestionnaire)
 *   GET    download/:id?what=complet|pieces   préparer le téléchargement d'un dossier en ZIP (gestionnaire) :
 *                                    liste des pièces (avec liens signés si R2), et la fiche si « complet »
 *   POST   download                  export groupé { ids: [...] (200 au plus), what }  (gestionnaire)
 *   POST   events                    noter une action faite dans le navigateur, ex. export CSV (gestionnaire)
 *   GET    accounts                  liste des comptes                        (administrateur)
 *   POST   accounts                  créer un compte                          (administrateur, ou premier accès)
 *   POST   accounts/:username        { action: reset | disable | enable | role, role }   (administrateur)
 *   GET    invitations               liens d'invitation en attente            (administrateur)
 *   POST   invitations               créer un lien d'invitation { role, note }, 10 comptes au plus (administrateur)
 *   DELETE invitations/:id            annuler un lien d'invitation             (administrateur)
 *   POST   invite                    { token } : vérifier un lien ; { token, username, name, password } : créer son compte
 *   GET    doublons                  dossiers envoyés par une même personne, pas encore reliés   (gestionnaire)
 *   POST   doublons                  { groups: [{ reference, ids }] } : relier les anciens dossiers à la référence (gestionnaire)
 *   POST   doublons/delier           { id } : défaire le lien d'un ancien dossier                 (gestionnaire)
 *   GET    journal                   dernières actions                        (administrateur)
 *   POST   migrate                   recopie Vercel Blob → Cloudflare R2, par lots (en-tête x-migrate-secret = ADMIN_PASSWORD)
 */
import {
  ID_RE, MIME, USE_R2, chunkPath, deletePaths, editPath, fail, filePath, json, listAll, lookupPath, pendingPath, readJSON, readStream, recordPath,
  newToken, safeEqual, signedUrl, tokenHash, writeBytes, writeJSON,
} from "../lib/common.js";
import { get as blobGet, list as blobList } from "@vercel/blob";
import {
  MIN_PASSWORD, ROLES, ROLE_LABELS, USERNAME_RE, hashPassword, listAccounts, logEvent, login, makeToken, publicAccount,
  readAccount, readJournal, requireUser, saveAccount, tempPassword,
} from "../lib/auth.js";
import { ConfigError } from "../lib/auth.js";
import { blockedResponse, strike } from "../lib/guard.js";
import { linkTo, scan, unlink } from "../lib/doublons.js";

const strip = ({ uploadTokenHash, lookupHash, finalTokenHash, codeSealed, pendingEdit, aliasHashes, ...rest }) => rest;
/* Lecteur : la liste seulement. Uniquement les champs des colonnes affichées et des filtres ; pas d'e-mail, de date de
   naissance, d'adresse, de noms de pièces ni d'historique (le nombre de pièces et de modifications suffit à la liste). */
const LIST_FIELDS = ["first_name", "last_name", "phone", "phone_code", "cycle", "level", "field_of_study", "field_of_study_other",
  "institution_name", "school_id", "school_is_new", "average", "average_not_provided"];
const listOnly = (d) => ({
  id: d.id, status: d.status, createdAt: d.createdAt, submittedAt: d.submittedAt, updatedAt: d.updatedAt,
  supersededBy: d.supersededBy, replaces: d.replaces,
  edits: (d.edits || []).map(() => ({})), files: (d.files || []).map(() => ({})),
  fields: Object.fromEntries(LIST_FIELDS.filter((k) => k in (d.fields || {})).map((k) => [k, d.fields[k]])),
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const logBlock = (key, reason) => logEvent(null, "adresse IP bloquée", key, reason);
async function body(req) { try { return await req.json(); } catch { return {}; } }
/* Invitations : lien sans date limite, pour 10 comptes au plus (annulable à tout moment), qui permet à chacun de créer
   lui-même son compte avec le rôle choisi par l'administrateur. Seule l'empreinte du jeton est gardée (invitations/<empreinte>.json). */
const INVITE_USES = 10;
// Les liens créés avant le 1er décembre 2026 portaient une date limite : elle reste respectée.
const expired = (inv) => !!inv.expiresAt && Date.parse(inv.expiresAt) < Date.now();
const HASH_RE = /^[0-9a-f]{64}$/;
const invitePath = (hash) => `invitations/${hash}.json`;
async function readInvite(token) {
  const t = String(token || "");
  if (t.length < 20 || t.length > 100) return null;
  const hash = tokenHash("ztf-invitation:" + t);
  const inv = await readJSON(invitePath(hash));
  if (!inv) return null;
  if (expired(inv)) { await deletePaths([invitePath(hash)]); return null; }
  return { hash, inv };
}
const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;
/** Ce qu'il faut au navigateur pour mettre un dossier dans un ZIP : la fiche (ou juste le nom) et chaque pièce. */
async function downloadItem(d, what, ttl) {
  const files = await Promise.all(d.files.map(async (f) => ({
    field: f.field, index: f.index, name: f.name, size: f.size, ext: f.ext,
    // R2 : lien signé lu directement par le navigateur (règle CORS GET du bucket) ; Vercel Blob : via files/….
    url: USE_R2 ? await signedUrl(filePath(d.id, f.field, f.index), "GET", ttl, { "response-content-type": "application/octet-stream" }) : undefined,
  })));
  const dossier = what === "complet" ? strip(d) : { id: d.id, fields: { first_name: d.fields.first_name, last_name: d.fields.last_name } };
  return { dossier, files };
}

export default {
  async fetch(req) {
    const url = new URL(req.url);
    const route = (url.searchParams.get("route") || url.pathname.replace(/^\/api\/admin\/?/, "")).replace(/^\/+|\/+$/g, "");
    const seg = route.split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;
    try {
      /* ---------- Session ---------- */
      if (seg[0] === "login" && m === "POST") {
        const blocked = await blockedResponse(req); if (blocked) return blocked;
        const b = await body(req);
        const res = await login(b.username, b.password);
        if (!res) {
          await wait(700); // ralentit les essais de mots de passe
          await logEvent({ username: String(b.username || "").slice(0, 40) }, "connexion refusée");
          const nowBlocked = await strike(req, "login", logBlock);
          return nowBlocked || fail("Identifiant ou mot de passe incorrect.", 401);
        }
        await logEvent(res.user, res.user.bootstrap ? "premier accès" : "connexion");
        return json(res);
      }
      if (seg[0] === "me" && m === "GET") {
        const r = await requireUser(req, "lecteur", { allowMustChange: true, allowBootstrap: true });
        return r.error || json({ user: r.user });
      }
      if (seg[0] === "password" && m === "POST") {
        const r = await requireUser(req, "lecteur", { allowMustChange: true });
        if (r.error) return r.error;
        const b = await body(req);
        const a = await readAccount(r.user.username);
        if (!(await login(a.username, b.current))) return fail("Mot de passe actuel incorrect.", 400);
        if (String(b.next || "").length < MIN_PASSWORD) return fail(`Le nouveau mot de passe doit faire au moins ${MIN_PASSWORD} caractères.`, 400);
        a.passHash = await hashPassword(String(b.next));
        a.mustChange = false;
        a.version = (a.version || 0) + 1;
        await saveAccount(a);
        await logEvent(r.user, "mot de passe changé");
        return json({ token: makeToken({ u: a.username, v: a.version }), user: publicAccount(a) });
      }

      /* ---------- TEMPORAIRE (2026-12-10) : 6 dossiers FMSB enregistrés à l'ENSPY par erreur de lien. À retirer. ---------- */
      if (seg[0] === "tmp-fmsb-2026-12-10" && m === "POST") {
        const r = await requireUser(req, "gestionnaire"); if (r.error) return r.error;
        const ENSPY = "ecole-nationale-superieure-polytechnique-de-yaounde-polytechnique";
        const FMSB = { school_id: "faculte-de-medecine-et-des-sciences-biomedicales-de-luniversite-de-yaounde-i",
          institution_name: "Faculté de médecine et des sciences biomédicales de l’université de Yaoundé I", institution_category: "University", school_is_new: false };
        const ids = ["ZTF-MXHHW4VR-K25K", "ZTF-MXHIK2JV-USKC", "ZTF-MXHJ6M2I-DYWU", "ZTF-MXHK8AZ2-9BBV", "ZTF-MXHLC3BI-UD6D", "ZTF-MXHMTX67-J5D8"];
        const out = [];
        for (const id of ids) {
          const d = await readJSON(recordPath(id));
          if (!d) { out.push({ id, result: "introuvable" }); continue; }
          if (d.fields.school_id === FMSB.school_id) { out.push({ id, result: "déjà FMSB" }); continue; }
          if (d.fields.school_id !== ENSPY) { out.push({ id, result: "école inattendue", school_id: d.fields.school_id }); continue; }
          Object.assign(d.fields, FMSB);
          await writeJSON(recordPath(id), d);
          await logEvent(r.user, "école corrigée", id, "ENSPY → FMSB (mauvais lien diffusé)");
          out.push({ id, result: "déplacé vers FMSB" });
        }
        return json({ results: out });
      }

      /* ---------- Dossiers ---------- */
      if (seg[0] === "dossiers") {
        const id = seg[1];
        if (!id) {
          if (m !== "GET") return fail("Méthode non autorisée.", 405);
          const r = await requireUser(req, "lecteur"); if (r.error) return r.error;
          const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
          const paths = (await listAll("candidatures/")).map((b) => b.pathname).sort().reverse();
          const items = (await Promise.all(paths.slice(offset, offset + limit).map((p) => readJSON(p)))).filter(Boolean)
            .map(r.user.role === "lecteur" ? listOnly : strip);
          // Première page = ouverture ou rechargement de la liste (les pages suivantes ne sont pas notées).
          if (offset === 0) await logEvent(r.user, "liste consultée", "", `${paths.length} dossier(s)`);
          return json({ total: paths.length, offset, limit, items });
        }
        if (!ID_RE.test(id)) return fail("Numéro de dossier invalide.", 400);
        if (m === "DELETE") {
          const r = await requireUser(req, "gestionnaire"); if (r.error) return r.error;
          const d = await readJSON(recordPath(id));
          if (!d) return fail("Dossier introuvable (supprimé ou inexistant).", 410);
          // Doublons : un ancien dossier supprimé est retiré de sa référence ; une référence supprimée rend ses anciens dossiers visibles.
          if (d.supersededBy) await unlink({ ...d });
          for (const oid of d.replaces || []) {
            const o = await readJSON(recordPath(oid));
            if (o && o.supersededBy === id) { delete o.supersededBy; delete o.supersededAt; delete o.supersededByUser; await writeJSON(recordPath(oid), o); }
          }
          const chunks = (await listAll(`fichiers/${id}/`)).map((b) => b.pathname);
          await deletePaths([...chunks, pendingPath(id), editPath(id), ...(d.lookupHash ? [lookupPath(d.lookupHash)] : []), recordPath(id)]);
          await logEvent(r.user, "dossier supprimé", id, `${d.fields.first_name} ${d.fields.last_name}`);
          return json({ deleted: id, chunks: chunks.length });
        }
        if (m !== "GET") return fail("Méthode non autorisée.", 405);
        const r = await requireUser(req, "gestionnaire"); if (r.error) return r.error;
        const d = await readJSON(recordPath(id));
        if (!d) return fail("Dossier introuvable (supprimé ou inexistant).", 410);
        await logEvent(r.user, "dossier consulté", id, `${d.fields.first_name} ${d.fields.last_name}`);
        return json(strip(d));
      }

      if (seg[0] === "files" && m === "GET") {
        const r = await requireUser(req, "gestionnaire"); if (r.error) return r.error;
        const [, id, field] = seg, index = Number(seg[3]);
        if (!ID_RE.test(id || "")) return fail("Numéro de dossier invalide.", 400);
        const d = await readJSON(recordPath(id));
        const entry = d && d.files.find((f) => f.field === field && f.index === index);
        if (!entry) return fail("Fichier introuvable.", 410);
        await logEvent(r.user, "fichier téléchargé", id, entry.name);
        if (USE_R2) {
          // Lien signé valable 5 minutes : le fichier part directement de R2, sans passer par Vercel.
          const url = await signedUrl(filePath(id, field, index), "GET", 300, {
            "response-content-type": MIME[entry.ext] || "application/octet-stream",
            "response-content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(entry.name)}`,
          });
          return json({ url });
        }
        let c = 0, reader = null;
        const stream = new ReadableStream({
          async pull(ctrl) {
            for (;;) {
              if (!reader) {
                if (c >= entry.chunks) { ctrl.close(); return; }
                const s = await readStream(chunkPath(id, field, index, c++));
                if (!s) { ctrl.error(new Error("Morceau manquant")); return; }
                reader = s.getReader();
              }
              const { value, done } = await reader.read();
              if (done) { reader = null; continue; }
              ctrl.enqueue(value); return;
            }
          },
        });
        return new Response(stream, { headers: {
          "content-type": MIME[entry.ext] || "application/octet-stream", "content-length": String(entry.size),
          "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(entry.name)}`, "cache-control": "no-store",
        } });
      }

      if (seg[0] === "download" && (m === "GET" || m === "POST")) {
        // Le ZIP est assemblé dans le navigateur (une fonction Vercel ne peut pas renvoyer plus de 4,5 Mo) ;
        // ici on vérifie le rôle, on note le téléchargement une seule fois et on donne de quoi lire chaque pièce.
        const r = await requireUser(req, "gestionnaire"); if (r.error) return r.error;
        if (m === "GET") {
          const id = seg[1], what = url.searchParams.get("what") === "pieces" ? "pieces" : "complet";
          if (!ID_RE.test(id || "")) return fail("Numéro de dossier invalide.", 400);
          const d = await readJSON(recordPath(id));
          if (!d) return fail("Dossier introuvable (supprimé ou inexistant).", 410);
          const item = await downloadItem(d, what, 600);
          await logEvent(r.user, "dossier téléchargé", id,
            `${d.fields.first_name} ${d.fields.last_name} · ${what === "pieces" ? "pièces jointes seules" : "dossier complet"} (${plural(item.files.length, "pièce")})`);
          return json({ what, ...item });
        }
        // Export groupé : liens valables 1 heure, le temps que le navigateur lise toutes les pièces.
        const b = await body(req), what = b.what === "pieces" ? "pieces" : "complet";
        const ids = [...new Set(Array.isArray(b.ids) ? b.ids.map(String) : [])];
        if (!ids.length) return fail("Aucun dossier choisi.", 400);
        if (ids.length > 200) return fail("200 dossiers au plus par export : affinez les filtres.", 400);
        if (!ids.every((id) => ID_RE.test(id))) return fail("Numéro de dossier invalide.", 400);
        const records = (await Promise.all(ids.map((id) => readJSON(recordPath(id))))).filter(Boolean);
        const items = await Promise.all(records.map((d) => downloadItem(d, what, 3600)));
        const pieces = items.reduce((n, it) => n + it.files.length, 0);
        await logEvent(r.user, "export groupé", "",
          `${plural(items.length, "dossier")} · ${what === "pieces" ? "pièces jointes seules" : "dossiers complets"} (${plural(pieces, "pièce")}) : ${items.map((it) => it.dossier.id).join(", ")}`.slice(0, 4000));
        return json({ what, items, missing: ids.length - items.length });
      }

      /* ---------- Doublons (lib/doublons.js) ---------- */
      if (seg[0] === "doublons") {
        const r = await requireUser(req, "gestionnaire"); if (r.error) return r.error;
        if (!seg[1] && m === "GET") return json(await scan());
        if (seg[1] === "delier" && m === "POST") {
          const b = await body(req), id = String(b.id || "");
          if (!ID_RE.test(id)) return fail("Numéro de dossier invalide.", 400);
          const o = await readJSON(recordPath(id));
          if (!o) return fail("Dossier introuvable (supprimé ou inexistant).", 410);
          if (!o.supersededBy) return fail("Ce dossier n'est relié à aucun autre.", 409);
          const ref = o.supersededBy;
          await unlink(o);
          await logEvent(r.user, "doublon délié", id, `${o.fields.first_name} ${o.fields.last_name} · n'est plus rattaché à ${ref}`);
          return json({ id, reference: ref });
        }
        if (!seg[1] && m === "POST") {
          const b = await body(req), groups = Array.isArray(b.groups) ? b.groups.slice(0, 500) : [];
          if (!groups.length) return fail("Aucun groupe choisi.", 400);
          let linked = 0;
          for (const g of groups) {
            const refId = String(g.reference || ""), ids = [...new Set((Array.isArray(g.ids) ? g.ids : []).map(String))].filter((x) => x !== refId);
            if (!ID_RE.test(refId) || !ids.length || ids.length > 50 || !ids.every((x) => ID_RE.test(x))) return fail("Groupe de doublons invalide.", 400);
            const ref = await readJSON(recordPath(refId));
            if (!ref || ref.status !== "soumis") continue;
            const olds = (await Promise.all(ids.map((x) => readJSON(recordPath(x))))).filter((o) => o && o.status === "soumis");
            const done = await linkTo(ref, olds, r.user.username);
            if (!done.length) continue;
            linked += done.length;
            await logEvent(r.user, "doublons reliés", refId, `${ref.fields.first_name} ${ref.fields.last_name} · remplace ${done.join(", ")}`.slice(0, 1000));
          }
          return json({ linked });
        }
        return fail("Méthode non autorisée.", 405);
      }

      if (seg[0] === "events" && m === "POST") {
        const r = await requireUser(req, "gestionnaire"); if (r.error) return r.error;
        const b = await body(req);
        if (!["export CSV", "export PDF", "export Excel"].includes(b.action)) return fail("Action inconnue.", 400);
        await logEvent(r.user, b.action, "", String(b.detail || "").slice(0, 200));
        return json({ ok: true });
      }

      /* ---------- Comptes ---------- */
      if (seg[0] === "accounts") {
        const target = seg[1];
        if (!target && m === "GET") {
          const r = await requireUser(req, "administrateur"); if (r.error) return r.error;
          return json({ accounts: (await listAccounts()).map(publicAccount).sort((a, b) => a.username.localeCompare(b.username)), roles: ROLE_LABELS });
        }
        if (!target && m === "POST") {
          const r = await requireUser(req, "administrateur", { allowBootstrap: true }); if (r.error) return r.error;
          const b = await body(req);
          const username = String(b.username || "").trim().toLowerCase(), name = String(b.name || "").trim().slice(0, 80);
          const role = r.user.bootstrap ? "administrateur" : b.role;
          if (!USERNAME_RE.test(username)) return fail("Identifiant : 3 à 32 caractères, lettres minuscules, chiffres, point, tiret ou trait bas.", 400);
          if (!name) return fail("Nom obligatoire.", 400);
          if (!ROLES.includes(role)) return fail("Rôle inconnu.", 400);
          if (await readAccount(username)) return fail("Cet identifiant existe déjà.", 409);
          // Premier accès : l'administrateur choisit lui-même son mot de passe ; sinon, mot de passe provisoire.
          let password = String(b.password || ""), mustChange = false;
          if (r.user.bootstrap) { if (password.length < MIN_PASSWORD) return fail(`Mot de passe : au moins ${MIN_PASSWORD} caractères.`, 400); }
          else { password = tempPassword(); mustChange = true; }
          const a = { username, name, role, passHash: await hashPassword(password), active: true, mustChange, version: 1,
            createdAt: new Date().toISOString(), createdBy: r.user.username };
          await saveAccount(a);
          await logEvent(r.user, "compte créé", username, `${name} · ${ROLE_LABELS[role]}`);
          return json({ account: publicAccount(a), tempPassword: mustChange ? password : undefined }, 201);
        }
        if (target && m === "POST") {
          const r = await requireUser(req, "administrateur"); if (r.error) return r.error;
          const a = await readAccount(target);
          if (!a) return fail("Compte introuvable.", 404);
          const b = await body(req);
          const others = (await listAccounts()).filter((x) => x.username !== a.username && x.active && x.role === "administrateur");
          const losesAdmin = a.role === "administrateur" && ((b.action === "disable") || (b.action === "role" && b.role !== "administrateur"));
          if (losesAdmin && !others.length) return fail("Il doit rester au moins un administrateur actif.", 400);
          if (b.action === "disable" && a.username === r.user.username) return fail("Vous ne pouvez pas désactiver votre propre compte.", 400);
          let temp;
          if (b.action === "reset") { temp = tempPassword(); a.passHash = await hashPassword(temp); a.mustChange = true; }
          else if (b.action === "disable") a.active = false;
          else if (b.action === "enable") a.active = true;
          else if (b.action === "role") { if (!ROLES.includes(b.role)) return fail("Rôle inconnu.", 400); a.role = b.role; }
          else return fail("Action inconnue.", 400);
          a.version = (a.version || 0) + 1; // ferme les sessions ouvertes de ce compte
          await saveAccount(a);
          const label = { reset: "mot de passe réinitialisé", disable: "compte désactivé", enable: "compte réactivé", role: "rôle modifié" }[b.action];
          await logEvent(r.user, label, a.username, b.action === "role" ? ROLE_LABELS[a.role] : "");
          return json({ account: publicAccount(a), tempPassword: temp });
        }
        return fail("Méthode non autorisée.", 405);
      }

      /* ---------- Invitations ---------- */
      if (seg[0] === "invitations") {
        const r = await requireUser(req, "administrateur"); if (r.error) return r.error;
        if (!seg[1] && m === "GET") {
          const live = [], gone = [];
          for (const b of await listAll("invitations/")) {
            const inv = await readJSON(b.pathname);
            if (!inv) continue;
            if (expired(inv)) gone.push(b.pathname); else live.push({ id: b.pathname.slice(12, -5), ...inv });
          }
          if (gone.length) await deletePaths(gone);
          return json({ invitations: live.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
        }
        if (!seg[1] && m === "POST") {
          const b = await body(req);
          if (!ROLES.includes(b.role)) return fail("Rôle inconnu.", 400);
          const note = String(b.note || "").trim().slice(0, 80);
          const token = newToken(), now = new Date();
          const inv = { role: b.role, note, maxUses: INVITE_USES, uses: 0, usedBy: [], createdBy: r.user.username, createdAt: now.toISOString()};
          await writeJSON(invitePath(tokenHash("ztf-invitation:" + token)), inv);
          await logEvent(r.user, "invitation créée", note, `${ROLE_LABELS[b.role]} · ${INVITE_USES} comptes au plus`);
          return json({ token, ...inv }, 201);
        }
        if (seg[1] && m === "DELETE") {
          if (!HASH_RE.test(seg[1])) return fail("Invitation inconnue.", 400);
          const inv = await readJSON(invitePath(seg[1]));
          if (!inv) return fail("Invitation introuvable (déjà utilisée ou annulée).", 410);
          await deletePaths([invitePath(seg[1])]);
          await logEvent(r.user, "invitation annulée", inv.note, ROLE_LABELS[inv.role]);
          return json({ deleted: seg[1] });
        }
        return fail("Méthode non autorisée.", 405);
      }
      if (seg[0] === "invite" && m === "POST") {
        // Sans session : le jeton du lien fait office d'autorisation. Les essais de jetons inconnus comptent comme des connexions refusées.
        const blocked = await blockedResponse(req); if (blocked) return blocked;
        const b = await body(req);
        const found = await readInvite(b.token);
        if (!found) {
          await wait(500);
          return (await strike(req, "login", logBlock)) || fail("Ce lien d'invitation n'est plus valable (déjà utilisé 10 fois, ou annulé). Demandez-en un nouveau à un administrateur.", 410);
        }
        const { hash, inv } = found;
        const maxUses = inv.maxUses || 1, uses = inv.uses || 0;
        if (!b.username) return json({ role: inv.role, roleLabel: ROLE_LABELS[inv.role], note: inv.note, remaining: maxUses - uses });
        const username = String(b.username || "").trim().toLowerCase(), name = String(b.name || "").trim().slice(0, 80), password = String(b.password || "");
        if (!USERNAME_RE.test(username)) return fail("Identifiant : 3 à 32 caractères, lettres minuscules, chiffres, point, tiret ou trait bas.", 400);
        if (!name) return fail("Nom obligatoire.", 400);
        if (password.length < MIN_PASSWORD) return fail(`Mot de passe : au moins ${MIN_PASSWORD} caractères.`, 400);
        if (await readAccount(username)) return fail("Cet identifiant existe déjà : choisissez-en un autre.", 409);
        // Une utilisation de plus ; à la dernière, le lien est effacé (avant la création du compte).
        if (uses + 1 >= maxUses) await deletePaths([invitePath(hash)]);
        else await writeJSON(invitePath(hash), { ...inv, uses: uses + 1, usedBy: [...(inv.usedBy || []), username] });
        const a = { username, name, role: inv.role, passHash: await hashPassword(password), active: true, mustChange: false, version: 1,
          createdAt: new Date().toISOString(), createdBy: inv.createdBy, invited: true };
        await saveAccount(a);
        await logEvent({ username }, "compte créé par invitation", username, `${name} · ${ROLE_LABELS[inv.role]} · invité par ${inv.createdBy} · lien utilisé ${uses + 1}/${maxUses}`);
        return json({ token: makeToken({ u: a.username, v: a.version }), user: publicAccount(a) }, 201);
      }

      if (seg[0] === "journal" && m === "GET") {
        const r = await requireUser(req, "administrateur"); if (r.error) return r.error;
        return json({ events: await readJournal(Math.min(1000, Number(url.searchParams.get("limit")) || 300)) });
      }

      if (seg[0] === "migrate" && m === "POST") return migrate(req, url);

      return fail("Adresse inconnue.", 400);
    } catch (e) {
      console.error(e);
      if (e instanceof ConfigError) return fail("Configuration du serveur incomplète : " + e.message + " À définir dans Vercel, puis redéployer.", 500);
      return fail("Erreur du serveur.", 500);
    }
  },
};

/*
 * Recopie unique de Vercel Blob vers Cloudflare R2, à lancer une fois les variables R2 posées.
 * Les pièces jointes découpées en morceaux sont recollées en un seul fichier. Ce qui existe déjà dans R2
 * n'est pas recopié : on peut relancer jusqu'à ce que `remaining` vaille 0.
 */
async function migrate(req, url) {
  const blocked = await blockedResponse(req); if (blocked) return blocked;
  const secret = process.env.ADMIN_PASSWORD;
  if (!secret || !safeEqual(req.headers.get("x-migrate-secret") || "", secret)) {
    await wait(700);
    return (await strike(req, "login", logBlock)) || fail("Accès refusé.", 401);
  }
  if (!USE_R2 || !process.env.BLOB_READ_WRITE_TOKEN) return fail("R2 et Vercel Blob doivent être configurés tous les deux.", 400);
  const budget = Math.min(400, Number(url.searchParams.get("limit")) || 150);
  const blobs = [];
  let cursor;
  do {
    const r = await blobList({ cursor, limit: 1000 });
    blobs.push(...r.blobs);
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  const inR2 = new Set((await listAll("")).map((b) => b.pathname));
  const readBlob = async (p) => {
    const r = await blobGet(p, { access: "private", useCache: false });
    if (!r || r.statusCode !== 200) throw new Error("lecture impossible : " + p);
    return Buffer.from(await new Response(r.stream).arrayBuffer());
  };
  // Tâches : un objet simple → même chemin ; des morceaux fichiers/<id>/<champ>/<rang>/<n> → fichiers/<id>/<champ>/<rang>.
  const tasks = new Map();
  for (const b of blobs) {
    const m = b.pathname.match(/^(fichiers\/[^/]+\/[^/]+\/\d+)\/(\d+)$/);
    const target = m ? m[1] : b.pathname;
    if (!tasks.has(target)) tasks.set(target, []);
    tasks.get(target).push({ path: b.pathname, n: m ? Number(m[2]) : 0, type: b.contentType });
  }
  const todo = [...tasks.entries()].filter(([target]) => !inR2.has(target));
  let copied = 0;
  for (const [target, parts] of todo.slice(0, budget)) {
    parts.sort((a, b) => a.n - b.n);
    const data = Buffer.concat(await Promise.all(parts.map((p) => readBlob(p.path))));
    await writeBytes(target, data, target.endsWith(".json") ? "application/json" : "application/octet-stream");
    copied++;
  }
  return json({ total: tasks.size, alreadyThere: tasks.size - todo.length, copied, remaining: todo.length - copied });
}
