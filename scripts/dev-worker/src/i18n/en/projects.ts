/** English: the owner's side projects (`/projects`, its buttons, the worker's lines about them). */
export const projects = {
  'projects.none':
    '📦 No side projects yet. Ask the worker for something apart from this repository: it saves it here by itself.',
  'projects.header': '📦 <b>Side projects</b>',
  'projects.deletedHeader': '🗑 Deleted, can still be restored:',
  'projects.more': 'Not shown: {count} more',
  'projects.stateDraft': '📝 draft until {date}',
  'projects.stateKept': '📌 kept for good',
  'projects.stateDeleted': '🗑 deleted, can be restored until {date}',
  'projects.changed': 'changed {date}',
  'projects.unitKb': 'KB',
  'projects.unitMb': 'MB',
  'projects.unitGb': 'GB',
  'projects.files': { one: '{count} file, {size}', other: '{count} files, {size}' },
  'projects.heldBack': '⚠️ Not saved, over {limit}: {list}',
  'projects.secretsLeftOut': '🔒 Not saved, look like secrets: {list}',
  'projects.keep': '📌 Keep for good',
  'projects.archive': '📦 Send as an archive',
  'projects.continue': '▶️ Continue work',
  'projects.delete': '🗑 Delete',
  'projects.deleteYes': '🗑 Yes, delete',
  'projects.cancel': '✖️ Cancel',
  'projects.restore': '↩️ Restore',
  'projects.back': '◀️ All projects',
  'projects.saveLarge': '💾 Save the large files too',
  'projects.leaveLarge': '✖️ Leave them out',
  'projects.deleteAsk': 'Delete this project? It can be restored for {days} days.',
  'projects.gone': 'ℹ️ This project is no longer there: /projects',
  'projects.readFailed': '⚠️ Could not reach the projects: press again a bit later',
  'projects.archiveTooBig':
    '📦 {title} is {size}, too big for an archive in the chat (up to {limit}). Ask the worker for the files you need.',
  'projects.archiveEmpty': '📦 {title} has no saved files yet',
  'projects.archiveFailed': '⚠️ Could not make the archive of {title}',
  'projects.continueText':
    'Let us continue the side project “{title}” (project open {name}). Open it, read its PROJECT.md and tell me briefly where it stopped.',
  'projects.created':
    '📝 Side project “{title}” is saved as a draft until {date} (every change moves the date). Keep it for good: /projects',
  'projects.createdRenamed':
    '📝 A new side project is saved as “{name}”: “{wanted}” is another project. Draft until {date} (every change moves the date). Keep it for good: /projects',
  'projects.expired': {
    one: '🗑 {count} draft of a side project expired: {list}. It can be restored for {days} days: /projects',
    other:
      '🗑 {count} drafts of side projects expired: {list}. They can be restored for {days} days: /projects',
  },
  'projects.askLimit':
    '📦 Side project “{name}” is over {limit}. The code and the small files are saved, these are not: {list}. Save them too?',
  'projects.limitLifted':
    '💾 The large files of “{title}” go with the next save, while the worker still has them.',
  'projects.limitKept': 'ℹ️ The large files of “{title}” stay out. Change it any time: /projects',
  'projects.secrets':
    '🔒 Side project “{name}”: these files look like secrets and are not saved: {list}',
  'projects.failed': '⚠️ Side project “{name}” is not saved: {reason}. The next save tries again.',
  'projects.noneSaved':
    '⚠️ The side projects of this run are not saved: the save itself failed. The next save tries again.',
  'projects.notFinished':
    '⚠️ The last changes of the side projects may not be saved: the upload did not end before the stop.',
  'projects.reasonContinue': 'Continue the side project {name}',
} as const;
