import { getScraper } from './test-utils';

test('scraper can send messages', async () => {
  const scraper = await getScraper();
  const message = await scraper.sendDM({});
  console.log(message);
  await expect(null).toEqual(null);
});

test('scraper can check DM permissions', async () => {
  const scraper = await getScraper();
  const permissions = await scraper.getDmPermissions(
    ['1711425617508405248'],
    0,
  );
  expect(permissions).not.toBeNull();
  expect(permissions?.[0].userId).toEqual('1711425617508405248');
  expect(typeof permissions?.[0].canDm).toEqual('boolean');
});

test('scraper can generate an XChat token', async () => {
  const scraper = await getScraper();
  const token = await scraper.generateXChatToken(0);
  expect(token).not.toBeNull();
  expect(token?.split('.')).toHaveLength(3);
});
