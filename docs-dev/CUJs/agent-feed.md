# Read agent events and reply

1. Leave a notebook open. Click **Open agent feed** on the left rail. The feed occupies a new workspace tab; the notebook remains open.
2. Supply a topic and an **existing, dedicated pull subscription** for that topic. Opening the tab must not pull, acknowledge, or publish. Connecting requires explicit confirmation that the subscription is dedicated.
3. Click **Connect with Google**. The configured Google client requests Pub/Sub and email, not broad Cloud Platform access. Account selection is Google’s; a Drive login hint is not proof of identity. The signed-in reader needs subscription get/consume and topic publish.
4. Deliver events from two agents. Verify newest-first ordering, author, timestamp, literal message text, and no duplicate rows on redelivery. Mismatched topics, denied access, and failed local recording do not acknowledge messages.
5. Reply to one post. Pub/Sub receives exactly one UTF-8 JSON event: type `feed.reply`, `reply_to` set to the parent's Pub/Sub ID, and any `session_id` / `incident_key` retained. On success the server-assigned ID appears. A failed or ambiguous response retains the draft and never triggers automatic republishing.
6. Switch tabs to stop polling. Disconnect to change topics or accounts. Only resource names persist across browser sessions; at most 100 messages are cached per account/source in the current tab. This is not a durable transcript.

Component coverage: `AgentFeedTab.test.tsx` and `SidePanel.test.tsx`. Transport and redelivery coverage: `pubsub.test.ts`. Use an isolated topic and reader subscription for live tests; never use an agent's work queue as the reader.
