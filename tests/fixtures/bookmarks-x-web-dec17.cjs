// Structural sample from the logged-in BookmarkTimeline responses.
// All post IDs, media names and cursor values are fictional.
const photo = name => ({ type: 'photo', media_url_https: `https://pbs.twimg.com/media/${name}.jpg` });
const tweet = (id, names) => ({ __typename: 'Tweet', rest_id: id, legacy: {}, media_entities2: names.map(photo) });
const envelope = result => ({ __typename: 'TweetResult', id: 'opaque', rest_id: result.rest_id, result });
const entry = result => ({
  entry_id: 'tweet-' + result.rest_id,
  content: { __typename: 'TimelineTimelineItem', itemContent: { __typename: 'TimelineTweet', tweet_results: envelope(result) } },
});
const page = entries => ({ data: { bookmark_timeline_v2: { timeline: { instructions: [{ __typename: 'TimelineAddEntries', entries }] } } } });
const parent = tweet('101', ['sample-a']);
parent.legacy.quoted_status_permalink = { expanded: 'https://x.com/i/status/201' };
parent.quoted_tweet_results = envelope(tweet('201', ['sample-quote']));
const first = page([entry(parent), {
  entry_id: 'cursor-bottom',
  content: { __typename: 'TimelineTimelineCursor', cursor_type: 'Bottom', value: 'sample-next', stop_on_empty_response: true },
}]);
const second = page([entry(tweet('102', ['sample-b']))]);
module.exports = { first, second };
