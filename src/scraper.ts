import { Cookie } from 'tough-cookie';
import {
  bearerToken,
  bearerToken2,
  FetchTransformOptions,
  RequestApiResult,
} from './api';
import { TwitterAuth, TwitterAuthOptions, TwitterGuestAuth } from './auth';
import { FlowSubtaskHandler, TwitterUserAuth } from './auth-user';
import type { BrowserProfile } from './castle';
import { getProfile, getUserIdByScreenName, Profile } from './profile';
import {
  fetchSearchProfiles,
  fetchSearchTweets,
  SearchMode,
  searchProfiles,
  searchTweets,
} from './search';
import {
  fetchProfileFollowing,
  fetchProfileFollowers,
  getFollowing,
  getFollowers,
} from './relationships';
import {
  QueryProfilesResponse,
  QueryRetweetsResponse,
  QueryTweetsResponse,
} from './timeline-v1';
import { getTrends } from './trends';
import {
  Tweet,
  getTweetAnonymous,
  getTweets,
  getLatestTweet,
  getLikedTweets,
  getTweetWhere,
  getTweetsWhere,
  getTweetsByUserId,
  TweetQuery,
  getTweet,
  getTweetReplies,
  Replier,
  fetchListTweets,
  getTweetsAndRepliesByUserId,
  getTweetsAndReplies,
  fetchLikedTweets,
} from './tweets';
import fetch from 'cross-fetch';
import { getRetweets, Retweet } from './retweets';
import { getFavoriters } from './favoriters';
import type { XChatPublicKeysResponse } from './xchat/keys';
import {
  sendDM,
  getDmPermissions,
  DmPermission,
  generateXChatToken,
  getXChatPublicKeys,
  unlockXChat,
  sendXChatDM,
  XChatUnlockResult,
  XChatSendMessageResponse,
} from './messages';
import debug from 'debug';
import { RateLimitStrategy } from './rate-limit';
import {
  DmConversationTimeline,
  DmInbox,
  DmMessageEntry,
  DmCursorOptions,
  getDmConversation,
  getDmMessages,
  getDmInbox,
  findDmConversationsByUserId,
  DmConversation,
} from './direct-messages';
import { cycleTLSFetch } from './cycletls-fetch';

const log = debug('twitter-scraper:scraper');
const twUrl = 'https://x.com';

export interface ScraperOptions {
  /**
   * An alternative fetch function to use instead of the default fetch function. This may be useful
   * in nonstandard runtime environments, such as edge workers.
   */
  fetch: typeof fetch;

  /**
   * Additional options that control how requests and responses are processed. This can be used to
   * proxy requests through other hosts, for example.
   */
  transform: Partial<FetchTransformOptions>;

  /**
   * A handling strategy for rate limits (HTTP 429).
   */
  rateLimitStrategy: RateLimitStrategy;

  /**
   * Experimental features that may be added, changed, or removed at any time. Use with caution.
   */
  experimental: {
    /**
     * Enables the generation of the `x-client-transaction-id` header on requests. This may resolve some errors.
     */
    xClientTransactionId: boolean;
    /**
     * Enables the generation of the `x-xp-forwarded-for` header on requests. This may resolve some errors.
     */
    xpff: boolean;
    /**
     * Delay in milliseconds between login flow steps, to mimic human-like timing.
     * Without a delay, Twitter may flag rapid-fire requests as bot activity (error 399).
     * Set to 0 to disable. Default is 1-3 seconds (average ~2s) with random jitter.
     */
    flowStepDelay?: number;
    /**
     * Override the browser profile used for Castle.io fingerprint token generation.
     * Unspecified fields are randomized from realistic value pools.
     * Set this if you want a consistent fingerprint or need to match specific hardware.
     */
    browserProfile?: Partial<BrowserProfile>;
  };
}

/**
 * An interface to Twitter's undocumented API.
 * - Reusing Scraper objects is recommended to minimize the time spent authenticating unnecessarily.
 */
export class Scraper {
  private auth: TwitterAuth[] = [];
  private authTrends!: TwitterAuth;
  private pointer = 0;
  private token: string;
  private readonly subtaskHandlers: Map<string, FlowSubtaskHandler> = new Map();

