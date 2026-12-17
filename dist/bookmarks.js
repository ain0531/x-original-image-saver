import { tweetMedia, mediaKey } from './media.js';
import { xSourcePair, xSourceKey, xSourceMetadata } from './x-source.js';
export function parseBookmarkPage(body, requestedCursor) {
    if (body?.errors?.length)
        throw new Error('Xが投稿データ取得エラーを返しました。取得位置は保持しています。');
    const data = body?.data;
    // Accept a timeline only underneath a bookmark result, never a recommendation.
    const roots = data && Object.entries(data).filter(([key]) => /bookmark/i.test(key)).map(([, value]) => value);
    let instructions;
    const visit = (value, depth) => {
        if (!value || depth > 5 || instructions)
            return;
        if (Array.isArray(value.instructions)) {
            instructions = value.instructions;
            return;
        }
        if (typeof value === 'object')
            for (const child of Object.values(value))
                visit(child, depth + 1);
    };
    roots?.forEach((root) => visit(root, 0));
    if (!instructions)
        throw new Error('ブックマークの応答形式を認識できません。完了とは判定せず取得位置を保持します。');
    const page = parseTimelineMedia(instructions, true);
    // X's BookmarkTimeline ends with only native Top and Bottom cursor records.
    // The Bottom record repeats the requested cursor and explicitly stops on empty.
    if (requestedCursor && page.cursor === requestedCursor && !page.issues.length &&
        instructions === data?.bookmark_timeline_v2?.timeline?.instructions && isXWebCursorEnd(instructions)) {
        return { ...page, cursor: undefined, ended: true, xWebCursorEnd: true };
    }
    return page;
}
function isXWebCursorEnd(instructions) {
    if (instructions.length !== 1 || instructions[0]?.__typename !== 'TimelineAddEntries')
        return false;
    const entries = instructions[0].entries;
    if (!Array.isArray(entries) || entries.length !== 2 ||
        !entries.every(entry => entry?.content?.__typename === 'TimelineTimelineCursor'))
        return false;
    const top = entries.find(entry => entry.content.cursor_type === 'Top');
    const bottom = entries.find(entry => entry.content.cursor_type === 'Bottom');
    return typeof top?.content.value === 'string' && !!top.content.value && bottom?.content.stop_on_empty_response === true;
}
export class AccountMediaResponseError extends Error {
}
export function parseAccountMediaPage(body, userId, photoOnly, requestedUserId, videoOnly = false) {
    if (body?.errors?.length)
        throw new AccountMediaResponseError('Xがメディア一覧の取得エラーを返しました。取得位置は保持しています。');
    const user = body?.data?.user?.result;
    if (!user || typeof user !== 'object' || (user.__typename && user.__typename !== 'User'))
        throw new AccountMediaResponseError('アカウントのメディア一覧を取得できませんでした。ユーザー応答が空または取得不能です。');
    if (typeof userId !== 'string' || !/^\d+$/.test(userId))
        throw new AccountMediaResponseError('保存対象のアカウントIDを確認できません。');
    if (user.rest_id !== undefined && user.rest_id !== userId)
        throw new AccountMediaResponseError(`取得したメディア一覧のアカウントIDが一致しません（対象: ${userId}、応答: ${String(user.rest_id).slice(0, 30)}）。`);
    // UserMedia may return only a timeline, without repeating the user identity.
    // Only our own request to the already-resolved user ID can establish it then.
    if (user.rest_id === undefined && requestedUserId !== userId)
        throw new AccountMediaResponseError('メディア応答にアカウントIDがなく、取得要求の対象も確認できません。');
    const instructions = user.timeline_v2?.timeline?.instructions ?? user.timeline?.timeline?.instructions;
    if (!Array.isArray(instructions))
        throw new AccountMediaResponseError('アカウントのメディア一覧の応答形式を認識できません。');
    return parseTimelineMedia(instructions, false, photoOnly, videoOnly);
}
function unwrapTweet(raw) { return raw?.__typename === 'TweetWithVisibilityResults' ? raw.tweet : raw; }
function tweetId(tweet) { return tweet?.rest_id ?? tweet?.legacy?.id_str; }
function unavailableType(tweet) {
    return tweet?.__typename === 'TweetTombstone' || tweet?.__typename === 'TweetUnavailable' ? tweet.__typename : undefined;
}
function parseTimelineMedia(instructions, includeQuotes, photoOnly = false, videoOnly = false) {
    const media = new Map();
    const imageSources = new Map();
    const issues = [];
    let cursor;
    let ended = false;
    let unsupported = false;
    let posts = 0;
    const verifiedPostIds = [];
    const verifiedBookmarkEntryIds = [];
    const verifiedQuotePostIds = [];
    const seenBookmarkPostIds = new Set();
    const unconfirmedBookmarkPostIds = new Set();
    const unavailable = [];
    const proofs = [];
    const tweet = (result, quoted = false, bookmarkMember = false, quoteOf) => {
        const id = tweetId(result) ?? '不明';
        if (!result?.legacy) {
            issues.push(`投稿 ${id}: 投稿データが欠落しているため画像の有無を確認できません。`);
            return false;
        }
        const before = issues.length;
        if (!quoted)
            posts++;
        const full = [result.legacy.extended_entities?.media, result.legacy.extended_tweet?.extended_entities?.media, result.media_entities2].filter(Array.isArray);
        const fallback = result.legacy.entities?.media;
        const list = full.length ? full.flat() : Array.isArray(fallback) ? fallback : [];
        if (!full.length && fallback != null && !Array.isArray(fallback))
            issues.push(`投稿 ${id}: 添付一覧の形式を認識できません。`);
        if (!full.length && list.length)
            issues.push(`投稿 ${id}: 全画像・動画の一覧がなく、複数ファイルの確認ができません。`);
        const author = result.core?.user_results?.result;
        const metadata = xSourceMetadata({
            handle: author?.core?.screen_name ?? author?.legacy?.screen_name,
            displayName: author?.core?.name ?? author?.legacy?.name,
            text: result.note_tweet?.note_tweet_results?.result?.text ?? result.legacy.extended_tweet?.full_text ?? result.legacy.full_text,
        });
        const files = new Set();
        for (const item of list) {
            if (photoOnly && ['video', 'animated_gif'].includes(item?.type))
                continue;
            if (videoOnly && item?.type === 'photo')
                continue;
            const parsed = tweetMedia(item);
            if (parsed.media) {
                const belongsToPost = (!item.source_status_id_str || item.source_status_id_str === id) &&
                    (!result.legacy.retweeted_status_result && !result.retweeted_status_result);
                const pair = belongsToPost && xSourcePair(parsed.media.mediaId, id);
                if (pair && !parsed.media.kind)
                    imageSources.set(xSourceKey(pair), { ...pair, ...metadata });
                const key = mediaKey(parsed.media);
                files.add(key);
                if (!media.has(key))
                    media.set(key, pair ? { ...parsed.media, postId: pair.postId } : parsed.media);
            }
            if (parsed.issue)
                issues.push(`投稿 ${id}: ${parsed.issue}`);
        }
        const ownMediaComplete = issues.length === before;
        if (ownMediaComplete)
            verifiedPostIds.push(id);
        if (ownMediaComplete && (bookmarkMember || quoteOf))
            proofs.push({
                kind: quoteOf ? 'quote' : 'entry', postId: quoteOf ?? id, mediaKeys: [...files], ...(quoteOf ? { quotePostId: id } : {}),
            });
        if (includeQuotes && !quoted) {
            const modern = result.quoted_tweet_results;
            const legacy = result.quoted_status_result;
            const expected = result.legacy.quoted_status_id_str;
            if (modern || legacy || expected || result.legacy.quoted_status_permalink?.expanded) {
                const quote = unwrapTweet(modern ? modern.result : legacy?.result);
                const quoteId = tweetId(quote);
                const evidence = unavailableType(quote);
                const declaredId = modern?.rest_id ?? expected;
                const compatibleTombstone = typeof id === 'string' && /^\d+$/.test(id) &&
                    (!declaredId || (typeof declaredId === 'string' && /^\d+$/.test(declaredId) && declaredId !== id)) &&
                    (!modern?.rest_id || !expected || modern.rest_id === expected) &&
                    (!quoteId || (quoteId !== id && (!declaredId || quoteId === declaredId)));
                const valid = typeof quoteId === 'string' && /^\d+$/.test(quoteId) && quoteId !== id &&
                    (!modern || modern.rest_id === quoteId) && (!expected || expected === quoteId);
                if (evidence && compatibleTombstone) {
                    if (bookmarkMember)
                        unavailable.push({ postId: id, kind: 'quote', evidence });
                }
                else if (valid && tweet(quote, true, false, bookmarkMember ? id : undefined)) {
                    if (bookmarkMember)
                        verifiedQuotePostIds.push(id);
                }
                else
                    issues.push(`投稿 ${id}: 引用投稿の画像を確認できません。`);
            }
        }
        return ownMediaComplete;
    };
    const entry = (value, topLevel) => {
        const content = value?.content ?? value;
        const cursorType = content?.cursorType ?? content?.cursor_type;
        const entryId = value?.entryId ?? value?.entry_id;
        const entryTweetId = includeQuotes && typeof entryId === 'string' ? entryId.match(/^tweet-(\d+)$/)?.[1] : undefined;
        const bookmarkId = topLevel ? entryTweetId : undefined;
        if (cursorType === 'Bottom' || String(entryId ?? '').startsWith('cursor-bottom')) {
            if (typeof content.value === 'string' && content.value)
                cursor = content.value;
            else
                ended = true;
            return;
        }
        if (cursorType) {
            if (includeQuotes && cursorType !== 'Top') {
                unsupported = true;
                issues.push('未対応のブックマークのカーソル種別。');
            }
            return;
        }
        const item = content?.itemContent ?? content?.item_content ?? content?.item?.itemContent ?? content?.item?.item_content
            ?? (content?.__typename === 'TimelineTimelineItem' && content.content?.__typename === 'TimelineTweet' ? content.content : undefined);
        if (item?.tweet_results) {
            const result = unwrapTweet(item.tweet_results.result);
            const id = tweetId(result);
            if (!entryTweetId || !id || entryTweetId === id) {
                if (bookmarkId) {
                    (bookmarkId === id ? seenBookmarkPostIds : unconfirmedBookmarkPostIds).add(bookmarkId);
                    const evidence = unavailableType(result);
                    if (evidence) {
                        unavailable.push({ postId: bookmarkId, kind: 'post', evidence });
                        return;
                    }
                    if (!result?.legacy) {
                        issues.push(`投稿 ${bookmarkId}: 投稿データが欠落しているため画像の有無を確認できません。`);
                        return;
                    }
                }
                const bookmarkMember = !!bookmarkId && bookmarkId === id;
                if (tweet(result, false, bookmarkMember) && bookmarkMember)
                    verifiedBookmarkEntryIds.push(entryId);
                return;
            }
        }
        if (Array.isArray(content?.items)) {
            content.items.forEach((child) => entry(child, false));
            return;
        }
        // Do not count unsupported entries as successful empty posts.
        if (entryId && !/^(cursor-|label-|header-|message-)/.test(entryId)) {
            if (bookmarkId)
                unconfirmedBookmarkPostIds.add(bookmarkId);
            unsupported = true;
            issues.push(`未対応の投稿項目: ${entryId}`);
        }
        else if (includeQuotes && !entryId) {
            unsupported = true;
            issues.push('識別子のないブックマーク項目を確認できません。');
        }
    };
    for (const instruction of instructions) {
        const type = instruction?.type ?? instruction?.__typename;
        if (type === 'TimelineTerminateTimeline' && instruction.direction === 'Bottom')
            ended = true;
        else if (type === 'TimelineAddEntries' && Array.isArray(instruction.entries))
            instruction.entries.forEach((value) => entry(value, true));
        else if (type === 'TimelineReplaceEntry' && instruction.entry)
            entry(instruction.entry, true);
        else if (type === 'TimelineAddToModule' && Array.isArray(instruction.moduleItems ?? instruction.module_items))
            (instruction.moduleItems ?? instruction.module_items).forEach((value) => entry(value, false));
        else if (!['TimelineClearCache', 'TimelinePinEntry', 'TimelineShowAlert', 'TimelineTerminateTimeline'].includes(type)) {
            unsupported = true;
            const keys = type == null && includeQuotes
                ? Object.keys(instruction ?? {}).filter(key => /^[A-Za-z_][A-Za-z_0-9]{0,29}$/.test(key)).sort().slice(0, 10)
                : undefined;
            issues.push(`未対応のタイムライン命令: ${type}${keys ? `（キー: ${keys.join(',') || 'なし'}）` : ''}`);
        }
    }
    // Missing cursor is only an end for a recognized, otherwise valid response.
    if (!cursor && !issues.length)
        ended = true;
    return { media: [...media.values()], cursor, ended: ended && !unsupported, issues, posts, verifiedPostIds,
        ...(includeQuotes ? { verifiedBookmarkEntryIds, verifiedQuotePostIds, seenBookmarkPostIds: [...seenBookmarkPostIds],
            unconfirmedBookmarkPostIds: [...unconfirmedBookmarkPostIds], unavailable, proofs, bookmarkStructureComplete: !unsupported } : {}), imageSources: [...imageSources.values()] };
}
