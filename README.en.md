# Amadeus

Amadeus connects QQ to DeepSeek Harness (DSH) on Windows. SnowLuma handles QQ traffic, a local bridge routes messages, and a DSH plugin provides settings and configures agent sessions. This fork derives from [Mieksido/surfcore](https://github.com/Mieksido/surfcore) under the [MIT license](LICENSE). [中文](README.md)

For compatibility with existing installations, the DSH plugin package, data directory and some interfaces still use `surfcore`. The old installer and forced-update instructions in `dist/` are upstream artifacts; use the installation guide below for Amadeus.

## Getting started

Install Node.js 22.13 or later, DSH and SnowLuma. Sign in to QQ through SnowLuma. Clone `https://github.com/phlzy/Amadeus.git`, open the repository root and follow the [installation guide](docs/manuals/INSTALL.md). Owner DMs can invoke local tools. Group conversations use the QQ agent preset. See the [access boundaries](docs/standards/BOUNDARIES.md) before configuring either channel.

## Development

The bridge entry point is [src/bridge.js](src/bridge.js). Run `npm run test:audit` for the offline audit and `npm run test:regressions` for bridge changes. See the [architecture guide](docs/architecture/ARCHITECTURE.md), [documentation index](docs/README.md) and [security policy](SECURITY.md).