  /**
   * Creates a new Scraper object.
   * - Scrapers maintain their own guest tokens for Twitter's internal API.
   * - Reusing Scraper objects is recommended to minimize the time spent authenticating unnecessarily.
   */
  constructor(private readonly options?: Partial<ScraperOptions>) {
    this.token = bearerToken;
  }

  /**
   * Registers a subtask handler for the given subtask ID. This
   * will override any existing handler for the same subtask.
   * @param subtaskId The ID of the subtask to register the handler for.
   * @param subtaskHandler The handler function to register.
   */
  public registerAuthSubtaskHandler(
    subtaskId: string,
    subtaskHandler: FlowSubtaskHandler,
  ): void {
    // Always store so handlers survive auth transitions (guest -> user)
    this.subtaskHandlers.set(subtaskId, subtaskHandler);

    for (const auth of this.auth) {
      if (auth instanceof TwitterUserAuth) {
        auth.registerSubtaskHandler(subtaskId, subtaskHandler);
      }
    }

    if (this.authTrends instanceof TwitterUserAuth) {
      this.authTrends.registerSubtaskHandler(subtaskId, subtaskHandler);
    }
  }

  /**
   * Applies all stored subtask handlers to the given auth instance.
   * @internal
   */
  private applySubtaskHandlers(auth: TwitterUserAuth): void {
    for (const [subtaskId, handler] of this.subtaskHandlers) {
      auth.registerSubtaskHandler(subtaskId, handler);
    }
  }

  /**
   * Initializes auth properties using a guest token.
   * Used when creating a new instance of this class, and when logging out.
   * @internal
   */
  private useGuestAuth() {
    this.auth.push(new TwitterGuestAuth(this.token, this.getAuthOptions()));
  }

  private getAuth(): TwitterAuth | any {
    const auth = this.auth[this.pointer];

    this.pointer = (this.pointer + 1) % this.auth.length;
    return auth;
  }

  /**
   * Fetches a Twitter profile.
   * @param username The Twitter username of the profile to fetch, without an `@` at the beginning.
   * @param authIndex Index of the auth.
   * @returns The requested {@link Profile}.
   */
  public async getProfile(
    username: string,
    authIndex: number,
  ): Promise<Profile> {
    const res = await getProfile(username, this.auth[authIndex]);
    return this.handleResponse(res);
  }

  /**
   * Fetches the user ID corresponding to the provided screen name.
   * @param screenName The Twitter screen name of the profile to fetch.
   * @returns The ID of the corresponding account.
   */
  public async getUserIdByScreenName(screenName: string): Promise<string> {
    const res = await getUserIdByScreenName(screenName, this.getAuth());
    return this.handleResponse(res);
  }

  /**
   * Fetches tweets from Twitter.
   * @param query The search query. Any Twitter-compatible query format can be used.
   * @param maxTweets The maximum number of tweets to return.
   * @param includeReplies Whether or not replies should be included in the response.
   * @param searchMode The category filter to apply to the search. Defaults to `Top`.
   * @returns An {@link AsyncGenerator} of tweets matching the provided filters.
   */
  public searchTweets(
    query: string,
    maxTweets: number,
    searchMode: SearchMode = SearchMode.Top,
  ): AsyncGenerator<Tweet, void> {
    return searchTweets(query, maxTweets, searchMode, this.getAuth());
  }

  /**
   * Fetches profiles from Twitter.
   * @param query The search query. Any Twitter-compatible query format can be used.
   * @param maxProfiles The maximum number of profiles to return.
   * @returns An {@link AsyncGenerator} of tweets matching the provided filter(s).
   */
  public searchProfiles(
    query: string,
    maxProfiles: number,
  ): AsyncGenerator<Profile, void> {
    return searchProfiles(query, maxProfiles, this.getAuth());
  }

