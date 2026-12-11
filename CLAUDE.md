# node-red-contrib-unifi-ultimate — notes for Claude

## Documentation: its home is www.maxsupervibe.com

Since 2026-11-26 the documentation of this project lives on Massimo's website, https://www.maxsupervibe.com/docs/unifi-ultimate/ (English), next to the help of all his other nodes (index: https://www.maxsupervibe.com/docs/). Manage it there:

- The text is written in this repo, in docs/documentation.md (the full text). The website (repo SaccaniLiveStudioStack/SaccaniWebsite) copies it at every deploy with `scripts/sync-readme-docs.mjs`; after a change, publish it with `npm run deploy` in SaccaniWebsite and check the page on the site.
- The README stays a short introduction with the link to the site: write new documentation in the files above, not in the README.
- When linking to the documentation (README, node help, changelog, issues), use the www.maxsupervibe.com addresses, never supergiovane.github.io.

## Writes to the UniFi configuration: leave as little trace as possible

Before implementing any feature that writes to the configuration of a UniFi controller (Network, Protect or Access), work out how that write interacts with the settings the user manages: Ethernet port profiles, per-port overrides (`port_overrides`), global and site settings.

- List the persistent effects the write leaves behind, and what they block or override (for example: a `poe_mode` in `port_overrides` wins over the port profile, so later changes to that profile no longer apply to that port).
- Consider the alternatives and choose the one that leaves the fewest persistent changes. When the node's action is undone (PoE back on, port re-enabled...), restore the user's original state: remove the keys or entries the node added instead of writing a default value, and put back any value the user had set before.
- Keep the original state in persistent storage (it must survive a Node-RED restart), or derive it from the controller (for example from the assigned port profile).
- Document the remaining side effects in the node's help.
- Do this analysis even when the request does not mention it: the user may not know how the controller merges these settings.
