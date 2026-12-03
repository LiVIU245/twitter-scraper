/**
 * Interactive XChat / DM debugging against a real account, authenticated the
 * same way the likes-telegram-bot does it (server/scraper/scraper.js).
 *
 *   yarn xchat                     # uses scripts/sauth.local.json, or asks you to paste one
 *   yarn xchat --sauth path.json   # uses another SAuth file
 *
 * The SAuth JSON is a document of the bot's SAuth collection:
 *   { "username", "password", "verificationCode", "twitterId", "cookies": ["auth_token=...; Domain=..."] }
 * A pasted SAuth is saved to scripts/sauth.local.json (gitignored), and cookies
 * from a password login are written back to the file, like the bot saves them.
 */

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { stdin as input, stdout as output } from 'node:process';
import { Scraper } from '../src/scraper';

// Rollup replaces PLATFORM_NODE at build time; running from src/ needs it set,
// as test-setup.js does. The bot loads the Node build, where it is true.
(globalThis as { PLATFORM_NODE?: boolean }).PLATFORM_NODE = true;

interface SAuth {
  username?: string;
  password?: string;
  verificationCode?: string;
  twitterId?: string;
  cookies?: string[];
  [key: string]: unknown;
}

const DEFAULT_SAUTH_PATH = resolve(__dirname, 'sauth.local.json');

const USAGE = `Commands:
  perms <userId>[,<userId>...]       getDmPermissions
  token                              generateXChatToken
  keys <userId>[,<userId>...]        getXChatPublicKeys (public keys only)
  unlock <pin>                       unlockXChat
  send <conversationId> <text...>    sendXChatDM
  help | exit`;

function getArg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  return process.argv[index + 1];
}

type Lines = AsyncIterator<string>;

/** Next input line, or null once input has ended. */
async function nextLine(lines: Lines): Promise<string | null> {
  const next = await lines.next();
  if (next.done) {
    return null;
  }
  return next.value;
}

/** Reads lines until they form valid JSON, so a multi-line paste works. */
async function readPastedJson(lines: Lines): Promise<SAuth> {
  console.log('Paste the SAuth JSON, then press Enter:');
  let buffer = '';
  for (;;) {
    const line = await nextLine(lines);
    if (line === null) {
      throw new Error('Input ended before a complete JSON object was pasted.');
    }
    buffer += line + '\n';
    try {
      return JSON.parse(buffer) as SAuth;
    } catch {
      // Not complete yet: keep reading.
    }
  }
}

async function loadSAuth(
  lines: Lines,
): Promise<{ sauth: SAuth; path: string }> {
  const path = resolve(getArg('--sauth') ?? DEFAULT_SAUTH_PATH);
  if (existsSync(path)) {
    console.log(`Using SAuth from ${path}`);
    return { sauth: JSON.parse(await readFile(path, 'utf8')), path };
  }

  const sauth = await readPastedJson(lines);
  await writeFile(path, JSON.stringify(sauth, null, 2));
  console.log(`Saved to ${path}`);
  return { sauth, path };
}

/** Mirrors likes-telegram-bot server/scraper/scraper.js for one SAuth. */
async function authenticate(
  scraper: Scraper,
  sauth: SAuth,
  path: string,
): Promise<void> {
  if (sauth.cookies && sauth.cookies.length > 0) {
    await scraper.setCookies(sauth.cookies);
    return;
  }

  await scraper
    .login(sauth.username ?? '', sauth.password ?? '', sauth.verificationCode)
    .catch((e) => {
      console.log(e);
    });

  // The bot reads index 2 here; with a single SAuth the new auth is index 0.
  const cookies = await scraper.getCookies(0);
  sauth.cookies = cookies.map((cookie) => cookie.toString());
  await writeFile(path, JSON.stringify(sauth, null, 2));
  console.log(`Saved ${sauth.cookies.length} cookies to ${path}`);
}

function splitIds(args: string[]): string[] {
  return args
    .join(',')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

function dump(label: string, started: number, value: unknown): void {
  console.log(`${label} (${Date.now() - started} ms)`);
  console.log(JSON.stringify(value, null, 2));
}

async function runCommand(scraper: Scraper, line: string): Promise<void> {
  const [action, ...rest] = line.trim().split(/\s+/);
  const started = Date.now();

  if (action === 'perms') {
    const ids = splitIds(rest);
    if (ids.length === 0) {
      console.log(USAGE);
      return;
    }
    dump('getDmPermissions', started, await scraper.getDmPermissions(ids, 0));
    return;
  }

  if (action === 'token') {
    dump('generateXChatToken', started, await scraper.generateXChatToken(0));
    return;
  }

  if (action === 'keys') {
    const ids = splitIds(rest);
    if (ids.length === 0) {
      console.log(USAGE);
      return;
    }
    const res = await scraper.getXChatPublicKeys(ids, 0);
    // Only the public parts: the response also carries Juicebox recovery tokens.
    const users = (res?.data?.user_results_by_rest_ids ?? []).map((user) => ({
      userId: user.rest_id,
      isManagedPinUser: user.result?.get_public_keys?.is_managed_pin_user,
      keys: (
        user.result?.get_public_keys?.public_keys_with_token_map ?? []
      ).map((entry) => ({
        version: entry.public_key_with_metadata.version,
        publicKey: entry.public_key_with_metadata.public_key.public_key,
        signingPublicKey:
          entry.public_key_with_metadata.public_key.signing_public_key,
      })),
    }));
    dump('getXChatPublicKeys', started, users);
    return;
  }

  if (action === 'unlock') {
    if (!rest[0]) {
      console.log(USAGE);
      return;
    }
    dump('unlockXChat', started, await scraper.unlockXChat(rest[0], 0));
    return;
  }

  if (action === 'send') {
    // Keep the text as typed, spaces included.
    const match = line.trim().match(/^send\s+(\S+)\s+([\s\S]+)$/);
    if (!match) {
      console.log(USAGE);
      return;
    }
    const [, conversationId, text] = match;
    dump(
      'sendXChatDM',
      started,
      await scraper.sendXChatDM({ conversationId, text }, 0),
    );
    return;
  }

  console.log(USAGE);
}

async function main(): Promise<void> {
  const rl = createInterface({ input, output });
  // One iterator from the start: it buffers lines that arrive while we're
  // busy (a fast paste, or authenticating), which plain events would drop.
  const lines: Lines = rl[Symbol.asyncIterator]();
  const { sauth, path } = await loadSAuth(lines);

  const scraper = new Scraper();
  await authenticate(scraper, sauth, path);
  console.log(
    `Authenticated as ${sauth.username ?? sauth.twitterId ?? 'unknown'}`,
  );
  console.log(USAGE);

  rl.setPrompt('xchat> ');
  for (;;) {
    rl.prompt();
    const line = await nextLine(lines);
    if (line === null || line.trim() === 'exit') {
      break;
    }
    if (!line.trim()) {
      continue;
    }
    await runCommand(scraper, line).catch((e) => {
      console.error(e?.stack ?? e);
    });
  }
  rl.close();
  process.exit(0);
}

main().catch((e) => {
  console.error(e?.stack ?? e);
  process.exit(1);
});