  /**
   * Fetches tweets from Twitter.
   * @param query The search query. Any Twitter-compatible query format can be used.
   * @param maxTweets The maximum number of tweets to return.
   * @param includeReplies Whether or not replies should be included in the response.
   * @param searchMode The category filter to apply to the search. Defaults to `Top`.
   * @param cursor The search cursor, which can be passed into further requests for more results.
   * @returns A page of results, containing a cursor that can be used in further requests.
   */
  public fetchSearchTweets(
    query: string,
    maxTweets: number,
    searchMode: SearchMode,
    cursor?: string,
  ): Promise<QueryTweetsResponse> {
    return fetchSearchTweets(
      query,
      maxTweets,
      searchMode,
      this.getAuth(),
      cursor,
    );
  }

  /**
   * Fetches profiles from Twitter.
   * @param query The search query. Any Twitter-compatible query format can be used.
   * @param maxProfiles The maximum number of profiles to return.
   * @param cursor The search cursor, which can be passed into further requests for more results.
   * @returns A page of results, containing a cursor that can be used in further requests.
   */
  public fetchSearchProfiles(
    query: string,
    maxProfiles: number,
    cursor?: string,
  ): Promise<QueryProfilesResponse> {
    return fetchSearchProfiles(query, maxProfiles, this.getAuth(), cursor);
  }

  /**
   * Fetches list tweets from Twitter.
   * @param listId The list id
   * @param maxTweets The maximum number of tweets to return.
   * @param cursor The search cursor, which can be passed into further requests for more results.
   * @returns A page of results, containing a cursor that can be used in further requests.
   */
  public fetchListTweets(
    listId: string,
    maxTweets: number,
    cursor?: string,
  ): Promise<QueryTweetsResponse> {
    return fetchListTweets(listId, maxTweets, cursor, this.getAuth());
  }

  /**
   * Fetch the tweets a user has liked
   * @param userId The user whose liked tweets should be returned
   * @param maxTweets The maximum number of tweets to return.
   * @param cursor The search cursor, which can be passed into further requests for more results.
   * @returns A page of results, containing a cursor that can be used in further requests.
   */
  public fetchLikedTweets(
    userId: string,
    maxTweets: number,
    cursor?: string,
  ): Promise<QueryTweetsResponse> {
    return fetchLikedTweets(userId, maxTweets, cursor, this.getAuth());
  }

  /**
   * Fetch the profiles a user is following
   * @param userId The user whose following should be returned
   * @param maxProfiles The maximum number of profiles to return.
   * @returns An {@link AsyncGenerator} of following profiles for the provided user.
   */
  public getFollowing(
    userId: string,
    maxProfiles: number,
  ): AsyncGenerator<Profile, void> {
    return getFollowing(userId, maxProfiles, this.getAuth());
  }

  /**
   * Fetch the profiles that follow a user
   * @param userId The user whose followers should be returned
   * @param maxProfiles The maximum number of profiles to return.
   * @returns An {@link AsyncGenerator} of profiles following the provided user.
   */
  public getFollowers(
    userId: string,
    maxProfiles: number,
  ): AsyncGenerator<Profile, void> {
    return getFollowers(userId, maxProfiles, this.getAuth());
  }

  /**
   * Fetches following profiles from Twitter.
   * @param userId The user whose following should be returned
   * @param maxProfiles The maximum number of profiles to return.
   * @param cursor The search cursor, which can be passed into further requests for more results.
   * @returns A page of results, containing a cursor that can be used in further requests.
   */
  public fetchProfileFollowing(
    userId: string,
    maxProfiles: number,
    cursor?: string,
  ): Promise<QueryProfilesResponse> {
    return fetchProfileFollowing(userId, maxProfiles, this.getAuth(), cursor);
  }

  /**
   * Fetches profile followers from Twitter.
   * @param userId The user whose following should be returned
   * @param maxProfiles The maximum number of profiles to return.
   * @param cursor The search cursor, which can be passed into further requests for more results.
   * @returns A page of results, containing a cursor that can be used in further requests.
   */
  public fetchProfileFollowers(
    userId: string,
    maxProfiles: number,
    cursor?: string,
  ): Promise<QueryProfilesResponse> {
    return fetchProfileFollowers(userId, maxProfiles, this.getAuth(), cursor);
  }

  /**
   * Fetches the current trends from Twitter.
   * @returns The current list of trends.
   */
  public getTrends(): Promise<string[]> {
    return getTrends(this.getAuth());
  }

