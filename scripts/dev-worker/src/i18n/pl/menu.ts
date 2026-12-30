import type { menu as en } from '../en/menu';
import type { SectionOf } from '../types';

/** Polish: the bot's command menu (the chat-scoped menu after `/language pl`: services/chat/ChatMenu). */
export const menu: SectionOf<typeof en> = {
  'menu.up': 'Uruchom workera (Claude Code)',
  'menu.down': 'Zatrzymaj workera, zapisz kontekst',
  'menu.stop': 'Natychmiast zatrzymaj bieżące zadanie workera',
  'menu.mode': 'Tryb workera: bypass, auto, manual, plan',
  'menu.model': 'Model Claude: osobno dla Lambdy i workera',
  'menu.effort': 'Effort: low … max, osobno dla Lambdy i workera',
  'menu.autocompact': 'Autokompakt: okno kompresji kontekstu, osobno dla Lambdy i workera',
  'menu.agents': 'Agenci: główny i subagenci, czyje wiadomości oglądać',
  'menu.plans': 'Zapisane plany (tryb plan)',
  'menu.projects': 'Osobne projekty: zapisz, kontynuuj, usuń',
  'menu.compact': 'Skompresuj kontekst sesji [instrukcja]',
  'menu.context': 'Kontekst sesji i limity Claude (5 godz., tydzień)',
  'menu.background': 'Zadania Claude w tle',
  'menu.voice': 'Odpowiedzi głosowe: tryb, głos, próbki',
  'menu.language': 'Język czatu',
  'menu.status': 'Status na górze czatu: pokaż i przypnij ponownie',
  'menu.scheduled': 'Zaplanowane zadania (anuluj)',
  'menu.timezone': 'Robocza strefa czasowa: nazwa miasta lub Europe/Kyiv',
  'menu.simlimit': 'Symuluj limit Claude (test): 5h|week [min], off',
};
