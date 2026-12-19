# Paddle fixtures

Hand-made payloads that follow Paddle's documented shapes: the subscription event
envelopes mirror the samples in Paddle's webhook-events-subscriptions docs and the
billing design doc (amounts in minor units as strings, ULID-style made-up ids), and
`price-list.json` mirrors the `GET /prices` response example in Paddle's prices docs.

They are not recordings. Replace them with simulator recordings once the sandbox
catalog exists, so the tests exercise real Paddle output. Never put real ids, keys
or customer data in this folder.
