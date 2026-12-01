/*
 * Blocage des adresses IP reconnues comme frauduleuses.
 *
 * Un visiteur normal n'est jamais limité. Une adresse IP n'est bloquée que lorsqu'elle dépasse un seuil
 * manifestement anormal sur une courte période :
 *   dossier  création de dossiers                      FRAUD_DOSSIERS_PER_HOUR (15 par heure par défaut) ;
 *   login    connexions à l'administration refusées    FRAUD_LOGIN_FAILURES (10 en 15 minutes par défaut) ;
 *   lookup   identifiants « Déjà inscrit ? » inconnus  FRAUD_LOOKUP_FAILURES (20 par heure par défaut).
 * Les seuils sont larges pour ne pas gêner un cybercafé ou une salle informatique où plusieurs candidats
 * partagent la même adresse.
 *
 * Une fois le seuil franchi, l'adresse est bloquée pendant FRAUD_BLOCK_HOURS heures (24 par défaut) :
 * fichier bloques/<empreinte>.json, lu par toutes les instances. Elle reçoit alors un avertissement (HTTP 429)
 * qui explique le blocage, sa fin et qui contacter. Le blocage est noté dans le journal de l'administration.
 * Pour lever un blocage avant la fin : supprimer le fichier bloques/<empreinte>.json (l'empreinte est dans le journal).
 *
 * Le comptage se fait en mémoire de l'instance : aucune écriture dans le stockage tant qu'il n'y a pas de fraude.
 * L'adresse IP n'est jamais stockée en clair, seulement son empreinte.
 */
import { createHmac } from "node:crypto";
import { readJSON, writeJSON } from "./common.js";

const num = (name, def) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : def; };
const RULES = {
  dossier: { max: num("FRAUD_DOSSIERS_PER_HOUR", 15), windowMs: 3600e3, reason: "trop de dossiers envoyés en peu de temps" },
  login: { max: num("FRAUD_LOGIN_FAILURES", 10), windowMs: 15 * 60e3, reason: "trop de tentatives de connexion refusées" },
  lookup: { max: num("FRAUD_LOOKUP_FAILURES", 20), windowMs: 3600e3, reason: "trop d'identifiants inconnus essayés" },
};
const blockMs = () => num("FRAUD_BLOCK_HOURS", 24) * 3600e3;
const blockPath = (key) => `bloques/${key}.json`;

const hits = new Map();    // empreinte:type → horodatages récents (mémoire de l'instance)
const blocked = new Map(); // empreinte → { until, reason } déjà vus par cette instance

/** Adresse IP du visiteur telle que Vercel la transmet. */
export function clientIp(req) {
  const h = req.headers;
  return (h.get("x-real-ip") || (h.get("x-forwarded-for") || "").split(",")[0] || "").trim();
}
function ipKey(ip) {
  return createHmac("sha256", "ztf-ip:" + (process.env.SESSION_SECRET || "")).update(ip).digest("hex").slice(0, 32);
}

function warning(block) {
  const until = new Date(block.until);
  const fr = until.toLocaleString("fr-FR", { timeZone: "Africa/Douala", dateStyle: "long", timeStyle: "short" });
  const en = until.toLocaleString("en-GB", { timeZone: "Africa/Douala", dateStyle: "long", timeStyle: "short" });
  const body = {
    blocked: true,
    until: until.toISOString(),
    error: `Accès bloqué : une activité anormale a été détectée depuis votre connexion (${block.reason}). `
      + `Votre adresse IP est bloquée jusqu'au ${fr} (heure de Yaoundé). Si vous êtes un candidat de bonne foi, `
      + `par exemple dans un cybercafé ou une salle informatique partagée, contactez la Fondation.`,
    error_en: `Access blocked: unusual activity was detected from your connection. `
      + `Your IP address is blocked until ${en} (Yaoundé time). If you are a genuine applicant, `
      + `for example in a cybercafé or a shared computer room, please contact the Foundation.`,
  };
  return new Response(JSON.stringify(body), { status: 429, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "retry-after": String(Math.max(1, Math.ceil((block.until - Date.now()) / 1000))),
  } });
}

/** Si l'adresse du visiteur est bloquée, renvoie l'avertissement (Response 429), sinon null. */
export async function blockedResponse(req) {
  const ip = clientIp(req);
  if (!ip) return null;
  const key = ipKey(ip);
  let b = blocked.get(key);
  if (!b) {
    try { b = await readJSON(blockPath(key)); } catch (e) { console.error("Blocage IP : lecture impossible", e); return null; }
    if (b) blocked.set(key, b);
  }
  if (!b) return null;
  if (b.until <= Date.now()) { blocked.delete(key); return null; }
  return warning(b);
}

/**
 * Compte une action du type donné pour l'adresse du visiteur. Si le seuil est dépassé, bloque l'adresse,
 * appelle onBlock(empreinte, raison) (pour le journal) et renvoie l'avertissement ; sinon null.
 */
export async function strike(req, type, onBlock) {
  const rule = RULES[type], ip = clientIp(req);
  if (!rule || !ip) return null;
  const key = ipKey(ip), id = `${key}:${type}`, now = Date.now();
  const list = (hits.get(id) || []).filter((t) => t > now - rule.windowMs);
  list.push(now);
  hits.set(id, list);
  if (hits.size > 20000) for (const k of [...hits.keys()].slice(0, 5000)) hits.delete(k); // borne la mémoire
  if (list.length <= rule.max) return null;

  const b = { until: now + blockMs(), reason: rule.reason, type, at: new Date(now).toISOString() };
  blocked.set(key, b);
  hits.delete(id);
  try { await writeJSON(blockPath(key), b); } catch (e) { console.error("Blocage IP : écriture impossible", e); }
  if (onBlock) { try { await onBlock(key, rule.reason); } catch (e) { console.error(e); } }
  return warning(b);
}
