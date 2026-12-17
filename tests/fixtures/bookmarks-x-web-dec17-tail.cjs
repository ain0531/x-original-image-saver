// Shape of the final response observed in Chrome. Cursor values are fictional.
module.exports = { data: { bookmark_timeline_v2: { timeline: { instructions: [{
  __typename: 'TimelineAddEntries',
  entries: [
    { entry_id: 'cursor-top', sort_index: '2', content: { __typename: 'TimelineTimelineCursor', cursor_type: 'Top', value: 'head-cursor' } },
    { entry_id: 'cursor-bottom', sort_index: '1', content: { __typename: 'TimelineTimelineCursor', cursor_type: 'Bottom', stop_on_empty_response: true, value: 'sample-next' } },
  ],
}] } } } };
