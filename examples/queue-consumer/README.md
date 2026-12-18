# Change push consumer (example)

A small Worker that keeps a copy of the keys stratadb pushes to a
[Cloudflare Queue](https://developers.cloudflare.com/queues/), exactly once
in effect, in a D1 database. It shows how to read the messages
([`docs/push/message-schema.json`](../../docs/push/message-schema.json));
see [Change push](../../docs/api.md#change-push) for what they mean. It is
not part of stratadb and nothing deploys it.

To use it, in your own account:

1. Create the queue stratadb pushes to and bind it to stratadb
   ([Deploying](../../docs/deploying.md#enable-change-push)).
2. Create a D1 database and its tables: `schema.sql`.
3. Make a stratadb client that may read the pushed prefixes
   (`POST /admin/clients` with `"scope": { "keys": [...], "readOnly": true }`)
   and set its token as this Worker's `STRATADB_TOKEN` secret, and
   `STRATADB_URL` as a variable.
4. Bind the database as `DB`, add the queue as this Worker's consumer, and
   deploy it.

What it does with each message:

- `change`: stores the version if its `seq` is above the highest seq it
  has seen for the key and above its slot's floor, in one conditional
  statement, so a repeated or late delivery changes nothing.
- `gap`: reads the keys it holds in those slots again and keeps what is
  newer.
- `superseded`: raises the slot's floor to `maxSeq`, so a version the
  promotion undid is ignored if delivered later, and replaces the slot's
  keys with what stratadb has now.

A key it has never seen cannot be found from a slot number: if the copy
must be complete after a `gap`, list your prefixes by hash tag
(`GET /kv?prefix={tag}...`) and apply what you find the same way.
