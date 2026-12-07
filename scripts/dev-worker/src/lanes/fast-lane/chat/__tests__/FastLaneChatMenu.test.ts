import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Translator } from '../../../../i18n/Translator';
import { ChatMenu } from '../../../../services/chat/ChatMenu';
import { createTestContainer } from '../../../../test-utils';
import { FastLaneChatMenu } from '../FastLaneChatMenu';

describe('FastLaneChatMenu', () => {
  let menu: MockProxy<ChatMenu>;
  let i18n: Translator;
  let sync: FastLaneChatMenu;

  beforeEach(() => {
    const container = createTestContainer();
    menu = mock<ChatMenu>();
    container.bind(ChatMenu).toInstance(menu);
    container.bind(FastLaneChatMenu).toSelf();
    sync = container.get(FastLaneChatMenu);
    i18n = container.get(Translator);
  });

  it('not the menu set last (none set yet, another version or language): set once in the chat language; the sandbox does not check again', async () => {
    menu.isCurrent.mockResolvedValue(false);
    i18n.setLanguage('uk');

    await sync.ensureCurrent();
    await sync.ensureCurrent();

    expect(menu.isCurrent).toHaveBeenCalledExactlyOnceWith('uk');
    expect(menu.set).toHaveBeenCalledExactlyOnceWith('uk');
  });

  it('the menu set last is the one it would set: nothing set', async () => {
    menu.isCurrent.mockResolvedValue(true);

    await sync.ensureCurrent();

    expect(menu.isCurrent).toHaveBeenCalledExactlyOnceWith('en');
    expect(menu.set).not.toHaveBeenCalled();
  });

  it('a failure throws (the lane runs it best effort) and is not retried in this sandbox', async () => {
    menu.isCurrent.mockResolvedValue(false);
    menu.set.mockRejectedValueOnce(new Error('Telegram unavailable'));

    await expect(sync.ensureCurrent()).rejects.toThrow('Telegram unavailable');
    await sync.ensureCurrent();

    expect(menu.set).toHaveBeenCalledOnce();
  });
});