  /**
   * Fetches tweets from a Twitter user.
   * @param user The user whose tweets should be returned.
   * @param maxTweets The maximum number of tweets to return. Defaults to `200`.
   * @returns An {@link AsyncGenerator} of tweets from the provided user.
   */
  public getTweets(user: string, maxTweets = 200): AsyncGenerator<Tweet> {
    return getTweets(user, maxTweets, this.getAuth());
  }

  /**
   * Fetches liked tweets from a Twitter user. Requires authentication.
   * @param user The user whose likes should be returned.
   * @param maxTweets The maximum number of tweets to return. Defaults to `200`.
   * @returns An {@link AsyncGenerator} of liked tweets from the provided user.
   */
  public getLikedTweets(user: string, maxTweets = 200): AsyncGenerator<Tweet> {
    return getLikedTweets(user, maxTweets, this.getAuth());
  }

  /**
   * Fetches tweets from a Twitter user using their ID.
   * @param userId The user whose tweets should be returned.
   * @param maxTweets The maximum number of tweets to return. Defaults to `200`.
   * @returns An {@link AsyncGenerator} of tweets from the provided user.
   */
  public getTweetsByUserId(
    userId: string,
    maxTweets = 200,
  ): AsyncGenerator<Tweet, void> {
    return getTweetsByUserId(userId, maxTweets, this.getAuth());
  }

  /**
   * Fetches tweets and replies from a Twitter user.
   * @param user The user whose tweets should be returned.
   * @param maxTweets The maximum number of tweets to return. Defaults to `200`.
   * @returns An {@link AsyncGenerator} of tweets from the provided user.
   */
  public getTweetsAndReplies(
    user: string,
    maxTweets = 200,
  ): AsyncGenerator<Tweet> {
    return getTweetsAndReplies(user, maxTweets, this.getAuth());
  }

  /**
   * Fetches tweets and replies from a Twitter user using their ID.
   * @param userId The user whose tweets should be returned.
   * @param maxTweets The maximum number of tweets to return. Defaults to `200`.
   * @returns An {@link AsyncGenerator} of tweets from the provided user.
   */
  public getTweetsAndRepliesByUserId(
    userId: string,
    maxTweets = 200,
  ): AsyncGenerator<Tweet, void> {
    return getTweetsAndRepliesByUserId(userId, maxTweets, this.getAuth());
  }

  /**
   * Fetches the first tweet matching the given query.
   *
   * Example:
   * ```js
   * const timeline = scraper.getTweets('user', 200);
   * const retweet = await scraper.getTweetWhere(timeline, { isRetweet: true });
   * ```
   * @param tweets The {@link AsyncIterable} of tweets to search through.
   * @param query A query to test **all** tweets against. This may be either an
   * object of key/value pairs or a predicate. If this query is an object, all
   * key/value pairs must match a {@link Tweet} for it to be returned. If this query
   * is a predicate, it must resolve to `true` for a {@link Tweet} to be returned.
   * - All keys are optional.
   * - If specified, the key must be implemented by that of {@link Tweet}.
   */
  public getTweetWhere(
    tweets: AsyncIterable<Tweet>,
    query: TweetQuery,
  ): Promise<Tweet | null> {
    return getTweetWhere(tweets, query);
  }

  /**
   * Fetches all tweets matching the given query.
   *
   * Example:
   * ```js
   * const timeline = scraper.getTweets('user', 200);
   * const retweets = await scraper.getTweetsWhere(timeline, { isRetweet: true });
   * ```
   * @param tweets The {@link AsyncIterable} of tweets to search through.
   * @param query A query to test **all** tweets against. This may be either an
   * object of key/value pairs or a predicate. If this query is an object, all
   * key/value pairs must match a {@link Tweet} for it to be returned. If this query
   * is a predicate, it must resolve to `true` for a {@link Tweet} to be returned.
   * - All keys are optional.
   * - If specified, the key must be implemented by that of {@link Tweet}.
   */
  public getTweetsWhere(
    tweets: AsyncIterable<Tweet>,
    query: TweetQuery,
  ): Promise<Tweet[]> {
    return getTweetsWhere(tweets, query);
  }

