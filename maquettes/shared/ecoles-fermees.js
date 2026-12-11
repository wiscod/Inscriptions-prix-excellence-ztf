/*
 * Écoles dont les candidatures sont fermées, et écoles dont les auditions sont terminées
 * (identifiants de la liste officielle).
 * Une seule liste pour le navigateur et le serveur : pour rouvrir une école,
 * retirer son identifiant ici, puis redéployer.
 * Chargé tel quel par le navigateur (window.ZTF_ECOLES_FERMEES) et par les fonctions
 * serveur (globalThis.ZTF_ECOLES_FERMEES).
 */
(function (root) {
  // Fermeture générale (11 décembre 2026) : plus aucune candidature, pour toutes les écoles et la page générale.
  // Le serveur refuse aussi les nouveaux dossiers et la modification des dossiers déjà envoyés.
  // Pour rouvrir : passer à false, puis redéployer (les listes ci-dessous s'appliquent alors de nouveau).
  root.ZTF_CANDIDATURES_CLOSES = true;
  root.ZTF_ECOLES_FERMEES = [
    "enset-de-douala", // ENSET Douala — candidatures clôturées
    "universite-des-montagnes-udm-bangante", // UdM — clôturées le 9 décembre 2026 (auditions terminées)
  ];
  // Écoles dont les auditions sont terminées : mention « Auditions terminées » sur leur page
  // et sous le champ « Nom de l'établissement » de la page générale. Ne ferme pas à elle seule le dépôt de dossiers (voir la liste ci-dessus).
  root.ZTF_AUDITIONS_TERMINEES = [
    "enset-de-douala",
    "universite-des-montagnes-udm-bangante",
  ];
})(typeof window !== "undefined" ? window : globalThis);
