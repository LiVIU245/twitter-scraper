import { getScraper } from '../test-utils';

// Live end-to-end verification, skipped unless explicitly opted in:
//   XCHAT_PIN=<pin> XCHAT_CONVERSATION_ID=<id> yarn test src/xchat/live.test.ts
// Uses the account configured in .env.local. Sends a REAL message.
const pin = process.env.XCHAT_PIN;
const conversationId = process.env.XCHAT_CONVERSATION_ID;
const text = process.env.XCHAT_TEXT ?? 'xchat live test';

const liveTest = pin && conversationId ? test : test.skip;

liveTest(
  'unlocks XChat with the PIN and sends an encrypted DM',
  async () => {
    if (!pin || !conversationId) {
      throw new Error('XCHAT_PIN and XCHAT_CONVERSATION_ID are required.');
    }

    const scraper = await getScraper();
    const res = await scraper.sendXChatDM({ conversationId, text, pin }, 0);
    if (!res?.success) {
      throw new Error('XChat send failed');
    }
    const encoded =
      res.value.data?.xchat_send_create_message_event?.encoded_message_event;
    expect(encoded).toBeTruthy();
    console.log('Message sent, event length:', encoded?.length);
  },
  120000,
);
