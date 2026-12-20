# Homebridge development

Read and follow `/home/linanw/Documents/ChatGPT/Homebridge/matterdesk-unified/docs/PLUGIN_DEVELOPMENT.md`
for every plugin change and release, including MatterDesk metadata integration.
For standalone checkouts use the [canonical MatterDesk specification](https://github.com/linanw/MatterDesk/blob/main/docs/PLUGIN_DEVELOPMENT.md).

This original plugin is maintained in the public `linanw/homebridge-mijia-remote-camera`
repository and published publicly as `@linanw/homebridge-mijia-remote-camera`.
Preserve accessory identifiers, pairing data and private runtime storage on upgrades.
The unified Mijia platform retains the original package name and `MijiaRemoteCamera` alias.

For another author's Homebridge plugin, maintain a public GitHub fork owned by
`linanw`, publish it as `@linanw/<plugin-name>`, and direct changes to that fork.
Do not open pull requests against the original repository. Preserve this policy
and the development specification reference in each new plugin checkout.
