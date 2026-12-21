import type { keyboards as en } from '../en/keyboards';
import type { SectionOf } from '../types';

/** Polish: buttons and the views next to them (utils/*Keyboards). */
export const keyboards: SectionOf<typeof en> = {
  'keyboards.done': '✅ Gotowe',
  'keyboards.ownAnswer': '✏️ Własna odpowiedź',
  'keyboards.questionHeader': 'Pytanie',
  'keyboards.questionHintMulti':
    '<i>Możesz wybrać kilka: zaznacz i naciśnij „Gotowe” albo napisz własną odpowiedź.</i>',
  'keyboards.questionHintSingle': '<i>Naciśnij opcję albo napisz własną odpowiedź.</i>',
  'keyboards.planYesAuto': '✅ Tak, auto',
  'keyboards.planYesBypass': '🚀 Tak, bypass',
  'keyboards.planYesManual': '✋ Tak, manual',
  'keyboards.planRevise': '✏️ Popraw',
  'keyboards.allow': '✅ Zezwól',
  'keyboards.deny': '❌ Odrzuć',
  'keyboards.allowAlways': '♾ Zezwalaj do końca sesji',
  'keyboards.modeDefault': '(domyślny)',
  'keyboards.modeCurrent': 'Tryb: {emoji} <b>{mode}</b>',
  'keyboards.modeHint': '<i>Albo tekstem: /mode bypass | auto | manual | plan</i>',
  'keyboards.voiceSamples': '🔈 Próbki głosów',
  'keyboards.voiceCompare': '🎧 Porównaj modele',
  'keyboards.voiceHeader':
    '🔊 Odpowiedzi głosowe: <b>{mode}</b> · model <b>{model}</b> · głos <b>{voice}</b>',
  'keyboards.voiceHint':
    '<i>Wybór modelu lub głosu wysyła próbkę. „Porównaj modele” to jedno zdanie wszystkimi modelami. Albo tekstem: /voice auto | on | off | samples | compare | &lt;nazwa&gt;</i>',
  'keyboards.permissionTitle': 'Claude chce użyć {tool}',
  'keyboards.permissionSubagent': '<i>subagent {agent}</i>',
  'keyboards.permissionHint':
    '<i>Albo napisz tekstem, co zrobić zamiast tego (to odrzuci akcję).</i>',
  'keyboards.modelHeader': 'Model',
  'keyboards.modelHint': '<i>Albo tekstem: /model [worker | lambda] &lt;nazwa&gt;</i>',
  'keyboards.showFor': '{emoji} Pokaż dla: {lane}',
  'keyboards.compactFastLane': 'Lambda',
  'keyboards.scheduledNone':
    '⏰ Brak zaplanowanych zadań. Napisz na przykład: „o 18:00 sprawdź CI” albo „w każdy poniedziałek o 9 podsumuj PR-y”.',
  'keyboards.scheduledHeader': '⏰ <b>Zaplanowane zadania</b> ({zone})',
  'keyboards.cancelSeries': '🗑 Anuluj serię {n}',
  'keyboards.cancelTask': '🗑 Anuluj {n}',
  'keyboards.seriesCreate': '🔎 Utwórz {n}',
  'keyboards.seriesDrop': '✖️ Anuluj {n}',
  'keyboards.seriesChange': '🔎 Zmień {n}',
  'keyboards.seriesKeep': '✖️ Nie zmieniaj {n}',
  'keyboards.seriesUnskip': '↩️ Przywróć pominięte {n}',
  'keyboards.seriesResume': '▶️ Wznów {n}',
  'keyboards.seriesPause': '⏸ Wstrzymaj {n}',
  'keyboards.seriesSkip': '⏭ Pomiń {n}',
  'keyboards.confirmChange': '✅ Zmień',
  'keyboards.confirmCreate': '✅ Utwórz',
  'keyboards.confirmCancel': '✖️ Anuluj',
  'keyboards.backgroundStop': '⏹ Zatrzymaj {n}',
  'keyboards.restoreHeadOffer':
    '⏸ <b>Zadania w tle z poprzedniego uruchomienia nie skończyły się</b> (worker lub sesja zostały zatrzymane):',
  'keyboards.restoreHeadRestore': '♻️ <b>Wznawiam zadania w tle</b> (zaznaczone ✓):',
  'keyboards.restoreHeadNone': '🚫 <b>Nie wznawiam zadań w tle:</b>',
  'keyboards.restoreSubagent': '🤖 subagent',
  'keyboards.restoreCommand': 'komenda',
  'keyboards.restoreTask': 'Zadanie: <i>{prompt}</i>',
  'keyboards.restorePurpose': 'Cel (twoja wiadomość): „{purpose}”',
  'keyboards.restoreStarted': 'Uruchomiono: {when}',
  'keyboards.restoreQuestion':
    'Wznowić? Zaznaczaj zadania przyciskami albo wybierz wszystkie / żadne.',
  'keyboards.restoreTaskLabel': 'zadanie',
  'keyboards.restorePicked': '✅ Wznów wybrane ({count})',
  'keyboards.restoreAll': '♻️ Wznów wszystkie',
  'keyboards.restoreNone': '🚫 Żadne',
  'keyboards.unskip': '↩️ Przywróć',
};
