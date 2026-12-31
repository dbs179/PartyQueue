# Occasion packs

Build the song list and shout MP3s here, then hand the pack to Party Queue.

Each pack is `occasions/<id>/pack.json` plus pre-built files in `shouts/`.
Load appends songs in order and inserts a shout every 7 to 12 songs. It does
not change Mix, and it does not clear the live queue unless the pack says so.

## Packs

- `christmas` looks for a Spotify playlist named `Christmas`
- `owen-bday` looks for `Owen Bday`
- `nye` looks for `New Years`

Lock track URIs into `tracks` when the list is final. Until then, load reads
the named playlist after a cache refresh.

## Bake shouts

```bash
node scripts/occasion-bake-shouts.mjs
```

## Load on the party LAN

```bash
PARTYQUEUE_URL=http://YOUR_PARTYQUEUE_IP:8080 \
PARTYQUEUE_HOST_PIN=YOUR_PIN \
node scripts/occasion-load.mjs nye --dry-run

PARTYQUEUE_URL=http://YOUR_PARTYQUEUE_IP:8080 \
PARTYQUEUE_HOST_PIN=YOUR_PIN \
node scripts/occasion-load.mjs nye --refresh
```
