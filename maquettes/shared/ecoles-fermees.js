/*
 * Écoles dont les candidatures sont fermées (identifiants de la liste officielle).
 * Une seule liste pour le navigateur et le serveur : pour rouvrir une école,
 * retirer son identifiant ici, puis redéployer.
 * Chargé tel quel par le navigateur (window.ZTF_ECOLES_FERMEES) et par les fonctions
 * serveur (globalThis.ZTF_ECOLES_FERMEES).
 */
(function (root) {
  root.ZTF_ECOLES_FERMEES = [
    "enset-de-douala", // ENSET Douala — candidatures clôturées
  ];
})(typeof window !== "undefined" ? window : globalThis);
