import { beforeEach, describe, expect, it } from 'vitest';
import type { GetObjectCommand } from '@aws-sdk/client-s3';
import { AwsClients } from '../../clients/aws/AwsClients';
import { StateStore } from '../../clients/aws/StateStore';
import { DEFAULT_LANGUAGE } from '../../constants/i18n';
import { Config } from '../../core/Config';
import { AppRuntimeError } from '../../errors/AppRuntimeError';
import { Translator } from '../../i18n/Translator';
import { createTestContainer } from '../../test-utils';
import { SETTINGS_KEY } from '../../utils/Settings';
import { ChatLanguageLoader } from '../ChatLanguageLoader';
import {
  awsError,
  createAwsClientsMock,
  type AwsSends,
} from '../../clients/aws/__tests__/__mocks__/AwsClients.mock';

const BUCKET = 'example-project-prod-dev-worker-state-000000000000';
const UKRAINIAN = 'uk';
const STATUS = { FORBIDDEN: 403, NOT_FOUND: 404, SERVER_ERROR: 500 } as const;
const settings = (value: unknown) => ({
  Body: { transformToString: async () => JSON.stringify(value) },
  ETag: '"e1"',
});

describe('ChatLanguageLoader', () => {
  let loader: ChatLanguageLoader;
  let translator: Translator;
  let sends: AwsSends;

  beforeEach(() => {
    const mocked = createAwsClientsMock();
    sends = mocked.sends;
    const container = createTestContainer();
    container.bind(AwsClients).toInstance(mocked.aws);
    container.bind(Config).toInstance(new Config({ STATE_BUCKET: BUCKET }));
    container.bind(StateStore).toSelf();
    container.bind(ChatLanguageLoader).toSelf();
    loader = container.get<ChatLanguageLoader>(ChatLanguageLoader);
    translator = container.get<Translator>(Translator);
  });

  it("reads the owner's /language from state/settings.json and sets the Translator", async () => {
    sends.s3.mockResolvedValueOnce(settings({ shared: { language: UKRAINIAN } }));
    await expect(loader.load()).resolves.toBe(UKRAINIAN);
    expect(translator.current).toBe(UKRAINIAN);
    const command = sends.s3.mock.calls[0][0] as GetObjectCommand;
    expect(command.input).toEqual({ Bucket: BUCKET, Key: SETTINGS_KEY });
  });

  it('no settings file: the default language', async () => {
    translator.setLanguage(UKRAINIAN);
    sends.s3.mockRejectedValueOnce(awsError('NoSuchKey', STATUS.NOT_FOUND));
    await expect(loader.load()).resolves.toBe(DEFAULT_LANGUAGE);
    expect(translator.current).toBe(DEFAULT_LANGUAGE);
  });

  it('AccessDenied (a permission problem: the ci role may list the key, so a missing key is NoSuchKey) fails', async () => {
    sends.s3.mockRejectedValueOnce(awsError('AccessDenied', STATUS.FORBIDDEN));
    await expect(loader.load()).rejects.toThrow(/state\/settings\.json.*AccessDenied/);
  });

  it('no language set, or one the registry does not know: the default language', async () => {
    sends.s3.mockResolvedValueOnce(settings({ shared: { timeZone: 'Europe/Kyiv' } }));
    await expect(loader.load()).resolves.toBe(DEFAULT_LANGUAGE);
    sends.s3.mockResolvedValueOnce(settings({ shared: { language: 'xx' } }));
    await expect(loader.load()).resolves.toBe(DEFAULT_LANGUAGE);
  });

  it('any other failure throws, naming the object and the cause; the language stays', async () => {
    sends.s3.mockRejectedValueOnce(awsError('InternalError', STATUS.SERVER_ERROR));
    const error = await loader.load().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppRuntimeError);
    expect((error as Error).message).toBe(
      `chat language: cannot read s3://${BUCKET}/${SETTINGS_KEY} (InternalError: InternalError)`
    );
    expect(translator.current).toBe(DEFAULT_LANGUAGE);
  });

  it('no credentials throws (never the default language silently)', async () => {
    sends.s3.mockRejectedValueOnce(
      Object.assign(new Error('Could not load credentials from any providers'), {
        name: 'CredentialsProviderError',
      })
    );
    await expect(loader.load()).rejects.toThrow(
      `s3://${BUCKET}/${SETTINGS_KEY} (CredentialsProviderError: Could not load credentials from any providers)`
    );
  });

  it('a settings file that is not JSON throws', async () => {
    sends.s3.mockResolvedValueOnce({ Body: { transformToString: async () => '{' } });
    await expect(loader.load()).rejects.toThrow(/cannot read s3:\/\/.*\(SyntaxError: /);
  });
});
