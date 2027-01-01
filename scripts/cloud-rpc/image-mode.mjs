export const IMAGE_TEST_USAGE = `Usage:
  node scripts/cloud-rpc/test-image.mjs [--legacy-image] [--local-runner]
  WISLE_RPC_LEGACY_IMAGE=1 npm run test:cloud-image

Modes:
  default (manifest mode)  Require /opt/wisle/harness/rpc-manifest.json inside the image and verify
                           its revision, capabilities and required methods against /healthz sessionRpc.
  --legacy-image           Only for pinned sandbox images built from Dockerfile.sandbox before RPC
                           manifests were generated. Keeps engine/mode/uid and live session create,
                           ensureBlank fallback, follow and workspace checks, but tolerates a missing
                           manifest file. Also enabled with WISLE_RPC_LEGACY_IMAGE=1.

Note: npm run test:cloud-image -- --legacy-image appends --legacy-image after the script's trailing
"test-desktop.mjs --image", so test-image.mjs never receives it. Use WISLE_RPC_LEGACY_IMAGE=1 npm run
test:cloud-image or invoke node scripts/cloud-rpc/test-image.mjs --legacy-image directly.

Options:
  --local-runner           Run the bundled probe in the current environment instead of docker exec.
  -h, --help               Print this help and exit without running Docker or esbuild.
`;

/**
 * Legacy mode tolerates the absence of rpc-manifest.json on pre-manifest images.
 * Both the explicit CLI flag and WISLE_RPC_LEGACY_IMAGE=1 (or "true") enable it,
 * because `npm run test:cloud-image` chains a second command with `&&`.
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function resolveLegacyImage(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--legacy-image')) return true
  const value = env.WISLE_RPC_LEGACY_IMAGE
  return value === '1' || value === 'true'
}
