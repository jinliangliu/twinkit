# AssetLibrary view

Planned Studio view for browsing approved assets.

Responsibilities:
- list immutable asset versions from the catalog (ID, version, triangle count, compression flags);
- show extracted sockets (position, normal, axis) for snapping;
- import a converted asset from `scripts/convert.js`, never raw CAD into the browser;
- reject assets whose `nodes.json` does not contain named assembly nodes.

This view is design-time only. It must not read telemetry or connect to equipment.