  /**
   * Fetches the most recent tweet from a Twitter user.
   * @param user The user whose latest tweet should be returned.
   * @param includeRetweets Whether or not to include retweets. Defaults to `false`.
   * @returns The {@link Tweet} object or `null`/`undefined` if it couldn't be fetched.
   */
  public getLatestTweet(
    user: string,
    includeRetweets = false,
    max = 200,
  ): Promise<Tweet | null | void> {
    return getLatestTweet(user, includeRetweets, max, this.getAuth());
  }

  /**
   * Fetches a single tweet.
   * @param id The ID of the tweet to fetch.
   * @returns The {@link Tweet} object, or `null` if it couldn't be fetched.
   */
  public getTweet(id: string): Promise<Tweet | null> {
    return getTweet(id, this.getAuth());
  }
  /**
   * Fetches a single tweet.
   * @param id The ID of the tweet to fetch.
   * @returns The {@link Tweet} object, or `null` if it couldn't be fetched.
   */
  public getTweetRepliers(id: string): Promise<Replier[] | null> {
    return getTweetReplies(id, this.getAuth());
  }

  /**
   * Fetches a list of a tweet's retweet.
   * @param id The ID of the tweet to fetch retweets.
   * @returns The {@link Tweet} object, or `null` if it couldn't be fetched.
   */
  public getRetweets(id: string): Promise<Retweet[] | null> {
    return getRetweets(id, this.getAuth());
  }
  /**
   * Fetches a list of a tweet's retweet.
   * @param id The ID of the tweet to fetch retweets.
   * @returns The {@link Tweet} object, or `null` if it couldn't be fetched.
   */
  public getFavoriters(id: string): Promise<Retweet[] | null> {
    return getFavoriters(id, this.getAuth());
  }
  /**
   * Fetches a list of a tweet's retweet.
   * @param params The ID of the tweet to fetch retweets.
   * @param authIndex The Index of the auth to use.
   * @returns The {@link Tweet} object, or `null` if it couldn't be fetched.
   */
  public sendDM(
    params: object,
    authIndex: number,
  ): Promise<RequestApiResult<any> | null> {
    return sendDM(params, this.auth[authIndex]);
  }

  /**
   * Checks whether the given users can receive DMs from the authenticated account.
   * @param recipientIds The IDs of the users to check.
   * @param authIndex The Index of the auth to use.
   * @returns One {@link DmPermission} per user, or `null` if the response was empty.
   */
  public getDmPermissions(
    recipientIds: string[],
    authIndex: number,
  ): Promise<DmPermission[] | null> {
    return getDmPermissions(recipientIds, this.auth[authIndex]);
  }

  /**
   * Generates an XChat auth token for the authenticated account.
   * @param authIndex The Index of the auth to use.
   * @returns The token (a JWT), or `null` if the response was empty.
   */
  public generateXChatToken(authIndex: number): Promise<string | null> {
    return generateXChatToken(this.auth[authIndex]);
  }

  /**
   * Fetches the XChat public keys of the given users. The response also holds
   * Juicebox recovery tokens for each key: don't log or share it unfiltered.
   * @param userIds The IDs of the users.
   * @param authIndex The Index of the auth to use.
   * @returns The raw response, or `null` if it was empty.
   */
  public getXChatPublicKeys(
    userIds: string[],
    authIndex: number,
  ): Promise<XChatPublicKeysResponse | null> {
    return getXChatPublicKeys(userIds, this.auth[authIndex]);
  }

  /**
   * Unlocks XChat for the authenticated account by recovering its private keys
   * with the XChat PIN. Required before {@link sendXChatDM}. The PIN is never
   * stored; the recovered keys stay in memory for this auth instance.
   * @param pin The account's XChat PIN.
   * @param authIndex The Index of the auth to use.
   * @returns The authenticated user id and XChat key version.
   */
  public unlockXChat(
    pin: string,
    authIndex: number,
  ): Promise<XChatUnlockResult> {
    return unlockXChat(pin, this.auth[authIndex]);
  }

