/*
 * Accusé de réception envoyé au candidat qui a donné un e-mail, et avis de modification de son dossier,
 * via l'API Resend (https://resend.com).
 * Variables d'environnement Vercel :
 *   RESEND_API_KEY  clé d'API Resend ; sans elle, aucun e-mail n'est envoyé ;
 *   EMAIL_FROM      expéditeur, ex. « Prix d'Excellence ZTF <candidatures@excellenceawardsztf.com> »
 *                   (le domaine doit être vérifié chez Resend).
 */
import "../maquettes/shared/ztf-lists.js";

const L = globalThis.ZTF_LISTS;
const CONTACT = "contact@excellenceawardsztf.com, +33 6 52 74 80 82 (appel ou WhatsApp / call or WhatsApp)";
const label = (list, key) => (list.find((x) => x[0] === key) || [key, key])[1];
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function content(d, code) {
  const f = d.fields, name = `${f.first_name} ${f.last_name}`.trim(), level = label(L.levels, f.level);
  if (f.lang === "en") {
    return {
      subject: `ZTF Excellence Award: application ${d.id} received`,
      text: `Hello ${name},\n\nWe have received your application for the ZTF Excellence Award.\n\nApplication number: ${d.id}\nIdentifier: ${code}\nSchool: ${f.institution_name}\nLevel: ${level}\n\nKeep your identifier private: it lets you download your application form again on the application site. You must print this form and bring it to your interview.\n\nZacharias Tanee Fomum Foundation`,
    };
  }
  return {
    subject: `Prix d'Excellence ZTF : dossier ${d.id} reçu`,
    text: `Bonjour ${name},\n\nNous avons bien reçu votre candidature au Prix d'Excellence ZTF.\n\nNuméro de dossier : ${d.id}\nIdentifiant : ${code}\nÉcole : ${f.institution_name}\nNiveau : ${level}\n\nGardez votre identifiant pour vous : il permet de retélécharger votre fiche de candidature sur le site. Vous devez imprimer cette fiche et l'apporter à votre audition.\n\nFondation Zacharias Tanee Fomum`,
  };
}

async function send(to, { subject, text }) {
  const key = process.env.RESEND_API_KEY, from = process.env.EMAIL_FROM;
  if (!to.length) return { status: "sans_email" };
  if (!key || !from) return { status: "non_configure" };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to, subject, text, html: `<pre style="font:15px/1.5 system-ui,sans-serif;white-space:pre-wrap">${esc(text)}</pre>` }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { status: "echec", detail: `${res.status} ${(await res.text()).slice(0, 200)}` };
    return { status: "envoye" };
  } catch (e) {
    return { status: "echec", detail: String(e).slice(0, 200) };
  }
}

export async function sendConfirmation(d, code) {
  return send(d.fields.email ? [d.fields.email] : [], content(d, code));
}

/**
 * Avis de modification : à l'adresse actuelle du dossier et, si le candidat l'a changée, à l'ancienne aussi,
 * pour que le vrai titulaire soit prévenu si quelqu'un d'autre a utilisé son identifiant.
 */
export async function sendEditNotice(d, previousEmail) {
  const to = [...new Set([d.fields.email, previousEmail].filter(Boolean))];
  const f = d.fields, name = `${f.first_name} ${f.last_name}`.trim();
  const when = new Date(d.updatedAt).toLocaleString(f.lang === "en" ? "en-GB" : "fr-FR", { timeZone: "Africa/Douala", dateStyle: "long", timeStyle: "short" });
  return send(to, f.lang === "en" ? {
    subject: `ZTF Excellence Award: application ${d.id} updated`,
    text: `Hello ${name},\n\nYour application ${d.id} for the ZTF Excellence Award was updated on ${when} (Yaoundé time).\n\nIf you did not make this change, contact the Foundation right away: ${CONTACT}.\n\nDownload your updated application form on the application site with your identifier, print it and bring it to your interview.\n\nZacharias Tanee Fomum Foundation`,
  } : {
    subject: `Prix d'Excellence ZTF : dossier ${d.id} modifié`,
    text: `Bonjour ${name},\n\nVotre dossier ${d.id} de candidature au Prix d'Excellence ZTF a été modifié le ${when} (heure de Yaoundé).\n\nSi vous n'êtes pas à l'origine de cette modification, contactez tout de suite la Fondation : ${CONTACT}.\n\nRetéléchargez votre fiche à jour sur le site de candidature avec votre identifiant, imprimez-la et apportez-la à votre audition.\n\nFondation Zacharias Tanee Fomum`,
  });
}
