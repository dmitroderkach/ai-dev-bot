import { describe, expect, it } from 'vitest';
import { REDACTED } from '../../workflows/ScrubSecrets';
import { isSecretField, maskSecrets } from '../SecretMask';

/** Made-up secrets, put together so that no scanner takes this file for a leak. */
const LETTERS = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const long = (length: number): string =>
  LETTERS.repeat(Math.ceil(length / LETTERS.length)).slice(0, length);
const KEY_LINE = long(64);
const KEY_LINES = [KEY_LINE, KEY_LINE, KEY_LINE, 'QmFzZQ=='];
const PEM_BEGIN = `-----BEGIN RSA PRIVATE ${'KEY'}-----`;
const PEM_END = `-----END RSA PRIVATE ${'KEY'}-----`;
const PEM = [PEM_BEGIN, ...KEY_LINES, PEM_END].join('\n');
const JWT = `eyJ${long(20)}.eyJ${long(40)}.${long(43)}`;
const PASSWORD = 'hunter2';

/** What a text becomes with `secret` masked where it stood. */
const without = (text: string, secret: string): string => text.replaceAll(secret, REDACTED);

describe('maskSecrets', () => {
  it.each([
    ['a GitHub token', `ghp_${long(36)}`],
    ['a GitHub installation token', `ghs_${long(36)}`],
    ['a GitHub OAuth token', `gho_${long(36)}`],
    ['a GitHub user token', `ghu_${long(36)}`],
    ['a GitHub refresh token', `ghr_${long(36)}`],
    ['a fine-grained GitHub token', `github_pat_${long(22)}_${long(59)}`],
    ['an AWS access key id', `AKIA${long(36).toUpperCase().slice(0, 16)}`],
    ['a temporary AWS access key id', `ASIA${long(36).toUpperCase().slice(0, 16)}`],
    ['an AWS session token', `IQoJb3JpZ2lu${long(200)}`],
    ['an Anthropic key', `sk-ant-oat01-${long(80)}`],
    ['a Google API key', `AIza${long(35)}`],
    ['a Slack token', `xoxb-1234567890-${long(24)}`],
    ['a Telegram bot token', `123456789:${long(35)}`],
    ['a JWT', JWT],
  ])('%s, wherever it stands', (_what, secret) => {
    for (const text of [
      secret,
      `got ${secret} back`,
      `"${secret}"`,
      `{"text":"line\\n${secret}\\n"}`,
      `https://example.com/x?y=${secret}&z=1`,
    ])
      expect(maskSecrets(text)).toBe(without(text, secret));
  });

  it('a bot token inside a Bot API URL', () => {
    const token = `123456789:${long(35)}`;
    expect(maskSecrets(`https://api.telegram.org/bot${token}/getMe`)).toBe(
      `https://api.telegram.org/bot${REDACTED}/getMe`
    );
  });

  it("the process's own values, also JSON-escaped", () => {
    const own = 'own "secret" value\nof two lines';
    expect(maskSecrets(`a ${own} b`, [own])).toBe(`a ${REDACTED} b`);
    expect(maskSecrets(JSON.stringify({ x: own }), [own])).toBe(`{"x":"${REDACTED}"}`);
  });

  describe('private keys', () => {
    it('a whole key, as it is, on one line in JSON, with line numbers', () => {
      expect(maskSecrets(`before\n${PEM}\nafter`)).toBe(`before\n${REDACTED}\nafter`);
      expect(maskSecrets(`{"x":${JSON.stringify(PEM)}}`)).toBe(`{"x":"${REDACTED}"}`);
      const numbered = PEM.split('\n').map((line, i) => `${String(i + 1).padStart(6)}\t${line}`);
      expect(maskSecrets(numbered.join('\n'))).toBe(`     1\t${REDACTED}`);
    });

    it('a part of one: the first lines, the last lines', () => {
      const lines = PEM.split('\n');
      const numbered = lines.map((line, i) => `${String(i + 1).padStart(6)}\t${line}`);
      for (const [text, left] of [
        [`${lines.slice(0, 3).join('\n')}\n$ ls`, `${REDACTED}\n$ ls`],
        [lines.slice(0, 5).join('\n'), REDACTED],
        [`$ tail key\n${lines.slice(2).join('\n')}`, `$ tail key\n${REDACTED}`],
        [`${PEM_BEGIN}\\n${KEY_LINE}\\n${KEY_LINE}`, REDACTED],
      ])
        expect(maskSecrets(text)).toBe(left);
      for (const part of [numbered.slice(0, 4), numbered.slice(2)])
        expect(maskSecrets(part.join('\n'))).not.toContain(KEY_LINE.slice(0, 16));
    });

    it('the code after a mere mention of the header stays', () => {
      const code = `if (text.includes('${PEM_BEGIN}')) {\n  return true;\n}`;
      expect(maskSecrets(code)).toBe(without(code, PEM_BEGIN));
    });
  });

  it.each([
    [`PASSWORD=${PASSWORD} npm start`, `PASSWORD=${REDACTED} npm start`],
    [`export DB_PASSWORD="${PASSWORD} x"`, `export DB_PASSWORD="${REDACTED}"`],
    [`API_KEY='${PASSWORD}'; ls`, `API_KEY='${REDACTED}'; ls`],
    [`TOKEN=ab"${PASSWORD}"cd ls`, `TOKEN=${REDACTED} ls`],
    [
      `docker run -e "TOKEN=${PASSWORD}" -e "A=b" x`,
      `docker run -e "TOKEN=${REDACTED}" -e "A=b" x`,
    ],
    [`token=f"${PASSWORD}"`, `token=${REDACTED}`],
    [`aws_secret_access_key = ${long(40)}`, `aws_secret_access_key = ${REDACTED}`],
    [`AWS_SESSION_TOKEN=${long(50)}`, `AWS_SESSION_TOKEN=${REDACTED}`],
    [
      `aws configure set aws_secret_access_key ${long(40)}`,
      `aws configure set aws_secret_access_key ${REDACTED}`,
    ],
    [`{"SecretAccessKey": "${long(40)}", "a": 1}`, `{"SecretAccessKey": "${REDACTED}", "a": 1}`],
    [`{"apiKey":"${PASSWORD}","user":"ann"}`, `{"apiKey":"${REDACTED}","user":"ann"}`],
    [
      `{\\"password\\":\\"${PASSWORD}\\",\\"a\\":1}`,
      `{\\"password\\":\\"${REDACTED}\\",\\"a\\":1}`,
    ],
    [`password: ${PASSWORD}\nuser: ann`, `password: ${REDACTED}\nuser: ann`],
    [`password: ${PASSWORD} # the old one`, `password: ${REDACTED} # the old one`],
    [`curl -u ann:${PASSWORD} x`, `curl -u ann:${REDACTED} x`],
    ['password: correcthorse\nuser: ann', `password: ${REDACTED}\nuser: ann`],
    [`a\\nPRIVATE_KEY=${PASSWORD}\\nb`, `a\\nPRIVATE_KEY=${REDACTED}\\nb`],
    [`login --password ${PASSWORD} --user ann`, `login --password ${REDACTED} --user ann`],
    [`run --github-token=${PASSWORD}`, `run --github-token=${REDACTED}`],
    [
      `git clone https://ann:${PASSWORD}@example.com/r.git`,
      `git clone https://ann:${REDACTED}@example.com/r.git`,
    ],
    [`redis://:${PASSWORD}@cache:6379/0`, `redis://:${REDACTED}@cache:6379/0`],
    [
      `curl -H "Authorization: Bearer ${PASSWORD}" x`,
      `curl -H "Authorization: Bearer ${REDACTED}" x`,
    ],
    [
      'curl -H "Authorization: Basic YW5uOmh1bnRlcg==" x',
      `curl -H "Authorization: Basic ${REDACTED}" x`,
    ],
    [`{"authorization":"token ${PASSWORD}"}`, `{"authorization":"token ${REDACTED}"}`],
    [`sent bearer ${long(30)} to it`, `sent bearer ${REDACTED} to it`],
  ])('%s', (text, expected) => {
    expect(maskSecrets(text)).toBe(expected);
  });

  it.each([
    'claude --max-tokens 5',
    'docker run -u 1000:1000 node:24',
    'curl -u "ann:$PASSWORD" https://example.com',
    'max_tokens: 4096, input_tokens=120',
    'echo $GITHUB_TOKEN',
    'GITHUB_TOKEN=$GITHUB_TOKEN gh api user',
    'TOKEN=${TOKEN} PASSWORD="${DB_PASSWORD}"',
    'TOKEN=$(aws secretsmanager get-secret-value --secret-id example/on-call)',
    'GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
    'curl -H "Authorization: Bearer $TOKEN" https://example.com',
    'Authorization: `Bearer ${this.token}`',
    'https://x-access-token:${TOKEN}@github.com/a/b2.git',
    'TOKEN= PASSWORD="" SECRET=\'\'',
    'token: string;',
    'Action = ["secretsmanager:GetSecretValue", "s3:GetObject"]',
    'secrets = [',
    'Authorization: `Bearer ${this.appJwt()}`,',
    '/** The token of a request (Authorization: Bearer … or a header), or null. */',
    'const token = await this.tokens.token();',
    'token=getToken(id)',
    'connect(token=config.token)',
    'if (token === undefined || secret == null) return;',
    'SECRET_ARN=arn:aws:secretsmanager:eu-central-1:000000000000:secret:golden-Ab12Cd',
    '"fastLane.tokenExpired": "The token no longer works: renew it"',
    'basic characterization tests of the two lanes',
    'https://example.com:8080/path?x=1 and ann@example.com',
    'commit 9445c39e4d6f8b1a2c3d4e5f60718293a4b5c6d7',
    `sha256:${'0a1b'.repeat(16)}`,
  ])('no secret, left as it is: %s', (text) => {
    expect(maskSecrets(text)).toBe(text);
  });

  it('masking twice changes nothing more', () => {
    const text = `TOKEN=${PASSWORD}abc Authorization: Bearer ${JWT}\n${PEM}\nhttps://a:${PASSWORD}@b`;
    const once = maskSecrets(text);
    expect(maskSecrets(once)).toBe(once);
  });

  /** Texts made to be slow for a careless pattern: repeated openings, long runs, nothing that ends them. */
  it('stays linear on 200,000 characters', () => {
    const LENGTH = 200_000;
    const SLOW_MS = 1_500;
    for (const piece of [
      'a',
      ' ',
      '\\',
      '-',
      '=',
      '"',
      'eyJ',
      'eyJ-',
      '\\neyJ',
      'eyJabcdefgh.',
      'token=',
      'tokens=',
      'token="',
      'token=\'a b c token="',
      'token: ',
      'token=\\"',
      '--token ',
      '--a-token-',
      'token=a,',
      'token=a(',
      'password',
      '://',
      '://a:',
      '://a:b',
      ' -u a:',
      'authorization:',
      'authorization: bearer ',
      'bearer ',
      'basic a',
      `${PEM_BEGIN}`,
      `${PEM_BEGIN}\n`,
      `${PEM_BEGIN}abc `,
      `${PEM_END}`,
      `${KEY_LINE}\n`,
      `a ${PEM_END}`,
      'ghp_',
      'sk-ant-',
      '123456789:',
      'AKIA',
      'xoxb-',
      'a.b-c_d',
      '1 ',
    ]) {
      const text = piece.repeat(Math.ceil(LENGTH / piece.length)).slice(0, LENGTH);
      const start = performance.now();
      maskSecrets(text);
      const ms = performance.now() - start;
      expect({ piece, slow: ms > SLOW_MS }).toEqual({ piece, slow: false });
    }
  });
});

describe('isSecretField', () => {
  it('a field named like a secret, unless its value is clearly none', () => {
    expect(isSecretField('password', PASSWORD)).toBe(true);
    expect(isSecretField('apiKey', 'abc')).toBe(true);
    expect(isSecretField('token', '$TOKEN')).toBe(false);
    expect(isSecretField('token', '')).toBe(false);
    expect(isSecretField('secretId', PASSWORD)).toBe(false);
    expect(isSecretField('command', PASSWORD)).toBe(false);
  });
});
