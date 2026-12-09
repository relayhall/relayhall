# Committed Connector Client Manifest Signatures

This directory holds publisher-signed bundle manifests and their detached Ed25519
signatures, keyed by client `sourceDigest` (E1304, E1324 section 6.4):

    client-signatures/<source-digest>/<platform>.manifest.json
    client-signatures/<source-digest>/<platform>.manifest.json.sig

Each release build produces a reproducible bundle from pinned runtime archives
and `cli/` sources (`scripts/build-connector-bundle.py`). Self-hosted builds from
unmodified source compare their produced file hashes against the committed manifest
before serving under the publisher signature; modified forks require the instance's
own signing mode rather than publisher trust.

Private publisher keys are never committed to this repository (E1304).
