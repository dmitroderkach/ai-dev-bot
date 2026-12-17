import type { worker as en } from '../en/worker';
import type { SectionOf } from '../types';

/** Ukrainian: the worker lane (lanes/worker). */
export const worker: SectionOf<typeof en> = {
  'worker.limitFiveHour': '5-годинний',
  'worker.limitWeekly': 'тижневий',
  'worker.limitWeeklyOpus': 'тижневий Opus',
  'worker.limitWeeklySonnet': 'тижневий Sonnet',
  'worker.limitOverage': 'додаткового використання',
  'worker.limitPlan': 'плану',
  'worker.resetUnknown': 'час скидання невідомий',
  'worker.resetsAt': 'скинеться {when} (через {until})',
  'worker.limitWarning': '🟡 Використано {percent}% ліміту Claude ({limit}), {reset}',
  'worker.limitReached':
    '⛔ Ліміт Claude вичерпано{limit}, {reset}. Напиши після цього; команди бота (/context, /background, /mode …) працюють і зараз.',
  'worker.limitSleep':
    '\n💤 Робочий воркер засне через {minutes} хв без твоїх повідомлень, і його фонові задачі ({count}) зупиняться разом з ним; наступне повідомлення після скидання запустить його знову.',
  'worker.limitSleepContinuing':
    '\n💤 Робочий воркер засне через {minutes} хв без твоїх повідомлень, і його фонові задачі ({count}) зупиняться разом з ним; після скидання робота продовжиться сама (воркер запуститься знову).',
  'worker.limitReachedContinuing':
    '⛔ Ліміт Claude вичерпано{limit}, {reset}. Команди бота (/context, /background, /mode …) працюють і зараз.',
  'worker.limitContinueSteps': {
    one: '\n⏯ Задача зупинилась після {count} кроку; вона продовжиться сама після скидання (о {at}). Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із нею.',
    few: '\n⏯ Задача зупинилась після {count} кроків; вона продовжиться сама після скидання (о {at}). Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із нею.',
    many: '\n⏯ Задача зупинилась після {count} кроків; вона продовжиться сама після скидання (о {at}). Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із нею.',
    other:
      '\n⏯ Задача зупинилась після {count} кроку; вона продовжиться сама після скидання (о {at}). Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із нею.',
  },
  'worker.limitContinueRequest':
    '\n⏯ Твій запит сам піде до Claude після скидання (о {at}). Твої повідомлення до того часу стануть у чергу й підуть разом із ним.',
  'worker.limitContinueBackground':
    '\n⏯ Хід Claude над результатом фонової задачі продовжиться сам після скидання (о {at}). Твої повідомлення до того часу стануть у чергу й підуть до Claude разом із ним.',
  'worker.limitDontContinue': '✖️ Не продовжувати',
  'worker.limitQueued': '📥 У черзі: піде до Claude о {at}.',
  'worker.limitResumed': '▶️ Ліміт скинувся: продовжую перервану задачу',
  'worker.limitResumedQueued': {
    one: '▶️ Ліміт скинувся: продовжую перервану задачу, далі твоє повідомлення з черги ({count})',
    few: '▶️ Ліміт скинувся: продовжую перервану задачу, далі твої повідомлення з черги ({count})',
    many: '▶️ Ліміт скинувся: продовжую перервану задачу, далі твої повідомлення з черги ({count})',
    other:
      '▶️ Ліміт скинувся: продовжую перервану задачу, далі твої повідомлення з черги ({count})',
  },
  'worker.limitCancelled':
    '✖️ Перервана задача сама не продовжиться; напиши Claude після скидання.',
  'worker.limitCancelledQueued': {
    one: '✖️ Перервана задача сама не продовжиться, а твоє повідомлення з черги ({count}) скасовано; напиши Claude після скидання.',
    few: '✖️ Перервана задача сама не продовжиться, а твої повідомлення з черги ({count}) скасовано; напиши Claude після скидання.',
    many: '✖️ Перервана задача сама не продовжиться, а твої повідомлення з черги ({count}) скасовано; напиши Claude після скидання.',
    other:
      '✖️ Перервана задача сама не продовжиться, а твої повідомлення з черги ({count}) скасовано; напиши Claude після скидання.',
  },
  'worker.limitCancelledMessages': {
    one: '✖️ Твоє повідомлення з черги ({count}) саме до Claude не піде; напиши після скидання.',
    few: '✖️ Твої повідомлення з черги ({count}) самі до Claude не підуть; напиши після скидання.',
    many: '✖️ Твої повідомлення з черги ({count}) самі до Claude не підуть; напиши після скидання.',
    other:
      '✖️ Твої повідомлення з черги ({count}) самі до Claude не підуть; напиши після скидання.',
  },
  'worker.limitResumedMessages': {
    one: '▶️ Ліміт скинувся: твоє повідомлення з черги ({count}) йде до Claude',
    few: '▶️ Ліміт скинувся: твої повідомлення з черги ({count}) йдуть до Claude',
    many: '▶️ Ліміт скинувся: твої повідомлення з черги ({count}) йдуть до Claude',
    other: '▶️ Ліміт скинувся: твої повідомлення з черги ({count}) йдуть до Claude',
  },
  'worker.limitScheduledMessages':
    '↪️ Надіслати Claude повідомлення, що стали в чергу під час його ліміту',
  'worker.limitCancelStale': 'ℹ️ Нічого скасовувати: перервана задача вже продовжилась.',
  'worker.limitCancelStarted':
    'ℹ️ Скасувати вже пізно: перервана задача продовжилась, і Claude зараз над нею працює (/stop зупинить її).',
  'worker.limitScheduledTask':
    '↪️ Продовжити задачу, яку перервав ліміт Claude (з повідомленнями, що стали в чергу)',
  'worker.noDescription': '(без опису)',
  'worker.mainAgentButton': '🧠 Основний агент',
  'worker.agentsHeader': 'Агенти: зараз у чаті <b>{shown}</b>',
  'worker.agentsMain': '🧠 основний',
  'worker.noSubagents': '\nСубагентів зараз немає',
  'worker.agentsHolding':
    '<i>Відповіді основного агента притримую, доки не перемкнешся назад; питання й дозволи приходять завжди.</i>',
  'worker.subagentEnded': 'ℹ️ Цей субагент уже завершив: /agents',
  'worker.subagent': 'субагент',
  'worker.agentSteps': '\n(кроків: {count})',
  'worker.mainAgentHeld': '🧠 Основний агент. Відповіді, поки ти дивився субагента: {count}',
  'worker.mainAgent': '🧠 Основний агент',
  'worker.viewingAgent':
    '👁 Тепер у чаті 🤖 {name} ({type}). Твої повідомлення передаю йому. /agents — перемкнути',
  'worker.agentBrief': '📝 Бриф від основного агента:\n',
  'worker.agentEarlier': {
    one: '… ще {count} раніше повідомлення',
    few: '… ще {count} раніші повідомлення',
    many: '… ще {count} раніших повідомлень',
    other: '… ще {count} раніших повідомлень',
  },
  'worker.agentCompleted': 'завершив',
  'worker.agentFailed': 'впав',
  'worker.agentStopped': 'зупинений',
  'worker.agentTook': 'за {elapsed}',
  'worker.agentToolUses': 'кроків {count}',
  'worker.questionStale': 'ℹ️ Це питання вже неактуальне',
  'worker.claudeBusy': '⏳ Claude зараз працює над задачею',
  'worker.claudeFree': '💤 Claude зараз вільний',
  'worker.noBackgroundTasks': 'Фонових задач немає',
  'worker.backgroundTasks': 'Фонові задачі: {count}',
  'worker.backgroundTaskGone': 'ℹ️ Цієї фонової задачі вже немає: /background',
  'worker.backgroundTaskStopped': '⏹ Фонову задачу зупинено: {name}',
  'worker.backgroundTaskStopFailed': '🔴 Не вдалося зупинити фонову задачу: {reason}',
  'worker.classifierBlocked': '🛑 Класифікатор auto-режиму заблокував дію{call}{reason}',
  'worker.classifierReason': '\nПричина: {reason}',
  'worker.sessionNotFound': 'ℹ️ Збережену сесію не знайдено (старша за тиждень?): починаю нову.',
  'worker.sessionCrashLoop': '🔴 Сесія Claude падає знову і знову: {reason}',
  'worker.sessionRestarting': '⚠️ Сесія Claude перезапускається: {reason}',
  'worker.notDeliveredLimit':
    '{limit}\nЦе повідомлення не передав: надішли його ще раз після скидання.',
  'worker.emptyMessage': 'ℹ️ Нічого передати: порожнє повідомлення',
  'worker.forSubagent': '📨 Для 🤖 {name} (передає основний агент)',
  'worker.subagentGenitive': 'субагента',
  'worker.deliveredMovedToBackground': '📨 Передав одразу; поточні команди пішли у фон',
  'worker.delivered': '📨 Передав одразу',
  'worker.retryStale': 'ℹ️ Цей повтор уже неактуальний',
  'worker.nothingRunning': 'ℹ️ Робочий воркер зараз нічого не виконує{why}',
  'worker.turnStopped': '⏹ Поточну задачу зупинено{why}',
  'worker.compactAfterTurn': '⏳ Зараз іде хід Claude: /compact — після відповіді',
  'worker.fastLaneCompactsItself':
    '⚡ Контекст Лямбди стискає сама Лямбда: звідси робочий воркер до її сесії не дістає',
  'worker.fastLaneNextSession': 'Лямбда застосує з наступної своєї сесії',
  'worker.fastLaneNextAnswer': 'Лямбда застосує з наступної відповіді',
  'worker.controlApplied': '⚙️ Робочий воркер: {settings} (змінено в Лямбді)',
  'worker.contextTokens': 'контекст: {used}k з {max}k токенів ({model})',
  'worker.contextAutoCompact': 'автокомпакт: {state}{threshold}',
  'worker.contextCompactsFrom': ' · стиснення з ~{window}',
  'worker.limitsAfterFirstAnswer':
    'ліміти зʼявляться після першої відповіді Claude у цьому запуску',
  'worker.working': '⏳ Працюю…',
  'worker.workingStep': '⏳ Працюю… крок {step}\n{what}{background}',
  'worker.workingBackground': '\nУ фоні: {count}',
  'worker.turnSuperseded': '↪️ Перервано новим повідомленням',
  'worker.turnStoppedStatus': '⏹ Зупинено',
  'worker.turnLimited': '⛔ Ліміт Claude вичерпано',
  'worker.turnFailed': '⚠️ Завершено з помилкою',
  'worker.turnDone': '✅ Готово',
  'worker.turnSummary': '{status} за {seconds} с, кроків: {steps}{background}',
  'worker.turnSummaryBackground': '; у фоні: {count}',
  'worker.mainAgentAnswered': '💬 Основний агент відповів: /agents → 🧠 Основний агент',
  'worker.turnIncomplete': '⚠️ Claude не зміг завершити хід: {reason}',
  'worker.retryButton': '🔁 Повторити',
  'worker.contextNotSaved': '⚠️ Не вдалося зберегти контекст у S3 (див. логи воркера).',
  'worker.waitingForAnswer': '⏳ Чекаю на твою відповідь (вище)…',
  'worker.startFailed': '🔴 Не вдалося підготувати воркера: {reason}',
  'worker.readyMode': ' Режим: {emoji} {mode} (/mode).',
  'worker.readyEffort': ' Effort: {effort}.',
  'worker.readyRestored':
    '🛠 Робочий воркер готовий ({model}). Контекст відновлено з сесії від {savedAt}; гілка {branch}{fresh}.',
  'worker.readyFreshCopy': ', робоча копія свіжа',
  'worker.readyNew': '🛠 Робочий воркер готовий ({model}). Нова сесія; гілка {branch}.',
  'worker.skippedBeforeUp': 'ℹ️ Пропустив повідомлень, надісланих до /up: {count}',
  'worker.workerError': '⚠️ Помилка воркера: {reason}',
  'worker.contextSaved': 'контекст збережено',
  'worker.contextSaveFailed': 'контекст НЕ вдалося зберегти (див. логи)',
  'worker.fallingAsleep': '😴 Робочий воркер засинає: {context}',
  'worker.fallingAsleepIdle': '{text} ({minutes} хв без активності)',
  'worker.fallingAsleepInterrupted': '{text}. Поточну задачу перервано',
  'worker.serverStays':
    '. Його сервер лишається до {time} (годину вже оплачено): повідомлення до того часу розбудить його за секунди',
  'worker.noPlans': '📋 Збережених планів немає (вони зʼявляються в режимі plan: /mode plan)',
  'worker.plansHeader': '📋 <b>Плани</b> (s3: {prefix})\n\n{lines}',
  'worker.planGone': 'ℹ️ Цього плану вже немає в списку: /plans',
  'worker.planMissing': '(Claude не передав текст плану)',
  'worker.planHeader': '📋 <b>План{version}</b>\n<i>💾 {file} · /plans</i>',
  'worker.planQuestion': '▶️ <b>Виконувати цей план?</b>',
  'worker.planApproved': '✅ <b>Так, {mode}</b>',
  'worker.planRevise': '✏️ <b>Доопрацювати:</b> {answer}',
  'worker.planWhatToChange': '✏️ <i>Напиши, що змінити</i>',
  'worker.timeZoneSet':
    '🕐 Таймзона: {timeZone}{place}, зараз {time}.\n{moved}Щоденний онкол лишається за розкладом у terraform (18:00 Europe/Warsaw).',
  'worker.timeZoneSeriesMoved': '🔁 Регулярні задачі ({count}) тепер за цим часом.\n',
  'worker.timeZoneCurrent':
    '🕐 Робоча таймзона: {timeZone}, зараз {time}.\n/timezone <місто> або /timezone Europe/Kyiv — змінити',
  'worker.geocoderDown':
    '⚠️ Не вдалося знайти місто (геокодер недоступний). Можна вказати таймзону напряму: /timezone Europe/Kyiv',
  'worker.cityNotFound':
    '🔎 Не знайшов «{query}». Напиши інакше (наприклад англійською) або /timezone Europe/Kyiv',
  'worker.wrongCity': '🔁 Не те місто?',
  'worker.severalCities': '🔎 Знайшов кілька «{query}». Яке місто?',
  'worker.whichCity': '🔎 Яке місто?',
  'worker.oncallLoaded': '📎 Підвантажив звіт онколу: {when}',
  'worker.crashed': '🔴 Воркер упав: {reason}',
};