  /**
   * Sends an XChat direct message, starting a plaintext message request when
   * the conversation has no encryption key and using end-to-end encryption
   * otherwise. On the first call for an auth instance, `params.pin` is used
   * to unlock XChat (see {@link unlockXChat}); later calls don't need it.
   * @param params The conversation id, the message text, and optionally the XChat PIN.
   * @param authIndex The Index of the auth to use.
   * @returns The send response, or `null` if the response was empty or the sender's conversation key was unavailable.
   */
  public sendXChatDM(
    params: { conversationId: string; text: string; pin?: string },
    authIndex: number,
  ): Promise<RequestApiResult<XChatSendMessageResponse> | null> {
    return sendXChatDM(params, this.auth[authIndex]);
  }

  /**
   * Retrieves the direct message inbox for the authenticated user.
   *
   * @return A promise that resolves to an object representing the direct message inbox.
   */
  public getDmInbox(): Promise<DmInbox> {
    return getDmInbox(this.getAuth());
  }

  /**
   * Retrieves the direct message conversation for the specified conversation ID.
   *
   * @param conversationId - The unique identifier of the DM conversation to retrieve.
   * @param cursor - Use `maxId` to get messages before a message ID (older messages), or `minId` to get messages after a message ID (newer messages).
   * @return A promise that resolves to the timeline of the DM conversation.
   */
  public getDmConversation(
    conversationId: string,
    cursor?: DmCursorOptions,
  ): Promise<DmConversationTimeline> {
    return getDmConversation(conversationId, cursor, this.getAuth());
  }

  /**
   * Retrieves direct messages from a specific conversation.
   *
   * @param conversationId - The unique identifier of the conversation to fetch messages from.
   * @param [maxMessages=20] - The maximum number of messages to retrieve per request.
   * @param cursor - Use `maxId` to get messages before a message ID (older messages), or `minId` to get messages after a message ID (newer messages).
   * @returns An {@link AsyncGenerator} of messages from the provided conversation.
   */
  public getDmMessages(
    conversationId: string,
    maxMessages = 20,
    cursor?: DmCursorOptions,
  ): AsyncGenerator<DmMessageEntry, void> {
    return getDmMessages(conversationId, maxMessages, cursor, this.getAuth());
  }

  /**
   * Retrieves a list of direct message conversations for a specific user based on their user ID.
   *
   * @param inbox - The DM inbox containing all available conversations.
   * @param userId - The unique identifier of the user whose DM conversations are to be retrieved.
   * @return An array of DM conversations associated with the specified user ID.
   */
  public findDmConversationsByUserId(
    inbox: DmInbox,
    userId: string,
  ): DmConversation[] {
    return findDmConversationsByUserId(inbox, userId);
  }

  /**
   * Returns if the scraper has a guest token. The token may not be valid.
   * @returns `true` if the scraper has a guest token; otherwise `false`.
   */
  public hasGuestToken(): boolean {
    return this.getAuth().hasToken();
  }

  /**
   * Returns if the scraper is logged in as a real user.
   * @returns `true` if the scraper is logged in with a real user account; otherwise `false`.
   */
  public async isLoggedIn(): Promise<boolean> {
    return await this.getAuth().isLoggedIn();
  }

  /**
   * Login to Twitter as a real Twitter account. This enables running
   * searches.
   * @param username The username of the Twitter account to login with.
   * @param password The password of the Twitter account to login with.
   * @param email The email to log in with, if you have email confirmation enabled.
   * @param twoFactorSecret The secret to generate two factor authentication tokens with, if you have two factor authentication enabled.
   */
  public async login(
    username: string,
    password: string,
    email?: string,
    twoFactorSecret?: string,
  ): Promise<void> {
    // Swap in a real authorizer for all requests
    // Use bearerToken2 for the login flow - this is the same token the Twitter frontend uses.
    // Guest activation and the onboarding/task.json endpoint both require this token.
    const userAuth = new TwitterUserAuth(bearerToken2, this.getAuthOptions());
    this.applySubtaskHandlers(userAuth);
    await userAuth.login(username, password, email, twoFactorSecret);
    this.auth.push(userAuth);
  }

  /**
   * Log out of Twitter.
   */
  public async logout(index: number): Promise<void> {
    await this.auth[index].logout();

    // Swap in guest authorizers for all requests
    this.useGuestAuth();
  }

