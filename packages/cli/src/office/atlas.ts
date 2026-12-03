/**
 * In-bundle accessor for the default Office atlas.
 *
 * `scripts/build.mjs` replaces `__ANVIL_OFFICE_ATLAS_BASE64__` in the dashboard theme
 * module with the committed PNG's Base64 bytes. This module is the CLI-side name for that
 * asset; it registers no command, route or tool and is exported only from the internal
 * Office barrel and the built entry point so the bytes survive bundling.
 */

export { bundledOfficeAtlas } from '@anvil/dashboard'
