import type { worker as en } from '../en/worker';
import type { SectionOf } from '../types';

/** Polish: the worker lane (lanes/worker). */
export const worker: SectionOf<typeof en> = {
  'worker.limitFiveHour': '5-godzinny',
  'worker.limitWeekly': 'tygodniowy',
  'worker.limitWeeklyOpus': 'tygodniowy Opus',
  'worker.limitWeeklySonnet': 'tygodniowy Sonnet',
  'worker.limitOverage': 'dodatkowe użycie',
  'worker.limitPlan': 'plan',
  'worker.resetUnknown': 'czas resetu nieznany',
  'worker.resetsAt': 'reset {when} (za {until})',
  'worker.limitWarning': '🟡 Wykorzystano {percent}% limitu Claude ({limit}), {reset}',
  'worker.limitReached':
    '⛔ Limit Claude wyczerpany{limit}, {reset}. Napisz po tym czasie; komendy bota (/context, /background, /mode …) działają już teraz.',
  'worker.limitSleep':
    '\n💤 Worker zaśnie po {minutes} min bez twoich wiadomości, a jego zadania w tle ({count}) zatrzymają się razem z nim; twoja następna wiadomość po resecie uruchomi go ponownie.',
  'worker.limitSleepContinuing':
    '\n💤 Worker zaśnie po {minutes} min bez twoich wiadomości, a jego zadania w tle ({count}) zatrzymają się razem z nim; po resecie praca będzie kontynuowana sama (worker uruchomi się ponownie).',
  'worker.limitReachedContinuing':
    '⛔ Limit Claude wyczerpany{limit}, {reset}. Komendy bota (/context, /background, /mode …) działają już teraz.',
  'worker.limitContinueSteps': {
    one: '\n⏯ Zadanie zatrzymało się po {count} kroku; będzie kontynuowane samo po resecie (o {at}). Twoje wiadomości do tego czasu trafią do kolejki i pójdą do Claude razem z nim.',
    few: '\n⏯ Zadanie zatrzymało się po {count} krokach; będzie kontynuowane samo po resecie (o {at}). Twoje wiadomości do tego czasu trafią do kolejki i pójdą do Claude razem z nim.',
    many: '\n⏯ Zadanie zatrzymało się po {count} krokach; będzie kontynuowane samo po resecie (o {at}). Twoje wiadomości do tego czasu trafią do kolejki i pójdą do Claude razem z nim.',
    other:
      '\n⏯ Zadanie zatrzymało się po {count} kroku; będzie kontynuowane samo po resecie (o {at}). Twoje wiadomości do tego czasu trafią do kolejki i pójdą do Claude razem z nim.',
  },
  'worker.limitContinueRequest':
    '\n⏯ Twoja prośba sama trafi do Claude po resecie (o {at}). Twoje wiadomości do tego czasu trafią do kolejki i pójdą razem z nią.',
  'worker.limitContinueBackground':
    '\n⏯ Tura Claude nad wynikiem zadania w tle będzie kontynuowana sama po resecie (o {at}). Twoje wiadomości do tego czasu trafią do kolejki i pójdą do Claude razem z nią.',
  'worker.limitDontContinue': '✖️ Nie kontynuuj',
  'worker.limitQueued': '📥 W kolejce: trafi do Claude o {at}.',
  'worker.limitResumed': '▶️ Limit się zresetował: kontynuuję przerwane zadanie',
  'worker.limitResumedQueued': {
    one: '▶️ Limit się zresetował: kontynuuję przerwane zadanie, potem twoja wiadomość z kolejki ({count})',
    few: '▶️ Limit się zresetował: kontynuuję przerwane zadanie, potem twoje wiadomości z kolejki ({count})',
    many: '▶️ Limit się zresetował: kontynuuję przerwane zadanie, potem twoje wiadomości z kolejki ({count})',
    other:
      '▶️ Limit się zresetował: kontynuuję przerwane zadanie, potem twoje wiadomości z kolejki ({count})',
  },
  'worker.limitCancelled':
    '✖️ Przerwane zadanie nie będzie kontynuowane samo; napisz do Claude po resecie.',
  'worker.limitCancelledQueued': {
    one: '✖️ Przerwane zadanie nie będzie kontynuowane samo, a twoja wiadomość z kolejki ({count}) została odrzucona; napisz do Claude po resecie.',
    few: '✖️ Przerwane zadanie nie będzie kontynuowane samo, a twoje wiadomości z kolejki ({count}) zostały odrzucone; napisz do Claude po resecie.',
    many: '✖️ Przerwane zadanie nie będzie kontynuowane samo, a twoje wiadomości z kolejki ({count}) zostały odrzucone; napisz do Claude po resecie.',
    other:
      '✖️ Przerwane zadanie nie będzie kontynuowane samo, a twoje wiadomości z kolejki ({count}) zostały odrzucone; napisz do Claude po resecie.',
  },
  'worker.limitCancelledMessages': {
    one: '✖️ Twoja wiadomość z kolejki ({count}) nie trafi sama do Claude; napisz po resecie.',
    few: '✖️ Twoje wiadomości z kolejki ({count}) nie trafią same do Claude; napisz po resecie.',
    many: '✖️ Twoje wiadomości z kolejki ({count}) nie trafią same do Claude; napisz po resecie.',
    other: '✖️ Twoje wiadomości z kolejki ({count}) nie trafią same do Claude; napisz po resecie.',
  },
  'worker.limitResumedMessages': {
    one: '▶️ Limit się zresetował: twoja wiadomość z kolejki ({count}) idzie do Claude',
    few: '▶️ Limit się zresetował: twoje wiadomości z kolejki ({count}) idą do Claude',
    many: '▶️ Limit się zresetował: twoje wiadomości z kolejki ({count}) idą do Claude',
    other: '▶️ Limit się zresetował: twoje wiadomości z kolejki ({count}) idą do Claude',
  },
  'worker.limitScheduledMessages': '↪️ Wyślij do Claude wiadomości z kolejki z czasu jego limitu',
  'worker.limitCancelStale': 'ℹ️ Nie ma czego anulować: przerwane zadanie już było kontynuowane.',
  'worker.limitCancelStarted':
    'ℹ️ Za późno na anulowanie: przerwane zadanie jest już kontynuowane i Claude teraz nad nim pracuje (/stop je zatrzyma).',
  'worker.limitScheduledTask':
    '↪️ Kontynuuj zadanie przerwane przez limit Claude (z wiadomościami z kolejki)',
  'worker.noDescription': '(bez opisu)',
  'worker.mainAgentButton': '🧠 Główny agent',
  'worker.agentsHeader': 'Agenci: teraz w czacie <b>{shown}</b>',
  'worker.agentsMain': '🧠 główny',
  'worker.noSubagents': '\nNie ma teraz subagentów',
  'worker.agentsHolding':
    '<i>Odpowiedzi głównego agenta wstrzymuję, dopóki nie przełączysz się z powrotem; pytania i prośby o zgodę przychodzą zawsze.</i>',
  'worker.subagentEnded': 'ℹ️ Ten subagent już skończył: /agents',
  'worker.subagent': 'subagent',
  'worker.agentSteps': '\n(kroków: {count})',
  'worker.mainAgentHeld': '🧠 Główny agent. Odpowiedzi, gdy oglądałeś subagenta: {count}',
  'worker.mainAgent': '🧠 Główny agent',
  'worker.viewingAgent':
    '👁 Teraz w czacie 🤖 {name} ({type}). Twoje wiadomości przekazuję jemu. /agents, aby przełączyć',
  'worker.agentBrief': '📝 Brief od głównego agenta:\n',
  'worker.agentEarlier': {
    one: '… jeszcze {count} wcześniejsza wiadomość',
    few: '… jeszcze {count} wcześniejsze wiadomości',
    many: '… jeszcze {count} wcześniejszych wiadomości',
    other: '… jeszcze {count} wcześniejszych wiadomości',
  },
  'worker.agentCompleted': 'skończył',
  'worker.agentFailed': 'padł',
  'worker.agentStopped': 'zatrzymany',
  'worker.agentTook': 'w {elapsed}',
  'worker.agentToolUses': 'kroków {count}',
  'worker.questionStale': 'ℹ️ To pytanie jest już nieaktualne',
  'worker.claudeBusy': '⏳ Claude pracuje teraz nad zadaniem',
  'worker.claudeFree': '💤 Claude jest teraz wolny',
  'worker.noBackgroundTasks': 'Brak zadań w tle',
  'worker.backgroundTasks': 'Zadania w tle: {count}',
  'worker.backgroundTaskGone': 'ℹ️ Tego zadania w tle już nie ma: /background',
  'worker.backgroundTaskStopped': '⏹ Zadanie w tle zatrzymane: {name}',
  'worker.backgroundTaskStopFailed': '🔴 Nie udało się zatrzymać zadania w tle: {reason}',
  'worker.classifierBlocked': '🛑 Klasyfikator trybu auto zablokował akcję{call}{reason}',
  'worker.classifierReason': '\nPowód: {reason}',
  'worker.sessionNotFound':
    'ℹ️ Nie znaleziono zapisanej sesji (starsza niż tydzień?): zaczynam nową.',
  'worker.sessionCrashLoop': '🔴 Sesja Claude pada raz po raz: {reason}',
  'worker.sessionRestarting': '⚠️ Sesja Claude uruchamia się ponownie: {reason}',
  'worker.notDeliveredLimit':
    '{limit}\nTej wiadomości nie przekazałem: wyślij ją jeszcze raz po resecie.',
  'worker.emptyMessage': 'ℹ️ Nie ma czego przekazać: pusta wiadomość',
  'worker.forSubagent': '📨 Dla 🤖 {name} (przekazuje główny agent)',
  'worker.subagentGenitive': 'subagenta',
  'worker.deliveredMovedToBackground': '📨 Przekazałem od razu; bieżące komendy poszły w tło',
  'worker.delivered': '📨 Przekazałem od razu',
  'worker.retryStale': 'ℹ️ To powtórzenie jest już nieaktualne',
  'worker.nothingRunning': 'ℹ️ Worker niczego teraz nie wykonuje{why}',
  'worker.turnStopped': '⏹ Bieżące zadanie zatrzymane{why}',
  'worker.compactAfterTurn': '⏳ Trwa tura Claude: /compact po odpowiedzi',
  'worker.fastLaneCompactsItself':
    '⚡ Kontekst Lambdy kompresuje sama Lambda: stąd worker nie sięga do jej sesji',
  'worker.fastLaneNextSession': 'Lambda zastosuje od swojej następnej sesji',
  'worker.fastLaneNextAnswer': 'Lambda zastosuje od następnej odpowiedzi',
  'worker.controlApplied': '⚙️ Worker: {settings} (zmienione w Lambdzie)',
  'worker.contextTokens': 'kontekst: {used}k z {max}k tokenów ({model})',
  'worker.contextAutoCompact': 'autokompakt: {state}{threshold}',
  'worker.contextCompactsFrom': ' · kompresja od ~{window}',
  'worker.limitsAfterFirstAnswer':
    'limity pojawią się po pierwszej odpowiedzi Claude w tym uruchomieniu',
  'worker.working': '⏳ Pracuję…',
  'worker.workingStep': '⏳ Pracuję… krok {step}\n{what}{background}',
  'worker.workingBackground': '\nW tle: {count}',
  'worker.turnSuperseded': '↪️ Przerwane nową wiadomością',
  'worker.turnStoppedStatus': '⏹ Zatrzymano',
  'worker.turnLimited': '⛔ Limit Claude wyczerpany',
  'worker.turnFailed': '⚠️ Zakończono z błędem',
  'worker.turnDone': '✅ Gotowe',
  'worker.turnSummary': '{status} w {seconds} s, kroków: {steps}{background}',
  'worker.turnSummaryBackground': '; w tle: {count}',
  'worker.mainAgentAnswered': '💬 Główny agent odpowiedział: /agents → 🧠 Główny agent',
  'worker.turnIncomplete': '⚠️ Claude nie zdołał dokończyć tury: {reason}',
  'worker.retryButton': '🔁 Powtórz',
  'worker.contextNotSaved': '⚠️ Nie udało się zapisać kontekstu w S3 (zob. logi workera).',
  'worker.waitingForAnswer': '⏳ Czekam na twoją odpowiedź (wyżej)…',
  'worker.startFailed': '🔴 Nie udało się przygotować workera: {reason}',
  'worker.readyMode': ' Tryb: {emoji} {mode} (/mode).',
  'worker.readyEffort': ' Effort: {effort}.',
  'worker.readyRestored':
    '🛠 Worker gotowy ({model}). Kontekst przywrócony z sesji z {savedAt}; gałąź {branch}{fresh}.',
  'worker.readyFreshCopy': ', kopia robocza świeża',
  'worker.readyNew': '🛠 Worker gotowy ({model}). Nowa sesja; gałąź {branch}.',
  'worker.skippedBeforeUp': 'ℹ️ Pominąłem wiadomości wysłane przed /up: {count}',
  'worker.workerError': '⚠️ Błąd workera: {reason}',
  'worker.contextSaved': 'kontekst zapisany',
  'worker.contextSaveFailed': 'NIE udało się zapisać kontekstu (zob. logi)',
  'worker.fallingAsleep': '😴 Worker zasypia: {context}',
  'worker.fallingAsleepIdle': '{text} ({minutes} min bez aktywności)',
  'worker.fallingAsleepInterrupted': '{text}. Bieżące zadanie przerwane',
  'worker.serverStays':
    '. Jego serwer zostaje do {time} (godzina już opłacona): wiadomość przed tym czasem obudzi go w kilka sekund',
  'worker.noPlans': '📋 Brak zapisanych planów (pojawiają się w trybie plan: /mode plan)',
  'worker.plansHeader': '📋 <b>Plany</b> (s3: {prefix})\n\n{lines}',
  'worker.planGone': 'ℹ️ Tego planu nie ma już na liście: /plans',
  'worker.planMissing': '(Claude nie przekazał treści planu)',
  'worker.planHeader': '📋 <b>Plan{version}</b>\n<i>💾 {file} · /plans</i>',
  'worker.planQuestion': '▶️ <b>Wykonać ten plan?</b>',
  'worker.planApproved': '✅ <b>Tak, {mode}</b>',
  'worker.planRevise': '✏️ <b>Popraw:</b> {answer}',
  'worker.planWhatToChange': '✏️ <i>Napisz, co zmienić</i>',
  'worker.timeZoneSet':
    '🕐 Strefa czasowa: {timeZone}{place}, teraz {time}.\n{moved}Codzienny on-call zostaje według harmonogramu w terraform (18:00 Europe/Warsaw).',
  'worker.timeZoneSeriesMoved':
    '🔁 Zadania cykliczne ({count}) działają teraz według tego czasu.\n',
  'worker.timeZoneCurrent':
    '🕐 Robocza strefa czasowa: {timeZone}, teraz {time}.\n/timezone <miasto> lub /timezone Europe/Kyiv, aby zmienić',
  'worker.geocoderDown':
    '⚠️ Nie udało się znaleźć miasta (geokoder niedostępny). Możesz podać strefę czasową bezpośrednio: /timezone Europe/Kyiv',
  'worker.cityNotFound':
    '🔎 Nie znalazłem „{query}”. Napisz inaczej (np. po angielsku) albo /timezone Europe/Kyiv',
  'worker.wrongCity': '🔁 Nie to miasto?',
  'worker.severalCities': '🔎 Znalazłem kilka „{query}”. Które miasto?',
  'worker.whichCity': '🔎 Które miasto?',
  'worker.oncallLoaded': '📎 Wczytałem raport on-calla: {when}',
  'worker.crashed': '🔴 Worker padł: {reason}',
};
