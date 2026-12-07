import type { commands as en } from '../en/commands';
import type { SectionOf } from '../types';

/** Ukrainian: the fast lane's commands (lanes/fast-lane/commands/FastLaneCommands). */
export const commands: SectionOf<typeof en> = {
  'commands.workerFromNextStart': 'робочий воркер застосує з наступного старту',
  'commands.passedToWorker': 'передано робочому воркеру: застосує одразу',
  'commands.workerAtNextStart': 'робочий воркер застосує при наступному старті',
  'commands.reasonSettings': 'налаштування',
  'commands.reasonAgents': 'показати субагентів (/agents)',
  'commands.reasonStopBackground': 'зупинити фонову задачу',
  'commands.reasonStop': 'зупинити поточну задачу',
  'commands.reasonCompact': 'стиснути контекст',
  'commands.reasonSimlimit': 'імітувати ліміт Claude (/simlimit)',
  'commands.simlimitOn':
    '🧪 Імітований {window} ліміт до {until} ({minutes} хв) в обох частинах{note}. /simlimit off вимикає його.',
  'commands.simlimitProxyOff': ' (проксі токена воркера вимкнене: відмовляє лише fast lane)',
  'commands.simlimitOff':
    '🧪 Імітований ліміт вимкнено: наступне повідомлення одразу піде до Claude в обох частинах; те, що в черзі, йде зараз.',
  'commands.simlimitUsage': '🧪 /simlimit 5h|week [хвилини] (типово {minutes}) або /simlimit off',
  'commands.timeZoneSet': '🕐 Таймзона: {zone}, зараз {time}.',
  'commands.timeZoneSetPlace': '🕐 Таймзона: {zone} ({place}), зараз {time}.',
  'commands.seriesMoved': '🔁 Регулярні задачі ({count}) тепер за цим часом.',
  'commands.oncallSchedule':
    'Щоденний онкол лишається за розкладом у terraform (18:00 Europe/Warsaw).',
  'commands.timeZoneNow':
    '🕐 Робоча таймзона: {zone}, зараз {time}.\n/timezone <місто> або /timezone Europe/Kyiv — змінити',
  'commands.geocoderDown':
    '⚠️ Не вдалося знайти місто (геокодер недоступний). Можна вказати таймзону напряму: /timezone Europe/Kyiv',
  'commands.cityNotFound':
    '🔎 Не знайшов «{city}». Напиши інакше (наприклад англійською) або /timezone Europe/Kyiv',
  'commands.wrongCity': '🔁 Не те місто?',
  'commands.whichCity': '🔎 Знайшов кілька «{city}». Яке місто?',
  'commands.outdated': 'ℹ️ Це питання вже неактуальне',
  'commands.noPlans': '📋 Збережених планів немає (вони зʼявляються в режимі plan: /mode plan)',
  'commands.plansHeader': '📋 <b>Плани</b> (s3: {prefix})',
  'commands.planGone': 'ℹ️ Цього плану вже немає в списку: /plans',
  'commands.since': 'з {time} UTC',
  'commands.noBackground': '🧵 Фонових задач у робочого воркера немає',
  'commands.backgroundHeader': '🧵 Фонові задачі робочого воркера ({count}):',
  'commands.asleepNoBackground': '🧵 Робочий воркер спить, фонових задач немає',
  'commands.asleepBackgroundHeader':
    '🧵 Робочий воркер спить; незавершені фонові задачі попереднього запуску ({count}), запропонує відновити при старті:',
  'commands.ctxAt': 'ctx {percent}% (на {time} UTC)',
  'commands.ctxWindow': ' · вікно {window}',
  'commands.ctxThreshold': ', стиснення з ~{threshold}',
  'commands.fiveHours': '5 год',
  'commands.week': 'тиждень',
  'commands.contextWorker': '🛠 Робочий воркер: {ctx}',
  'commands.contextFastLane': '⚡ Лямбда: {ctx}',
  'commands.agentsAsleep': '🤖 Робочий воркер спить: субагентів немає',
  'commands.noAgents': '🤖 У робочого воркера зараз немає субагентів',
  'commands.agentsHeader': '🤖 Субагенти робочого воркера ({count}):',
  'commands.agentsRetry':
    'Не вдалося передати /agents воркеру: спробуй ще раз, щоб перемкнутися на субагента.',
  'commands.backgroundGone': 'ℹ️ Цієї фонової задачі вже немає: /background',
  'commands.stopBackgroundSent': '⏹ Передав робочому воркеру: зупинити «{task}»',
  'commands.workerIdle': 'ℹ️ Робочий воркер зараз нічого не виконує',
  'commands.compactAsk': '🗜 Робочий воркер спить. Підняти воркер і стиснути контекст?',
  'commands.compactYes': '✅ Підняти і стиснути',
  'commands.compactNo': '✖️ Ні',
  'commands.compactOutdated': 'ℹ️ Це питання вже неактуальне: надішли /compact ще раз',
  'commands.unknown': 'ℹ️ Такої команди не знаю. Є: {commands}',
};
