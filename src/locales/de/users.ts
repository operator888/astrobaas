/**
 * de — admin.users.*
 *
 * One file per screen. 983 keys in a single module is a file nobody can review
 * and every translator conflicts in; split by surface, a screen's strings live
 * next to each other and two people can work at once.
 *
 * Formal address (Sie) throughout, and compounds are written out. A label that
 * wraps is a layout problem, not a reason to write "Passwort zurücks.".
 */
export const users = {
  'admin.users.title': 'Benutzer',
  'admin.users.subtitle': 'Benutzerkonten und Berechtigungen verwalten',
  'admin.users.addUser': 'Benutzer hinzufügen',

  'admin.users.statTotal': 'Benutzer gesamt',
  'admin.users.statActive': 'Aktive Benutzer',
  'admin.users.statAdmins': 'Administratoren',
  'admin.users.statInactive': 'Inaktiv',

  'admin.users.searchPlaceholder': 'Benutzer suchen …',
  'admin.users.allRoles': 'Alle Rollen',
  'admin.users.allStatuses': 'Alle Status',
  'admin.users.filterByRole': 'Nach Rolle filtern',
  'admin.users.filterByStatus': 'Nach Status filtern',
  'admin.users.bulkActions': 'Sammelaktionen',
  'admin.users.deleteSelected': 'Ausgewählte löschen ({count})',

  'admin.users.role.admin': 'Administrator',
  'admin.users.role.editor': 'Redakteur',
  'admin.users.role.author': 'Autor',
  'admin.users.role.manager': 'Manager',
  'admin.users.role.viewer': 'Betrachter',

  'admin.users.status.active': 'Aktiv',
  'admin.users.status.inactive': 'Inaktiv',

  'admin.users.colUser': 'Benutzer',
  'admin.users.colRole': 'Rolle',
  'admin.users.colStatus': 'Status',
  'admin.users.colPosts': 'Beiträge',
  'admin.users.colLastLogin': 'Letzte Anmeldung',
  'admin.users.colActions': 'Aktionen',

  'admin.users.selectAll': 'Alle Benutzer auswählen',
  'admin.users.selectUser': '{name} auswählen',

  'admin.users.edit': 'Bearbeiten',
  'admin.users.resetPassword': 'Passwort zurücksetzen',
  'admin.users.delete': 'Löschen',

  'admin.users.modalAddTitle': 'Neuen Benutzer anlegen',
  'admin.users.modalEditTitle': 'Benutzer bearbeiten',
  'admin.users.closeModal': 'Schließen',
  'admin.users.fieldName': 'Vollständiger Name',
  'admin.users.fieldEmail': 'E-Mail',
  'admin.users.fieldRole': 'Rolle',
  'admin.users.fieldStatus': 'Status',
  'admin.users.fieldPassword': 'Passwort',
  'admin.users.cancel': 'Abbrechen',
  'admin.users.saveUser': 'Benutzer speichern',

  'admin.users.passwordRequired': 'Für neue Benutzer ist ein Passwort erforderlich.',
  'admin.users.saveFailed': 'Speichern fehlgeschlagen: {error}',
  'admin.users.userUpdated': 'Benutzer aktualisiert.',
  'admin.users.userCreated': 'Benutzer angelegt.',
  'admin.users.confirmDelete': 'Möchten Sie diesen Benutzer wirklich löschen?',
  'admin.users.deleteFailed': 'Löschen fehlgeschlagen: {error}',
  'admin.users.userDeleted': 'Benutzer gelöscht.',
  'admin.users.promptNewPassword': 'Geben Sie ein neues Passwort ein (mindestens {min} Zeichen):',
  'admin.users.passwordTooShort': 'Das Passwort ist zu kurz: Verwenden Sie mindestens {min} Zeichen.',
  'admin.users.resetFailed': 'Zurücksetzen fehlgeschlagen: {error}',
  'admin.users.passwordUpdated': 'Passwort aktualisiert.',
  'admin.users.confirmBulkDelete': 'Die ausgewählten Benutzer ({count}) löschen? Dies kann nicht rückgängig gemacht werden.',
  'admin.users.bulkDeleted': 'Gelöscht: {count}.',
  'admin.users.bulkDeletedWithFailures': 'Gelöscht: {count}, fehlgeschlagen: {failed}.',

  // Password policy (meter + problem codes from lib/password-policy.ts).
  'admin.users.passwordPolicyLink': "Passwortrichtlinie",
  'admin.users.pw.refused': "Erfüllt die Passwortrichtlinie nicht",
  'admin.users.pw.strength': "Stärke: {label}",
  'admin.users.pw.score1': "Schwach",
  'admin.users.pw.score2': "Mittel",
  'admin.users.pw.score3': "Gut",
  'admin.users.pw.score4': "Stark",
  'admin.users.pw.problem.too_short': "Zu kurz: Verwenden Sie mindestens {min} Zeichen.",
  'admin.users.pw.problem.too_long': "Zu lang: höchstens 200 Zeichen.",
  'admin.users.pw.problem.missing_uppercase': "Benötigt mindestens einen Großbuchstaben.",
  'admin.users.pw.problem.missing_lowercase': "Benötigt mindestens einen Kleinbuchstaben.",
  'admin.users.pw.problem.missing_number': "Benötigt mindestens eine Ziffer.",
  'admin.users.pw.problem.missing_special': "Benötigt mindestens ein Sonderzeichen (z. B. ! ? # oder ein Leerzeichen).",
  'admin.users.pw.problem.too_common': "Zu häufig: Dieses Passwort steht auf der Liste, die Angreifer zuerst ausprobieren.",
  'admin.users.pw.problem.contains_email': "Darf weder die E-Mail-Adresse noch den Teil vor dem @ enthalten.",
  'admin.users.pw.problem.reused': "Eines Ihrer letzten Passwörter kann nicht wiederverwendet werden.",
  'admin.users.pw.problem.reuse_throttled': "Zu viele Versuche, ein früheres Passwort wiederzuverwenden: Warten Sie 15 Minuten und wählen Sie ein neues.",
};

export default users;
