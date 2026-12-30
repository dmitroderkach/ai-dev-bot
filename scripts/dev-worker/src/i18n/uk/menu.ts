import type { menu as en } from '../en/menu';
import type { SectionOf } from '../types';

/** Ukrainian: the bot's command menu (the chat-scoped menu after `/language uk`: services/chat/ChatMenu). */
export const menu: SectionOf<typeof en> = {
  'menu.up': 'Підняти воркера (Claude Code)',
  'menu.down': 'Зупинити воркера, зберегти контекст',
  'menu.stop': 'Зупинити поточну задачу воркера одразу',
  'menu.mode': 'Режим воркера: bypass, auto, manual, plan',
  'menu.model': 'Модель Claude: окремо Лямбди і воркера',
  'menu.effort': 'Effort: low … max, окремо Лямбди і воркера',
  'menu.autocompact': 'Автокомпакт: вікно стиснення контексту, окремо Лямбди і воркера',
  'menu.agents': 'Агенти: основний і субагенти, чиї повідомлення дивитись',
  'menu.plans': 'Збережені плани (режим plan)',
  'menu.projects': 'Окремі проєкти: зберегти, продовжити, видалити',
  'menu.compact': 'Стиснути контекст сесії [інструкція]',
  'menu.context': 'Контекст сесії і ліміти Claude (5 год, тиждень)',
  'menu.background': 'Фонові задачі Claude',
  'menu.voice': 'Голосові відповіді: режим, голос, зразки',
  'menu.language': 'Мова чату',
  'menu.status': 'Статус угорі чату: показати й закріпити заново',
  'menu.scheduled': 'Заплановані задачі (скасувати)',
  'menu.timezone': 'Робоча таймзона: назва міста або Europe/Kyiv',
  'menu.simlimit': 'Імітувати ліміт Claude (тест): 5h|week [хв], off',
};