  /**
   * Retrieves all cookies for the current session.
   * @returns All cookies for the current session.
   */
  public async getCookies(index: number): Promise<Cookie[]> {
    return await this.auth[index]
      .cookieJar()
      .getCookies(
        typeof document !== 'undefined' ? document.location.toString() : twUrl,
      );
  }

  /**
   * Set cookies for the current session.
   * @param cookies The cookies to set for the current session.
   */
  public async setCookies(cookies: (string | Cookie)[]): Promise<void> {
    // Use bearerToken2 for authenticated user requests
    const userAuth = new TwitterUserAuth(bearerToken2, this.getAuthOptions());
    this.applySubtaskHandlers(userAuth);
    for (const cookie of cookies) {
      if (cookie == null) continue;

      if (typeof cookie === 'string') {
        // String cookies are parsed by tough-cookie, which normalizes domains correctly
        try {
          await userAuth.cookieJar().setCookie(cookie, 'https://x.com');
        } catch (err) {
          log(`Failed to parse cookie string: ${(err as Error).message}`);
        }
      } else {
        // Cookie objects from Cookie.fromJSON() preserve the domain literally.
        // tough-cookie's getCookies() won't match ".x.com" against "https://x.com",
        // so we must strip the leading dot and set hostOnly=false to allow
        // subdomain matching (matching how tough-cookie normalizes string cookies).
        if (cookie.domain && cookie.domain.startsWith('.')) {
          cookie.domain = cookie.domain.substring(1);
          cookie.hostOnly = false;
        }

        const cookieDomain = cookie.domain || 'x.com';
        const cookieUrl = `https://${cookieDomain}`;
        await userAuth.cookieJar().setCookie(cookie, cookieUrl);
      }
    }

    this.auth.push(userAuth);

    // Warn if auth_token is missing - this is the most common cause of 401 errors.
    // auth_token is an HttpOnly cookie that cannot be accessed via document.cookie;
    // it must be exported using a browser extension or DevTools.
    const isLoggedIn = await userAuth.isLoggedIn();
    if (!isLoggedIn) {
      const cookieString = await userAuth
        .cookieJar()
        .getCookies(twUrl)
        .then((c) => c.map((cookie) => cookie.key));
      if (
        cookieString.includes('ct0') &&
        !cookieString.includes('auth_token')
      ) {
        log(
          'auth_token cookie is missing. This is required for authenticated API access. ' +
            'The auth_token is an HttpOnly cookie that cannot be accessed via document.cookie. ' +
            'Export it using a browser extension (e.g., EditThisCookie) or DevTools Application tab.',
        );
      }
    }
  }

  /**
   * Clear all cookies for the current session.
   */
  public async clearCookies(index: number): Promise<void> {
    await this.auth[index].cookieJar().removeAllCookies();
  }

  /**
   * Sets the optional cookie to be used in requests.
   * @param _cookie The cookie to be used in requests.
   * @deprecated This function no longer represents any part of Twitter's auth flow.
   * @returns This scraper instance.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public withCookie(_cookie: string): Scraper {
    console.warn(
      'Warning: Scraper#withCookie is deprecated and will be removed in a later version. Use Scraper#login or Scraper#setCookies instead.',
    );
    return this;
  }

  /**
   * Sets the optional CSRF token to be used in requests.
   * @param _token The CSRF token to be used in requests.
   * @deprecated This function no longer represents any part of Twitter's auth flow.
   * @returns This scraper instance.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public withXCsrfToken(_token: string): Scraper {
    console.warn(
      'Warning: Scraper#withXCsrfToken is deprecated and will be removed in a later version.',
    );
    return this;
  }

  private getAuthOptions(): Partial<TwitterAuthOptions> {
    return {
      fetch: cycleTLSFetch,
      transform: this.options?.transform,
      rateLimitStrategy: this.options?.rateLimitStrategy,
      experimental: {
        xClientTransactionId: this.options?.experimental?.xClientTransactionId,
        xpff: this.options?.experimental?.xpff,
        flowStepDelay: this.options?.experimental?.flowStepDelay,
        browserProfile: this.options?.experimental?.browserProfile,
      },
    };
  }

  private handleResponse<T>(res: RequestApiResult<T>): T {
    if (!res.success) {
      throw res.err;
    }

    return res.value;
  }
}
