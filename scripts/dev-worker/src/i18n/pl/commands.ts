import type { commands as en } from '../en/commands';
import type { SectionOf } from '../types';

/** Polish: the fast lane's commands (lanes/fast-lane/commands/FastLaneCommands). */
export const commands: SectionOf<typeof en> = {
  'commands.workerFromNextStart': 'worker zastosuje od następnego startu',
  'commands.passedToWorker': 'przekazano workerowi: zastosuje od razu',
  'commands.workerAtNextStart': 'worker zastosuje przy następnym starcie',
  'commands.reasonSettings': 'ustawienia',
  'commands.reasonAgents': 'pokazać subagentów (/agents)',
  'commands.reasonStopBackground': 'zatrzymać zadanie w tle',
  'commands.reasonStop': 'zatrzymać bieżące zadanie',
  'commands.reasonCompact': 'skompresować kontekst',
  'commands.reasonSimlimit': 'zasymulować limit Claude (/simlimit)',
  'commands.simlimitOn':
    '🧪 Symulowany {window} limit do {until} ({minutes} min) w obu częściach{note}. /simlimit off go wyłącza.',
  'commands.simlimitProxyOff': ' (proxy tokenu workera wyłączone: odmawia tylko fast lane)',
  'commands.simlimitOff':
    '🧪 Symulowany limit wyłączony: następna wiadomość od razu trafi do Claude w obu częściach; to, co w kolejce, idzie teraz.',
  'commands.simlimitUsage':
    '🧪 /simlimit 5h|week [minuty] (domyślnie {minutes}) albo /simlimit off',
  'commands.timeZoneSet': '🕐 Strefa czasowa: {zone}, teraz {time}.',
  'commands.timeZoneSetPlace': '🕐 Strefa czasowa: {zone} ({place}), teraz {time}.',
  'commands.seriesMoved': '🔁 Zadania cykliczne ({count}) działają teraz według tego czasu.',
  'commands.oncallSchedule':
    'Codzienny on-call zostaje według harmonogramu w terraform (18:00 Europe/Warsaw).',
  'commands.timeZoneNow':
    '🕐 Robocza strefa czasowa: {zone}, teraz {time}.\n/timezone <miasto> lub /timezone Europe/Kyiv, aby zmienić',
  'commands.geocoderDown':
    '⚠️ Nie udało się znaleźć miasta (geokoder niedostępny). Możesz podać strefę czasową bezpośrednio: /timezone Europe/Kyiv',
  'commands.cityNotFound':
    '🔎 Nie znalazłem „{city}”. Napisz inaczej (np. po angielsku) albo /timezone Europe/Kyiv',
  'commands.wrongCity': '🔁 Nie to miasto?',
  'commands.whichCity': '🔎 Znalazłem kilka „{city}”. Które miasto?',
  'commands.outdated': 'ℹ️ To pytanie jest już nieaktualne',
  'commands.noPlans': '📋 Brak zapisanych planów (pojawiają się w trybie plan: /mode plan)',
  'commands.plansHeader': '📋 <b>Plany</b> (s3: {prefix})',
  'commands.planGone': 'ℹ️ Tego planu nie ma już na liście: /plans',
  'commands.since': 'od {time} UTC',
  'commands.noBackground': '🧵 Worker nie ma zadań w tle',
  'commands.backgroundHeader': '🧵 Zadania workera w tle ({count}):',
  'commands.asleepNoBackground': '🧵 Worker śpi, zadań w tle nie ma',
  'commands.asleepBackgroundHeader':
    '🧵 Worker śpi; niedokończone zadania w tle z poprzedniego uruchomienia ({count}), zaproponuje ich wznowienie przy starcie:',
  'commands.ctxAt': 'ctx {percent}% (o {time} UTC)',
  'commands.ctxWindow': ' · okno {window}',
  'commands.ctxThreshold': ', kompresja od ~{threshold}',
  'commands.fiveHours': '5 godz.',
  'commands.week': 'tydzień',
  'commands.contextWorker': '🛠 Worker: {ctx}',
  'commands.contextFastLane': '⚡ Lambda: {ctx}',
  'commands.agentsAsleep': '🤖 Worker śpi: subagentów nie ma',
  'commands.noAgents': '🤖 Worker nie ma teraz subagentów',
  'commands.agentsHeader': '🤖 Subagenci workera ({count}):',
  'commands.agentsRetry':
    'Nie udało się przekazać /agents workerowi: spróbuj jeszcze raz, aby przełączyć się na subagenta.',
  'commands.backgroundGone': 'ℹ️ Tego zadania w tle już nie ma: /background',
  'commands.stopBackgroundSent': '⏹ Przekazałem workerowi: zatrzymać „{task}”',
  'commands.workerIdle': 'ℹ️ Worker niczego teraz nie wykonuje',
  'commands.compactAsk': '🗜 Worker śpi. Uruchomić workera i skompresować kontekst?',
  'commands.compactYes': '✅ Uruchom i skompresuj',
  'commands.compactNo': '✖️ Nie',
  'commands.compactOutdated': 'ℹ️ To pytanie jest już nieaktualne: wyślij /compact jeszcze raz',
  'commands.unknown': 'ℹ️ Nie znam takiej komendy. Dostępne: {commands}',
};
